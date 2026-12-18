import { redgePrivateUploadFilter, redgePrivateUploadScope } from './redge-private-upload';
import { withinQueueTimeout } from './video-queue-timeout';
import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'node:crypto';
import type { Queue } from 'bullmq';

import { gumletProcessingEnabled } from '../../config/gumlet-processing';
import { PrismaService } from '../../database/prisma.service';
import { QUEUE_NAMES } from '../../jobs/queue.constants';

/** Root ids are lower-case letters and digits, as stored in `redge_dash_assets.rootId`. */
export const REDGE_ROOT_ID = /^[a-z0-9]{1,16}$/;

/**
 * The root new generations are created under. Existing generations keep the
 * root they were packaged with (licences and retries read `asset.rootId`), so
 * switching this never changes or re-keys media that is already published.
 */
export function activeRedgeRootId(value: string | undefined): string {
  const id = (value ?? 'r1').trim().toLowerCase();
  if (!REDGE_ROOT_ID.test(id)) throw new Error('REDGE_ACTIVE_KEY_ROOT_ID is not a valid root id');
  return id;
}

export type RedgeJob = { generationId: string; retryNumber?: number };

export function redgeJobId(generationId: string, retryNumber: number): string {
  return retryNumber === 0 ? generationId : generationId + '-retry-' + retryNumber;
}

/**
 * A Redge-only lecture has no other web pipeline, so its web side has failed
 * too. Recording that releases the app-only "new video" announcement, which
 * waits for the web side to settle. A later successful retry sets READY.
 */
export async function settleFailedRedgeUpload(prisma: Pick<PrismaService, 'redgeDashAsset' | 'video'>, generationId: string) {
  const asset = await prisma.redgeDashAsset.findUnique({
    where: { id: generationId }, select: { videoId: true, sourceKey: true, status: true },
  });
  if (asset?.status !== 'FAILED' || !asset.sourceKey) return;
  await prisma.video.updateMany({
    where: { id: asset.videoId, sourceKey: asset.sourceKey, drmProvider: 'redge', deletedAt: null,
      status: { in: ['UPLOADING', 'QUEUED', 'PROCESSING'] } },
    data: { status: 'FAILED', processingError: 'Redge processing failed. Use "Process with Redge" to try again.' },
  });
}

@Injectable()
export class RedgeUploadQueue {
  private readonly logger = new Logger(RedgeUploadQueue.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    @InjectQueue(QUEUE_NAMES.redgeVideo) private readonly queue: Queue<RedgeJob>,
  ) {}

  isManualEnabled(): boolean {
    return this.config.get('REDGE_MANUAL_PROCESS') === 'true';
  }

  private isProcessingEnabled(): boolean {
    return this.isManualEnabled() || this.config.get('REDGE_AUTO_PROCESS') === 'true';
  }

  canCreateExclusiveUpload(): boolean {
    return this.config.get('REDGE_AUTO_PROCESS') === 'true' &&
      this.config.get('REDGE_EXCLUSIVE_NEW_UPLOADS') === 'true' &&
      this.config.get('REDGE_WIDEVINE_ENABLED') === 'true' &&
      this.config.get('REDGE_ROLLOUT_READY') === 'true';
  }

  /**
   * New uploads go to Redge when auto processing is on, and always once Gumlet
   * processing is off (wherever Redge is enabled at all): there is no other
   * web provider left for them.
   */
  acceptsUploads(): boolean {
    return this.config.get('REDGE_AUTO_PROCESS') === 'true' || (!gumletProcessingEnabled() && this.isManualEnabled());
  }

  async record(video: { id: string; sourceKey: string | null }, accepting: boolean, trigger: 'upload' | 'manual' = 'upload') {
    const enabled = trigger === 'manual' ? this.isManualEnabled() : this.acceptsUploads();
    if (!video.sourceKey) return;
    const scope = enabled || trigger !== 'upload' ? undefined :
      redgePrivateUploadScope(this.config.get('REDGE_PRIVATE_AUTO_UPLOAD'));
    if (!enabled && scope?.videoId !== video.id) return;
    const rootId = activeRedgeRootId(this.config.get<string>('REDGE_ACTIVE_KEY_ROOT_ID'));
    const id = createHash('sha256').update(JSON.stringify([video.id, video.sourceKey, rootId])).digest('hex');
    try {
      if (scope && !await this.prisma.video.findFirst({
        where: { ...redgePrivateUploadFilter(scope), sourceKey: video.sourceKey },
        select: { id: true },
      })) return;
      const asset = accepting
        ? await this.prisma.redgeDashAsset.upsert({
            where: { id },
            create: { id, videoId: video.id, sourceKey: video.sourceKey, rootId, objectPrefix: `dash/${video.id}/${id}`, heights: [] },
            update: {},
          })
        : await this.prisma.redgeDashAsset.findUnique({ where: { id } });
      if (asset?.status === 'QUEUED' || asset?.status === 'PROCESSING') {
        await this.enqueue(id, asset.retryNumber);
        if (scope && accepting) this.logger.log({
          event: 'redge_private_upload_scheduled', videoId: scope.videoId,
          courseId: scope.courseId, generationId: id,
        });
      }
      return asset?.status;
    } catch {
      this.logger.warn('Redge upload intent could not be delivered');
      return undefined;
    }
  }

  async status(video: { id: string; sourceKey: string | null }) {
    const scopedVideo = redgePrivateUploadScope(this.config.get('REDGE_PRIVATE_AUTO_UPLOAD'))?.videoId;
    if (!video.sourceKey || (!this.isProcessingEnabled() && scopedVideo !== video.id)) return undefined;
    return this.prisma.redgeDashAsset.findFirst({
      where: { videoId: video.id, sourceKey: video.sourceKey },
      select: { id: true, status: true, publishedAt: true, retryNumber: true },
      orderBy: { updatedAt: 'desc' },
    });
  }

  async retryFailed(asset: { id: string; retryNumber: number; sourceKey: string }) {
    const next = asset.retryNumber + 1;
    const changed = await this.prisma.redgeDashAsset.updateMany({
      where: { id: asset.id, retryNumber: asset.retryNumber, sourceKey: asset.sourceKey, status: 'FAILED',
        video: { sourceKey: asset.sourceKey, deletedAt: null, status: { not: 'ARCHIVED' } } },
      data: { status: 'QUEUED', retryNumber: next },
    });
    if (changed.count === 0) {
      return (await this.prisma.redgeDashAsset.findUnique({ where: { id: asset.id }, select: { status: true } }))?.status;
    }
    try {
      await this.enqueue(asset.id, next);
    } catch {
      this.logger.warn('Redge retry intent is queued for reconciliation');
    }
    return 'QUEUED' as const;
  }

  async reconcile(): Promise<void> {
    const enabled = this.isProcessingEnabled();
    const scope = enabled ? undefined : redgePrivateUploadScope(this.config.get('REDGE_PRIVATE_AUTO_UPLOAD'));
    if (!enabled && !scope) return;
    const rows = await this.prisma.redgeDashAsset.findMany({
      where: {
        sourceKey: { not: null }, status: { in: ['QUEUED', 'PROCESSING'] },
        ...(scope ? { video: redgePrivateUploadFilter(scope) } : {}),
      },
      orderBy: [{ updatedAt: 'asc' }, { id: 'asc' }], take: 50, select: { id: true, retryNumber: true },
    });
    for (const { id, retryNumber } of rows) {
      const job = await withinQueueTimeout(this.queue.getJob(redgeJobId(id, retryNumber)), 'Redge queue read');
      if (!job) await this.enqueue(id, retryNumber);
      else if (await withinQueueTimeout(job.isFailed(), 'Redge job state read')) {
        await this.prisma.redgeDashAsset.updateMany({
          where: { id, retryNumber, status: { in: ['QUEUED', 'PROCESSING'] } }, data: { status: 'FAILED' },
        });
        await settleFailedRedgeUpload(this.prisma, id);
      }
    }
  }

  private async enqueue(generationId: string, retryNumber: number) {
    return withinQueueTimeout(this.queue.add('redge-dash', { generationId, retryNumber }, {
      jobId: redgeJobId(generationId, retryNumber), attempts: 4, backoff: { type: 'exponential', delay: 30_000 },
      removeOnComplete: { age: 86400 }, removeOnFail: { age: 604800 },
    }), 'Redge queue write');
  }
}

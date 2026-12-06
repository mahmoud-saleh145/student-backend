import { withinQueueTimeout } from './video-queue-timeout';
import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'node:crypto';
import type { Queue } from 'bullmq';

import { PrismaService } from '../../database/prisma.service';
import { QUEUE_NAMES } from '../../jobs/queue.constants';

export type RedgeJob = { generationId: string; retryNumber?: number };

export function redgeJobId(generationId: string, retryNumber: number): string {
  return retryNumber === 0 ? generationId : generationId + '-retry-' + retryNumber;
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

  async record(video: { id: string; sourceKey: string | null }, accepting: boolean, trigger: 'upload' | 'manual' = 'upload') {
    const enabled = trigger === 'manual' ? this.isManualEnabled() : this.config.get('REDGE_AUTO_PROCESS') === 'true';
    if (!video.sourceKey || !enabled) return;
    const rootId = 'r1';
    const id = createHash('sha256').update(JSON.stringify([video.id, video.sourceKey, rootId])).digest('hex');
    try {
      const asset = accepting
        ? await this.prisma.redgeDashAsset.upsert({
            where: { id },
            create: { id, videoId: video.id, sourceKey: video.sourceKey, rootId, objectPrefix: `dash/${video.id}/${id}`, heights: [] },
            update: {},
          })
        : await this.prisma.redgeDashAsset.findUnique({ where: { id } });
      if (asset?.status === 'QUEUED' || asset?.status === 'PROCESSING') await this.enqueue(id, asset.retryNumber);
      return asset?.status;
    } catch {
      this.logger.warn('Redge upload intent could not be delivered');
      return undefined;
    }
  }

  async status(video: { id: string; sourceKey: string | null }) {
    if (!video.sourceKey || !this.isProcessingEnabled()) return undefined;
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
    if (!this.isProcessingEnabled()) return;
    const rows = await this.prisma.redgeDashAsset.findMany({
      where: { sourceKey: { not: null }, status: { in: ['QUEUED', 'PROCESSING'] } },
      orderBy: [{ updatedAt: 'asc' }, { id: 'asc' }], take: 50, select: { id: true, retryNumber: true },
    });
    for (const { id, retryNumber } of rows) {
      const job = await withinQueueTimeout(this.queue.getJob(redgeJobId(id, retryNumber)), 'Redge queue read');
      if (!job) await this.enqueue(id, retryNumber);
      else if (await withinQueueTimeout(job.isFailed(), 'Redge job state read')) {
        await this.prisma.redgeDashAsset.updateMany({
          where: { id, retryNumber, status: { in: ['QUEUED', 'PROCESSING'] } }, data: { status: 'FAILED' },
        });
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

import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import {
  type DocumentOptimization,
  DocumentOptimizationStatus,
  DocumentOptimizationTarget,
} from '@prisma/client';
import type { Queue } from 'bullmq';

import { PrismaService } from '../../database/prisma.service';
import { DEFAULT_JOB_OPTIONS, QUEUE_NAMES } from '../../jobs/queue.constants';
import { withinQueueTimeout } from '../videos/videos.service';

import {
  DOCUMENT_OPTIMIZATION_JOBS,
  type DocumentOptimizationJobData,
  isPdfOptimizationEnabled,
  looksLikePdf,
  optimizationJobId,
  pdfOptimizationSettings,
} from './document-optimization.constants';

/**
 * Records and enqueues post-upload PDF optimization.
 *
 * Called from the upload REGISTRATION paths (attachment create, library part
 * create/replace) after the row is committed. It must never make an upload
 * fail or wait: every method here swallows and logs its own errors, and the
 * queue call is bounded (an unreachable Redis makes `add` hang, not fail).
 *
 * Durable first: the `document_optimizations` row is written before Redis is
 * touched, so a lost enqueue is found again by `requeueStale()`.
 */
@Injectable()
export class DocumentOptimizationService {
  private readonly logger = new Logger(DocumentOptimizationService.name);
  private readonly settings = pdfOptimizationSettings();

  constructor(
    private readonly prisma: PrismaService,
    @InjectQueue(QUEUE_NAMES.documentOptimization) private readonly queue: Queue<DocumentOptimizationJobData>,
  ) {}

  get enabled(): boolean {
    return isPdfOptimizationEnabled();
  }

  requestForAttachment(attachment: { id: string; objectKey: string; mimeType?: string | null; sizeBytes?: bigint | null }): Promise<void> {
    return this.request(DocumentOptimizationTarget.ATTACHMENT, attachment);
  }

  requestForLibraryPart(part: { id: string; objectKey: string; mimeType?: string | null; sizeBytes?: bigint | null }): Promise<void> {
    return this.request(DocumentOptimizationTarget.LIBRARY_PART, part);
  }

  private async request(
    targetType: DocumentOptimizationTarget,
    target: { id: string; objectKey: string; mimeType?: string | null; sizeBytes?: bigint | null },
  ): Promise<void> {
    if (!this.enabled || !looksLikePdf(target.objectKey, target.mimeType)) return;
    try {
      // One row per uploaded VERSION. A repeated registration of the same
      // object (a client retry) lands on the same row and enqueues nothing new.
      const row = await this.prisma.documentOptimization.upsert({
        where: { targetType_targetId_sourceKey: { targetType, targetId: target.id, sourceKey: target.objectKey } },
        create: { targetType, targetId: target.id, sourceKey: target.objectKey, sourceSize: target.sizeBytes ?? null },
        update: {},
      });
      if (row.status === DocumentOptimizationStatus.PENDING) await this.enqueue(row.id);
    } catch (error) {
      this.logger.warn(
        `could not record PDF optimization for ${targetType} ${target.id}: ${(error as Error).message}. ` +
          'The upload is unaffected; the document is served as uploaded.',
      );
    }
  }

  /**
   * Adds the row's job. A job with the same id that is still waiting, delayed
   * or active makes this a no-op (BullMQ dedupes on jobId). A FINISHED job with
   * that id is removed first, otherwise BullMQ would silently ignore the add.
   */
  async enqueue(optimizationId: string): Promise<boolean> {
    const jobId = optimizationJobId(optimizationId);
    try {
      const existing = await withinQueueTimeout(this.queue.getJob(jobId), 'document-optimization queue read');
      if (existing) {
        const state = await withinQueueTimeout(existing.getState(), 'document-optimization job state');
        if (state === 'completed' || state === 'failed') {
          await withinQueueTimeout(existing.remove(), 'document-optimization job remove');
        } else {
          return false;
        }
      }
      await withinQueueTimeout(
        this.queue.add(
          DOCUMENT_OPTIMIZATION_JOBS.optimizePdf,
          { optimizationId },
          {
            ...DEFAULT_JOB_OPTIONS,
            jobId,
            attempts: this.settings.attempts,
            backoff: { type: 'exponential', delay: 60_000, jitter: 0.5 },
          },
        ),
        'document-optimization enqueue',
      );
      return true;
    } catch (error) {
      this.logger.warn(`could not enqueue PDF optimization ${optimizationId}: ${(error as Error).message}; the reconciler will retry`);
      return false;
    }
  }

  /**
   * Finds rows whose job was lost: PENDING for too long (enqueue failed, Redis
   * flushed) or RUNNING untouched for too long (worker died mid-job and BullMQ
   * gave up on the stalled job). Each is enqueued again; processing is
   * idempotent, so a duplicate is harmless. Bounded per pass.
   */
  async requeueStale(now = new Date()): Promise<number> {
    const rows: Pick<DocumentOptimization, 'id'>[] = await this.prisma.documentOptimization.findMany({
      where: {
        OR: [
          { status: DocumentOptimizationStatus.PENDING, updatedAt: { lt: new Date(now.getTime() - this.settings.pendingRequeueMs) } },
          { status: DocumentOptimizationStatus.RUNNING, updatedAt: { lt: new Date(now.getTime() - this.settings.runningStaleMs) } },
        ],
      },
      select: { id: true },
      orderBy: { updatedAt: 'asc' },
      take: 50,
    });
    let queued = 0;
    for (const row of rows) {
      // Touch the row so the next pass does not pick it again immediately.
      await this.prisma.documentOptimization.update({ where: { id: row.id }, data: { status: DocumentOptimizationStatus.PENDING } });
      if (await this.enqueue(row.id)) queued++;
    }
    if (rows.length) this.logger.log(`re-enqueued ${queued} of ${rows.length} stale PDF optimization rows`);
    return queued;
  }
}

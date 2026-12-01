import { InjectQueue, OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import {
  type DocumentOptimization,
  DocumentOptimizationStatus,
  DocumentOptimizationTarget,
  Prisma,
} from '@prisma/client';
import { DelayedError, type Job, type Queue, UnrecoverableError } from 'bullmq';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

import { PrismaService } from '../../database/prisma.service';
import {
  type DocumentOptimizationJobData,
  pdfOptimizationSettings,
} from '../../modules/document-optimization/document-optimization.constants';
import { OptimizerTransientError, PdfOptimizerRunner, sha256File } from '../../modules/document-optimization/pdf-optimizer.runner';
import { type Bucket, StorageService } from '../../modules/storage/storage.service';
import { withinQueueTimeout } from '../../modules/videos/videos.service';
import { QUEUE_NAMES } from '../queue.constants';
import { BACKGROUND_WORKER } from '../queue.tuning';

const TERMINAL: DocumentOptimizationStatus[] = [
  DocumentOptimizationStatus.OPTIMIZED,
  DocumentOptimizationStatus.SKIPPED,
  DocumentOptimizationStatus.FAILED,
  DocumentOptimizationStatus.ROLLED_BACK,
];

/** The document as it is NOW, read fresh for every decision. */
interface TargetState {
  objectKey: string;
  deleted: boolean;
  bucket: Bucket;
  /** Where a new object for this target goes. */
  newKey: () => string;
}

/** The target moved on (replaced or deleted) while we were working. */
class Superseded extends Error {}

/** Another run claimed the row after us (a re-delivered stalled job); we stand down. */
class LostClaim extends Error {}

/** Starts (claims) per row before it is given up as FAILED, across all re-enqueues. */
const MAX_STARTS = 6;

/**
 * Optimizes ONE uploaded PDF version (a `document_optimizations` row).
 *
 * Safety properties, each of which a test pins:
 *
 *  - IDEMPOTENT. A terminal row is a no-op; a retry of a RUNNING row starts
 *    over and first deletes the unactivated object a previous attempt may have
 *    uploaded (its key is recorded BEFORE the upload).
 *  - ORIGINAL KEPT. The source object is never written or deleted here.
 *  - NO OVERWRITE. The output goes to a fresh UUID key with If-None-Match.
 *  - VERIFIED BEFORE ACTIVATION. Structural identity (qpdf object graph),
 *    pdf.js validation and a read-back checksum all pass first.
 *  - RACE-SAFE ACTIVATION. One transaction switches the target only if it
 *    still points at the exact source key and is not deleted, and marks the
 *    row OPTIMIZED. A replacement or deletion that happened meanwhile wins;
 *    the unused output is deleted.
 *  - FAIL OPEN FOR STUDENTS. Every failure leaves the target on its original,
 *    which keeps serving. Validation failures are final (no retry loop);
 *    transient ones retry a bounded number of times, then the row is FAILED.
 */
@Processor(QUEUE_NAMES.documentOptimization, {
  concurrency: pdfOptimizationSettings().concurrency,
  ...BACKGROUND_WORKER,
  // The event loop stays free while the child processes run, so the lock is
  // renewed normally; this is only the window for a crashed worker.
  lockDuration: 120_000,
  maxStalledCount: 2,
})
export class DocumentOptimizationProcessor extends WorkerHost {
  private readonly logger = new Logger(DocumentOptimizationProcessor.name);
  private readonly settings = pdfOptimizationSettings();

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly runner: PdfOptimizerRunner,
    @InjectQueue(QUEUE_NAMES.video) private readonly videoQueue: Queue,
    @InjectQueue(QUEUE_NAMES.mobileVideo) private readonly mobileVideoQueue: Queue,
  ) {
    super();
  }

  async process(job: Job<DocumentOptimizationJobData>, token?: string): Promise<unknown> {
    const row = await this.prisma.documentOptimization.findUnique({ where: { id: job.data.optimizationId } });
    if (!row) return { skipped: 'row missing' };
    if (TERMINAL.includes(row.status)) return { status: row.status };

    // VIDEO FIRST. Documents are never urgent: while a video or mobile-HLS job
    // is running on this deployment, wait (without consuming an attempt) and
    // look again later. Bounded, so a permanent video backlog cannot starve
    // documents forever; past the bound the job still runs at the lowest
    // CPU/IO priority.
    const busy = await this.activeVideoJobs();
    if (busy > 0) {
      const waitingSince = job.data.waitingForVideoSince ?? Date.now();
      if (Date.now() - waitingSince < this.settings.maxVideoYieldMs) {
        await job.updateData({ ...job.data, waitingForVideoSince: waitingSince });
        await job.moveToDelayed(Date.now() + this.settings.videoYieldMs, token);
        this.logger.log(`document ${row.targetId}: ${busy} video job(s) active; waiting ${Math.round(this.settings.videoYieldMs / 1000)} s`);
        throw new DelayedError();
      }
      this.logger.warn(`document ${row.targetId}: waited ${Math.round((Date.now() - waitingSince) / 60_000)} min for video work; running at lowest priority`);
    }

    // A document that keeps killing the worker (e.g. an OOM kill mid-job, which
    // BullMQ sees as a stall, not a failure) must not be retried forever.
    if (row.attempts >= MAX_STARTS) {
      await this.guarded(row.id, row.attempts, {
        status: DocumentOptimizationStatus.FAILED,
        reason: `started ${row.attempts} times without finishing (worker crash or kill); left as uploaded`,
        finishedAt: new Date(),
      });
      return { status: DocumentOptimizationStatus.FAILED };
    }

    const target = await this.loadTarget(row);
    if (!target || target.deleted || target.objectKey !== row.sourceKey) {
      await this.discardUnactivated(row);
      return this.finish(row.id, row.attempts, DocumentOptimizationStatus.SKIPPED, target?.deleted || !target ? 'document deleted' : 'document replaced before optimization');
    }

    // CLAIM. `attempts` is the fencing token: only the run that moved it from
    // N to N+1 may write to the row afterwards. A stale duplicate (a stalled
    // run that wakes up after BullMQ re-delivered the job) finds its writes
    // refused and never deletes or overwrites the newer run's work.
    const fence = row.attempts + 1;
    const claimed = await this.prisma.documentOptimization.updateMany({
      where: { id: row.id, attempts: row.attempts, status: { in: [DocumentOptimizationStatus.PENDING, DocumentOptimizationStatus.RUNNING] } },
      data: { status: DocumentOptimizationStatus.RUNNING, attempts: fence, startedAt: new Date(), reason: null },
    });
    if (claimed.count !== 1) return { skipped: 'claimed by another run' };
    // A previous attempt may have uploaded an object and died before activating it.
    await this.discardUnactivated({ ...row, attempts: fence });

    const label = `${row.targetType.toLowerCase()} ${row.targetId}`;
    // A thrown error (OptimizerTransientError: network, crash, timeout, disk)
    // is retried by BullMQ with backoff; `onFailed` records the final one.
    const { outcome, cleanup } = await this.runner.run(target.bucket, row.sourceKey, label);
    try {
      const common = { sourceSha256: outcome.sourceSha256 ?? null, sourceSize: outcome.sourceSize !== undefined ? BigInt(outcome.sourceSize) : undefined };
      if (outcome.decision === 'skip' || outcome.decision === 'refused') {
        return this.finish(row.id, fence, DocumentOptimizationStatus.SKIPPED, outcome.reason, { ...common, details: json('details' in outcome ? outcome.details : undefined) });
      }
      if (outcome.decision === 'invalid') {
        await this.finish(row.id, fence, DocumentOptimizationStatus.FAILED, `validation failed: ${outcome.reason}`, { ...common, details: json(outcome.details) });
        this.logger.error(`${label}: optimized output failed validation; the original stays live. ${outcome.reason}`);
        throw new UnrecoverableError('validation failed');
      }

      // Upload under a new key, recorded first so a crash leaves nothing unknown.
      const newKey = target.newKey();
      if (!(await this.guarded(row.id, fence, { optimizedKey: newKey, ...common }))) return { skipped: 'claimed by another run' };
      await this.storage.putFile({ bucket: target.bucket, objectKey: newKey, filePath: outcome.outPath, contentType: 'application/pdf', ifNoneMatch: true });
      const back = join(outcome.outPath + '.readback');
      await this.storage.downloadToFile(target.bucket, newKey, back);
      if ((await sha256File(back)) !== outcome.outSha256) {
        await this.storage.deleteObject(target.bucket, newKey);
        throw new OptimizerTransientError('read-back checksum mismatch');
      }

      try {
        await this.activate(row, fence, newKey, outcome);
      } catch (error) {
        if (error instanceof LostClaim) {
          await this.storage.deleteObject(target.bucket, newKey); // ours, never activated
          return { skipped: 'claimed by another run' };
        }
        if (!(error instanceof Superseded)) throw error;
        await this.storage.deleteObject(target.bucket, newKey);
        return this.finish(row.id, fence, DocumentOptimizationStatus.SKIPPED, 'document replaced or deleted during optimization', { optimizedKey: null });
      }
      this.logger.log(`${label}: now serving ${newKey} (${outcome.sourceSize} -> ${outcome.outSize} bytes); original ${row.sourceKey} kept`);
      return { status: DocumentOptimizationStatus.OPTIMIZED, optimizedKey: newKey };
    } finally {
      await cleanup();
    }
  }

  /** The final retry failed: record it. The original keeps serving. */
  @OnWorkerEvent('failed')
  async onFailed(job: Job<DocumentOptimizationJobData> | undefined, error: Error): Promise<void> {
    if (!job) return;
    // A job that stalled past the limit (the worker died under it, repeatedly)
    // is final too; MAX_STARTS bounds the reconciler's re-enqueues.
    const final =
      error instanceof UnrecoverableError ||
      job.attemptsMade >= (job.opts.attempts ?? 1) ||
      /stalled more than allowable limit/i.test(error.message);
    if (!final) return;
    await this.prisma.documentOptimization
      .updateMany({
        where: { id: job.data.optimizationId, status: { in: [DocumentOptimizationStatus.RUNNING, DocumentOptimizationStatus.PENDING] } },
        data: { status: DocumentOptimizationStatus.FAILED, reason: error.message.slice(0, 500), finishedAt: new Date() },
      })
      .catch((e) => this.logger.warn(`could not record failure of ${job.data.optimizationId}: ${(e as Error).message}`));
  }

  /**
   * Marks the row OPTIMIZED and switches the target in ONE transaction, only if
   * this run still holds the claim and the document still points at the
   * original and is not deleted. Either condition failing rolls both back.
   */
  private async activate(
    row: DocumentOptimization,
    fence: number,
    newKey: string,
    outcome: { outSize: number; outSha256: string; details: Record<string, unknown> },
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const marked = await tx.documentOptimization.updateMany({
        where: { id: row.id, attempts: fence, status: DocumentOptimizationStatus.RUNNING },
        data: {
          status: DocumentOptimizationStatus.OPTIMIZED,
          optimizedKey: newKey,
          optimizedSize: BigInt(outcome.outSize),
          optimizedSha256: outcome.outSha256,
          details: json(outcome.details),
          finishedAt: new Date(),
          reason: null,
        },
      });
      if (marked.count !== 1) throw new LostClaim();
      const data = { objectKey: newKey, sizeBytes: BigInt(outcome.outSize) };
      const where = { id: row.targetId, objectKey: row.sourceKey, deletedAt: null };
      const switched =
        row.targetType === DocumentOptimizationTarget.ATTACHMENT
          ? await tx.attachment.updateMany({ where, data })
          : await tx.libraryPart.updateMany({ where, data });
      if (switched.count !== 1) throw new Superseded();
    });
  }

  /** Writes to the row only while this run holds the claim and the row is not finished. */
  private async guarded(id: string, fence: number, data: Prisma.DocumentOptimizationUpdateManyMutationInput): Promise<boolean> {
    const r = await this.prisma.documentOptimization.updateMany({
      where: { id, attempts: fence, status: { notIn: TERMINAL } },
      data,
    });
    return r.count === 1;
  }

  private async finish(
    id: string,
    fence: number,
    status: DocumentOptimizationStatus,
    reason: string,
    extra: Prisma.DocumentOptimizationUpdateManyMutationInput = {},
  ): Promise<{ status: DocumentOptimizationStatus; reason: string }> {
    await this.guarded(id, fence, { ...extra, status, reason: reason.slice(0, 500), finishedAt: new Date() });
    return { status, reason };
  }

  /**
   * Deletes an object a previous attempt uploaded but never activated. Only a
   * key this pipeline minted (recorded on the row) is a candidate, and every
   * document is checked right before the delete: a key any attachment or
   * library part points at is never deleted.
   */
  private async discardUnactivated(row: DocumentOptimization): Promise<void> {
    if (!row.optimizedKey || row.optimizedKey === row.sourceKey) return;
    const key = row.optimizedKey;
    const inUse =
      (await this.prisma.attachment.count({ where: { objectKey: key } })) +
      (await this.prisma.libraryPart.count({ where: { objectKey: key } }));
    if (inUse > 0) return;
    if (!(await this.guarded(row.id, row.attempts, { optimizedKey: null }))) return;
    await this.storage.deleteObject(StorageService.bucketForKey(key), key);
  }

  /** Active jobs on the video queues (the Gumlet hand-off and the mobile HLS encode). */
  private async activeVideoJobs(): Promise<number> {
    const [video, mobile] = await Promise.all([
      withinQueueTimeout(this.videoQueue.getActiveCount(), 'video queue read'),
      withinQueueTimeout(this.mobileVideoQueue.getActiveCount(), 'mobile video queue read'),
    ]);
    return video + mobile;
  }

  private async loadTarget(row: DocumentOptimization): Promise<TargetState | null> {
    if (row.targetType === DocumentOptimizationTarget.ATTACHMENT) {
      const a = await this.prisma.attachment.findUnique({ where: { id: row.targetId }, select: { objectKey: true, deletedAt: true, courseId: true } });
      if (!a) return null;
      return {
        objectKey: a.objectKey,
        deleted: a.deletedAt !== null,
        bucket: 'media', // attachments are written to (and served from) the media bucket
        newKey: () => StorageService.keys.attachment(a.courseId, `${randomUUID()}.pdf`),
      };
    }
    const p = await this.prisma.libraryPart.findUnique({ where: { id: row.targetId }, select: { objectKey: true, deletedAt: true } });
    if (!p) return null;
    return {
      objectKey: p.objectKey,
      deleted: p.deletedAt !== null,
      bucket: StorageService.bucketForKey(p.objectKey),
      newKey: () => StorageService.keys.libraryDocument('document.pdf'),
    };
  }
}

const json = (value: unknown): Prisma.InputJsonValue | undefined =>
  value === undefined ? undefined : (JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue);

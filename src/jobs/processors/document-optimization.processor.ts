import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import {
  type DocumentOptimization,
  DocumentOptimizationStatus,
  DocumentOptimizationTarget,
  Prisma,
} from '@prisma/client';
import { type Job, UnrecoverableError } from 'bullmq';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

import { PrismaService } from '../../database/prisma.service';
import {
  type DocumentOptimizationJobData,
  pdfOptimizationSettings,
} from '../../modules/document-optimization/document-optimization.constants';
import { OptimizerTransientError, PdfOptimizerRunner, sha256File } from '../../modules/document-optimization/pdf-optimizer.runner';
import { type Bucket, StorageService } from '../../modules/storage/storage.service';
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

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly runner: PdfOptimizerRunner,
  ) {
    super();
  }

  async process(job: Job<DocumentOptimizationJobData>): Promise<unknown> {
    const row = await this.prisma.documentOptimization.findUnique({ where: { id: job.data.optimizationId } });
    if (!row) return { skipped: 'row missing' };
    if (TERMINAL.includes(row.status)) return { status: row.status };

    const target = await this.loadTarget(row);
    if (!target || target.deleted || target.objectKey !== row.sourceKey) {
      await this.discardUnactivated(row, target);
      return this.finish(row.id, DocumentOptimizationStatus.SKIPPED, target?.deleted || !target ? 'document deleted' : 'document replaced before optimization');
    }

    await this.prisma.documentOptimization.update({
      where: { id: row.id },
      data: { status: DocumentOptimizationStatus.RUNNING, attempts: { increment: 1 }, startedAt: new Date(), reason: null },
    });
    // A previous attempt may have uploaded an object and died before activating it.
    await this.discardUnactivated(row, target);

    const label = `${row.targetType.toLowerCase()} ${row.targetId}`;
    // A thrown error (OptimizerTransientError: network, crash, timeout, disk)
    // is retried by BullMQ with backoff; `onFailed` records the final one.
    const { outcome, cleanup } = await this.runner.run(target.bucket, row.sourceKey, label);
    try {
      const common = { sourceSha256: outcome.sourceSha256 ?? null, sourceSize: outcome.sourceSize !== undefined ? BigInt(outcome.sourceSize) : undefined };
      if (outcome.decision === 'skip' || outcome.decision === 'refused') {
        return this.finish(row.id, DocumentOptimizationStatus.SKIPPED, outcome.reason, { ...common, details: json('details' in outcome ? outcome.details : undefined) });
      }
      if (outcome.decision === 'invalid') {
        await this.finish(row.id, DocumentOptimizationStatus.FAILED, `validation failed: ${outcome.reason}`, { ...common, details: json(outcome.details) });
        this.logger.error(`${label}: optimized output failed validation; the original stays live. ${outcome.reason}`);
        throw new UnrecoverableError('validation failed');
      }

      // Upload under a new key, recorded first so a crash leaves nothing unknown.
      const newKey = target.newKey();
      await this.prisma.documentOptimization.update({ where: { id: row.id }, data: { optimizedKey: newKey, ...common } });
      await this.storage.putFile({ bucket: target.bucket, objectKey: newKey, filePath: outcome.outPath, contentType: 'application/pdf', ifNoneMatch: true });
      const back = join(outcome.outPath + '.readback');
      await this.storage.downloadToFile(target.bucket, newKey, back);
      if ((await sha256File(back)) !== outcome.outSha256) {
        await this.storage.deleteObject(target.bucket, newKey);
        throw new OptimizerTransientError('read-back checksum mismatch');
      }

      try {
        await this.activate(row, newKey, outcome);
      } catch (error) {
        if (!(error instanceof Superseded)) throw error;
        await this.storage.deleteObject(target.bucket, newKey);
        return this.finish(row.id, DocumentOptimizationStatus.SKIPPED, 'document replaced or deleted during optimization', { optimizedKey: null });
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
    const final = error instanceof UnrecoverableError || job.attemptsMade >= (job.opts.attempts ?? 1);
    if (!final) return;
    await this.prisma.documentOptimization
      .updateMany({
        where: { id: job.data.optimizationId, status: { in: [DocumentOptimizationStatus.RUNNING, DocumentOptimizationStatus.PENDING] } },
        data: { status: DocumentOptimizationStatus.FAILED, reason: error.message.slice(0, 500), finishedAt: new Date() },
      })
      .catch((e) => this.logger.warn(`could not record failure of ${job.data.optimizationId}: ${(e as Error).message}`));
  }

  /** Switches the target and marks the row in ONE transaction, only if nothing moved. */
  private async activate(
    row: DocumentOptimization,
    newKey: string,
    outcome: { outSize: number; outSha256: string; details: Record<string, unknown> },
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const data = { objectKey: newKey, sizeBytes: BigInt(outcome.outSize) };
      const where = { id: row.targetId, objectKey: row.sourceKey, deletedAt: null };
      const switched =
        row.targetType === DocumentOptimizationTarget.ATTACHMENT
          ? await tx.attachment.updateMany({ where, data })
          : await tx.libraryPart.updateMany({ where, data });
      if (switched.count !== 1) throw new Superseded();
      await tx.documentOptimization.update({
        where: { id: row.id },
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
    });
  }

  private async finish(
    id: string,
    status: DocumentOptimizationStatus,
    reason: string,
    extra: Prisma.DocumentOptimizationUpdateInput = {},
  ): Promise<{ status: DocumentOptimizationStatus; reason: string }> {
    await this.prisma.documentOptimization.update({
      where: { id },
      data: { ...extra, status, reason: reason.slice(0, 500), finishedAt: new Date() },
    });
    return { status, reason };
  }

  /**
   * Deletes an object a previous attempt uploaded but never activated. Only a
   * key this pipeline minted (recorded on the row) and that the target does
   * NOT point at is ever deleted.
   */
  private async discardUnactivated(row: DocumentOptimization, target: TargetState | null): Promise<void> {
    if (!row.optimizedKey || row.optimizedKey === row.sourceKey) return;
    if (target && target.objectKey === row.optimizedKey) return;
    await this.storage.deleteObject(StorageService.bucketForKey(row.optimizedKey), row.optimizedKey);
    await this.prisma.documentOptimization.update({ where: { id: row.id }, data: { optimizedKey: null } });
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

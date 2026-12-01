/**
 * Automatic PDF optimization, end to end on real infrastructure:
 * a real PostgreSQL (constraints, transactions, the new table), a real BullMQ
 * queue on a real Redis (dedupe, retries, a crash mid-job), the REAL optimizer
 * (pikepdf/qpdf + Pillow) and the REAL pdf.js validator. Only object storage is
 * replaced, by a directory, so nothing here can reach R2.
 *
 * Needs, in addition to the usual DATABASE_URL (…_test):
 *   REDIS_URL            a Redis this run may write to
 *   REDIS_PREFIX         must contain "test" (queues are obliterated)
 *   PDF_OPTIMIZER_PYTHON a Python with tools/pdf-optimizer/requirements.txt
 * Skipped when PDF_OPTIMIZER_PYTHON is not set.
 */
process.env.PDF_OPTIMIZATION_ENABLED = 'true';

import { DocumentOptimizationStatus, PrismaClient, UserRole } from '@prisma/client';
import { Queue, Worker } from 'bullmq';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { DocumentOptimizationProcessor } from '../../src/jobs/processors/document-optimization.processor';
import { QUEUE_NAMES } from '../../src/jobs/queue.constants';
import { pdfOptimizationSettings } from '../../src/modules/document-optimization/document-optimization.constants';
import { DocumentOptimizationService } from '../../src/modules/document-optimization/document-optimization.service';
import { PdfOptimizerRunner } from '../../src/modules/document-optimization/pdf-optimizer.runner';
import { bootstrapTestApp, createCourse, createUser, resetDatabase, shutdownTestApp } from './helpers';

const PYTHON = process.env.PDF_OPTIMIZER_PYTHON;
const REDIS_PREFIX = process.env.REDIS_PREFIX ?? 'edu';
const maybe = PYTHON && /test/i.test(REDIS_PREFIX) ? describe : describe.skip;
const TOOLS = resolve(__dirname, '../../tools/pdf-optimizer');

const connection = () => {
  const u = new URL(process.env.REDIS_URL ?? 'redis://localhost:6379');
  return { host: u.hostname, port: Number(u.port || 6379), maxRetriesPerRequest: null };
};

maybe('PDF optimization pipeline (real DB, real queue, real optimizer)', () => {
  jest.setTimeout(240_000);
  let prisma: PrismaClient;
  let service: DocumentOptimizationService;
  let queue: Queue;
  let samples: string;
  let bucketDir: string;
  let courseId: string;
  const hooks: { beforeDownload?: () => Promise<void>; failPutOnce?: boolean } = {};

  /** Object storage as a directory: key -> file. Tracks every call. */
  const store = () => ({
    calls: [] as string[],
    path: (key: string) => join(bucketDir, key),
    async objectSizeStrict(_b: string, key: string) {
      return existsSync(this.path(key)) ? statSync(this.path(key)).size : null;
    },
    async downloadToFile(_b: string, key: string, dest: string) {
      if (hooks.beforeDownload && !dest.endsWith('.readback')) {
        const h = hooks.beforeDownload;
        hooks.beforeDownload = undefined;
        await h();
      }
      copyFileSync(this.path(key), dest);
    },
    async putFile(p: { objectKey: string; filePath: string; ifNoneMatch?: boolean }) {
      this.calls.push(`put ${p.objectKey}`);
      if (p.ifNoneMatch && existsSync(this.path(p.objectKey))) throw new Error('412');
      mkdirSync(dirname(this.path(p.objectKey)), { recursive: true });
      copyFileSync(p.filePath, this.path(p.objectKey));
      if (hooks.failPutOnce) {
        hooks.failPutOnce = false;
        throw new Error('simulated crash right after the upload landed');
      }
      return { sizeBytes: statSync(p.filePath).size };
    },
    async deleteObject(_b: string, key: string) {
      this.calls.push(`delete ${key}`);
      rmSync(this.path(key), { force: true });
    },
  });
  let storage: ReturnType<typeof store>;

  /** Runs the queue with the real processor until `n` jobs settle. */
  async function drain(n = 1) {
    const runner = new PdfOptimizerRunner(storage as never);
    runner.settings = { ...pdfOptimizationSettings({}), python: PYTHON as string, toolDir: TOOLS, scratchDir: join(bucketDir, '..', 'scratch') };
    const idle = { getActiveCount: async () => 0 } as never; // video-first yield is unit-tested
    const processor = new DocumentOptimizationProcessor(prisma as never, storage as never, runner, idle, idle);
    let settled = 0;
    await new Promise<void>((done, fail) => {
      const worker = new Worker(QUEUE_NAMES.documentOptimization, (job, token) => processor.process(job, token), {
        connection: connection(),
        prefix: `${REDIS_PREFIX}:bull`,
        concurrency: 1,
      });
      const tick = () => {
        settled++;
        if (settled >= n) worker.close().then(() => done(), fail);
      };
      worker.on('completed', tick);
      worker.on('failed', async (job, err) => {
        await processor.onFailed(job as never, err);
        if (job && (job.attemptsMade >= (job.opts.attempts ?? 1) || err.name === 'UnrecoverableError')) tick();
      });
    });
  }

  async function attachment(key: string, file: string) {
    mkdirSync(dirname(storage.path(key)), { recursive: true });
    copyFileSync(join(samples, file), storage.path(key));
    return prisma.attachment.create({
      data: { courseId, title: file, kind: 'PDF', objectKey: key, mimeType: 'application/pdf', sizeBytes: BigInt(statSync(storage.path(key)).size) },
    });
  }

  beforeAll(async () => {
    ({ prisma } = await bootstrapTestApp());
    const { app } = await bootstrapTestApp();
    service = app.get(DocumentOptimizationService);
    queue = new Queue(QUEUE_NAMES.documentOptimization, { connection: connection(), prefix: `${REDIS_PREFIX}:bull` });
    samples = mkdtempSync(join(tmpdir(), 'pdfopt-e2e-samples-'));
    execFileSync(PYTHON as string, ['-I', join(TOOLS, 'test_pdf_optimizer.py'), 'samples', samples]);
  });

  afterAll(async () => {
    await queue.obliterate({ force: true }).catch(() => undefined);
    await queue.close();
    rmSync(samples, { recursive: true, force: true });
    await shutdownTestApp();
  });

  beforeEach(async () => {
    await resetDatabase(prisma);
    await queue.obliterate({ force: true });
    const root = mkdtempSync(join(tmpdir(), 'pdfopt-e2e-'));
    bucketDir = join(root, 'bucket');
    mkdirSync(bucketDir);
    storage = store();
    const teacher = await createUser(prisma, { role: UserRole.TEACHER });
    courseId = (await createCourse(prisma, { teacherId: teacher.id })).id;
  });

  it('optimizes a heavy scan, switches the row atomically and keeps the original; a duplicate request is a no-op', async () => {
    const a = await attachment(`attachments/${courseId}/orig.pdf`, 'scan600-ink.pdf');
    await service.requestForAttachment(a);
    await service.requestForAttachment(a); // client retry of the same registration
    expect(await prisma.documentOptimization.count()).toBe(1);
    expect(await queue.getJobCounts('waiting', 'delayed', 'active')).toMatchObject({ waiting: 1 });

    await drain();
    const row = await prisma.documentOptimization.findFirstOrThrow();
    const after = await prisma.attachment.findUniqueOrThrow({ where: { id: a.id } });
    expect(row.status).toBe(DocumentOptimizationStatus.OPTIMIZED);
    expect(after.objectKey).toBe(row.optimizedKey);
    expect(after.sizeBytes).toBe(row.optimizedSize);
    expect(Number(after.sizeBytes)).toBeLessThan(Number(a.sizeBytes));
    expect(existsSync(storage.path(a.objectKey))).toBe(true); // original kept
    expect(existsSync(storage.path(row.optimizedKey!))).toBe(true);
    expect(after.title).toBe(a.title);
    expect(after.pageCount).toBe(a.pageCount);

    // A later duplicate job for the finished row changes nothing.
    await service.enqueue(row.id);
    await drain();
    expect((await prisma.attachment.findUniqueOrThrow({ where: { id: a.id } })).objectKey).toBe(row.optimizedKey);
  });

  it('leaves a text/vector PDF exactly as uploaded', async () => {
    const a = await attachment(`attachments/${courseId}/text.pdf`, 'text.pdf');
    await service.requestForAttachment(a);
    await drain();
    const row = await prisma.documentOptimization.findFirstOrThrow();
    expect(row).toMatchObject({ status: 'SKIPPED', reason: 'no heavy bilevel scans' });
    expect((await prisma.attachment.findUniqueOrThrow({ where: { id: a.id } })).objectKey).toBe(a.objectKey);
    expect(storage.calls).toEqual([]);
  });

  it('a malformed upload stays downloadable as it was; the failure is recorded', async () => {
    const a = await attachment(`attachments/${courseId}/broken.pdf`, 'truncated.pdf');
    await service.requestForAttachment(a);
    await drain();
    const row = await prisma.documentOptimization.findFirstOrThrow();
    expect(row.status).toBe('SKIPPED');
    expect(row.reason).toMatch(/malformed/);
    expect(existsSync(storage.path(a.objectKey))).toBe(true);
  });

  it('a teacher re-upload during optimization wins; the stale output is deleted', async () => {
    const a = await attachment(`attachments/${courseId}/orig.pdf`, 'scan600-ink.pdf');
    await service.requestForAttachment(a);
    hooks.beforeDownload = async () => {
      await prisma.attachment.update({ where: { id: a.id }, data: { objectKey: `attachments/${courseId}/reupload.pdf` } });
    };
    await drain();
    const row = await prisma.documentOptimization.findFirstOrThrow();
    expect(row).toMatchObject({ status: 'SKIPPED', reason: 'document replaced or deleted during optimization', optimizedKey: null });
    expect((await prisma.attachment.findUniqueOrThrow({ where: { id: a.id } })).objectKey).toBe(`attachments/${courseId}/reupload.pdf`);
    const uploaded = storage.calls.find((c) => c.startsWith('put '))!.slice(4);
    expect(storage.calls).toContain(`delete ${uploaded}`);
  });

  it('a deletion during optimization wins', async () => {
    const a = await attachment(`attachments/${courseId}/orig.pdf`, 'scan600-ink.pdf');
    await service.requestForAttachment(a);
    hooks.beforeDownload = async () => {
      await prisma.attachment.update({ where: { id: a.id }, data: { deletedAt: new Date() } });
    };
    await drain();
    const after = await prisma.attachment.findUniqueOrThrow({ where: { id: a.id } });
    expect(after.objectKey).toBe(a.objectKey);
    expect((await prisma.documentOptimization.findFirstOrThrow()).status).toBe('SKIPPED');
  });

  it('survives a crash after the upload: the retry discards the orphan and finishes', async () => {
    const a = await attachment(`attachments/${courseId}/orig.pdf`, 'scan600-ink.pdf');
    await service.requestForAttachment(a);
    hooks.failPutOnce = true;
    await drain(1); // the attempt that crashes is retried by BullMQ; drain waits for completion
    const row = await prisma.documentOptimization.findFirstOrThrow();
    expect(row.status).toBe('OPTIMIZED');
    expect(row.attempts).toBe(2);
    const puts = storage.calls.filter((c) => c.startsWith('put ')).map((c) => c.slice(4));
    expect(puts).toHaveLength(2);
    expect(storage.calls).toContain(`delete ${puts[0]}`); // the first attempt's orphan
    expect(existsSync(storage.path(puts[0]))).toBe(false);
    expect((await prisma.attachment.findUniqueOrThrow({ where: { id: a.id } })).objectKey).toBe(puts[1]);
  });

  it('library documents: optimized in the library namespace', async () => {
    const uni = await prisma.university.create({ data: { name: 'U', nameAr: 'U' } });
    const fac = await prisma.faculty.create({ data: { universityId: uni.id, name: 'F', nameAr: 'F' } });
    const m = await prisma.libraryMaterial.create({ data: { title: 'M', universityId: uni.id, facultyId: fac.id } });
    const key = 'library/orig.pdf';
    mkdirSync(dirname(storage.path(key)), { recursive: true });
    copyFileSync(join(samples, 'scan600-ink.pdf'), storage.path(key));
    const p = await prisma.libraryPart.create({ data: { materialId: m.id, title: 'P', price: 10, sortOrder: 1, objectKey: key, mimeType: 'application/pdf' } });
    await service.requestForLibraryPart(p);
    await drain();
    const after = await prisma.libraryPart.findUniqueOrThrow({ where: { id: p.id } });
    expect(after.objectKey).toMatch(/^library\/[0-9a-f-]{36}\.pdf$/);
    expect(existsSync(storage.path(key))).toBe(true);
  });

  it('rollback restores the original and marks the row', async () => {
    const a = await attachment(`attachments/${courseId}/orig.pdf`, 'scan600-ink.pdf');
    await service.requestForAttachment(a);
    await drain();
    execFileSync(process.execPath, [require.resolve('ts-node/dist/bin'), '-r', 'tsconfig-paths/register', 'scripts/pdf-optimization-rollback.ts', '--target', a.id, '--apply'], {
      cwd: resolve(__dirname, '../..'),
      env: process.env,
      stdio: 'pipe',
    });
    const after = await prisma.attachment.findUniqueOrThrow({ where: { id: a.id } });
    expect(after.objectKey).toBe(a.objectKey);
    expect(after.sizeBytes).toBe(a.sizeBytes);
    expect((await prisma.documentOptimization.findFirstOrThrow()).status).toBe('ROLLED_BACK');
    expect(readdirSync(join(bucketDir, 'attachments', courseId))).toHaveLength(2); // nothing deleted
  });
  it('retention audit classifies retained originals and optimized copies, read-only', async () => {
    const a = await attachment(`attachments/${courseId}/orig.pdf`, 'scan600-ink.pdf');
    await service.requestForAttachment(a);
    await drain();
    const audit = () => {
      const out = join(bucketDir, '..', `audit-${Date.now()}.json`);
      execFileSync(process.execPath, [require.resolve('ts-node/dist/bin'), '-r', 'tsconfig-paths/register', 'scripts/pdf-optimization-retention-audit.ts', '--no-head', '--json', out], {
        cwd: resolve(__dirname, '../..'),
        env: process.env,
        stdio: 'pipe',
      });
      return (JSON.parse(readFileSync(out, 'utf8')) as { items: { category: string }[] }).items.map((i) => i.category).sort();
    };
    expect(audit()).toEqual(['optimized-live', 'original-rollback-copy']);
    // A teacher deletes the document later: the original stays, now identifiable as an orphan.
    await prisma.attachment.update({ where: { id: a.id }, data: { deletedAt: new Date() } });
    expect(audit()).toEqual(['optimized-orphan', 'original-orphan-deleted']);
    expect(existsSync(storage.path(a.objectKey))).toBe(true);
  });
});

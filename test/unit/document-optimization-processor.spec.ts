import { DocumentOptimizationStatus, DocumentOptimizationTarget } from '@prisma/client';
import { DelayedError, UnrecoverableError } from 'bullmq';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { DocumentOptimizationProcessor } from '../../src/jobs/processors/document-optimization.processor';
import { type OptimizerOutcome, OptimizerTransientError, sha256File } from '../../src/modules/document-optimization/pdf-optimizer.runner';

/**
 * The PDF optimization consumer's safety properties, against in-memory doubles
 * of Prisma, R2 and the optimizer. Each test names the property it pins.
 */

type Row = {
  id: string;
  targetType: DocumentOptimizationTarget;
  targetId: string;
  sourceKey: string;
  sourceSize: bigint | null;
  sourceSha256: string | null;
  optimizedKey: string | null;
  optimizedSize: bigint | null;
  optimizedSha256: string | null;
  status: DocumentOptimizationStatus;
  reason: string | null;
  details: unknown;
  attempts: number;
  startedAt: Date | null;
  finishedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

type Doc = { id: string; objectKey: string; sizeBytes: bigint; deletedAt: Date | null; courseId?: string };

const ORIGINAL = 'attachments/course_1/original.pdf';

function world(opts: { target?: DocumentOptimizationTarget; doc?: Partial<Doc>; row?: Partial<Row> } = {}) {
  const targetType = opts.target ?? DocumentOptimizationTarget.ATTACHMENT;
  const sourceKey = targetType === DocumentOptimizationTarget.ATTACHMENT ? ORIGINAL : 'library/original.pdf';
  const docs: Record<string, Doc> = {
    doc_1: { id: 'doc_1', objectKey: sourceKey, sizeBytes: 8_000_000n, deletedAt: null, courseId: 'course_1', ...opts.doc },
  };
  const rows: Record<string, Row> = {
    opt_1: {
      id: 'opt_1', targetType, targetId: 'doc_1', sourceKey, sourceSize: 8_000_000n, sourceSha256: null,
      optimizedKey: null, optimizedSize: null, optimizedSha256: null, status: DocumentOptimizationStatus.PENDING,
      reason: null, details: null, attempts: 0, startedAt: null, finishedAt: null, createdAt: new Date(), updatedAt: new Date(),
      ...opts.row,
    },
  };
  const objects = new Map<string, Buffer>([[sourceKey, Buffer.from('original bytes')]]);

  const applyRowUpdate = (id: string, data: Record<string, unknown>) => {
    const row = rows[id];
    for (const [k, v] of Object.entries(data)) {
      if (k === 'attempts' && typeof v === 'object' && v && 'increment' in v) row.attempts += (v as { increment: number }).increment;
      else (row as Record<string, unknown>)[k] = v;
    }
    row.updatedAt = new Date();
    return row;
  };
  const docModel = {
    findUnique: jest.fn(async ({ where }: { where: { id: string } }) => (docs[where.id] ? { ...docs[where.id] } : null)),
    updateMany: jest.fn(async ({ where, data }: { where: { id: string; objectKey: string; deletedAt: null }; data: Partial<Doc> }) => {
      const d = docs[where.id];
      if (!d || d.objectKey !== where.objectKey || d.deletedAt !== null) return { count: 0 };
      Object.assign(d, data);
      return { count: 1 };
    }),
    count: jest.fn(async ({ where }: { where: { objectKey: string } }) => Object.values(docs).filter((d) => d.objectKey === where.objectKey).length),
  };
  type RowWhere = { id: string; attempts?: number; status?: DocumentOptimizationStatus | { in?: DocumentOptimizationStatus[]; notIn?: DocumentOptimizationStatus[] } };
  const matches = (r: Row, w: RowWhere) => {
    if (w.attempts !== undefined && r.attempts !== w.attempts) return false;
    if (typeof w.status === 'string') return r.status === w.status;
    if (w.status?.in && !w.status.in.includes(r.status)) return false;
    if (w.status?.notIn && w.status.notIn.includes(r.status)) return false;
    return true;
  };
  const optModel = {
    findUnique: jest.fn(async ({ where }: { where: { id: string } }) => (rows[where.id] ? { ...rows[where.id] } : null)),
    update: jest.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => applyRowUpdate(where.id, data)),
    updateMany: jest.fn(async ({ where, data }: { where: RowWhere; data: Record<string, unknown> }) => {
      const r = rows[where.id];
      if (!r || !matches(r, where)) return { count: 0 };
      applyRowUpdate(where.id, data);
      return { count: 1 };
    }),
  };
  const client = { documentOptimization: optModel, attachment: docModel, libraryPart: docModel };
  const prisma = {
    ...client,
    // All-or-nothing: snapshot and restore on throw.
    $transaction: jest.fn(async (fn: (tx: unknown) => Promise<unknown>): Promise<unknown> => {
      const snapDocs = JSON.parse(JSON.stringify(docs, (_, v) => (typeof v === 'bigint' ? `${v}n` : v)));
      const snapRows = Object.fromEntries(Object.entries(rows).map(([k, v]) => [k, { ...v }]));
      try {
        return await fn(client);
      } catch (e) {
        for (const id of Object.keys(docs)) docs[id].objectKey = snapDocs[id].objectKey;
        for (const id of Object.keys(rows)) Object.assign(rows[id], snapRows[id]);
        throw e;
      }
    }),
  };

  const storage = {
    putFile: jest.fn(async (p: { objectKey: string; filePath: string; ifNoneMatch?: boolean }) => {
      if (p.ifNoneMatch && objects.has(p.objectKey)) throw new Error('412 PreconditionFailed');
      objects.set(p.objectKey, readFileSync(p.filePath));
      return { sizeBytes: objects.get(p.objectKey)!.length };
    }),
    downloadToFile: jest.fn(async (_b: string, key: string, dest: string) => {
      writeFileSync(dest, objects.get(key)!);
    }),
    deleteObject: jest.fn(async (_b: string, key: string) => {
      objects.delete(key);
    }),
  };

  const dir = mkdtempSync(join(tmpdir(), 'pdfopt-spec-'));
  const outPath = join(dir, 'optimized.pdf');
  writeFileSync(outPath, Buffer.from('optimized bytes'));
  const cleanup = jest.fn(async () => undefined);
  let outcome: OptimizerOutcome | Error = { decision: 'skip', reason: 'unset' };
  let during: (() => void) | undefined;
  const runner = {
    run: jest.fn(async () => {
      during?.();
      if (outcome instanceof Error) throw outcome;
      return { outcome, cleanup };
    }),
  };
  const active = { video: 0, mobile: 0 };
  const videoQueue = { getActiveCount: jest.fn(async () => active.video) };
  const mobileQueue = { getActiveCount: jest.fn(async () => active.mobile) };
  const processor = new DocumentOptimizationProcessor(prisma as never, storage as never, runner as never, videoQueue as never, mobileQueue as never);
  const delayed: number[] = [];
  const job = (attemptsMade = 0, data: Record<string, unknown> = {}) =>
    ({
      data: { optimizationId: 'opt_1', ...data },
      attemptsMade,
      opts: { attempts: 3 },
      updateData: jest.fn(async function (this: { data: unknown }, d: unknown) { this.data = d; }),
      moveToDelayed: jest.fn(async (at: number) => { delayed.push(at); }),
    }) as never;

  return {
    docs, rows, objects, storage, runner, cleanup, processor, job, prisma, active, delayed,
    optimized: async (): Promise<OptimizerOutcome> => ({
      decision: 'optimized', outPath, sourceSha256: 'src-sha', sourceSize: 8_000_000,
      outSha256: await sha256File(outPath), outSize: 2_000_000, details: { replaced: [{ page: 1 }] },
    }),
    setOutcome: (o: OptimizerOutcome | Error) => { outcome = o; },
    duringRun: (fn: () => void) => { during = fn; },
  };
}

describe('DocumentOptimizationProcessor', () => {
  it('activates a validated output under a NEW key and keeps the original (happy path)', async () => {
    const w = world();
    w.setOutcome(await w.optimized());
    const result = (await w.processor.process(w.job())) as { status: string; optimizedKey: string };

    expect(result.status).toBe(DocumentOptimizationStatus.OPTIMIZED);
    const newKey = result.optimizedKey;
    expect(newKey).toMatch(/^attachments\/course_1\/[0-9a-f-]{36}\.pdf$/);
    expect(newKey).not.toBe(ORIGINAL);
    // Never overwrite: the upload asks R2 to refuse an existing key.
    expect(w.storage.putFile).toHaveBeenCalledWith(expect.objectContaining({ objectKey: newKey, ifNoneMatch: true, bucket: 'media' }));
    // The document now serves the optimized object with its real size...
    expect(w.docs.doc_1.objectKey).toBe(newKey);
    expect(w.docs.doc_1.sizeBytes).toBe(2_000_000n);
    // ...and the original is untouched and still stored (old tickets keep working).
    expect(w.objects.has(ORIGINAL)).toBe(true);
    expect(w.storage.deleteObject).not.toHaveBeenCalledWith(expect.anything(), ORIGINAL);
    // The row is the rollback record.
    expect(w.rows.opt_1).toMatchObject({ status: 'OPTIMIZED', sourceKey: ORIGINAL, optimizedKey: newKey, optimizedSize: 2_000_000n, attempts: 1 });
    expect(w.cleanup).toHaveBeenCalled();
  });

  it('records the optimized key BEFORE uploading, so a crash never leaves an unknown object', async () => {
    const w = world();
    w.setOutcome(await w.optimized());
    w.storage.putFile.mockImplementationOnce(async () => {
      expect(w.rows.opt_1.optimizedKey).toMatch(/^attachments\//);
      throw new Error('worker killed mid-upload');
    });
    await expect(w.processor.process(w.job())).rejects.toThrow('worker killed');
    expect(w.docs.doc_1.objectKey).toBe(ORIGINAL);
  });

  it('library documents stay in the library bucket and namespace', async () => {
    const w = world({ target: DocumentOptimizationTarget.LIBRARY_PART });
    w.setOutcome(await w.optimized());
    const result = (await w.processor.process(w.job())) as { optimizedKey: string };
    expect(result.optimizedKey).toMatch(/^library\/[0-9a-f-]{36}\.pdf$/);
    expect(w.storage.putFile).toHaveBeenCalledWith(expect.objectContaining({ bucket: 'library' }));
    expect(w.runner.run).toHaveBeenCalledWith('library', 'library/original.pdf', expect.any(String));
  });

  it('skips text/vector/colour/already-light documents without touching anything', async () => {
    const w = world();
    w.setOutcome({ decision: 'skip', reason: 'no heavy bilevel scans', sourceSha256: 'x', sourceSize: 10 });
    await w.processor.process(w.job());
    expect(w.rows.opt_1).toMatchObject({ status: 'SKIPPED', reason: 'no heavy bilevel scans' });
    expect(w.storage.putFile).not.toHaveBeenCalled();
    expect(w.docs.doc_1.objectKey).toBe(ORIGINAL);
  });

  it('refuses malformed / encrypted / oversized input and keeps serving the original', async () => {
    const w = world();
    w.setOutcome({ decision: 'refused', reason: 'malformed: xref not found' });
    await w.processor.process(w.job());
    expect(w.rows.opt_1).toMatchObject({ status: 'SKIPPED', reason: 'malformed: xref not found' });
    expect(w.docs.doc_1.objectKey).toBe(ORIGINAL);
  });

  it('never publishes an output that failed validation, and does not retry it', async () => {
    const w = world();
    w.setOutcome({ decision: 'invalid', reason: 'pdf.js: page 3 annotations differ', sourceSha256: 'x', sourceSize: 10 });
    await expect(w.processor.process(w.job())).rejects.toBeInstanceOf(UnrecoverableError);
    expect(w.rows.opt_1.status).toBe('FAILED');
    expect(w.rows.opt_1.reason).toContain('annotations differ');
    expect(w.storage.putFile).not.toHaveBeenCalled();
    expect(w.docs.doc_1.objectKey).toBe(ORIGINAL);
  });

  it('retries transient failures, then records FAILED after the last attempt (no infinite loop)', async () => {
    const w = world();
    w.setOutcome(new OptimizerTransientError('download failed: ECONNRESET'));
    await expect(w.processor.process(w.job(0))).rejects.toThrow('ECONNRESET');
    expect(w.rows.opt_1.status).toBe('RUNNING');
    // BullMQ calls `failed` after every attempt; only the last one is final.
    await w.processor.onFailed({ data: { optimizationId: 'opt_1' }, attemptsMade: 1, opts: { attempts: 3 } } as never, new Error('x'));
    expect(w.rows.opt_1.status).toBe('RUNNING');
    await w.processor.onFailed({ data: { optimizationId: 'opt_1' }, attemptsMade: 3, opts: { attempts: 3 } } as never, new Error('download failed: ECONNRESET'));
    expect(w.rows.opt_1).toMatchObject({ status: 'FAILED', reason: 'download failed: ECONNRESET' });
    expect(w.docs.doc_1.objectKey).toBe(ORIGINAL);
  });

  it('stands down when the document was deleted before the job ran', async () => {
    const w = world({ doc: { deletedAt: new Date() } });
    await w.processor.process(w.job());
    expect(w.runner.run).not.toHaveBeenCalled();
    expect(w.rows.opt_1).toMatchObject({ status: 'SKIPPED', reason: 'document deleted' });
  });

  it('stands down when the document was replaced before the job ran', async () => {
    const w = world({ doc: { objectKey: 'attachments/course_1/newer-upload.pdf' } });
    await w.processor.process(w.job());
    expect(w.runner.run).not.toHaveBeenCalled();
    expect(w.rows.opt_1.reason).toBe('document replaced before optimization');
    expect(w.docs.doc_1.objectKey).toBe('attachments/course_1/newer-upload.pdf');
  });

  it.each([
    ['replaced', (d: Doc) => { d.objectKey = 'attachments/course_1/teacher-reupload.pdf'; }],
    ['deleted', (d: Doc) => { d.deletedAt = new Date(); }],
  ])('a document %s WHILE optimizing wins; the unused output is deleted', async (_what, change) => {
    const w = world();
    w.setOutcome(await w.optimized());
    const before = { ...w.docs.doc_1 };
    w.duringRun(() => change(w.docs.doc_1));
    await w.processor.process(w.job());

    expect(w.docs.doc_1.objectKey).not.toMatch(/[0-9a-f-]{36}\.pdf$/);
    expect(w.docs.doc_1.sizeBytes).toBe(before.sizeBytes);
    expect(w.rows.opt_1).toMatchObject({ status: 'SKIPPED', reason: 'document replaced or deleted during optimization', optimizedKey: null });
    const uploaded = w.storage.putFile.mock.calls[0][0].objectKey;
    expect(w.objects.has(uploaded)).toBe(false);
    expect(w.objects.has(ORIGINAL)).toBe(true);
  });

  it('is idempotent: a duplicate job for a finished row does nothing', async () => {
    for (const status of ['OPTIMIZED', 'SKIPPED', 'FAILED', 'ROLLED_BACK'] as const) {
      const w = world({ row: { status } });
      await w.processor.process(w.job());
      expect(w.runner.run).not.toHaveBeenCalled();
      expect(w.prisma.documentOptimization.update).not.toHaveBeenCalled();
    }
  });

  it('after an interrupted attempt, deletes that attempt\'s unactivated upload before starting over', async () => {
    const leftover = 'attachments/course_1/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.pdf';
    const w = world({ row: { status: DocumentOptimizationStatus.RUNNING, optimizedKey: leftover, attempts: 1 } });
    w.objects.set(leftover, Buffer.from('half-finished'));
    w.setOutcome(await w.optimized());
    await w.processor.process(w.job(1));
    expect(w.objects.has(leftover)).toBe(false);
    expect(w.rows.opt_1.status).toBe('OPTIMIZED');
    expect(w.rows.opt_1.attempts).toBe(2);
    expect(w.objects.has(ORIGINAL)).toBe(true);
  });

  it('never deletes the object the document currently serves, even if recorded as optimizedKey', async () => {
    const live = 'attachments/course_1/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.pdf';
    // e.g. a rolled-forward document re-registered against its optimized key
    const w = world({ doc: { objectKey: live }, row: { sourceKey: live, optimizedKey: live } });
    w.objects.set(live, Buffer.from('live'));
    w.setOutcome({ decision: 'skip', reason: 'no heavy bilevel scans' });
    await w.processor.process(w.job());
    expect(w.objects.has(live)).toBe(true);
  });

  it('a read-back checksum mismatch removes the upload and retries; nothing is activated', async () => {
    const w = world();
    w.setOutcome(await w.optimized());
    w.storage.downloadToFile.mockImplementationOnce(async (_b: string, _k: string, dest: string) => writeFileSync(dest, 'corrupted in transit'));
    await expect(w.processor.process(w.job())).rejects.toBeInstanceOf(OptimizerTransientError);
    const uploaded = w.storage.putFile.mock.calls[0][0].objectKey;
    expect(w.objects.has(uploaded)).toBe(false);
    expect(w.docs.doc_1.objectKey).toBe(ORIGINAL);
  });
  describe('video first', () => {
    it.each([['mobile HLS', 'mobile'], ['Gumlet hand-off', 'video']] as const)(
      'waits without starting while a %s job is active, and consumes no attempt',
      async (_label, which) => {
        const w = world();
        w.active[which] = 1;
        w.setOutcome(await w.optimized());
        const j = w.job();
        await expect(w.processor.process(j, 'token')).rejects.toBeInstanceOf(DelayedError);
        expect(w.runner.run).not.toHaveBeenCalled();
        expect(w.rows.opt_1).toMatchObject({ status: 'PENDING', attempts: 0 });
        expect(w.delayed[0]).toBeGreaterThan(Date.now() + 60_000);
        expect((j as { data: { waitingForVideoSince?: number } }).data.waitingForVideoSince).toEqual(expect.any(Number));
      },
    );

    it('runs once video work is idle', async () => {
      const w = world();
      w.setOutcome(await w.optimized());
      await w.processor.process(w.job(0, { waitingForVideoSince: Date.now() - 600_000 }), 'token');
      expect(w.rows.opt_1.status).toBe('OPTIMIZED');
    });

    it('stops waiting after the bound, so a permanent video backlog cannot starve documents', async () => {
      const w = world();
      w.active.mobile = 1;
      w.setOutcome(await w.optimized());
      await w.processor.process(w.job(0, { waitingForVideoSince: Date.now() - 13 * 3600_000 }), 'token');
      expect(w.rows.opt_1.status).toBe('OPTIMIZED');
      expect(w.delayed).toEqual([]);
    });
  });
  describe('crash safety and duplicate runs', () => {
    it('gives up after 6 starts without finishing (repeated worker kills), leaving the original', async () => {
      const w = world({ row: { status: DocumentOptimizationStatus.RUNNING, attempts: 6 } });
      await w.processor.process(w.job());
      expect(w.runner.run).not.toHaveBeenCalled();
      expect(w.rows.opt_1.status).toBe('FAILED');
      expect(w.rows.opt_1.reason).toMatch(/started 6 times/);
      expect(w.docs.doc_1.objectKey).toBe(ORIGINAL);
    });

    it('a job that stalled past the limit is recorded as FAILED', async () => {
      const w = world({ row: { status: DocumentOptimizationStatus.RUNNING, attempts: 2 } });
      await w.processor.onFailed({ data: { optimizationId: 'opt_1' }, attemptsMade: 0, opts: { attempts: 3 } } as never, new Error('job stalled more than allowable limit'));
      expect(w.rows.opt_1.status).toBe('FAILED');
    });

    it('a stale duplicate run that lost the claim never activates, overwrites or deletes the newer run\'s work', async () => {
      const w = world();
      w.setOutcome(await w.optimized());
      // While this run optimizes, a re-delivered copy of the job claims the row.
      w.duringRun(() => {
        w.rows.opt_1.attempts += 1;
      });
      const result = await w.processor.process(w.job());
      expect(result).toEqual({ skipped: 'claimed by another run' });
      expect(w.docs.doc_1.objectKey).toBe(ORIGINAL);
      expect(w.rows.opt_1.status).toBe('RUNNING'); // untouched by the stale run
      expect(w.storage.putFile).not.toHaveBeenCalled(); // its key write was refused, so nothing was uploaded
    });

    it('losing the claim between upload and activation removes only its own upload', async () => {
      const w = world();
      w.setOutcome(await w.optimized());
      w.storage.downloadToFile.mockImplementationOnce(async (_b: string, key: string, dest: string) => {
        writeFileSync(dest, w.objects.get(key)!);
        w.rows.opt_1.attempts += 1; // the newer run claims the row now
      });
      await w.processor.process(w.job());
      const uploaded = w.storage.putFile.mock.calls[0][0].objectKey;
      expect(w.objects.has(uploaded)).toBe(false);
      expect(w.docs.doc_1.objectKey).toBe(ORIGINAL);
      expect(w.rows.opt_1.status).toBe('RUNNING');
    });

    it('never deletes a recorded key that a document serves, even after a lost race', async () => {
      const live = 'attachments/course_1/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.pdf';
      const w = world({ row: { status: DocumentOptimizationStatus.RUNNING, optimizedKey: live, attempts: 1 } });
      // Another document (or this one, activated by a newer run) serves that key.
      w.docs.other = { id: 'other', objectKey: live, sizeBytes: 1n, deletedAt: null };
      w.objects.set(live, Buffer.from('live'));
      w.setOutcome({ decision: 'skip', reason: 'no heavy bilevel scans' });
      await w.processor.process(w.job());
      expect(w.objects.has(live)).toBe(true);
    });
  });
});

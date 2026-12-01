import { DocumentOptimizationStatus } from '@prisma/client';

import {
  isPdfOptimizationEnabled,
  looksLikePdf,
  optimizationJobId,
} from '../../src/modules/document-optimization/document-optimization.constants';
import { DocumentOptimizationService } from '../../src/modules/document-optimization/document-optimization.service';

/**
 * Enqueueing after upload: off by default, never blocks or fails an upload,
 * one row per uploaded version, and duplicate jobs are impossible.
 */
function setup(opts: { existingJobState?: string; addFails?: boolean; rowStatus?: DocumentOptimizationStatus } = {}) {
  const rows: Record<string, { id: string; status: DocumentOptimizationStatus }> = {};
  const prisma = {
    documentOptimization: {
      upsert: jest.fn(async ({ where }: { where: { targetType_targetId_sourceKey: { targetId: string; sourceKey: string } } }) => {
        const k = `${where.targetType_targetId_sourceKey.targetId}|${where.targetType_targetId_sourceKey.sourceKey}`;
        rows[k] ??= { id: `opt_${Object.keys(rows).length + 1}`, status: opts.rowStatus ?? DocumentOptimizationStatus.PENDING };
        return rows[k];
      }),
      findMany: jest.fn(async () => [{ id: 'opt_stale_1' }, { id: 'opt_stale_2' }]),
      update: jest.fn(async () => ({})),
    },
  };
  const jobs = new Map<string, { state: string; remove: jest.Mock }>();
  if (opts.existingJobState) {
    jobs.set(optimizationJobId('opt_1'), { state: opts.existingJobState, remove: jest.fn(async () => jobs.delete(optimizationJobId('opt_1'))) });
  }
  const queue = {
    getJob: jest.fn(async (id: string) => {
      const j = jobs.get(id);
      return j ? { getState: async () => j.state, remove: j.remove } : undefined;
    }),
    add: jest.fn(async (_name: string, _data: unknown, o: { jobId: string }) => {
      if (opts.addFails) throw new Error('ECONNREFUSED redis');
      jobs.set(o.jobId, { state: 'waiting', remove: jest.fn() });
      return { id: o.jobId };
    }),
  };
  const service = new DocumentOptimizationService(prisma as never, queue as never);
  return { service, prisma, queue, jobs };
}

const PDF = { id: 'att_1', objectKey: 'attachments/c1/a.pdf', mimeType: 'application/pdf', sizeBytes: 10n };

describe('PDF optimization switch', () => {
  it('is fail-closed: only the exact string "true" enables it', () => {
    expect(isPdfOptimizationEnabled({})).toBe(false);
    for (const v of ['', 'TRUE', '1', 'yes', ' true', 'false']) expect(isPdfOptimizationEnabled({ PDF_OPTIMIZATION_ENABLED: v })).toBe(false);
    expect(isPdfOptimizationEnabled({ PDF_OPTIMIZATION_ENABLED: 'true' })).toBe(true);
  });

  it('job ids have exactly three colon-separated parts (BullMQ custom id rule)', () => {
    expect(optimizationJobId('cmx123').split(':')).toHaveLength(3);
  });

  it('only PDFs are considered', () => {
    expect(looksLikePdf('attachments/c/a.pdf', null)).toBe(true);
    expect(looksLikePdf('attachments/c/a.bin', 'application/pdf')).toBe(true);
    expect(looksLikePdf('attachments/c/a.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')).toBe(false);
    expect(looksLikePdf('library/a.png', 'image/png')).toBe(false);
  });
});

describe('DocumentOptimizationService', () => {
  const env = process.env.PDF_OPTIMIZATION_ENABLED;
  afterEach(() => {
    process.env.PDF_OPTIMIZATION_ENABLED = env;
  });

  it('does nothing at all while disabled (default)', async () => {
    delete process.env.PDF_OPTIMIZATION_ENABLED;
    const { service, prisma, queue } = setup();
    await service.requestForAttachment(PDF);
    expect(prisma.documentOptimization.upsert).not.toHaveBeenCalled();
    expect(queue.add).not.toHaveBeenCalled();
  });

  describe('enabled', () => {
    beforeEach(() => {
      process.env.PDF_OPTIMIZATION_ENABLED = 'true';
    });

    it('records the upload, then enqueues one job keyed by the row', async () => {
      const { service, prisma, queue } = setup();
      await service.requestForAttachment(PDF);
      expect(prisma.documentOptimization.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { targetType_targetId_sourceKey: { targetType: 'ATTACHMENT', targetId: 'att_1', sourceKey: 'attachments/c1/a.pdf' } },
        }),
      );
      expect(queue.add).toHaveBeenCalledWith(
        'optimize-pdf',
        { optimizationId: 'opt_1' },
        expect.objectContaining({ jobId: 'pdfopt:row:opt_1', attempts: 3, removeOnComplete: expect.anything(), removeOnFail: expect.anything() }),
      );
    });

    it('ignores non-PDF documents', async () => {
      const { service, prisma } = setup();
      await service.requestForLibraryPart({ id: 'p1', objectKey: 'library/x.docx', mimeType: 'application/msword' });
      expect(prisma.documentOptimization.upsert).not.toHaveBeenCalled();
    });

    it('a duplicate registration of the same upload adds no second job', async () => {
      const { service, queue } = setup();
      await service.requestForAttachment(PDF);
      await service.requestForAttachment(PDF);
      expect(queue.add).toHaveBeenCalledTimes(1);
    });

    it('does not re-enqueue a version that already finished', async () => {
      const { service, queue } = setup({ rowStatus: DocumentOptimizationStatus.OPTIMIZED });
      await service.requestForAttachment(PDF);
      expect(queue.add).not.toHaveBeenCalled();
    });

    it('re-enqueue replaces a FINISHED job with the same id (BullMQ would ignore the add)', async () => {
      const { service, queue, jobs } = setup({ existingJobState: 'failed' });
      const old = jobs.get('pdfopt:row:opt_1')!;
      expect(await service.enqueue('opt_1')).toBe(true);
      expect(old.remove).toHaveBeenCalled();
      expect(queue.add).toHaveBeenCalledTimes(1);
    });

    it('leaves a live (waiting/active) job alone', async () => {
      const { service, queue } = setup({ existingJobState: 'active' });
      expect(await service.enqueue('opt_1')).toBe(false);
      expect(queue.add).not.toHaveBeenCalled();
    });

    it('never throws into the upload path when Redis or the database fails', async () => {
      const a = setup({ addFails: true });
      await expect(a.service.requestForAttachment(PDF)).resolves.toBeUndefined();
      const b = setup();
      b.prisma.documentOptimization.upsert.mockRejectedValueOnce(new Error('db down'));
      await expect(b.service.requestForAttachment(PDF)).resolves.toBeUndefined();
    });

    it('the reconciler re-enqueues rows whose job was lost', async () => {
      const { service, queue, prisma } = setup();
      expect(await service.requeueStale(new Date('2026-12-01T12:00:00Z'))).toBe(2);
      expect(queue.add).toHaveBeenCalledTimes(2);
      const where = (prisma.documentOptimization.findMany.mock.calls as unknown as [{ where: { OR: { status: string }[] } }][])[0][0].where;
      expect(where.OR.map((c: { status: string }) => c.status)).toEqual(['PENDING', 'RUNNING']);
    });
  });
});

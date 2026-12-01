import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { pdfOptimizationSettings } from '../../src/modules/document-optimization/document-optimization.constants';
import { OptimizerTransientError, PdfOptimizerRunner } from '../../src/modules/document-optimization/pdf-optimizer.runner';

/**
 * The runner against the REAL optimizer (pikepdf/qpdf + Pillow) and the REAL
 * pdf.js validator, with storage replaced by local files.
 *
 * Needs a Python with pikepdf and Pillow (tools/pdf-optimizer/requirements.txt):
 *   PDF_OPTIMIZER_PYTHON=/path/to/python npx jest test/unit/pdf-optimizer-runner
 * Skipped when PDF_OPTIMIZER_PYTHON is not set, like the real-Redis queue tests.
 */
const PYTHON = process.env.PDF_OPTIMIZER_PYTHON;
const maybe = PYTHON ? describe : describe.skip;
const TOOLS = resolve(__dirname, '../../tools/pdf-optimizer');

maybe('PdfOptimizerRunner (real optimizer + pdf.js)', () => {
  jest.setTimeout(300_000);
  let samples: string;
  let scratch: string;

  beforeAll(() => {
    samples = mkdtempSync(join(tmpdir(), 'pdfopt-samples-'));
    execFileSync(PYTHON as string, ['-I', join(TOOLS, 'test_pdf_optimizer.py'), 'samples', samples]);
  });
  afterAll(() => rmSync(samples, { recursive: true, force: true }));
  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), 'pdfopt-scratch-'));
  });
  afterEach(() => rmSync(scratch, { recursive: true, force: true }));

  const storage = {
    objectSizeStrict: jest.fn(async (_b: string, key: string) => (existsSync(join(samples, key)) ? statSync(join(samples, key)).size : null)),
    downloadToFile: jest.fn(async (_b: string, key: string, dest: string) => copyFileSync(join(samples, key), dest)),
  };
  const runner = (over: Partial<ReturnType<typeof pdfOptimizationSettings>> = {}) => {
    const r = new PdfOptimizerRunner(storage as never);
    r.settings = { ...pdfOptimizationSettings({}), python: PYTHON as string, toolDir: TOOLS, scratchDir: scratch, ...over };
    return r;
  };

  it('optimizes a heavy 600 dpi scan with a handwritten annotation, and both validators pass', async () => {
    const { outcome, cleanup } = await runner().run('media', 'scan600-ink.pdf', 'test');
    try {
      expect(outcome.decision).toBe('optimized');
      if (outcome.decision !== 'optimized') return;
      expect(outcome.outSize).toBeLessThan(outcome.sourceSize);
      const d = outcome.details as { replaced: { to: number[] }[]; structure: { ok: boolean; annotations: number }; pdfjs: { ok: boolean; checkedScans: number } };
      expect(d.replaced.map((r) => r.to)).toEqual([[2484, 3508], [2484, 3508]]);
      expect(d.structure.ok).toBe(true);
      expect(d.structure.annotations).toBeGreaterThanOrEqual(2);
      expect(d.pdfjs).toMatchObject({ ok: true, checkedScans: 2 });
      expect(existsSync(outcome.outPath)).toBe(true);
    } finally {
      await cleanup();
    }
    expect(readdirSync(scratch)).toEqual([]); // the job directory is removed
  });

  it('skips a text/vector PDF and a colour scan (never made bilevel)', async () => {
    for (const key of ['text.pdf', 'colour.pdf']) {
      const { outcome, cleanup } = await runner().run('media', key, 'test');
      await cleanup();
      expect(outcome).toMatchObject({ decision: 'skip', reason: 'no heavy bilevel scans' });
    }
  });

  it('refuses a malformed PDF, a missing object and an oversized one', async () => {
    let r = await runner().run('media', 'truncated.pdf', 'test');
    await r.cleanup();
    expect(r.outcome.decision).toBe('refused');
    r = await runner().run('media', 'nope.pdf', 'test');
    await r.cleanup();
    expect(r.outcome).toMatchObject({ decision: 'refused', reason: 'source object not found in storage' });
    storage.downloadToFile.mockClear();
    r = await runner({ maxBytes: 1000 }).run('media', 'scan600-ink.pdf', 'test');
    await r.cleanup();
    expect(r.outcome.decision).toBe('refused');
    expect(storage.downloadToFile).not.toHaveBeenCalled(); // refused from the HEAD size, nothing downloaded
  });

  it('an optimizer that runs past its budget is killed and reported as transient (retried)', async () => {
    await expect(runner({ stepTimeoutMs: 50 }).run('media', 'scan600-ink.pdf', 'test')).rejects.toBeInstanceOf(OptimizerTransientError);
    expect(readdirSync(scratch)).toEqual([]);
  });

  it('a crashed optimizer (bad interpreter) is transient and leaves no scratch behind', async () => {
    await expect(runner({ python: join(scratch, 'missing-python') }).run('media', 'scan600-ink.pdf', 'test')).rejects.toBeInstanceOf(OptimizerTransientError);
    expect(readdirSync(scratch)).toEqual([]);
  });

  it('sweeps job directories a killed worker left behind', async () => {
    const r = runner();
    mkdtempSync(join(scratch, 'job-'));
    expect(await r.sweepScratch(0, Date.now() + 1000)).toBe(1);
    expect(readdirSync(scratch)).toEqual([]);
  });
});

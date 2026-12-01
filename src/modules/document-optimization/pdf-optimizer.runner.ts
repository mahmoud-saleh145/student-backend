import { Injectable, Logger } from '@nestjs/common';
import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, stat, statfs } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

import { type Bucket, StorageService } from '../storage/storage.service';

import { type PdfOptimizationSettings, pdfOptimizationSettings } from './document-optimization.constants';

/** OS variables a child process needs to start; never application configuration. */
const CHILD_PASSTHROUGH = ['PATH', 'SYSTEMROOT', 'TEMP', 'TMP', 'TMPDIR', 'HOME', 'LANG'];

/** What one run decided. Only `optimized` carries a file to upload. */
export type OptimizerOutcome =
  | { decision: 'optimized'; outPath: string; sourceSha256: string; sourceSize: number; outSha256: string; outSize: number; details: Record<string, unknown> }
  /** Nothing to do (text, vector, colour, already light, saving too small...). */
  | { decision: 'skip'; reason: string; sourceSha256?: string; sourceSize?: number; details?: Record<string, unknown> }
  /** The input is unsafe or unreadable: malformed, encrypted, over a limit. */
  | { decision: 'refused'; reason: string; sourceSha256?: string; sourceSize?: number }
  /** An optimized file was produced but FAILED validation. Never published, never retried. */
  | { decision: 'invalid'; reason: string; sourceSha256: string; sourceSize: number; details?: Record<string, unknown> };

/** A transient failure (network, crash, timeout, disk): the job is retried. */
export class OptimizerTransientError extends Error {
  override readonly name = 'OptimizerTransientError';
}

interface ChildResult {
  code: number | null;
  json: Record<string, unknown> | null;
  stderr: string;
  timedOut: boolean;
  /** stdout/stderr exceeded the cap and the child was killed. */
  overflow: boolean;
}

/**
 * Runs the optimizer for one document in an isolated scratch directory.
 *
 *  1. HEAD the object; over the size limit -> refused, nothing downloaded.
 *  2. Check free disk (the job needs ~3x the source).
 *  3. Download (resumable, ETag-pinned) and hash it.
 *  4. `pdf_optimizer.py optimize` (pikepdf/qpdf + Pillow) in a child process,
 *     with a wall-clock timeout and an address-space cap.
 *  5. If it optimized: `pdf_optimizer.py compare` (object-graph identity apart
 *     from the replaced scans) AND `validate.mjs` (pdf.js, the readers'
 *     renderer: drawing operations, annotations, text, pixels). Both must pass.
 *
 * The caller uploads `outPath` and MUST call `cleanup()`.
 */
@Injectable()
export class PdfOptimizerRunner {
  private readonly logger = new Logger(PdfOptimizerRunner.name);
  /** Read from the environment once; tests replace it. */
  settings: PdfOptimizationSettings = pdfOptimizationSettings();

  constructor(private readonly storage: StorageService) {}

  private toolPath(file: string): string {
    const dir = isAbsolute(this.settings.toolDir) ? this.settings.toolDir : resolve(process.cwd(), this.settings.toolDir);
    return join(dir, file);
  }

  private scratchBase(): string {
    return this.settings.scratchDir || join(tmpdir(), 'pdf-optimization');
  }

  /**
   * Removes job directories a crashed or killed worker left behind. A job's
   * own directory is always removed by `cleanup()`; this catches the rest.
   */
  async sweepScratch(olderThanMs = 6 * 3600_000, now = Date.now()): Promise<number> {
    const base = this.scratchBase();
    const names = await readdir(base).catch(() => [] as string[]);
    let removed = 0;
    for (const name of names) {
      if (!name.startsWith('job-')) continue;
      const path = join(base, name);
      const info = await stat(path).catch(() => null);
      if (info && now - info.mtimeMs > olderThanMs) {
        await rm(path, { recursive: true, force: true }).catch(() => undefined);
        removed++;
      }
    }
    return removed;
  }

  async run(bucket: Bucket, objectKey: string, label: string): Promise<{ outcome: OptimizerOutcome; cleanup: () => Promise<void> }> {
    const base = this.scratchBase();
    await mkdir(base, { recursive: true });
    const dir = await mkdtemp(join(base, 'job-'));
    const cleanup = () => rm(dir, { recursive: true, force: true }).catch(() => undefined);
    try {
      return { outcome: await this.runIn(dir, bucket, objectKey, label), cleanup };
    } catch (error) {
      await cleanup();
      throw error;
    }
  }

  private async runIn(dir: string, bucket: Bucket, objectKey: string, label: string): Promise<OptimizerOutcome> {
    let size: number | null;
    try {
      size = await this.storage.objectSizeStrict(bucket, objectKey);
    } catch (error) {
      throw new OptimizerTransientError(`storage HEAD failed: ${(error as Error).message}`);
    }
    if (size === null) return { decision: 'refused', reason: 'source object not found in storage' };
    if (size > this.settings.maxBytes) return { decision: 'refused', reason: `${size} bytes is over the ${this.settings.maxBytes} byte limit` };

    const free = await statfs(dir).then((s) => Number(s.bavail) * Number(s.bsize), () => Number.POSITIVE_INFINITY);
    if (free < size * 4 + 256 * 1024 * 1024) throw new OptimizerTransientError(`only ${free} bytes free in the scratch directory`);

    const src = join(dir, 'source.pdf');
    const out = join(dir, 'optimized.pdf');
    const work = join(dir, 'work');
    try {
      await this.storage.downloadToFile(bucket, objectKey, src);
    } catch (error) {
      throw new OptimizerTransientError(`download failed: ${(error as Error).message}`);
    }
    const sourceSize = (await stat(src)).size;
    const sourceSha256 = await sha256File(src);

    const started = Date.now();
    const opt = await this.child(this.settings.python, ['-I', this.toolPath('pdf_optimizer.py'), 'optimize', src, out, work]);
    if (opt.timedOut) throw new OptimizerTransientError(`optimizer timed out after ${this.settings.stepTimeoutMs} ms`);
    if (opt.code === 3 && opt.json) return { decision: 'refused', reason: String(opt.json.reason), sourceSha256, sourceSize };
    // Exit 1 is an uncaught error on THIS document (a lazily parsed bad object,
    // a warning flood past the output cap): deterministic, so not retried.
    if (opt.code === 1 || opt.overflow) return { decision: 'refused', reason: `optimizer could not process the file: ${opt.stderr.trim().split('\n').pop()?.slice(0, 300) ?? 'unknown error'}`, sourceSha256, sourceSize };
    if (opt.code !== 0 || !opt.json) throw new OptimizerTransientError(`optimizer exited ${opt.code}: ${opt.stderr.slice(-400)}`);
    const details = { ...opt.json, optimizeMs: Date.now() - started };
    if (opt.json.decision !== 'optimized') {
      return { decision: 'skip', reason: String(opt.json.reason ?? 'not eligible'), sourceSha256, sourceSize, details };
    }

    const cmp = await this.child(this.settings.python, ['-I', this.toolPath('pdf_optimizer.py'), 'compare', src, out, work]);
    if (cmp.timedOut) throw new OptimizerTransientError('structural compare timed out');
    if (cmp.code !== 0 || !cmp.json?.ok) {
      return { decision: 'invalid', reason: `structure: ${JSON.stringify(cmp.json?.problems ?? cmp.stderr.slice(-300))}`, sourceSha256, sourceSize, details };
    }
    const val = await this.child(process.execPath, [`--max-old-space-size=${this.settings.validatorHeapMb}`, this.toolPath('validate.mjs'), src, out, work]);
    if (val.timedOut) throw new OptimizerTransientError('pdf.js validation timed out');
    if (val.code === 3 && val.json?.memoryLimit) {
      return { decision: 'skip', reason: 'too large to validate within the memory limit', sourceSha256, sourceSize, details };
    }
    if (val.code !== 0 || !val.json?.ok) {
      return { decision: 'invalid', reason: `pdf.js: ${JSON.stringify(val.json?.problems ?? val.stderr.slice(-300))}`, sourceSha256, sourceSize, details };
    }

    const outSize = (await stat(out)).size;
    if (outSize >= sourceSize) return { decision: 'skip', reason: 'not smaller', sourceSha256, sourceSize, details };
    this.logger.log(`${label}: ${sourceSize} -> ${outSize} bytes, ${(details as { replaced?: unknown[] }).replaced?.length ?? 0} scans, ${Date.now() - started} ms`);
    return {
      decision: 'optimized',
      outPath: out,
      sourceSha256,
      sourceSize,
      outSha256: await sha256File(out),
      outSize,
      details: { ...details, structure: cmp.json, pdfjs: val.json },
    };
  }

  /** Runs a child with a timeout, a minimal environment and bounded output; never rejects. */
  private child(cmd: string, args: string[]): Promise<ChildResult> {
    // A minimal environment: no application secrets reach the children. Only
    // what the OS needs to start them is passed through (not app config).
    const env: NodeJS.ProcessEnv = {
      ...Object.fromEntries(CHILD_PASSTHROUGH.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]])),
      PDF_OPT_MAX_BYTES: String(this.settings.maxBytes),
      PDF_OPT_MAX_PAGES: String(this.settings.maxPages),
      PDF_OPT_MAX_RSS_BYTES: String(this.settings.maxRssBytes),
      PDF_OPT_VALIDATOR_MAX_RSS_MB: String(this.settings.validatorMaxRssMb),
    };
    // Lowest CPU and I/O priority: a video encode on the same machine always
    // wins the scheduler. `nice`/`ionice` exec the real program (same pid), so
    // the timeout's SIGKILL still reaches it.
    const prefix = lowPriorityPrefix();
    const [program, argv] = prefix.length ? [prefix[0], [...prefix.slice(1), cmd, ...args]] : [cmd, args];
    return new Promise((resolveChild) => {
      execFile(
        program,
        argv,
        { env, timeout: this.settings.stepTimeoutMs, killSignal: 'SIGKILL', maxBuffer: 16 * 1024 * 1024, windowsHide: true },
        (error, stdout, stderr) => {
          const code = error ? (typeof (error as { code?: unknown }).code === 'number' ? ((error as { code: number }).code) : null) : 0;
          const overflow = (error as { code?: unknown } | null)?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
          const timedOut = !overflow && !!error && ((error as { killed?: boolean }).killed === true || (error as { signal?: string }).signal === 'SIGKILL');
          const last = String(stdout).trim().split('\n').pop() ?? '';
          let json: Record<string, unknown> | null = null;
          try {
            json = last ? (JSON.parse(last) as Record<string, unknown>) : null;
          } catch {
            json = null;
          }
          resolveChild({ code, json, stderr: String(stderr), timedOut, overflow });
        },
      );
    });
  }
}

let cachedPrefix: string[] | undefined;

/**
 * `ionice -c 3 nice -n 19` where available (Linux, the worker image), nothing
 * elsewhere. Probed once; a missing tool is simply not used.
 */
export function lowPriorityPrefix(): string[] {
  if (cachedPrefix) return cachedPrefix;
  const works = (cmd: string, args: string[]) => {
    try {
      return spawnSync(cmd, args, { stdio: 'ignore', timeout: 5000 }).status === 0;
    } catch {
      return false;
    }
  };
  const prefix: string[] = [];
  if (process.platform !== 'win32') {
    if (works('ionice', ['-c', '3', 'true'])) prefix.push('ionice', '-c', '3');
    if (works('nice', ['-n', '19', 'true'])) prefix.push('nice', '-n', '19');
  }
  cachedPrefix = prefix;
  return prefix;
}

export function sha256File(path: string): Promise<string> {
  return new Promise((resolveHash, reject) => {
    const hash = createHash('sha256');
    createReadStream(path)
      .on('data', (chunk) => hash.update(chunk))
      .on('error', reject)
      .on('end', () => resolveHash(hash.digest('hex')));
  });
}

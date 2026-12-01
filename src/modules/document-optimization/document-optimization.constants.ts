/**
 * Post-upload PDF optimization: shared constants and the feature switch.
 *
 * WHAT IT DOES
 *
 * A teacher's phone or office scanner often produces 600 dpi bilevel scans.
 * Every page of such a file costs a reader ~139 MB of RGBA memory to draw and
 * crashed the mobile PDF reader on low-RAM phones (November 2026). The same
 * page re-encoded at 300 dpi CCITT G4 is visually identical at every size the
 * readers draw, ~75% smaller, and costs a quarter of the memory. This feature
 * does that re-encoding automatically, after upload, in the worker.
 *
 * WHAT IT NEVER DOES
 *
 *  - It never blocks or slows an upload: registration only writes a row and
 *    enqueues a job (both best-effort).
 *  - It never overwrites or deletes the uploaded original. The optimized copy
 *    goes to a NEW key and the row is switched only if it still points at the
 *    exact original, so a replacement or deletion in the meantime wins.
 *  - It never converts colour or grayscale content to bilevel, and never
 *    rasterizes text or vector pages: only an existing 1-bit scan image is
 *    re-encoded, and everything else in the file is carried over unchanged
 *    (proven per file before activation).
 */
export const DOCUMENT_OPTIMIZATION_JOBS = {
  optimizePdf: 'optimize-pdf',
} as const;

export interface DocumentOptimizationJobData {
  /** `document_optimizations.id`; everything else is read from the row. */
  optimizationId: string;
  /** Set while the job waits for video work to finish (epoch ms of the first wait). */
  waitingForVideoSince?: number;
}

/**
 * The job id for a row. Exactly three colon-separated parts: BullMQ refuses
 * custom ids with any other number of colons (see videos/pipeline-state.ts).
 * One id per row is what makes a duplicate enqueue a no-op.
 */
export const optimizationJobId = (optimizationId: string): string =>
  `pdfopt:row:${optimizationId}`;

/**
 * The feature switch, parsed fail-closed: ONLY the exact string `true` turns it
 * on. Read from process.env directly (like RUN_WORKERS) because the queue
 * consumer is registered at module load, before ConfigService exists.
 *
 * OFF means: uploads enqueue nothing, no consumer polls Redis for this queue,
 * and nothing about existing documents changes.
 */
export const isPdfOptimizationEnabled = (env: NodeJS.ProcessEnv = process.env): boolean =>
  env.PDF_OPTIMIZATION_ENABLED === 'true';

const positive = (value: string | undefined, fallback: number): number => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

/** Tunables, all overridable per deployment. Defaults sized for the laptop worker. */
export const pdfOptimizationSettings = (env: NodeJS.ProcessEnv = process.env) => ({
  /**
   * Jobs processed at once by one worker. Fixed at ONE: the worker shares the
   * machine with video encoding, and documents are never urgent.
   */
  concurrency: 1,
  /** Wall-clock budget for one optimizer/validator step; the child is killed after it. */
  stepTimeoutMs: positive(env.PDF_OPTIMIZATION_STEP_TIMEOUT_SECONDS, 900) * 1000,
  /** Documents larger than this are left alone (matches MAX_DOCUMENT_BYTES). */
  maxBytes: positive(env.PDF_OPTIMIZATION_MAX_BYTES, 200 * 1024 * 1024),
  /** Documents with more pages than this are left alone. */
  maxPages: positive(env.PDF_OPTIMIZATION_MAX_PAGES, 1500),
  /**
   * Address-space cap for the Python optimizer (POSIX RLIMIT_AS). Measured peak
   * on a 600 dpi A4 page: 142 MB RSS; the largest image allowed (200 Mpx)
   * needs ~450 MB. Over the cap the file is refused, never half-written.
   */
  maxRssBytes: positive(env.PDF_OPTIMIZATION_MAX_RSS_MB, 1024) * 1024 * 1024,
  /** Heap cap for the pdf.js validator (the whole pipeline passed in a 512 MB container). */
  validatorHeapMb: positive(env.PDF_OPTIMIZATION_VALIDATOR_HEAP_MB, 512),
  /**
   * Whole-process RSS cap for the validator (file buffers and decoded images
   * live outside the V8 heap). Over it, the document is left as uploaded.
   */
  validatorMaxRssMb: positive(env.PDF_OPTIMIZATION_VALIDATOR_MAX_RSS_MB, 768),
  /**
   * Video first: while any video or mobile-HLS job is active, a document job
   * waits this long and checks again, without starting.
   */
  videoYieldMs: positive(env.PDF_OPTIMIZATION_VIDEO_YIELD_SECONDS, 300) * 1000,
  /**
   * After waiting this long in total, a document runs even during an encode
   * (still at the lowest CPU/IO priority), so a permanent video backlog cannot
   * starve documents forever.
   */
  maxVideoYieldMs: positive(env.PDF_OPTIMIZATION_MAX_VIDEO_YIELD_HOURS, 12) * 3600_000,
  /** Python interpreter with pikepdf + Pillow (the Docker image provides /opt/pdfopt). */
  python: env.PDF_OPTIMIZER_PYTHON || 'python3',
  /** Directory holding pdf_optimizer.py and validate.mjs. */
  toolDir: env.PDF_OPTIMIZER_DIR || 'tools/pdf-optimizer',
  /** Scratch space; each job gets its own subdirectory, removed afterwards. */
  scratchDir: env.PDF_OPTIMIZATION_SCRATCH_DIR || '',
  /** Retries for transient failures (network, crash, timeout). Validation failures never retry. */
  attempts: Math.min(5, Math.floor(positive(env.PDF_OPTIMIZATION_ATTEMPTS, 3))),
  /** A PENDING row older than this is re-enqueued (lost enqueue). */
  pendingRequeueMs: positive(env.PDF_OPTIMIZATION_PENDING_REQUEUE_MINUTES, 15) * 60_000,
  /** A RUNNING row untouched for this long is treated as abandoned. */
  runningStaleMs: positive(env.PDF_OPTIMIZATION_RUNNING_STALE_MINUTES, 120) * 60_000,
  /** How often the worker looks for lost or abandoned rows. */
  reconcileEveryMs: positive(env.PDF_OPTIMIZATION_RECONCILE_MINUTES, 30) * 60_000,
});

export type PdfOptimizationSettings = ReturnType<typeof pdfOptimizationSettings>;

/** Is this upload a PDF? The declared type OR the extension: either is enough to look. */
export const looksLikePdf = (objectKey: string, mimeType?: string | null): boolean =>
  (mimeType ?? '').toLowerCase() === 'application/pdf' || objectKey.toLowerCase().endsWith('.pdf');

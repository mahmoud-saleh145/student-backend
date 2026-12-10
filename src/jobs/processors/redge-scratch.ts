/**
 * Scratch budgets for one Redge job, from what actually coexists on disk.
 *
 * The previous single budget, max(source x 5, duration x 2.5 MB/s) + 512 MiB,
 * sized a 68 MB, 47-minute lecture at 7.13 GiB (the duration term is ~5x the
 * whole Redge ladder bitrate) and was checked BEFORE the job looked for its
 * finished checkpoint, so a package that only needed publishing was refused
 * four times on a nearly full laptop. Evidence and the full derivation:
 * dual-pipeline-report/WORKER_FAST_REPACKAGE_FOLLOWUP_2026-12-09.md.
 *
 * A budget is what the job may still WRITE. `ScratchGuard` keeps the fixed
 * free-space floor (TRANSCODE_MIN_FREE_GB) and every other job's reservation
 * on top of it, unchanged.
 */
const MiB = 1024 * 1024;
export const REDGE_SCRATCH_SLACK = 256 * MiB;
const VIDEO_KBPS = { 480: 1200, 720: 2600 } as const;
const AUDIO_KBPS = 192;
const VBV_MARGIN = 1.15;

const encodeBound = (kbps: number, durationSeconds: number) =>
  Math.ceil(Math.max(0, durationSeconds) * kbps * 1000 / 8 * VBV_MARGIN);

/**
 * Encode path, download + prepare. Copied streams (AAC audio and at most one
 * video rung whose height equals the source) are disjoint parts of the source,
 * so together they are <= the source; every other track is bounded by maxrate.
 */
export function redgeEncodeStageBudget(sourceBytes: number, durationSeconds: number, heights: readonly (480 | 720)[] = [480, 720]) {
  const encodes = [AUDIO_KBPS, ...heights.map((h) => VIDEO_KBPS[h])].map((k) => encodeBound(k, durationSeconds));
  return 2 * sourceBytes + encodes.reduce((a, b) => a + b, 0) + REDGE_SCRATCH_SLACK;
}

/**
 * Remux path, download + demux: HLS segments, then the clear MP4s (TS overhead
 * removed, so smaller), with the segments deleted afterwards. 2.1x is one-sided.
 */
export function redgeRemuxStageBudget(hlsBytes: number) {
  return Math.ceil(hlsBytes * 2.1) + REDGE_SCRATCH_SLACK;
}

/**
 * Package + publish, from the REAL prepared track sizes: the CENC copy (~ the
 * same bytes plus per-fragment boxes) and one immutable-object readback.
 */
export function redgePackageStageBudget(preparedTrackBytes: readonly number[]) {
  const total = preparedTrackBytes.reduce((a, b) => a + b, 0);
  return Math.ceil(total * 1.02) + Math.max(0, ...preparedTrackBytes) + REDGE_SCRATCH_SLACK;
}

/** Publication-only resume: the checkpoint is already on disk; one readback can be added. */
export function redgeResumeBudget(checkpointFileBytes: readonly number[]) {
  return Math.max(0, ...checkpointFileBytes) + REDGE_SCRATCH_SLACK;
}

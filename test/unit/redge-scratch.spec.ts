import {
  REDGE_SCRATCH_SLACK, redgeEncodeStageBudget, redgePackageStageBudget, redgeRemuxStageBudget, redgeResumeBudget,
} from '../../src/jobs/processors/redge-scratch';

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;
// Real measurements (dual-pipeline-report/WORKER_FAST_REPACKAGE_FOLLOWUP_2026-12-09.md).
const physicsA = { source: 68_346_293, duration: 2849, checkpoint: [3708, 26_678_945, 25_878_918, 39_755_705] };
const internal = { source: 1_172_428_172, duration: 888, hls: 311_780_896, remuxPeak: 848 * MiB, encodePeak: 1682 * MiB,
  encodeTracks: [14_604_459, 91_733_048, 122_683_632] };

describe('Redge scratch budgets', () => {
  it('replaces the 7.13 GiB single reservation for Physics 1 (A) with under 2 GiB, and a resume with under 0.3 GiB', () => {
    const old = Math.max(physicsA.source * 5, physicsA.duration * 2_500_000) + 512 * MiB;
    expect(old / GiB).toBeCloseTo(7.13, 2);
    expect(redgeEncodeStageBudget(physicsA.source, physicsA.duration)).toBeLessThan(2 * GiB);
    expect(redgeResumeBudget(physicsA.checkpoint)).toBeLessThan(0.3 * GiB);
    expect(redgeResumeBudget(physicsA.checkpoint)).toBeGreaterThanOrEqual(Math.max(...physicsA.checkpoint));
  });

  it('covers the measured peaks of a real remux and a real encode', () => {
    expect(redgeRemuxStageBudget(internal.hls)).toBeGreaterThanOrEqual(internal.remuxPeak);
    const encodeStages = Math.max(redgeEncodeStageBudget(internal.source, internal.duration),
      redgePackageStageBudget(internal.encodeTracks) + internal.encodeTracks.reduce((a, b) => a + b, 0));
    expect(encodeStages).toBeGreaterThanOrEqual(internal.encodePeak);
  });

  it('bounds the second stage by the real prepared bytes plus one readback', () => {
    const tracks = [10 * MiB, 100 * MiB, 200 * MiB];
    expect(redgePackageStageBudget(tracks)).toBe(Math.ceil(310 * MiB * 1.02) + 200 * MiB + REDGE_SCRATCH_SLACK);
  });

  it('never assumes a stream copy is smaller than the source', () => {
    // A 3-hour 480p lecture copied verbatim: the copy alone can be the whole source.
    const source = 3 * GiB;
    expect(redgeEncodeStageBudget(source, 10_800, [480])).toBeGreaterThanOrEqual(2 * source);
  });

  it('keeps the largest and longest library lectures within the laptop headroom above its 30 GiB floor', () => {
    expect(redgeEncodeStageBudget(1.24 * GiB, 4407)).toBeLessThan(6 * GiB);
    expect(redgeEncodeStageBudget(0.26 * GiB, 7399)).toBeLessThan(6 * GiB);
  });
});

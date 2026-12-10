import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { readCheckpointHeights, verifyRedgeCheckpoint } from '../../src/jobs/processors/redge-checkpoint';
import { deriveRedgeTrackKey, type RedgeTrack } from '../../src/modules/playback/redge-keys';

const root = Buffer.alloc(32, 7).toString('base64url');
const key = (generation: string) => (track: RedgeTrack) => deriveRedgeTrackKey(root, 'video', generation, track);
const uuid = (hex: string) => hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');

async function checkpoint(generation: string, heights: number[] = [480, 720], tamper: Partial<Record<string, string>> = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'redge-ckpt-'));
  const tracks: RedgeTrack[] = ['audio', ...heights.map((h) => String(h) as RedgeTrack)];
  const name = (t: RedgeTrack) => (t === 'audio' ? 'audio.mp4' : `video-${t}.mp4`);
  const sets = tracks.map((t) => `<AdaptationSet><ContentProtection cenc:default_KID="${uuid(key(generation)(t).id.toString('hex'))}"/>` +
    `<Representation><BaseURL>${name(t)}</BaseURL><SegmentBase/></Representation></AdaptationSet>`).join('');
  await writeFile(join(dir, 'manifest.mpd'), tamper.manifest ?? `<MPD type="static"><Period>${sets}</Period></MPD>`);
  for (const t of tracks) await writeFile(join(dir, name(t)), tamper[name(t)] ?? 'ftyp....moov..tenc..moof..mdat');
  await writeFile(join(dir, 'tracks.json'), tamper.tracks ?? JSON.stringify(heights));
  return dir;
}

describe('Redge checkpoint resume', () => {
  const dirs: string[] = [];
  afterAll(() => Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))));
  const make = async (...args: Parameters<typeof checkpoint>) => { const d = await checkpoint(...args); dirs.push(d); return d; };

  it('returns null when there is no checkpoint, so a fresh job runs', async () => {
    await expect(readCheckpointHeights(join(tmpdir(), 'no-such-redge-checkpoint'))).resolves.toBeNull();
  });

  it('accepts a complete package whose key IDs are this generation’s, and returns its sizes', async () => {
    const dir = await make('gen-a');
    const heights = await readCheckpointHeights(dir);
    expect(heights).toEqual([480, 720]);
    const sizes = await verifyRedgeCheckpoint(dir, heights!, key('gen-a'));
    expect(sizes).toHaveLength(4);
  });

  it('accepts a 480-only package', async () => {
    const dir = await make('gen-a', [480]);
    await expect(verifyRedgeCheckpoint(dir, (await readCheckpointHeights(dir))!, key('gen-a'))).resolves.toHaveLength(3);
  });

  it('refuses a package made for another generation', async () => {
    const dir = await make('gen-b');
    await expect(verifyRedgeCheckpoint(dir, [480, 720], key('gen-a'))).rejects.toThrow('Redge checkpoint does not match the generation');
  });

  it('refuses a missing or unencrypted object', async () => {
    const clear = await make('gen-a', [480, 720], { 'video-720.mp4': 'ftyp moov moof mdat' });
    await expect(verifyRedgeCheckpoint(clear, [480, 720], key('gen-a'))).rejects.toThrow('does not match');
    const missing = await make('gen-a');
    await rm(join(missing, 'audio.mp4'));
    await expect(verifyRedgeCheckpoint(missing, [480, 720], key('gen-a'))).rejects.toThrow();
  });

  it.each([['[]'], ['[720]'], ['[480,480]'], ['[480,1080]'], ['{}']])('refuses tracks.json %s', async (tracks) => {
    const dir = await make('gen-a', [480, 720], { tracks });
    await expect(readCheckpointHeights(dir)).rejects.toThrow('does not match');
  });
});

import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  localizeMediaPlaylist, planRedgeRemux, prepareRedgeTracksFromHls, redgeLadder, redgeRemuxAllowed, RedgeRemuxIneligible, rungTier, type RemuxVideo,
} from '../../src/jobs/processors/redge-remux';

const id = 'cmwmqw7vx006r9701e2is4o24';
const video = (over: Partial<RemuxVideo> = {}): RemuxVideo => ({
  id, height: 818, durationSeconds: 888, encryptionKeyId: `derived:v2:r1:${id}`, hlsPrefix: `hls/${id}/`, mobileStatus: 'READY',
  renditions: [
    { height: 480, width: 1126, playlistKey: `hls/${id}/480p/index.m3u8`, sizeBytes: 105_617_680n },
    { height: 720, width: 1690, playlistKey: `hls/${id}/720p/index.m3u8`, sizeBytes: 206_163_216n },
  ],
  ...over,
});
const reason = (fn: () => unknown) => {
  try { fn(); } catch (error) { if (error instanceof RedgeRemuxIneligible) return error.reason; throw error; }
  return 'eligible';
};

describe('Redge remux eligibility', () => {
  it('plans the same 480 + 720 ladder as the encode path from READY v2 HLS', () => {
    expect(planRedgeRemux(video())).toEqual({
      heights: [480, 720],
      rungs: [
        { height: 480, playlistKey: `hls/${id}/480p/index.m3u8`, sizeBytes: 105_617_680 },
        { height: 720, playlistKey: `hls/${id}/720p/index.m3u8`, sizeBytes: 206_163_216 },
      ],
      hlsBytes: 311_780_896,
    });
  });

  it('accepts v1 keys and ignores a 1080 rung', () => {
    const plan = planRedgeRemux(video({
      encryptionKeyId: `derived:${id}`, height: 1080,
      renditions: [...video().renditions, { height: 1080, width: 1920, playlistKey: `hls/${id}/1080p/index.m3u8`, sizeBytes: 9n }],
    }));
    expect(plan.heights).toEqual([480, 720]);
  });

  it('accepts a resumable-pipeline generation prefix and requires playlists inside it', () => {
    const g = `hls/${id}/generations/p1g1/`;
    const inGen = video({ hlsPrefix: g, renditions: video().renditions.map((r) => ({ ...r, playlistKey: r.playlistKey.replace(`hls/${id}/`, g) })) });
    expect(planRedgeRemux(inGen).heights).toEqual([480, 720]);
    expect(reason(() => planRedgeRemux(video({ hlsPrefix: g })))).toBe('unexpected playlist key');
  });

  it('produces a 480-only ladder for sources below 720, like planRedgeTracks', () => {
    expect(redgeLadder(719)).toEqual([480]);
    expect(planRedgeRemux(video({ height: 480, renditions: [video().renditions[0]] })).heights).toEqual([480]);
  });

  it('reads the tier from the short side (legacy rows stored width and height swapped)', () => {
    expect(rungTier({ height: 854, width: 480 })).toBe(480);
    const swapped = video({ height: 1080, renditions: [
      { height: 854, width: 480, playlistKey: `hls/${id}/480p/index.m3u8`, sizeBytes: 1n },
      { height: 1280, width: 720, playlistKey: `hls/${id}/720p/index.m3u8`, sizeBytes: 1n },
    ] });
    expect(planRedgeRemux(swapped).heights).toEqual([480, 720]);
  });

  it.each([
    ['mobile not READY', { mobileStatus: 'PROCESSING' }, 'mobile HLS is not READY'],
    ['foreign key id', { encryptionKeyId: 'derived:other' }, 'unrecognised HLS key id'],
    ['no key id', { encryptionKeyId: null }, 'unrecognised HLS key id'],
    ['other prefix', { hlsPrefix: 'hls/other/' }, 'unexpected HLS prefix'],
    ['unknown duration', { durationSeconds: 0 }, 'source dimensions or duration unknown'],
    ['missing 720 rung for a 720p source', { renditions: [video().renditions[0]] }, 'no unique 720 rendition'],
    ['odd heights', { height: 474, renditions: [{ height: 474, width: 1112, playlistKey: `hls/${id}/474p/index.m3u8`, sizeBytes: 1n }] }, 'no unique 480 rendition'],
    ['unknown size', { renditions: video().renditions.map((r) => ({ ...r, sizeBytes: null })) }, 'rendition size unknown'],
    ['escaping playlist', { renditions: [{ ...video().renditions[0], playlistKey: `hls/${id}/../x/index.m3u8` }, video().renditions[1]] }, 'unexpected playlist key'],
  ])('falls back to encode when %s', (_name, over, why) => {
    expect(reason(() => planRedgeRemux(video(over as Partial<RemuxVideo>)))).toBe(why);
  });
});

describe('HLS playlist localisation', () => {
  const v1 = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:6', '#EXT-X-MEDIA-SEQUENCE:0', '#EXT-X-PLAYLIST-TYPE:VOD',
    '#EXT-X-KEY:METHOD=AES-128,URI="https://api.example/key?sig=x",IV=0x0123456789abcdef0123456789abcdef',
    '#EXTINF:6.0,', 'seg_000.ts', '#EXTINF:6.0,', 'seg_001.ts', '#EXT-X-ENDLIST', ''].join('\n');

  it('points every key line at the private key file and keeps the stated IV (v1: one key line)', () => {
    const { segments, local } = localizeMediaPlaylist(v1, '/scratch/hls/480/key.bin');
    expect(segments).toEqual(['seg_000.ts', 'seg_001.ts']);
    expect(local).toContain('#EXT-X-KEY:METHOD=AES-128,URI="/scratch/hls/480/key.bin",IV=0x0123456789abcdef0123456789abcdef');
    expect(local).not.toContain('api.example');
  });

  it('keeps per-segment IVs (v2 periodic rekey)', () => {
    const v2 = ['#EXTM3U', '#EXT-X-TARGETDURATION:6',
      '#EXT-X-KEY:METHOD=AES-128,URI="k",IV=0x00000000000000000000000000000000', '#EXTINF:6.0,', 'a.ts',
      '#EXT-X-KEY:METHOD=AES-128,URI="k",IV=0x00000000000000000000000000000001', '#EXTINF:6.0,', 'b.ts', '#EXT-X-ENDLIST'].join('\n');
    const { local } = localizeMediaPlaylist(v2, '/k.bin');
    expect(local.match(/URI="\/k.bin",IV=0x0+1$/m)).not.toBeNull();
    expect(local.match(/URI="\/k.bin"/g)).toHaveLength(2);
  });

  it.each([
    ['SAMPLE-AES', v1.replace('METHOD=AES-128', 'METHOD=SAMPLE-AES')],
    ['an unencrypted segment', v1.replace(/#EXT-X-KEY[^\n]*\n/, '')],
    ['a live playlist', v1.replace('#EXT-X-ENDLIST', '')],
    ['fMP4 segments', v1.replace('#EXTINF:6.0,\nseg_000.ts', '#EXT-X-MAP:URI="init.mp4"\n#EXTINF:6.0,\nseg_000.ts')],
    ['a path segment', v1.replace('seg_000.ts', '../other/seg_000.ts')],
    ['an absolute segment URL', v1.replace('seg_000.ts', 'https://evil.example/seg.ts')],
    ['not a playlist', 'hello'],
  ])('rejects %s', (_name, text) => {
    expect(() => localizeMediaPlaylist(text, '/k')).toThrow(RedgeRemuxIneligible);
  });
});

describe('remux rollout switch', () => {
  const config = (env: Record<string, string>) => ({ get: <T>(name: string) => env[name] as T | undefined });
  it('is off unless configured, then honours the allowlist exactly', () => {
    expect(redgeRemuxAllowed(config({}), id)).toBe(false);
    expect(redgeRemuxAllowed(config({ REDGE_REMUX_MODE: 'off', REDGE_REMUX_VIDEO_IDS: id }), id)).toBe(false);
    expect(redgeRemuxAllowed(config({ REDGE_REMUX_MODE: 'allowlist', REDGE_REMUX_VIDEO_IDS: `a, ${id} ,b` }), id)).toBe(true);
    expect(redgeRemuxAllowed(config({ REDGE_REMUX_MODE: 'allowlist', REDGE_REMUX_VIDEO_IDS: 'a,b' }), id)).toBe(false);
    expect(redgeRemuxAllowed(config({ REDGE_REMUX_MODE: 'allowlist' }), id)).toBe(false);
    expect(redgeRemuxAllowed(config({ REDGE_REMUX_MODE: 'on' }), id)).toBe(true);
  });
});

describe('prepareRedgeTracksFromHls failure handling', () => {
  const playlist = ['#EXTM3U', '#EXT-X-KEY:METHOD=AES-128,URI="k"', '#EXTINF:6,', 'seg0.ts', '#EXT-X-ENDLIST', ''].join(String.fromCharCode(10));
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'remux-prep-')); });
  afterEach(() => rm(dir, { recursive: true, force: true }));
  const run = (download: (dest: string) => Promise<void>) => prepareRedgeTracksFromHls({
    video: video(), plan: planRedgeRemux(video()), directory: dir,
    storage: { getObjectBuffer: async () => Buffer.from(playlist), downloadToFile: async (_b: string, _k: string, dest: string) => download(dest) } as never,
    hlsKeyRoots: { r1: Buffer.alloc(32, 7).toString('base64url') },
    // Not ffmpeg: node rejects ffmpeg's arguments and exits non-zero, like a failed decrypt.
    ffmpeg: process.execPath, ffprobe: process.execPath,
  });

  it('turns a local decrypt/demux failure into ineligibility (encode fallback) and deletes the keys', async () => {
    await expect(run((dest) => writeFile(dest, 'not a ts'))).rejects.toThrow(new RedgeRemuxIneligible('HLS decrypt/demux failed'));
    expect(await readdir(dir)).toEqual([]);
  });

  it('keeps a download failure retryable rather than falling back, and still deletes the keys', async () => {
    const error = await run(async () => { throw new Error('socket hang up'); }).catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(RedgeRemuxIneligible);
    expect(await readdir(dir)).toEqual([]);
  });
});

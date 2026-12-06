import { execFile } from 'node:child_process';
import { mkdtemp, open, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';

import type { RedgeTrack } from '../../modules/playback/redge-keys';
import type { RedgeTrackKey } from '../../modules/playback/redge-widevine.service';

const outputs = {
  audio: { name: 'audio.mp4', type: 'AUDIO', stream: 'audio' },
  '480': { name: 'video-480.mp4', type: 'VIDEO_SD', stream: 'video' },
  '720': { name: 'video-720.mp4', type: 'VIDEO_HD', stream: 'video' },
} as const;

type PackagingTrack = { track: RedgeTrack; input: string; key: RedgeTrackKey };
const run = promisify(execFile);

/** Intended for a fresh private output directory. Never log the returned arguments. */
export function buildRedgePackagingArgs(tracks: readonly PackagingTrack[]): string[] {
  const trackSet = new Set(tracks.map(({ track }) => track));
  if (!trackSet.has('audio') || trackSet.size < 2 || trackSet.size !== tracks.length) {
    throw new Error('Redge packaging requires audio and unique video renditions');
  }
  const ids = new Set<string>();
  const inputs: string[] = [];
  const keys: string[] = [];
  for (const { track, input, key } of tracks) {
    const output = outputs[track];
    const id = key.id.toString('hex');
    if (!Object.hasOwn(outputs, track) || !input || /[,\r\n\0]/.test(input) ||
        basename(input).toLowerCase() === output.name ||
        key.track !== output.type || key.id.length !== 16 || key.value.length !== 16 || ids.has(id)) {
      throw new Error('Invalid Redge packaging track');
    }
    ids.add(id);
    inputs.push(`in=${input},stream=${output.stream},output=${output.name},drm_label=${output.type}`);
    keys.push(`label=${output.type}:key_id=${id}:key=${key.value.toString('hex')}`);
  }
  return [
    ...inputs, '--enable_raw_key_encryption', '--keys', keys.join(','),
    '--protection_systems', 'Widevine', '--protection_scheme', 'cenc',
    '--clear_lead', '0', '--mpd_output', 'manifest.mpd', '--quiet',
  ];
}

/** Package pre-encoded input into fresh scratch space, with no vendor or storage calls. */
export async function packageRedgeDash(params: {
  packager: string;
  scratchRoot: string;
  tracks: readonly PackagingTrack[];
  signal?: AbortSignal;
}) {
  if (!isAbsolute(params.packager) || params.tracks.some(({ input }) => !isAbsolute(input))) {
    throw new Error('Redge packaging requires absolute tool and input paths');
  }
  const args = buildRedgePackagingArgs(params.tracks);
  const keyIndex = args.indexOf('--keys');
  const [keyFlag, keyValue] = args.splice(keyIndex, 2);
  const directory = await mkdtemp(join(params.scratchRoot, 'redge-dash-'));
  const flags = join(directory, 'keys.flags');
  try {
    // gflags reads the private file so content keys do not appear in the process arguments.
    await writeFile(flags, `${keyFlag}=${keyValue}\n`, { mode: 0o600, flag: 'wx' });
    try {
      await run(params.packager, [...args, '--flagfile=keys.flags'], {
        cwd: directory, timeout: 30 * 60_000, maxBuffer: 128 * 1024, signal: params.signal,
      });
    } catch {
      throw new Error('Redge Packager did not complete');
    } finally {
      await rm(flags, { force: true });
    }

    const manifestPath = join(directory, 'manifest.mpd');
    if ((await stat(manifestPath)).size > 256 * 1024) throw new Error('Unexpected DASH manifest size');
    const manifest = await readFile(manifestPath, 'utf8');
    const objects = params.tracks.map(({ track }) => outputs[track].name);
    const listed = Array.from(manifest.matchAll(/<BaseURL>([^<]+)<\/BaseURL>/g), ([, file]) => file);
    if (!/<MPD\b[^>]*\btype="static"/.test(manifest) || !manifest.includes('<cenc:pssh>') ||
        (manifest.match(/<cenc:pssh>/g)?.length ?? 0) < objects.length ||
        listed.length !== objects.length || objects.some((name) => !listed.includes(name))) {
      throw new Error('Unexpected DASH manifest structure');
    }
    const manifestKids = new Set(Array.from(manifest.matchAll(/cenc:default_KID="([\da-f-]+)"/gi),
      ([, kid]) => kid.replace(/-/g, '').toLowerCase()));
    if (manifestKids.size !== params.tracks.length ||
        params.tracks.some(({ key }) => !manifestKids.has(key.id.toString('hex')))) {
      throw new Error('DASH manifest key IDs do not match the generation');
    }
    for (const name of objects) {
      const file = await open(join(directory, name), 'r');
      try {
        const bytes = Buffer.alloc(512 * 1024);
        const { bytesRead } = await file.read(bytes);
        const header = bytes.subarray(0, bytesRead);
        if (!header.includes('tenc') || !header.includes('moof')) throw new Error('Invalid encrypted DASH object');
      } finally {
        await file.close();
      }
    }
    return { directory, manifestPath, objects };
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

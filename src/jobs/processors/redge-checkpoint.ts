import { open, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

import type { RedgeTrack } from '../../modules/playback/redge-keys';
import type { RedgeTrackKey } from '../../modules/playback/redge-widevine.service';

/**
 * A checkpoint is `<workDir>/redge/<generationId>-ready`: a complete, validated
 * Shaka package plus `tracks.json`, renamed into place atomically after
 * packaging. Returns its heights, or null when there is no checkpoint.
 */
export async function readCheckpointHeights(directory: string): Promise<(480 | 720)[] | null> {
  let text: string;
  try {
    text = await readFile(join(directory, 'tracks.json'), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const heights = JSON.parse(text) as unknown;
  if (!Array.isArray(heights) || !heights.length || heights.length > 2 || new Set(heights).size !== heights.length ||
      heights.some((h) => h !== 480 && h !== 720) || !heights.includes(480)) {
    throw new Error('Redge checkpoint does not match the generation');
  }
  return heights as (480 | 720)[];
}

/**
 * Before a resume publishes anything, proves the checkpoint belongs to THIS
 * generation: every expected object exists and is an encrypted fragmented MP4,
 * and the manifest's key IDs are exactly the ones derived for this video,
 * generation and track. Publication itself does not re-derive keys, so this is
 * the only guard against publishing a package made for another generation.
 * Returns the object sizes (for the resume budget). Never logs a key.
 */
export async function verifyRedgeCheckpoint(
  directory: string,
  heights: readonly (480 | 720)[],
  key: (track: RedgeTrack) => RedgeTrackKey,
): Promise<number[]> {
  const mismatch = () => new Error('Redge checkpoint does not match the generation');
  const tracks: RedgeTrack[] = ['audio', ...heights.map((h) => String(h) as RedgeTrack)];
  const names = tracks.map((track) => (track === 'audio' ? 'audio.mp4' : `video-${track}.mp4`));
  const manifestPath = join(directory, 'manifest.mpd');
  const manifestSize = (await stat(manifestPath)).size;
  if (manifestSize < 1 || manifestSize > 256 * 1024) throw mismatch();
  const manifest = await readFile(manifestPath, 'utf8');
  const listed = Array.from(manifest.matchAll(/<BaseURL>([^<]+)<\/BaseURL>/g), ([, file]) => file);
  const kids = new Set(Array.from(manifest.matchAll(/cenc:default_KID="([\da-f-]+)"/gi), ([, kid]) => kid.replace(/-/g, '').toLowerCase()));
  if (!/<MPD\b[^>]*\btype="static"/.test(manifest) || listed.length !== names.length || names.some((n) => !listed.includes(n)) ||
      kids.size !== tracks.length || tracks.some((track) => !kids.has(key(track).id.toString('hex')))) {
    throw mismatch();
  }
  const sizes = [manifestSize];
  for (const name of names) {
    const path = join(directory, name);
    const size = (await stat(path)).size;
    const file = await open(path, 'r');
    try {
      const bytes = Buffer.alloc(Math.min(size, 512 * 1024));
      const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
      const header = bytes.subarray(0, bytesRead);
      if (!header.includes('tenc') || !header.includes('moof')) throw mismatch();
    } finally {
      await file.close();
    }
    sizes.push(size);
  }
  return sizes;
}

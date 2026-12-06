import { createHmac } from 'node:crypto';

import type { RedgeTrackKey } from './redge-widevine.service';

export type RedgeTrack = 'audio' | '480' | '720';

const trackTypes = { audio: 'AUDIO', '480': 'VIDEO_SD', '720': 'VIDEO_HD' } as const;

/** Shared by the packager and license path. Persist the generation and root ID, never the key. */
export function deriveRedgeTrackKey(
  encodedRoot: string,
  videoId: string,
  generation: string,
  track: RedgeTrack,
): RedgeTrackKey {
  const root = Buffer.from(encodedRoot, 'base64url');
  if (root.length !== 32 || root.toString('base64url') !== encodedRoot ||
      !/^[a-zA-Z0-9_-]{1,64}$/.test(videoId) || !/^[a-zA-Z0-9_-]{1,64}$/.test(generation) ||
      !Object.hasOwn(trackTypes, track)) {
    throw new Error('Invalid Redge asset key configuration');
  }
  const scope = `${videoId}:${generation}:${track}`;
  const derive = (purpose: 'kid' | 'content-key') =>
    createHmac('sha256', root).update(`redge-widevine:v1:${purpose}:${scope}`).digest().subarray(0, 16);
  return { id: derive('kid'), value: derive('content-key'), track: trackTypes[track] };
}

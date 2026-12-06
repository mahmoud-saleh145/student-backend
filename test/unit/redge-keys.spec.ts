import { deriveRedgeTrackKey } from '../../src/modules/playback/redge-keys';

describe('Redge packaging and license key derivation', () => {
  const root = Buffer.alloc(32, 7).toString('base64url');
  const key = (video = 'video', generation = 'generation', track: 'audio' | '480' | '720' = 'audio') =>
    deriveRedgeTrackKey(root, video, generation, track);

  it('is reproducible and domain separates track keys and public KIDs', () => {
    const first = key();
    expect(first).toEqual(key());
    expect(first.id).toHaveLength(16);
    expect(first.value).toHaveLength(16);
    expect(first.id).not.toEqual(first.value);
    for (const other of [key('different'), key('video', 'other'), key('video', 'generation', '480'), key('video', 'generation', '720')]) {
      expect(other.id).not.toEqual(first.id);
      expect(other.value).not.toEqual(first.value);
    }
    expect(key('video', 'generation', '480').track).toBe('VIDEO_SD');
    expect(key('video', 'generation', '720').track).toBe('VIDEO_HD');
  });

  it('rejects missing secrets and unsafe metadata', () => {
    expect(() => deriveRedgeTrackKey('', 'video', 'generation', 'audio')).toThrow();
    expect(() => key('video/other')).toThrow();
    expect(() => key('video', '../other')).toThrow();
  });
});

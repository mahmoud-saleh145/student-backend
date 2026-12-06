import { buildRedgePackagingArgs } from '../../src/jobs/processors/redge-packaging';
import { deriveRedgeTrackKey } from '../../src/modules/playback/redge-keys';

describe('Redge DASH packaging', () => {
  const root = Buffer.alloc(32, 3).toString('base64url');
  const key = (track: 'audio' | '480' | '720') => deriveRedgeTrackKey(root, 'video', 'generation', track);

  it('produces one encrypted DASH presentation with independent audio and rendition keys and no clear lead', () => {
    const argv = buildRedgePackagingArgs([
      { track: 'audio', input: 'source-audio.mp4', key: key('audio') },
      { track: '480', input: '480.mp4', key: key('480') },
      { track: '720', input: '720.mp4', key: key('720') },
    ]);
    expect(argv).toEqual(expect.arrayContaining([
      'in=source-audio.mp4,stream=audio,output=audio.mp4,drm_label=AUDIO',
      'in=480.mp4,stream=video,output=video-480.mp4,drm_label=VIDEO_SD',
      'in=720.mp4,stream=video,output=video-720.mp4,drm_label=VIDEO_HD',
      '--enable_raw_key_encryption', '--protection_systems', 'Widevine', '--protection_scheme', 'cenc',
      '--clear_lead', '0', '--mpd_output', 'manifest.mpd',
    ]));
    expect(argv[argv.indexOf('--keys') + 1].split(',')).toHaveLength(3);
  });

  it('rejects ambiguous descriptors, duplicate tracks and missing audio', () => {
    const audio = { track: 'audio' as const, input: 'source-audio.mp4', key: key('audio') };
    const video = { track: '480' as const, input: '480.mp4', key: key('480') };
    expect(() => buildRedgePackagingArgs([video])).toThrow();
    expect(() => buildRedgePackagingArgs([audio, video, video])).toThrow();
    expect(() => buildRedgePackagingArgs([audio, { ...video, input: 'bad,stream=audio' }])).toThrow();
    expect(() => buildRedgePackagingArgs([audio, { ...video, key: key('720') }])).toThrow();
  });
});

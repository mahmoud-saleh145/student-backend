import { planRedgeTracks } from '../../src/jobs/processors/redge-source';

describe('Redge source preparation', () => {
  it('copies compatible 720p H.264 and AAC and encodes the lower rung', () => {
    expect(planRedgeTracks({ height: 720, videoCodec: 'h264', audioCodec: 'aac', maxGopSeconds: 4 })).toEqual({
      audio: 'copy', video: [{ height: 480, mode: 'encode' }, { height: 720, mode: 'copy' }],
    });
  });

  it('normalizes a long GOP and incompatible audio without upscaling a small source', () => {
    expect(planRedgeTracks({ height: 360, videoCodec: 'h264', audioCodec: 'opus', maxGopSeconds: 73 })).toEqual({
      audio: 'encode', video: [{ height: 480, mode: 'encode' }],
    });
  });

  it('rejects an input missing an audio track', () => {
    expect(() => planRedgeTracks({ height: 480, videoCodec: 'h264', audioCodec: '', maxGopSeconds: 3 })).toThrow();
  });
});

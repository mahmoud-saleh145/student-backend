import { rewriteRedgeManifest } from '../../src/modules/playback/redge-manifest';

describe('Redge DASH manifest delivery', () => {
  const begin = '<MPD type="static"><Period><AdaptationSet>';
  const end = '</AdaptationSet></Period></MPD>';
  const rep = (name: string) => '<Representation><BaseURL>'+name+'</BaseURL><SegmentBase indexRange="1-2"><Initialization range="0-1"/></SegmentBase></Representation>';

  it('signs only authorized media objects and escapes signed URLs', async () => {
    const sign = jest.fn(async (name: string) => 'https://example.test/'+name+'?a=1&b=2');
    const xml = await rewriteRedgeManifest(begin+rep('audio.mp4')+rep('video-480.mp4')+rep('video-720.mp4')+end, [480, 720], 480, sign);
    expect(xml).toContain('video-480.mp4?a=1&amp;b=2');
    expect(xml).not.toContain('video-720.mp4');
    expect(sign.mock.calls.flat()).toEqual(['audio.mp4', 'video-480.mp4']);
  });

  it.each(['../audio.mp4', 'https://other.test/audio.mp4', 'audio.mp4?secret=1'])('rejects an unexpected object reference (%s)', async (name) => {
    const sign = jest.fn();
    await expect(rewriteRedgeManifest(begin+rep(name)+rep('video-480.mp4')+end, [480], null, sign)).rejects.toThrow();
    expect(sign).not.toHaveBeenCalled();
  });
});

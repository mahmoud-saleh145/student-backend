import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { publishRedgeGeneration } from '../../src/jobs/processors/redge-publication';

describe('Redge generation publication', () => {
  let directory: string;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'redge-publish-'));
    await Promise.all(['audio.mp4', 'video-480.mp4', 'manifest.mpd'].map((name) => writeFile(join(directory, name), name)));
  });
  afterEach(async () => rm(directory, { recursive: true, force: true }));

  const destination = { videoId: 'video1', generationId: 'gen1', sourceKey: 'uploads/source.mp4', directory: '', heights: [480] };
  function storage() {
    const files = new Map<string, number>();
    return {
      putFile: jest.fn(async ({ objectKey }: { objectKey: string }) => {
        const sizeBytes = objectKey.split('/').at(-1)!.length;
        files.set(objectKey, sizeBytes);
        return { sizeBytes };
      }),
      objectSizeStrict: jest.fn(async (_bucket: string, key: string) => files.get(key) ?? null),
    };
  }

  it('uploads immutable tracks before the manifest and only then commits READY', async () => {
    const store = storage();
    const updateMany = jest.fn(async (_params: unknown) => {
      expect(store.objectSizeStrict).toHaveBeenCalledTimes(3);
      return { count: 1 };
    });
    await publishRedgeGeneration({ ...destination, directory }, store, { updateMany });
    expect(store.putFile.mock.calls.map(([entry]) => entry)).toEqual(
      ['audio.mp4', 'video-480.mp4', 'manifest.mpd'].map((file) => expect.objectContaining({
        bucket: 'media', objectKey: 'dash/video1/gen1/' + file, ifNoneMatch: true,
      })),
    );
    expect(updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        id: 'gen1', videoId: 'video1', status: 'PROCESSING',
        video: expect.objectContaining({ sourceKey: 'uploads/source.mp4', deletedAt: null }),
      }),
      data: expect.objectContaining({ status: 'READY', publishedAt: expect.any(Date) }),
    }));
  });

  it('never publishes an incomplete or stale generation', async () => {
    const store = storage();
    const updateMany = jest.fn(async (_params: unknown) => ({ count: 0 }));
    store.objectSizeStrict.mockResolvedValueOnce(0);
    await expect(publishRedgeGeneration({ ...destination, directory }, store, { updateMany })).rejects.toThrow();
    expect(updateMany).not.toHaveBeenCalled();
    await expect(publishRedgeGeneration({ ...destination, directory }, storage(), { updateMany })).rejects.toThrow();
  });
  it('does not overwrite a previously uploaded object or publish on collision', async () => {
    const store = storage();
    const updateMany = jest.fn(async (_params: unknown) => ({ count: 1 }));
    store.putFile.mockRejectedValueOnce(new Error('Precondition failed'));
    await expect(publishRedgeGeneration({ ...destination, directory }, store, { updateMany })).rejects.toThrow('Precondition failed');
    expect(store.putFile).toHaveBeenCalledTimes(1);
    expect(store.objectSizeStrict).not.toHaveBeenCalled();
    expect(updateMany).not.toHaveBeenCalled();
  });
});

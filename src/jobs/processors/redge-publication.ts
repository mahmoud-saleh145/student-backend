import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { rm, stat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

import type { Prisma } from '@prisma/client';
import type { StorageService } from '../../modules/storage/storage.service';

type PublicationStorage = Pick<StorageService, 'putFile' | 'objectSizeStrict'> & Partial<Pick<StorageService, 'downloadToFile'>>;

async function digest(path: string) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

export type RedgePublication = {
  videoId: string;
  generationId: string;
  sourceKey: string;
  directory: string;
  heights: readonly number[];
};

/** Call only with a validated package and an exclusively owned output generation. */
export async function publishRedgeGeneration(
  input: RedgePublication,
  storage: PublicationStorage,
  assets: { updateMany(args: Prisma.RedgeDashAssetUpdateManyArgs): Promise<{ count: number }> },
): Promise<void> {
  const identifier = /^[a-zA-Z0-9_-]{1,64}$/;
  if (!identifier.test(input.videoId) || !identifier.test(input.generationId) ||
      !input.sourceKey || !isAbsolute(input.directory) || !input.heights.length ||
      new Set(input.heights).size !== input.heights.length ||
      input.heights.some((height) => height !== 480 && height !== 720)) {
    throw new Error('Invalid DASH output generation');
  }

  const prefix = `dash/${input.videoId}/${input.generationId}`;
  const files = ['audio.mp4', ...input.heights.map((height) => `video-${height}.mp4`), 'manifest.mpd'];
  const local = await Promise.all(files.map(async (file) => {
    const path = join(input.directory, file);
    const info = await stat(path);
    if (!info.isFile() || info.size < 1) throw new Error('Incomplete DASH package');
    return { file, path, size: info.size };
  }));

  for (const { file, path, size } of local) {
    const objectKey = `${prefix}/${file}`;
    try {
      await storage.putFile({
      bucket: 'media',
      objectKey,
      filePath: path,
      contentType: file === 'manifest.mpd' ? 'application/dash+xml' : file === 'audio.mp4' ? 'audio/mp4' : 'video/mp4',
      ifNoneMatch: true,
      });
    } catch (error) {
      if (!storage.downloadToFile || (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode !== 412) {
        throw error;
      }
      const readback = join(input.directory, 'readback-' + randomUUID());
      try {
        if (await storage.objectSizeStrict('media', objectKey) !== size) throw new Error('Immutable DASH object size differs');
        await storage.downloadToFile('media', objectKey, readback, { maxStalledAttempts: 1 });
        if (await digest(path) !== await digest(readback)) throw new Error('Immutable DASH object content differs');
      } finally {
        await rm(readback, { force: true });
      }
    }
    if (await storage.objectSizeStrict('media', objectKey) !== size) {
      throw new Error('DASH object size verification failed');
    }
  }

  const { count } = await assets.updateMany({
    where: {
      id: input.generationId,
      videoId: input.videoId,
      objectPrefix: prefix,
      status: 'PROCESSING',
      publishedAt: null,
      video: { sourceKey: input.sourceKey, deletedAt: null, status: { not: 'ARCHIVED' } },
    },
    data: { status: 'READY', heights: [...input.heights], publishedAt: new Date() },
  });
  if (count !== 1) throw new Error('DASH generation is no longer current');
}

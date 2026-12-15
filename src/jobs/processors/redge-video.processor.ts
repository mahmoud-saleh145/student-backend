import { Processor, WorkerHost } from '@nestjs/bullmq';
import { ConfigService } from '@nestjs/config';
import { VideoStatus } from '@prisma/client';
import { UnrecoverableError, type Job } from 'bullmq';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';

import type { VideoConfig } from '../../config/configuration';
import { PrismaService } from '../../database/prisma.service';
import { deriveRedgeTrackKey } from '../../modules/playback/redge-keys';
import { StorageService } from '../../modules/storage/storage.service';
import { redgePrivateUploadFilter, redgePrivateUploadScope } from '../../modules/videos/redge-private-upload';
import { redgeJobId, settleFailedRedgeUpload, type RedgeJob } from '../../modules/videos/redge-upload-queue.service';
import { QUEUE_NAMES } from '../queue.constants';
import { packageRedgeDash } from './redge-packaging';
import { publishRedgeGeneration } from './redge-publication';
import { prepareRedgeTracks } from './redge-source';
import { ScratchGuard } from './scratch-guard';

@Processor(QUEUE_NAMES.redgeVideo, { concurrency: 1, lockDuration: 120_000, maxStalledCount: 2 })
export class RedgeVideoProcessor extends WorkerHost {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly config: ConfigService,
    private readonly scratch: ScratchGuard,
  ) { super(); }

  async process(job: Job<RedgeJob>) {
    const { generationId, retryNumber = 0 } = job.data;
    const enabled = this.config.get('REDGE_AUTO_PROCESS') === 'true' || this.config.get('REDGE_MANUAL_PROCESS') === 'true';
    const scope = enabled ? undefined : redgePrivateUploadScope(this.config.get('REDGE_PRIVATE_AUTO_UPLOAD'));
    if ((!enabled && !scope) || !/^[\da-f]{64}$/.test(generationId) || (!Number.isSafeInteger(retryNumber) || retryNumber < 0 || job.id !== redgeJobId(generationId, retryNumber))) {
      throw new UnrecoverableError('Redge worker is disabled or its intent is invalid');
    }
    const asset = await this.prisma.redgeDashAsset.findUnique({
      where: { id: generationId },
      include: { video: { select: { sourceKey: true, sourceSizeBytes: true, durationSeconds: true, deletedAt: true, status: true } } },
    });
    if (!asset || (asset.retryNumber ?? 0) !== retryNumber || asset.status === 'FAILED') return;
    if (scope && (asset.videoId !== scope.videoId || !asset.sourceKey || !await this.prisma.video.findFirst({
      where: { ...redgePrivateUploadFilter(scope), sourceKey: asset.sourceKey },
      select: { id: true },
    }))) throw new UnrecoverableError('Redge job is outside the active private upload scope');
    const publishVideoReadiness = () => this.prisma.video.updateMany({
      where: {
        id: asset.videoId, sourceKey: asset.sourceKey, drmProvider: 'redge', deletedAt: null,
        status: { in: [VideoStatus.UPLOADING, VideoStatus.QUEUED, VideoStatus.PROCESSING, VideoStatus.FAILED] },
      },
      data: { status: VideoStatus.READY },
    });
    if (asset.status === 'READY') {
      await publishVideoReadiness();
      return;
    }
    const fail = async () => {
      await this.prisma.redgeDashAsset.updateMany({
        where: { id: asset.id, retryNumber, status: { in: ['QUEUED', 'PROCESSING'] } }, data: { status: 'FAILED' },
      });
      await settleFailedRedgeUpload(this.prisma, asset.id);
    };
    const sourceKey = asset.sourceKey;
    if (!sourceKey || asset.video.sourceKey !== sourceKey || asset.video.deletedAt || asset.video.status === VideoStatus.ARCHIVED) {
      await fail();
      throw new UnrecoverableError('Source revision is no longer available');
    }

    const cfg = this.config.getOrThrow<VideoConfig>('video');
    const packager = this.config.get<string>('REDGE_PACKAGER_PATH');
    const root = this.config.get<string>(`REDGE_KEY_ROOT_${asset.rootId.toUpperCase()}`) ?? '';
    // A generation keeps the root it was created under. A worker missing that
    // root must not claim it: retrying later on a correctly configured worker
    // is safe, while failing it would strand an otherwise valid generation.
    if (!root) throw new Error(`Redge key root "${asset.rootId}" is not configured on this worker`);
    const claimed = await this.prisma.redgeDashAsset.updateMany({
      where: { id: asset.id, retryNumber, status: { in: ['QUEUED', 'PROCESSING'] } }, data: { status: 'PROCESSING' },
    });
    if (claimed.count !== 1) return;

    const base = resolve(cfg.workDir, 'redge');
    const checkpoint = join(base, asset.id + '-ready');
    let stage = 'preflight';
    let attempt: string | undefined;
    let release: (() => Promise<void>) | undefined;
    let stopWatch: (() => void) | undefined;
    try {
      if (!packager || !isAbsolute(packager)) throw new Error('Redge packager is not configured');
      const key = (track: 'audio' | '480' | '720') => deriveRedgeTrackKey(root, asset.videoId, asset.id, track);
      const audioKey = key('audio');
      await mkdir(base, { recursive: true, mode: 0o700 });
      const sourceBytes = await this.storage.objectSizeStrict('uploads', sourceKey);
      if (!sourceBytes || (asset.video.sourceSizeBytes && BigInt(sourceBytes) !== asset.video.sourceSizeBytes)) {
        await fail();
        throw new UnrecoverableError('Source object is missing or changed');
      }
      const budget = Math.max(sourceBytes * 5, asset.video.durationSeconds * 2_500_000) + 512 * 1024 * 1024;
      if (!(await this.scratch.assess(base, budget)).ok) throw new Error('Redge scratch capacity is insufficient');
      release = await this.scratch.reserve('redge-' + asset.id, budget);
      const abort = new AbortController();
      stopWatch = this.scratch.watch(base, () => abort.abort());

      let heights: number[];
      try {
        heights = JSON.parse(await readFile(join(checkpoint, 'tracks.json'), 'utf8')) as number[];
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        attempt = await mkdtemp(join(base, 'attempt-'));
        const source = join(attempt, 'source');
        stage = 'source download';
        await this.storage.downloadToFile('uploads', sourceKey, source);
        abort.signal.throwIfAborted();
        stage = 'source preparation';
        const prepared = await prepareRedgeTracks({ source, directory: attempt, ffmpeg: cfg.ffmpegPath, ffprobe: cfg.ffprobePath, signal: abort.signal });
        stage = 'DASH packaging';
        const output = await packageRedgeDash({
          packager, scratchRoot: attempt, signal: abort.signal,
          tracks: [{ track: 'audio', input: prepared.audioPath, key: audioKey }, ...prepared.renditions.map(({ height, path }) => {
            const track = height === 480 ? '480' : '720';
            return { track, input: path, key: key(track) } as const;
          })],
        });
        heights = prepared.renditions.map(({ height }) => height);
        await writeFile(join(output.directory, 'tracks.json'), JSON.stringify(heights), { flag: 'wx', mode: 0o600 });
        await rename(output.directory, checkpoint);
      }
      abort.signal.throwIfAborted();
      stage = 'publication';
      await publishRedgeGeneration({ videoId: asset.videoId, generationId, sourceKey, directory: checkpoint, heights },
        this.storage, this.prisma.redgeDashAsset);
      await publishVideoReadiness();
      await rm(checkpoint, { recursive: true, force: true }).catch(() => undefined);
    } catch (error) {
      if (error instanceof UnrecoverableError) throw error;
      if (job.attemptsMade + 1 >= (job.opts.attempts ?? 1)) await fail();
      const detail = error instanceof Error && [
        'Redge Packager did not complete',
        'Unexpected DASH manifest structure',
        'DASH manifest key IDs do not match the generation',
        'Invalid encrypted DASH object',
      ].includes(error.message) ? ' (' + error.message + ')' : '';
      throw new Error('Redge DASH processing failed during ' + stage + detail);
    } finally {
      stopWatch?.();
      await release?.().catch(() => undefined);
      if (attempt) await rm(attempt, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

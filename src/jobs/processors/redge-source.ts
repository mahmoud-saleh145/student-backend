import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
type Height = 480 | 720;
type SourceProfile = { height: number; videoCodec: string; audioCodec: string; maxGopSeconds: number };
type Mode = 'copy' | 'encode';

export function planRedgeTracks(profile: SourceProfile): {
  audio: Mode; video: { height: Height; mode: Mode }[];
} {
  if (!Number.isSafeInteger(profile.height) || profile.height <= 0 || !profile.videoCodec || !profile.audioCodec) {
    throw new Error('Source requires a video and audio track');
  }
  const heights: Height[] = profile.height >= 720 ? [480, 720] : [480];
  return {
    audio: profile.audioCodec === 'aac' ? 'copy' : 'encode',
    video: heights.map((height) => ({
      height,
      mode: profile.videoCodec === 'h264' && profile.height === height && profile.maxGopSeconds <= 12 ? 'copy' : 'encode',
    })),
  };
}

export async function prepareRedgeTracks(options: {
  source: string; directory: string; ffmpeg: string; ffprobe: string; signal?: AbortSignal;
}) {
  const { source, directory, ffmpeg, ffprobe, signal } = options;
  const probe = async (args: string[]) => run(ffprobe, [
    '-v', 'error', ...args, '-of', 'json', source,
  ], { signal, timeout: 10 * 60_000, maxBuffer: 16 * 1024 * 1024 });
  const { streams, format } = JSON.parse((await probe([
    '-show_entries', 'stream=codec_name,codec_type,height:format=duration',
  ])).stdout) as { streams: { codec_name: string; codec_type: string; height?: number }[]; format?: { duration?: string } };
  const video = streams.find((stream) => stream.codec_type === 'video');
  const audio = streams.find((stream) => stream.codec_type === 'audio');
  let maxGopSeconds = Infinity;
  if (video?.codec_name === 'h264') {
    const { frames } = JSON.parse((await probe([
      '-select_streams', 'v:0', '-skip_frame', 'nokey', '-show_entries', 'frame=best_effort_timestamp_time',
    ])).stdout) as { frames?: { best_effort_timestamp_time?: string }[] };
    const times = (frames ?? []).map((frame) => Number(frame.best_effort_timestamp_time)).filter(Number.isFinite);
    const duration = Number(format?.duration);
    if (times.length && Number.isFinite(duration) && duration > 0) {
      maxGopSeconds = Math.max(0, duration - times[times.length - 1]);
      for (let i = 1; i < times.length; i++) maxGopSeconds = Math.max(maxGopSeconds, times[i] - times[i - 1]);
    }
  }
  const plan = planRedgeTracks({
    height: video?.height ?? 0, videoCodec: video?.codec_name ?? '', audioCodec: audio?.codec_name ?? '', maxGopSeconds,
  });
  const convert = (args: string[]) => run(ffmpeg, [
    '-nostdin', '-v', 'error', '-n', '-i', source, ...args,
  ], { signal, timeout: 3 * 60 * 60_000, maxBuffer: 1024 * 1024 });
  const audioPath = join(directory, 'input-audio.mp4');
  await convert(['-map', '0:a:0', '-vn', '-c:a', plan.audio === 'copy' ? 'copy' : 'aac',
    ...(plan.audio === 'encode' ? ['-b:a', '128k', '-ac', '2'] : []), audioPath]);
  const renditions: { height: Height; path: string }[] = [];
  for (const rendition of plan.video) {
    const path = join(directory, `input-${rendition.height}.mp4`);
    const encoding = rendition.mode === 'copy' ? ['-c:v', 'copy'] : [
      '-vf', `scale=-2:min(ih\\,${rendition.height})`, '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
      '-preset', 'veryfast', '-crf', '23', '-maxrate', rendition.height === 720 ? '2600k' : '1200k',
      '-bufsize', rendition.height === 720 ? '5200k' : '2400k', '-force_key_frames', 'expr:gte(t,n_forced*4)', '-threads', '2',
    ];
    await convert(['-map', '0:v:0', '-an', ...encoding, path]);
    renditions.push({ height: rendition.height, path });
  }
  return { audioPath, renditions };
}

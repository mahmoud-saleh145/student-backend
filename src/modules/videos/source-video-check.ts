/**
 * Does an uploaded MP4/MOV actually contain a video?
 *
 * On 2026-12-17 a lecture was uploaded with 30 minutes of sound and ONE video
 * frame. The file was complete, so it was accepted, and every processing
 * attempt then failed in the worker with an ffmpeg message nobody could act
 * on. This reads the file's index (the `moov` box) with a few ranged reads, so
 * the API can say so while the teacher is still on the upload screen.
 *
 * It only rejects what is certainly unusable. Anything it does not understand
 * (another container, a fragmented file, an odd index) is `unknown`, and the
 * caller lets it through: the worker still has the last word.
 */
export type SourceVideoProblem = 'incomplete' | 'no-video' | 'video-too-short';

export type SourceVideoVerdict =
  | { verdict: 'ok' }
  | { verdict: 'unknown'; why: string }
  | { verdict: 'unusable'; problem: SourceVideoProblem; videoSeconds?: number; audioSeconds?: number };

/** Reads the bytes `start..end`, both inclusive. */
export type RangeReader = (start: number, end: number) => Promise<Buffer>;

/** Far above a real index (a 5-hour lecture is a few MB), and safe on a small API host. */
const MAX_INDEX_BYTES = 16 * 1024 * 1024;
const MAX_TOP_LEVEL_BOXES = 64;
/** How the file may begin for it to be treated as MP4/MOV at all. */
const FIRST_BOXES = new Set(['ftyp', 'moov', 'mdat', 'wide', 'free', 'skip', 'pnot']);

interface Box {
  type: string;
  /** First byte of the content, after the header. */
  body: number;
  /** One past the last byte. May lie beyond the data when the file is cut short. */
  end: number;
}

/** One box header, or null when the bytes cannot be one. `base` is the offset of `data[at]`. */
function readBox(data: Buffer, at: number, base: number, limit: number): Box | null {
  if (at + 8 > data.length) return null;
  const type = data.toString('latin1', at + 4, at + 8);
  let size = data.readUInt32BE(at);
  let header = 8;
  if (size === 1) {
    if (at + 16 > data.length) return null;
    size = Number(data.readBigUInt64BE(at + 8));
    header = 16;
  } else if (size === 0) {
    size = limit - base; // "to the end of the file"
  }
  if (!Number.isSafeInteger(size) || size < header) return null;
  return { type, body: base + header, end: base + size };
}

/** The direct children of `data[start..end)`; null when they do not parse. */
function children(data: Buffer, start: number, end: number): Box[] | null {
  const boxes: Box[] = [];
  let at = start;
  // QuickTime may close a container with a 32-bit zero.
  while (at + 8 <= end) {
    const box = readBox(data, at, at, end);
    if (!box || box.end > end) return null;
    boxes.push(box);
    at = box.end;
  }
  return boxes;
}

interface Track {
  kind: string;
  samples: number | null;
  seconds: number | null;
}

function readTrack(moov: Buffer, trak: Box): Track | null {
  const inside = (parent: Box, type: string): Box | undefined =>
    children(moov, parent.body, parent.end)?.find((box) => box.type === type);

  const mdia = inside(trak, 'mdia');
  const hdlr = mdia && inside(mdia, 'hdlr');
  if (!mdia || !hdlr || hdlr.end - hdlr.body < 12) return null;
  const kind = moov.toString('latin1', hdlr.body + 8, hdlr.body + 12);

  let seconds: number | null = null;
  const mdhd = inside(mdia, 'mdhd');
  if (mdhd) {
    const long = moov[mdhd.body] === 1;
    if (mdhd.end - mdhd.body >= (long ? 32 : 20)) {
      const timescale = moov.readUInt32BE(mdhd.body + (long ? 20 : 12));
      const duration = long ? Number(moov.readBigUInt64BE(mdhd.body + 24)) : moov.readUInt32BE(mdhd.body + 16);
      // All ones means "not known".
      const known = long ? Number.isSafeInteger(duration) : duration !== 0xffffffff;
      if (timescale > 0 && known) seconds = duration / timescale;
    }
  }

  const minf = inside(mdia, 'minf');
  const stbl = minf && inside(minf, 'stbl');
  const sizes = stbl && (inside(stbl, 'stsz') ?? inside(stbl, 'stz2'));
  const samples = sizes && sizes.end - sizes.body >= 12 ? moov.readUInt32BE(sizes.body + 8) : null;
  return { kind, samples, seconds };
}

function judgeIndex(moov: Buffer): SourceVideoVerdict {
  const boxes = children(moov, 0, moov.length);
  if (!boxes) return { verdict: 'unknown', why: 'unreadable index' };
  // Fragmented files keep their sample counts elsewhere; `cmov` is a compressed index.
  if (boxes.some((box) => box.type === 'mvex' || box.type === 'cmov')) {
    return { verdict: 'unknown', why: 'fragmented or compressed index' };
  }
  const tracks = boxes.filter((box) => box.type === 'trak').map((trak) => readTrack(moov, trak));
  if (tracks.length === 0 || tracks.some((track) => track === null)) {
    return { verdict: 'unknown', why: 'unreadable track' };
  }

  const known = tracks as Track[];
  const videos = known.filter((track) => track.kind === 'vide');
  if (videos.length === 0) return { verdict: 'unusable', problem: 'no-video' };
  if (videos.some((track) => track.samples === null)) return { verdict: 'unknown', why: 'unreadable video track' };

  const frames = Math.max(...videos.map((track) => track.samples as number));
  if (frames === 0) return { verdict: 'unusable', problem: 'no-video' };
  if (videos.some((track) => track.seconds === null)) return { verdict: 'unknown', why: 'video duration not known' };

  const videoSeconds = Math.max(...videos.map((track) => track.seconds as number));
  const audioSeconds = Math.max(0, ...known.filter((track) => track.kind === 'soun').map((track) => track.seconds ?? 0));
  // Both have to agree before a file is refused. A slide that is on screen for
  // minutes is few frames but a long duration, and a wrong duration field over
  // a normal number of frames is not a missing picture.
  if (audioSeconds - videoSeconds > 10 && videoSeconds < audioSeconds / 10 && frames < audioSeconds) {
    return { verdict: 'unusable', problem: 'video-too-short', videoSeconds, audioSeconds };
  }
  return { verdict: 'ok' };
}

export async function checkSourceVideo(read: RangeReader, size: number): Promise<SourceVideoVerdict> {
  let at = 0;
  for (let i = 0; i < MAX_TOP_LEVEL_BOXES; i += 1) {
    if (at + 8 > size) {
      return at === 0 ? { verdict: 'unknown', why: 'too small' } : { verdict: 'unusable', problem: 'incomplete' };
    }
    const box = readBox(await read(at, Math.min(at + 15, size - 1)), 0, at, size);
    if (i === 0 && (!box || !FIRST_BOXES.has(box.type))) return { verdict: 'unknown', why: 'not MP4/MOV' };
    if (!box) return { verdict: 'unknown', why: 'unreadable structure' };
    if (box.type === 'moov') {
      if (box.end > size) return { verdict: 'unusable', problem: 'incomplete' };
      if (box.end - box.body > MAX_INDEX_BYTES) return { verdict: 'unknown', why: 'index too large' };
      if (box.end === box.body) return { verdict: 'unknown', why: 'empty index' };
      return judgeIndex(await read(box.body, box.end - 1));
    }
    if (box.type === 'moof') return { verdict: 'unknown', why: 'fragmented' };
    at = box.end;
  }
  return { verdict: 'unknown', why: 'too many boxes' };
}

const length = (seconds: number): string =>
  seconds < 60 ? `${Math.round(seconds)} seconds` : `${Math.round(seconds / 60)} minutes`;

/** What the teacher is told. Each one says that sending the same file again will not help. */
export function sourceVideoProblemMessage(found: Extract<SourceVideoVerdict, { verdict: 'unusable' }>): string {
  const remedy = 'Play the file on your computer, export it again as MP4, and upload the new file. Uploading the same file again will not work.';
  switch (found.problem) {
    case 'incomplete':
      return `This video file is incomplete and cannot be played. ${remedy}`;
    case 'no-video':
      return `This file has no video picture in it, only other content such as sound. ${remedy}`;
    case 'video-too-short':
      return (
        `This file has ${length(found.audioSeconds ?? 0)} of sound but almost no video picture ` +
        `(${length(found.videoSeconds ?? 0)}). ${remedy}`
      );
  }
}

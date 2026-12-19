import { checkSourceVideo, sourceVideoProblemMessage } from 'src/modules/videos/source-video-check';
import { VideosService } from 'src/modules/videos/videos.service';

/**
 * A file with sound and (almost) no picture is refused when the upload is
 * confirmed. The case it exists for: 2026-12-17, 1816.9 s of audio and one
 * video frame, which failed in the worker on every retry.
 */

const box = (type: string, ...content: Buffer[]) => {
  const body = Buffer.concat(content);
  const header = Buffer.alloc(8);
  header.writeUInt32BE(body.length + 8, 0);
  header.write(type, 4, 'latin1');
  return Buffer.concat([header, body]);
};
const u32 = (...values: number[]) => {
  const out = Buffer.alloc(values.length * 4);
  values.forEach((value, i) => out.writeUInt32BE(value, i * 4));
  return out;
};

interface TrackSpec {
  kind: 'vide' | 'soun';
  samples: number;
  seconds: number;
  /** 64-bit durations, as written for long recordings. */
  long?: boolean;
  unknownDuration?: boolean;
}

function trak({ kind, samples, seconds, long, unknownDuration }: TrackSpec) {
  const scale = 1000;
  const duration = unknownDuration ? 0xffffffff : Math.round(seconds * scale);
  const mdhd = long
    ? box('mdhd', Buffer.from([1, 0, 0, 0]), u32(0, 0, 0, 0, scale, 0, duration, 0))
    : box('mdhd', u32(0, 0, 0, scale, duration, 0));
  const hdlr = box('hdlr', u32(0, 0), Buffer.from(kind, 'latin1'), u32(0, 0, 0));
  return box('trak', box('mdia', mdhd, hdlr, box('minf', box('stbl', box('stsz', u32(0, 0, samples))))));
}

const ftyp = box('ftyp', Buffer.from('isom', 'latin1'), u32(0));
const moov = (...tracks: TrackSpec[]) => box('moov', box('mvhd', u32(0)), ...tracks.map(trak));
const mdat = box('mdat', Buffer.alloc(64));

const BROKEN = moov({ kind: 'vide', samples: 1, seconds: 0.033 }, { kind: 'soun', samples: 78_247, seconds: 1816.891 });
const GOOD = moov({ kind: 'vide', samples: 54_000, seconds: 1800 }, { kind: 'soun', samples: 77_000, seconds: 1800 });

const check = (...parts: Buffer[]) => {
  const file = Buffer.concat(parts);
  return checkSourceVideo(async (start, end) => file.subarray(start, end + 1), file.length);
};

describe('checkSourceVideo', () => {
  it('refuses half an hour of sound with a single video frame', async () => {
    expect(await check(ftyp, mdat, BROKEN)).toMatchObject({ verdict: 'unusable', problem: 'video-too-short' });
  });

  it.each([
    ['index at the end', [ftyp, mdat, GOOD]],
    ['index at the start', [ftyp, GOOD, mdat]],
    ['no sound track', [ftyp, moov({ kind: 'vide', samples: 300, seconds: 10 }), mdat]],
    ['64-bit durations', [ftyp, moov({ kind: 'vide', samples: 54_000, seconds: 1800, long: true }, { kind: 'soun', samples: 9, seconds: 1800, long: true })]],
    ['one slide shown throughout', [ftyp, moov({ kind: 'vide', samples: 1, seconds: 1800 }, { kind: 'soun', samples: 9, seconds: 1800 })]],
    ['a wrong duration over normal frames', [ftyp, moov({ kind: 'vide', samples: 54_000, seconds: 0 }, { kind: 'soun', samples: 9, seconds: 1800 })]],
    ['sound that runs on after the picture', [ftyp, moov({ kind: 'vide', samples: 9_000, seconds: 300 }, { kind: 'soun', samples: 9, seconds: 900 })]],
  ])('accepts a usable file: %s', async (_name, parts) => {
    expect(await check(...parts)).toEqual({ verdict: 'ok' });
  });

  it('refuses a file with sound only, or with an empty video track', async () => {
    const sound: TrackSpec = { kind: 'soun', samples: 9, seconds: 60 };
    expect(await check(ftyp, moov(sound))).toMatchObject({ problem: 'no-video' });
    expect(await check(ftyp, moov({ kind: 'vide', samples: 0, seconds: 0 }, sound))).toMatchObject({ problem: 'no-video' });
  });

  it('refuses a file that was cut before its index', async () => {
    expect(await check(ftyp, mdat)).toMatchObject({ problem: 'incomplete' });
    expect(await check(ftyp, mdat.subarray(0, 30))).toMatchObject({ problem: 'incomplete' });
    expect(await check(ftyp, GOOD.subarray(0, GOOD.length - 10))).toMatchObject({ problem: 'incomplete' });
  });

  it('does not judge what it cannot read', async () => {
    const cases = [
      [Buffer.from('1a45dfa3a3428681', 'hex'), mdat], // Matroska / WebM
      [Buffer.from('RIFF\0\0\0\0AVI LIST', 'latin1')],
      [Buffer.alloc(0)],
      [ftyp, box('moov', box('mvex'), trak({ kind: 'vide', samples: 0, seconds: 0 }))],
      [ftyp, box('moov', box('trak', Buffer.from('garbage!garbage!', 'latin1')))],
      [ftyp, moov({ kind: 'vide', samples: 5, seconds: 0, unknownDuration: true }, { kind: 'soun', samples: 9, seconds: 60 })],
    ];
    for (const parts of cases) expect(await check(...parts)).toMatchObject({ verdict: 'unknown' });
  });

  it('reads only the box headers and the index, never the media', async () => {
    const read = jest.fn(async (start: number, end: number) => file.subarray(start, end + 1));
    const file = Buffer.concat([ftyp, box('mdat', Buffer.alloc(1_000_000)), GOOD]);
    await checkSourceVideo(read, file.length);
    const bytes = read.mock.calls.reduce((sum, [start, end]) => sum + end - start + 1, 0);
    expect(bytes).toBeLessThan(GOOD.length + 100);
  });
});

describe('completeUpload with the check', () => {
  const KEY = 'source/videos/v_1/a.mp4';

  function build(file: Buffer | Error, status = 'UPLOADING') {
    const update = jest.fn(async () => ({ id: 'v_1' }));
    const updateMany = jest.fn(async (_args: unknown) => ({ count: 1 }));
    const record = jest.fn(async () => 'QUEUED');
    const getObjectRange = jest.fn(async (_bucket: string, _key: string, range: string) => {
      if (file instanceof Error) throw file;
      const [start, end] = range.slice('bytes='.length).split('-').map(Number);
      return { body: file.subarray(start, end + 1), contentRange: '' };
    });
    const row = {
      id: 'v_1', courseId: 'c_1', lessonId: 'l_1', status, sourceKey: KEY,
      processingJobId: null, gumletAssetId: null, drmProvider: 'redge',
    };
    const service = new VideosService(
      { video: { findFirst: jest.fn(async () => row), update, updateMany } } as never,
      { objectSizeStrict: async () => (file instanceof Error ? 500 : file.length), getObjectRange } as never,
      { assertCanManageCourse: async () => undefined } as never,
      {} as never,
      {} as never,
      { record: async () => undefined } as never,
      { getJson: async () => null } as never,
      {} as never,
      { getOrThrow: () => ({ ladder: [480], encryptionEnabled: true }) } as never,
      {} as never,
      {} as never,
    );
    Object.assign(service, { redgeUploads: { record, acceptsUploads: () => true } });
    const complete = () => service.completeUpload('v_1', { id: 's', role: 'TEACHER' } as never);
    return { complete, record, update, updateMany, getObjectRange };
  }

  it('tells the uploader why, and queues nothing', async () => {
    const t = build(Buffer.concat([ftyp, mdat, BROKEN]));
    await expect(t.complete()).rejects.toMatchObject({
      code: 'VIDEO_FILE_UNUSABLE',
      message: expect.stringContaining('30 minutes of sound but almost no video picture'),
    });
    expect(t.record).not.toHaveBeenCalled();
    expect(t.update).not.toHaveBeenCalled();
    expect(t.updateMany).toHaveBeenCalledTimes(1);
    expect(t.updateMany).toHaveBeenCalledWith({
      where: { id: 'v_1', sourceKey: KEY, status: 'UPLOADING' },
      data: { processingError: expect.stringContaining('upload the new file') },
    });
  });

  it('queues a good file as before', async () => {
    const t = build(Buffer.concat([ftyp, mdat, GOOD]));
    await expect(t.complete()).resolves.toMatchObject({ status: 'QUEUED' });
    expect(t.record).toHaveBeenCalledWith(expect.anything(), true);
  });

  it('never blocks an upload because storage could not be read', async () => {
    await expect(build(new Error('ETIMEDOUT')).complete()).resolves.toMatchObject({ status: 'QUEUED' });
  });

  it('does not look again at a video that was already accepted', async () => {
    const t = build(Buffer.concat([ftyp, mdat, BROKEN]), 'QUEUED');
    await t.complete();
    expect(t.getObjectRange).not.toHaveBeenCalled();
  });
});

it('always says that the same file will not work', () => {
  for (const problem of ['incomplete', 'no-video', 'video-too-short'] as const) {
    expect(sourceVideoProblemMessage({ verdict: 'unusable', problem })).toContain('same file again will not work');
  }
});

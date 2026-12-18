import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { StorageService } from '../../src/modules/storage/storage.service';

/**
 * The optional Redge DASH liveness reuse in the media Worker
 * (REDGE_LIVE_CACHE_SECONDS). The REAL Worker source is evaluated and every URL
 * is signed by the REAL server signer, as in worker-delivery.spec.ts.
 *
 * Off by default: every segment asks the API. On: only a clear `live: true`
 * for the exact same grant is reused; refusals, failures and other grants
 * always ask again, and the gate stays fail-closed.
 */

const SIGNING_KEY = 'test-signing-key';
const API = 'https://api.test';
const WEB = 'https://student-web.test';
const KEY = 'dash/video/generation/video-480.mp4';
const BYTES = 'x'.repeat(100);

function loadWorker(): { fetch(req: Request, env: unknown, ctx: unknown): Promise<Response> } {
  const source = readFileSync(join(process.cwd(), 'docs/cloudflare-worker.js'), 'utf8');
  const module = { exports: {} as Record<string, unknown> };
  new Function('module', 'exports', source.replace('export default {', 'module.exports = {'))(module, module.exports);
  return module.exports as never;
}

function sign(params: { tid?: string; sessionId?: string } = {}): Promise<string> {
  const storage = Object.create(StorageService.prototype) as StorageService;
  (storage as unknown as { cfg: unknown }).cfg = { cdnBaseUrl: 'https://media.test', signingKey: SIGNING_KEY };
  return storage.signMediaUrl({
    objectKey: KEY, expiresInSeconds: 300, userId: 'usr_1',
    sessionId: params.sessionId ?? 'ses_1', deviceId: 'dev_1', ticketId: params.tid ?? 'ticket-1',
  });
}

function media() {
  return {
    get: jest.fn(async () => ({
      key: KEY, size: BYTES.length, httpEtag: '"e"', body: new Response(BYTES).body,
      range: { offset: 0, length: BYTES.length },
      writeHttpMetadata(headers: Headers) { headers.set('content-type', 'video/mp4'); },
    })),
    head: jest.fn(),
  };
}

let apiFetch: jest.Mock;
let store: Map<string, string>;
const realFetch = globalThis.fetch;
const live = (value: unknown, status = 200) => new Response(JSON.stringify({ success: true, data: { live: value } }), { status });

beforeEach(() => {
  store = new Map();
  (globalThis as unknown as { caches: unknown }).caches = {
    default: {
      match: jest.fn(async (req: Request) => (store.has(req.url) ? new Response(store.get(req.url)) : undefined)),
      put: jest.fn(async (req: Request, res: Response) => {
        expect(res.headers.get('cache-control')).toMatch(/^max-age=(?:[1-9]|10)$/);
        store.set(req.url, await res.text());
      }),
    },
  };
  apiFetch = jest.fn(async () => live(true));
  globalThis.fetch = apiFetch as never;
});

afterAll(() => {
  globalThis.fetch = realFetch;
});

function env(extra: Record<string, string> = {}) {
  return {
    MEDIA: media(), LIBRARY: media(), MEDIA_SIGNING_KEY: SIGNING_KEY, TICKET_CHECK: 'true',
    API_ORIGIN: API, WEB_ORIGINS: WEB, EDGE_LIVENESS_SECRET: 'fixture-secret', ...extra,
  };
}

async function hit(url: string, e: ReturnType<typeof env>) {
  const pending: Promise<unknown>[] = [];
  const res = await loadWorker().fetch(new Request(url, { headers: { origin: WEB } }), e, {
    waitUntil: (p: Promise<unknown>) => pending.push(p),
  });
  await Promise.all(pending);
  return res;
}

describe('Redge DASH liveness reuse (REDGE_LIVE_CACHE_SECONDS)', () => {
  it.each([undefined, '', '0', '11', '5.5', 'yes', '-1'])('is off for %p: every segment asks the API', async (value) => {
    const e = env(value === undefined ? {} : { REDGE_LIVE_CACHE_SECONDS: value });
    const url = await sign();
    for (let i = 0; i < 3; i++) expect((await hit(url, e)).status).toBe(200);
    expect(apiFetch).toHaveBeenCalledTimes(3);
    expect(store.size).toBe(0);
  });

  it('when on, reuses a clear "live" answer for the same grant only', async () => {
    const e = env({ REDGE_LIVE_CACHE_SECONDS: '5' });
    const url = await sign();
    expect((await hit(url, e)).status).toBe(200);
    expect((await hit(url, e)).status).toBe(200);
    expect(apiFetch).toHaveBeenCalledTimes(1);
    // Another ticket, or the same ticket in another session, asks again.
    expect((await hit(await sign({ tid: 'ticket-2' }), e)).status).toBe(200);
    expect((await hit(await sign({ sessionId: 'ses_2' }), e)).status).toBe(200);
    expect(apiFetch).toHaveBeenCalledTimes(3);
    const keys = [...store.keys()];
    expect(keys.every((k) => k.startsWith('https://redge-live.edu-media-gate.internal/'))).toBe(true);
    expect(keys.some((k) => k.includes('nonce') || k.includes('sig'))).toBe(false);
  });

  it.each([
    ['a refusal (403)', () => live(false), 403],
    ['a non-200 (503)', () => live(true, 503), 503],
    ['a malformed answer', () => new Response('{"live":"yes"}'), 503],
    ['a timeout or network error', () => { throw new Error('timeout'); }, 503],
  ])('never stores %s, and the next segment asks again', async (_label, answer, status) => {
    const e = env({ REDGE_LIVE_CACHE_SECONDS: '10' });
    const url = await sign();
    apiFetch.mockImplementation(async () => answer());
    expect((await hit(url, e)).status).toBe(status);
    expect((await hit(url, e)).status).toBe(status);
    expect(apiFetch).toHaveBeenCalledTimes(2);
    expect(store.size).toBe(0);
    expect(e.MEDIA.get).not.toHaveBeenCalled();
  });

  it('a revocation after a reused answer is refused as soon as the entry is gone', async () => {
    const e = env({ REDGE_LIVE_CACHE_SECONDS: '5' });
    const url = await sign();
    expect((await hit(url, e)).status).toBe(200);
    store.clear(); // the entry's max-age ran out
    apiFetch.mockImplementation(async () => live(false));
    expect((await hit(url, e)).status).toBe(403);
  });

  it('a broken cache never fails a segment that the API approves', async () => {
    (globalThis as unknown as { caches: unknown }).caches = {
      default: { match: jest.fn(async () => { throw new Error('down'); }), put: jest.fn(() => { throw new Error('down'); }) },
    };
    const e = env({ REDGE_LIVE_CACHE_SECONDS: '5' });
    expect((await hit(await sign(), e)).status).toBe(200);
    expect(apiFetch).toHaveBeenCalledTimes(1);
  });
});

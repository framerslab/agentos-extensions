/**
 * The pack's two tools as a host runs them: built by `createExtensionPack`, calling a real HTTP server that replays
 * answers in the API's shape. Only the clock is faked, to step past a wait.
 */
import { existsSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ExtensionManager, type ITool } from '@framers/agentos';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createExtensionPack, stockClient } from '../src/index.js';

const NOW = new Date('2026-12-15T09:00:00.000Z');
const LATER = '2026-12-15T09:20:00.000Z';

interface Reply {
  status?: number;
  headers?: Record<string, string>;
  body: unknown;
  /** Milliseconds to hold the reply back. */
  delay?: number;
}

interface Api {
  url: string;
  asked: { path: string; headers: IncomingHttpHeaders }[];
}

const servers: Server[] = [];
let keys = 0;

/** A server that gives each request the next reply, and the last reply to every request after it. */
async function serve(...replies: Reply[]): Promise<Api> {
  const asked: Api['asked'] = [];
  const server = createServer(async (request, response) => {
    const { status = 200, headers = {}, body, delay = 0 } = replies[Math.min(asked.length, replies.length - 1)];
    asked.push({ path: request.url ?? '', headers: request.headers });
    if (delay) await new Promise(resolve => setTimeout(resolve, delay));
    response.writeHead(status, { 'Content-Type': 'application/json', ...headers });
    response.end(typeof body === 'string' ? body : JSON.stringify(body));
  });
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/`, asked };
}

/** The pack's tools for an API address. Each call takes a key of its own unless one is given. */
function tools(url?: string, key: string | undefined = `key-${++keys}`) {
  const secrets: Record<string, string | undefined> = { 'stock.apiUrl': url, 'stock.apiKey': key };
  const pack = createExtensionPack({ options: {}, getSecret: (id: string) => secrets[id] } as never);
  return async (name: string, args: Record<string, unknown>) => {
    const tool = pack.descriptors.find(descriptor => descriptor.id === name);
    if (!tool) throw new Error(`${name} is not in the pack`);
    return (tool.payload as { execute(args: unknown, context: unknown): Promise<any> }).execute(args, {});
  };
}

/**
 * The built pack's tools, loaded by an extension manager that holds these secrets. CI builds every pack before it tests,
 * and CONTRIBUTING.md builds a pack before its tests.
 */
async function managed(secrets: Record<string, string>) {
  const built = new URL('../dist/index.js', import.meta.url);
  if (!existsSync(built)) throw new Error('dist/index.js is missing: build the pack (pnpm run build) before this test');
  const module = built.href;
  const extensions = new ExtensionManager({ secrets, manifest: { packs: [{ module }] } });
  await extensions.loadManifest();
  return async (name: string, args: Record<string, unknown>) =>
    extensions.getRegistry<ITool>('tool').getActive(name)?.payload.execute(args, {} as never);
}

const photo = {
  source: 'pexels', kind: 'photo', id: '101', title: 'Rain on a city street',
  maker: { name: 'Ana Example', url: 'https://www.pexels.com/@ana-example' },
  page: 'https://www.pexels.com/photo/rain-101/',
  licence: { id: 'pexels-license', name: 'Pexels License', url: 'https://www.pexels.com/license/' },
  credit: { text: 'Photo by Ana Example on Pexels', url: 'https://www.pexels.com/photo/rain-101/' },
  width: 4000, height: 2252, seconds: null,
  preview: { url: 'https://images.pexels.com/photos/101/small.jpeg', width: null, height: 350 },
  sizes: [
    { url: 'https://images.pexels.com/photos/101/medium.jpeg', width: 1280, height: 720, mime: 'image/jpeg', bytes: null },
    { url: 'https://images.pexels.com/photos/101/full.jpeg', width: 4000, height: 2252, mime: 'image/jpeg', bytes: null },
  ],
  origin: null, mustSave: false, addressesExpireAt: null,
};
const clip = {
  ...photo, kind: 'video', id: '202', title: 'Waves', seconds: 12,
  sizes: [{ url: 'https://videos.pexels.com/202.mp4', width: 1920, height: 1080, mime: 'video/mp4', bytes: 9000000 }],
};
const catalogued = {
  ...photo, source: 'museum', id: 'a/b?c', title: '',
  maker: { name: 'Example Museum', url: null },
  credit: { text: 'Example Museum', url: 'https://museum.example/a', copyright: '(c) Example Museum', disclaimers: ['As supplied'] },
  use: { creditRequired: true, creditWhere: 'beside', hotlinkOnly: false },
  origin: { id: 'museum', name: 'Example Museum', type: 'museum' },
};
const unsaved = { ...photo, source: 'pixabay', id: '303', mustSave: true, addressesExpireAt: '2026-12-16T09:00:00.000Z' };
const notice = { source: 'pexels', text: 'Photos and videos provided by Pexels', url: 'https://www.pexels.com' };
const fresh = { id: 'pexels', state: 'fresh', reason: null, nextPage: 2 };

const page = (items: unknown[], more: Record<string, unknown> = {}): Reply => ({
  body: { success: true, data: { kind: 'photo', page: 1, complete: true, sources: [fresh], notices: [notice], items, ...more } },
});
const refusal = (status: number, error: Record<string, unknown>, headers = {}): Reply => ({
  status, headers, body: { success: false, error },
});

beforeEach(() => {
  vi.stubEnv('STOCK_API_URL', '');
  vi.stubEnv('STOCK_API_KEY', '');
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  await Promise.all(servers.splice(0).map(server => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  })));
});

it('loads through the extension manager without its settings, and says so when it is called', async () => {
  const call = await managed({});
  for (const name of ['stock_search', 'stock_item']) {
    expect(await call(name, { query: 'rain', source: 'pexels', kind: 'photo', id: '1' }))
      .toMatchObject({ success: false, details: { code: 'NOT_CONFIGURED' } });
  }
});

it("reads its settings from the extension manager's secrets", async () => {
  const api = await serve(page([photo]));
  const call = await managed({ 'stock.apiUrl': api.url, 'stock.apiKey': 'managed-key' });

  expect(await call('stock_search', { query: 'rain' })).toMatchObject({ success: true, output: { items: [{ id: '101' }] } });
  expect(api.asked[0].headers['x-api-key']).toBe('managed-key');
});

it("tells the agent to put each credit where the item's terms of use say, a programme's credits included", () => {
  for (const { payload } of createExtensionPack({ options: {} } as never).descriptors) {
    expect((payload as ITool).description).toContain('use.creditWhere');
    expect((payload as ITool).description).toContain('in the credits of the programme');
  }
});

it('tells the agent of each tool to show the notices that come with what it gives', () => {
  // stock_item gives notices as stock_search does, and Pexels and Pixabay ask for a link to them wherever their results
  // are shown.
  for (const { payload } of createExtensionPack({ options: {} } as never).descriptors) {
    expect((payload as ITool).description).toContain('Show the notices');
  }
});

describe('stock_search', () => {
  it('asks the API with the key in a header and gives each item its files, credit, licence and schema.org fields', async () => {
    const api = await serve(page([photo, catalogued]));
    const call = tools(api.url, 'a-key');

    const result = await call('stock_search', { query: ' rain ', orientation: 'landscape', size: 'large', sources: ['pexels', 'museum'] });

    expect(result.error).toBeUndefined();
    expect(api.asked).toHaveLength(1);
    const asked = new URL(api.asked[0].path, api.url);
    expect(asked.pathname).toBe('/v1/search');
    expect(Object.fromEntries(asked.searchParams)).toEqual({
      q: 'rain', kind: 'photo', orientation: 'landscape', size: 'large', sources: 'pexels,museum', perSource: '5', page: '1',
    });
    expect(api.asked[0].headers['x-api-key']).toBe('a-key');

    const { output } = result;
    expect(output).toMatchObject({ query: 'rain', kind: 'photo', page: 1, nextPage: 2, complete: true, notices: [notice] });
    expect(output.note).toBeUndefined();
    expect(output.items[0]).toEqual({
      id: '101', source: 'pexels', kind: 'photo', title: photo.title, page: photo.page, maker: photo.maker,
      width: 4000, height: 2252,
      preview: { url: photo.preview.url, height: 350 },
      sizes: [
        { url: photo.sizes[0].url, width: 1280, height: 720, mime: 'image/jpeg' },
        { url: photo.sizes[1].url, width: 4000, height: 2252, mime: 'image/jpeg' },
      ],
      credit: photo.credit, licence: photo.licence,
      seo: {
        alt: 'Rain on a city street',
        jsonLd: {
          '@context': 'https://schema.org', '@type': 'ImageObject', name: 'Rain on a city street',
          contentUrl: photo.sizes[1].url, license: photo.licence.url, acquireLicensePage: photo.page,
          creditText: photo.credit.text,
          creator: { '@type': 'Person', name: 'Ana Example', url: photo.maker.url },
        },
      },
    });
    // What a licence asks to be shown stays on the item, and a museum is no person.
    expect(output.items[1]).toMatchObject({
      credit: catalogued.credit, use: catalogued.use,
      seo: {
        alt: 'Example Museum',
        jsonLd: { copyrightNotice: '(c) Example Museum', creator: { '@type': 'Organization', name: 'Example Museum' } },
      },
    });
  });

  it('asks for clips by length and describes them as VideoObject', async () => {
    const api = await serve(page([clip], { kind: 'video' }));

    const { output } = await tools(api.url)('stock_search', { query: 'waves', kind: 'video', minSeconds: 5, maxSeconds: 30, perSource: 10, page: 2 });

    expect(Object.fromEntries(new URL(api.asked[0].path, api.url).searchParams)).toEqual({
      q: 'waves', kind: 'video', minSeconds: '5', maxSeconds: '30', perSource: '10', page: '2',
    });
    expect(output.items[0]).toMatchObject({
      seconds: 12,
      seo: { jsonLd: { '@type': 'VideoObject', name: 'Waves', contentUrl: clip.sizes[0].url, thumbnailUrl: photo.preview.url } },
    });
  });

  it.each([
    ['both', undefined, '', 'STOCK_API_URL and STOCK_API_KEY'],
    ['the address', undefined, 'a-key', 'STOCK_API_URL'],
    ['the key', 'https://stock.example/v1', '', 'STOCK_API_KEY'],
  ])('says it is not configured without %s, and sends nothing', async (_missing, url, key, names) => {
    const fetched = vi.spyOn(globalThis, 'fetch');
    const call = tools(url, key);

    for (const [tool, args] of [['stock_search', { query: 'rain' }], ['stock_item', { source: 'pexels', kind: 'photo', id: '1' }]] as const) {
      const result = await call(tool, args);
      expect(result).toMatchObject({ success: false, details: { code: 'NOT_CONFIGURED' } });
      expect(result.error).toContain(`not configured: set ${names}.`);
    }
    expect(fetched).not.toHaveBeenCalled();
    fetched.mockRestore();
  });

  it.each(['http://stock.example/v1', 'https://user:hunter2@stock.example/v1', 'https://stock.example/v1?key=1', 'stock.example'])(
    'never sends the key to the address %s', async url => {
      const fetched = vi.spyOn(globalThis, 'fetch');
      const result = await tools(url)('stock_search', { query: 'rain' });
      expect(result).toMatchObject({ success: false, details: { code: 'NOT_CONFIGURED' } });
      expect(result.error).not.toContain('hunter2');
      expect(fetched).not.toHaveBeenCalled();
      fetched.mockRestore();
    });

  it('an empty answer is "nothing matched" only when every source answered', async () => {
    const api = await serve(page([]), page([], { complete: false, sources: [{ id: 'pexels', state: 'failed', reason: 'limited', retryAt: LATER }] }));
    const call = tools(api.url);

    expect(await call('stock_search', { query: 'qqq' })).toMatchObject({
      success: true, output: { items: [], complete: true, note: 'Nothing matched.' },
    });

    const limited = await call('stock_search', { query: 'rain' });
    expect(limited).toMatchObject({
      success: false,
      details: { code: 'INCOMPLETE', retryAt: LATER, sources: [{ id: 'pexels', state: 'failed', reason: 'limited', retryAt: LATER }] },
    });
    expect(limited.output).toBeUndefined();
    expect(limited.error).toContain(`pexels (limited, again after ${LATER})`);
    expect(limited.error).toContain('not an empty result');

    // Its one source has said when to come back, so asking before then can give nothing new.
    await call('stock_search', { query: 'rain' });
    expect(api.asked).toHaveLength(2);
    vi.setSystemTime(new Date(LATER));
    await call('stock_search', { query: 'rain' });
    expect(api.asked).toHaveLength(3);
  });

  it('asks again at once when a source that failed gave no time', async () => {
    const api = await serve(page([], { complete: false, sources: [
      { id: 'pexels', state: 'failed', reason: 'limited', retryAt: LATER }, { id: 'pixabay', state: 'failed', reason: 'timeout' },
    ] }), page([photo]));
    const call = tools(api.url);

    const failed = await call('stock_search', { query: 'rain' });
    expect(failed).toMatchObject({ success: false, details: { code: 'INCOMPLETE' } });
    expect(failed.details.retryAt).toBeUndefined();
    expect((await call('stock_search', { query: 'rain' })).success).toBe(true);
  });

  it('keeps the items of the sources that answered and says the list is partial', async () => {
    const api = await serve(page([photo], { complete: false, sources: [fresh, { id: 'pixabay', state: 'failed', reason: 'budget', retryAt: LATER }] }));

    const { success, output } = await tools(api.url)('stock_search', { query: 'rain' });

    expect(success).toBe(true);
    expect(output.items).toHaveLength(1);
    expect(output.complete).toBe(false);
    expect(output.note).toContain(`pixabay (budget, again after ${LATER})`);
  });

  it('leaves out an item that may only be shown from a saved copy, and says so', async () => {
    const api = await serve(page([photo, unsaved]), page([unsaved]));
    const call = tools(api.url);

    const some = await call('stock_search', { query: 'rain' });
    expect(some.output.items.map((item: { id: string }) => item.id)).toEqual(['101']);
    expect(some.output.note).toContain('1 left out');

    const none = await call('stock_search', { query: 'rainbow' });
    expect(none).toMatchObject({ success: true, output: { items: [] } });
    expect(none.output.note).toContain('1 left out');
    expect(none.output.note).not.toContain('Nothing matched');
  });

  it('leaves out rows it cannot show, and never takes a page of them for an empty one', async () => {
    const broken = [
      { ...photo, kind: 'hologram' },
      { ...photo, credit: { text: 'Photo by Ana Example' } },
      { ...photo, licence: undefined },
      { ...photo, sizes: [{ url: 'http://images.pexels.com/101.jpeg', mime: 'image/jpeg' }] },
      { ...photo, mustSave: undefined },
      { ...photo, use: { creditRequired: 'no', creditWhere: 'beside' } },
      { ...photo, use: { creditRequired: true, creditWhere: 'anywhere' } },
      { ...photo, addressesExpireAt: '2026-12-15T08:59:00.000Z' },
      null,
    ];
    const api = await serve(page([photo, ...broken]), page(broken));
    const call = tools(api.url);

    expect(await call('stock_search', { query: 'rain' })).toMatchObject({ success: true, output: { complete: false, items: [{ id: '101' }] } });
    expect(await call('stock_search', { query: 'snow' })).toMatchObject({ success: false, details: { code: 'INCOMPLETE' } });
  });

  it('names the field the API refused, as for a source it does not have', async () => {
    const api = await serve(refusal(400, { code: 'INVALID_REQUEST', field: 'sources' }), page([photo]));
    const call = tools(api.url);

    const result = await call('stock_search', { query: 'rain', sources: ['nowhere'] });
    expect(result).toMatchObject({ success: false, details: { code: 'INVALID_REQUEST' } });
    expect(result.error).toContain('sources');

    // Nothing is wrong with the API or the key, so the next question goes out.
    expect((await call('stock_search', { query: 'rain' })).success).toBe(true);
  });

  it('asks a question no source could answer again only at the time given', async () => {
    const api = await serve(
      refusal(503, { code: 'SOURCES_UNAVAILABLE', sources: [{ id: 'pexels', state: 'failed', reason: 'limited', retryAt: LATER }] }, { 'Retry-After': '1200' }),
      page([photo]),
    );
    const call = tools(api.url);

    for (let i = 0; i < 2; i++) {
      const result = await call('stock_search', { query: 'rain' });
      expect(result).toMatchObject({ success: false, details: { code: 'SOURCES_UNAVAILABLE', retryAt: LATER } });
      expect(result.error).toContain('pexels (limited');
    }
    expect(api.asked).toHaveLength(1);

    expect((await call('stock_search', { query: 'snow' })).success).toBe(true);
    vi.setSystemTime(new Date(LATER));
    expect((await call('stock_search', { query: 'rain' })).success).toBe(true);
    expect(api.asked).toHaveLength(3);
  });

  it.each<[string, Reply, string, number]>([
    ['a gateway page', { status: 502, body: '<h1>Bad gateway</h1>' }, 'NO_ANSWER', 60],
    ['an answer that is not the API\'s', { body: { ok: true } }, 'NO_ANSWER', 60],
    ['a refused key', refusal(401, { code: 'KEY_REQUIRED' }), 'KEY_REQUIRED', 60],
    ['too many requests', refusal(429, { code: 'TOO_MANY_REQUESTS' }, { 'Retry-After': '30' }), 'TOO_MANY_REQUESTS', 30],
    ['a gateway page that gives a time', { status: 429, headers: { 'Retry-After': '3600' }, body: '' }, 'NO_ANSWER', 3600],
    ['a refusal for longer than a month', refusal(429, { code: 'TOO_MANY_REQUESTS' }, { 'Retry-After': '4000000' }), 'TOO_MANY_REQUESTS', 4000000],
  ])('after %s every read of every pack with that key waits', async (_case, reply, code, seconds) => {
    const api = await serve(reply, page([photo]));
    const key = `shared-${++keys}`;

    const first = await tools(api.url, key)('stock_search', { query: 'rain' });
    expect(first).toMatchObject({ success: false, details: { code } });
    expect(JSON.stringify(first)).not.toContain(key);

    // The same address, written without the slash at its end.
    vi.setSystemTime(NOW.getTime() + seconds * 1000 - 1);
    const second = await tools(api.url.slice(0, -1), key)('stock_item', { source: 'pexels', kind: 'photo', id: '101' });
    expect(second).toMatchObject({ success: false, details: { code } });
    expect(api.asked).toHaveLength(1);

    vi.setSystemTime(NOW.getTime() + seconds * 1000);
    expect((await tools(api.url, key)('stock_search', { query: 'rain' })).success).toBe(true);
  });

  it('keeps the longer of two waits whichever answer comes last', async () => {
    const down = (seconds: string, delay = 0): Reply => ({ ...refusal(503, { code: 'SOURCES_UNAVAILABLE' }, { 'Retry-After': seconds }), delay });
    const api = await serve(down('1200'), down('30', 100), page([photo]));
    const call = tools(api.url);

    // Both are told the time the client will keep to.
    const answers = await Promise.all([call('stock_search', { query: 'rain' }), call('stock_search', { query: 'rain' })]);
    expect(answers.map(({ details }) => details.retryAt)).toEqual([LATER, LATER]);
    vi.setSystemTime(NOW.getTime() + 60_000);

    expect((await call('stock_search', { query: 'rain' })).success).toBe(false);
    expect(api.asked).toHaveLength(2);
  });

  it("names a question's own longer wait when the key's shorter one is answered after it", async () => {
    const api = await serve(
      refusal(503, { code: 'SOURCES_UNAVAILABLE' }, { 'Retry-After': '1200' }),
      { ...refusal(429, { code: 'TOO_MANY_REQUESTS' }, { 'Retry-After': '30' }), delay: 100 },
      page([photo]),
    );
    const call = tools(api.url);

    // Both are on their way before either is answered, and the key's 30 seconds come after the question's 20 minutes.
    const answers = await Promise.all([call('stock_search', { query: 'rain' }), call('stock_search', { query: 'rain' })]);
    expect(answers.map(({ details }) => details.retryAt)).toEqual([LATER, LATER]);

    // Another question waits for the key alone.
    vi.setSystemTime(NOW.getTime() + 60_000);
    expect((await call('stock_search', { query: 'snow' })).success).toBe(true);
    expect(await call('stock_search', { query: 'rain' })).toMatchObject({ success: false, details: { retryAt: LATER } });
    expect(api.asked).toHaveLength(3);
  });

  it('refuses a waiting question with the wait that ends last, also when every read waits for less', async () => {
    const api = await serve(
      refusal(503, { code: 'SOURCES_UNAVAILABLE' }, { 'Retry-After': '1200' }),
      refusal(429, { code: 'TOO_MANY_REQUESTS' }, { 'Retry-After': '30' }),
      page([photo]),
    );
    const call = tools(api.url);

    await call('stock_search', { query: 'rain' });
    await call('stock_search', { query: 'snow' });

    // The time it names is the one that frees it.
    expect(await call('stock_search', { query: 'rain' }))
      .toMatchObject({ success: false, details: { code: 'SOURCES_UNAVAILABLE', retryAt: LATER } });
    expect(api.asked).toHaveLength(2);
  });

  it('holds every read of a refused key however many questions wait besides it', async () => {
    const down = refusal(503, { code: 'SOURCES_UNAVAILABLE' }, { 'Retry-After': '1200' });
    const questions = 250;
    const api = await serve(refusal(429, { code: 'TOO_MANY_REQUESTS' }, { 'Retry-After': '1200' }), ...Array(questions).fill(down), page([photo]));
    const call = tools(api.url);

    // All are on their way before the first is answered, so each leaves a wait of its own.
    await Promise.all(Array.from({ length: questions }, (_, i) => call('stock_search', { query: `rain ${i}` })));
    const sent = api.asked.length;

    expect(await call('stock_search', { query: 'snow' })).toMatchObject({ success: false, details: { code: 'TOO_MANY_REQUESTS' } });
    expect(api.asked).toHaveLength(sent);
  });

  it('a server that is down is a failed search', async () => {
    const api = await serve(page([photo]));
    const server = servers.pop()!;
    await new Promise(resolve => server.close(resolve));

    const result = await tools(api.url)('stock_search', { query: 'rain' });
    expect(result).toMatchObject({ success: false, details: { code: 'NO_ANSWER' } });
    expect(result.error).toContain('not an empty result');
  });

  it('never follows a redirect with the key', async () => {
    const elsewhere = await serve(page([photo]));
    const api = await serve({ status: 302, headers: { Location: `${elsewhere.url}search` }, body: '' });

    expect(await tools(api.url)('stock_search', { query: 'rain' })).toMatchObject({ success: false, details: { code: 'NO_ANSWER' } });
    expect(elsewhere.asked).toHaveLength(0);
  });

  it.each(['?', '#'])('refuses an address that ends in %s, and sends nothing', async mark => {
    const api = await serve(page([photo]));

    expect(await tools(`${api.url}${mark}`)('stock_search', { query: 'rain' }))
      .toMatchObject({ success: false, details: { code: 'NOT_CONFIGURED' } });
    expect(api.asked).toHaveLength(0);
  });

  it('waits for nothing when the API asks for no wait', async () => {
    const api = await serve(refusal(429, { code: 'TOO_MANY_REQUESTS' }, { 'Retry-After': '0' }), page([photo]));
    const call = tools(api.url);

    expect(await call('stock_search', { query: 'rain' }))
      .toMatchObject({ success: false, details: { code: 'TOO_MANY_REQUESTS', retryAt: NOW.toISOString() } });
    expect((await call('stock_search', { query: 'rain' })).success).toBe(true);
    expect(api.asked).toHaveLength(2);
  });

  it('holds every read until the time the answer names, also when its Retry-After is 0', async () => {
    const api = await serve(refusal(429, { code: 'TOO_MANY_REQUESTS', retryAt: LATER }, { 'Retry-After': '0' }), page([photo]));
    const call = tools(api.url);

    for (const query of ['rain', 'snow']) {
      expect(await call('stock_search', { query }))
        .toMatchObject({ success: false, details: { code: 'TOO_MANY_REQUESTS', retryAt: LATER } });
    }
    expect(api.asked).toHaveLength(1);
  });

  it('names the wait another read was given meanwhile when a partial page with nothing gives no time', async () => {
    const api = await serve(
      refusal(429, { code: 'TOO_MANY_REQUESTS' }, { 'Retry-After': '30' }),
      { ...page([], { complete: false, sources: [{ id: 'pixabay', state: 'failed', reason: 'timeout' }] }), delay: 100 },
    );
    const call = tools(api.url);

    // Both are on their way before either is answered, and the key waits by the time the partial page comes.
    const [, partial] = await Promise.all([call('stock_search', { query: 'rain' }), call('stock_search', { query: 'snow' })]);
    expect(partial).toMatchObject({ success: false, details: { code: 'INCOMPLETE', retryAt: '2026-12-15T09:00:30.000Z' } });
  });

  it('keeps a wait that comes of leaving programme credits out from the searches that keep them', async () => {
    const programme = { ...catalogued, use: { ...catalogued.use, creditWhere: 'programme' } };
    const api = await serve(page([programme], { complete: false, sources: [{ id: 'museum', state: 'failed', reason: 'limited', retryAt: LATER }] }));
    const key = `shared-${++keys}`;
    // The client as image_search asks it, leaving out the items whose credit goes in a programme's credits.
    const beside = () => stockClient({ url: api.url, key }).search({ query: 'rain', besideOnly: true });

    await expect(beside()).rejects.toMatchObject({ code: 'INCOMPLETE', retryAt: LATER });
    expect(await tools(api.url, key)('stock_search', { query: 'rain' }))
      .toMatchObject({ success: true, output: { complete: false, items: [{ source: 'museum', id: 'a/b?c' }] } });
    expect(api.asked).toHaveLength(2);

    await expect(beside()).rejects.toMatchObject({ code: 'INCOMPLETE', retryAt: LATER });
    expect(api.asked).toHaveLength(2);
  });
});

describe('stock_item', () => {
  const answer = (item: unknown): Reply => ({ body: { success: true, data: { state: 'fresh', reason: null, item, notices: [notice] } } });

  it('reads one item by its source, kind and id', async () => {
    const api = await serve(answer(catalogued));

    const result = await tools(api.url)('stock_item', { source: 'museum', kind: 'photo', id: 'a/b?c' });

    expect(api.asked[0].path).toBe('/v1/items/museum/photo/a%2Fb%3Fc');
    expect(result).toMatchObject({
      success: true,
      output: { state: 'fresh', notices: [notice], item: { id: 'a/b?c', source: 'museum', credit: catalogued.credit } },
    });
  });

  it.each<[string, Reply, string]>([
    ['the API has no such item', refusal(404, { code: 'ITEM_NOT_FOUND' }), 'ITEM_NOT_FOUND'],
    ['it may only be shown from a saved copy', answer({ ...unsaved, source: 'pexels', id: '101' }), 'NEEDS_SAVED_COPY'],
    ['the answer is another item', answer(clip), 'BAD_ANSWER'],
  ])('gives no item when %s', async (_case, reply, code) => {
    const api = await serve(reply);
    const result = await tools(api.url)('stock_item', { source: 'pexels', kind: 'photo', id: '101' });
    expect(result).toMatchObject({ success: false, details: { code } });
    expect(result.output).toBeUndefined();
  });

  it('refuses an id that would reach another address of the API', async () => {
    const api = await serve(answer(photo));
    expect(await tools(api.url)('stock_item', { source: 'pexels', kind: 'photo', id: '..' }))
      .toMatchObject({ success: false, details: { code: 'INVALID_REQUEST' } });
    expect(api.asked).toHaveLength(0);
  });
});

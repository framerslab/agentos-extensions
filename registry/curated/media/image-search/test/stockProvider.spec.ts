/**
 * The stock provider as a host runs it: the pack built with both the stock API's secrets and the direct providers'
 * keys, over a real HTTP server that replays the API's answers. `fetch` is watched, and a request to any other server
 * fails the test: once the stock API is set, no photo library is ever asked directly.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createExtensionPack } from '../src/index.js';

const send = globalThis.fetch;
const RETRY = '2099-01-01T00:00:00.000Z';

let server: Server | undefined;
let asked: string[] = [];
let outside: string[] = [];
let keys = 0;

async function serve(status: number, body: unknown): Promise<string> {
  server = createServer((request, response) => {
    asked.push(request.url ?? '');
    response.writeHead(status, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(body));
  });
  await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** The pack's tool with every direct provider's key set, and the stock API's secrets as given. */
function tool(stock: Record<string, string | undefined>) {
  const secrets: Record<string, string | undefined> = {
    'pexels.apiKey': 'own-pexels', 'unsplash.apiKey': 'own-unsplash', 'pixabay.apiKey': 'own-pixabay', ...stock,
  };
  return createExtensionPack({ options: {}, getSecret: (id: string) => secrets[id] }).descriptors[0].payload;
}

const stockAt = (url: string) => tool({ 'stock.apiUrl': url, 'stock.apiKey': `key-${++keys}` });

const photo = (id: string) => ({
  source: 'pexels', kind: 'photo', id, title: `Rain ${id}`,
  maker: { name: 'Ana Example', url: null }, page: `https://www.pexels.com/photo/${id}/`,
  licence: { id: 'pexels-license', name: 'Pexels License', url: 'https://www.pexels.com/license/' },
  credit: { text: 'Photo by Ana Example on Pexels', url: `https://www.pexels.com/photo/${id}/` },
  width: 4000, height: 2000, seconds: null, preview: { url: `https://images.pexels.com/${id}-s.jpeg`, width: 350, height: 175 },
  sizes: [640, 1280, 4000].map(width => ({ url: `https://images.pexels.com/${id}-${width}.jpeg`, width, height: width / 2, mime: 'image/jpeg' })),
  origin: null, mustSave: false, addressesExpireAt: null,
});
const notice = { source: 'pexels', text: 'Photos and videos provided by Pexels', url: 'https://www.pexels.com' };
const page = (items: unknown[], complete: boolean, sources: unknown[]) =>
  ({ success: true, data: { kind: 'photo', page: 1, complete, sources, notices: [notice], items } });
const pexels = { id: 'pexels', state: 'fresh', reason: null };

beforeEach(() => {
  vi.stubEnv('STOCK_API_URL', '');
  vi.stubEnv('STOCK_API_KEY', '');
  asked = [];
  outside = [];
  vi.stubGlobal('fetch', (input: string | URL, init?: RequestInit) => {
    if (new URL(input).hostname === '127.0.0.1') return send(input, init);
    outside.push(new URL(input).hostname);
    return Promise.resolve(Response.json({ photos: [{ id: 1, src: {}, photographer: 'Direct' }], total_results: 1 }));
  });
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  if (server) await new Promise(resolve => server!.close(resolve));
  server = undefined;
});

describe('image_search with a stock API', () => {
  it('asks it first and gives each photo its credit, licence and schema.org fields', async () => {
    const url = await serve(200, page(['1', '2', '3', '4'].map(photo), true, [pexels]));

    const result = await stockAt(url).execute({ query: 'rain', limit: 3, orientation: 'landscape' }, {});

    expect(result.error).toBeUndefined();
    expect(outside).toEqual([]);
    expect(Object.fromEntries(new URL(asked[0], url).searchParams)).toMatchObject({ q: 'rain', kind: 'photo', orientation: 'landscape' });
    expect(result.output).toMatchObject({ provider: 'stock', complete: true, notices: [notice], totalResults: 3 });
    expect(result.output.images.map((image: { id: string }) => image.id)).toEqual(['1', '2', '3']);
    expect(result.output.images[0]).toMatchObject({
      provider: 'pexels', url: 'https://images.pexels.com/1-1280.jpeg', width: 1280, height: 640,
      thumbnailUrl: 'https://images.pexels.com/1-s.jpeg', photographer: 'Ana Example', description: 'Rain 1',
      attribution: 'Photo by Ana Example on Pexels', page: 'https://www.pexels.com/photo/1/',
      credit: { url: 'https://www.pexels.com/photo/1/' }, licence: { url: 'https://www.pexels.com/license/' },
      // Google finds the picture on the page by contentUrl, so it is the address given to show.
      seo: { alt: 'Rain 1', jsonLd: { contentUrl: 'https://images.pexels.com/1-1280.jpeg', license: 'https://www.pexels.com/license/' } },
    });
  });

  it("never gives a photo another file's width or height", async () => {
    const file = { url: 'https://images.pexels.com/f.jpeg', mime: 'image/jpeg' };
    const url = await serve(200, page([
      { ...photo('1'), sizes: [{ ...file, width: 1280, height: null }, { ...file, width: 4000, height: 2000 }] },
      { ...photo('2'), width: null, height: null, sizes: [{ ...file, width: 1280, height: null }] },
    ], true, [pexels]));

    const { output } = await stockAt(url).execute({ query: 'rain' }, {});

    expect(output.images[0]).toMatchObject({ width: 1280, height: 640 });
    expect(output.images[1].width).toBe(1280);
    expect(output.images[1].height).toBeUndefined();
  });

  it('leaves out a photo whose credit goes in the credits of a programme, and says so', async () => {
    const url = await serve(200, page([
      { ...photo('1'), use: { creditRequired: true, creditWhere: 'programme', hotlinkOnly: false } },
      { ...photo('2'), use: { creditRequired: true, creditWhere: 'beside', hotlinkOnly: false } },
    ], true, [pexels]));

    const { output } = await stockAt(url).execute({ query: 'rain' }, {});

    // This tool's images are shown with their attribution beside them, where such a credit may not go.
    expect(output.images.map((image: { id: string }) => image.id)).toEqual(['2']);
    expect(output.note).toContain('1 left out');
  });

  it('fails a partial search whose photos were all left out, and never gives it as an empty list', async () => {
    const programme = { ...photo('1'), use: { creditRequired: true, creditWhere: 'programme', hotlinkOnly: false } };
    const url = await serve(200, page([programme], false, [pexels, { id: 'pixabay', state: 'failed', reason: 'limited', retryAt: RETRY }]));

    const result = await stockAt(url).execute({ query: 'rain' }, {});

    expect(result).toMatchObject({ success: false, details: { code: 'INCOMPLETE', retryAt: RETRY } });
    expect(result.error).toContain('pixabay (limited');
  });

  it('gives a photo the terms of use the API names, such as a file shown only from its own address', async () => {
    const use = { creditRequired: true, creditWhere: null, hotlinkOnly: true };
    const url = await serve(200, page([{ ...photo('1'), use }, photo('2')], true, [pexels]));

    const { output } = await stockAt(url).execute({ query: 'rain' }, {});

    expect(output.images[0].use).toEqual(use);
    expect(output.images[1].use).toBeUndefined();
  });

  it('searches a provider the call names through the stock API', async () => {
    const url = await serve(200, page([photo('1')], true, [pexels]));
    const search = stockAt(url);

    await search.execute({ query: 'rain', provider: 'pexels' }, {});
    await search.execute({ query: 'rain', provider: 'stock' }, {});

    expect(asked.map(path => new URL(path, url).searchParams.get('sources'))).toEqual(['pexels', null]);
    expect(outside).toEqual([]);
  });

  const held = (reason: string) => [{ id: 'pexels', state: 'failed', reason, retryAt: RETRY }];
  it.each<[string, number, unknown, string]>([
    ['its source has hit its limit', 503, { success: false, error: { code: 'SOURCES_UNAVAILABLE', sources: held('limited') } }, 'limited'],
    ['its budget is spent', 200, page([], false, held('budget')), 'budget'],
    ['it gives no answer', 502, '<h1>Bad gateway</h1>', 'did not answer'],
    ['it refuses the key', 401, { success: false, error: { code: 'KEY_REQUIRED' } }, 'refused the key'],
  ])('never asks a photo library when %s, even by name', async (_case, status, body, words) => {
    const search = stockAt(await serve(status, body));

    for (const provider of [undefined, 'stock', 'pexels', 'unsplash', 'pixabay']) {
      const result = await search.execute({ query: 'rain', provider }, {});
      expect(result.success).toBe(false);
      expect(result.output).toBeUndefined();
      expect(result.error).toContain(words);
    }
    expect(outside).toEqual([]);
  });

  it('never asks a photo library when the address is one the key must not go to', async () => {
    const result = await stockAt('http://stock.example/v1').execute({ query: 'rain' }, {});
    expect(result.success).toBe(false);
    expect(result.error).toContain('STOCK_API_URL');
    expect(outside).toEqual([]);
  });

  it.each([{ 'stock.apiUrl': 'https://stock.example/v1' }, { 'stock.apiKey': 'a-key' }])(
    'leaves the direct providers as they are with only one of its two settings', async stock => {
      const result = await tool(stock).execute({ query: 'rain' }, {});
      expect(result).toMatchObject({ success: true, output: { provider: 'pexels' } });
      expect(outside).toEqual(['api.pexels.com']);
    });

  it('says the stock API is not configured when a call names it without it', async () => {
    const result = await tool({}).execute({ query: 'rain', provider: 'stock' }, {});
    expect(result.success).toBe(false);
    expect(result.error).toContain('set STOCK_API_URL and STOCK_API_KEY');
    expect(outside).toEqual([]);
  });
});

describe('what image_search tells an agent', () => {
  const settings = { 'stock.apiUrl': 'https://stock.example/v1', 'stock.apiKey': 'a-key' };

  it('offers the stock provider only once both stock settings are set', () => {
    // Someone who brings only their own keys gets the providers and the first words the tool always had.
    for (const stock of [{}, { 'stock.apiUrl': settings['stock.apiUrl'] }, { 'stock.apiKey': settings['stock.apiKey'] }]) {
      const { inputSchema, description } = tool(stock);
      expect(inputSchema.properties.provider.enum).toEqual(['pexels', 'unsplash', 'pixabay', 'auto']);
      expect(description).toMatch(/^Search for stock photos from Pexels, Unsplash, or Pixabay\. Returns image URLs with attribution for embedding in posts\./);
    }
    expect(tool(settings).inputSchema.properties.provider.enum).toEqual(['stock', 'pexels', 'unsplash', 'pixabay', 'auto']);
  });

  it('tells the agent to show the notices beside the results', () => {
    // Pexels and Pixabay ask for a link to them wherever results from their APIs are shown, and the stock API passes
    // that on as notices.
    expect(tool(settings).description).toContain('Show the notices');
  });
});

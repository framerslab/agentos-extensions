// @ts-nocheck
/**
 * @fileoverview MastodonService on the masto client the pack installs,
 * against a local server that answers as a Mastodon instance.
 *
 * MastodonService.spec.ts replaces masto with a mock, so a method that masto
 * renames or removes still passes there. Here every call goes through
 * to HTTP, and each test checks the requests the call sent: method, path,
 * query and body, each with the bearer token.
 */

import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  countMastodonCharacters, MastodonBoostTool, MastodonChannelAdapter, MastodonFavouriteTool, MastodonPostTool,
  MastodonReplyTool, MastodonService,
} from '../src/index.js';

/** The answers by method and path, in the snake_case a Mastodon server sends. */
const ANSWERS = {
  'GET /api/v1/accounts/verify_credentials': {
    id: '1',
    username: 'agent',
    acct: 'agent',
    display_name: 'Agent',
    source: { privacy: 'public', note: '' },
  },
  'GET /api/v2/search': {
    accounts: [],
    statuses: [],
    hashtags: [{ name: 'agents', url: 'https://example.test/tags/agents', history: [] }],
  },
  'POST /api/v1/statuses': { id: '10', url: 'https://example.test/@agent/10', content: '<p>Hello</p>' },
  'POST /api/v1/statuses/10/reblog': { id: '11', reblog: { id: '10' } },
  'POST /api/v1/statuses/10/favourite': { id: '10', favourited: true },
  'GET /api/v1/statuses/10/context': { ancestors: [], descendants: [{ id: '12' }] },
  'DELETE /api/v1/statuses/10': { id: '10', text: 'Hello' },
  'GET /api/v1/trends/tags': [{ name: 'ai', url: 'https://example.test/tags/ai', history: [] }],
  'GET /api/v1/timelines/public': [{ id: 'l1' }],
  'GET /api/v1/accounts/lookup': { id: '100', acct: 'user@example.test' },
  'POST /api/v1/accounts/100/follow': { id: '100', following: true },
  // A new upload is still processing (202, no url); masto polls until it has one.
  'POST /api/v2/media': { id: 'm1', url: null },
  'GET /api/v1/media/m1': { id: 'm1', url: 'https://example.test/m1.png' },
};

/** The requests the server received since the last test began. */
const seen = [];
let server;
let service;
let dir;

beforeAll(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      seen.push({
        method: req.method,
        path: url.pathname,
        query: Object.fromEntries(url.searchParams),
        contentType: req.headers['content-type'] ?? '',
        authorization: req.headers.authorization ?? '',
        body: Buffer.concat(chunks).toString('latin1'),
      });
      const key = `${req.method} ${url.pathname}`;
      if (!(key in ANSWERS)) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: `no route for ${key}` }));
        return;
      }
      res.writeHead(key === 'POST /api/v2/media' ? 202 : 200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(ANSWERS[key]));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  service = new MastodonService({
    accessToken: 'test-token',
    instanceUrl: `http://127.0.0.1:${server.address().port}`,
  });
  await service.initialize();
  dir = await mkdtemp(join(tmpdir(), 'mastodon-pack-'));
});

afterAll(async () => {
  await service?.shutdown();
  if (server) await new Promise((resolve) => server.close(resolve));
  if (dir) await rm(dir, { recursive: true, force: true });
});

beforeEach(() => {
  seen.length = 0;
});

afterEach(() => {
  for (const request of seen) expect(request.authorization).toBe('Bearer test-token');
});

/** The method, path and query of each request received. */
function requests() {
  return seen.map(({ method, path, query }) => ({ method, path, query }));
}

/** The first 24 bytes of a one-by-one PNG, enough to read its format and size, then a marker. */
function png(marker = '') {
  const header = Buffer.from('89504e470d0a1a0a0000000d494844520000000100000001', 'hex');
  return new Uint8Array(Buffer.concat([header, Buffer.from(marker)]));
}

/**
 * A separate origin for each caller, with mutable limits and a record of accepted requests.
 * With host 'localhost' the server listens on every local address and is addressed by that name.
 */
async function instance(cleanup, name: string, maximum = 500, reserved = 23, host = '127.0.0.1') {
  const credentials = { instanceUrl: '', accessToken: 'fixture-' + name };
  const statuses = { max_characters: maximum, characters_reserved_per_url: reserved, max_media_attachments: 1 };
  const media = { supported_mime_types: ['image/png'], image_size_limit: 32, video_size_limit: 128 };
  // Attachment IDs differ from account IDs, so substituting one for the other fails.
  const mediaId = 'pic-' + name;
  const requests: { method: string; path: string; authenticated: boolean; body: string }[] = [];
  const answers = {
    'GET /api/v1/accounts/verify_credentials': { id: name, username: name, acct: name },
    'GET /api/v2/instance': { configuration: { statuses, media_attachments: media } },
    'POST /api/v2/media': { id: mediaId, url: null },
    ['GET /api/v1/media/' + mediaId]: { id: mediaId, url: 'https://example.com/sky.png' },
    'POST /api/v1/statuses': { id: '42', url: '', account: { id: name } },
  };
  // A read of the created status by its ID returns the same status.
  answers['GET /api/v1/statuses/42'] = answers['POST /api/v1/statuses'];
  const overrides = new Map();
  const origin = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const authenticated = req.headers.authorization === 'Bearer ' + credentials.accessToken;
    requests.push({ method: req.method, path: req.url, authenticated, body: Buffer.concat(chunks).toString() });
    const route = req.method + ' ' + req.url;
    if (overrides.has(route)) return overrides.get(route)(res, req);
    res.setHeader('Content-Type', 'application/json');
    res.statusCode = !(route in answers) ? 404 : route === 'POST /api/v2/media' ? 202 : 200;
    res.end(JSON.stringify(answers[route] ?? { error: 'Unexpected request' }));
  });
  if (host === 'localhost') origin.listen(0);
  else origin.listen(0, host);
  await once(origin, 'listening');
  cleanup(() => new Promise<void>(resolve => origin.close(() => resolve())));
  credentials.instanceUrl = 'http://' + host + ':' + origin.address().port;
  answers['POST /api/v1/statuses'].url = credentials.instanceUrl + '/@' + name + '/42';
  return { name, mediaId, credentials, statuses, media, requests, overrides };
}

/** Status create requests by method and path. A GET to the same path is not a create. */
function creates(site) {
  return site.requests.filter(r => r.method === 'POST' && r.path === '/api/v1/statuses');
}

/** The value and every percent, form and case decoding of it, for credential checks. */
function decoded(value: string): string {
  let text = value;
  for (let round = 0; round < 3; round++) {
    try {
      text = decodeURIComponent(text.replaceAll('+', ' '));
    } catch {
      break;
    }
  }
  return (value + ' ' + text).toLowerCase();
}

describe('MastodonService on masto', () => {
  it('isolates simultaneous sends and checks the latest limits before uploading or posting', async ({ onTestFinished }) => {
    const first = await instance(onTestFinished, 'north', 7, 5);
    const second = await instance(onTestFinished, 'south', 11, 9);
    const previews = await Promise.all([first, second].map(({ credentials }) => service.verifyAccount(credentials)));
    const limits = previews[0].limits;
    expect(limits).toEqual({
      maxCharacters: 7, charactersReservedPerUrl: 5, maxMediaAttachments: 1,
      supportedMimeTypes: ['image/png'], imageSizeLimit: 32, videoSizeLimit: 128,
    });
    expect(previews[0]).toMatchObject({ outcome: 'confirmed', accountId: 'north', username: 'north' });
    expect(previews[1]).toMatchObject({
      outcome: 'confirmed', accountId: 'south', limits: { maxCharacters: 11, charactersReservedPerUrl: 9 },
    });

    const text = '🌅 https://example.com/view';
    expect(countMastodonCharacters(text, limits)).toBe(7);
    expect(countMastodonCharacters(text, previews[1].limits)).toBe(11);
    const post = (name: string) => ({
      text, pictures: [{
        file: new File([png(name.toUpperCase())], 'sky.png', { type: 'image/png' }),
        altText: 'Sunrise in the ' + name,
      }],
    });
    const results = await Promise.all([
      service.sendStatus(first.credentials, post('north')),
      service.sendStatus(second.credentials, post('south')),
    ]);
    for (const [index, site] of [first, second].entries()) {
      const name = site.name;
      expect(results[index]).toMatchObject({
        outcome: 'confirmed', id: '42', accountId: name, url: site.credentials.instanceUrl + '/@' + name + '/42',
      });
      expect(site.requests.map(r => r.method + ' ' + r.path)).toEqual([
        'GET /api/v1/accounts/verify_credentials', 'GET /api/v2/instance',
        'GET /api/v1/accounts/verify_credentials', 'GET /api/v2/instance',
        'POST /api/v2/media', 'GET /api/v1/media/' + site.mediaId, 'POST /api/v1/statuses', 'GET /api/v1/statuses/42',
      ]);
      expect(site.requests.every(r => r.authenticated)).toBe(true);
      expect(site.requests[4].body).toContain('Sunrise in the ' + name);
      expect(site.requests[4].body).toContain(name.toUpperCase() + '\r\n');
      expect(JSON.parse(site.requests[6].body)).toMatchObject({ status: text, media_ids: [site.mediaId] });
    }

    first.statuses.max_characters = 6;
    const original = post('north');
    expect(await service.sendStatus(first.credentials, original)).toMatchObject({
      outcome: 'refused', code: 'text_too_long', limits: { maxCharacters: 6 },
    });
    expect(original.text).toBe(text);
    expect(first.requests.slice(8).map(r => r.path)).toEqual(['/api/v1/accounts/verify_credentials', '/api/v2/instance']);
    expect(second.requests).toHaveLength(8);
    expect(seen).toHaveLength(0);
  });

  it('uses the limit belonging to each origin when only one post fits', async ({ onTestFinished }) => {
    const sites = [await instance(onTestFinished, 'north', 7, 5), await instance(onTestFinished, 'south', 11, 9)];
    const results = await Promise.all(sites.map(site => service.sendStatus(site.credentials, { text: '12345678' })));
    expect(results[0]).toMatchObject({ outcome: 'refused', code: 'text_too_long' });
    expect(results[1]).toMatchObject({ outcome: 'confirmed', accountId: 'south' });
    expect(sites.map(site => creates(site).length)).toEqual([0, 1]);
  });

  it('never returns an array containing an echoed bearer as a status URL', async ({ onTestFinished }) => {
    const site = await instance(onTestFinished, 'sky');
    const { instanceUrl, accessToken } = site.credentials;
    site.overrides.set('POST /api/v1/statuses', res => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: '42', url: [instanceUrl + '/@sky/42?token=' + accessToken] }));
    });
    const result = await service.sendStatus(site.credentials, { text: 'Hello' });
    expect(JSON.stringify(result).includes(accessToken)).toBe(false);
    expect(result.outcome).toBe('unknown');
  });

  it.for([
    [202, { id: 'job-7', state: 'pending' }],
    [202, { id: '42' }],
    [200, { id: '42', state: 'pending' }],
    [200, { id: '42', url: null }],
    [200, { id: '42', url: 'https://example.com/@sky/42' }],
    [200, { id: 42 }],
    [201, { id: '42' }],
  ])('does not confirm HTTP %i with receipt %j', async ([status, fields], { onTestFinished }) => {
    const site = await instance(onTestFinished, 'sky');
    site.overrides.set('POST /api/v1/statuses', res => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      const receipt = fields.id === 'job-7' ? fields
        : { url: site.credentials.instanceUrl + '/@sky/42', account: { id: 'sky' }, ...fields };
      res.end(JSON.stringify(receipt));
    });
    expect((await service.sendStatus(site.credentials, { text: 'Hello' })).outcome).toBe('unknown');
    expect(creates(site)).toHaveLength(1);
  });

  it('confirms only a receipt for the created status by the verified account', async ({ onTestFinished }) => {
    const site = await instance(onTestFinished, 'sky');
    const origin = site.credentials.instanceUrl;
    const receipts = [
      { id: '42', url: origin + '/@other/99', status: 'failed' },
      { id: '42', url: origin + '/@sky/42' },
      { id: '42', url: origin + '/@sky/42', account: { id: 'other' } },
      { id: '42', url: origin + '/@sky/99', account: { id: 'sky' } },
      { id: '42', url: origin + '/@sky/42', account: { id: 'sky' }, status: 'failed' },
      { id: '42', url: origin + '/@sky/42', account: { id: 'sky' }, error: 'Failed' },
      { id: '42', url: origin + '/@sky/42', account: { id: 'sky' }, scheduled_at: '2030-01-01T00:00:00Z' },
    ];
    let next = 0;
    site.overrides.set('POST /api/v1/statuses', res => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(receipts[next++]));
    });
    for (const receipt of receipts) {
      const result = await service.sendStatus(site.credentials, { text: 'Hello' });
      expect(result, JSON.stringify(receipt)).toMatchObject({ outcome: 'unknown' });
      expect(result).not.toHaveProperty('url');
    }
    expect(creates(site)).toHaveLength(receipts.length);
  });

  it.for([
    ['a percent-encoded hyphen', (origin, token) => origin + '/@sky/42?access_token=' + token.replaceAll('-', '%2D')],
    ['a twice-encoded hyphen', (origin, token) => origin + '/@sky/42?access_token=' + token.replaceAll('-', '%252D')],
    ['a form-encoded query', (origin, token) => origin + '/@sky/42?q=' + token.replaceAll('-', '%2d') + '+x'],
    ['an upper-case path segment', (origin, token) => origin + '/' + token.toUpperCase() + '/42'],
    ['an encoded fragment', (origin, token) => origin + '/@sky/42#' + token.replaceAll('-', '%2D')],
  ])('never confirms a status URL holding the bearer as %s', async ([, url], { onTestFinished }) => {
    const site = await instance(onTestFinished, 'sky');
    const { instanceUrl, accessToken } = site.credentials;
    site.overrides.set('POST /api/v1/statuses', res => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: '42', url: url(instanceUrl, accessToken), account: { id: 'sky' } }));
    });
    const result = await service.sendStatus(site.credentials, { text: 'Hello' });
    expect(result.outcome).toBe('unknown');
    expect(decoded(JSON.stringify(result))).not.toContain(accessToken.toLowerCase());
    expect(creates(site)).toHaveLength(1);
  });

  it('does not replay a create after a 421 response', async ({ onTestFinished }) => {
    const site = await instance(onTestFinished, 'sky');
    let creates = 0;
    let encoding;
    site.overrides.set('POST /api/v1/statuses', (res, req) => {
      creates++;
      encoding = req.headers['transfer-encoding'];
      res.writeHead(creates === 1 ? 421 : 200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: '42', url: site.credentials.instanceUrl + '/@sky/42' }));
    });
    const result = await service.sendStatus(site.credentials, { text: 'Hello' });
    expect(creates).toBe(1);
    // A replay attempt can fail before it reaches the server. Check the streamed body too.
    expect(encoding).toBe('chunked');
    expect(result).toMatchObject({ outcome: 'unknown', httpStatus: 421 });
  });

  it('rechecks a slash-prefixed handle after a limit change', async ({ onTestFinished }) => {
    const site = await instance(onTestFinished, 'sky', 15);
    const post = { text: '/@u@example.com' };
    const preview = await service.verifyAccount(site.credentials);
    site.statuses.max_characters = 10;
    const result = await service.sendStatus(site.credentials, post);
    expect(countMastodonCharacters(post.text, preview.limits)).toBe(15);
    expect(result).toMatchObject({ outcome: 'refused', code: 'text_too_long' });
    expect(creates(site)).toHaveLength(0);
  });

  it('rechecks a link that ends before a trailing asterisk after a limit change', async ({ onTestFinished }) => {
    const site = await instance(onTestFinished, 'sky', 24, 23);
    const post = { text: 'https://example.com/a*' };
    const preview = await service.verifyAccount(site.credentials);
    expect(countMastodonCharacters(post.text, preview.limits)).toBe(24);
    site.statuses.max_characters = 23;
    expect(await service.sendStatus(site.credentials, post)).toMatchObject({ outcome: 'refused', code: 'text_too_long' });
    expect(creates(site)).toHaveLength(0);
  });

  it('counts links with the schemes, domains and endings Mastodon extracts', () => {
    const limits = { charactersReservedPerUrl: 23 };
    const count = (text: string) => countMastodonCharacters(text, limits);
    // Mastodon leaves these trailing characters outside the link.
    for (const end of ['*', '~', '=', '.', ',', '!', ';', ':', "'", '"', '$', '%', '&', '|', '[', ']']) {
      expect(count('https://example.com/a' + end), end).toBe(24);
    }
    for (const scheme of ['gemini', 'gopher', 'dat', 'dweb', 'ipfs', 'ipns', 'ssb', 'HTTPS']) {
      expect(count(scheme + '://example.com'), scheme).toBe(23);
    }
    expect(count('ftp://example.com')).toBe(17);
    expect(count('https://example.test/a')).toBe(22);
    expect(count('#https://example.com')).toBe(20);
    expect(count('x https://example.com/a?b.')).toBe(2 + 23 + 1);
    expect(count('https://example.com/a?b=1&')).toBe(23);
    expect(count('https://example.com/(a)')).toBe(23);
    expect(count('https://example.com/(\u65e5)')).toBe(23 + 3);
    expect(count('https://\u4f8b\u3048.jp/')).toBe(23);
    expect(count('https://t.co/' + 'a'.repeat(41))).toBe(13 + 41);
    expect(count('https://example.com/@a@example.com')).toBe(23);
    expect(count('   ')).toBe(0);
  });

  it('counts remote mentions with the instance username and domain rules', () => {
    const limits = { charactersReservedPerUrl: 7 };
    expect(countMastodonCharacters('@a-b@example.com', limits)).toBe(4);
    expect(countMastodonCharacters('@a.b@example.com', limits)).toBe(4);
    expect(countMastodonCharacters('=@u@example.com', limits)).toBe(15);
    const long = '@u@' + 'a'.repeat(250) + '.com';
    expect(countMastodonCharacters(long, limits)).toBe(long.length);
  });

  it('charges the full length of an oversized URL before sending', async ({ onTestFinished }) => {
    const site = await instance(onTestFinished, 'sky');
    const text = 'http://example.com/valid?' + '#foo?'.repeat(1000);
    const result = await service.sendStatus(site.credentials, { text });
    expect(countMastodonCharacters(text, { charactersReservedPerUrl: 23 })).toBe(text.length);
    expect(result).toMatchObject({ outcome: 'refused', code: 'text_too_long' });
    expect(site.requests.some(r => r.path === '/api/v1/statuses')).toBe(false);
  });

  it('applies the extraction limit to the link, excluding sentence punctuation', () => {
    const limits = { charactersReservedPerUrl: 7 };
    const run = '!'.repeat(10_000);
    const long = 'https://example.com/a' + run + 'b';
    const boundary = 'https://example.com/'.padEnd(4096, 'a');
    expect(countMastodonCharacters(long, limits)).toBe(long.length);
    expect(countMastodonCharacters(boundary, limits)).toBe(7);
    expect(countMastodonCharacters(boundary + 'a', limits)).toBe(4097);
    expect(countMastodonCharacters('(https://example.com/a(b))' + run, limits)).toBe(9 + run.length);
  });

  it('refuses a processed picture with a different ID', async ({ onTestFinished }) => {
    const site = await instance(onTestFinished, '7');
    site.overrides.set('GET /api/v1/media/' + site.mediaId, res => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: '8', url: 'https://example.com/8.png' }));
    });
    const file = new File([png()], 'sky.png', { type: 'image/png' });
    const result = await service.sendStatus(site.credentials, { text: 'Sky', pictures: [{ file, altText: 'Sky' }] });
    expect(result).toMatchObject({ outcome: 'refused', code: 'media_failed' });
    expect(site.requests.slice(2).map(r => r.method + ' ' + r.path)).toEqual([
      'POST /api/v2/media', 'GET /api/v1/media/' + site.mediaId,
    ]);
  });

  it('waits while the instance reports the picture unprocessed', { timeout: 20_000 }, async ({ onTestFinished }) => {
    const site = await instance(onTestFinished, 'sky');
    // 202 and 206 mean processing continues. Only an https address for the same attachment is ready.
    // The first answer has a valid address but status 206, so the poll must go on.
    const answers = [
      [206, 'https://example.com/sky.png'], [206, ' '], [200, ' '], [200, 'http://example.com/sky.png'],
      [200, 'https://example.com/sky.png'],
    ];
    let polls = 0;
    site.overrides.set('GET /api/v1/media/' + site.mediaId, res => {
      const [status, url] = answers[polls++];
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: site.mediaId, url }));
    });
    const file = new File([png()], 'sky.png', { type: 'image/png' });
    const result = await service.sendStatus(site.credentials, { text: 'Sky', pictures: [{ file, altText: 'Sky' }] });
    expect(result).toMatchObject({ outcome: 'confirmed', id: '42' });
    const poll = 'GET /api/v1/media/' + site.mediaId;
    expect(site.requests.slice(2).map(r => r.method + ' ' + r.path)).toEqual([
      'POST /api/v2/media', poll, poll, poll, poll, poll, 'POST /api/v1/statuses', 'GET /api/v1/statuses/42',
    ]);
    expect(JSON.parse(creates(site)[0].body)).toMatchObject({ media_ids: [site.mediaId] });
  });

  it('keeps polling after a 202 and takes the picture from the 200 that follows', { timeout: 20_000 }, async ({ onTestFinished }) => {
    const site = await instance(onTestFinished, 'sky');
    // A 202 means processing continues, even with an address in the body.
    const answers = [202, 200];
    let polls = 0;
    site.overrides.set('GET /api/v1/media/' + site.mediaId, res => {
      res.writeHead(answers[polls++], { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: site.mediaId, url: 'https://example.com/sky.png' }));
    });
    const file = new File([png()], 'sky.png', { type: 'image/png' });
    const result = await service.sendStatus(site.credentials, { text: 'Sky', pictures: [{ file, altText: 'Sky' }] });
    expect(result).toMatchObject({ outcome: 'confirmed', id: '42' });
    expect(polls).toBe(2);
    expect(JSON.parse(creates(site)[0].body)).toMatchObject({ media_ids: [site.mediaId] });
  });

  it('takes a plain http picture address only on the loopback instance origin itself', { timeout: 20_000 }, async ({ onTestFinished }) => {
    const site = await instance(onTestFinished, 'sky');
    const other = await instance(onTestFinished, 'moon');
    // Another loopback origin is not ready. The instance's own origin is. A poll after that one is refused.
    const answers = [
      [200, other.credentials.instanceUrl + '/media/sky.png'],
      [200, site.credentials.instanceUrl + '/media/sky.png'],
      [422, null],
    ];
    let polls = 0;
    site.overrides.set('GET /api/v1/media/' + site.mediaId, res => {
      const [status, url] = answers[polls++];
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: site.mediaId, url }));
    });
    const file = new File([png()], 'sky.png', { type: 'image/png' });
    const result = await service.sendStatus(site.credentials, { text: 'Sky', pictures: [{ file, altText: 'Sky' }] });
    expect(result).toMatchObject({ outcome: 'confirmed', id: '42' });
    expect(polls).toBe(2);
    expect(JSON.parse(creates(site)[0].body)).toMatchObject({ media_ids: [site.mediaId] });
    expect(other.requests).toHaveLength(0);
  });

  it('starts no picture poll after the deadline, even when the wall clock steps back', async ({ onTestFinished }) => {
    const site = await instance(onTestFinished, 'sky');
    const monotonic = performance.now.bind(performance);
    const wall = Date.now;
    let elapsed = 0;
    // After the first poll the monotonic clock passes the 60 s deadline while the wall clock steps back an hour.
    // A second poll is refused, so a deadline read from the wall clock fails at once instead of polling on.
    let polls = 0;
    site.overrides.set('GET /api/v1/media/' + site.mediaId, res => {
      polls++;
      elapsed = 60_001;
      res.writeHead(polls === 1 ? 206 : 422, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: site.mediaId, url: null }));
    });
    const file = new File([png()], 'sky.png', { type: 'image/png' });
    const now = vi.spyOn(performance, 'now').mockImplementation(() => monotonic() + elapsed);
    const date = vi.spyOn(Date, 'now').mockImplementation(() => wall() - elapsed * 60);
    let result;
    try {
      result = await service.sendStatus(site.credentials, { text: 'Sky', pictures: [{ file, altText: 'Sky' }] });
    } finally {
      now.mockRestore();
      date.mockRestore();
    }
    expect(result).toEqual({ outcome: 'refused', code: 'media_failed', message: 'Could not confirm the uploaded picture.' });
    expect(polls).toBe(1);
    expect(creates(site)).toHaveLength(0);
  });

  it('keeps polling when less than 30 s and a fraction of a millisecond are left', { timeout: 20_000 }, async ({ onTestFinished }) => {
    const site = await instance(onTestFinished, 'sky');
    const monotonic = performance.now.bind(performance);
    // Whole milliseconds until the first poll, then 30.0005 s later, so under 30 s with a fraction is left.
    // AbortSignal.timeout refuses a delay that is not an integer
    // (https://github.com/nodejs/node/blob/v22.0.0/lib/internal/abort_controller.js#L214-L215).
    let elapsed = 0;
    let polls = 0;
    site.overrides.set('GET /api/v1/media/' + site.mediaId, res => {
      polls++;
      elapsed = 30_000.5;
      res.writeHead(polls === 1 ? 206 : 200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: site.mediaId, url: 'https://example.com/sky.png' }));
    });
    const file = new File([png()], 'sky.png', { type: 'image/png' });
    const now = vi.spyOn(performance, 'now').mockImplementation(() => Math.floor(monotonic()) + elapsed);
    let result;
    try {
      result = await service.sendStatus(site.credentials, { text: 'Sky', pictures: [{ file, altText: 'Sky' }] });
    } finally {
      now.mockRestore();
    }
    expect(result).toMatchObject({ outcome: 'confirmed', id: '42' });
    expect(polls).toBe(2);
    expect(creates(site)).toHaveLength(1);
  });

  it('refuses picture bytes in a format other than the declared type', async ({ onTestFinished }) => {
    const site = await instance(onTestFinished, 'sky');
    site.media.image_matrix_limit = 100;
    // A valid one-by-one GIF header declared as PNG to a PNG-only instance.
    const gif = new File([Buffer.from('GIF89a\x01\x00\x01\x00', 'latin1')], 'sky.png', { type: 'image/png' });
    const result = await service.sendStatus(site.credentials, { text: 'Sky', pictures: [{ file: gif, altText: 'Sky' }] });
    expect(result).toMatchObject({ outcome: 'refused', code: 'type_mismatch' });
    expect(site.requests.map(r => r.method + ' ' + r.path)).toEqual([
      'GET /api/v1/accounts/verify_credentials', 'GET /api/v2/instance',
    ]);
  });

  it.for(['POST /api/v2/media', 'POST /api/v1/statuses'])('hides configured tool errors from %s', async (route, { onTestFinished }) => {
    const site = await instance(onTestFinished, 'sky');
    const configured = new MastodonService(site.credentials);
    await configured.initialize();
    onTestFinished(() => configured.shutdown());
    site.overrides.set(route, res => {
      res.writeHead(422, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Rejected ' + site.credentials.accessToken }));
    });
    const mediaPath = route.endsWith('media') ? join(dir, 'sky.png') : undefined;
    if (mediaPath) await writeFile(mediaPath, png());
    const result = await new MastodonPostTool(configured).execute({ text: 'Sky', mediaPath, altText: 'Sky' });
    expect(site.requests.filter(r => r.method === 'POST').map(r => r.method + ' ' + r.path)).toEqual([route]);
    expect(result.success).toBe(false);
    expect(result.error).toBeTruthy();
    expect(JSON.stringify(result).includes(site.credentials.accessToken)).toBe(false);
  });

  it('sends through the configured tool with fresh limits and returns only checked fields', async ({ onTestFinished }) => {
    const site = await instance(onTestFinished, 'sky');
    const configured = new MastodonService(site.credentials);
    await configured.initialize();
    onTestFinished(() => configured.shutdown());
    const { instanceUrl, accessToken } = site.credentials;
    site.overrides.set('POST /api/v1/statuses', res => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        id: '42', url: instanceUrl + '/@sky/42', account: { id: 'sky' }, content: '<p>Echo ' + accessToken + '</p>',
      }));
    });
    const mediaPath = join(dir, 'tool.png');
    await writeFile(mediaPath, png());
    const result = await new MastodonPostTool(configured).execute({ text: 'Sky', mediaPath, altText: 'Clear sky' });
    expect(result).toMatchObject({ success: true, data: { id: '42', url: instanceUrl + '/@sky/42' } });
    expect(decoded(JSON.stringify(result))).not.toContain(accessToken.toLowerCase());
    expect(site.requests.map(r => r.method + ' ' + r.path)).toEqual([
      'GET /api/v1/accounts/verify_credentials', 'GET /api/v2/instance',
      'POST /api/v2/media', 'GET /api/v1/media/' + site.mediaId, 'POST /api/v1/statuses', 'GET /api/v1/statuses/42',
    ]);
    expect(site.requests[2].body).toContain('Clear sky');
  });

  it('never polls or posts an attachment ID holding the bearer from the configured tool', async ({ onTestFinished }) => {
    const site = await instance(onTestFinished, 'sky');
    const configured = new MastodonService(site.credentials);
    await configured.initialize();
    onTestFinished(() => configured.shutdown());
    site.overrides.set('POST /api/v2/media', res => {
      res.writeHead(202, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: site.credentials.accessToken, url: null }));
    });
    const mediaPath = join(dir, 'echo.png');
    await writeFile(mediaPath, png());
    const result = await new MastodonPostTool(configured).execute({ text: 'Sky', mediaPath, altText: 'Sky' });
    expect(result.success).toBe(false);
    expect(site.requests.some(r => decoded(r.path).includes(site.credentials.accessToken))).toBe(false);
    expect(creates(site)).toHaveLength(0);
    expect(JSON.stringify(result)).not.toContain(site.credentials.accessToken);
  });

  it('requires picture bytes strictly below the advertised limit', async ({ onTestFinished }) => {
    const site = await instance(onTestFinished, 'sky');
    const file = new File([png('12345678')], 'sky.png', { type: 'image/png' });
    const result = await service.sendStatus(site.credentials, { text: 'Sky', pictures: [{ file, altText: 'Sky' }] });
    expect(result).toMatchObject({ outcome: 'refused', code: 'picture_too_large' });
    expect(site.requests).toHaveLength(2);
  });

  it('refuses an incomplete configuration and invalid pictures before any write', async ({ onTestFinished }) => {
    const site = await instance(onTestFinished, 'west');
    const picture = (type: string, size: number) => ({
      file: new File([new Uint8Array(size)], 'sky.png', { type }), altText: 'Sky',
    });
    const valid = picture('image/png', 31);
    const send = (...pictures) => service.sendStatus(site.credentials, { text: 'Sky', pictures });
    expect(await send(valid, valid)).toMatchObject({ outcome: 'refused', code: 'too_many_pictures' });
    expect(await send(picture('image/jpeg', 12))).toMatchObject({ outcome: 'refused', code: 'unsupported_type' });
    expect(await send(picture('image/png', 33))).toMatchObject({ outcome: 'refused', code: 'picture_too_large' });
    delete site.statuses.characters_reserved_per_url;
    expect(await send()).toMatchObject({ outcome: 'refused', code: 'limits_unavailable', message: expect.any(String) });
    expect(site.requests.every(r => ['/api/v1/accounts/verify_credentials', '/api/v2/instance'].includes(r.path))).toBe(true);
  });

  it('never uses configured credentials for an incomplete call', async ({ onTestFinished }) => {
    const site = await instance(onTestFinished, 'west');
    for (const invalid of [{ instanceUrl: site.credentials.instanceUrl }, { accessToken: 'fixture' }, undefined]) {
      expect(await service.verifyAccount(invalid)).toMatchObject({ outcome: 'refused' });
      expect(await service.sendStatus(invalid, { text: 'Hello' })).toMatchObject({ outcome: 'refused' });
    }
    expect(site.requests).toHaveLength(0);
    expect(seen).toHaveLength(0);
  });

  it('leaves a lost acknowledgement unknown after exactly one accepted create', async ({ onTestFinished }) => {
    const site = await instance(onTestFinished, 'east');
    site.overrides.set('POST /api/v1/statuses', res => res.destroy());
    const result = await service.sendStatus(site.credentials, { text: 'Hello' });
    expect(result).toMatchObject({ outcome: 'unknown' });
    expect(creates(site)).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain(site.credentials.accessToken);
  });

  // Mastodon's spam filter can answer a create with 200 and a status it never saved
  // (https://github.com/mastodon/mastodon/blob/v4.5.0/app/lib/antispam.rb#L19-L33), so a confirmed
  // send first reads the status back by its ID with the same token.
  it.for([
    ['a 404, as for a post the spam filter dropped', (res, site) => {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Record not found ' + site.credentials.accessToken }));
    }],
    ['another status', (res, site) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: '43', url: site.credentials.instanceUrl + '/@sky/43', account: { id: 'sky' } }));
    }],
    ['another account', (res, site) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: '42', url: site.credentials.instanceUrl + '/@sky/42', account: { id: 'moon' } }));
    }],
    ['another address', (res, site) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: '42', url: site.credentials.instanceUrl + '/@moon/42', account: { id: 'sky' } }));
    }],
    ['no answer', res => res.destroy()],
    ['a redirect to another instance', (res, site, other) => {
      res.writeHead(307, { location: other.credentials.instanceUrl + '/api/v1/statuses/42' });
      res.end();
    }],
  ])('leaves a created status unknown when its read-back gives %s', async ([, answer], { onTestFinished }) => {
    const site = await instance(onTestFinished, 'sky');
    const other = await instance(onTestFinished, 'moon');
    site.overrides.set('GET /api/v1/statuses/42', (res, req) => answer(res, site, other, req));
    const result = await service.sendStatus(site.credentials, { text: 'Hello' });
    expect(result).toEqual({
      outcome: 'unknown', code: 'not_read_back',
      message: 'Could not confirm the created status. The instance did not return it when read back. Check the instance before posting again.',
    });
    // One create, then one read of that status by its ID with the same bearer. The read is never a second create.
    expect(site.requests.slice(2).map(r => r.method + ' ' + r.path)).toEqual(['POST /api/v1/statuses', 'GET /api/v1/statuses/42']);
    expect(site.requests.every(r => r.authenticated)).toBe(true);
    expect(other.requests).toHaveLength(0);
  });

  it('names a token that cannot read the created status back', async ({ onTestFinished }) => {
    const site = await instance(onTestFinished, 'sky');
    // A token without read:statuses (https://github.com/mastodon/mastodon/blob/v4.5.0/app/controllers/api/v1/statuses_controller.rb#L8).
    site.overrides.set('GET /api/v1/statuses/42', res => {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'This action is outside the authorized scopes' }));
    });
    expect(await service.sendStatus(site.credentials, { text: 'Hello' })).toEqual({
      outcome: 'unknown', code: 'insufficient_scope',
      message: 'Could not confirm the created status. The access token lacks a scope this action needs. Check the instance before posting again.',
    });
    expect(creates(site)).toHaveLength(1);
  });

  it('confirms a status only after reading it back once', async ({ onTestFinished }) => {
    const site = await instance(onTestFinished, 'sky');
    expect(await service.sendStatus(site.credentials, { text: 'Hello' })).toMatchObject({
      outcome: 'confirmed', id: '42', url: site.credentials.instanceUrl + '/@sky/42',
    });
    expect(site.requests.map(r => r.method + ' ' + r.path)).toEqual([
      'GET /api/v1/accounts/verify_credentials', 'GET /api/v2/instance', 'POST /api/v1/statuses', 'GET /api/v1/statuses/42',
    ]);
  });

  it('reports a validation answer as a refusal in the package wording only', async ({ onTestFinished }) => {
    const site = await instance(onTestFinished, 'east');
    const { accessToken } = site.credentials;
    const errors = [
      { error: 'Validation failed: Text character limit of 500 exceeded. Bearer ' + accessToken, code: 'invalid_language' },
      { error: 'Validation failed: ' + accessToken.replaceAll('-', '%2D') },
    ];
    let next = 0;
    site.overrides.set('POST /api/v1/statuses', res => {
      res.writeHead(422, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(errors[next++]));
    });
    for (let round = 0; round < errors.length; round++) {
      expect(await service.sendStatus(site.credentials, { text: 'Hello' })).toEqual({
        outcome: 'refused', httpStatus: 422, code: 'validation_failed',
        message: 'The instance did not create the status. The instance found the request invalid.',
      });
    }
    expect(creates(site)).toHaveLength(2);
  });

  it('does not follow redirects to another instance', async ({ onTestFinished }) => {
    const site = await instance(onTestFinished, 'east');
    const other = await instance(onTestFinished, 'west');
    site.overrides.set('POST /api/v1/statuses', res => {
      res.writeHead(307, { location: other.credentials.instanceUrl + '/api/v1/statuses' });
      res.end();
    });
    expect(await service.sendStatus(site.credentials, { text: 'Hello' })).toMatchObject({ outcome: 'unknown' });
    expect(other.requests).toHaveLength(0);
    expect(creates(site)).toHaveLength(1);
  });

  it('waits on unreadable instance data and never creates a status after failed processing', async ({ onTestFinished }) => {
    const site = await instance(onTestFinished, 'west');
    const post = {
      text: 'Hello',
      pictures: [{ file: new File([png()], 'sky.png', { type: 'image/png' }), altText: 'Blue sky' }],
    };
    site.overrides.set('GET /api/v2/instance', res => {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Maintenance' }));
    });
    expect(await service.sendStatus(site.credentials, post)).toEqual({
      outcome: 'refused', httpStatus: 503, code: 'server_unavailable',
      message: 'Could not read the instance limits. The instance could not answer the request.',
    });
    expect(site.requests).toHaveLength(2);
    site.overrides.clear();
    site.overrides.set('GET /api/v1/media/' + site.mediaId, res => {
      res.writeHead(422, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Processing failed' }));
    });
    expect(await service.sendStatus(site.credentials, post)).toEqual({
      outcome: 'refused', httpStatus: 422, code: 'rejected',
      message: 'Could not process the pictures. The instance rejected the request.',
    });
    expect(site.requests.slice(2).map(r => r.method + ' ' + r.path)).toEqual([
      'GET /api/v1/accounts/verify_credentials', 'GET /api/v2/instance', 'POST /api/v2/media', 'GET /api/v1/media/' + site.mediaId,
    ]);
  });

  it.for([200, 503])('keeps an inconclusive %i create outcome unknown', async (status, { onTestFinished }) => {
    const site = await instance(onTestFinished, 'west');
    site.overrides.set('POST /api/v1/statuses', res => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Missing receipt' }));
    });
    expect(await service.sendStatus(site.credentials, { text: 'Hello' })).toEqual({
      outcome: 'unknown', httpStatus: status, code: 'unconfirmed',
      message: 'Could not confirm the created status. Check the instance before posting again.',
    });
    expect(creates(site)).toHaveLength(1);
  });

  // A 401 comes from the token check before the action runs, with or without a body. A 422 is a
  // refusal only for the answers Mastodon gives before it saves; any other 422 stays unknown.
  it.for([
    ['an empty 401', 401, '', 'refused', 'unauthorized',
      'The instance did not create the status. The instance did not accept the access token.'],
    ['a 401 with an error', 401, JSON.stringify({ error: 'The access token is invalid' }), 'refused', 'unauthorized',
      'The instance did not create the status. The instance did not accept the access token.'],
    ['Record invalid', 422, JSON.stringify({ error: 'Record invalid' }), 'refused', 'validation_failed',
      'The instance did not create the status. The instance found the request invalid.'],
    ['an unlisted 422', 422, JSON.stringify({ error: 'Something else' }), 'unknown', 'unconfirmed',
      'Could not confirm the created status. Check the instance before posting again.'],
  ])('classifies a create answered with %s', async ([, status, body, outcome, code, message], { onTestFinished }) => {
    const site = await instance(onTestFinished, 'west');
    site.overrides.set('POST /api/v1/statuses', res => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(body);
    });
    expect(await service.sendStatus(site.credentials, { text: 'Hello' })).toEqual({ outcome, httpStatus: status, code, message });
    expect(creates(site)).toHaveLength(1);
  });

  it.for([
    ['a decimal reference with eight digits', 'Validation failed: fixture&#00000045;sky'],
    ['a hexadecimal reference with seven digits', 'Validation failed: fixture&#x000002D;sky'],
    ['a combining grapheme joiner', 'Validation failed: fixture\u034f-sky'],
    ['a variation selector', 'Validation failed: fixture-\ufe0fsky'],
    ['an empty element', 'Validation failed: <p>fixture<b></b>-sky</p>'],
    ['a quoted attribute holding a closing bracket', 'Validation failed: <p>fixture<b title=">">-sky</b></p>'],
    ['a comment holding a closing bracket', 'Validation failed: <p>fixture<!-- > -->-sky</p>'],
    ['five layers of percent-encoding', 'Validation failed: fixture%252525252Dsky'],
    ['base64', 'Validation failed: Zml4dHVyZS1za3k='],
  ])('never returns a server message holding the bearer behind %s', async ([, error], { onTestFinished }) => {
    const site = await instance(onTestFinished, 'sky');
    expect(site.credentials.accessToken).toBe('fixture-sky');
    site.overrides.set('POST /api/v1/statuses', res => {
      res.writeHead(422, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error }));
    });
    // Only the package's own wording comes back, whatever the server wrote.
    expect(await service.sendStatus(site.credentials, { text: 'Hello' })).toEqual({
      outcome: 'refused', httpStatus: 422, code: 'validation_failed',
      message: 'The instance did not create the status. The instance found the request invalid.',
    });
    expect(creates(site)).toHaveLength(1);
  });

  it('never returns verification or upload text the server wrote', async ({ onTestFinished }) => {
    const site = await instance(onTestFinished, 'sky');
    const description = 'Validation failed: <p>fixture<b title=">">-sky</b></p>';
    site.overrides.set('GET /api/v1/accounts/verify_credentials', res => {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'The access token is invalid', error_description: description }));
    });
    expect(await service.verifyAccount(site.credentials)).toEqual({
      outcome: 'refused', httpStatus: 401, code: 'unauthorized',
      message: 'Could not verify the account. The instance did not accept the access token.',
    });
    site.overrides.clear();
    site.overrides.set('POST /api/v2/media', res => {
      res.writeHead(422, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Validation failed: fixture&#00000045;sky' }));
    });
    const file = new File([png()], 'sky.png', { type: 'image/png' });
    expect(await service.sendStatus(site.credentials, { text: 'Sky', pictures: [{ file, altText: 'Sky' }] })).toEqual({
      outcome: 'refused', httpStatus: 422, code: 'validation_failed',
      message: 'Could not process the pictures. The instance found the request invalid.',
    });
    expect(creates(site)).toHaveLength(0);
  });

  it('returns the text it sent, never created content the server rendered', async () => {
    const original = ANSWERS['POST /api/v1/statuses'];
    ANSWERS['POST /api/v1/statuses'] = { ...original, content: '<p>test<b title=">">-token</p>' };
    try {
      expect(await service.postStatus({ text: 'Hello' })).toMatchObject({ id: '10', content: 'Hello' });
      const reply = await new MastodonReplyTool(service).execute({ statusId: '10', text: 'Hello' });
      expect(reply).toMatchObject({ success: true, data: { id: '10', content: 'Hello' } });
    } finally {
      ANSWERS['POST /api/v1/statuses'] = original;
    }
  });

  it('never returns the server text of a failed reply, adapter send or reaction', async ({ onTestFinished }) => {
    const site = await instance(onTestFinished, 'sky');
    const configured = new MastodonService(site.credentials);
    await configured.initialize();
    onTestFinished(() => configured.shutdown());
    const echo = res => {
      res.writeHead(422, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Rejected ' + site.credentials.accessToken }));
    };
    site.overrides.set('POST /api/v1/statuses', echo);
    site.overrides.set('POST /api/v1/statuses/10/favourite', echo);
    expect(await new MastodonReplyTool(configured).execute({ statusId: '10', text: 'Hello' })).toEqual({
      success: false, error: 'Could not post the reply. The instance rejected the request.',
    });
    const adapter = new MastodonChannelAdapter(configured);
    await expect(adapter.sendMessage('home', { blocks: [{ type: 'text', text: 'Hello' }] }))
      .rejects.toThrow(/^Could not post the status\. The instance rejected the request\.$/);
    await expect(adapter.addReaction('home', '10', 'star'))
      .rejects.toThrow(/^Could not favourite the status\. The instance rejected the request\.$/);
    expect(creates(site)).toHaveLength(2);
  });

  it('names the undo in a failed unboost or unfavourite', async ({ onTestFinished }) => {
    const site = await instance(onTestFinished, 'sky');
    const configured = new MastodonService(site.credentials);
    await configured.initialize();
    onTestFinished(() => configured.shutdown());
    const echo = res => {
      res.writeHead(422, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Rejected ' + site.credentials.accessToken }));
    };
    for (const action of ['reblog', 'unreblog', 'favourite', 'unfavourite']) site.overrides.set('POST /api/v1/statuses/10/' + action, echo);
    const boost = new MastodonBoostTool(configured);
    const favourite = new MastodonFavouriteTool(configured);
    expect(await boost.execute({ statusId: '10', undo: true })).toEqual({
      success: false, error: 'Could not undo the boost. The instance rejected the request.',
    });
    expect(await favourite.execute({ statusId: '10', undo: true })).toEqual({
      success: false, error: 'Could not undo the favourite. The instance rejected the request.',
    });
    expect(await boost.execute({ statusId: '10' })).toEqual({
      success: false, error: 'Could not boost the status. The instance rejected the request.',
    });
    expect(await favourite.execute({ statusId: '10' })).toEqual({
      success: false, error: 'Could not favourite the status. The instance rejected the request.',
    });
    expect(site.requests.map(r => r.method + ' ' + r.path)).toEqual([
      'POST /api/v1/statuses/10/unreblog', 'POST /api/v1/statuses/10/unfavourite',
      'POST /api/v1/statuses/10/reblog', 'POST /api/v1/statuses/10/favourite',
    ]);
  });

  it('keeps a duplicate record answer unknown, because the status can exist', async ({ onTestFinished }) => {
    const site = await instance(onTestFinished, 'east');
    site.overrides.set('POST /api/v1/statuses', res => {
      res.writeHead(422, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Duplicate record' }));
    });
    const result = await service.sendStatus(site.credentials, { text: '#launchday2027 Hello' });
    expect(result).toEqual({
      outcome: 'unknown', httpStatus: 422, code: 'duplicate_record',
      message: 'Could not confirm the created status. The instance reported a duplicate record, so the status can exist.',
    });
    expect(creates(site)).toHaveLength(1);
  });

  it('refuses the media answers Mastodon gives before it saves a status', async ({ onTestFinished }) => {
    const site = await instance(onTestFinished, 'east');
    site.overrides.set('POST /api/v1/statuses', res => {
      res.writeHead(422, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Cannot attach files that have not finished processing. Try again in a moment!' }));
    });
    expect(await service.sendStatus(site.credentials, { text: 'Hello' })).toEqual({
      outcome: 'refused', httpStatus: 422, code: 'media_not_ready',
      message: 'The instance did not create the status. A picture had not finished processing.',
    });
    expect(creates(site)).toHaveLength(1);
  });

  it('counts conjuncts as Mastodon does, one cluster per consonant', async ({ onTestFinished }) => {
    const limits = { charactersReservedPerUrl: 23 };
    expect(countMastodonCharacters('\u0915\u094d\u0937', limits)).toBe(2);
    expect(countMastodonCharacters('\u0939\u093f\u0928\u094d\u0926\u0940', limits)).toBe(3);
    // A prepended dot reph joins the next consonant in every version.
    expect(countMastodonCharacters('\u0d4e\u0d15', limits)).toBe(1);
    const site = await instance(onTestFinished, 'sky', 500);
    const text = '\u0915\u094d\u0937'.repeat(300);
    expect(countMastodonCharacters(text, limits)).toBe(600);
    expect(await service.sendStatus(site.credentials, { text })).toMatchObject({ outcome: 'refused', code: 'text_too_long' });
    expect(creates(site)).toHaveLength(0);
  });

  it('counts a link as text when its domain holds a code point Mastodon cannot encode', () => {
    const link = 'https://\u{1f600}.com/' + 'a'.repeat(200);
    expect(countMastodonCharacters([link, link, link].join(' '), { charactersReservedPerUrl: 23 })).toBe(644);
  });

  // Where Unicode versions disagree, the larger count is used, so no status Mastodon refuses is sent.
  it('counts a mark added after Unicode 15.0 as its own cluster, as Mastodon does', async ({ onTestFinished }) => {
    const limits = { charactersReservedPerUrl: 23 };
    // U+0897 joins the letter before it from Unicode 16.0. Mastodon's Ruby uses Unicode 15.0.
    expect(countMastodonCharacters('a\u0897', limits)).toBe(2);
    const site = await instance(onTestFinished, 'sky', 500);
    const text = 'a\u0897'.repeat(500);
    expect(countMastodonCharacters(text, limits)).toBe(1000);
    expect(await service.sendStatus(site.credentials, { text })).toMatchObject({ outcome: 'refused', code: 'text_too_long' });
    expect(creates(site)).toHaveLength(0);
  });

  it('counts clusters every Unicode version agrees on once', () => {
    const limits = { charactersReservedPerUrl: 23 };
    for (const [text, count] of [
      ['\u{1f468}\u200d\u{1f469}\u200d\u{1f467}', 1], ['\u{1f1fa}\u{1f1f8}\u{1f1ec}\u{1f1e7}', 2], ['e\u0301', 1],
      ['a\r\nb', 3], ['\u1100\u1161\u11a8', 1], ['\ud55c\uad6d\uc5b4', 3], ['\u{1f44d}\u{1f3fd}', 1], ['\u0600\u0661', 1],
    ] as const) expect(countMastodonCharacters(text, limits), text).toBe(count);
  });

  it('charges a link whose domain IDNA 2003 and UTS 46 judge differently at the larger count', () => {
    const limits = { charactersReservedPerUrl: 23 };
    // UTS 46 encodes this label. IDNA 2003 refuses it (RFC 3454, section 6), so Mastodon counts the text.
    const rtl = 'https://\u06271.com/' + 'a'.repeat(200);
    expect(countMastodonCharacters([rtl, rtl, rtl].join(' '), limits)).toBe(647);
    // IDNA 2003 maps the joiner away and accepts this label, UTS 46 refuses it. The text is longer.
    expect(countMastodonCharacters('https://a\u200db.com/' + 'x'.repeat(490), limits)).toBe(505);
    // A short link is charged the URL weight either way.
    expect(countMastodonCharacters('https://\u00e9.com/', limits)).toBe(23);
  });

  it('counts a link the IDNA versions judge differently apart from the characters beside it', async ({ onTestFinished }) => {
    const limits = { charactersReservedPerUrl: 23 };
    // The link alone is 23 clusters. Read as text, its last character U+0600 joins the "!" after it.
    // Read as a link, Mastodon puts 23 placeholder characters there and counts the "!" on its own: 501.
    const text = 'a'.repeat(476) + ' https://\u00e9.com/' + 'a'.repeat(8) + '\u0600!';
    expect(countMastodonCharacters(text, limits)).toBe(501);
    const site = await instance(onTestFinished, 'sky', 500);
    expect(await service.sendStatus(site.credentials, { text })).toMatchObject({ outcome: 'refused', code: 'text_too_long' });
    expect(creates(site)).toHaveLength(0);
  });

  it('compares advertised MIME types without case and refuses a picture with no pixels', async ({ onTestFinished }) => {
    const site = await instance(onTestFinished, 'sky');
    site.media.supported_mime_types = ['IMAGE/PNG'];
    const file = new File([png()], 'sky.png', { type: 'image/png' });
    expect(await service.sendStatus(site.credentials, { text: 'Sky', pictures: [{ file, altText: 'Sky' }] }))
      .toMatchObject({ outcome: 'confirmed' });
    // A PNG header declaring zero width.
    const header = Buffer.from('89504e470d0a1a0a0000000d494844520000000000000001', 'hex');
    const empty = new File([header], 'sky.png', { type: 'image/png' });
    expect(await service.sendStatus(site.credentials, { text: 'Sky', pictures: [{ file: empty, altText: 'Sky' }] }))
      .toMatchObject({ outcome: 'refused', code: 'unreadable_picture' });
    expect(site.requests.filter(r => r.path === '/api/v2/media')).toHaveLength(1);
  });

  it('posts with the account the configured service was initialised with', async ({ onTestFinished }) => {
    const site = await instance(onTestFinished, 'sky');
    const other = await instance(onTestFinished, 'moon');
    const config = { ...site.credentials };
    const configured = new MastodonService(config);
    await configured.initialize();
    onTestFinished(() => configured.shutdown());
    Object.assign(config, other.credentials);
    const result = await new MastodonPostTool(configured).execute({ text: 'Sky' });
    expect(result).toMatchObject({ success: true, data: { outcome: 'confirmed', id: '42' } });
    expect(creates(site)).toHaveLength(1);
    expect(other.requests).toHaveLength(0);
  });

  it('strips the status and moves a lone content warning into it, as Mastodon does', async ({ onTestFinished }) => {
    const site = await instance(onTestFinished, 'sky', 5);
    expect(countMastodonCharacters('Hello\n', { charactersReservedPerUrl: 23 })).toBe(5);
    expect(await service.sendStatus(site.credentials, { text: 'Hello\n' })).toMatchObject({ outcome: 'confirmed' });
    expect(JSON.parse(creates(site)[0].body)).toMatchObject({ status: 'Hello\n' });
    site.statuses.max_characters = 8;
    const warning = await service.sendStatus(site.credentials, { text: '', spoilerText: 'Heads up' });
    expect(warning).toMatchObject({ outcome: 'confirmed' });
    expect(JSON.parse(creates(site)[1].body)).toMatchObject({ status: '', spoiler_text: 'Heads up' });
  });

  it('accepts a configured localhost instance on the tool path', async ({ onTestFinished }) => {
    const site = await instance(onTestFinished, 'sky', 500, 23, 'localhost');
    expect(site.credentials.instanceUrl).toMatch(/^http:\/\/localhost:\d+$/);
    expect(await service.sendStatus(site.credentials, { text: 'Hello' })).toMatchObject({ outcome: 'confirmed' });
    const configured = new MastodonService(site.credentials);
    await configured.initialize();
    onTestFinished(() => configured.shutdown());
    const mediaPath = join(dir, 'local.png');
    await writeFile(mediaPath, png());
    const result = await new MastodonPostTool(configured).execute({ text: 'Sky', mediaPath, altText: 'Sky' });
    expect(result).toMatchObject({ success: true, data: { outcome: 'confirmed', id: '42' } });
    expect(await configured.uploadMedia(mediaPath, 'Sky')).toBe(site.mediaId);
  });

  it('reads the profile from verify_credentials', async () => {
    const profile = await service.getProfile();

    expect(requests()).toEqual([{ method: 'GET', path: '/api/v1/accounts/verify_credentials', query: {} }]);
    expect(profile).toMatchObject({ id: '1', username: 'agent', displayName: 'Agent', source: { privacy: 'public' } });
  });

  it('searches through GET /api/v2/search with the query, type and limit', async () => {
    const result = await service.searchAll('agents', { type: 'hashtags', limit: 5 });

    expect(requests()).toEqual([
      { method: 'GET', path: '/api/v2/search', query: { q: 'agents', type: 'hashtags', limit: '5' } },
    ]);
    expect(result.hashtags.map((tag) => tag.name)).toEqual(['agents']);
  });

  it('posts a status as JSON, the options in snake_case', async () => {
    const result = await service.postStatus({
      text: 'Hello',
      spoilerText: 'CW',
      visibility: 'unlisted',
      mediaIds: ['m1'],
      inReplyToId: '9',
      sensitive: true,
      language: 'en',
    });

    expect(requests()).toEqual([{ method: 'POST', path: '/api/v1/statuses', query: {} }]);
    expect(seen[0].contentType).toMatch(/^application\/json/);
    expect(JSON.parse(seen[0].body)).toEqual({
      status: 'Hello',
      spoiler_text: 'CW',
      visibility: 'unlisted',
      media_ids: ['m1'],
      in_reply_to_id: '9',
      sensitive: true,
      language: 'en',
    });
    // The address names another origin than the configured instance, so it is not returned.
    expect(result).toEqual({ id: '10', url: null, content: 'Hello' });
  });

  it('boosts, favourites, reads the context of and deletes a status by its id', async () => {
    await service.boostStatus('10');
    await service.favouriteStatus('10');
    const context = await service.getStatusContext('10');
    await service.deleteStatus('10');

    expect(requests()).toEqual([
      { method: 'POST', path: '/api/v1/statuses/10/reblog', query: {} },
      { method: 'POST', path: '/api/v1/statuses/10/favourite', query: {} },
      { method: 'GET', path: '/api/v1/statuses/10/context', query: {} },
      { method: 'DELETE', path: '/api/v1/statuses/10', query: {} },
    ]);
    expect(context.descendants.map((status) => status.id)).toEqual(['12']);
  });

  it('lists trending tags and the local timeline, each with its limit', async () => {
    const tags = await service.getTrending('tags', 3);
    const timeline = await service.getTimeline('local', 5);

    expect(requests()).toEqual([
      { method: 'GET', path: '/api/v1/trends/tags', query: { limit: '3' } },
      { method: 'GET', path: '/api/v1/timelines/public', query: { limit: '5', local: 'true' } },
    ]);
    expect(tags.map((tag) => tag.name)).toEqual(['ai']);
    expect(timeline.map((status) => status.id)).toEqual(['l1']);
  });

  it('looks an account up by its acct and follows it by its id', async () => {
    const account = await service.lookupAccount('user@example.test');
    const relationship = await service.followAccount(account.id);

    expect(requests()).toEqual([
      { method: 'GET', path: '/api/v1/accounts/lookup', query: { acct: 'user@example.test' } },
      { method: 'POST', path: '/api/v1/accounts/100/follow', query: {} },
    ]);
    expect(relationship.following).toBe(true);
  });

  it('uploads media as a multipart form and waits until the server has processed it', async () => {
    const file = join(dir, 'image.png');
    await writeFile(file, 'fake-image-data');

    const id = await service.uploadMedia(file, 'Alt text');

    expect(id).toBe('m1');
    expect(requests()).toEqual([
      { method: 'POST', path: '/api/v2/media', query: {} },
      { method: 'GET', path: '/api/v1/media/m1', query: {} },
    ]);
    expect(seen[0].contentType).toMatch(/^multipart\/form-data; boundary=/);
    expect(seen[0].body).toContain('filename="image.png"');
    expect(seen[0].body).toContain('fake-image-data');
    expect(seen[0].body).toContain('name="description"');
    expect(seen[0].body).toContain('Alt text');
  });
});

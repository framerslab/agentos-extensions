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
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { countMastodonCharacters, MastodonPostTool, MastodonService } from '../src/index.js';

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

/** A separate origin for each caller, with mutable limits and a record of accepted requests. */
async function instance(cleanup, name: string, maximum = 500, reserved = 23) {
  const credentials = { instanceUrl: '', accessToken: 'fixture-' + name };
  const statuses = { max_characters: maximum, characters_reserved_per_url: reserved, max_media_attachments: 1 };
  const media = { supported_mime_types: ['image/png'], image_size_limit: 32, video_size_limit: 128 };
  const requests: { path: string; authenticated: boolean; body: string }[] = [];
  const answers = {
    'GET /api/v1/accounts/verify_credentials': { id: name, username: name, acct: name },
    'GET /api/v2/instance': { configuration: { statuses, media_attachments: media } },
    'POST /api/v2/media': { id: name, url: null },
    ['GET /api/v1/media/' + name]: { id: name, url: 'https://example.com/sky.png' },
    'POST /api/v1/statuses': { id: '42', url: '' },
  };
  const overrides = new Map();
  const origin = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const authenticated = req.headers.authorization === 'Bearer ' + credentials.accessToken;
    requests.push({ path: req.url, authenticated, body: Buffer.concat(chunks).toString() });
    const route = req.method + ' ' + req.url;
    if (overrides.has(route)) return overrides.get(route)(res, req);
    res.setHeader('Content-Type', 'application/json');
    res.statusCode = !(route in answers) ? 404 : route === 'POST /api/v2/media' ? 202 : 200;
    res.end(JSON.stringify(answers[route] ?? { error: 'Unexpected request' }));
  });
  origin.listen(0, '127.0.0.1');
  await once(origin, 'listening');
  cleanup(() => new Promise<void>(resolve => origin.close(() => resolve())));
  credentials.instanceUrl = 'http://127.0.0.1:' + origin.address().port;
  answers['POST /api/v1/statuses'].url = credentials.instanceUrl + '/@' + name + '/42';
  return { name, credentials, statuses, media, requests, overrides };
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
        file: new File([name], 'sky.png', { type: 'image/png' }),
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
      expect(site.requests.map(r => r.path)).toEqual([
        '/api/v1/accounts/verify_credentials', '/api/v2/instance',
        '/api/v1/accounts/verify_credentials', '/api/v2/instance',
        '/api/v2/media', '/api/v1/media/' + name, '/api/v1/statuses',
      ]);
      expect(site.requests.every(r => r.authenticated)).toBe(true);
      expect(site.requests[4].body).toContain('Sunrise in the ' + name);
      expect(site.requests[4].body).toContain('\r\n\r\n' + name + '\r\n');
      expect(JSON.parse(site.requests[6].body)).toMatchObject({ status: text, media_ids: [name] });
    }

    first.statuses.max_characters = 6;
    const original = post('north');
    expect(await service.sendStatus(first.credentials, original)).toMatchObject({
      outcome: 'refused', code: 'text_too_long', limits: { maxCharacters: 6 },
    });
    expect(original.text).toBe(text);
    expect(first.requests.slice(7).map(r => r.path)).toEqual(['/api/v1/accounts/verify_credentials', '/api/v2/instance']);
    expect(second.requests).toHaveLength(7);
    expect(seen).toHaveLength(0);
  });

  it('uses the limit belonging to each origin when only one post fits', async ({ onTestFinished }) => {
    const sites = [await instance(onTestFinished, 'north', 7, 5), await instance(onTestFinished, 'south', 11, 9)];
    const results = await Promise.all(sites.map(site => service.sendStatus(site.credentials, { text: '12345678' })));
    expect(results[0]).toMatchObject({ outcome: 'refused', code: 'text_too_long' });
    expect(results[1]).toMatchObject({ outcome: 'confirmed', accountId: 'south' });
    expect(sites.map(site => site.requests.filter(r => r.path === '/api/v1/statuses').length)).toEqual([0, 1]);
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
      const receipt = fields.id === 'job-7' ? fields : { url: site.credentials.instanceUrl + '/@sky/42', ...fields };
      res.end(JSON.stringify(receipt));
    });
    expect((await service.sendStatus(site.credentials, { text: 'Hello' })).outcome).toBe('unknown');
    expect(site.requests.filter(r => r.path === '/api/v1/statuses')).toHaveLength(1);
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
    expect(site.requests.some(r => r.path === '/api/v1/statuses')).toBe(false);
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
    site.overrides.set('GET /api/v1/media/7', res => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: '8', url: 'https://example.com/8.png' }));
    });
    const file = new File(['sky'], 'sky.png', { type: 'image/png' });
    const result = await service.sendStatus(site.credentials, { text: 'Sky', pictures: [{ file, altText: 'Sky' }] });
    expect(result).toMatchObject({ outcome: 'refused', code: 'media_failed' });
    expect(site.requests.slice(2).map(r => r.path)).toEqual(['/api/v2/media', '/api/v1/media/7']);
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
    if (mediaPath) await writeFile(mediaPath, 'sky');
    const result = await new MastodonPostTool(configured).execute({ text: 'Sky', mediaPath });
    expect(site.requests.map(r => 'POST ' + r.path)).toEqual([route]);
    expect(result.success).toBe(false);
    expect(result.error).toBeTruthy();
    expect(JSON.stringify(result).includes(site.credentials.accessToken)).toBe(false);
  });

  it('requires picture bytes strictly below the advertised limit', async ({ onTestFinished }) => {
    const site = await instance(onTestFinished, 'sky');
    const file = new File([new Uint8Array(32)], 'sky.png', { type: 'image/png' });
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
    expect(site.requests.filter(r => r.path === '/api/v1/statuses')).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain(site.credentials.accessToken);
  });

  it('keeps safe error details without confirming a failed create', async ({ onTestFinished }) => {
    const site = await instance(onTestFinished, 'east');
    site.overrides.set('POST /api/v1/statuses', res => {
      res.writeHead(422, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Invalid language. Bearer ' + site.credentials.accessToken, code: 'invalid_language' }));
    });
    const result = await service.sendStatus(site.credentials, { text: 'Hello' });
    expect(result).toMatchObject({
      outcome: 'unknown', httpStatus: 422, code: 'invalid_language', message: expect.stringContaining('Invalid language'),
    });
    expect(JSON.stringify(result)).not.toContain(site.credentials.accessToken);
    expect(site.requests.filter(r => r.path === '/api/v1/statuses')).toHaveLength(1);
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
    expect(site.requests.filter(r => r.path === '/api/v1/statuses')).toHaveLength(1);
  });

  it('waits on unreadable instance data and never creates a status after failed processing', async ({ onTestFinished }) => {
    const site = await instance(onTestFinished, 'west');
    const post = {
      text: 'Hello',
      pictures: [{ file: new File(['sky'], 'sky.png', { type: 'image/png' }), altText: 'Blue sky' }],
    };
    site.overrides.set('GET /api/v2/instance', res => {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Maintenance' }));
    });
    expect(await service.sendStatus(site.credentials, post)).toMatchObject({
      outcome: 'refused', httpStatus: 503, message: expect.stringContaining('Maintenance'),
    });
    expect(site.requests).toHaveLength(2);
    site.overrides.clear();
    site.overrides.set('GET /api/v1/media/west', res => {
      res.writeHead(422, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Processing failed' }));
    });
    expect(await service.sendStatus(site.credentials, post)).toMatchObject({
      outcome: 'refused', httpStatus: 422, message: expect.stringContaining('Processing failed'),
    });
    expect(site.requests.slice(2).map(r => r.path)).toEqual([
      '/api/v1/accounts/verify_credentials', '/api/v2/instance', '/api/v2/media', '/api/v1/media/west',
    ]);
  });

  it.for([200, 503])('keeps an inconclusive %i create outcome unknown', async (status, { onTestFinished }) => {
    const site = await instance(onTestFinished, 'west');
    site.overrides.set('POST /api/v1/statuses', res => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Missing receipt' }));
    });
    expect(await service.sendStatus(site.credentials, { text: 'Hello' })).toMatchObject({ outcome: 'unknown' });
    expect(site.requests.filter(r => r.path === '/api/v1/statuses')).toHaveLength(1);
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
    expect(result).toEqual({ id: '10', url: 'https://example.test/@agent/10', content: '<p>Hello</p>' });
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

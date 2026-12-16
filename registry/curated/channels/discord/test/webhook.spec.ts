import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { inspect } from 'node:util';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createWebhookSender, sendWebhookText, verifyWebhook } from '../src/webhook'; // this package imports without .js (commonjs, moduleResolution bundler)

// `get` answers a GET that follows a redirect, as Discord answers a GET of a webhook's URL with the webhook object.
type Answer = { status: number; body?: string; headers?: Record<string, string>; delayMs?: number; stallBody?: boolean; get?: Answer };
let server: Server; let url = ''; let next: Answer = { status: 200, body: '{"id":"1"}' };
const requests: { method: string; url: string; headers: IncomingMessage['headers']; body: string }[] = [];
const captured: string[] = [];
const sockets: Socket[] = [];
const logger = { info: (m: string, f?: object) => captured.push(JSON.stringify([m, f])), warn: (m: string, f?: object) => captured.push(JSON.stringify([m, f])), error: (m: string, f?: object) => captured.push(JSON.stringify([m, f])) };

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      requests.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body });
      sockets.push(req.socket);
      const answer = req.method === 'GET' && next.get ? next.get : next;
      setTimeout(() => {
        res.writeHead(answer.status, { 'content-type': 'application/json', ...(answer.headers ?? {}) });
        if (answer.stallBody) { res.write('{'); return; } // the headers and one byte, then nothing: the body never ends
        res.end(answer.body ?? '');
      }, answer.delayMs ?? 0);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const address = server.address() as { port: number };
  url = `http://127.0.0.1:${address.port}/api/webhooks/1234/s3cr3t-token`;
});
afterAll(() => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }));

describe('createWebhookSender', () => {
  const sender = () => createWebhookSender({ url, timeoutMs: 500, logger });
  it('posts content and empty allowed_mentions with wait=true, and reads the created message id as sent', async () => {
    next = { status: 200, body: JSON.stringify({ id: '1434812345', channel_id: '99', content: 'hello' }) };
    expect(await sender().post({ content: 'hello' })).toEqual({ outcome: 'sent', deliveryId: '1434812345' });
    const last = requests.at(-1)!;
    expect(last.method).toBe('POST');
    expect(new URL(last.url, 'http://x').searchParams.get('wait')).toBe('true');
    expect(last.headers['content-type']).toBe('application/json');
    expect(JSON.parse(last.body)).toEqual({ content: 'hello', allowed_mentions: { parse: [] } });
  });
  it('a 204 and a 200 without an id are retry with unconfirmed', async () => {
    next = { status: 204 };
    expect(await sender().post({ content: 'x' })).toEqual({ outcome: 'retry', afterMs: 5_000, status: 204 });
    next = { status: 200, body: '{"ok":true}' };
    expect(await sender().post({ content: 'x' })).toEqual({ outcome: 'retry', afterMs: 5_000, status: 200 });
  });
  it('a 429 reads retry_after from the body, else the Retry-After header, else 30 s', async () => {
    next = { status: 429, body: JSON.stringify({ message: 'You are being rate limited.', retry_after: 30, global: false }) };
    expect(await sender().post({ content: 'x' })).toEqual({ outcome: 'retry', afterMs: 30_000, status: 429 });
    next = { status: 429, body: '', headers: { 'retry-after': '7' } };
    expect(await sender().post({ content: 'x' })).toEqual({ outcome: 'retry', afterMs: 7_000, status: 429 });
    next = { status: 429, body: 'not json' };
    expect(await sender().post({ content: 'x' })).toEqual({ outcome: 'retry', afterMs: 30_000, status: 429 });
  });
  it('a 500 is failed with its status; no answer within the timeout is no_answer; 2,001 characters are refused before any request', async () => {
    next = { status: 500, body: '' };
    expect(await sender().post({ content: 'x' })).toEqual({ outcome: 'failed', status: 500, kind: 'status' });
    next = { status: 200, body: '{"id":"1"}', delayMs: 2_000 };
    expect(await sender().post({ content: 'x' })).toEqual({ outcome: 'failed', status: null, kind: 'no_answer' });
    const before = requests.length;
    next = { status: 200, body: '{"id":"1"}' };
    expect(await sender().post({ content: 'y'.repeat(2_001) })).toEqual({ outcome: 'failed', status: null, kind: 'refused' });
    expect(await sender().post({ content: '' })).toEqual({ outcome: 'failed', status: null, kind: 'refused' });
    expect(requests.length).toBe(before);
  });
  it('the deadline holds through the body: a 200 and a 429 whose headers come at once and whose body never ends are no_answer within the timeout', async () => {
    const started = Date.now();
    next = { status: 200, stallBody: true };
    expect(await sender().post({ content: 'x' })).toEqual({ outcome: 'failed', status: null, kind: 'no_answer' });
    next = { status: 429, stallBody: true };
    expect(await sender().post({ content: 'x' })).toEqual({ outcome: 'failed', status: null, kind: 'no_answer' });
    expect(Date.now() - started).toBeLessThan(2_000); // two posts under a 500 ms timeout each, with room
  });
  it("a caller's signal ends a post that is still waiting, as no_answer", async () => {
    next = { status: 200, body: '{"id":"1"}', delayMs: 2_000 };
    const controller = new AbortController();
    const pending = createWebhookSender({ url, timeoutMs: 10_000, logger }).post({ content: 'x', signal: controller.signal });
    setTimeout(() => controller.abort(), 50);
    expect(await pending).toEqual({ outcome: 'failed', status: null, kind: 'no_answer' });
  });
  it('a post of exactly 2,000 characters is sent: the limit is inclusive', async () => {
    next = { status: 200, body: '{"id":"2"}' };
    expect(await sender().post({ content: 'z'.repeat(2_000) })).toEqual({ outcome: 'sent', deliveryId: '2' });
    expect(JSON.parse(requests.at(-1)!.body).content).toHaveLength(2_000);
  });
  it('a signal aborted before the post sends no request and answers no_answer', async () => {
    const before = requests.length;
    next = { status: 200, body: '{"id":"1"}' };
    expect(await sender().post({ content: 'x', signal: AbortSignal.abort() })).toEqual({ outcome: 'failed', status: null, kind: 'no_answer' });
    expect(requests.length).toBe(before);
  });
  it('an error status whose body never ends releases its connection once the answer is given', async () => {
    next = { status: 500, stallBody: true };
    expect(await sender().post({ content: 'x' })).toEqual({ outcome: 'failed', status: 500, kind: 'status' });
    const socket = sockets.at(-1)!;
    const released = socket.destroyed || (await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 1_500); // three times the 500 ms timeout
      socket.once('close', () => { clearTimeout(timer); resolve(true); });
    }));
    socket.destroy(); // a failing run leaves no stalled connection behind
    expect(released).toBe(true);
  });
  it('a refused connection is no_answer, written as the one discord_webhook line', async () => {
    const closed = createServer();
    await new Promise<void>((r) => closed.listen(0, '127.0.0.1', r));
    const { port } = closed.address() as { port: number };
    await new Promise<void>((r) => closed.close(() => r()));
    const lines = captured.length;
    const answer = await createWebhookSender({ url: `http://127.0.0.1:${port}/api/webhooks/1234/s3cr3t-token`, timeoutMs: 2_000, logger }).post({ content: 'x' });
    expect(answer).toEqual({ outcome: 'failed', status: null, kind: 'no_answer' });
    expect(captured.slice(lines)).toEqual([JSON.stringify(['discord_webhook', { outcome: 'no_answer' }])]);
  });
  it('a logger that throws leaves the answer as it is: post still resolves to no_answer', async () => {
    const throwing = { warn: () => { throw new Error('log sink down'); } };
    await expect(createWebhookSender({ url, timeoutMs: 500, logger: throwing }).post({ content: 'x', signal: AbortSignal.abort() }))
      .resolves.toEqual({ outcome: 'failed', status: null, kind: 'no_answer' });
  });
  it('a url that is not a URL throws a TypeError at build that does not carry it', () => {
    let thrown: unknown;
    try { createWebhookSender({ url: 'discord.com/api/webhooks/1234/s3cr3t-token', logger }); } catch (error) { thrown = error; }
    expect(thrown).toBeInstanceOf(TypeError);
    expect(inspect(thrown, { depth: 5 }) + JSON.stringify(thrown) + String((thrown as Error).stack)).not.toContain('s3cr3t-token');
  });
  it('the package root exports the sender and its limit', async () => {
    const root = await import('../src/index');
    expect(root.createWebhookSender).toBe(createWebhookSender);
    expect(root.WEBHOOK_CONTENT_MAX).toBe(2_000);
  });
  it('a redirect is not followed: a 301 is failed with its status, and no GET reads the webhook object as a sent message', async () => {
    // http://discord.com answers a POST with a 301 to https; a followed 301 turns the POST into a GET with no body, and a GET of the
    // webhook's URL answers the webhook object, whose own id would read as a created message although none was posted.
    const before = requests.length;
    next = { status: 301, headers: { location: '/moved' }, get: { status: 200, body: JSON.stringify({ id: '1234', type: 1, name: 'alerts' }) } };
    expect(await sender().post({ content: 'x' })).toEqual({ outcome: 'failed', status: 301, kind: 'status' });
    expect(requests.slice(before).map((r) => r.method)).toEqual(['POST']);
  });
  it('the URL appears in no answer, no thrown error and no log line', async () => {
    const all = JSON.stringify(captured) + JSON.stringify(requests.map((r) => r.body));
    expect(all).not.toContain('s3cr3t-token');
  });
});

// A stand-in Discord for the per-call methods: two incoming webhooks, each with its own token, channel and server, and each
// with its own answer to the check (GET, Get Webhook with Token) and to the post (POST, Execute Webhook), so one test can give
// two webhooks different answers in the same turn.
type CheckMode = 'ok' | 'redirect' | 'not_incoming' | 'server_error' | 'token_in_name' | 'cut' | 'oversized' | 'slow';
type PostMode = 'created' | 'moved' | 'lost' | 'no_id' | 'stall' | 'rate_limited' | 'unknown_webhook' | 'server_error' | 'echo_path' | 'misdirected_once';
interface Hook { id: string; token: string; channelId: string; guildId: string; name: string; check: CheckMode; post: PostMode }

describe('sendWebhookText and verifyWebhook, with the webhook supplied on each call', () => {
  const hooks: Record<'alpha' | 'bravo', Hook> = {
    alpha: { id: '1001', token: 'alpha-s3cr3t-0123456789', channelId: '2001', guildId: '3001', name: 'Alpha alerts', check: 'ok', post: 'created' },
    bravo: { id: '1002', token: 'bravo-s3cr3t-0123456789', channelId: '2002', guildId: '3002', name: 'Bravo news', check: 'ok', post: 'created' },
  };
  const destAlpha = { webhookId: '1001', channelId: '2001', guildId: '3001', name: 'Alpha alerts' };
  const destBravo = { webhookId: '1002', channelId: '2002', guildId: '3002', name: 'Bravo news' };
  const calls: { method: string; path: string; query: string; body: string; headers: IncomingMessage['headers'] }[] = [];
  const lines: string[] = [];
  const seen: unknown[] = [];
  // `apiBase` names the stand-in, set once it listens: the functions take a webhook URL under the Discord API's base address alone.
  const opts = { timeoutMs: 1_000, apiBase: '', logger: { warn: (m: string, f?: object) => { lines.push(JSON.stringify([m, f])); } } };
  let discord: Server; let base = ''; let nextMessageId = 5000;
  let urlAlpha = ''; let urlBravo = '';
  // Called once a 'slow' check's GET has arrived, before its late answer.
  let slowCheckArrived = () => {};

  const json = (res: ServerResponse, status: number, body?: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    res.end(body === undefined ? '' : JSON.stringify(body));
  };
  // Every answer and refusal the tests see, for the last test's search for a secret.
  const send = async (...args: Parameters<typeof sendWebhookText>) => { const r = await sendWebhookText(...args); seen.push(r); return r; };
  const check = async (...args: Parameters<typeof verifyWebhook>) => { const r = await verifyWebhook(...args); seen.push(r); return r; };
  const refused = (stage: string, reason: string, status: number | null = null, extra: object = {}) =>
    ({ outcome: 'refused', stage, reason, status, code: null, message: null, retryAfterMs: null, ...extra });
  const since = (from: number, method: string) => calls.slice(from).filter((c) => c.method === method);

  beforeAll(async () => {
    discord = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const at = new URL(req.url ?? '/', 'http://x');
        calls.push({ method: req.method ?? '', path: at.pathname, query: at.search, body, headers: req.headers });
        const route = /^\/api\/webhooks\/([^/]+)\/([^/]+)$/.exec(at.pathname);
        const hook = Object.values(hooks).find((h) => h.id === route?.[1]);
        if (!route || !hook) { json(res, 404, { message: 'Unknown Webhook', code: 10015 }); return; }
        if (route[2] !== hook.token) { json(res, 401, { message: 'Invalid Webhook Token', code: 50027 }); return; }
        if (req.method === 'GET') {
          if (hook.check === 'redirect') { json(res, 301, undefined, { location: '/elsewhere' }); return; }
          if (hook.check === 'server_error') { json(res, 502); return; }
          if (hook.check === 'cut') { res.writeHead(200, { 'content-type': 'application/json' }); res.write('{'); return; } // a body that never ends
          if (hook.check === 'oversized') { // whole and valid, but over 64 KiB
            json(res, 200, { id: hook.id, type: 1, guild_id: hook.guildId, channel_id: hook.channelId, name: 'n'.repeat(70 * 1_024), avatar: null, application_id: null });
            return;
          }
          // Discord's webhook object for an incoming webhook carries its token; no answer of the sender may repeat it.
          const answer = () => json(res, 200, { id: hook.id, type: hook.check === 'not_incoming' ? 3 : 1, guild_id: hook.guildId, channel_id: hook.channelId,
            name: hook.check === 'token_in_name' ? `Alerts ${hook.token}` : hook.name, avatar: null, application_id: null, token: hook.token });
          if (hook.check === 'slow') { slowCheckArrived(); setTimeout(() => { if (!req.socket.destroyed) answer(); }, 500); } // the check's answer comes half a second late
          else answer();
          return;
        }
        switch (hook.post) {
          case 'created':
            json(res, 200, { id: String(nextMessageId++), type: 0, channel_id: hook.channelId, webhook_id: hook.id, content: JSON.parse(body).content, mentions: [], mention_everyone: false });
            return;
          case 'moved': // the webhook was moved to another channel after the check
            json(res, 200, { id: String(nextMessageId++), type: 0, channel_id: '2999', webhook_id: hook.id, content: JSON.parse(body).content });
            return;
          case 'lost': req.socket.destroy(); return; // Discord took the post; its answer never arrives
          case 'no_id': res.writeHead(204); res.end(); return;
          case 'stall': res.writeHead(200, { 'content-type': 'application/json' }); res.write('{'); return; // a body that never ends
          case 'rate_limited': json(res, 429, { message: 'You are being rate limited.', retry_after: 1.5, global: false }, { 'retry-after': '2' }); return;
          case 'unknown_webhook': json(res, 404, { message: 'Unknown Webhook', code: 10015 }); return;
          case 'server_error': json(res, 500, { message: '500: Internal Server Error', code: 0 }); return;
          case 'echo_path': json(res, 400, { message: `Invalid Form Body at ${req.url}`, code: 50035, errors: {} }); return;
          case 'misdirected_once': // a 421 to the first POST; a POST sent again would make a message
            hook.post = 'created';
            json(res, 421, { message: 'Misdirected Request' });
            return;
        }
      });
    });
    await new Promise<void>((r) => discord.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(discord.address() as { port: number }).port}`;
    opts.apiBase = `${base}/api`;
    urlAlpha = `${base}/api/webhooks/1001/alpha-s3cr3t-0123456789`;
    urlBravo = `${base}/api/webhooks/1002/bravo-s3cr3t-0123456789`;
  });
  afterAll(() => new Promise<void>((r) => { discord.closeAllConnections(); discord.close(() => r()); }));
  // Each test starts from webhooks that check and post normally, so a test that fails part way leaves no mode behind for the next.
  beforeEach(() => { for (const hook of Object.values(hooks)) { hook.check = 'ok'; hook.post = 'created'; } });

  it('two webhooks on interleaved calls: a lost reply and a success without a message are both unknown, each from one POST to its own webhook', async () => {
    const from = calls.length; const fromLines = lines.length;
    hooks.alpha.post = 'lost'; hooks.bravo.post = 'no_id';
    const [alphaLost, bravoNoId] = await Promise.all([
      send({ url: urlAlpha }, { content: 'first for alpha' }, opts),
      send({ url: urlBravo }, { content: 'first for bravo' }, opts),
    ]);
    expect(alphaLost).toEqual({ outcome: 'unknown', reason: 'no_answer', status: null, destination: destAlpha });
    expect(bravoNoId).toEqual({ outcome: 'unknown', reason: 'unconfirmed', status: 204, destination: destBravo });
    // The webhooks swapped: now bravo's answer is lost and alpha's success carries no message.
    hooks.alpha.post = 'no_id'; hooks.bravo.post = 'lost';
    const [bravoLost, alphaNoId] = await Promise.all([
      send({ url: urlBravo }, { content: 'second for bravo' }, opts),
      send({ url: urlAlpha }, { content: 'second for alpha' }, opts),
    ]);
    expect(bravoLost).toEqual({ outcome: 'unknown', reason: 'no_answer', status: null, destination: destBravo });
    expect(alphaNoId).toEqual({ outcome: 'unknown', reason: 'unconfirmed', status: 204, destination: destAlpha });
    // One POST per call, none repeated, each with its own text to its own webhook, after one check of that webhook.
    expect(since(from, 'POST').map((c) => `${c.path} ${JSON.parse(c.body).content}`).sort()).toEqual([
      '/api/webhooks/1001/alpha-s3cr3t-0123456789 first for alpha',
      '/api/webhooks/1001/alpha-s3cr3t-0123456789 second for alpha',
      '/api/webhooks/1002/bravo-s3cr3t-0123456789 first for bravo',
      '/api/webhooks/1002/bravo-s3cr3t-0123456789 second for bravo',
    ]);
    expect(since(from, 'GET').map((c) => c.path).sort()).toEqual([
      '/api/webhooks/1001/alpha-s3cr3t-0123456789', '/api/webhooks/1001/alpha-s3cr3t-0123456789', '/api/webhooks/1002/bravo-s3cr3t-0123456789', '/api/webhooks/1002/bravo-s3cr3t-0123456789',
    ]);
    // Each unknown outcome writes one line, which names no webhook.
    expect(lines.slice(fromLines).sort()).toEqual([
      JSON.stringify(['discord_webhook', { outcome: 'unknown', reason: 'no_answer', status: null }]),
      JSON.stringify(['discord_webhook', { outcome: 'unknown', reason: 'no_answer', status: null }]),
      JSON.stringify(['discord_webhook', { outcome: 'unknown', reason: 'unconfirmed', status: 204 }]),
      JSON.stringify(['discord_webhook', { outcome: 'unknown', reason: 'unconfirmed', status: 204 }]),
    ]);
  });

  it('a created post is sent with its message id and destination, from one check and one POST that waits for the message and suppresses every mention', async () => {
    hooks.alpha.post = 'created';
    const from = calls.length; const id = String(nextMessageId);
    const content = 'Ping @everyone, @here, <@123456789012345678> and <@&234567890123456789>';
    expect(await send({ url: urlAlpha }, { content, expectChannelId: '2001' }, opts)).toEqual({ outcome: 'sent', messageId: id, destination: destAlpha });
    const mine = calls.slice(from);
    expect(mine.map((c) => `${c.method} ${c.path}${c.query}`)).toEqual([
      'GET /api/webhooks/1001/alpha-s3cr3t-0123456789', 'POST /api/webhooks/1001/alpha-s3cr3t-0123456789?wait=true',
    ]);
    expect(JSON.parse(mine[1].body)).toEqual({ content, allowed_mentions: { parse: [] } });
  });

  it("Discord's refusals are refused with its status, code and message: a wrong token at the check posts nothing, an unknown webhook at the post, and a rate limit carries its wait", async () => {
    const from = calls.length;
    expect(await send({ url: `${base}/api/webhooks/1001/wrong-token-0123456789` }, { content: 'x' }, opts))
      .toEqual(refused('check', 'rejected', 401, { code: 50027, message: 'Invalid Webhook Token' }));
    expect(calls.slice(from).map((c) => c.method)).toEqual(['GET']);
    hooks.alpha.post = 'unknown_webhook';
    expect(await send({ url: urlAlpha }, { content: 'x' }, opts))
      .toEqual(refused('post', 'rejected', 404, { code: 10015, message: 'Unknown Webhook' }));
    hooks.bravo.post = 'rate_limited';
    expect(await send({ url: urlBravo }, { content: 'x' }, opts))
      .toEqual(refused('post', 'rate_limited', 429, { message: 'You are being rate limited.', retryAfterMs: 1_500 }));
    expect(since(from, 'POST')).toHaveLength(2);
  });

  it('a 5xx after the POST, and a 200 whose body never ends, are unknown: Discord may have made the message', async () => {
    const from = calls.length;
    hooks.alpha.post = 'server_error';
    expect(await send({ url: urlAlpha }, { content: 'x' }, opts)).toEqual({ outcome: 'unknown', reason: 'server_error', status: 500, destination: destAlpha });
    hooks.alpha.post = 'stall';
    const started = Date.now();
    expect(await send({ url: urlAlpha }, { content: 'x' }, opts)).toEqual({ outcome: 'unknown', reason: 'unconfirmed', status: 200, destination: destAlpha });
    expect(Date.now() - started).toBeLessThan(3_000); // one 1,000 ms deadline per request, with room
    expect(since(from, 'POST')).toHaveLength(2);
  });

  it('the destination check: verifyWebhook says where a webhook posts and posts nothing; a moved webhook, a redirect, a webhook that is not incoming and an unanswered check post nothing', async () => {
    const from = calls.length;
    hooks.alpha.post = 'created';
    expect(await check({ url: urlBravo }, opts)).toEqual({ outcome: 'confirmed', destination: destBravo });
    expect(await send({ url: urlAlpha }, { content: 'x', expectChannelId: '2002' }, opts)).toEqual(refused('check', 'destination_changed', 200));
    hooks.alpha.check = 'redirect';
    expect(await send({ url: urlAlpha }, { content: 'x' }, opts)).toEqual(refused('check', 'redirected', 301));
    expect(await check({ url: urlAlpha }, opts)).toEqual(refused('check', 'redirected', 301));
    hooks.alpha.check = 'not_incoming';
    expect(await send({ url: urlAlpha }, { content: 'x' }, opts)).toEqual(refused('check', 'not_a_webhook', 200));
    hooks.alpha.check = 'server_error';
    expect(await send({ url: urlAlpha }, { content: 'x' }, opts)).toEqual(refused('check', 'unverified', 502));
    expect(await check({ url: urlAlpha }, opts)).toEqual({ outcome: 'unknown', reason: 'server_error', status: 502 });
    hooks.alpha.check = 'ok';
    expect(since(from, 'POST')).toHaveLength(0);
  });

  it('a call without a webhook URL is refused before any request, though the environment and an earlier sender name one', async () => {
    const saved = { url: process.env.DISCORD_WEBHOOK_URL, token: process.env.DISCORD_BOT_TOKEN };
    process.env.DISCORD_WEBHOOK_URL = urlAlpha;
    process.env.DISCORD_BOT_TOKEN = 'bot-token-from-env';
    createWebhookSender({ url: urlBravo }); // a sender built for another webhook is no default either
    try {
      const from = calls.length;
      for (const credentials of [undefined, null, {}, { url: '' }, { url: '   ' }]) {
        expect(await send(credentials as never, { content: 'x' }, opts)).toEqual(refused('input', 'missing_url'));
        expect(await check(credentials as never, opts)).toEqual(refused('input', 'missing_url'));
      }
      expect(calls.length).toBe(from);
    } finally {
      if (saved.url === undefined) delete process.env.DISCORD_WEBHOOK_URL; else process.env.DISCORD_WEBHOOK_URL = saved.url;
      if (saved.token === undefined) delete process.env.DISCORD_BOT_TOKEN; else process.env.DISCORD_BOT_TOKEN = saved.token;
    }
  });

  it('input that cannot be posted is refused before any request: an address that is not an https webhook URL, and empty, over-long or non-text content', async () => {
    let fetched = 0;
    const noFetch = (async () => { fetched += 1; throw new Error('no request expected'); }) as typeof fetch;
    // Each address sits on the origin its apiBase accepts, so each reaches the rule it names, not the origin rule before it.
    const onStandIn = { ...opts, fetch: noFetch };
    const onDiscord = { timeoutMs: 1_000, fetch: noFetch }; // the default apiBase, https://discord.com/api
    const userPart = base.replace('http://', 'http://someone:pw@');
    const cases: [string, typeof onStandIn | typeof onDiscord][] = [
      ['not a url', onStandIn],
      [`${base}/api/webhooks/1001/alpha-s3cr3t-0123456789?thread_id=9`, onStandIn], // a query would post into a thread
      [`${base}/api/webhooks/1001/alpha-s3cr3t-0123456789?wait=false`, onStandIn], // and wait=false drops the created message
      [`${base}/api/webhooks/1001/alpha-s3cr3t-0123456789#top`, onStandIn],
      [`${userPart}/api/webhooks/1001/alpha-s3cr3t-0123456789`, onStandIn],
      [`${base}/api/channels/1001/messages`, onStandIn],
      [`${base}/api/webhooks/not-an-id/alpha-s3cr3t-0123456789`, onStandIn],
      ['http://discord.com/api/webhooks/1001/alpha-s3cr3t-0123456789', onDiscord], // plain http would carry the token in the clear
      ['https://discord.com/api/webhooks/1001/alpha-s3cr3t-0123456789?thread_id=9', onDiscord],
      ['https://discord.com/api/webhooks/1001/alpha-s3cr3t-0123456789#top', onDiscord],
      ['https://someone:pw@discord.com/api/webhooks/1001/alpha-s3cr3t-0123456789', onDiscord],
      ['https://discord.com/api/channels/1001/messages', onDiscord],
      ['https://discord.com/api/webhooks/not-an-id/alpha-s3cr3t-0123456789', onDiscord],
      ['https://canary.discord.com/api/webhooks/1001/alpha-s3cr3t-0123456789?thread_id=9', onDiscord],
    ];
    // Every case is answered before any assertion, so a red run lists each address that got past its rule.
    const answers: [string, unknown, unknown][] = [];
    for (const [url, options] of cases) answers.push([url, await send({ url }, { content: 'x' }, options), await check({ url }, options)]);
    expect(answers).toEqual(cases.map(([url]) => [url, refused('input', 'invalid_url'), refused('input', 'invalid_url')]));
    for (const content of ['', 'y'.repeat(2_001), 42]) {
      expect(await send({ url: urlAlpha }, { content } as never, onStandIn)).toEqual(refused('input', 'invalid_content'));
    }
    expect(fetched).toBe(0);
  });

  it('a cut-short URL, whose token is a few characters, is refused before any request, so no explanation of Discord is garbled by taking the token out', async () => {
    const from = calls.length;
    // Discord would answer 'Unknown Webhook' for 1009; with the token 'e' taken out it would read 'Unknown W[redacted]bhook'.
    for (const url of [`${base}/api/webhooks/1009/e`, `${base}/api/webhooks/1001/alpha`, 'https://discord.com/api/webhooks/1001/abc']) {
      const options = url.startsWith(base) ? opts : { timeoutMs: 1_000, fetch: (async () => { throw new Error('no request expected'); }) as typeof fetch };
      expect(await send({ url }, { content: 'x' }, options)).toEqual(refused('input', 'invalid_url'));
      expect(await check({ url }, options)).toEqual(refused('input', 'invalid_url'));
    }
    expect(calls.length).toBe(from);
  });

  it.each(['discord.com', 'canary.discord.com', 'ptb.discord.com', 'discordapp.com'])(
    'a webhook URL on %s is taken by default, and its requests go to https://discord.com/api alone',
    async (host) => {
      const requested: string[] = [];
      const recording = { timeoutMs: 1_000, fetch: (async (input: string | URL | Request) => { requested.push(String(input)); throw new Error('offline'); }) as typeof fetch };
      expect(await check({ url: `https://${host}/api/webhooks/1001/alpha-s3cr3t-0123456789` }, recording)).toEqual({ outcome: 'unknown', reason: 'no_answer', status: null });
      expect(await check({ url: `https://${host}/api/v10/webhooks/1001/alpha-s3cr3t-0123456789` }, recording)).toEqual({ outcome: 'unknown', reason: 'no_answer', status: null });
      expect(await send({ url: `https://${host}/api/webhooks/1001/alpha-s3cr3t-0123456789` }, { content: 'x' }, recording)).toEqual(refused('check', 'unverified'));
      expect(requested).toEqual([
        'https://discord.com/api/webhooks/1001/alpha-s3cr3t-0123456789',
        'https://discord.com/api/v10/webhooks/1001/alpha-s3cr3t-0123456789',
        'https://discord.com/api/webhooks/1001/alpha-s3cr3t-0123456789',
      ]);
      // Another port, plain http, or an apiBase other than Discord's takes none of these hosts.
      requested.length = 0;
      for (const url of [`https://${host}:8443/api/webhooks/1001/alpha-s3cr3t-0123456789`, `http://${host}/api/webhooks/1001/alpha-s3cr3t-0123456789`]) {
        expect(await check({ url }, recording)).toEqual(refused('input', 'invalid_url'));
      }
      expect(await check({ url: `https://${host}/api/webhooks/1001/alpha-s3cr3t-0123456789` }, { ...recording, apiBase: opts.apiBase })).toEqual(refused('input', 'invalid_url'));
      expect(requested).toEqual([]);
    },
  );

  it('a check whose 200 body is cut, or over 64 KiB, is unknown and unconfirmed, and a post after it is refused unverified with nothing posted', async () => {
    const from = calls.length;
    for (const mode of ['cut', 'oversized'] as const) {
      hooks.alpha.check = mode;
      expect(await check({ url: urlAlpha }, opts)).toEqual({ outcome: 'unknown', reason: 'unconfirmed', status: 200 });
      expect(await send({ url: urlAlpha }, { content: 'x' }, opts)).toEqual(refused('check', 'unverified', 200));
    }
    expect(since(from, 'GET')).toHaveLength(4);
    expect(since(from, 'POST')).toHaveLength(0);
  });

  it('a 421 to the POST is not sent again: one POST, made from a body that cannot be replayed, and the outcome is unknown', async () => {
    hooks.alpha.post = 'misdirected_once';
    const from = calls.length; const fromLines = lines.length;
    const result = await send({ url: urlAlpha }, { content: 'once only' }, opts);
    const posts = since(from, 'POST');
    expect(posts).toHaveLength(1);
    expect(result).toEqual({ outcome: 'unknown', reason: 'misdirected', status: 421, destination: destAlpha });
    expect(lines.slice(fromLines)).toEqual([JSON.stringify(['discord_webhook', { outcome: 'unknown', reason: 'misdirected', status: 421 }])]);
    // The body still goes whole, with its length, as one JSON document.
    expect(JSON.parse(posts[0].body)).toEqual({ content: 'once only', allowed_mentions: { parse: [] } });
    expect(posts[0].headers['content-length']).toBe(String(Buffer.byteLength(posts[0].body)));
    expect(posts[0].headers['transfer-encoding']).toBeUndefined();
    expect(posts[0].headers['content-type']).toBe('application/json');
  });

  it('multibyte content goes with its length in bytes, and arrives whole', async () => {
    const from = calls.length;
    const content = 'Caf\u00e9 \u2615';
    expect(await send({ url: urlAlpha }, { content }, opts)).toEqual({ outcome: 'sent', messageId: expect.stringMatching(/^\d+$/), destination: destAlpha });
    const posts = since(from, 'POST');
    expect(posts).toHaveLength(1);
    // Six characters, nine bytes in UTF-8: a length counted in characters would cut the body short.
    expect(posts[0].headers['content-length']).toBe(String(Buffer.byteLength(posts[0].body, 'utf8')));
    expect(Buffer.byteLength(posts[0].body, 'utf8')).toBeGreaterThan(posts[0].body.length);
    expect(JSON.parse(posts[0].body).content).toBe(content);
  });

  it("the caller's signal: aborted before the call, no request is made; aborted during the check, nothing is posted", async () => {
    const from = calls.length;
    const before = new AbortController();
    before.abort();
    expect(await send({ url: urlAlpha }, { content: 'x' }, { ...opts, signal: before.signal })).toEqual(refused('check', 'unverified'));
    expect(await check({ url: urlAlpha }, { ...opts, signal: before.signal })).toEqual({ outcome: 'unknown', reason: 'no_answer', status: null });
    // The stand-in records a request before it answers, and a call waits for its answer, so a request made is listed here.
    expect(calls.slice(from)).toEqual([]);

    // Aborted once the stand-in holds the check: a call that ignored the signal would get the late answer and post.
    hooks.alpha.check = 'slow';
    const during = new AbortController();
    slowCheckArrived = () => during.abort();
    try {
      expect(await send({ url: urlAlpha }, { content: 'x' }, { ...opts, signal: during.signal })).toEqual(refused('check', 'unverified'));
    } finally {
      slowCheckArrived = () => {};
    }
    expect(calls.slice(from).map((c) => c.method)).toEqual(['GET']);
  });

  it('only the Discord API takes the URL: a webhook path on another host, or the stand-in without apiBase naming it, is refused before any request', async () => {
    let fetched = 0;
    const counting = { timeoutMs: 1_000, fetch: (async () => { fetched += 1; throw new Error('no request expected'); }) as typeof fetch };
    for (const url of [
      'https://example.com/api/webhooks/1001/alpha-s3cr3t-0123456789',
      'https://discord.com.example.com/api/webhooks/1001/alpha-s3cr3t-0123456789',
      'https://discord.com:8443/api/webhooks/1001/alpha-s3cr3t-0123456789',
      'https://discord.com/webhooks/1001/alpha-s3cr3t-0123456789',
      urlAlpha, // the stand-in on this machine, with no apiBase naming it
    ]) {
      expect(await send({ url }, { content: 'x' }, counting)).toEqual(refused('input', 'invalid_url'));
      expect(await check({ url }, counting)).toEqual(refused('input', 'invalid_url'));
    }
    // An apiBase on another host does not admit the stand-in's URL, and an apiBase in plain http beyond this machine admits nothing.
    expect(await check({ url: urlAlpha }, { ...counting, apiBase: 'https://example.com/api' })).toEqual(refused('input', 'invalid_url'));
    expect(await check({ url: 'http://example.com/api/webhooks/1001/alpha-s3cr3t-0123456789' }, { ...counting, apiBase: 'http://example.com/api' }))
      .toEqual(refused('input', 'invalid_url'));
    expect(fetched).toBe(0);
    // By default, a URL under https://discord.com/api, with or without an API version, goes to the check.
    const requested: string[] = [];
    const recording = { timeoutMs: 1_000, fetch: (async (input: string | URL | Request) => { requested.push(String(input)); throw new Error('offline'); }) as typeof fetch };
    expect(await check({ url: 'https://discord.com/api/webhooks/1001/alpha-s3cr3t-0123456789' }, recording)).toEqual({ outcome: 'unknown', reason: 'no_answer', status: null });
    expect(await check({ url: 'https://discord.com/api/v10/webhooks/1001/alpha-s3cr3t-0123456789' }, recording)).toEqual({ outcome: 'unknown', reason: 'no_answer', status: null });
    expect(requested).toEqual(['https://discord.com/api/webhooks/1001/alpha-s3cr3t-0123456789', 'https://discord.com/api/v10/webhooks/1001/alpha-s3cr3t-0123456789']);
  });

  it('a webhook named with its own token comes back with the token taken out of its name', async () => {
    hooks.alpha.check = 'token_in_name'; hooks.alpha.post = 'created';
    const named = { ...destAlpha, name: 'Alerts [redacted]' };
    expect(await check({ url: urlAlpha }, opts)).toEqual({ outcome: 'confirmed', destination: named });
    expect(await send({ url: urlAlpha }, { content: 'x' }, opts)).toEqual({ outcome: 'sent', messageId: expect.stringMatching(/^\d+$/), destination: named });
    hooks.alpha.check = 'ok';
  });

  it('a webhook moved between the check and the post: the message exists, so the post is sent, and its destination names the channel the message is in', async () => {
    hooks.alpha.post = 'moved';
    const id = String(nextMessageId);
    expect(await send({ url: urlAlpha }, { content: 'x', expectChannelId: '2001' }, opts))
      .toEqual({ outcome: 'sent', messageId: id, destination: { ...destAlpha, channelId: '2999' } });
    hooks.alpha.post = 'created';
  });

  it('the package root exports both methods', async () => {
    const root = await import('../src/index');
    expect(typeof root.sendWebhookText).toBe('function'); // two missing exports would otherwise compare equal
    expect(typeof root.verifyWebhook).toBe('function');
    expect(root.sendWebhookText).toBe(sendWebhookText);
    expect(root.verifyWebhook).toBe(verifyWebhook);
  });

  it("no webhook URL or token appears in any answer, refusal or log line, even where Discord's message repeats the request path", async () => {
    hooks.bravo.post = 'echo_path';
    const echoed = await send({ url: urlBravo }, { content: 'x' }, opts);
    expect(echoed).toMatchObject({ outcome: 'refused', stage: 'post', reason: 'rejected', status: 400, code: 50035 });
    expect((echoed as { message: string }).message).toContain('Invalid Form Body at /api/webhooks/1002/');
    const all = JSON.stringify(seen) + lines.join('');
    for (const secret of ['alpha-s3cr3t-0123456789', 'bravo-s3cr3t-0123456789', 'wrong-token-0123456789', base]) expect(all).not.toContain(secret);
  });
});

// @ts-nocheck
/**
 * A bot token Telegram rejects, end to end.
 *
 * The pack runs as a host runs it: `createExtensionPack`, `onActivate`, and the
 * messaging-channel adapter's `on()`. Its real grammY client calls a stand-in
 * Bot API server over HTTP through the pack's `apiRoot`, so the 401s, the 500s
 * and the dropped connections are grammY's own errors.
 *
 * A host learns of a rejected token from one `error` event whose data is
 * `{ code: 'auth_failed', channel: 'telegram' }`. Anything else Telegram's
 * server does wrong leaves the channel running, and grammY retries as it does.
 */

import { execFile } from 'node:child_process';
import diagnosticsChannel from 'node:diagnostics_channel';
import { inspect, promisify } from 'node:util';
import { GrammyError, HttpError } from 'grammy';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createExtensionPack, TelegramService } from '../src/index';
import { startFakeTelegram, type FakeTelegram } from './fake-telegram-server';

const TOKEN = '123456:token-the-tests-must-never-see-in-an-event';
const MESSAGE_TEXT = 'words the event must never carry';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Undici channels whose messages carry the request, and so its path.
const REQUEST_CHANNELS = [
  'undici:request:create', 'undici:request:bodySent', 'undici:request:bodyChunkSent',
  'undici:request:headers', 'undici:request:bodyChunkReceived', 'undici:request:trailers',
  'undici:request:error', 'undici:client:sendHeaders',
];

describe('channel posts over the Bot API', () => {
  const first = { botToken: '71:fixture-alpha', channel: '@example_news' };
  const second = { botToken: '82:fixture-beta', channel: -10082 };
  const photo = 'https://example.com/photo.jpg';
  let fake: FakeTelegram;
  let service: TelegramService;
  const warn = vi.fn();

  beforeEach(async () => {
    fake = await startFakeTelegram({
      bots: { [first.botToken]: 71, [second.botToken]: 82 },
      channels: [
        { id: -10071, username: 'example_news', author: 71 },
        { id: -10082, author: 82 },
      ],
    });
    service = new TelegramService({ botToken: TOKEN, apiRoot: fake.apiRoot, logger: { warn } });
    warn.mockClear();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await fake.close();
  });

  const creates = () => fake.calls.filter(({ method }) => method === 'sendMessage' || method === 'sendPhoto');

  it('interleaves two bots, sends one literal message per channel and refuses swapped destinations', async () => {
    const output = captureConsole();
    const text = '<b>News</b> & updates';
    const caption = '<one> & two';
    // One post a minute per channel. A window shared across channels would hold the second post.
    const limited = new TelegramService({
      botToken: TOKEN, apiRoot: fake.apiRoot, logger: { warn }, rateLimit: { maxRequests: 1, windowMs: 60_000 },
    });
    const results = await Promise.race([
      Promise.all([
        limited.sendChannelPost({ ...first, text }),
        limited.sendChannelPost({ ...second, photo, caption }),
      ]),
      sleep(3000).then(() => 'a post waited for another channel'),
    ]);
    expect(results).toEqual([
      {
        status: 'confirmed', botId: 71, botUsername: 'fixture_71_bot',
        channelId: -10071, channelUsername: 'example_news', messageId: 17,
      },
      { status: 'confirmed', botId: 82, botUsername: 'fixture_82_bot', channelId: -10082, messageId: 17 },
    ]);
    expectSafeOutput(results, output);
    expect(creates()).toHaveLength(2);
    expect(creates()).toEqual(expect.arrayContaining([
      { method: 'sendMessage', botId: 71, payload: { chat_id: -10071, text } },
      { method: 'sendPhoto', botId: 82, payload: { chat_id: -10082, photo, caption } },
    ]));

    for (const [bot, destination] of [[first, second], [second, first]]) {
      await expect(service.sendChannelPost({ ...bot, channel: destination.channel, text }))
        .resolves.toMatchObject({ status: 'refused', code: 'cannot_post' });
    }
    expect(creates()).toHaveLength(2);
    expect(service.isRunning).toBe(false);
  });

  it('keeps a rate window for each bot and channel, apart from the configured bot', async () => {
    await fake.close();
    fake = await startFakeTelegram({
      bots: { [first.botToken]: 71, [second.botToken]: 82 },
      channels: [{ id: -10071, username: 'example_news', author: 71, admins: [82] }],
    });
    // The configured bot is bot 71. Every send here goes to the same channel.
    const limited = new TelegramService({
      botToken: first.botToken, apiRoot: fake.apiRoot, sendOnly: true, logger: { warn },
      rateLimit: { maxRequests: 1, windowMs: 5000 },
    });
    await limited.initialize();
    try {
      await expect(limited.sendChannelPost({ ...first, channel: -10071, text: 'one' }))
        .resolves.toMatchObject({ status: 'confirmed', botId: 71, channelId: -10071 });
      const others = await Promise.race([
        Promise.all([
          limited.sendChannelPost({ ...second, channel: -10071, text: 'two' }),
          limited.sendMessage(-10071, 'three'),
        ]),
        sleep(2000).then(() => 'waited for another window'),
      ]);
      expect(others).toMatchObject([
        { status: 'confirmed', botId: 82, channelId: -10071 },
        { message_id: 17, chat: { id: -10071 } },
      ]);
      // The same bot and channel wait for their own window.
      const again = limited.sendChannelPost({ ...first, channel: -10071, text: 'four' });
      await expect(Promise.race([again, sleep(1000).then(() => 'waiting')])).resolves.toBe('waiting');
      await expect(again).resolves.toMatchObject({ status: 'confirmed', botId: 71 });
    } finally {
      await limited.shutdown();
    }
    expect(creates().map(({ botId, payload }) => `${botId} ${payload.text}`).sort())
      .toEqual(['71 four', '71 one', '71 three', '82 two']);
  }, 15_000);

  it('leaves the rate window unused by a post refused for diagnostics', async () => {
    const limited = new TelegramService({
      botToken: TOKEN, apiRoot: fake.apiRoot, logger: { warn }, rateLimit: { maxRequests: 1, windowMs: 60_000 },
    });
    const listener = () => {};
    let subscribed = false;
    // Subscribe while the server answers getChatMember, after that request passed its own check.
    fake.onRequest((method) => {
      if (method === 'getChatMember' && !subscribed) {
        subscribed = true;
        diagnosticsChannel.subscribe('undici:request:create', listener);
      }
    });
    try {
      await expect(limited.sendChannelPost({ ...first, channel: -10071, text: 'one' }))
        .resolves.toMatchObject({ status: 'refused', code: 'diagnostics_enabled' });
    } finally {
      diagnosticsChannel.unsubscribe('undici:request:create', listener);
    }
    expect(subscribed).toBe(true);
    expect(creates()).toHaveLength(0);
    const next = await Promise.race([
      limited.sendChannelPost({ ...first, channel: -10071, text: 'two' }),
      sleep(3000).then(() => 'waited for a slot no post used'),
    ]);
    expect(next).toMatchObject({ status: 'confirmed', channelId: -10071 });
    expect(creates()).toHaveLength(1);
  }, 10_000);

  it.each([
    '{ maxRequests: 1 }',
    '{}',
    '{ maxRequests: 1, windowMs: Infinity }',
    '{ maxRequests: 0, windowMs: -1 }',
  ])('sends twice with rateLimit %s instead of hanging', async (rateLimit) => {
    // A child process, so a send loop that never yields fails on the timeout instead of stalling the run.
    const script = `
      const { TelegramService } = require('./dist/TelegramService.js');
      const done = (text) => process.stdout.write(text, () => process.exit(0));
      (async () => {
        const service = new TelegramService({
          botToken: '${first.botToken}', apiRoot: process.argv[1], sendOnly: true, rateLimit: ${rateLimit},
        });
        await service.initialize();
        const sent = [];
        for (const text of ['one', 'two']) sent.push((await service.sendMessage(-10071, text)).message_id);
        for (const text of ['three', 'four']) {
          sent.push((await service.sendChannelPost({ botToken: '${first.botToken}', channel: -10071, text })).status);
        }
        await service.shutdown();
        done(sent.join(','));
      })().catch((error) => done('error: ' + error.message));
    `;
    const { stdout } = await promisify(execFile)(process.execPath, ['-e', script, fake.apiRoot], { timeout: 5000 });
    expect(stdout).toBe('17,17,confirmed,confirmed');
    expect(creates()).toHaveLength(4);
  }, 10_000);

  it('takes a windowMs longer than a Node timer allows as the default window, so a waiting post checks its rights once', async () => {
    // 30 days. Node runs a timer over 2,147,483,647 ms after 1 ms, so a wait for this window would wake at once and
    // check the bot's rights again without end. A child process, so that loop fails on the timeout.
    const script = `
      const { TelegramService } = require('./dist/TelegramService.js');
      const done = (text) => process.stdout.write(text, () => process.exit(0));
      (async () => {
        const service = new TelegramService({
          botToken: '${first.botToken}', apiRoot: process.argv[1], sendOnly: true, rateLimit: { maxRequests: 1, windowMs: 2_592_000_000 },
        });
        const sent = [];
        for (const text of ['one', 'two']) {
          sent.push((await service.sendChannelPost({ botToken: '${first.botToken}', channel: -10071, text })).status);
        }
        done(sent.join(','));
      })().catch((error) => done('error: ' + error.message));
    `;
    const started = Date.now();
    const { stdout } = await promisify(execFile)(process.execPath, ['-e', script, fake.apiRoot], { timeout: 5000 });
    expect(stdout).toBe('confirmed,confirmed');
    expect(creates()).toHaveLength(2);
    // One check of each post's channel, and one more for the second post after it waited for the next window.
    expect(fake.calls.filter(({ method }) => method === 'getChatMember')).toHaveLength(3);
    expect(Date.now() - started).toBeGreaterThanOrEqual(1000); // the default window, 1,000 ms
  }, 10_000);

  it('checks only the bot and its own channel permissions without creating a message', async () => {
    await expect(service.checkChannel(first)).resolves.toMatchObject({
      status: 'confirmed', botId: 71, botUsername: 'fixture_71_bot',
      channelId: -10071, channelUsername: 'example_news',
    });
    expect(fake.calls).toEqual([
      { method: 'getMe', botId: 71, payload: {} },
      { method: 'getChat', botId: 71, payload: { chat_id: first.channel } },
      { method: 'getChatMember', botId: 71, payload: { chat_id: -10071, user_id: 71 } },
    ]);
  });

  it('never falls back to a configured or environment token', async () => {
    vi.stubEnv('TELEGRAM_BOT_TOKEN', first.botToken);
    vi.stubEnv('TELEGRAM_TOKEN', second.botToken);
    for (const botToken of [undefined, '', '  ']) {
      await expect(service.sendChannelPost({ ...first, botToken, text: 'hello' }))
        .resolves.toMatchObject({ status: 'refused', code: 'missing_token' });
      await expect(service.checkChannel({ ...first, botToken }))
        .resolves.toMatchObject({ status: 'refused', code: 'missing_token' });
    }
    expect(fake.calls).toHaveLength(0);
  });

  function captureConsole() {
    return ['log', 'warn', 'error', 'debug', 'info'].map((name) =>
      vi.spyOn(console, name).mockImplementation(() => {}));
  }

  function expectSafeOutput(result, output) {
    // Include non-enumerable Error messages, stacks and nested causes.
    const visible = inspect([result, warn.mock.calls, ...output.map((spy) => spy.mock.calls)], {
      depth: null, maxStringLength: null, maxArrayLength: null, customInspect: false, showHidden: true,
    });
    for (const { botToken } of [first, second]) {
      expect(visible.includes(botToken)).toBe(false);
      expect(visible.includes(encodeURIComponent(botToken))).toBe(false);
      expect(visible.includes(botToken.slice(-8))).toBe(false);
    }
    expect(visible.includes('/bot')).toBe(false);
  }

  it('detects a request path logged as an Error', () => {
    const output = captureConsole();
    console.error(new Error(`/bot${first.botToken}/sendPhoto`));
    expect(() => expectSafeOutput({}, output)).toThrow();
  });

  it('detects a credential copied into a confirmed result', () => {
    const output = captureConsole();
    const confirmed = { status: 'confirmed', botId: 82, channelId: -10082, messageId: 17 };
    expect(() => expectSafeOutput([confirmed], output)).not.toThrow();
    expect(() => expectSafeOutput([{ ...confirmed, botToken: second.botToken }], output)).toThrow();
  });

  it.each(['getMe', 'sendPhoto'])('keeps a rejected token and request path out of %s results and logs', async (method) => {
    const output = captureConsole();
    fake.rejectWithPath(method);
    const result = await service.sendChannelPost({ ...first, photo, caption: 'example' });
    expectSafeOutput(result, output);
    expect(result).toMatchObject({ status: 'refused', code: 401, description: 'Unauthorized' });
    expect(service.tokenRejected).toBe(false);
    expect(creates()).toHaveLength(method === 'getMe' ? 0 : 1);
  });

  it('keeps a reflected path out of the client exception itself', async () => {
    const client = new TelegramService({ botToken: first.botToken, apiRoot: fake.apiRoot, sendOnly: true, logger: { warn } });
    await client.initialize();
    fake.rejectWithPath('sendPhoto');
    try {
      const error = await client.api.sendPhoto(-10071, photo).catch((err) => err);
      expect(error).toBeInstanceOf(GrammyError);
      expect(inspect(error, { depth: null }).includes('/bot')).toBe(false);
      expect(error).toMatchObject({ error_code: 401, description: 'Unauthorized' });
    } finally {
      await client.shutdown();
    }
  });

  it('keeps the Bot API error class and retry delay for send-only callers', async () => {
    const client = new TelegramService({ botToken: first.botToken, apiRoot: fake.apiRoot, sendOnly: true, logger: { warn } });
    await client.initialize();
    fake.failSend(429, 'Too Many Requests: retry after 37', { retry_after: 37 });
    try {
      const error = await client.api.sendMessage(-10071, 'example').catch((err) => err);
      expect(error).toBeInstanceOf(GrammyError);
      expect(error).toMatchObject({
        error_code: 429, description: 'Too Many Requests: retry after 37', parameters: { retry_after: 37 },
      });
      expect(inspect(error, { depth: null }).includes('/bot')).toBe(false);
    } finally {
      await client.shutdown();
    }
    await expect(service.sendChannelPost({ ...first, text: 'example' })).resolves.toEqual({
      status: 'refused', code: 429, description: 'Too Many Requests: retry after 37',
    });
  });

  it('keeps the network error class for send-only callers without its cause', async () => {
    const client = new TelegramService({ botToken: first.botToken, apiRoot: fake.apiRoot, sendOnly: true, logger: { warn } });
    await client.initialize();
    fake.loseReceipt();
    try {
      const error = await client.api.sendMessage(-10071, 'example').catch((err) => err);
      expect(error).toBeInstanceOf(HttpError);
      expect(inspect(error, { depth: null, showHidden: true }).includes('/bot')).toBe(false);
    } finally {
      await client.shutdown();
    }
  });

  it('keeps a spaced credential out of a send-only initialization error', async () => {
    fake.failVerification(403, first.botToken.replace(':', ': '));
    const client = new TelegramService({ botToken: first.botToken, apiRoot: fake.apiRoot, sendOnly: true });
    const error = await client.initialize().catch((err) => err);
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toContain('403');
    expect(inspect(error, { depth: null }).includes(first.botToken.slice(-8))).toBe(false);
  });

  it('a configured send-only service sends as before while request diagnostics are on', async () => {
    vi.stubEnv('NODE_DEBUG', 'net');
    const listener = () => {};
    diagnosticsChannel.subscribe('undici:request:create', listener);
    const client = new TelegramService({ botToken: first.botToken, apiRoot: fake.apiRoot, sendOnly: true, logger: { warn } });
    try {
      await client.initialize();
      expect(client.isRunning).toBe(true);
      await expect(client.sendMessage(-10071, '<b>hello</b>'))
        .resolves.toMatchObject({ message_id: 17, chat: { id: -10071 } });
      // The per-call methods refuse in the same process.
      await expect(service.checkChannel(first))
        .resolves.toMatchObject({ status: 'refused', code: 'diagnostics_enabled' });
      await expect(service.sendChannelPost({ ...first, text: 'example' }))
        .resolves.toMatchObject({ status: 'refused', code: 'diagnostics_enabled' });
    } finally {
      diagnosticsChannel.unsubscribe('undici:request:create', listener);
      await client.shutdown();
    }
    expect(fake.calls).toEqual([
      { method: 'getMe', botId: 71, payload: {} },
      { method: 'sendMessage', botId: 71, payload: { chat_id: -10071, text: '<b>hello</b>', parse_mode: 'HTML' } },
    ]);
  });

  it('a configured send-only service keeps a Telegram description that holds no part of its token', async () => {
    const client = new TelegramService({ botToken: first.botToken, apiRoot: fake.apiRoot, sendOnly: true, logger: { warn } });
    await client.initialize();
    fake.failSend(400, 'Bad Request: message thread not found');
    try {
      const error = await client.sendMessage(-10071, 'example').catch((err) => err);
      expect(error).toBeInstanceOf(GrammyError);
      expect(error).toMatchObject({ error_code: 400, description: 'Bad Request: message thread not found' });
      expect(error.message).toBe("Call to 'sendMessage' failed! (400: Bad Request: message thread not found)");
    } finally {
      await client.shutdown();
    }
  });

  it('channel posts reduce a description outside the known list to the status text', async () => {
    fake.failSend(400, 'Bad Request: message thread not found');
    await expect(service.sendChannelPost({ ...first, text: 'example' }))
      .resolves.toEqual({ status: 'refused', code: 400, description: 'Bad Request' });
    expect(creates()).toHaveLength(1);
  });

  it.each([
    ['spaced', first.botToken.replace(':', ': ')],
    ['partial', first.botToken.slice(-8)],
    ['split', first.botToken.split('').join(' ')],
    ['encoded', Buffer.from(first.botToken).toString('base64')],
  ])('discards credential data in a refusal (%s)', async (_kind, reflection) => {
    fake.failSend(403, reflection);
    const result = await service.sendChannelPost({ ...first, text: 'example' });
    expect(result.status).toBe('refused');
    expect(result.code).toBe(403);
    expect(inspect(result).includes(reflection)).toBe(false);
  });

  it('keeps the first verification path out of HTTPS connection diagnostics', async () => {
    // Node reads NODE_DEBUG at startup. The client refuses before any request, and the
    // loopback HTTP server would reject the TLS handshake if one were made.
    const script = `
      const { TelegramService } = require('./dist/TelegramService.js');
      require('node:util').debuglog('https')('diagnostics enabled');
      const service = new TelegramService({ botToken: '', apiRoot: process.argv[1] });
      service.checkChannel({ botToken: '${first.botToken}', channel: -10071 })
        .then(result => process.stdout.write(result.status));
    `;
    const { stdout, stderr } = await promisify(execFile)(process.execPath,
      ['-e', script, fake.apiRoot.replace('http:', 'https:')],
      { env: { NODE_DEBUG: 'https' }, timeout: 5000 });
    expect(stdout).toBe('refused');
    expect(stderr.includes('diagnostics enabled')).toBe(true);
    expect(stderr.includes('/bot')).toBe(false);
    expect(stderr.includes(first.botToken)).toBe(false);
  }, 10_000);

  it('refuses before any request when websocket diagnostics can print the request path', async () => {
    const script = `
      const { TelegramService } = require('./dist/TelegramService.js');
      const service = new TelegramService({ botToken: '', apiRoot: process.argv[1] });
      service.checkChannel({ botToken: '${first.botToken}', channel: -10071 })
        .then(result => process.stdout.write(result.status + ':' + result.code));
    `;
    const { stdout, stderr } = await promisify(execFile)(process.execPath, ['-e', script, fake.apiRoot],
      { env: { NODE_DEBUG: 'WebSocket' }, timeout: 5000 });
    expect(stdout).toBe('refused:diagnostics_enabled');
    expect(fake.calls).toHaveLength(0);
    expect(stderr.includes('/bot')).toBe(false);
    expect(stderr.includes(first.botToken)).toBe(false);
  }, 10_000);

  it('refuses when Node enabled a debug section at startup, after NODE_DEBUG is removed', async () => {
    // Node reads NODE_DEBUG once at startup. Only that startup state remains here:
    // the variable is gone and undici, which subscribes its own debug listeners, is not loaded.
    const script = `
      delete process.env.NODE_DEBUG;
      const { debuglog } = require('node:util');
      const { hasSubscribers } = require('node:diagnostics_channel');
      const { TelegramService } = require('./dist/TelegramService.js');
      const channels = ${JSON.stringify(REQUEST_CHANNELS)};
      const state = [debuglog('fetch').enabled, channels.some((name) => hasSubscribers(name))].join(',');
      const service = new TelegramService({ botToken: '', apiRoot: process.argv[1] });
      service.checkChannel({ botToken: '${first.botToken}', channel: -10071 })
        .then(result => process.stdout.write(result.status + ':' + result.code + ':' + state));
    `;
    const { stdout, stderr } = await promisify(execFile)(process.execPath, ['-e', script, fake.apiRoot],
      { env: { NODE_DEBUG: 'fetch' }, timeout: 5000 });
    expect(stdout).toBe('refused:diagnostics_enabled:true,false');
    expect(fake.calls).toHaveLength(0);
    expect(stderr.includes('/bot')).toBe(false);
  }, 10_000);

  it('refuses a channel check when a request subscriber appears after its first request', async () => {
    const seen = [];
    const listener = (message) => seen.push(message);
    // Subscribe while the server holds getMe, after the check before the client was built.
    fake.onRequest((method) => {
      if (method === 'getMe') diagnosticsChannel.subscribe('undici:request:create', listener);
    });
    try {
      await expect(service.checkChannel(first))
        .resolves.toMatchObject({ status: 'refused', code: 'diagnostics_enabled' });
    } finally {
      diagnosticsChannel.unsubscribe('undici:request:create', listener);
    }
    expect(fake.calls.map(({ method }) => method)).toEqual(['getMe']);
    expect(seen).toHaveLength(0);
  });

  it.each(['http', 'HTTPS', 'Net', 'tls', 'FETCH', 'undici', 'WebSocket', '*'])(
    'refuses both methods before any request when NODE_DEBUG is %s',
    async (sections) => {
      vi.stubEnv('NODE_DEBUG', sections);
      await expect(service.checkChannel(first)).resolves.toMatchObject({ status: 'refused', code: 'diagnostics_enabled' });
      await expect(service.sendChannelPost({ ...first, text: 'example' }))
        .resolves.toMatchObject({ status: 'refused', code: 'diagnostics_enabled' });
      expect(fake.calls).toHaveLength(0);
    },
  );

  it.each(REQUEST_CHANNELS)('refuses before any request while %s has a subscriber', async (name) => {
    const seen = [];
    const listener = (message) => seen.push(message);
    diagnosticsChannel.subscribe(name, listener);
    try {
      await expect(service.sendChannelPost({ ...first, text: 'example' }))
        .resolves.toMatchObject({ status: 'refused', code: 'diagnostics_enabled' });
    } finally {
      diagnosticsChannel.unsubscribe(name, listener);
    }
    expect(fake.calls).toHaveLength(0);
    expect(seen).toHaveLength(0);
  });

  it.each([
    ['no ok field', () => ({ error_code: 400 })],
    ['a string ok with a receipt', (receipt) => ({ ok: 'false', result: receipt })],
    ['a numeric ok with a receipt', (receipt) => ({ ok: 1, result: receipt })],
    ['a string error code', () => ({ ok: false, error_code: '400', description: 'Bad Request: chat not found' })],
    ['no description', () => ({ ok: false, error_code: 400 })],
    ['no result', () => ({ ok: true })],
  ])('treats a malformed reply after acceptance as unknown (%s)', async (_kind, body) => {
    fake.malformReceipt(body);
    await expect(service.sendChannelPost({ ...first, text: 'example' }))
      .resolves.toMatchObject({ status: 'unknown' });
    expect(fake.accepted()).toBe(1);
    expect(creates()).toHaveLength(1);
  });

  it.each([408, 502])('treats a proxy %i after acceptance as unknown without retrying', async (status) => {
    fake.loseReceipt(status);
    await expect(service.sendChannelPost({ ...first, text: 'example' }))
      .resolves.toMatchObject({ status: 'unknown', code: status });
    expect(fake.accepted()).toBe(1);
    expect(creates()).toHaveLength(1);
  });

  it('reports a lost response after acceptance as unknown and makes one create request', async () => {
    fake.loseReceipt();
    await expect(service.sendChannelPost({ ...first, photo, caption: 'example' }))
      .resolves.toMatchObject({ status: 'unknown' });
    expect(fake.accepted()).toBe(1);
    expect(creates()).toHaveLength(1);
  });

  it.each([
    [400, 'Bad Request: wrong file identifier/HTTP URL specified', 'refused'],
    [403, 'Forbidden: bot is not a member of the channel', 'refused'],
    [503, 'Service Unavailable', 'unknown'],
  ] as const)('preserves a safe %i response without retrying', async (code, description, status) => {
    fake.failSend(code, description);
    await expect(service.sendChannelPost({ ...first, text: 'example' }))
      .resolves.toEqual({ status, code, description });
    expect(creates()).toHaveLength(1);
  });

  it('does not replay a misdirected POST on a fresh connection', async () => {
    fake.failSend(421, 'Misdirected Request');
    await expect(service.sendChannelPost({ ...first, text: 'example' }))
      .resolves.toMatchObject({ status: 'refused', code: 421 });
    expect(creates()).toHaveLength(1);
  });

  it('does not replay a send when the server redirects it', async () => {
    fake.failSend(307, 'Temporary Redirect');
    await expect(service.sendChannelPost({ ...first, text: 'example' }))
      .resolves.toMatchObject({ status: 'unknown' });
    expect(creates()).toHaveLength(1);
  });
});

describe('a bot token Telegram rejects', () => {
  let fake: FakeTelegram;
  let pack: any;
  let logger: { info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn>; debug: ReturnType<typeof vi.fn> };
  const savedApiRoot = process.env.TELEGRAM_API_ROOT;

  beforeEach(async () => {
    fake = await startFakeTelegram();
    logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  });

  afterEach(async () => {
    try {
      await pack?.onDeactivate?.();
    } finally {
      pack = undefined;
      if (savedApiRoot === undefined) delete process.env.TELEGRAM_API_ROOT;
      else process.env.TELEGRAM_API_ROOT = savedApiRoot;
      await fake.close();
    }
  });

  /** The pack against the fake server, and its messaging-channel adapter. */
  function newPack(options: Record<string, unknown> = { apiRoot: fake.apiRoot }) {
    pack = createExtensionPack({ options: { botToken: TOKEN, ...options }, logger } as any);
    const adapter = pack.descriptors.find((d: any) => d.kind === 'messaging-channel').payload;
    return adapter;
  }

  /** Collects the `error` events a host's subscription receives. */
  function errorEvents(adapter: any) {
    const events: any[] = [];
    adapter.on((event: any) => {
      events.push(event);
    }, ['error']);
    return events;
  }

  function expectOneAuthFailed(events: any[]) {
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'error',
      platform: 'telegram',
      data: { code: 'auth_failed', channel: 'telegram' },
    });
    expect(Object.keys(events[0].data).sort()).toEqual(['channel', 'code']);
    expect(JSON.stringify(events)).not.toContain(TOKEN);
    expect(JSON.stringify(events)).not.toContain(MESSAGE_TEXT);
  }

  function expectOneWarningWithoutTheToken() {
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(String(logger.warn.mock.calls[0][0])).toMatch(/rejected the bot token/);
    expect(String(logger.warn.mock.calls[0][0])).not.toContain(TOKEN);
  }

  it('at start (getMe answers 401): the start fails, a host that subscribes afterwards hears auth_failed once, and nothing polls', async () => {
    // The server's address comes from the environment, as a host's container would set it.
    process.env.TELEGRAM_API_ROOT = fake.apiRoot;
    const adapter = newPack({});
    fake.revoke();

    await expect(pack.onActivate()).rejects.toThrow('401: Unauthorized');

    // A host subscribes after activation, as wunderland's start does.
    const messages: any[] = [];
    adapter.on((event: any) => messages.push(event), ['message']);
    const events = errorEvents(adapter);
    await vi.waitFor(() => expect(events).toHaveLength(1));
    await sleep(200);

    expectOneAuthFailed(events);
    expect(messages).toHaveLength(0);
    expect(fake.calls.map((c) => c.method)).toContain('getMe');
    expect(fake.polls()).toBe(0);
    expect(adapter.getConnectionInfo().status).toBe('disconnected');
    expectOneWarningWithoutTheToken();
  });

  it('while polling (getUpdates answers 401): auth_failed once, and polling stops', async () => {
    const adapter = newPack();
    await pack.onActivate();
    const events = errorEvents(adapter);
    await vi.waitFor(() => expect(fake.polls()).toBe(1));
    expect(adapter.getConnectionInfo().status).toBe('connected');

    fake.revoke();

    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(adapter.getConnectionInfo().status).toBe('disconnected');
    const pollsAtStop = fake.polls();
    await sleep(500);
    expect(fake.polls()).toBe(pollsAtStop);
    expect(fake.openPolls()).toBe(0);
    expectOneAuthFailed(events);
    expectOneWarningWithoutTheToken();
  });

  it('on a send (sendMessage answers 401): the send fails, auth_failed once, and polling stops', async () => {
    const adapter = newPack();
    await pack.onActivate();
    const events = errorEvents(adapter);
    await vi.waitFor(() => expect(fake.polls()).toBe(1));

    // The token is revoked, and the send notices before the open long poll does.
    fake.revoke({ answerOpenPolls: false });
    await expect(
      adapter.sendMessage('9', { blocks: [{ type: 'text', text: MESSAGE_TEXT }] }),
    ).rejects.toThrow('401: Unauthorized');

    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(adapter.getConnectionInfo().status).toBe('disconnected');
    // The open long poll was cancelled, and no new one started.
    await vi.waitFor(() => expect(fake.openPolls()).toBe(0));
    const pollsAtStop = fake.polls();
    await sleep(500);
    expect(fake.polls()).toBe(pollsAtStop);

    // A later send fails without reaching Telegram, and no second event comes.
    const callsBefore = fake.calls.length;
    await expect(
      adapter.sendMessage('9', { blocks: [{ type: 'text', text: MESSAGE_TEXT }] }),
    ).rejects.toThrow('not initialized');
    expect(fake.calls.length).toBe(callsBefore);
    await sleep(100);
    expectOneAuthFailed(events);
    expectOneWarningWithoutTheToken();
  });

  it('a server error on getUpdates (500) is no rejected token: no event, grammY polls again, the channel keeps running', async () => {
    const adapter = newPack();
    await pack.onActivate();
    const events = errorEvents(adapter);
    await vi.waitFor(() => expect(fake.polls()).toBe(1));

    fake.failOpenPolls('server_error');

    // grammY waits 3 s after a failed getUpdates, then polls again.
    await vi.waitFor(() => expect(fake.polls()).toBe(2), { timeout: 10_000, interval: 100 });
    expect(events).toHaveLength(0);
    expect(adapter.getConnectionInfo().status).toBe('connected');
    expect(logger.warn).not.toHaveBeenCalled();
  }, 15_000);

  it('a dropped connection on getUpdates is no rejected token: no event, grammY polls again, the channel keeps running', async () => {
    const adapter = newPack();
    await pack.onActivate();
    const events = errorEvents(adapter);
    await vi.waitFor(() => expect(fake.polls()).toBe(1));

    fake.failOpenPolls('network');

    await vi.waitFor(() => expect(fake.polls()).toBe(2), { timeout: 10_000, interval: 100 });
    expect(events).toHaveLength(0);
    expect(adapter.getConnectionInfo().status).toBe('connected');
    expect(logger.warn).not.toHaveBeenCalled();
  }, 15_000);
});

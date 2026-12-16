// @ts-nocheck
/**
 * Tests for TelegramService (grammY wrapper).
 *
 * Most cases run against a stand-in Bot. The business-update cases run the real
 * grammY Bot and its long-polling loop, with a grammY API transformer standing in
 * for the Telegram Bot API server, so the `getUpdates` payload and the update
 * dispatch are grammY's own.
 */

import diagnosticsChannel from 'node:diagnostics_channel';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { API_CONSTANTS } from 'grammy';
import {
  TelegramService,
  TELEGRAM_BUSINESS_UPDATE_TYPES,
  type TelegramChannelConfig,
} from '../src/TelegramService';
import { TELEGRAM_MESSAGE_LIMIT, TELEGRAM_CAPTION_LIMIT } from '../src/index';

/** Switches the mocked `Bot` between the stand-in and the real grammY Bot. */
const grammyMode = vi.hoisted(() => ({ real: false, transformer: null as any, startError: null as Error | null, stopErrors: [] as Error[], held: null as null | Array<{ onStart: () => void; reject: (err: Error) => void; bot: any }>, startCalls: 0, stopCalls: 0 }));

// Mock grammy's Bot class; everything else is grammY's own.
vi.mock('grammy', async (importOriginal) => {
  const actual = await importOriginal<any>();
  const mockApi = {
    sendMessage: vi.fn().mockResolvedValue({ message_id: 42, chat: { id: 123 }, date: 1000, text: 'hello' }),
    sendPhoto: vi.fn().mockResolvedValue({ message_id: 43 }),
    sendDocument: vi.fn().mockResolvedValue({ message_id: 44 }),
    sendChatAction: vi.fn().mockResolvedValue(true),
    setWebhook: vi.fn().mockResolvedValue(true),
    getMe: vi.fn().mockResolvedValue({ id: 1, first_name: 'TestBot', username: 'testbot' }),
    // grammY's API client takes transformers here; the service installs one.
    config: { use: vi.fn() },
  };

  class MockBot {
    api = mockApi;
    private handlers: Record<string, Function[]> = {};

    on(event: string, handler: Function) {
      if (!this.handlers[event]) this.handlers[event] = [];
      this.handlers[event].push(handler);
    }

    use = vi.fn();

    catch = vi.fn();

    start = vi.fn().mockImplementation(({ onStart }: any = {}) => {
      grammyMode.startCalls += 1;
      if (grammyMode.startError) return Promise.reject(grammyMode.startError);
      if (grammyMode.held) {
        return new Promise((_resolve, reject) => {
          grammyMode.held!.push({ onStart, reject, bot: this });
        });
      }
      if (onStart) onStart();
      const stopError = grammyMode.stopErrors.shift();
      if (stopError) return Promise.reject(stopError);
      return undefined;
    });

    stop = vi.fn().mockImplementation(async () => {
      grammyMode.stopCalls += 1;
    });
  }

  function Bot(token: string, config?: unknown) {
    if (!grammyMode.real) return new MockBot();
    const bot = new actual.Bot(token, config);
    bot.api.config.use(grammyMode.transformer);
    return bot;
  }

  return { ...actual, Bot };
});

const TEST_CONFIG: TelegramChannelConfig = {
  botToken: 'test-token-123',
  rateLimit: { maxRequests: 100, windowMs: 1000 },
};

describe('TelegramService', () => {
  let service: TelegramService;

  beforeEach(() => {
    service = new TelegramService(TEST_CONFIG);
  });

  describe('lifecycle', () => {
    it('should initialize and mark as running', async () => {
      expect(service.isRunning).toBe(false);
      await service.initialize();
      expect(service.isRunning).toBe(true);
    });

    it('should be idempotent on double initialize', async () => {
      await service.initialize();
      await service.initialize();
      expect(service.isRunning).toBe(true);
    });

    it('should shutdown cleanly', async () => {
      await service.initialize();
      await service.shutdown();
      expect(service.isRunning).toBe(false);
    });

    it('rejects with the error when polling cannot start, such as for a revoked token', async () => {
      grammyMode.startError = new Error("Call to 'getMe' failed! (401: Unauthorized)");
      try {
        await expect(service.initialize()).rejects.toThrow('401: Unauthorized');
        expect(service.isRunning).toBe(false);
      } finally {
        grammyMode.startError = null;
      }
    });

    describe('a polling loop that ends after it started', () => {
      const unauthorized = () => new Error("Call to 'getUpdates' failed! (401: Unauthorized)");
      const conflict = () => new Error("Call to 'getUpdates' failed! (409: Conflict: terminated by other getUpdates request)");

      beforeEach(() => {
        grammyMode.startCalls = 0;
        grammyMode.stopCalls = 0;
        grammyMode.stopErrors = [];
      });

      afterEach(() => {
        grammyMode.stopErrors = [];
        vi.useRealTimers();
      });

      it('writes a warning, stops running and stops sending', async () => {
        const warn = vi.fn();
        const logged = new TelegramService({ ...TEST_CONFIG, logger: { warn } as any });
        grammyMode.stopErrors = [unauthorized()];

        await logged.initialize();
        await vi.waitFor(() => expect(logged.isRunning).toBe(false));

        expect(warn).toHaveBeenCalledTimes(1);
        expect(String(warn.mock.calls[0][0])).toContain('401: Unauthorized');
        expect(() => logged.api).toThrow('not initialized');
      });

      it('retries a 409 once and keeps running', async () => {
        vi.useFakeTimers();
        const warn = vi.fn();
        const logged = new TelegramService({ ...TEST_CONFIG, logger: { warn } as any });
        grammyMode.stopErrors = [conflict()];

        await logged.initialize();
        await vi.advanceTimersByTimeAsync(5_000);

        expect(grammyMode.startCalls).toBe(2);
        expect(logged.isRunning).toBe(true);
        expect(() => logged.api).not.toThrow();
      });

      it('stops with a warning when the retry gets a 409 too', async () => {
        vi.useFakeTimers();
        const warn = vi.fn();
        const logged = new TelegramService({ ...TEST_CONFIG, logger: { warn } as any });
        grammyMode.stopErrors = [conflict(), conflict()];

        await logged.initialize();
        await vi.advanceTimersByTimeAsync(5_000);

        expect(grammyMode.startCalls).toBe(2);
        expect(logged.isRunning).toBe(false);
        expect(String(warn.mock.calls.at(-1)?.[0])).toContain('Polling stopped');
      });

      it('does not restart after a shutdown during the wait', async () => {
        vi.useFakeTimers();
        const logged = new TelegramService({ ...TEST_CONFIG, logger: { warn: vi.fn() } as any });
        grammyMode.stopErrors = [conflict()];

        await logged.initialize();
        await vi.advanceTimersByTimeAsync(0);
        await logged.shutdown();
        await vi.advanceTimersByTimeAsync(5_000);

        expect(grammyMode.startCalls).toBe(1);
        expect(logged.isRunning).toBe(false);
      });
    });

    it('an attempt that timed out is stopped and cannot touch the bot that replaced it', async () => {
      vi.useFakeTimers();
      grammyMode.stopCalls = 0;
      grammyMode.held = [];
      try {
        const warn = vi.fn();
        const logged = new TelegramService({ ...TEST_CONFIG, logger: { warn } as any });

        const first = logged.initialize();
        const firstRejected = expect(first).rejects.toThrow('polling start timeout');
        await vi.advanceTimersByTimeAsync(15_000);
        await firstRejected;
        expect(grammyMode.stopCalls).toBe(1);
        const [timedOut] = grammyMode.held;

        const second = logged.initialize();
        await vi.advanceTimersByTimeAsync(0);
        grammyMode.held[1].onStart();
        await second;
        expect(logged.isRunning).toBe(true);

        // The old attempt finishes its setup and fails, long after it was given up on.
        timedOut.onStart();
        timedOut.reject(new Error("Call to 'getUpdates' failed! (401: Unauthorized)"));
        await vi.advanceTimersByTimeAsync(0);

        expect(logged.isRunning).toBe(true);
        expect(() => logged.api).not.toThrow();
        expect(warn).not.toHaveBeenCalled();
      } finally {
        grammyMode.held = null;
        vi.useRealTimers();
      }
    });

    it('should no-op shutdown when not running', async () => {
      await service.shutdown(); // should not throw
      expect(service.isRunning).toBe(false);
    });
  });

  describe('sendMessage', () => {
    it('should send a text message via api', async () => {
      await service.initialize();
      const result = await service.sendMessage('123', 'hello world');
      expect(result.message_id).toBe(42);
      expect(result.text).toBe('hello');
    });

    it('should include message_thread_id when provided (>1)', async () => {
      await service.initialize();
      await service.sendMessage('123', 'hello', { messageThreadId: 42 });
      const [, , params] = (service.api.sendMessage as any).mock.calls.at(-1);
      expect(params).toMatchObject({ message_thread_id: 42 });
    });

    it('should omit message_thread_id when provided as 1 (General topic)', async () => {
      await service.initialize();
      await service.sendMessage('123', 'hello', { messageThreadId: 1 });
      const [, , params] = (service.api.sendMessage as any).mock.calls.at(-1);
      expect(params).not.toHaveProperty('message_thread_id');
    });

    it('should throw when not initialized', async () => {
      await expect(service.sendMessage('123', 'hello')).rejects.toThrow('not initialized');
    });

    it('lets every waiting send go when the window resets', async () => {
      vi.useFakeTimers();
      try {
        const limited = new TelegramService({ ...TEST_CONFIG, rateLimit: { maxRequests: 2, windowMs: 1000 } });
        await limited.initialize();
        const send = limited.api.sendMessage as any;
        const before = send.mock.calls.length;
        const sent = () => send.mock.calls.length - before;
        const pending = Promise.all([1, 2, 3, 4, 5].map((n) => limited.sendMessage('-10071', `message ${n}`)));
        await vi.advanceTimersByTimeAsync(0);
        expect(sent()).toBe(2);
        await vi.advanceTimersByTimeAsync(999);
        expect(sent()).toBe(2);
        // The three waiters send together when the window resets.
        await vi.advanceTimersByTimeAsync(1);
        expect(sent()).toBe(5);
        await pending;
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('sendPhoto', () => {
    it('should send a photo via api', async () => {
      await service.initialize();
      const result = await service.sendPhoto('123', 'https://example.com/photo.jpg', { caption: 'test' });
      expect(result.message_id).toBe(43);
    });
  });

  describe('sendDocument', () => {
    it('should send a document via api', async () => {
      await service.initialize();
      const result = await service.sendDocument('123', 'https://example.com/doc.pdf');
      expect(result.message_id).toBe(44);
    });
  });

  describe('sendChatAction', () => {
    it('should send typing action', async () => {
      await service.initialize();
      await service.sendChatAction('123', 'typing');
      expect(service.api.sendChatAction).toHaveBeenCalledWith('123', 'typing');
    });

    it('should include message_thread_id when provided (typing)', async () => {
      await service.initialize();
      await service.sendChatAction('123', 'typing', 42);
      expect(service.api.sendChatAction).toHaveBeenCalledWith('123', 'typing', { message_thread_id: 42 });
    });
  });

  describe('getBotInfo', () => {
    it('should return bot metadata', async () => {
      await service.initialize();
      const info = await service.getBotInfo();
      expect(info.id).toBe(1);
      expect(info.username).toBe('testbot');
    });
  });

  describe('message handlers', () => {
    it('should register and unregister handlers', () => {
      const handler = vi.fn();
      service.onMessage(handler);
      service.offMessage(handler);
      // No assertion beyond no-throw — actual dispatching tested in adapter
    });
  });

  describe('channel post safeguards', () => {
    const target = { botToken: '71:fixture-alpha', channel: '@example_news' };
    const user = { id: 71, is_bot: true, username: 'fixture_bot' };
    const channel = { id: -10071, type: 'channel', username: 'example_news' };
    let chat: typeof channel;
    let membership: { user: typeof user; status: string; can_post_messages: boolean };
    let receipt: { chat: typeof channel; message_id: number };
    let calls: string[];
    let sentPayloads: Record<string, unknown>[];

    beforeEach(() => {
      calls = [];
      sentPayloads = [];
      chat = { ...channel };
      membership = { status: 'administrator', user, can_post_messages: true };
      receipt = { chat, message_id: 17 };
      grammyMode.real = true;
      grammyMode.transformer = async (_prev, method, payload) => {
        calls.push(method);
        if (method === 'sendMessage' || method === 'sendPhoto') sentPayloads.push({ ...payload });
        const results = { getMe: user, getChat: chat, getChatMember: membership, sendMessage: receipt, sendPhoto: receipt };
        return { ok: true, result: results[method] };
      };
    });

    afterEach(() => {
      grammyMode.real = false;
      grammyMode.transformer = null;
      vi.useRealTimers();
    });

    it('checks posting rights after a minute in the queue before attempting a second send', async () => {
      vi.useFakeTimers();
      const limited = new TelegramService({ rateLimit: { maxRequests: 1, windowMs: 60_000 }, botToken: '' });
      await expect(limited.sendChannelPost({ ...target, text: 'one' })).resolves.toMatchObject({ status: 'confirmed' });
      const waiting = limited.sendChannelPost({ ...target, text: 'two' });
      await vi.advanceTimersByTimeAsync(59_999);
      expect(calls.filter((method) => method === 'getChat')).toHaveLength(2);
      membership = { ...membership, can_post_messages: false };
      const beforeWake = calls.length;
      await vi.advanceTimersByTimeAsync(1);
      await expect(waiting).resolves.toMatchObject({ status: 'refused', code: 'cannot_post' });
      expect(calls.slice(beforeWake)).toEqual(['getChatMember']);
      expect(calls.filter((method) => method === 'sendMessage')).toHaveLength(1);
    });

    it('refuses a queued post when a request subscriber appears during its wait', async () => {
      vi.useFakeTimers();
      const limited = new TelegramService({ rateLimit: { maxRequests: 1, windowMs: 1000 }, botToken: '' });
      await expect(limited.sendChannelPost({ ...target, text: 'one' })).resolves.toMatchObject({ status: 'confirmed' });
      const waiting = limited.sendChannelPost({ ...target, text: 'two' });
      await vi.advanceTimersByTimeAsync(500);
      expect(calls.filter((method) => method === 'getChatMember')).toHaveLength(2);
      const listener = () => {};
      diagnosticsChannel.subscribe('undici:request:create', listener);
      try {
        await vi.advanceTimersByTimeAsync(500);
        await expect(waiting).resolves.toMatchObject({ status: 'refused', code: 'diagnostics_enabled' });
      } finally {
        diagnosticsChannel.unsubscribe('undici:request:create', listener);
      }
      // The stand-in transformer answers without fetch, so only the check before the send can refuse.
      expect(calls.slice(-1)).toEqual(['getChatMember']);
      expect(sentPayloads).toEqual([{ chat_id: channel.id, text: 'one' }]);
    });

    it('claims a rate slot only when sending, after a slow permission recheck', async () => {
      vi.useFakeTimers();
      const start = Date.now();
      const limited = new TelegramService({ rateLimit: { maxRequests: 1, windowMs: 1000 }, botToken: '' });
      const observe = grammyMode.transformer;
      const sentAt: number[] = [];
      let slowed = false;
      grammyMode.transformer = async (prev, method, payload, signal) => {
        // The first recheck after the wait answers 1.1 seconds late.
        if (method === 'getChatMember' && Date.now() >= start + 1000 && !slowed) {
          slowed = true;
          await new Promise((resolve) => setTimeout(resolve, 1100));
        }
        if (method === 'sendMessage') sentAt.push(Date.now() - start);
        return observe(prev, method, payload, signal);
      };
      await expect(limited.sendChannelPost({ ...target, text: 'one' })).resolves.toMatchObject({ status: 'confirmed' });
      const pending = Promise.all(['two', 'three'].map((text) => limited.sendChannelPost({ ...target, text })));
      await vi.advanceTimersByTimeAsync(5000);
      await expect(pending).resolves.toMatchObject([{ status: 'confirmed' }, { status: 'confirmed' }]);
      expect(slowed).toBe(true);
      expect(sentAt).toHaveLength(3);
      const gaps = sentAt.slice(1).map((at, i) => at - sentAt[i]);
      for (const gap of gaps) expect(gap).toBeGreaterThanOrEqual(1000);
    });

    it('confirms the channel username from the receipt after a rename in the queue', async () => {
      vi.useFakeTimers();
      const limited = new TelegramService({ rateLimit: { maxRequests: 1, windowMs: 1000 }, botToken: '' });
      await limited.sendChannelPost({ ...target, text: 'one' });
      const renamedPost = limited.sendChannelPost({ ...target, text: 'two' });
      await vi.advanceTimersByTimeAsync(500);
      // Same numeric ID and rights, new public name.
      receipt = { chat: { ...channel, username: 'renamed_news' }, message_id: 18 };
      await vi.advanceTimersByTimeAsync(500);
      await expect(renamedPost).resolves.toEqual({
        status: 'confirmed', botId: 71, botUsername: 'fixture_bot',
        channelId: channel.id, channelUsername: 'renamed_news', messageId: 18,
      });
      const { username: _removed, ...unnamed } = channel;
      receipt = { chat: unnamed, message_id: 19 };
      const unnamedPost = limited.sendChannelPost({ ...target, channel: channel.id, text: 'three' });
      await vi.advanceTimersByTimeAsync(1000);
      await expect(unnamedPost).resolves.toEqual({
        status: 'confirmed', botId: 71, botUsername: 'fixture_bot', channelId: channel.id, messageId: 19,
      });
    });

    /** Send one post to each destination at once. Every send must leave at the start time. */
    async function expectSeparateWindows(destinations: Array<string | number>) {
      const other = { id: -10082, type: 'channel', username: 'other_news' };
      const byDestination = new Map<unknown, typeof channel>([
        [channel.id, channel], ['@example_news', channel], [other.id, other], ['@other_news', other],
      ]);
      const start = Date.now();
      const sentAt: number[] = [];
      grammyMode.transformer = async (_prev, method, payload) => {
        const found = byDestination.get(payload?.chat_id);
        if (method === 'sendMessage') sentAt.push(Date.now() - start);
        const results = {
          getMe: user, getChat: found, getChatMember: membership, sendMessage: { chat: found, message_id: 17 },
        };
        return { ok: true, result: results[method] };
      };
      const limited = new TelegramService({ rateLimit: { maxRequests: 1, windowMs: 60_000 }, botToken: '' });
      const pending = Promise.all(destinations.map((destination) =>
        limited.sendChannelPost({ ...target, channel: destination, text: 'hello' })));
      await vi.advanceTimersByTimeAsync(60_000);
      await pending;
      expect(sentAt).toEqual(destinations.map(() => 0));
    }

    it('keeps a separate rate window for each channel', async () => {
      vi.useFakeTimers();
      await expectSeparateWindows(['@example_news', '@other_news']);
    });

    it('the separate-window assertion detects a shared window', async () => {
      vi.useFakeTimers();
      await expect(expectSeparateWindows(['@example_news', channel.id])).rejects.toThrow();
    });

    it('resolves an active alias to the same broadcast channel as its primary name', async () => {
      chat = { ...channel, username: 'first_name', active_usernames: ['first_name', 'second_name'] };
      receipt = { chat, message_id: 17 };
      await expect(service.sendChannelPost({ ...target, channel: '@second_name', text: 'hello' }))
        .resolves.toMatchObject({ status: 'confirmed', channelId: channel.id, channelUsername: 'first_name' });
      expect(calls).toEqual(['getMe', 'getChat', 'getChatMember', 'sendMessage']);
      await expect(service.checkChannel({ ...target, channel: '@inactive_name' }))
        .resolves.toMatchObject({ status: 'refused', code: 'channel_mismatch' });
    });

    async function expectFullPosts() {
      expect(TELEGRAM_MESSAGE_LIMIT).toBe(4096);
      expect(TELEGRAM_CAPTION_LIMIT).toBe(1024);
      const text = '🌊'.repeat(4096);
      const caption = '🌊'.repeat(1024);
      const photo = 'https://example.com/photo.jpg';
      for (const content of [{ text: text + '!' }, { text: '' }, { photo, caption: caption + '!' }, { photo: '' }]) {
        await expect(service.sendChannelPost({ ...target, ...content })).resolves.toMatchObject({ status: 'refused' });
      }
      expect(calls).toEqual([]);
      await expect(service.sendChannelPost({ ...target, text })).resolves.toMatchObject({ status: 'confirmed' });
      await expect(service.sendChannelPost({ ...target, photo, caption })).resolves.toMatchObject({ status: 'confirmed' });
      expect(sentPayloads).toEqual([
        { chat_id: channel.id, text },
        { chat_id: channel.id, photo, caption },
      ]);
    }

    it('uses separate Unicode limits for literal messages and captions, without truncation', expectFullPosts);

    it.each(['text', 'caption'])('the boundary assertions detect a shortened %s', async (field) => {
      // Feed the same observer a send with the last code point removed after validation.
      const observe = grammyMode.transformer;
      grammyMode.transformer = (prev, method, payload, signal) => {
        if (payload?.[field]) payload = { ...payload, [field]: payload[field].slice(0, -2) };
        return observe(prev, method, payload, signal);
      };
      await expect(expectFullPosts()).rejects.toThrow();
    });

    it('refuses other chat types, a changed destination, a different member or a non-admin before sending', async () => {
      for (const type of ['private', 'group', 'supergroup']) {
        chat = { ...channel, type };
        await expect(service.sendChannelPost({ ...target, text: 'hello' })).resolves.toMatchObject({ status: 'refused' });
      }
      chat = { ...channel, username: 'other_channel' };
      await expect(service.sendChannelPost({ ...target, text: 'hello' })).resolves.toMatchObject({ status: 'refused' });
      chat = channel;
      membership.user = { ...user, id: 82 };
      await expect(service.sendChannelPost({ ...target, text: 'hello' })).resolves.toMatchObject({ status: 'refused' });
      membership.user = user;
      membership.status = 'member';
      await expect(service.sendChannelPost({ ...target, text: 'hello' })).resolves.toMatchObject({ status: 'refused' });
      expect(calls).not.toContain('sendMessage');
    });

    it('does not repeat a create after a client timeout or propagate its cause', async () => {
      const observe = grammyMode.transformer;
      grammyMode.transformer = async (prev, method, payload, signal) => {
        const reply = await observe(prev, method, payload, signal);
        if (method === 'sendPhoto') throw new Error(`Timeout at /bot${target.botToken}/sendPhoto`);
        return reply;
      };
      const result = await service.sendChannelPost({ ...target, photo: 'https://example.com/photo.jpg' });
      expect(result.status).toBe('unknown');
      expect(JSON.stringify(result).includes('/bot')).toBe(false);
      expect(calls.filter((method) => method === 'sendPhoto')).toHaveLength(1);
    });

    it('requires a usable message id and the verified destination in the receipt', async () => {
      receipt.message_id = 0;
      await expect(service.sendChannelPost({ ...target, text: 'hello' })).resolves.toMatchObject({ status: 'unknown' });
      receipt = { chat: { ...channel, id: -10082 }, message_id: 17 };
      await expect(service.sendChannelPost({ ...target, text: 'hello' })).resolves.toMatchObject({ status: 'unknown' });
      expect(calls.filter((method) => method === 'sendMessage')).toHaveLength(2);
    });

    it('shares the rate window by resolved channel id across concurrent send-only clients', async () => {
      vi.useFakeTimers();
      const limited = new TelegramService({ ...TEST_CONFIG, rateLimit: { maxRequests: 1, windowMs: 1000 } });
      const sent = () => calls.filter((method) => method === 'sendMessage').length;
      await limited.sendChannelPost({ ...target, text: 'one' });
      const pending = Promise.all(['two', 'three'].map((text) =>
        limited.sendChannelPost({ ...target, channel: channel.id, text })));
      await vi.advanceTimersByTimeAsync(999);
      expect(sent()).toBe(1);
      await vi.advanceTimersByTimeAsync(1000);
      expect(sent()).toBe(2);
      await vi.advanceTimersByTimeAsync(1);
      await pending;
      expect(sent()).toBe(3);
    });
  });

  describe('business updates', () => {
    const user = { id: 9, is_bot: false, first_name: 'Ada' };
    const chat = { id: 9, type: 'private', first_name: 'Ada' };
    const batch = [
      {
        update_id: 1,
        business_connection: { id: 'bc-1', user, user_chat_id: 9, date: 1, can_reply: true, is_enabled: true },
      },
      {
        update_id: 2,
        business_message: { message_id: 1, date: 1, chat, from: user, business_connection_id: 'bc-1', text: 'private words' },
      },
      {
        update_id: 3,
        edited_business_message: { message_id: 1, date: 1, edit_date: 2, chat, from: user, business_connection_id: 'bc-1', text: 'private words, edited' },
      },
      {
        update_id: 4,
        deleted_business_messages: { business_connection_id: 'bc-1', chat, message_ids: [1] },
      },
      {
        update_id: 5,
        message: { message_id: 2, date: 1, chat, from: user, text: 'hello bot' },
      },
    ];

    /**
     * A Telegram Bot API stand-in: serves `batches` one per long poll, in order, then
     * holds each poll until the bot stops. `beforeServe(i)` runs before batch `i` goes out.
     */
    function fakeBotApi(batches: any[][], beforeServe?: (i: number) => void) {
      const calls: Array<{ method: string; payload: any }> = [];
      let next = 0;
      grammyMode.transformer = async (_prev: unknown, method: string, payload: any, signal?: AbortSignal) => {
        calls.push({ method, payload });
        if (method === 'getMe') {
          return {
            ok: true,
            result: {
              id: 7,
              is_bot: true,
              first_name: 'Test',
              username: 'test_bot',
              can_join_groups: true,
              can_read_all_group_messages: false,
              supports_inline_queries: false,
            },
          };
        }
        if (method === 'getUpdates') {
          if (payload?.timeout === undefined || signal?.aborted) return { ok: true, result: [] };
          if (next < batches.length) {
            beforeServe?.(next);
            return { ok: true, result: batches[next++] };
          }
          await new Promise((resolve) => signal?.addEventListener('abort', resolve, { once: true }));
          return { ok: true, result: [] };
        }
        return { ok: true, result: true };
      };
      return calls;
    }

    /** Runs the service until grammY has handled every batch and asked for the next one. */
    async function runBatches(
      config: Partial<TelegramChannelConfig>,
      batches: any[][] = [batch],
      beforeServe?: (i: number) => void,
    ) {
      const calls = fakeBotApi(batches, beforeServe);
      const logger = { warn: vi.fn() };
      const svc = new TelegramService({ ...TEST_CONFIG, ...config, logger } as TelegramChannelConfig);
      const received: any[] = [];
      svc.onMessage((ctx: any) => received.push(ctx.update));
      const polls = () => calls.filter((c) => c.method === 'getUpdates' && c.payload?.timeout !== undefined);
      try {
        await svc.initialize();
        await vi.waitFor(() => expect(polls().length).toBeGreaterThan(batches.length));
      } finally {
        // Stop the real polling loop even when a wait fails, so no bot outlives its test.
        await svc.shutdown();
      }
      return { polls: polls(), received, logger };
    }

    /** The same business updates under new update ids, so grammY treats them as new. */
    const businessBatch = (base: number) =>
      batch.slice(0, 4).map((u) => ({ ...u, update_id: base + u.update_id }));

    beforeEach(() => {
      grammyMode.real = true;
    });

    afterEach(() => {
      grammyMode.real = false;
      grammyMode.transformer = null;
    });

    it('names the four business update kinds', () => {
      expect([...TELEGRAM_BUSINESS_UPDATE_TYPES].sort()).toEqual(
        ['business_connection', 'business_message', 'deleted_business_messages', 'edited_business_message'],
      );
    });

    it('with dropBusinessUpdates, asks getUpdates for every default kind but the business ones', async () => {
      const { polls } = await runBatches({ dropBusinessUpdates: true });
      const allowed = polls[0].payload.allowed_updates;
      expect(allowed).toEqual(
        API_CONSTANTS.DEFAULT_UPDATE_TYPES.filter((t: string) => !TELEGRAM_BUSINESS_UPDATE_TYPES.includes(t)),
      );
      for (const kind of TELEGRAM_BUSINESS_UPDATE_TYPES) expect(allowed).not.toContain(kind);
      expect(allowed).toEqual(expect.arrayContaining(['message', 'edited_message', 'callback_query']));
    });

    it('with dropBusinessUpdates, a business update that still arrives reaches no handler and logs one line', async () => {
      const { received, logger } = await runBatches({ dropBusinessUpdates: true });
      expect(received.map((u) => u.update_id)).toEqual([5]);
      expect(logger.warn).toHaveBeenCalledTimes(1);
      const line = String(logger.warn.mock.calls[0][0]);
      expect(line).toMatch(/business/i);
      expect(line).not.toContain('private words');
      expect(line).not.toContain('bc-1');
    });

    it('logs dropped business updates at most once a minute', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        const start = new Date('2026-01-01T00:00:00Z').getTime();
        vi.setSystemTime(start);
        const { logger } = await runBatches(
          { dropBusinessUpdates: true },
          [businessBatch(100), businessBatch(200), businessBatch(300)],
          (i) => vi.setSystemTime(start + (i === 2 ? 61_000 : i * 1_000)),
        );
        // Batch 0 logs, batch 1 falls in the same minute, batch 2 comes 61 s after the first line.
        expect(logger.warn).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it('without the option, getUpdates keeps Telegram\'s default kinds and nothing is logged', async () => {
      const { polls, received, logger } = await runBatches({});
      expect(polls[0].payload.allowed_updates).toEqual([]);
      expect(received.map((u) => u.update_id)).toEqual([5]);
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it('with dropBusinessUpdates and a webhook, setWebhook carries the same allowed_updates', async () => {
      grammyMode.real = false;
      const svc = new TelegramService({ ...TEST_CONFIG, webhookUrl: 'https://example.com/hook', dropBusinessUpdates: true });
      await svc.initialize();
      const [url, params] = (svc.api.setWebhook as any).mock.calls.at(-1);
      expect(url).toBe('https://example.com/hook');
      for (const kind of TELEGRAM_BUSINESS_UPDATE_TYPES) expect(params.allowed_updates).not.toContain(kind);
      expect(params.allowed_updates).toContain('message');
    });
  });
});

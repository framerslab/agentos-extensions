/**
 * @fileoverview Telegram SDK wrapper using grammY.
 * Handles bot lifecycle, message sending, and rate limiting.
 */

import { STATUS_CODES } from 'node:http';
import { inspect } from 'node:util';
import { API_CONSTANTS, Bot, GrammyError, HttpError, type Api, type Context } from 'grammy';
import { perCallClient, transportDiagnosticsEnabled, TransportDiagnosticsError } from './sendOnlyClient';
import {
  checkPostingRights,
  hasTokenFragment,
  isBotApiReply,
  refused,
  safeGrammyError,
  safeHttpError,
  telegramError,
  telegramFailure,
  validatePost,
  validateTarget,
  validUsername,
  verifyChannel,
  type TelegramChannelAccess,
  type TelegramChannelCheck,
  type TelegramChannelPost,
  type TelegramChannelPostResult,
  type TelegramChannelRefusal,
  type TelegramChannelTarget,
} from './channelPost';

/**
 * The Telegram Business update kinds. A bot that a Telegram Business account
 * connects receives these for the account's private chats unless
 * `allowed_updates` leaves them out.
 */
export const TELEGRAM_BUSINESS_UPDATE_TYPES: readonly string[] = Object.freeze([
  'business_connection',
  'business_message',
  'edited_business_message',
  'deleted_business_messages',
]);

/** At most one log line per this many milliseconds about dropped business updates. */
const BUSINESS_DROP_LOG_INTERVAL_MS = 60_000;

/**
 * The `allowed_updates` list used when business updates are off: grammY's
 * default kinds (Telegram's default set) less the business kinds.
 */
export function allowedUpdatesWithoutBusiness(): string[] {
  return API_CONSTANTS.DEFAULT_UPDATE_TYPES.filter(
    (kind: string) => !TELEGRAM_BUSINESS_UPDATE_TYPES.includes(kind),
  );
}

/** How long a polling loop has to start before the attempt is given up. */
const POLLING_START_TIMEOUT_MS = 15_000;
/** Marks the clients that checkChannel and sendChannelPost create. Not exported. */
const PER_CALL_CLIENT: unique symbol = Symbol('per-call client');
/** How long to wait before retrying after a 409, while the other session closes. */
const CONFLICT_RETRY_DELAY_MS = 5_000;

const DEFAULT_RATE_LIMIT = { maxRequests: 30, windowMs: 1000 } as const;
/** The longest delay a Node timer takes; Node runs a longer one after 1 ms (https://nodejs.org/api/timers.html). */
const MAX_TIMER_MS = 2_147_483_647;

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Whether Telegram refused polling because another session holds this token. */
function isConflict(err: unknown): boolean {
  const text = errorText(err);
  return text.includes('409') || text.includes('Conflict');
}

/**
 * Whether a grammY error, or a failed Bot API answer, says Telegram rejected the
 * bot token. Telegram answers a call made with a revoked or wrong token with
 * error code 401; grammY's `GrammyError` carries that code as `error_code`, as
 * does the answer an API transformer sees. A network failure (grammY's
 * `HttpError`) and a server error (500 and up) carry no 401 and do not count.
 */
export function isTelegramTokenRejected(errorOrAnswer: unknown): boolean {
  return typeof errorOrAnswer === 'object'
    && errorOrAnswer !== null
    && (errorOrAnswer as { error_code?: unknown }).error_code === 401;
}

/** The logger the service writes its warnings to. */
export interface TelegramServiceLogger {
  warn(message: string): void;
}

export interface TelegramChannelConfig {
  botToken: string;
  webhookUrl?: string;
  pollingTimeout?: number;
  defaultParseMode?: 'Markdown' | 'MarkdownV2' | 'HTML';
  rateLimit?: { maxRequests: number; windowMs: number };
  /**
   * When true, the service only sends messages — no polling or webhook.
   * Useful for CLI / tool contexts where another process may already be
   * polling the same bot token.
   */
  sendOnly?: boolean;
  /**
   * When true, Telegram Business updates are turned off: polling and the webhook
   * ask Telegram for every default update kind but `TELEGRAM_BUSINESS_UPDATE_TYPES`,
   * and a business update that still arrives is dropped before any handler, with
   * one log line a minute at most.
   */
  dropBusinessUpdates?: boolean;
  /** Where warnings go. Defaults to `console`. */
  logger?: TelegramServiceLogger;
  /**
   * The Bot API server's address, without a trailing slash: a local Bot API
   * server, or a test server. Defaults to grammY's, `https://api.telegram.org`.
   */
  apiRoot?: string;
}

function normalizeTelegramThreadId(
  threadId: unknown,
  opts?: { allowGeneralTopic?: boolean },
): number | undefined {
  const n = typeof threadId === 'number' ? Math.trunc(threadId) : Number(String(threadId ?? ''));
  if (!Number.isFinite(n) || n <= 0) return undefined;
  if (opts?.allowGeneralTopic !== true && n === 1) return undefined;
  return n;
}

interface RateState {
  count: number;
  resetAt: number;
}

export class TelegramService {
  private bot: Bot | null = null;
  private running = false;
  private messageHandlers: Array<(ctx: Context) => void> = [];
  private rateMap = new Map<string, RateState>();
  /** The post windows of sendChannelPost, one per bot and channel. checkChannel takes no slot. */
  private channelRateMap = new Map<string, RateState>();
  private readonly channelRateLimit: { maxRequests: number; windowMs: number };
  private businessDropped = 0;
  private businessDroppedKinds = new Set<string>();
  private businessLogAt: number | null = null;
  private tokenRejectedHandlers: Array<() => void> = [];
  private tokenRejectedThisStart = false;
  private readonly config: Required<
    Pick<TelegramChannelConfig, 'defaultParseMode' | 'rateLimit'>
  > & TelegramChannelConfig;

  /** Set only on the clients that checkChannel and sendChannelPost create for one call. */
  private readonly perCall: boolean;

  /** Omit the configuration when using only checkChannel and sendChannelPost. */
  constructor(config: TelegramChannelConfig = { botToken: '' }, scope?: typeof PER_CALL_CLIENT) {
    this.perCall = scope === PER_CALL_CLIENT;
    this.config = {
      ...config,
      defaultParseMode: config.defaultParseMode ?? 'HTML',
      rateLimit: config.rateLimit ?? { ...DEFAULT_RATE_LIMIT },
    };
    // A count or window that is not a positive number would never free a slot, and a window longer than a timer
    // takes would wake the wait for it after 1 ms, again and again.
    const { maxRequests, windowMs } = this.config.rateLimit;
    this.channelRateLimit = {
      maxRequests: positiveNumber(maxRequests) ? maxRequests : DEFAULT_RATE_LIMIT.maxRequests,
      windowMs: positiveNumber(windowMs) && windowMs <= MAX_TIMER_MS ? windowMs : DEFAULT_RATE_LIMIT.windowMs,
    };
  }

  async initialize(): Promise<void> {
    if (this.running) return;
    this.tokenRejectedThisStart = false;

    this.bot = new Bot(this.config.botToken, {
      client: {
        ...(this.config.apiRoot ? { apiRoot: this.config.apiRoot } : {}),
        ...(this.perCall ? perCallClient : {}),
      },
    });
    const bot = this.bot;

    // Every Bot API call this bot makes passes through here. A 401 on a call made
    // while the service runs (a send, an edit, a lookup) stops the service. A 401
    // on getUpdates is left to the polling loop, which grammY ends on a 401, and a
    // 401 while the service starts makes the start reject.
    bot.api.config.use(async (prev, method, payload, signal) => {
      const token = this.config.botToken;
      let answer;
      try {
        answer = await prev(method, payload, signal);
      } catch (error) {
        if (this.perCall) {
          if (error instanceof HttpError && error.error instanceof TransportDiagnosticsError) throw error.error;
          // Keep grammY's error classes. Drop the cause, which can carry the request URL.
          if (error instanceof GrammyError) throw safeGrammyError(method, error, token);
          throw safeHttpError(method);
        }
        // grammY's default transport puts the request URL in the cause's message.
        if (this.config.sendOnly && error instanceof HttpError && carriesToken(error.error, token)) {
          throw safeHttpError(method);
        }
        throw error;
      }
      // A reply without Telegram's Boolean envelope says nothing about whether the call took effect.
      if (this.perCall && !isBotApiReply(answer)) throw safeHttpError(method);
      if (!answer.ok && isTelegramTokenRejected(answer) && method !== 'getUpdates' && this.running && this.bot === bot) {
        this.stopAfterTokenRejected(bot);
      }
      // grammY otherwise builds an exception with the raw description and the payload.
      if (this.perCall && !answer.ok) throw safeGrammyError(method, answer, token);
      if (this.config.sendOnly && !answer.ok && typeof answer.description === 'string'
        && hasTokenFragment(answer.description, token)) {
        // Keep Telegram's description unless a proxy echoed part of this service's token.
        return { ...answer, description: STATUS_CODES[answer.error_code] ?? 'Telegram returned an error.' };
      }
      return answer;
    });

    // Handle runtime errors gracefully (especially 409 Conflict during polling).
    this.bot.catch((err: any) => {
      if (this.perCall) {
        this.warn('[Telegram] Send-only client error.');
        return;
      }
      const msg = err?.message ?? err?.description ?? String(err);
      if (msg.includes('409') || msg.includes('Conflict')) {
        // 409 is transient — Telegram thinks another session exists. grammY auto-reconnects.
        console.warn('[Telegram] 409 Conflict (transient) — bot will auto-reconnect.');
      } else {
        console.error('[Telegram] Bot error:', msg);
      }
    });

    if (this.config.dropBusinessUpdates) {
      // Runs before every other handler: a business update stops here.
      this.bot.use((ctx, next) => {
        const kind = TELEGRAM_BUSINESS_UPDATE_TYPES.find((k) => (ctx.update as any)[k] !== undefined);
        if (kind) {
          this.noteDroppedBusinessUpdate(kind);
          return;
        }
        return next();
      });
    }
    const allowedUpdates = this.config.dropBusinessUpdates ? allowedUpdatesWithoutBusiness() : undefined;

    // Wire up inbound message handler
    this.bot.on('message', (ctx) => {
      for (const handler of this.messageHandlers) {
        handler(ctx);
      }
    });

    if (this.config.sendOnly) {
      // Send-only mode: validate token, skip polling/webhook.
      // This avoids 409 Conflict errors when another process is already polling
      // the same bot token (e.g., Rabbithole, another wunderland instance).
      try {
        const me = await bot.api.getMe();
        if (this.perCall) bot.botInfo = me;
      } catch (err: any) {
        if (this.perCall) {
          this.bot = null;
          if (err instanceof TransportDiagnosticsError) throw err;
          throw telegramError(err, this.config.botToken, 'Telegram bot token validation failed');
        }
        if (isTelegramTokenRejected(err)) {
          this.bot = null;
          this.reportTokenRejected();
        }
        throw new Error(`Telegram bot token validation failed: ${err?.message ?? err}`);
      }
      this.running = true;
    } else if (this.config.webhookUrl) {
      try {
        if (allowedUpdates) {
          await this.bot.api.setWebhook(this.config.webhookUrl, { allowed_updates: allowedUpdates as any });
        } else {
          await this.bot.api.setWebhook(this.config.webhookUrl);
        }
      } catch (err) {
        if (isTelegramTokenRejected(err)) {
          this.bot = null;
          this.reportTokenRejected();
        }
        throw err;
      }
      this.running = true;
    } else {
      // Delete any stale webhook before starting long-poll.
      // Prevents "409 Conflict: terminated by other getUpdates request" when
      // a previous process didn't shut down cleanly or a webhook was set.
      try {
        await this.bot.api.deleteWebhook({ drop_pending_updates: true });
      } catch { /* ignore — may fail if no webhook was set */ }

      // Start polling with a readiness promise so callers know when the bot is live.
      const startPolling = () => this.startPolling(allowedUpdates, true);

      try {
        try {
          await startPolling();
        } catch (err: any) {
          // Retry once on 409 — the previous session may still be closing.
          if (isConflict(err)) {
            await new Promise((r) => setTimeout(r, CONFLICT_RETRY_DELAY_MS));
            try {
              await this.bot!.api.deleteWebhook({ drop_pending_updates: true });
            } catch { /* ignore */ }
            await startPolling();
          } else {
            throw err;
          }
        }
      } catch (err) {
        // Nothing is running, so nothing may send through this bot.
        this.bot = null;
        // A revoked or wrong token fails grammY's first call, getMe, with a 401.
        if (isTelegramTokenRejected(err)) this.reportTokenRejected();
        throw err;
      }
    }

    // NOTE: Do NOT call setMyCommands here — the agent may be using a
    // third-party bot token purely to send messages.  Overwriting the
    // bot's command menu is a destructive side-effect the user didn't ask for.
  }

  /**
   * Starts this attempt's polling loop and resolves when it is live. grammY's
   * `start()` settles when the loop ends, and it calls `onStart` before its first
   * `getUpdates`, so a revoked token or a 409 can arrive on either side of that
   * call. Left uncaught, either is an unhandled rejection, which ends a Node process.
   *
   * Before `onStart` the rejection rejects this promise. After it, a 409 restarts
   * the loop once when `retryConflict` is set, and anything else stops the service
   * with one warning. An attempt the 15 s timer gave up on is stopped, and neither
   * it nor a loop whose bot was replaced touches the service afterwards.
   */
  private startPolling(allowedUpdates: readonly string[] | undefined, retryConflict: boolean): Promise<void> {
    const bot = this.bot!;
    return new Promise<void>((resolve, reject) => {
      let started = false;
      let timedOut = false;
      const timeout = setTimeout(() => {
        timedOut = true;
        Promise.resolve().then(() => bot.stop()).catch(() => { /* it may not have started */ });
        reject(new Error('Telegram bot polling start timeout after 15s'));
      }, POLLING_START_TIMEOUT_MS);

      Promise.resolve(bot.start({
        drop_pending_updates: true,
        ...(allowedUpdates ? { allowed_updates: allowedUpdates as any } : {}),
        onStart: () => {
          if (timedOut) return;
          started = true;
          clearTimeout(timeout);
          this.running = true;
          resolve();
        },
      })).catch((err: unknown) => {
        clearTimeout(timeout);
        if (!started) {
          reject(err);
          return;
        }
        if (this.bot !== bot) return;
        if (retryConflict && isConflict(err)) {
          this.warn(`[Telegram] Polling conflict, retrying once: ${errorText(err)}`);
          this.retryPollingAfterConflict(bot, allowedUpdates);
          return;
        }
        this.stopAfterPollingEnded(err);
      });
    });
  }

  /** Restarts a loop a 409 ended, after the wait, unless a shutdown came first. */
  private retryPollingAfterConflict(bot: Bot, allowedUpdates: readonly string[] | undefined): void {
    const timer = setTimeout(() => {
      if (this.bot !== bot) return;
      Promise.resolve()
        .then(() => bot.api.deleteWebhook({ drop_pending_updates: true }))
        .catch(() => { /* ignore */ })
        .then(() => {
          if (this.bot !== bot) return undefined;
          return this.startPolling(allowedUpdates, false);
        })
        .catch((err: unknown) => {
          if (this.bot === bot) this.stopAfterPollingEnded(err);
        });
    }, CONFLICT_RETRY_DELAY_MS);
    timer.unref?.();
  }

  /** Marks the service stopped, as after a shutdown, and says why. */
  private stopAfterPollingEnded(err: unknown): void {
    this.running = false;
    this.bot = null;
    if (isTelegramTokenRejected(err)) {
      this.reportTokenRejected();
      return;
    }
    this.warn(`[Telegram] Polling stopped: ${errorText(err)}`);
  }

  /**
   * Stops the service after a call other than getUpdates got a 401: marks it
   * stopped, as after a shutdown, says so, and ends the polling loop. The loop's
   * last getUpdates, which confirms the update offset, fails on the same token,
   * and that failure is expected.
   */
  private stopAfterTokenRejected(bot: Bot): void {
    this.running = false;
    this.bot = null;
    this.reportTokenRejected();
    Promise.resolve().then(() => bot.stop()).catch(() => { /* the token is rejected */ });
  }

  /**
   * Writes one warning and calls the `onTokenRejected` handlers, once per start
   * of the service. The warning names no token.
   */
  private reportTokenRejected(): void {
    if (this.tokenRejectedThisStart) return;
    this.tokenRejectedThisStart = true;
    this.warn('[Telegram] Telegram rejected the bot token (401: Unauthorized), so the channel stopped. Start it again with a valid token.');
    for (const handler of [...this.tokenRejectedHandlers]) {
      try {
        handler();
      } catch (err) {
        this.warn(`[Telegram] A token-rejected handler threw: ${errorText(err)}`);
      }
    }
  }

  private warn(message: string): void {
    (this.config.logger ?? console).warn(message);
  }

  async shutdown(): Promise<void> {
    if (!this.running || !this.bot) return;
    await this.bot.stop();
    this.running = false;
    this.bot = null;
  }

  get api(): Api {
    if (!this.bot) throw new Error('TelegramService not initialized');
    return this.bot.api;
  }

  get isRunning(): boolean {
    return this.running;
  }

  /**
   * Whether Telegram rejected the bot token since the service last started: a
   * 401 on the start's first call, on getUpdates, or on any call made while it
   * ran. The service stops when that happens and stays stopped until the next
   * `initialize()`, which clears this.
   */
  get tokenRejected(): boolean {
    return this.tokenRejectedThisStart;
  }

  /**
   * Calls `handler` when Telegram rejects the bot token, at most once per start
   * of the service. A handler that throws is logged and does not stop the others.
   */
  onTokenRejected(handler: () => void): void {
    this.tokenRejectedHandlers.push(handler);
  }

  /** Removes a handler that `onTokenRejected` added. */
  offTokenRejected(handler: () => void): void {
    const idx = this.tokenRejectedHandlers.indexOf(handler);
    if (idx >= 0) this.tokenRejectedHandlers.splice(idx, 1);
  }

  onMessage(handler: (ctx: Context) => void): void {
    this.messageHandlers.push(handler);
  }

  offMessage(handler: (ctx: Context) => void): void {
    const idx = this.messageHandlers.indexOf(handler);
    if (idx >= 0) this.messageHandlers.splice(idx, 1);
  }

  /** Verify the supplied bot's identity and channel posting rights without sending anything. */
  async checkChannel(target: TelegramChannelTarget): Promise<TelegramChannelCheck> {
    return this.withChannel(target, async (_api, access) => access);
  }

  /** Verify the destination and send one plain message or captioned photo, without retries. */
  async sendChannelPost(post: TelegramChannelPost): Promise<TelegramChannelPostResult> {
    // Snapshot before any await so the content checked is the content sent.
    const input = { ...post };
    const invalid = validatePost(input);
    if (invalid) return invalid;
    return this.withChannel<TelegramChannelPostResult>(input, async (api, access) => {
      const key = `${access.botId}:${access.channelId}`;
      // Claim a slot only when the post can leave at once, so a slow check or a refusal cannot hold one.
      for (;;) {
        if (transportDiagnosticsEnabled()) return diagnosticsRefusal();
        if (this.claimChannelSlot(key)) break;
        await this.waitForChannelWindow(key);
        // Permission can change in the queue. Keep the channel pinned to the verified ID.
        const denied = await checkPostingRights(api, access.channelId, access.botId);
        if (denied) return denied;
      }
      try {
        // The existing send helpers supply a default parse mode. Omit it for literal posts.
        const message = input.photo === undefined
          ? await api.sendMessage(access.channelId, input.text)
          : await api.sendPhoto(access.channelId, input.photo, { caption: input.caption });
        if (message?.chat?.type !== 'channel' || message.chat.id !== access.channelId
          || !Number.isSafeInteger(message.message_id) || message.message_id <= 0) {
          return { status: 'unknown', code: 'invalid_receipt', description: 'Telegram did not confirm the channel and message ID.' };
        }
        // The channel can be renamed while a post waits. Report the name the receipt carries.
        const { channelUsername: _checked, ...confirmed } = access;
        const username = (message.chat as { username?: unknown }).username;
        return {
          ...confirmed,
          ...(validUsername(username, input.botToken) ? { channelUsername: username } : {}),
          messageId: message.message_id,
        };
      } catch (error) {
        // The guard runs before fetch opens a connection, so nothing was sent.
        if (error instanceof TransportDiagnosticsError) return diagnosticsRefusal();
        const failure = telegramFailure(error, input.botToken);
        // A server or transport failure after dispatch cannot rule out acceptance.
        return typeof failure.code === 'number' && failure.code < 500 && failure.code !== 408
          ? failure
          : { ...failure, status: 'unknown' };
      }
    });
  }

  private async withChannel<T>(
    { botToken, channel }: TelegramChannelTarget,
    run: (api: Api, access: TelegramChannelAccess) => Promise<T>,
  ): Promise<T | TelegramChannelRefusal> {
    const invalid = validateTarget({ botToken, channel });
    if (invalid) return invalid;
    if (transportDiagnosticsEnabled()) return diagnosticsRefusal();
    const client = new TelegramService({
      botToken, sendOnly: true, apiRoot: this.config.apiRoot,
      // The caller gets the rejection directly. This bot has no running adapter to notify.
      logger: { warn() {} },
    }, PER_CALL_CLIENT);
    try {
      await client.initialize();
      const access = await verifyChannel(client.api, client.bot!.botInfo, channel, botToken);
      if (access.status === 'refused') return access;
      return await run(client.api, access);
    } catch (error) {
      if (error instanceof TransportDiagnosticsError) return diagnosticsRefusal();
      return telegramFailure(error, botToken);
    } finally {
      await client.shutdown();
    }
  }

  async sendMessage(
    chatId: string | number,
    text: string,
    options?: {
      parseMode?: string;
      replyToMessageId?: number;
      replyMarkup?: unknown;
      disableNotification?: boolean;
      messageThreadId?: number;
    },
  ): Promise<{ message_id: number; chat: { id: number }; date: number; text?: string }> {
    await this.checkRateLimit(String(chatId));
    const messageThreadId = normalizeTelegramThreadId(options?.messageThreadId);
    return this.api.sendMessage(chatId, text, {
      parse_mode: (options?.parseMode ?? this.config.defaultParseMode) as any,
      reply_to_message_id: options?.replyToMessageId,
      reply_markup: options?.replyMarkup as any,
      disable_notification: options?.disableNotification,
      ...(messageThreadId ? { message_thread_id: messageThreadId } : {}),
    }) as any;
  }

  async sendPhoto(
    chatId: string | number,
    photo: string,
    options?: { caption?: string; parseMode?: string; messageThreadId?: number },
  ): Promise<{ message_id: number }> {
    await this.checkRateLimit(String(chatId));
    const messageThreadId = normalizeTelegramThreadId(options?.messageThreadId);
    return this.api.sendPhoto(chatId, photo, {
      caption: options?.caption,
      parse_mode: (options?.parseMode ?? this.config.defaultParseMode) as any,
      ...(messageThreadId ? { message_thread_id: messageThreadId } : {}),
    }) as any;
  }

  async sendDocument(
    chatId: string | number,
    document: string,
    options?: { caption?: string; filename?: string; messageThreadId?: number },
  ): Promise<{ message_id: number }> {
    await this.checkRateLimit(String(chatId));
    const messageThreadId = normalizeTelegramThreadId(options?.messageThreadId);
    return this.api.sendDocument(chatId, document, {
      caption: options?.caption,
      ...(messageThreadId ? { message_thread_id: messageThreadId } : {}),
    }) as any;
  }

  async sendChatAction(chatId: string | number, action: string, messageThreadId?: number): Promise<void> {
    const threadId = normalizeTelegramThreadId(messageThreadId, { allowGeneralTopic: true });
    if (threadId) {
      await this.api.sendChatAction(chatId, action as any, { message_thread_id: threadId } as any);
      return;
    }
    await this.api.sendChatAction(chatId, action as any);
  }

  async getBotInfo(): Promise<{ id: number; first_name: string; username?: string }> {
    const me = await this.api.getMe();
    return { id: me.id, first_name: me.first_name, username: me.username };
  }

  /**
   * Counts a dropped business update and writes one line about the drops at most
   * once a minute. The line names the count and the kinds, never the update's
   * content or ids.
   */
  private noteDroppedBusinessUpdate(kind: string): void {
    this.businessDropped++;
    this.businessDroppedKinds.add(kind);
    const now = Date.now();
    if (this.businessLogAt !== null && now - this.businessLogAt < BUSINESS_DROP_LOG_INTERVAL_MS) return;
    this.businessLogAt = now;
    const logger = this.config.logger ?? console;
    logger.warn(
      `[Telegram] Dropped ${this.businessDropped} Telegram Business update(s) (${[...this.businessDroppedKinds].join(', ')}): business updates are off for this bot.`,
    );
    this.businessDropped = 0;
    this.businessDroppedKinds.clear();
  }

  private async checkRateLimit(key: string): Promise<void> {
    const now = Date.now();
    const state = this.rateMap.get(key);
    if (!state || now >= state.resetAt) {
      this.rateMap.set(key, { count: 1, resetAt: now + this.config.rateLimit.windowMs });
      return;
    }
    if (state.count >= this.config.rateLimit.maxRequests) {
      const waitMs = state.resetAt - now;
      await new Promise((resolve) => setTimeout(resolve, waitMs));
      this.rateMap.set(key, { count: 1, resetAt: Date.now() + this.config.rateLimit.windowMs });
      return;
    }
    state.count++;
  }

  /** Takes a channel post slot in the current window, or returns false when the window is full. */
  private claimChannelSlot(key: string): boolean {
    const now = Date.now();
    const state = this.channelRateMap.get(key);
    if (!state || now >= state.resetAt) {
      this.channelRateMap.set(key, { count: 1, resetAt: now + this.channelRateLimit.windowMs });
      return true;
    }
    if (state.count < this.channelRateLimit.maxRequests) {
      state.count++;
      return true;
    }
    return false;
  }

  /** Sleeps until the clock has passed the end of the key's current channel post window. */
  private async waitForChannelWindow(key: string): Promise<void> {
    const resetAt = this.channelRateMap.get(key)?.resetAt ?? 0;
    for (let delay = resetAt - Date.now(); delay > 0; delay = resetAt - Date.now()) {
      await new Promise((resolve) => setTimeout(resolve, Math.min(delay, MAX_TIMER_MS)));
    }
  }
}

function positiveNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/** Whether an error, with its nested causes and stack, holds part of the token. */
function carriesToken(error: unknown, token: string): boolean {
  return hasTokenFragment(inspect(error, { depth: null, showHidden: true }), token);
}

function diagnosticsRefusal(): TelegramChannelRefusal {
  return refused('diagnostics_enabled', 'Turn off Node HTTP, fetch and undici diagnostics before calling Telegram.');
}

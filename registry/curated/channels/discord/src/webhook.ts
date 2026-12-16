/**
 * @fileoverview A plain-text post to a Discord webhook: `POST <url>?wait=true` with `{ content, allowed_mentions: { parse: [] } }`,
 * so a 200 carries the created message and Discord parses no user, role or everyone mention. The URL is a secret: it appears in no answer,
 * no error and no log line; every failure of a post is a shaped answer, never a throw. No discord.js on this path.
 *
 * Two ways in: {@link createWebhookSender} builds a sender bound to one webhook; {@link sendWebhookText} and {@link verifyWebhook} take
 * the webhook on each call, check where it posts first, and answer sent, refused or unknown.
 */
/** What {@link createWebhookSender} is built from. */
export interface WebhookSenderOptions {
  /** The webhook's URL, `https://discord.com/api/webhooks/<id>/<token>`. It carries the token, so it is a secret and is never logged. */
  readonly url: string;
  /** The fetch to post with; `globalThis.fetch` by default. */
  readonly fetch?: typeof fetch;
  /** The one deadline for a post, the body's read included: 5_000 by default. */
  readonly timeoutMs?: number;
  /** Takes the one line the sender writes, `discord_webhook` with `{ outcome: 'no_answer' }`; a logger that throws changes no answer. */
  readonly logger?: { warn(message: string, fields?: Record<string, unknown>): void };
}
/** One post: plain text, sent with every mention suppressed. */
export interface WebhookPost {
  /** The message's text, 1 to {@link WEBHOOK_CONTENT_MAX} characters; anything else is refused before any request. */
  readonly content: string;
  /** The one value there is: every post goes with `allowed_mentions: { parse: [] }`, whatever this says. */
  readonly allowedMentions?: 'none';
  /** A caller's signal (an outbox's claim deadline): an abort ends the post as `no_answer`, body included. */
  readonly signal?: AbortSignal;
}
/**
 * What a post comes to. `sent` carries the created message's id. `retry` carries the wait before the caller posts again: a 429's
 * `retry_after`, else its `Retry-After` header, else 30 s; 5 s for a 2xx that carries no message, since that post is unconfirmed.
 * `failed` is any other status, a redirect included (`status`), the deadline, the caller's abort or no connection (`no_answer`),
 * or content refused before any request (`refused`).
 */
export type WebhookAnswer =
  | { readonly outcome: 'sent'; readonly deliveryId: string }
  | { readonly outcome: 'retry'; readonly afterMs: number; readonly status: number }
  | { readonly outcome: 'failed'; readonly status: number | null; readonly kind: 'status' | 'no_answer' | 'refused' };

/** The most characters a post's `content` may hold, Discord's limit for a webhook message's content. */
export const WEBHOOK_CONTENT_MAX = 2_000;
const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_429_WAIT_MS = 30_000;
const UNCONFIRMED_WAIT_MS = 5_000;

async function retryAfterMs(response: Response): Promise<number> {
  const text = await response.text().catch(() => '');
  try {
    const body = JSON.parse(text) as { retry_after?: unknown };
    if (typeof body.retry_after === 'number' && Number.isFinite(body.retry_after) && body.retry_after >= 0) return Math.round(body.retry_after * 1_000);
  } catch { /* not JSON */ }
  const header = Number(response.headers.get('retry-after'));
  if (Number.isFinite(header) && header >= 0 && response.headers.get('retry-after') !== null) return Math.round(header * 1_000);
  return DEFAULT_429_WAIT_MS;
}

/** The webhook's URL, or a TypeError that leaves it out: Node's own error keeps the input in its `input` property, which a logger prints. */
function webhookUrl(url: string): URL {
  try {
    return new URL(url);
  } catch {
    throw new TypeError('createWebhookSender: the url option is not a valid URL');
  }
}

/**
 * Builds a sender for one webhook. Its `post` sends `POST <url>?wait=true` once, follows no redirect, and resolves to a
 * {@link WebhookAnswer}; it never throws and never rejects. Retrying is the caller's. Throws a TypeError, which leaves the URL out,
 * when `url` does not parse.
 */
export function createWebhookSender(options: WebhookSenderOptions): { post(post: WebhookPost): Promise<WebhookAnswer> } {
  const doFetch = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const target = webhookUrl(options.url);
  target.searchParams.set('wait', 'true');
  return {
    async post(post) {
      if (typeof post.content !== 'string' || post.content.length === 0 || post.content.length > WEBHOOK_CONTENT_MAX) {
        return { outcome: 'failed', status: null, kind: 'refused' };
      }
      // One deadline for the whole exchange, the body's read included: the timer is cleared only once the answer is read,
      // so headers that arrive at once over a body that never ends still end within `timeoutMs`. The caller's signal joins it.
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const onCallerAbort = () => controller.abort();
      post.signal?.addEventListener('abort', onCallerAbort, { once: true });
      if (post.signal?.aborted) controller.abort();
      const noAnswer = (): WebhookAnswer => {
        try {
          options.logger?.warn('discord_webhook', { outcome: 'no_answer' });
        } catch {
          // A logger's failure is the host's to see; the answer stays the one the exchange came to.
        }
        return { outcome: 'failed', status: null, kind: 'no_answer' };
      };
      try {
        let response: Response;
        try {
          response = await doFetch(target.toString(), {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ content: post.content, allowed_mentions: { parse: [] } }),
            // No redirect is followed: a followed 301 or 302 turns the POST into a GET with no body, and a GET of the webhook's URL
            // answers the webhook object, whose id would read as a sent message. A 3xx answers `failed` with its status.
            redirect: 'manual',
            signal: controller.signal,
          });
        } catch {
          return noAnswer();
        }
        if (response.status === 429) {
          const afterMs = await retryAfterMs(response); // its text read swallows a rejection; the signal says whether the deadline cut it
          if (controller.signal.aborted) return noAnswer();
          return { outcome: 'retry', afterMs, status: 429 };
        }
        if (response.ok) {
          let body: { id?: unknown } | null = null;
          try { body = (await response.json()) as { id?: unknown }; } catch { body = null; }
          if (controller.signal.aborted) return noAnswer();
          if (body !== null && typeof body.id === 'string' && body.id !== '') return { outcome: 'sent', deliveryId: body.id };
          return { outcome: 'retry', afterMs: UNCONFIRMED_WAIT_MS, status: response.status };
        }
        // The body is not read: end the request, so an error body that never ends holds no connection past the answer.
        controller.abort();
        return { outcome: 'failed', status: response.status, kind: 'status' };
      } finally {
        clearTimeout(timer);
        post.signal?.removeEventListener('abort', onCallerAbort);
      }
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------------
// The webhook supplied on each call.

/** The webhook one call posts through. Its URL carries the webhook's token: it appears in no answer, no error and no log line. */
export interface WebhookCredentials {
  /**
   * `https://discord.com/api/webhooks/<id>/<token>`, with no query and no fragment. A URL on canary.discord.com, ptb.discord.com or
   * discordapp.com is taken too, and its requests go to discord.com.
   */
  readonly url: string;
}

/** How one call runs. Nothing here is a credential, and nothing a call builds outlives it. */
export interface WebhookCallOptions {
  /** The fetch to request with; `globalThis.fetch` by default. */
  readonly fetch?: typeof fetch;
  /** The deadline of each request the call makes, the body's read included: 5_000 by default. */
  readonly timeoutMs?: number;
  /** A caller's signal: an abort ends the request in flight. */
  readonly signal?: AbortSignal;
  /**
   * The Discord API's base address, which the webhook URL must sit under: `https://discord.com/api` by default. A URL on any other
   * origin or path is refused before any request. Tests point it at a stand-in; plain `http` is accepted only on the loopback address.
   */
  readonly apiBase?: string;
  /** Takes one line per post whose outcome is unknown, `discord_webhook` with `{ outcome, reason, status }`; a logger that throws changes no answer. */
  readonly logger?: { warn(message: string, fields?: Record<string, unknown>): void };
}

/** One plain-text post, sent with every mention suppressed. */
export interface WebhookTextPost {
  /** The message's text, 1 to {@link WEBHOOK_CONTENT_MAX} characters; anything else is refused before any request. */
  readonly content: string;
  /**
   * The channel the post is meant for. When the check finds the webhook posting to another channel, the post is refused before it is
   * made. The check and the post are two requests: a webhook moved between them posts in its new channel, and the `sent` answer's
   * `destination.channelId` names the channel the message is in.
   */
  readonly expectChannelId?: string;
}

/** Where a webhook posts, from Discord's answer to Get Webhook with Token. It holds no token. */
export interface WebhookDestination {
  readonly webhookId: string;
  readonly channelId: string;
  /** The server's id, or null when Discord names none. */
  readonly guildId: string | null;
  /** The webhook's default name, with the webhook's token taken out should it appear there, or null. */
  readonly name: string | null;
}

/**
 * Why nothing was posted. Before any request: `missing_url`, `invalid_url` (not a webhook URL under the API's base address, one with
 * a query, fragment or user part, or one whose token is under 16 characters, a URL cut short), `invalid_content`.
 * From Discord: `rejected` (a 4xx other than 429),
 * `rate_limited` (a 429), `redirected` (a 3xx, never followed). From the check: `not_a_webhook` (the answer is not this incoming webhook),
 * `destination_changed` (it posts to another channel than `expectChannelId`), `unverified` (the check had no answer, a 5xx, or a 2xx
 * whose body was cut or over 64 KiB).
 */
export type WebhookRefusalReason =
  | 'missing_url'
  | 'invalid_url'
  | 'invalid_content'
  | 'rejected'
  | 'rate_limited'
  | 'redirected'
  | 'not_a_webhook'
  | 'destination_changed'
  | 'unverified';

/** Nothing was posted, or Discord refused the post: posting the same text again makes no second message. */
export interface WebhookRefusal {
  readonly outcome: 'refused';
  /** `input` before any request, `check` at the destination check, `post` at the post. */
  readonly stage: 'input' | 'check' | 'post';
  readonly reason: WebhookRefusalReason;
  /** The HTTP status that refused, or null when no request answered. */
  readonly status: number | null;
  /** Discord's JSON error code (10015 for an unknown webhook, say), or null. */
  readonly code: number | null;
  /** Discord's own explanation, shortened, with the webhook's token taken out, or null. */
  readonly message: string | null;
  /** For `rate_limited`, how long to wait before the next request: the body's `retry_after`, else the `Retry-After` header, else 30 s. */
  readonly retryAfterMs: number | null;
}

/**
 * What {@link verifyWebhook} comes to. `unknown`: whether the webhook works is not known. `no_answer`: no status came back.
 * `unconfirmed`: a 2xx came back without a whole body (cut by the deadline or the caller's signal, or over 64 KiB). `server_error`: a 5xx.
 */
export type WebhookCheckResult =
  | { readonly outcome: 'confirmed'; readonly destination: WebhookDestination }
  | WebhookRefusal
  | { readonly outcome: 'unknown'; readonly reason: 'no_answer' | 'unconfirmed' | 'server_error'; readonly status: number | null };

/**
 * What {@link sendWebhookText} comes to. `sent`: Discord answered with the created message. `unknown`: the post went out and no message
 * came back, so the message may exist; `destination` says where it would be. `no_answer`: no status came back (the connection dropped,
 * or the deadline or the caller's signal ended the request first). `unconfirmed`: a 2xx came back without a whole message (a 204, a body
 * with no `id`, or a body the deadline or the caller's signal cut, or over 64 KiB). `server_error`: a 5xx. `misdirected`: a 421, which
 * is not sent again.
 */
export type WebhookSendResult =
  | { readonly outcome: 'sent'; readonly messageId: string; readonly destination: WebhookDestination }
  | WebhookRefusal
  | {
      readonly outcome: 'unknown';
      readonly reason: 'no_answer' | 'unconfirmed' | 'server_error' | 'misdirected';
      readonly status: number | null;
      readonly destination: WebhookDestination;
    };

/** The Discord API's base address ([API Reference](https://docs.discord.com/developers/reference)). */
const DEFAULT_API_BASE = 'https://discord.com/api';
const DISCORD_ORIGIN = 'https://discord.com';
/** Other Discord hosts a webhook URL may carry. Under Discord's own base address such a URL is taken, and requested at discord.com alone. */
const DISCORD_HOST_ALIASES = new Set(['canary.discord.com', 'ptb.discord.com', 'discordapp.com']);
/** A webhook's execute path under the API's base address: `/webhooks/<id>/<token>`, with or without an API version. */
const WEBHOOK_PATH = /^(?:\/v\d+)?\/webhooks\/(\d+)\/([A-Za-z0-9_-]+)$/;
/**
 * The fewest characters a token may have. A shorter one is a URL cut short, refused before any request: taking a token of a few
 * characters out of Discord's explanation would garble it ('Unknown W[redacted]bhook' for the token 'e').
 */
const TOKEN_MIN = 16;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
/** The most of a body read; a longer body reads as not arrived. Discord's message and error bodies are far smaller. */
const BODY_LIMIT_BYTES = 64 * 1_024;
const MESSAGE_MAX = 300;

interface ParsedWebhook {
  readonly target: URL;
  readonly webhookId: string;
  readonly token: string;
}

type Reply = { readonly answered: false } | { readonly answered: true; readonly status: number; readonly headers: Headers; readonly text: string | null };

/**
 * The webhook's URL taken apart, or why it is refused. The URL comes from `credentials` alone, never from an option, secret map or
 * environment variable, and must sit under the API's base address, so a URL a caller passes on cannot send a request anywhere else.
 * Under Discord's own base address, a URL on canary.discord.com, ptb.discord.com or discordapp.com is taken and requested at discord.com.
 */
function parseWebhook(credentials: unknown, apiBase: string | undefined): ParsedWebhook | 'missing_url' | 'invalid_url' {
  const raw = credentials !== null && typeof credentials === 'object' ? (credentials as { url?: unknown }).url : undefined;
  if (typeof raw !== 'string' || raw.trim() === '') return 'missing_url';
  let base: URL;
  let target: URL;
  try {
    base = new URL(apiBase ?? DEFAULT_API_BASE);
    target = new URL(raw);
  } catch {
    return 'invalid_url';
  }
  // The URL carries the token, so plain http goes nowhere but this machine. A query is refused: `thread_id` would post into a thread
  // and `wait=false` would drop the created message from the answer.
  const secure = base.protocol === 'https:' || (base.protocol === 'http:' && LOOPBACK_HOSTS.has(base.hostname));
  // Under Discord's base address, a URL on another Discord host is the same webhook: its requests go to discord.com, so the token
  // goes nowhere else.
  if (base.origin === DISCORD_ORIGIN && target.protocol === 'https:' && target.port === '' && DISCORD_HOST_ALIASES.has(target.hostname)) {
    target.hostname = 'discord.com';
  }
  if (!secure || target.origin !== base.origin) return 'invalid_url';
  if (target.username !== '' || target.password !== '' || target.search !== '' || target.hash !== '') return 'invalid_url';
  const prefix = base.pathname.replace(/\/+$/, '');
  if (!target.pathname.startsWith(`${prefix}/`)) return 'invalid_url';
  const path = WEBHOOK_PATH.exec(target.pathname.slice(prefix.length));
  if (!path || path[2].length < TOKEN_MIN) return 'invalid_url';
  return { target, webhookId: path[1], token: path[2] };
}

/** The body as text, or null when it does not arrive whole: cut by the deadline or the caller's signal, or over {@link BODY_LIMIT_BYTES}. */
async function readBody(response: Response): Promise<string | null> {
  if (response.body === null) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      const bytes = chunk.value as Uint8Array;
      size += bytes.byteLength;
      if (size > BODY_LIMIT_BYTES) return null;
      chunks.push(bytes);
    }
  } catch {
    return null;
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * A POST's init whose body can be sent once only. Node's fetch (undici) sends a request again on a new connection after a 421 when the
 * body's source is not null: lib/web/fetch/index.js, lines 1644 to 1673 in undici v6.29.2, which Node 22 bundles, and lines 1732 to
 * 1761 in v7.30.4, which Node 24 bundles (https://github.com/nodejs/undici/blob/v6.29.2/lib/web/fetch/index.js#L1644-L1673). A string
 * body is its own source (lib/web/fetch/body.js, lines 84 and 96 in v6.29.2), so one call could make two messages. A stream leaves the
 * source null (lines 206 to 221 there), so the 421 comes back to the caller. The length goes as `content-length`, which undici takes
 * for a stream body (lib/core/request.js, lines 453 to 460, and lib/dispatcher/client-h1.js, lines 1045 to 1049, in v6.29.2), so the
 * body is sent whole and not in chunks.
 */
function oneShotPost(json: string): RequestInit & { duplex: 'half' } {
  const bytes = new TextEncoder().encode(json);
  const body = new ReadableStream<Uint8Array>({
    start(stream) {
      stream.enqueue(bytes);
      stream.close();
    },
  });
  return { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': String(bytes.byteLength) }, body, duplex: 'half' };
}

/**
 * One request, made once and ended with the call: its own controller and deadline, no redirect followed, no retry. A POST's body is a
 * stream, sent once. A 3xx's body is not read. The controller is aborted once the answer is read, so a body left unread holds no
 * connection.
 */
async function exchange(target: URL, body: string | null, options: WebhookCallOptions): Promise<Reply> {
  const doFetch = options.fetch ?? globalThis.fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const onCallerAbort = () => controller.abort();
  options.signal?.addEventListener('abort', onCallerAbort, { once: true });
  if (options.signal?.aborted) controller.abort();
  try {
    let response: Response;
    try {
      response = await doFetch(target.toString(), {
        ...(body === null ? { method: 'GET' } : oneShotPost(body)),
        // A followed 301 or 302 turns the POST into a GET, and a GET of the webhook's URL answers the webhook object.
        redirect: 'manual',
        signal: controller.signal,
      });
    } catch {
      return { answered: false };
    }
    const redirect = response.status >= 300 && response.status < 400;
    return { answered: true, status: response.status, headers: response.headers, text: redirect ? null : await readBody(response) };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onCallerAbort);
    controller.abort();
  }
}

function parseObject(text: string | null): Record<string, unknown> | null {
  if (text === null || text === '') return null;
  try {
    const value: unknown = JSON.parse(text);
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

/** The text with every copy of the webhook's token replaced by `[redacted]`. */
function withoutToken(text: string, webhook: ParsedWebhook): string {
  return text.split(webhook.token).join('[redacted]');
}

/** Discord's explanation with the token taken out, control characters made spaces and the length capped; null when it gives none. */
function safeMessage(body: Record<string, unknown> | null, webhook: ParsedWebhook): string | null {
  const raw = body?.message;
  if (typeof raw !== 'string') return null;
  const text = withoutToken(raw, webhook).replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  if (text === '') return null;
  return text.length > MESSAGE_MAX ? `${text.slice(0, MESSAGE_MAX - 3)}...` : text;
}

function refusal(
  stage: WebhookRefusal['stage'],
  reason: WebhookRefusalReason,
  status: number | null = null,
  details: { code?: number | null; message?: string | null; retryAfterMs?: number | null } = {},
): WebhookRefusal {
  return { outcome: 'refused', stage, reason, status, code: details.code ?? null, message: details.message ?? null, retryAfterMs: details.retryAfterMs ?? null };
}

/** A 3xx, 4xx or 429 answer as the refusal it is, with Discord's code and explanation. */
function refusedBy(stage: 'check' | 'post', reply: Extract<Reply, { answered: true }>, webhook: ParsedWebhook): WebhookRefusal {
  if (reply.status >= 300 && reply.status < 400) return refusal(stage, 'redirected', reply.status);
  const body = parseObject(reply.text);
  const rawCode = body?.code;
  const code = typeof rawCode === 'number' && Number.isInteger(rawCode) ? rawCode : null;
  const message = safeMessage(body, webhook);
  if (reply.status !== 429) return refusal(stage, 'rejected', reply.status, { code, message });
  // Discord asks for a wait by the body's `retry_after` (seconds, a float) or the `Retry-After` header.
  let retryAfterMs = DEFAULT_429_WAIT_MS;
  const fromBody = body?.retry_after;
  const header = reply.headers.get('retry-after');
  const fromHeader = header === null || header.trim() === '' ? Number.NaN : Number(header);
  if (typeof fromBody === 'number' && Number.isFinite(fromBody) && fromBody >= 0) retryAfterMs = Math.round(fromBody * 1_000);
  else if (Number.isFinite(fromHeader) && fromHeader >= 0) retryAfterMs = Math.round(fromHeader * 1_000);
  return refusal(stage, 'rate_limited', reply.status, { code, message, retryAfterMs });
}

/** `GET <url>` (Get Webhook with Token): confirmed only for an incoming webhook (type 1) whose id is the URL's and that names its channel. */
async function checkDestination(webhook: ParsedWebhook, options: WebhookCallOptions): Promise<{ result: WebhookCheckResult; status: number | null }> {
  const reply = await exchange(webhook.target, null, options);
  if (!reply.answered) return { result: { outcome: 'unknown', reason: 'no_answer', status: null }, status: null };
  const { status } = reply;
  if (status >= 500) return { result: { outcome: 'unknown', reason: 'server_error', status }, status };
  if (status < 200 || status >= 300) return { result: refusedBy('check', reply, webhook), status };
  if (reply.text === null) return { result: { outcome: 'unknown', reason: 'unconfirmed', status }, status };
  const body = parseObject(reply.text);
  const channelId = nonEmptyString(body?.channel_id);
  if (body === null || body.id !== webhook.webhookId || body.type !== 1 || channelId === null) {
    return { result: refusal('check', 'not_a_webhook', status), status };
  }
  // Only these four fields are kept: the webhook object of an incoming webhook carries its token too. The name is a server member's
  // free text, so the token is taken out of it as well.
  const name = nonEmptyString(body.name);
  const destination: WebhookDestination = {
    webhookId: webhook.webhookId,
    channelId,
    guildId: nonEmptyString(body.guild_id),
    name: name === null ? null : withoutToken(name, webhook),
  };
  return { result: { outcome: 'confirmed', destination }, status };
}

/**
 * Checks where the webhook supplied on this call posts, and posts nothing: one `GET` of its URL (Get Webhook with Token). Resolves to
 * `confirmed` with its destination, `refused`, or `unknown`; never throws. The URL is read from `credentials` alone.
 */
export async function verifyWebhook(credentials: WebhookCredentials, callOptions?: WebhookCallOptions): Promise<WebhookCheckResult> {
  const options = callOptions ?? {};
  const webhook = parseWebhook(credentials, options.apiBase);
  if (typeof webhook === 'string') return refusal('input', webhook);
  return (await checkDestination(webhook, options)).result;
}

/**
 * Posts plain text through the webhook supplied on this call. It checks the destination first (one `GET`, as {@link verifyWebhook}),
 * then sends one `POST <url>?wait=true` with every mention suppressed, follows no redirect and never retries. Resolves to `sent` with the
 * created message's id and its destination, `refused` when nothing was posted or Discord refused, or `unknown` when the post went out and
 * no message came back; never throws. The URL is read from `credentials` alone: no option, secret map or environment variable.
 */
export async function sendWebhookText(
  credentials: WebhookCredentials,
  post: WebhookTextPost,
  callOptions?: WebhookCallOptions,
): Promise<WebhookSendResult> {
  const options = callOptions ?? {};
  const webhook = parseWebhook(credentials, options.apiBase);
  if (typeof webhook === 'string') return refusal('input', webhook);
  const content: unknown = post?.content;
  if (typeof content !== 'string' || content.length === 0 || content.length > WEBHOOK_CONTENT_MAX) return refusal('input', 'invalid_content');

  const checked = await checkDestination(webhook, options);
  if (checked.result.outcome === 'unknown') return refusal('check', 'unverified', checked.status);
  if (checked.result.outcome === 'refused') return checked.result;
  const { destination } = checked.result;
  if (post.expectChannelId !== undefined && post.expectChannelId !== destination.channelId) {
    return refusal('check', 'destination_changed', checked.status);
  }

  const notConfirmed = (reason: 'no_answer' | 'unconfirmed' | 'server_error' | 'misdirected', status: number | null): WebhookSendResult => {
    try {
      options.logger?.warn('discord_webhook', { outcome: 'unknown', reason, status });
    } catch {
      // A logger's failure is the host's to see; the answer stays the one the exchange came to.
    }
    return { outcome: 'unknown', reason, status, destination };
  };
  const target = new URL(webhook.target.toString());
  target.searchParams.set('wait', 'true');
  const reply = await exchange(target, JSON.stringify({ content, allowed_mentions: { parse: [] } }), options);
  if (!reply.answered) return notConfirmed('no_answer', null);
  if (reply.status >= 500) return notConfirmed('server_error', reply.status);
  // A 421 (Misdirected Request) came from a server that took the request for another host. The request is not sent again, and the
  // outcome is left unknown rather than called a refusal.
  if (reply.status === 421) return notConfirmed('misdirected', reply.status);
  if (reply.status >= 200 && reply.status < 300) {
    const message = parseObject(reply.text);
    const messageId = nonEmptyString(message?.id);
    if (messageId === null) return notConfirmed('unconfirmed', reply.status);
    return { outcome: 'sent', messageId, destination: { ...destination, channelId: nonEmptyString(message?.channel_id) ?? destination.channelId } };
  }
  return refusedBy('post', reply, webhook);
}

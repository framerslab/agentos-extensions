/**
 * @fileoverview Bluesky AT Protocol service layer.
 *
 * Wraps @atproto/api for post creation, engagement, search,
 * feed reading, following, and analytics on the Bluesky network.
 */

import * as diagnosticsChannel from 'node:diagnostics_channel';
import { debuglog } from 'node:util';
import {
  Agent, BskyAgent, ComAtprotoRepoCreateRecord, RichText, type AppBskyFeedPost, type AtpSessionData,
} from '@atproto/api';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface BlueskyConfig {
  /** Bluesky handle (e.g. "alice.bsky.social") */
  handle: string;
  /** App password (not your main password — generate via Settings > App Passwords) */
  appPassword: string;
  /** PDS service URL (defaults to https://bsky.social) */
  service?: string;
}

/** Image bytes to upload to the authenticated repository. */
export interface BlueskyBlob {
  data: Uint8Array;
  mimeType: string;
}

/** A gallery image with its approved description and original dimensions. */
export interface BlueskyImage extends BlueskyBlob {
  alt?: string;
  aspectRatio?: { width: number; height: number };
}

/** Link preview supplied by the caller. The service never fetches the URI. */
export interface BlueskyExternal {
  uri: string;
  title: string;
  description: string;
  thumb?: BlueskyBlob;
}

/** Options for an initialized service, including the existing reply and quote paths. */
export interface PostOptions {
  /** Post text (max 300 graphemes) */
  text: string;
  /** Images to attach (max 4) */
  images?: BlueskyImage[];
  /** Link card, exclusive with a gallery or quote. */
  external?: BlueskyExternal;
  /** Reply-to reference */
  replyTo?: { uri: string; cid: string };
  /** Quote-post reference */
  quote?: { uri: string; cid: string };
  /** Language tags (e.g. ["en"]) */
  langs?: string[];
}

/** A standalone post with final text, including any required disclosures. */
export type BlueskyPostInput = Pick<PostOptions, 'text' | 'images' | 'external' | 'langs'>;

/** Public identity returned by the sign-in server. */
export interface BlueskyIdentity {
  handle: string;
  did: string;
}

/** A refusal is definitive. An unknown outcome needs reconciliation before another attempt. */
export type BlueskyFailure = {
  status: 'refused' | 'unknown';
  code: string;
  httpStatus?: number;
  /** On HTTP 429, the server's ratelimit-reset value in UNIX seconds, when it sent one. */
  rateLimitReset?: number;
  message: string;
};

/** Result of checking credentials without creating a record. */
export type BlueskySignInResult = ({ status: 'confirmed' } & BlueskyIdentity) | BlueskyFailure;

/** Result of one standalone post attempt. */
export type BlueskyPostOutcome = ({ status: 'confirmed' } & BlueskyIdentity & PostResult) | BlueskyFailure;

/** Network and browser identifiers for a published post. */
export interface PostResult {
  /** AT URI (at://did:plc:.../app.bsky.feed.post/...) */
  uri: string;
  /** Content hash */
  cid: string;
  /** Human-readable Bluesky URL */
  url: string;
}

export interface PostView {
  uri: string;
  cid: string;
  text: string;
  authorHandle: string;
  authorDisplayName?: string;
  createdAt?: string;
  likeCount: number;
  repostCount: number;
  replyCount: number;
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

function validImage(image: BlueskyBlob): boolean {
  return image?.data instanceof Uint8Array && image.data.byteLength > 0 &&
    typeof image.mimeType === 'string' && /^image\/[a-z0-9.+-]+$/i.test(image.mimeType);
}

function postProblem(text: string, options: Omit<PostOptions, 'text'>): string | undefined {
  const { images, external, quote } = options;
  if (typeof text !== 'string' || Buffer.byteLength(text) > 3000 || new RichText({ text }).graphemeLength > 300) {
    return 'Post text must fit within 300 graphemes and 3000 UTF-8 bytes.';
  }
  if (external !== undefined) {
    if (images?.length || quote) return 'Choose a link card, pictures or a quote.';
    if (!external || typeof external.uri !== 'string' || !URL.canParse(external.uri) ||
        !/^https?:\/\//i.test(external.uri) || typeof external.title !== 'string' ||
        typeof external.description !== 'string' || (external.thumb !== undefined && !validImage(external.thumb))) {
      return 'Supply a link card with an HTTP(S) URI, title, description and optional image.';
    }
  }
  if (images !== undefined) {
    if (!Array.isArray(images) || images.length > 4) return 'Supply at most four pictures.';
    if (images.length && quote) return 'Choose pictures or a quote.';
    for (const image of images) {
      if (!validImage(image) || (image.alt !== undefined && typeof image.alt !== 'string')) {
        return 'Supply image bytes, an image MIME type and optional alt text.';
      }
      const ratio = image.aspectRatio;
      if (ratio !== undefined && (!ratio || !Number.isSafeInteger(ratio.width) || ratio.width < 1 ||
          !Number.isSafeInteger(ratio.height) || ratio.height < 1)) {
        return 'Image width and height must be positive integers.';
      }
    }
  }
}

// Only known protocol names can cross the service boundary. Even a short,
// printable message or an arbitrary error name can contain credentials.
const publicErrors = [
  'AccountDeactivated', 'AccountTakedown', 'AuthenticationRequired', 'AuthFactorTokenRequired',
  'InvalidIdentifier', 'InvalidPassword', 'InvalidToken', 'ExpiredToken', 'Forbidden',
  'InvalidRequest', 'InvalidRecord', 'InvalidSwap', 'InvalidBlob', 'BlobTooLarge',
  'PayloadTooLarge', 'UnsupportedMediaType', 'RateLimitExceeded', 'InternalServerError',
  'UpstreamFailure', 'UpstreamTimeout', 'NotEnoughResources', 'Unavailable', 'MisdirectedRequest',
];

// The SDK's XRPCError, the class its clients throw and pass through unchanged.
// A generated subclass leads to the exact class the installed SDK uses.
const XRPCError = Object.getPrototypeOf(ComAtprotoRepoCreateRecord.InvalidSwapError) as new (
  status: number, error?: string, message?: string, headers?: Record<string, string>, options?: ErrorOptions,
) => Error & { status: number; error?: string; headers?: Record<string, string>; success: false };

/**
 * Safe failure for callers of the initialized service. It is the SDK's XRPCError,
 * so `status`, `error` and `headers` keep their SDK meaning: the HTTP status as
 * the SDK reports it, the protocol error name and the response headers, with
 * any header that carries a credential removed. A local refusal has status 1
 * (Unknown), or 400 for an invalid post, and its code as `error`.
 */
export class BlueskyPostError extends XRPCError {
  /** `refused`, or `unknown` when the post may exist. */
  readonly outcome: BlueskyFailure['status'];
  readonly code: string;
  readonly httpStatus?: number;
  readonly rateLimitReset?: number;

  constructor(failure: BlueskyFailure, response?: { error?: string; headers?: Record<string, string> }) {
    super(
      failure.httpStatus ?? (failure.code === 'InvalidPost' ? 400 : 1),
      response?.error ?? (failure.httpStatus === undefined ? failure.code : undefined),
      failure.message,
      response?.headers,
    );
    this.outcome = failure.status;
    this.code = failure.code;
    this.httpStatus = failure.httpStatus;
    if (failure.rateLimitReset !== undefined) this.rateLimitReset = failure.rateLimitReset;
  }

  toFailure(): BlueskyFailure {
    return {
      status: this.outcome, code: this.code, message: this.message,
      ...(this.httpStatus !== undefined && { httpStatus: this.httpStatus }),
      ...(this.rateLimitReset !== undefined && { rateLimitReset: this.rateLimitReset }),
    };
  }
}

// Recognised explanations from the server. The caller receives the fixed
// wording on the right, never the server's text.
const explanations: Array<[RegExp, string]> = [
  [/too large|exceeds?\b.{0,40}\b(size|limit)|maximum size/i, 'The upload exceeds the server size limit.'],
  [/(unsupported|not (allowed|supported|accepted)|invalid)\b.{0,24}\b(mime|media|content|file|image) ?type/i,
    'The server does not accept this file type.'],
  [/rate ?limit/i, 'Bluesky rate limited the request.'],
  [/longer than|too long|more than \d+ graphemes/i, 'The text or a description is longer than the server allows.'],
  [/(invalid|incorrect) (identifier|handle|username) or password/i, 'Check the handle and app password.'],
];

const unconfirmedMessage = 'Bluesky did not confirm the post. Check its delivery before posting again.';

// Headers that carry credentials by design, dropped from every error.
const credentialHeaders = new Set([
  'authorization', 'proxy-authorization', 'cookie', 'set-cookie', 'www-authenticate', 'proxy-authenticate',
]);

function safeHeaders(headers: unknown, credentials: string[]): Record<string, string> | undefined {
  if (!headers || typeof headers !== 'object') return undefined;
  const kept: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (typeof value === 'string' && !credentialHeaders.has(name.toLowerCase()) &&
        !containsCredential(name + ': ' + value, credentials)) {
      kept[name] = value;
    }
  }
  return kept;
}

function postError(error: unknown, credentials: string[], sent = false, responseStatus?: number): BlueskyPostError {
  if (error instanceof BlueskyPostError) return error;
  // A local refusal raised inside a request handler can arrive wrapped.
  const cause = (error as { cause?: unknown } | undefined)?.cause;
  if (!sent && cause instanceof BlueskyPostError) return cause;
  const remote = (error ?? {}) as { error?: unknown; status?: unknown; message?: unknown; headers?: unknown };
  // The SDK reports unlisted 4xx codes as 400, so prefer the raw status when known.
  const status = responseStatus ?? (sent ? undefined : remote.status);
  const httpStatus = typeof status === 'number' && Number.isInteger(status) && status >= 400 && status < 600
    ? status : undefined;
  const code = (httpStatus && publicErrors.find(name => name === remote.error)) || 'RequestFailed';
  const refused = !sent || (httpStatus !== undefined && httpStatus < 500 &&
    httpStatus !== 408 && httpStatus !== 421 && code !== 'ExpiredToken');
  const said = httpStatus !== undefined && typeof remote.message === 'string' ? remote.message.slice(0, 500) : '';
  let message = 'Bluesky declined the request or it could not be submitted.';
  if (!refused) message = unconfirmedMessage;
  else if (said && explanations.some(([pattern]) => pattern.test(said))) {
    message = explanations.find(([pattern]) => pattern.test(said))![1];
  } else if (httpStatus === 413) message = 'The upload exceeds the server size limit.';
  else if (httpStatus === 401) message = 'Check the handle and app password.';
  else if (httpStatus === 429) message = 'Bluesky rate limited the request.';
  // Only a plain number of seconds crosses the boundary, never other header text.
  const reset = httpStatus === 429 ? (remote.headers as Record<string, unknown> | undefined)?.['ratelimit-reset'] : undefined;
  const rateLimitReset = typeof reset === 'string' && /^\d{1,12}$/.test(reset) ? Number(reset) : undefined;
  return new BlueskyPostError({
    status: refused ? 'refused' : 'unknown',
    code,
    ...(httpStatus !== undefined && { httpStatus }),
    ...(rateLimitReset !== undefined && { rateLimitReset }),
    message,
  }, httpStatus === undefined ? undefined : {
    error: code === 'RequestFailed' ? undefined : code,
    headers: safeHeaders(remote.headers, credentials),
  });
}

const compact = (s: string) => s.normalize('NFKC').replace(/[^a-z0-9]/gi, '').toLowerCase();

// Identifiers, host names and headers can contain punctuation, but no
// credential belongs in them, in full or as any run of eight of its letters and
// digits. Letters that also occur in the configured identifier are public, since
// the caller supplied them, so a password that shares them is not refused.
function containsCredential(value: string, credentials: Iterable<string>, identifier = ''): boolean {
  const normalized = compact(value);
  const known = compact(identifier);
  const found = (key: string) => normalized.includes(key) && !known.includes(key);
  for (const secret of credentials) {
    const trimmed = secret.trim();
    if (!trimmed) continue;
    const bytes = Buffer.from(trimmed);
    const whole = [trimmed, bytes.toString('base64url'), bytes.toString('hex')].some(candidate => {
      const key = compact(candidate);
      return key ? found(key) : value.includes(candidate);
    });
    if (whole) return true;
    const key = compact(trimmed);
    for (let i = 0; i + 8 <= key.length; i++) {
      if (found(key.slice(i, i + 8))) return true;
    }
  }
  return false;
}

function expiresSoon(token: string): boolean {
  // The unsigned expiry is only a hint to refresh. It never authenticates a user.
  try {
    const payload = token.split('.')[1];
    if (!payload) return false;
    const { exp } = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return typeof exp === 'number' && exp * 1000 <= Date.now() + 30_000;
  } catch {
    return false;
  }
}

// Plain HTTP is accepted only for a server on this machine.
const loopback = (host: string) => host === 'localhost' || host === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(host);

/** Refuse a server address that is not HTTPS or loopback HTTP, or that carries a user name or password. */
function requireSecureServer(url: URL): void {
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback(url.hostname))) ||
      url.username || url.password) {
    throw unsafeServer();
  }
}

// With these NODE_DEBUG sections Node prints request targets. Subscribers to
// these channels receive each request, its host and its headers:
// https://github.com/nodejs/undici/blob/v6.21.2/lib/core/diagnostics.js
const tracedSections = ['http', 'https', 'http2', 'net', 'tls', 'fetch', 'undici', 'websocket'];
const requestChannels = [
  'undici:client:beforeConnect', 'undici:client:connected', 'undici:client:connectError',
  'undici:client:sendHeaders', 'undici:request:create', 'undici:request:bodySent',
  'undici:request:headers', 'undici:request:trailers', 'undici:request:error',
  'undici:request:bodyChunkSent', 'undici:request:bodyChunkReceived', 'undici:proxy:connected',
  'undici:websocket:open', 'undici:websocket:close', 'undici:websocket:socket_error',
  'undici:websocket:ping', 'undici:websocket:pong',
];

// Sign-in checks, per-call posts and every post write refuse while any of these
// is active. A channel subscriber, such as OpenTelemetry's undici instrumentation,
// counts: it receives each request's target and headers.
function requestsTraced(): boolean {
  return /http|net|tls|fetch|undici|websocket|\*/i.test(process.env.NODE_DEBUG ?? '') ||
    tracedSections.some(section => debuglog(section).enabled) ||
    requestChannels.some(name => diagnosticsChannel.hasSubscribers(name));
}

// Subscribers to these receive request and response bodies, which carry the app
// password and the session tokens at sign-in. initialize() refuses while either has one.
const bodyChannels = ['undici:request:bodyChunkSent', 'undici:request:bodyChunkReceived'];
const bodiesTraced = (): boolean => bodyChannels.some(name => diagnosticsChannel.hasSubscribers(name));

const tracingRefusal = (): BlueskyPostError => new BlueskyPostError({
  status: 'refused', code: 'DiagnosticsEnabled',
  message: 'Turn off Node network diagnostics (NODE_DEBUG and undici channel subscribers) before sending.',
});

const unsafeServer = (): BlueskyPostError => new BlueskyPostError({
  status: 'refused', code: 'UnsafeServer', message: 'The server address is not safe to contact.',
});

const superseded = (): BlueskyPostError => new BlueskyPostError({
  status: 'refused', code: 'Superseded', message: 'A later initialize() or shutdown() replaced this sign-in.',
});

const identityMismatch = (): BlueskyPostError => new BlueskyPostError({
  status: 'refused', code: 'IdentityMismatch', message: 'The active identity could not be verified.',
});

// Bearer tokens are visible ASCII. An empty or blank token is a malformed sign-in.
const validToken = (value: unknown): value is string => typeof value === 'string' && /^[\x21-\x7e]+$/.test(value);

// A post record key is a TID (https://atproto.com/specs/tid).
const tidPattern = /^[234567abcdefghij][234567abcdefghijklmnopqrstuvwxyz]{12}$/;

// A record CID is CIDv1, dag-cbor (0x71), sha-256 (0x12, 32 bytes), in base32
// with the b prefix (https://atproto.com/specs/data-model). Blobs use raw (0x55).
function isRecordCid(cid: unknown): cid is string {
  if (typeof cid !== 'string' || !/^b[a-z2-7]{58}$/.test(cid)) return false;
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
  const bytes: number[] = [];
  let bits = 0;
  let value = 0;
  for (const char of cid.slice(1)) {
    value = ((value << 5) | alphabet.indexOf(char)) & 0x1fff;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >> bits) & 0xff);
    }
  }
  return bytes.length === 36 && bytes[0] === 0x01 && bytes[1] === 0x71 && bytes[2] === 0x12 &&
    bytes[3] === 0x20 && (value & ((1 << bits) - 1)) === 0;
}

type EmbedOptions = Omit<PostOptions, 'text'>;

// Copy before sign-in or facet detection yields control, including Buffer views.
function snapshot(text: string, options: EmbedOptions): EmbedOptions {
  const problem = postProblem(text, options);
  if (problem) throw new BlueskyPostError({ status: 'refused', code: 'InvalidPost', message: problem });
  const { external, images, langs, quote, replyTo } = options;
  const copyBlob = ({ data, mimeType }: BlueskyBlob) => ({ data: new Uint8Array(data), mimeType });
  return {
    external: external && {
      uri: external.uri, title: external.title, description: external.description,
      thumb: external.thumb && copyBlob(external.thumb),
    },
    images: images?.map(image => ({
      ...copyBlob(image), alt: image.alt,
      aspectRatio: image.aspectRatio && { width: image.aspectRatio.width, height: image.aspectRatio.height },
    })),
    langs: langs && [...langs],
    quote: quote && { uri: quote.uri, cid: quote.cid },
    replyTo: replyTo && { uri: replyTo.uri, cid: replyTo.cid },
  };
}

/** Bluesky operations with either an explicitly initialized or a single-call session. */
export class BlueskyService {
  private agent: BskyAgent | null = null;
  private config: BlueskyConfig;
  private running = false;
  /** The account signed in by initialize(). Every post must come from it. */
  private boundDid: string | undefined;
  /** Every token any session of this service has held, for the output filter. */
  private readonly tokens = new Set<string>();
  /** A single-call session for posting or a sign-in check refuses under request diagnostics. */
  private forPosting = false;
  /** Raised by every initialize() and shutdown(). Only the current sign-in may change state. */
  private generation = 0;
  /** A failed refresh answer, kept because the SDK drops it. */
  private refreshFailure: BlueskyPostError | undefined;

  constructor(config: BlueskyConfig) {
    this.config = {
      ...config,
      service: config.service ?? 'https://bsky.social',
    };
  }

  /** Verify the supplied handle and app password without reading a profile or posting. */
  static checkSignIn(credentials: BlueskyConfig): Promise<BlueskySignInResult> {
    return BlueskyService.withSession(credentials, async (_service, identity) => identity);
  }

  /** Publish one standalone post, without using or changing any existing session. */
  static async createPostWithCredentials(
    credentials: BlueskyConfig,
    post: BlueskyPostInput,
  ): Promise<BlueskyPostOutcome> {
    if (!post || typeof post !== 'object' || 'replyTo' in post || 'quote' in post) {
      return { status: 'refused', code: 'InvalidPost', message: 'Supply a standalone post.' };
    }
    try {
      const { text, images, external, langs } = post;
      const options = snapshot(text, { images, external, langs });
      return await BlueskyService.withSession(credentials, async service => {
        // Report the identity of the session that wrote the post.
        const { post: result, identity } = await service.publish(text, options);
        return { ...identity, ...result };
      });
    } catch (error) {
      return postError(error, []).toFailure();
    }
  }

  private static async withSession<T extends BlueskyIdentity>(
    credentials: BlueskyConfig,
    perform: (service: BlueskyService, identity: BlueskyIdentity) => Promise<T>,
  ): Promise<({ status: 'confirmed' } & T) | BlueskyFailure> {
    if (typeof credentials?.handle !== 'string' || !credentials.handle.trim() ||
        typeof credentials.appPassword !== 'string' || !credentials.appPassword.trim()) {
      return { status: 'refused', code: 'MissingCredentials', message: 'Supply a handle and app password.' };
    }

    const service = new BlueskyService(credentials);
    service.forPosting = true;
    try {
      // initialize() checks the identity, the server address and request tracing.
      await service.initialize();
      const { did, handle } = service.requireAgent().session!;
      const result = await perform(service, { did, handle });
      return { status: 'confirmed', ...result };
    } catch (error) {
      return postError(error, service.credentials()).toFailure();
    } finally {
      // A cleanup failure cannot change the outcome of a completed write.
      await service.close();
    }
  }

  private remember(session: AtpSessionData | undefined): void {
    for (const token of [session?.accessJwt, session?.refreshJwt]) {
      if (typeof token === 'string' && token.trim()) this.tokens.add(token);
    }
  }

  private credentials(): string[] {
    return [this.config.appPassword, ...this.tokens];
  }

  private validIdentity(session: AtpSessionData | undefined): session is AtpSessionData {
    if (!session) return false;
    const { accessJwt, refreshJwt, active, handle, did } = session;
    return validToken(accessJwt) && validToken(refreshJwt) && active !== false &&
      typeof handle === 'string' && /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(handle) &&
      typeof did === 'string' && /^did:[a-z]+:[a-z0-9._:-]+$/i.test(did) &&
      this.matchesIdentifier(session) && !containsCredential(handle + '/' + did, this.credentials(), this.config.handle);
  }

  /**
   * The configured identifier is a handle, a DID or an email address. A server
   * may leave the email out of the session. The sign-in then binds to the DID it
   * returns, and every later session must keep that DID.
   */
  private matchesIdentifier({ handle, did, email }: AtpSessionData): boolean {
    const id = this.config.handle.trim().toLowerCase();
    if (handle.toLowerCase() === id || did === this.config.handle.trim()) return true;
    // An email address has one @ with a local part and a dotted domain. Split
    // rather than match a pattern, so a long identifier cannot slow the check.
    const parts = id.split('@');
    const isEmail = parts.length === 2 && parts.every(part => part.length > 0 && !/\s/.test(part)) &&
      parts[1].includes('.');
    return isEmail && (email === undefined || (typeof email === 'string' && email.toLowerCase() === id));
  }

  /** Refuse an unsafe server, and a posting request that diagnostics could record. */
  private guard(url: URL, posting: boolean): void {
    requireSecureServer(url);
    if (posting && requestsTraced()) throw tracingRefusal();
    if (containsCredential(url.hostname, this.credentials(), this.config.handle)) throw unsafeServer();
  }

  /** Check the session against the configured account and the servers it will contact. */
  private checkSession(agent: BskyAgent): AtpSessionData {
    const session = agent.session;
    this.remember(session);
    if (!this.validIdentity(session) || (this.boundDid !== undefined && session.did !== this.boundDid)) {
      throw identityMismatch();
    }
    for (const url of [agent.serviceUrl, agent.dispatchUrl]) {
      requireSecureServer(url);
      if (containsCredential(url.hostname, this.credentials(), this.config.handle)) throw unsafeServer();
    }
    return session;
  }

  /** Authenticate the service with the configured handle and app password. */
  async initialize(): Promise<void> {
    // Take this attempt's generation before any await, so a shutdown() or
    // initialize() called in the same turn always supersedes it.
    const attempt = ++this.generation;
    this.agent = null;
    this.boundDid = undefined;
    this.running = false;
    let agent: BskyAgent | undefined;
    let loginStatus: number | undefined;
    try {
      if (this.forPosting ? requestsTraced() : bodiesTraced()) throw tracingRefusal();
      const service = new URL(this.config.service!);
      requireSecureServer(service);
      if (containsCredential(service.hostname, [this.config.appPassword], this.config.handle)) throw unsafeServer();
      const signIn: BskyAgent = new BskyAgent({
        service: this.config.service!,
        // Record every token as the SDK receives it, including refreshed ones.
        persistSession: (_event, session) => this.remember(session),
        fetch: async (input, init) => {
          // Check the address before Request can copy it into an error message.
          const url = new URL(input instanceof Request ? input.url : String(input));
          this.guard(url, this.forPosting);
          const request = new Request(input instanceof Request ? input : url, {
            ...init, redirect: 'error', signal: AbortSignal.timeout(30_000),
          });
          // deleteSession requires the refresh token on the original sign-in server.
          if (url.pathname === '/xrpc/com.atproto.server.deleteSession') {
            const refresh = signIn.session?.refreshJwt;
            if (!refresh || url.origin !== signIn.serviceUrl.origin) {
              throw new Error('Invalid session cleanup destination.');
            }
            request.headers.set('authorization', `Bearer ${refresh}`);
          }
          const response = await fetch(request);
          // The SDK reports unlisted 4xx codes as 400, so keep the sign-in status.
          if (url.pathname === '/xrpc/com.atproto.server.createSession') loginStatus = response.status;
          if (url.pathname === '/xrpc/com.atproto.server.refreshSession') {
            const body = await response.clone().json().catch(() => undefined) as
              (Partial<AtpSessionData> & { error?: unknown; message?: unknown }) | undefined;
            this.remember(body as AtpSessionData | undefined);
            if (!response.ok) {
              // The SDK ignores a failed refresh, so keep its answer for the post that asked for it.
              this.refreshFailure = postError({
                status: response.status, error: body?.error, message: body?.message,
                headers: Object.fromEntries(response.headers),
              }, this.credentials(), false, response.status);
            }
          }
          return response;
        },
      });
      agent = signIn;
      await agent.login({ identifier: this.config.handle, password: this.config.appPassword });
      // A later initialize() or shutdown() owns the service state now.
      if (attempt !== this.generation) throw superseded();
      this.boundDid = this.checkSession(agent).did;
      this.agent = agent;
      this.running = true;
    } catch (error) {
      // Close a session the checks refused. Cleanup cannot change the refusal.
      if (agent) await this.revoke(agent);
      if (attempt === this.generation) await this.shutdown();
      throw postError(error, this.credentials(), false, loginStatus);
    }
  }

  /**
   * Revoke a session on its sign-in server. While request diagnostics are on,
   * the request would show the refresh token to them, so the session is only
   * dropped here and its tokens are discarded with the agent.
   */
  private async revoke(agent: BskyAgent): Promise<void> {
    if (!agent.session || requestsTraced()) return;
    await Promise.resolve().then(() => agent.logout()).catch(() => {});
  }

  /** Revoke the session on its sign-in server and clear local state. */
  private async close(): Promise<void> {
    const agent = this.agent;
    if (agent) await this.revoke(agent);
    await this.shutdown();
  }

  async shutdown(): Promise<void> {
    this.generation++;
    this.agent = null;
    this.boundDid = undefined;
    this.running = false;
  }

  get isRunning(): boolean {
    return this.running;
  }

  get handle(): string {
    return this.config.handle;
  }

  // ── Posting ──────────────────────────────────────────────────────────────

  /**
   * Create a post with rich-text facet detection (mentions, links, hashtags).
   * Attach a link card, up to four images or a quote. Existing replies are supported.
   */
  async createPost(text: string, options?: Omit<PostOptions, 'text'>): Promise<PostResult> {
    try {
      return (await this.publish(text, snapshot(text, options ?? {}))).post;
    } catch (error) {
      throw postError(error, this.credentials());
    }
  }

  /** Reply with distinct parent and root references using the same write path. */
  async reply(
    parentUri: string,
    parentCid: string,
    rootUri: string,
    rootCid: string,
    text: string,
  ): Promise<PostResult> {
    try {
      return (await this.publish(text, snapshot(text, {
        replyTo: { uri: parentUri, cid: parentCid },
      }), { uri: rootUri, cid: rootCid })).post;
    } catch (error) {
      throw postError(error, this.credentials());
    }
  }

  private async publish(
    text: string,
    options: EmbedOptions,
    root = options.replyTo,
  ): Promise<{ post: PostResult; identity: BlueskyIdentity }> {
    if (requestsTraced()) throw tracingRefusal();
    const agent = this.requireAgent();

    // The only refresh happens here, before any upload or write. After this
    // point the call holds one token and a token error ends the call.
    if (agent.session && expiresSoon(agent.session.accessJwt)) {
      this.refreshFailure = undefined;
      try {
        await agent.sessionManager.refreshSession();
      } catch (error) {
        if (this.refreshFailure) throw this.refreshFailure;
        const refreshErr = error as { error?: unknown; message?: unknown } | undefined;
        if (refreshErr?.error === 'InvalidDID' || refreshErr?.message === 'InvalidDID') {
          throw identityMismatch();
        }
        throw error;
      }
      if (this.refreshFailure) throw this.refreshFailure;
    }
    const session = { ...this.checkSession(agent) };
    if (expiresSoon(session.accessJwt)) {
      throw new BlueskyPostError({ status: 'refused', code: 'InvalidToken', message: 'Sign in again before posting.' });
    }
    const dispatch = new URL(agent.dispatchUrl);

    // This client uses the SDK's lexicon encoding without its credential
    // session, so it can neither refresh nor replay. It sends facet lookups,
    // uploads and then exactly one create, all with the token checked above.
    // Agent({ did, fetchHandler }) needs @atproto/api 0.13.4 or later, the
    // package.json floor. Earlier versions ignore the identity and refuse to post:
    // https://github.com/bluesky-social/atproto/blob/main/packages/api/CHANGELOG.md#0134
    let sent = false;
    let replyStatus: number | undefined;
    let uploadStatus: number | undefined;
    let reply: { status: number; text: string } | undefined;
    // Node fetch replays a request on HTTP 421 when it can reuse the body bytes.
    // A stream can be read once, so each upload and the create go out once.
    const oneShot = (url: URL, method: string, payload: RequestInit['body']) => {
      const body = new Request(url, { method, body: payload }).body;
      if (!body) throw new Error('Invalid request body.');
      return { method, body, duplex: 'half' as const };
    };
    const writer = new Agent({
      did: session.did,
      fetchHandler: async (path, init) => {
        const url = new URL(path, dispatch);
        this.guard(url, true);
        if (sent) throw new Error('No request may follow the create.');
        const method = (init?.method ?? 'GET').toUpperCase();
        const headers = new Headers(init?.headers);
        headers.delete('authorization');
        const common = { headers, redirect: 'error' as const, signal: AbortSignal.timeout(30_000) };
        if (method === 'GET' && url.pathname === '/xrpc/com.atproto.identity.resolveHandle') {
          return fetch(url, { ...common, method });
        }
        const payload = init?.body;
        if (method !== 'POST' || payload === undefined || payload === null) throw new Error('Invalid request.');
        headers.set('authorization', `Bearer ${session.accessJwt}`);
        if (url.pathname === '/xrpc/com.atproto.repo.uploadBlob') {
          uploadStatus = undefined;
          const response = await fetch(url, { ...common, ...oneShot(url, method, payload) });
          uploadStatus = response.status;
          return response;
        }
        if (url.pathname !== '/xrpc/com.atproto.repo.createRecord') throw new Error('Invalid request.');
        const once = { ...common, ...oneShot(url, method, payload) };
        sent = true;
        const response = await fetch(url, once);
        // Only a complete reply counts. One cut off after its status stays unknown.
        const content = await response.text();
        replyStatus = response.status;
        reply = { status: response.status, text: content };
        const empty = [204, 205, 304].includes(response.status);
        return new Response(empty ? null : content, { status: response.status, headers: response.headers });
      },
    });

    // Detect facets only after checking the exact text that will be sent.
    const rt = new RichText({ text });
    await rt.detectFacets(writer);

    // Build the record
    const record: AppBskyFeedPost.Record = {
      $type: 'app.bsky.feed.post',
      text: rt.text,
      facets: rt.facets,
      createdAt: new Date().toISOString(),
    };

    const upload = async ({ data, mimeType }: BlueskyBlob) => {
      try {
        return (await writer.uploadBlob(data, { encoding: mimeType })).data.blob;
      } catch (error) {
        throw postError(error, this.credentials(), false, uploadStatus);
      }
    };

    if (options.external) {
      const { uri, title, description, thumb } = options.external;
      record.embed = {
        $type: 'app.bsky.embed.external',
        external: { uri, title, description, ...(thumb && { thumb: await upload(thumb) }) },
      };
    } else if (options.images?.length) {
      const images = [];
      for (const image of options.images) {
        const { alt = '', aspectRatio } = image;
        images.push({
          alt,
          image: await upload(image),
          ...(aspectRatio && { aspectRatio: { width: aspectRatio.width, height: aspectRatio.height } }),
        });
      }
      record.embed = { $type: 'app.bsky.embed.images', images };
    } else if (options.quote) {
      record.embed = {
        $type: 'app.bsky.embed.record',
        record: { uri: options.quote.uri, cid: options.quote.cid },
      };
    }

    if (options.replyTo && root) {
      record.reply = { root, parent: options.replyTo };
    }
    if (options.langs?.length) record.langs = options.langs;

    try {
      await writer.post(record);
    } catch (error) {
      throw postError(error, this.credentials(), sent, replyStatus);
    }
    const { did, handle } = session;
    return { post: this.confirm(reply, session), identity: { did, handle } };
  }

  /** Confirm only HTTP 200 with a well-formed body naming a post in the signed-in repository. */
  private confirm(reply: { status: number; text: string } | undefined, session: AtpSessionData): PostResult {
    let body: unknown;
    try {
      body = reply?.status === 200 ? JSON.parse(reply.text) : undefined;
    } catch {
      body = undefined;
    }
    const { uri, cid } = (body ?? {}) as { uri?: unknown; cid?: unknown };
    const prefix = `at://${session.did}/app.bsky.feed.post/`;
    const key = typeof uri === 'string' && uri.startsWith(prefix) ? uri.slice(prefix.length) : '';
    if (!body || typeof body !== 'object' || Array.isArray(body) || 'error' in body ||
        typeof uri !== 'string' || !tidPattern.test(key) || !isRecordCid(cid) ||
        containsCredential(uri + '/' + cid, this.credentials(), this.config.handle)) {
      throw new BlueskyPostError({ status: 'unknown', code: 'Unconfirmed', message: unconfirmedMessage });
    }
    // A server without a valid handle for the account sends handle.invalid
    // (https://atproto.com/specs/handle). The profile link then uses the DID.
    const author = session.handle.toLowerCase() === 'handle.invalid' ? session.did : session.handle;
    return { uri, cid, url: this.buildPostUrl(author, key) };
  }

  // ── Engagement ───────────────────────────────────────────────────────────

  /** Like a post. Returns the like record URI (needed for unlike). */
  async like(uri: string, cid: string): Promise<{ uri: string }> {
    const agent = this.requireAgent();
    const result = await agent.like(uri, cid);
    return { uri: result.uri };
  }

  /** Remove a like by its record URI. */
  async unlike(likeUri: string): Promise<void> {
    const agent = this.requireAgent();
    await agent.deleteLike(likeUri);
  }

  /** Repost a post. Returns the repost record URI (needed for unrepost). */
  async repost(uri: string, cid: string): Promise<{ uri: string }> {
    const agent = this.requireAgent();
    const result = await agent.repost(uri, cid);
    return { uri: result.uri };
  }

  /** Remove a repost by its record URI. */
  async unrepost(repostUri: string): Promise<void> {
    const agent = this.requireAgent();
    await agent.deleteRepost(repostUri);
  }

  // ── Search ───────────────────────────────────────────────────────────────

  /** Search posts by query string. */
  async searchPosts(query: string, limit: number = 25): Promise<PostView[]> {
    const agent = this.requireAgent();
    const result = await agent.app.bsky.feed.searchPosts({
      q: query,
      limit: Math.min(limit, 100),
    });

    return (result.data.posts ?? []).map((p: any) => this.mapPostView(p));
  }

  /** Search for actors (users) by query string. */
  async searchActors(query: string, limit: number = 25): Promise<Array<{ did: string; handle: string; displayName?: string; description?: string }>> {
    const agent = this.requireAgent();
    const result = await agent.searchActors({
      term: query,
      limit: Math.min(limit, 100),
    });

    return (result.data.actors ?? []).map((a: any) => ({
      did: a.did,
      handle: a.handle,
      displayName: a.displayName,
      description: a.description,
    }));
  }

  // ── Feeds ────────────────────────────────────────────────────────────────

  /** Get the authenticated user's timeline. */
  async getTimeline(limit: number = 50, cursor?: string): Promise<{ posts: PostView[]; cursor?: string }> {
    const agent = this.requireAgent();
    const result = await agent.getTimeline({
      limit: Math.min(limit, 100),
      cursor,
    });

    const posts = (result.data.feed ?? []).map((item: any) => this.mapPostView(item.post));
    return { posts, cursor: result.data.cursor };
  }

  /** Get a specific author's feed. */
  async getAuthorFeed(handle: string, limit: number = 50): Promise<PostView[]> {
    const agent = this.requireAgent();
    const result = await agent.getAuthorFeed({
      actor: handle,
      limit: Math.min(limit, 100),
    });

    return (result.data.feed ?? []).map((item: any) => this.mapPostView(item.post));
  }

  // ── Following ────────────────────────────────────────────────────────────

  /** Follow a user by DID. Returns the follow record URI (needed for unfollow). */
  async follow(did: string): Promise<{ uri: string }> {
    const agent = this.requireAgent();
    const result = await agent.follow(did);
    return { uri: result.uri };
  }

  /** Unfollow a user by removing the follow record URI. */
  async unfollow(followUri: string): Promise<void> {
    const agent = this.requireAgent();
    await agent.deleteFollow(followUri);
  }

  // ── Profile ──────────────────────────────────────────────────────────────

  /** Get a user's profile. Defaults to the authenticated user. */
  async getProfile(handle?: string): Promise<{
    did: string;
    handle: string;
    displayName?: string;
    description?: string;
    followersCount: number;
    followsCount: number;
    postsCount: number;
    avatar?: string;
  }> {
    const agent = this.requireAgent();
    const result = await agent.getProfile({ actor: handle ?? this.config.handle });
    const p = result.data;
    return {
      did: p.did,
      handle: p.handle,
      displayName: p.displayName,
      description: p.description,
      followersCount: p.followersCount ?? 0,
      followsCount: p.followsCount ?? 0,
      postsCount: p.postsCount ?? 0,
      avatar: p.avatar,
    };
  }

  // ── Thread ───────────────────────────────────────────────────────────────

  /** Get a full post thread (ancestors + replies). */
  async getPostThread(uri: string): Promise<any> {
    const agent = this.requireAgent();
    const result = await agent.getPostThread({ uri });
    return result.data.thread;
  }

  // ── Delete ───────────────────────────────────────────────────────────────

  /** Delete a post by its AT URI. */
  async deletePost(uri: string): Promise<void> {
    const agent = this.requireAgent();
    await agent.deletePost(uri);
  }

  // ── Resolve Handle ───────────────────────────────────────────────────────

  /** Resolve a handle to a DID. */
  async resolveHandle(handle: string): Promise<string> {
    const agent = this.requireAgent();
    const result = await agent.resolveHandle({ handle });
    return result.data.did;
  }

  // ── Helpers ──────────────────────────────────────────────────────────────

  /**
   * Build a human-readable Bluesky post URL.
   * @param handle - The author's handle (e.g. "alice.bsky.social")
   * @param rkey - The record key (last segment of the AT URI)
   */
  buildPostUrl(handle: string, rkey: string): string {
    return `https://bsky.app/profile/${handle}/post/${rkey}`;
  }

  // ── Internal ─────────────────────────────────────────────────────────────

  private requireAgent(): BskyAgent {
    if (!this.agent) {
      throw new BlueskyPostError({
        status: 'refused', code: 'NotInitialized', message: 'Bluesky service not initialized. Call initialize() first.',
      });
    }
    return this.agent;
  }

  /** Map a raw post object to a PostView. */
  private mapPostView(post: any): PostView {
    return {
      uri: post.uri,
      cid: post.cid,
      text: post.record?.text ?? '',
      authorHandle: post.author?.handle ?? '',
      authorDisplayName: post.author?.displayName,
      createdAt: post.record?.createdAt ?? post.indexedAt,
      likeCount: post.likeCount ?? 0,
      repostCount: post.repostCount ?? 0,
      replyCount: post.replyCount ?? 0,
    };
  }
}

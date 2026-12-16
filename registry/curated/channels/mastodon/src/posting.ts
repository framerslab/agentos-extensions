import { setTimeout as delay } from 'node:timers/promises';
import { createRestAPIClient, type mastodon } from 'masto';
import { describe, reasonFor, reasonText, sdkAnswer } from './failures.js';
import type { MastodonConfig } from './MastodonService.js';
import { readLimits, validatePost, type MastodonInstanceLimits, type MastodonRefusal, type MastodonSendOptions } from './limits.js';

/** The authenticated local identity and limits returned by the same instance. */
export interface MastodonAccount {
  outcome: 'confirmed';
  instanceUrl: string;
  accountId: string;
  username: string;
  limits: MastodonInstanceLimits;
}

/** Verification is read-only, so a failure never leaves a pending send. */
export type MastodonAccountResult = MastodonAccount | MastodonRefusal;

/** An unknown result may already have created a status. Check the instance before retrying. */
export type MastodonSendResult =
  | (MastodonAccount & { id: string; url: string })
  | MastodonRefusal
  | { outcome: 'unknown'; code: string; message: string; httpStatus?: number };

/**
 * The origin of a supplied instance address, or undefined when it is not a bare https origin.
 * Plain http is accepted on loopback: localhost, 127.0.0.1 and [::1].
 */
export function originOf(value: string): string | undefined {
  if (typeof value !== 'string' || !URL.canParse(value)) return;
  const url = new URL(value);
  const loopback = url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !loopback) return;
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) return;
  return url.origin;
}

/**
 * Whether a value holds the token, ignoring case. Used only on values limited to plain characters
 * (IDs, the caller's own origin, checked addresses and MIME types), where no encoding can hide it.
 * Free text from the server is never returned, so it needs no check.
 */
function holdsToken(value: string, token: string): boolean {
  return value.toLowerCase().includes(token.toLowerCase());
}

/** An ID made of word characters and hyphens that does not hold the token. */
export function safeId(value: unknown, token: string): value is string {
  return typeof value === 'string' && /^[\w-]{1,100}$/.test(value) && !holdsToken(value, token);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Never return an SDK exception, request body or response object. The server can echo the bearer.
// Only the HTTP status and an exact match of the error field choose the wording.
function failure(error: unknown, code: string, message: string) {
  if (error instanceof MediaFailure) return describe(error.httpStatus, error.error, code, message);
  const answer = sdkAnswer(error);
  return answer ? describe(answer.httpStatus, answer.error, code, message) : { code, message };
}

/** Use a fresh client for one operation. No credentials or client survive on the service. */
async function withAccount<T>(
  credentials: MastodonConfig,
  run: (client: mastodon.rest.Client, account: MastodonAccount, token: string) => Promise<T>,
): Promise<T | MastodonRefusal> {
  const token = credentials?.accessToken;
  const instanceUrl = originOf(credentials?.instanceUrl);
  if (!instanceUrl || typeof token !== 'string' || !/^[\x21-\x7e]+$/.test(token) || holdsToken(instanceUrl, token)) {
    return { outcome: 'refused', code: 'invalid_credentials', message: 'Supply an instance origin and access token.' };
  }
  const controller = new AbortController();
  let stage = 'verification_failed';
  try {
    const client = createRestAPIClient({
      url: instanceUrl, accessToken: token, timeout: 30_000,
      requestInit: {
        redirect: 'error',
        signal: controller.signal,
        headers: { 'Cache-Control': 'no-cache, no-store' },
      },
    });
    const profile = await client.v1.accounts.verifyCredentials();
    if (!safeId(profile?.id, token) || !safeId(profile.username, token) || profile.suspended) {
      return { outcome: 'refused', code: stage, message: 'Could not verify an active account.' };
    }

    stage = 'limits_unavailable';
    const limits = readLimits(await client.v2.instance.fetch());
    if (!limits || limits.supportedMimeTypes.some(type => holdsToken(type, token))) {
      return { outcome: 'refused', code: stage, message: 'Could not read the instance status and media limits.' };
    }
    stage = 'media_failed';
    return await run(client, {
      outcome: 'confirmed', instanceUrl, accountId: profile.id, username: profile.username, limits,
    }, token);
  } catch (error) {
    const message = stage === 'verification_failed' ? 'Could not verify the account.'
      : stage === 'limits_unavailable' ? 'Could not read the instance limits.'
      : 'Could not process the pictures.';
    return { outcome: 'refused', ...failure(error, stage, message) };
  } finally {
    // The REST client has no close method. Abort its request scope and drop the local reference.
    controller.abort();
  }
}

/** Verify explicitly supplied credentials without activating the configured client. */
export function verifyAccount(credentials: MastodonConfig): Promise<MastodonAccountResult> {
  return withAccount(credentials, async (_client, account) => account);
}

/** An upload or processing answer that is neither success nor a processing wait. */
class MediaFailure extends Error {
  constructor(readonly httpStatus: number, readonly error: unknown) {
    super('The instance did not accept the attachment.');
  }
}

function errorField(body: unknown): unknown {
  return isRecord(body) ? body.error : undefined;
}

/** One request with this call's bearer. Redirects fail, so the bearer reaches no other origin. */
async function call(origin: string, token: string, method: string, path: string, body?: FormData, timeout = 30_000) {
  const response = await fetch(new Request(origin + path, {
    method, body, redirect: 'error', signal: AbortSignal.timeout(timeout),
    headers: { Authorization: 'Bearer ' + token, 'Cache-Control': 'no-cache, no-store' },
  }));
  const json: unknown = await response.json().catch(() => null);
  return { httpStatus: response.status, body: json };
}

/**
 * Ready only with a non-blank address for the same attachment: https on any host, or plain http
 * on the instance's own origin when that origin is an approved loopback http address.
 */
function processed(body: unknown, id: string, origin: string): boolean {
  if (!isRecord(body) || body.id !== id || typeof body.url !== 'string' || !body.url.trim()) return false;
  if (!URL.canParse(body.url)) return false;
  const url = new URL(body.url);
  if (url.protocol === 'https:') return true;
  return url.protocol === 'http:' && originOf(origin) === origin && url.origin === origin;
}

/**
 * Upload one attachment and wait until the instance has processed it. The requests are made
 * here, not through the SDK, because the SDK does not report the response status.
 * https://docs.joinmastodon.org/methods/media/#v2 answers 200 when processed and 202 while processing.
 * https://docs.joinmastodon.org/methods/media/#get answers 206 while processing; a 202 there is
 * taken as processing too.
 * Returns the attachment ID, or undefined when the ID is unsafe, changes or never finishes.
 */
export async function uploadAttachment(
  origin: string, token: string, file: File, description?: string,
): Promise<string | undefined> {
  const form = new FormData();
  form.set('file', file);
  if (description !== undefined) form.set('description', description);
  const upload = await call(origin, token, 'POST', '/api/v2/media', form);
  if (upload.httpStatus !== 200 && upload.httpStatus !== 202) {
    throw new MediaFailure(upload.httpStatus, errorField(upload.body));
  }
  // Check the ID before it goes into a polling address.
  if (!isRecord(upload.body) || !safeId(upload.body.id, token)) return;
  const id = upload.body.id;
  if (upload.httpStatus === 200 && processed(upload.body, id, origin)) return id;
  // A monotonic clock, so a step in the wall clock cannot move the deadline.
  const deadline = performance.now() + 60_000;
  for (;;) {
    await delay(1000);
    // Start each poll before the deadline, and let none run past it. AbortSignal.timeout takes whole
    // milliseconds and throws on a fraction
    // (https://github.com/nodejs/node/blob/v22.0.0/lib/internal/abort_controller.js#L214-L215).
    const remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0) return;
    const media = await call(origin, token, 'GET', '/api/v1/media/' + id, undefined, Math.min(30_000, remaining));
    if (media.httpStatus === 200) {
      if (isRecord(media.body) && media.body.id !== id) return;
      if (processed(media.body, id, origin)) return id;
    } else if (media.httpStatus !== 202 && media.httpStatus !== 206 && media.httpStatus !== 404) {
      // Like the SDK, allow a new attachment a moment to become visible (404).
      throw new MediaFailure(media.httpStatus, errorField(media.body));
    }
  }
}

// A stream has no replay source. Node fetch can otherwise send a JSON POST again on HTTP 421.
// https://github.com/nodejs/node/blob/v22.0.0/deps/undici/src/lib/web/fetch/index.js#L1659-L1688
async function* statusBody(json: string) {
  yield Buffer.from(json);
}

/**
 * The address of the created status, when the server-supplied value is a plain address on the
 * chosen origin whose last path segment is the status ID. Returns the parsed form.
 */
export function statusUrl(value: unknown, origin: string, id: string, token: string): string | undefined {
  if (typeof value !== 'string' || value.length > 2048 || !URL.canParse(value)) return;
  const url = new URL(value);
  // Reject anything the parser rewrites: encoded characters, backslashes, dot segments.
  if (url.href !== value || url.origin !== origin || url.username || url.password || url.search || url.hash) return;
  if (!/^(?:\/[\w@.~-]+)+$/.test(url.pathname) || !url.pathname.endsWith('/' + id)) return;
  if (holdsToken(value, token)) return;
  return url.href;
}

// Fields a Status never has. Their presence means a failure, a job or a scheduled status.
// https://docs.joinmastodon.org/entities/Status/
const NOT_A_STATUS = ['error', 'errors', 'state', 'status', 'pending', 'failed', 'scheduled_at', 'params'];

/** A receipt is confirmed only as a credible Status by the verified account on the chosen origin. */
function createdStatus(httpStatus: number, body: unknown, account: MastodonAccount, token: string) {
  if (httpStatus !== 200 || !isRecord(body) || NOT_A_STATUS.some(field => field in body)) return;
  if (!safeId(body.id, token) || !isRecord(body.account) || body.account.id !== account.accountId) return;
  const url = statusUrl(body.url, account.instanceUrl, body.id, token);
  return url ? { id: body.id, url } : undefined;
}

/**
 * Whether a create answer shows that no status was saved. A 401 comes from the token check before
 * the action runs, with or without a body. A 422 is a refusal only for the errors Mastodon v4.5.0
 * raises before it saves the status. Any other 422 can follow the save: a race on a new hashtag
 * after the status is stored renders 'Duplicate record'
 * (https://github.com/mastodon/mastodon/blob/v4.5.0/app/controllers/concerns/api/error_handling.rb#L11-L13).
 */
function rejectedBeforeSave(httpStatus: number, error: unknown): boolean {
  if (httpStatus === 401) return true;
  return httpStatus === 422 && typeof error === 'string' && BEFORE_SAVE.some(pattern => pattern.test(error));
}

const BEFORE_SAVE = [
  // ActiveRecord::RecordInvalid from @status.save! inside its transaction, which rolls back
  // (https://github.com/mastodon/mastodon/blob/v4.5.0/app/services/post_status_service.rb#L91-L93),
  // worded by https://github.com/rails/rails/blob/v8.0.3/activerecord/lib/active_record/locale/en.yml#L17
  // and https://github.com/rails/rails/blob/v8.0.3/activerecord/lib/active_record/validations.rb#L22-L24.
  /^Validation failed: /,
  /^Record invalid$/,
  // Mastodon::ValidationError from validate_media!, before the status exists
  // (post_status_service.rb#L162-L177), in the English of
  // https://github.com/mastodon/mastodon/blob/v4.5.0/config/locales/en.yml#L1640-L1645.
  /^Cannot attach a video to a post that already contains images$/,
  /^Media [\d, ]+ not found or already attached to another post$/,
  /^Cannot attach files that have not finished processing\. Try again in a moment!$/,
  /^Cannot attach more than \d+ files$/,
];

const UNCONFIRMED = 'Could not confirm the created status.';
const CHECK = ' Check the instance before posting again.';

/**
 * Read a created status once by its ID with the same token, redirects refused. Mastodon's spam
 * filter can answer a create with 200 and a status it never saved
 * (https://github.com/mastodon/mastodon/blob/v4.5.0/app/lib/antispam.rb#L19-L33), and a read of
 * that ID finds nothing. Returns undefined when the instance returns the same status, by the same
 * account at the same address, otherwise an unknown result. This is a read, never a second create.
 */
async function readBack(account: MastodonAccount, token: string, created: { id: string; url: string }) {
  try {
    const read = await call(account.instanceUrl, token, 'GET', '/api/v1/statuses/' + created.id);
    const found = createdStatus(read.httpStatus, read.body, account, token);
    if (found && found.id === created.id && found.url === created.url) return;
    // GET /api/v1/statuses/:id needs the read or read:statuses scope when a token is sent
    // (https://github.com/mastodon/mastodon/blob/v4.5.0/app/controllers/api/v1/statuses_controller.rb#L8).
    if (reasonFor(read.httpStatus, errorField(read.body)) === 'insufficient_scope') {
      return { outcome: 'unknown' as const, code: 'insufficient_scope', message: UNCONFIRMED + ' ' + reasonText('insufficient_scope') + CHECK };
    }
  } catch {
    // No answer: the status may or may not exist.
  }
  return { outcome: 'unknown' as const, code: 'not_read_back', message: UNCONFIRMED + ' The instance did not return it when read back.' + CHECK };
}

async function createStatus(account: MastodonAccount, token: string, json: string): Promise<MastodonSendResult> {
  const unsure = { outcome: 'unknown' as const, code: 'unconfirmed', message: UNCONFIRMED + CHECK };
  try {
    const request = new Request(account.instanceUrl + '/api/v1/statuses', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30_000),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: statusBody(json), duplex: 'half',
    });
    const response = await fetch(request);
    const httpStatus = response.status;
    const body: unknown = await response.json().catch(() => null);
    const created = createdStatus(httpStatus, body, account, token);
    if (created) return await readBack(account, token, created) ?? { ...account, ...created };
    const error = errorField(body);
    if (rejectedBeforeSave(httpStatus, error)) {
      return { outcome: 'refused', ...describe(httpStatus, error, 'rejected', 'The instance did not create the status.') };
    }
    if (reasonFor(httpStatus, error) === 'duplicate_record') {
      return { outcome: 'unknown', httpStatus, code: 'duplicate_record', message: UNCONFIRMED + ' ' + reasonText('duplicate_record') };
    }
    if (typeof error === 'string') return { ...unsure, httpStatus };
    return { outcome: 'unknown', code: 'invalid_receipt', message: unsure.message, httpStatus };
  } catch {
    return unsure;
  }
}

/** Recheck the instance, finish every upload, then attempt a single immediate create. */
export async function sendStatus(credentials: MastodonConfig, post: MastodonSendOptions): Promise<MastodonSendResult> {
  if (typeof post?.text !== 'string' || (post.spoilerText !== undefined && typeof post.spoilerText !== 'string')
    || (post.visibility !== undefined && !['public', 'unlisted', 'private'].includes(post.visibility))
    || (post.pictures !== undefined && !Array.isArray(post.pictures))) {
    return { outcome: 'refused', code: 'invalid_status', message: 'Supply status text and a non-direct visibility.' };
  }
  // Snapshot the approved fields before the first await. Never forward extra request parameters.
  const { text, spoilerText, visibility, sensitive, language } = post;
  const pictures = (post.pictures ?? []).map(picture => ({ file: picture?.file, altText: picture?.altText }));
  return withAccount<MastodonSendResult>(credentials, async (_client, account, token) => {
    const refusal = await validatePost({ text, spoilerText, pictures }, account.limits);
    if (refusal) return refusal;

    const mediaIds: string[] = [];
    for (const { file, altText } of pictures) {
      const id = await uploadAttachment(account.instanceUrl, token, file, altText);
      if (!id) {
        return { outcome: 'refused', code: 'media_failed', message: 'Could not confirm the uploaded picture.' };
      }
      mediaIds.push(id);
    }

    return createStatus(account, token, JSON.stringify({
      status: text, spoiler_text: spoilerText, visibility, sensitive, language,
      media_ids: mediaIds.length ? mediaIds : undefined,
    }));
  });
}

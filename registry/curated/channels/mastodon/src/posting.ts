import { setTimeout as delay } from 'node:timers/promises';
import { createRestAPIClient, MastoHttpError, type mastodon } from 'masto';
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

// HTML names for ASCII characters, with dashes read as a hyphen, so an entity cannot hide a credential character.
const NAMED_CHARACTERS: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", excl: '!', num: '#', dollar: '$', percnt: '%',
  lpar: '(', rpar: ')', ast: '*', midast: '*', plus: '+', comma: ',', period: '.', sol: '/', colon: ':',
  semi: ';', equals: '=', quest: '?', commat: '@', lsqb: '[', lbrack: '[', bsol: '\\', rsqb: ']',
  rbrack: ']', hat: '^', lowbar: '_', underbar: '_', grave: '`', lcub: '{', lbrace: '{', verbar: '|',
  vert: '|', rcub: '}', rbrace: '}', tilde: '~', hyphen: '-', dash: '-', minus: '-',
};

// What an HTML parser shows for a numeric reference to 0x80 to 0x9F (the windows-1252 characters).
// https://html.spec.whatwg.org/multipage/parsing.html#numeric-character-reference-end-state
const C1_REPLACEMENTS: Record<number, number> = {
  0x80: 0x20ac, 0x82: 0x201a, 0x83: 0x0192, 0x84: 0x201e, 0x85: 0x2026, 0x86: 0x2020, 0x87: 0x2021,
  0x88: 0x02c6, 0x89: 0x2030, 0x8a: 0x0160, 0x8b: 0x2039, 0x8c: 0x0152, 0x8e: 0x017d, 0x91: 0x2018,
  0x92: 0x2019, 0x93: 0x201c, 0x94: 0x201d, 0x95: 0x2022, 0x96: 0x2013, 0x97: 0x2014, 0x98: 0x02dc,
  0x99: 0x2122, 0x9a: 0x0161, 0x9b: 0x203a, 0x9c: 0x0153, 0x9e: 0x017e, 0x9f: 0x0178,
};

/**
 * Decode character references as an HTML parser reads them. A numeric reference takes any number
 * of digits (https://html.spec.whatwg.org/multipage/parsing.html#decimal-character-reference-state).
 * Zero, a surrogate or a value above U+10FFFF shows as U+FFFD.
 */
function decodeEntities(value: string): string {
  return value.replace(/&(#[0-9]+|#x[0-9a-f]+|[a-z]{2,8});?/gi, (entity, name: string) => {
    if (name[0] !== '#') return NAMED_CHARACTERS[name.toLowerCase()] ?? entity;
    const hex = name[1] === 'x' || name[1] === 'X';
    const digits = name.slice(hex ? 2 : 1).replace(/^0+/, '');
    // More than seven significant digits is above U+10FFFF in either base.
    const code = digits.length > 7 ? Infinity : parseInt(digits || '0', hex ? 16 : 10);
    if (code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return '\ufffd';
    return String.fromCodePoint(C1_REPLACEMENTS[code] ?? code);
  });
}

const utf8 = new TextDecoder();
const INVISIBLE = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;

function percentDecode(value: string): string {
  return value.replace(/(?:%[0-9a-f]{2})+/gi, run => utf8.decode(Uint8Array.from(run.slice(1).split('%'), hex => parseInt(hex, 16))));
}

/**
 * The characters outside anything shaped like a tag, for comparison only. The result is never
 * returned or rendered; a value that matches is withheld whole.
 */
function textBetweenTags(value: string): string {
  let shown = '';
  let open = -1;
  for (let at = 0; at < value.length; at++) {
    const char = value[at];
    if (open < 0 && char === '<') open = at;
    else if (open >= 0 && char === '<') {
      // An unclosed '<' is text. Keep it and start the tag again here.
      shown += value.slice(open, at);
      open = at;
    } else if (open >= 0 && char === '>') open = -1;
    else if (open < 0) shown += char;
  }
  return open >= 0 ? shown + value.slice(open) : shown;
}

/**
 * Whether a server-supplied string holds the token in any form a reader could decode: repeated
 * percent-encoding, form encoding as URLSearchParams reads it, HTML character references and
 * tags, compatibility forms, invisible characters inside it or a change of case.
 */
export function containsToken(value: string, token: string): boolean {
  const needle = token.normalize('NFKC').toLowerCase();
  let forms = new Set([value]);
  for (let round = 0; round < 4; round++) {
    const next = new Set(forms);
    for (const form of forms) {
      next.add(percentDecode(form));
      next.add(percentDecode(form.replaceAll('+', ' ')));
      next.add(decodeEntities(form));
      if (next.size > 64) break;
    }
    if (next.size === forms.size) break;
    forms = next;
  }
  for (const form of forms) {
    // Rendered HTML shows the text between tags, so '<b></b>' inside the token hides nothing.
    for (const shown of [form, textBetweenTags(form)]) {
      const plain = shown.normalize('NFKC').toLowerCase();
      // Format characters, joiners and variation selectors can split a credential without changing
      // what it reads as. Default_Ignorable_Code_Point covers them all.
      if (plain.includes(needle) || plain.replace(INVISIBLE, '').includes(needle)) return true;
    }
  }
  return false;
}

function safeId(value: unknown, token: string): value is string {
  return typeof value === 'string' && /^[\w-]{1,100}$/.test(value) && !containsToken(value, token);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Never return an SDK exception, request body or response object. The server can echo the bearer.
function failure(error: unknown, token: string, code: string, message: string) {
  if (error instanceof MediaFailure) return serverFailure(token, code, message, error.httpStatus, error.body);
  if (!(error instanceof MastoHttpError)) return { code, message };
  return serverFailure(token, code, message, error.statusCode, {
    code: error.additionalProperties?.code, error: error.message, error_description: error.description,
  });
}

/** A server explanation, kept only when it is plain text without the token in any form. */
function safeText(value: unknown, token: string): string {
  if (typeof value !== 'string') return '';
  const text = value
    .replaceAll(token, '[redacted]')
    .replace(/Bearer\s+\S+/gi, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim();
  if (!/^[\p{L}\p{M}\p{N}\p{P}\p{S}\p{Zs}]{1,1000}$/u.test(text) || containsToken(text, token)) return '';
  return text.slice(0, 300);
}

function serverFailure(
  token: string, code: string, message: string, httpStatus: number,
  body: Record<string, unknown>,
) {
  const serverCode = body.code ?? body.error;
  const explanation = safeText(body.error_description, token) || safeText(body.error, token);
  return {
    httpStatus,
    code: typeof serverCode === 'string' && /^[\w.-]{1,80}$/.test(serverCode) && !containsToken(serverCode, token)
      ? serverCode : code,
    message: explanation || message,
  };
}

/** Use a fresh client for one operation. No credentials or client survive on the service. */
async function withAccount<T>(
  credentials: MastodonConfig,
  run: (client: mastodon.rest.Client, account: MastodonAccount, token: string) => Promise<T>,
): Promise<T | MastodonRefusal> {
  const token = credentials?.accessToken;
  const instanceUrl = originOf(credentials?.instanceUrl);
  if (!instanceUrl || typeof token !== 'string' || !/^[\x21-\x7e]+$/.test(token) || containsToken(instanceUrl, token)) {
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
    if (!limits || limits.supportedMimeTypes.some(type => containsToken(type, token))) {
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
    return { outcome: 'refused', ...failure(error, token, stage, message) };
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
  constructor(readonly httpStatus: number, readonly body: Record<string, unknown>) {
    super('The instance did not accept the attachment.');
  }
}

/** One request with this call's bearer. Redirects fail, so the bearer reaches no other origin. */
async function call(origin: string, token: string, method: string, path: string, body?: FormData) {
  const response = await fetch(new Request(origin + path, {
    method, body, redirect: 'error', signal: AbortSignal.timeout(30_000),
    headers: { Authorization: 'Bearer ' + token, 'Cache-Control': 'no-cache, no-store' },
  }));
  const json: unknown = await response.json().catch(() => null);
  return { httpStatus: response.status, body: json };
}

// Ready only with a non-blank https address for the same attachment.
function processed(body: unknown, id: string): boolean {
  if (!isRecord(body) || body.id !== id || typeof body.url !== 'string' || !body.url.trim()) return false;
  return URL.canParse(body.url) && new URL(body.url).protocol === 'https:';
}

/**
 * Upload one attachment and wait until the instance has processed it. The requests are made
 * here, not through the SDK, because the SDK does not report the response status.
 * https://docs.joinmastodon.org/methods/media/#v2 answers 200 when processed and 202 while processing.
 * https://docs.joinmastodon.org/methods/media/#get answers 206 while processing.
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
    throw new MediaFailure(upload.httpStatus, isRecord(upload.body) ? upload.body : {});
  }
  // Check the ID before it goes into a polling address.
  if (!isRecord(upload.body) || !safeId(upload.body.id, token)) return;
  const id = upload.body.id;
  if (upload.httpStatus === 200 && processed(upload.body, id)) return id;
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    await delay(1000);
    const media = await call(origin, token, 'GET', '/api/v1/media/' + id);
    if (media.httpStatus === 200) {
      if (isRecord(media.body) && media.body.id !== id) return;
      if (processed(media.body, id)) return id;
    } else if (media.httpStatus !== 206 && media.httpStatus !== 404) {
      // Like the SDK, allow a new attachment a moment to become visible (404).
      throw new MediaFailure(media.httpStatus, isRecord(media.body) ? media.body : {});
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
function statusUrl(value: unknown, origin: string, id: string, token: string): string | undefined {
  if (typeof value !== 'string' || value.length > 2048 || !URL.canParse(value)) return;
  const url = new URL(value);
  // Reject anything the parser rewrites: encoded characters, backslashes, dot segments.
  if (url.href !== value || url.origin !== origin || url.username || url.password || url.search || url.hash) return;
  if (!/^(?:\/[\w@.~-]+)+$/.test(url.pathname) || !url.pathname.endsWith('/' + id)) return;
  if (containsToken(value, token)) return;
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
 * the action runs. A 422 is a refusal only for the errors Mastodon v4.5.0 raises before it saves
 * the status. Any other 422 can follow the save: a race on a new hashtag after the status is
 * stored renders 'Duplicate record'
 * (https://github.com/mastodon/mastodon/blob/v4.5.0/app/controllers/concerns/api/error_handling.rb#L11-L13).
 */
function rejectedBeforeSave(httpStatus: number, error: string): boolean {
  if (httpStatus === 401) return true;
  return httpStatus === 422 && BEFORE_SAVE.some(pattern => pattern.test(error));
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

async function createStatus(account: MastodonAccount, token: string, json: string): Promise<MastodonSendResult> {
  const message = 'Could not confirm the created status.';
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
    if (created) return { ...account, ...created };
    if (isRecord(body) && typeof body.error === 'string' && rejectedBeforeSave(httpStatus, body.error)) {
      return { outcome: 'refused', ...serverFailure(token, 'rejected', 'The instance rejected the status.', httpStatus, body) };
    }
    if (isRecord(body) && typeof body.error === 'string') {
      return { outcome: 'unknown', ...serverFailure(token, 'unconfirmed', message, httpStatus, body) };
    }
    return { outcome: 'unknown', code: 'invalid_receipt', message, httpStatus };
  } catch {
    return { outcome: 'unknown', code: 'unconfirmed', message };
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

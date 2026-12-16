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

function originOf(value: string): string | undefined {
  if (typeof value !== 'string' || !URL.canParse(value)) return;
  const url = new URL(value);
  const loopback = url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !loopback) return;
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) return;
  return url.origin;
}

function containsToken(value: string, token: string): boolean {
  return value.includes(token) || value.includes(encodeURIComponent(token));
}

function safeId(value: unknown, token: string): value is string {
  return typeof value === 'string' && /^[\w-]+$/.test(value) && !containsToken(value, token);
}

// Never return an SDK exception, request body or response object. The server can echo the bearer.
function failure(error: unknown, token: string, code: string, message: string) {
  if (!(error instanceof MastoHttpError)) return { code, message };
  return serverFailure(token, code, message, error.statusCode, {
    code: error.additionalProperties?.code, error: error.message, error_description: error.description,
  });
}

function serverFailure(
  token: string, code: string, message: string, httpStatus: number,
  body: Record<string, unknown>,
) {
  const clean = (value: unknown) => typeof value !== 'string' ? '' : value
    .replaceAll(token, '[redacted]')
    .replaceAll(encodeURIComponent(token), '[redacted]')
    .replace(/Bearer\s+\S+/gi, '[redacted]')
    .replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 300);
  const serverCode = body.code ?? body.error;
  const explanation = clean(body.error_description) || clean(body.error);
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

// The SDK's automatic polling replaces the upload response, hiding the original ID.
async function uploadPicture(
  client: mastodon.rest.Client, token: string, file: File, description: string,
): Promise<string | undefined> {
  const upload = await client.v2.media.create({ file, description, skipPolling: true });
  if (!safeId(upload?.id, token)) return;
  const { id } = upload;
  if (typeof upload.url === 'string' && upload.url) return id;
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    await delay(1000);
    try {
      const media = await client.v1.media.$select(id).fetch();
      if (media?.id !== id) return;
      if (typeof media.url === 'string' && media.url) return id;
    } catch (error) {
      // Like the SDK, allow a newly uploaded attachment to take time to appear.
      if (!(error instanceof MastoHttpError && error.statusCode === 404)) throw error;
    }
  }
}

// A stream has no replay source. Node fetch can otherwise send a JSON POST again on HTTP 421.
// https://github.com/nodejs/node/blob/v22.0.0/deps/undici/src/lib/web/fetch/index.js#L1659-L1688
async function* statusBody(json: string) {
  yield Buffer.from(json);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function statusUrl(value: unknown, origin: string, token: string): value is string {
  if (typeof value !== 'string' || containsToken(value, token) || !URL.canParse(value)) return false;
  const url = new URL(value);
  return (url.protocol === 'https:' || url.protocol === 'http:') && url.origin === origin
    && !url.username && !url.password && url.pathname !== '/';
}

async function createStatus(account: MastodonAccount, token: string, json: string): Promise<MastodonSendResult> {
  const message = 'Could not confirm the created status.';
  try {
    const request = new Request(account.instanceUrl + '/api/v1/statuses', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30_000),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: statusBody(json), duplex: 'half',
    });
    const response = await fetch(request);
    const body: unknown = await response.json().catch(() => null);
    const httpStatus = response.status;
    if (httpStatus === 200 && isRecord(body) && safeId(body.id, token)
      && statusUrl(body.url, account.instanceUrl, token)
      && !('state' in body || 'error' in body || 'scheduled_at' in body || body.pending || body.status === 'pending')
      && (body.account === undefined || (isRecord(body.account) && body.account.id === account.accountId))) {
      return { ...account, id: body.id, url: body.url };
    }
    if (isRecord(body) && typeof body.error === 'string') {
      const detail = serverFailure(token, 'unconfirmed', message, httpStatus, body);
      return { outcome: 'unknown', ...detail };
    }
    return { outcome: 'unknown', code: 'invalid_receipt', message, httpStatus };
  } catch {
    return { outcome: 'unknown', code: 'unconfirmed', message };
  }
}

/** Recheck the instance, finish every upload, then attempt a single immediate create. */
export async function sendStatus(credentials: MastodonConfig, post: MastodonSendOptions): Promise<MastodonSendResult> {
  if (typeof post?.text !== 'string' || (post.visibility !== undefined && !['public', 'unlisted', 'private'].includes(post.visibility))
    || (post.pictures !== undefined && !Array.isArray(post.pictures))) {
    return { outcome: 'refused', code: 'invalid_status', message: 'Supply status text and a non-direct visibility.' };
  }
  // Snapshot the approved fields before the first await. Never forward extra request parameters.
  const { text, spoilerText, visibility, sensitive, language } = post;
  const pictures = (post.pictures ?? []).map(picture => ({ file: picture?.file, altText: picture?.altText }));
  return withAccount<MastodonSendResult>(credentials, async (client, account, token) => {
    const refusal = await validatePost({ text, spoilerText, pictures }, account.limits);
    if (refusal) return refusal;

    const mediaIds: string[] = [];
    for (const { file, altText } of pictures) {
      const id = await uploadPicture(client, token, file, altText);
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

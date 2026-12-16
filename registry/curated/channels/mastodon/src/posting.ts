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
  const clean = (value: unknown) => typeof value !== 'string' ? '' : value
    .replaceAll(token, '[redacted]')
    .replaceAll(encodeURIComponent(token), '[redacted]')
    .replace(/Bearer\s+\S+/gi, '[redacted]')
    .replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 300);
  const explanation = clean(error.description) || clean(error.message);
  const serverCode = error.additionalProperties?.code ?? error.message;
  return {
    httpStatus: error.statusCode,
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
      // masto polls the attachment until it has a URL or processing times out.
      const media = await client.v2.media.create({ file, description: altText });
      if (!media?.url || !safeId(media.id, token)) {
        return { outcome: 'refused', code: 'media_failed', message: 'The picture did not finish processing.' };
      }
      mediaIds.push(media.id);
    }

    try {
      const params = { status: text, spoilerText, visibility, sensitive, language };
      const status = await client.v1.statuses.create(mediaIds.length ? { ...params, mediaIds } : params);
      if (!safeId(status?.id, token) || (status.account && status.account.id !== account.accountId)) {
        return { outcome: 'unknown', code: 'invalid_receipt', message: 'Could not confirm the created status.' };
      }
      const fallback = account.instanceUrl + '/@' + account.username + '/' + status.id;
      const url = status.url && !containsToken(status.url, token) && URL.canParse(status.url)
        && new URL(status.url).origin === account.instanceUrl ? status.url : fallback;
      return { ...account, id: status.id, url };
    } catch (error) {
      // Only an explicit client error establishes rejection once the create request has begun.
      if (error instanceof MastoHttpError && error.statusCode >= 400 && error.statusCode < 500 && error.statusCode !== 408) {
        return { outcome: 'refused', ...failure(error, token, 'status_refused', 'The instance rejected the status.') };
      }
      return { outcome: 'unknown', ...failure(error, token, 'unconfirmed', 'The instance may have accepted the status.') };
    }
  });
}

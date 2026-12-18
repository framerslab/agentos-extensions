import { createHmac, randomBytes } from 'node:crypto';
import { hasSubscribers } from 'node:diagnostics_channel';
import { request } from 'node:https';
import { debuglog } from 'node:util';

/** User credentials for one call. An OAuth 2.0 token must have user context. */
export type TwitterPostCredentials =
  | { kind: 'oauth1'; apiKey: string; apiSecret: string; accessToken: string; accessSecret: string }
  | { kind: 'oauth2'; accessToken: string };

/** A local refusal or a definite API rejection. No provider message is retained. */
export class PostRefusal extends Error {
  constructor(readonly code: string | number, readonly title: string) {
    super(title);
  }
}

const debugSections = ['http', 'https', 'fetch', 'undici'];
const requestChannels = [
  'http.client.request.created', 'http.client.request.start', 'http.client.request.error',
  'http.client.response.finish', 'undici:client:beforeConnect', 'undici:client:connected',
  'undici:client:connectError', 'undici:client:sendHeaders', 'undici:request:create',
  'undici:request:bodySent', 'undici:request:bodyChunkSent', 'undici:request:bodyChunkReceived',
  'undici:request:headers', 'undici:request:trailers', 'undici:request:error', 'undici:proxy:connected',
];

// Node caches the startup setting. Check both that and changes made since startup.
function diagnosticsEnabled(): boolean {
  const patterns = (process.env.NODE_DEBUG ?? '').toLowerCase().split(/[,\s]+/)
    .filter(value => /^[a-z*]+$/.test(value))
    .map(value => new RegExp('^' + value.replace(/\*+/g, '.*') + '$'));
  return debugSections.some(section => debuglog(section).enabled || patterns.some(pattern => pattern.test(section)))
    || requestChannels.some(name => hasSubscribers(name));
}

function encode(text: string): string {
  return encodeURIComponent(text).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

function authorization(credentials: TwitterPostCredentials, method: string, url: URL): string {
  if (credentials.kind === 'oauth2') return 'Bearer ' + credentials.accessToken;

  // OAuth 1.0a signs the query (including STATUS), but never JSON body fields.
  const fields: Record<string, string> = {
    oauth_consumer_key: credentials.apiKey,
    oauth_nonce: randomBytes(24).toString('hex'),
    oauth_signature_method: 'HMAC-SHA1',
    oauth_timestamp: String(Math.floor(Date.now() / 1000)),
    oauth_token: credentials.accessToken,
    oauth_version: '1.0',
  };
  const params = [...Object.entries(fields), ...url.searchParams]
    .map(([key, value]) => encode(key) + '=' + encode(value)).sort().join('&');
  const base = [method, encode(url.origin + url.pathname), encode(params)].join('&');
  const key = encode(credentials.apiSecret) + '&' + encode(credentials.accessSecret);
  fields.oauth_signature = createHmac('sha1', key).update(base).digest('base64');
  return 'OAuth ' + Object.entries(fields).map(([k, v]) => k + '="' + encode(v) + '"').join(', ');
}

const titles = new Map([
  [400, 'Bad Request'], [401, 'Unauthorized'], [402, 'Payment Required'], [403, 'Forbidden'],
  [404, 'Not Found'], [409, 'Conflict'], [413, 'Payload Too Large'], [415, 'Unsupported Media Type'],
  [422, 'Unprocessable Entity'], [429, 'Too Many Requests'],
]);
const safeTitles = new Set([...titles.values(), 'Invalid Request', 'Client Forbidden', 'UsageCapExceeded',
  'CreditsDepleted', 'Credits Depleted', 'Missing Scopes', 'Unsupported Authentication', 'Resource Not Found',
  'Not Found Error', 'Rate limit exceeded']);
const problemTypes = [
  'invalid-request', 'resource-not-found', 'not-authorized-for-resource', 'client-forbidden', 'missing-scopes',
  'unsupported-authentication', 'credits-depleted', 'usage-capped', 'rate-limit-exceeded',
];
const safeCodes = new Set([32, 34, 64, 88, 89, 99, 135, 144, 170, 185, 186, 187, 215, 220, 226, 261, 324, 326, 385]);

/** Narrow untrusted API objects before inspecting a field. */
export function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  return undefined;
}

interface Reply {
  status: number;
  body: Record<string, unknown> | undefined;
}

// A fresh connection for every request. No fetch body replay on 421, redirect
// following, shared agent, SDK hooks or retries. Bound both time and reply size.
function exchange(url: URL, method: string, headers: Record<string, string>, body?: string): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request(url, { method, agent: false, signal: AbortSignal.timeout(30000), headers }, res => {
      const buffers: Buffer[] = [];
      let size = 0;
      res.on('error', reject);
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > 1024 * 1024) return res.destroy(new Error('Response too large'));
        buffers.push(chunk);
      });
      res.on('end', () => {
        if (!res.complete) return reject(new Error('Incomplete response'));
        let parsed: unknown;
        try {
          parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(buffers)));
        } catch {
          // A 4xx can still be a definite rejection. Never use raw response text.
        }
        resolve({ status: res.statusCode ?? 0, body: record(parsed) });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

/** Snapshot just the selected credentials. No references to pack or SDK settings. */
export function postClient(input: TwitterPostCredentials) {
  const credentials: TwitterPostCredentials = input?.kind === 'oauth1'
    ? { kind: 'oauth1', apiKey: input.apiKey, apiSecret: input.apiSecret,
        accessToken: input.accessToken, accessSecret: input.accessSecret }
    : { kind: 'oauth2', accessToken: input?.accessToken };
  const secrets = credentials.kind === 'oauth1'
    ? [credentials.apiKey, credentials.apiSecret, credentials.accessToken, credentials.accessSecret]
    : [credentials.accessToken];
  if (input?.kind !== credentials.kind || secrets.some(s => typeof s !== 'string' || !/^[!-~]+$/.test(s))) {
    throw new PostRefusal('invalid_credentials', 'User credentials required');
  }

  const containsSecret = (value: string) => secrets.some(s => value.includes(s));

  async function send(path: string, method: 'GET' | 'POST', payload?: object, key?: string): Promise<Reply> {
    if (diagnosticsEnabled()) throw new PostRefusal('diagnostics_enabled', 'Disable HTTP request diagnostics');
    const url = new URL('https://api.x.com/2/' + path);
    const headers: Record<string, string> = { Authorization: authorization(credentials, method, url) };
    const body = payload && JSON.stringify(payload);
    if (body) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(Buffer.byteLength(body));
    }
    if (key) headers['Idempotency-Key'] = key;

    const reply = await exchange(url, method, headers, body);
    const fallback = titles.get(reply.status);
    if (fallback) {
      const problem = reply.body;
      const first = Array.isArray(problem?.errors) ? record(problem.errors[0]) : undefined;
      const title = problem?.title ?? first?.title;
      const code = problem?.code ?? first?.code;
      const type = problem?.type ?? first?.type;
      const knownType = problemTypes.find(name => type === 'https://api.x.com/2/problems/' + name);
      const reason = typeof code === 'number' && safeCodes.has(code) ? code : knownType ?? reply.status;
      const label = typeof title === 'string' && safeTitles.has(title) ? title : fallback;
      throw new PostRefusal(
        containsSecret(String(reason)) ? 'request_refused' : reason,
        containsSecret(label) ? 'Request refused' : label,
      );
    }
    return reply;
  }
  return { send, containsSecret };
}

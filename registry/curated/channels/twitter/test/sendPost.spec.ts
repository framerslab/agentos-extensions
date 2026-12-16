import { webcrypto } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { createServer, request, type IncomingHttpHeaders, type ServerResponse } from 'node:http';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createExtensionPack, TwitterScheduleTool, TwitterService, weightedTweetLength } from '../src/index';

// Redirect only the socket destination. The real HTTP client writes the headers
// and body, and the server can close a socket after accepting the entire post.
const socket = vi.hoisted(() => ({ port: 0 }));
vi.mock('node:https', () => ({
  request(url: URL, options: object, callback: (response: unknown) => void) {
    if (url.origin !== 'https://api.x.com') throw new Error('Unexpected origin');
    return request({
      hostname: '127.0.0.1', port: socket.port, path: url.pathname + url.search, ...options,
    }, callback);
  },
}));

interface Call {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  body: Record<string, unknown>;
}

const calls: Call[] = [];
let respond: (res: ServerResponse, call: Call) => void;
function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
}

const server = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = Buffer.concat(chunks).toString();
  const call = { method: req.method!, path: req.url!, headers: req.headers, body: body ? JSON.parse(body) : {} };
  calls.push(call);
  respond(res, call);
});

beforeEach(async () => {
  vi.stubGlobal('fetch', () => { throw new Error('Unexpected fetch call'); });
  calls.length = 0;
  respond = res => json(res, 201, { data: { id: '123', text: 'hello' } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  socket.port = (server.address() as { port: number }).port;
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
});

const user = { kind: 'oauth2', accessToken: 'fixture-user-token' } as const;
const post = { text: 'hello', idempotencyKey: 'example-version-1' };

it.each(['421', 'reset'])('never replays a create after %s', async failure => {
  respond = res => {
    if (calls.length > 1) return json(res, 201, { data: { id: '456' } });
    if (failure === 'reset') return res.destroy();
    json(res, 421, {});
  };
  const result = await TwitterService.sendPost(user, post);
  expect(calls.map(call => call.path)).toEqual(['/2/tweets']);
  expect(result).toEqual({ outcome: 'unknown' });
});

it('passes the version key and both explicit disclosures and confirms the returned id', async () => {
  const result = await TwitterService.sendPost(user, { ...post, madeWithAI: true, paidPartnership: false });
  expect(calls).toMatchObject([{
    method: 'POST', path: '/2/tweets',
    headers: { authorization: 'Bearer fixture-user-token', 'idempotency-key': post.idempotencyKey },
  }]);
  expect(calls[0].body).toEqual({ text: 'hello', made_with_ai: true, paid_partnership: false });
  expect(result).toEqual({ outcome: 'confirmed', id: '123', url: 'https://x.com/i/status/123' });
});

it('counts links, Unicode and emoji and refuses overweight text before upload', async () => {
  const link = 'https://example.com/' + 'a'.repeat(320);
  const text = '界'.repeat(128) + ' ' + link;
  expect(weightedTweetLength(text)).toBe(280);
  expect(weightedTweetLength('e\u0301👨‍👩‍👧‍👦')).toBe(3);
  const result = await TwitterService.sendPost(user, {
    ...post, text: text + '!', media: [{ bytes: new Uint8Array([1]), mimeType: 'video/mp4' }],
  });
  expect(result).toMatchObject({ outcome: 'refused', code: 'text_too_long' });
  expect(calls).toHaveLength(0);
});

it('refuses scheduling without arming a timer or posting immediately', async () => {
  vi.useFakeTimers();
  const service = new TwitterService({});
  const send = vi.spyOn(service, 'postTweet');
  const tool = new TwitterScheduleTool(service);
  for (const offset of [60000, -60000]) {
    const result = await tool.execute({ text: 'hello', scheduledAt: new Date(Date.now() + offset).toISOString() });
    expect(result).toMatchObject({ success: false, error: expect.stringMatching(/durable scheduler/i) });
  }
  expect(vi.getTimerCount()).toBe(0);
  expect(send).not.toHaveBeenCalled();
});

const keys = {
  kind: 'oauth1', apiKey: 'fixture-consumer', apiSecret: 'fixture&app',
  accessToken: 'fixture-token', accessSecret: 'fixture/user',
} as const;

it('keeps two simultaneous sends isolated even when the second finishes first', async () => {
  let first: ServerResponse;
  let accepted!: () => void;
  const started = new Promise<void>(resolve => { accepted = resolve; });
  respond = (res, call) => {
    if (call.body.text === 'one') {
      first = res;
      accepted();
    } else {
      json(res, 201, { data: { id: '202' } });
    }
  };
  const one = TwitterService.sendPost(keys, { ...post, text: 'one' });
  await started;
  const two = await TwitterService.sendPost(user, { text: 'two', idempotencyKey: 'example-version-2' });
  json(first!, 201, { data: { id: '101' } });
  expect(await one).toMatchObject({ outcome: 'confirmed', id: '101' });
  expect(two).toMatchObject({ outcome: 'confirmed', id: '202' });
  expect(calls.map(c => c.body)).toEqual([{ text: 'one' }, { text: 'two' }]);
  expect(calls.map(c => c.headers['idempotency-key'])).toEqual([post.idempotencyKey, 'example-version-2']);
  expect(calls[1].headers.authorization).toBe('Bearer fixture-user-token');
  expect(calls[0].headers.authorization).toMatch(/^OAuth /);
  const auth = Object.fromEntries(Array.from(calls[0].headers.authorization!.matchAll(/(oauth_\w+)="([^"]+)"/g),
    match => [match[1], decodeURIComponent(match[2])]));
  const normalized = [
    'oauth_consumer_key=fixture-consumer', 'oauth_nonce=' + auth.oauth_nonce, 'oauth_signature_method=HMAC-SHA1',
    'oauth_timestamp=' + auth.oauth_timestamp, 'oauth_token=fixture-token', 'oauth_version=1.0',
  ].join('&');
  // Verify the wire signature independently using the algorithm required by OAuth 1.0a.
  const key = await webcrypto.subtle.importKey('raw', Buffer.from('fixture%26app&fixture%2Fuser'),
    { name: 'HMAC', hash: 'SHA-1' }, false, ['verify']);
  const base = 'POST&https%3A%2F%2Fapi.x.com%2F2%2Ftweets&' + encodeURIComponent(normalized);
  const valid = await webcrypto.subtle.verify('HMAC', key, Buffer.from(auth.oauth_signature, 'base64'), Buffer.from(base));
  expect(valid).toBe(true);
});

it('never falls back to an initialized pack or the environment', async () => {
  vi.stubEnv('TWITTER_BEARER_TOKEN', 'fixture-default');
  vi.stubEnv('X_ACCESS_TOKEN', 'fixture-default');
  const pack = createExtensionPack({ options: keys, secrets: { 'twitter.bearerToken': 'fixture-default' } });
  await pack.onActivate!();
  try {
    for (const invalid of [undefined, {}, { ...keys, accessSecret: '' }, { ...user, accessToken: '  ' }]) {
      expect(await TwitterService.sendPost(invalid as typeof keys, post)).toMatchObject({
        outcome: 'refused', code: 'invalid_credentials',
      });
    }
    expect(calls).toHaveLength(0);
  } finally {
    await pack.onDeactivate!();
  }
});

it.each(['', ' ', 'version one', 'x\n', 'a'.repeat(256), 'é'])('refuses invalid keys without a request', async key => {
  expect(await TwitterService.sendPost(user, { ...post, idempotencyKey: key })).toMatchObject({ outcome: 'refused' });
  expect(calls).toHaveLength(0);
});

it.each([200, 202, 301, 307, 408, 500, 503])('never confirms or redirects HTTP %i', async status => {
  respond = res => {
    res.setHeader('Location', 'https://example.com/redirect');
    json(res, status, { data: { id: '123' } });
  };
  expect(await TwitterService.sendPost(user, post)).toEqual({ outcome: 'unknown' });
  expect(calls).toHaveLength(1);
});

it.each([null, {}, { id: '123' }, { data: { id: 123 } }, { data: { id: '1/2' } },
  { data: { id: '1'.repeat(20) } }, { data: { id: user.accessToken } }, { data: { id: '123' }, errors: [{}] },
])('does not trust malformed success bodies', async body => {
  respond = res => json(res, 201, body);
  expect(await TwitterService.sendPost(user, post)).toEqual({ outcome: 'unknown' });
});

it('keeps recognized problems and discards echoed tokens, including numeric ids', async () => {
  respond = res => json(res, 403, {
    title: 'Forbidden', detail: user.accessToken, errors: [{ code: 187, message: user.accessToken }],
  });
  expect(await TwitterService.sendPost(user, post)).toEqual({ outcome: 'refused', title: 'Forbidden', code: 187 });
  respond = res => json(res, 401, { title: user.accessToken, code: user.accessToken, detail: user.accessToken });
  expect(await TwitterService.sendPost(user, post)).toEqual({ outcome: 'refused', title: 'Unauthorized', code: 401 });
  respond = res => json(res, 201, { data: { id: '987654321' } });
  expect(await TwitterService.sendPost({ ...user, accessToken: '987654321' }, post)).toEqual({ outcome: 'unknown' });
  expect(calls.every(c => c.path === '/2/tweets')).toBe(true);
});

it.each(['http', 'https', 'fEtCh', 'net,undici', 'HT*', '*'])('blocks NODE_DEBUG=%s', async debug => {
  vi.stubEnv('NODE_DEBUG', debug);
  expect(await TwitterService.sendPost(user, post)).toMatchObject({ outcome: 'refused', code: 'diagnostics_enabled' });
  expect(calls).toHaveLength(0);
});

it.each(['undici:request:create', 'undici:client:sendHeaders', 'undici:request:error',
  'undici:request:headers', 'undici:proxy:connected', 'http.client.request.start', 'http.client.response.finish',
])('refuses before %s can observe credentials', async name => {
  const events = channel(name);
  const listener = vi.fn();
  events.subscribe(listener);
  try {
    expect(await TwitterService.sendPost(user, post)).toMatchObject({ outcome: 'refused', code: 'diagnostics_enabled' });
    expect(calls).toHaveLength(0);
    expect(listener).not.toHaveBeenCalled();
  } finally {
    events.unsubscribe(listener);
  }
});

it('counts punctuation, bare links, emoji sequences, normalized accents and range boundaries', () => {
  expect(weightedTweetLength('(example.com), https://example.com/page.')).toBe(51);
  expect(weightedTweetLength('👍🏽👨‍🎤🇨🇦')).toBe(6);
  for (const point of [0x10ff, 0x2000, 0x200d, 0x2010, 0x201f, 0x2032, 0x2037]) {
    expect(weightedTweetLength(String.fromCodePoint(point))).toBe(1);
  }
  for (const point of [0x1100, 0x200e, 0x200f, 0x2020, 0x2031, 0x2038]) {
    expect(weightedTweetLength(String.fromCodePoint(point))).toBe(2);
  }
});

it.each([279, 280, 281])('enforces the weighted limit at %i', async length => {
  const text = '界'.repeat(139) + 'a'.repeat(length - 278);
  expect(weightedTweetLength(text)).toBe(length);
  const result = await TwitterService.sendPost(user, { ...post, text });
  expect(result.outcome).toBe(length <= 280 ? 'confirmed' : 'refused');
  expect(calls).toHaveLength(length <= 280 ? 1 : 0);
});

const video = { bytes: new Uint8Array([1, 2, 3]), mimeType: 'video/mp4' };
const init = '/2/media/upload/initialize';
const append = '/2/media/upload/765/append';
const finalize = '/2/media/upload/765/finalize';
const statusPath = '/2/media/upload?command=STATUS&media_id=765';

it('appends numbered video chunks and waits for processing before creating', async () => {
  let polls = 0;
  respond = (res, call) => {
    if (call.path === init) return json(res, 200, { data: { id: '765' } });
    if (call.path === append) return json(res, 200, { data: { expires_at: 123 } });
    if (call.path === '/2/tweets') return json(res, 201, { data: { id: '987' } });
    const state = call.path === finalize ? 'pending' : ++polls === 1 ? 'in_progress' : 'succeeded';
    json(res, 200, { data: { id: '765', processing_info: { state, check_after_secs: 0 } } });
  };
  const bytes = Buffer.alloc(4 * 1024 * 1024 + 1, 42);
  const result = await TwitterService.sendPost(user, { ...post, media: [{ ...video, bytes }] });
  expect(result).toMatchObject({ outcome: 'confirmed', id: '987' });
  expect(calls.map(c => c.path)).toEqual([init, append, append, finalize, statusPath, statusPath, '/2/tweets']);
  expect(calls.map(c => c.method)).toEqual(['POST', 'POST', 'POST', 'POST', 'GET', 'GET', 'POST']);
  expect(calls.every(c => c.headers.authorization === 'Bearer fixture-user-token')).toBe(true);
  expect(calls.slice(0, -1).every(c => !c.headers['idempotency-key'])).toBe(true);
  expect(calls[0].body).toEqual({ total_bytes: bytes.length, media_type: 'video/mp4', media_category: 'tweet_video' });
  expect(calls[1].body.segment_index).toBe(0);
  expect(calls[1].body.media === bytes.subarray(0, -1).toString('base64')).toBe(true);
  expect(calls[2].body).toEqual({ segment_index: 1, media: 'Kg==' });
  expect(calls[6].body).toEqual({ text: post.text, media: { media_ids: ['765'] } });
});

it.each(['failed', 'processing', null])('stops before create on failed or unrecognized processing', async state => {
  respond = (res, call) => {
    const processing_info = call.path === finalize ? { state, error: { message: user.accessToken } } : undefined;
    json(res, 200, { data: { id: '765', processing_info } });
  };
  const result = await TwitterService.sendPost(user, { ...post, media: [video] });
  expect(result.outcome).toBe('refused');
  expect(JSON.stringify(result)).not.toContain(user.accessToken);
  expect(calls.map(c => c.path)).toEqual([init, append, finalize]);
});

it('never puts an echoed credential into an upload URL', async () => {
  respond = res => json(res, 200, { data: { id: '987654321' } });
  const result = await TwitterService.sendPost({ ...user, accessToken: '987654321' }, { ...post, media: [video] });
  expect(result.outcome).toBe('refused');
  expect(calls.map(c => c.path)).toEqual([init]);
});

it('rechecks diagnostics between upload requests', async () => {
  respond = res => {
    vi.stubEnv('NODE_DEBUG', 'https');
    json(res, 200, { data: { id: '765' } });
  };
  expect(await TwitterService.sendPost(keys, { ...post, media: [video] })).toMatchObject({
    outcome: 'refused', code: 'diagnostics_enabled',
  });
  expect(calls.map(c => c.path)).toEqual([init]);
});

it('retains recognized problem codes and drops free-form text on upload refusal', async () => {
  respond = res => json(res, 403, {
    type: 'https://api.x.com/2/problems/missing-scopes',
    title: 'Missing Scopes', detail: user.accessToken,
  });
  expect(await TwitterService.sendPost(user, { ...post, media: [video] })).toEqual({
    outcome: 'refused', code: 'missing-scopes', title: 'Missing Scopes',
  });
  expect(calls.map(call => call.path)).toEqual([init]);
});

it('does not mistake unrelated debug settings for request diagnostics', async () => {
  vi.stubEnv('NODE_DEBUG', 'module,fs*');
  expect(await TwitterService.sendPost(user, post)).toMatchObject({ outcome: 'confirmed' });
  expect(calls).toHaveLength(1);
});

it('does not create with incomplete or unexpectedly finished media', async () => {
  respond = (res, call) => {
    if (call.path === init) return json(res, 200, { data: { id: '765' } });
    if (call.path === append) return json(res, 200, { data: {} });
    if (call.path === finalize) {
      return json(res, 200, { data: { id: '765', processing_info: { state: 'pending', check_after_secs: 0 } } });
    }
    json(res, 200, { data: { id: '765' } });
  };
  expect(await TwitterService.sendPost(user, { ...post, media: [video] })).toMatchObject({ outcome: 'refused' });
  expect(calls.map(c => c.path)).toEqual([init, append, finalize, statusPath]);
});

it('supports a synchronous image upload and a 255-character version key', async () => {
  const key = '!'.repeat(254) + '~';
  respond = (res, call) => call.path === '/2/tweets'
    ? json(res, 201, { data: { id: '987', text: user.accessToken } })
    : json(res, 200, { data: { id: '765' } });
  const result = await TwitterService.sendPost(user, {
    text: '', media: [{ bytes: video.bytes, mimeType: 'image/png' }], idempotencyKey: key,
  });
  expect(result).toEqual({ outcome: 'confirmed', id: '987', url: 'https://x.com/i/status/987' });
  expect(calls.map(c => c.path)).toEqual([init, append, finalize, '/2/tweets']);
  expect(calls[0].body.media_category).toBe('tweet_image');
  expect(calls[3].headers['idempotency-key']).toBe(key);
});

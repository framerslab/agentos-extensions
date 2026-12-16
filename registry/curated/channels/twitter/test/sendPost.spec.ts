import { once } from 'node:events';
import { createServer, request, type IncomingHttpHeaders, type ServerResponse } from 'node:http';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { TwitterScheduleTool, TwitterService, weightedTweetLength } from '../src/index';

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
  calls.length = 0;
  respond = res => json(res, 201, { data: { id: '123', text: 'hello' } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  socket.port = (server.address() as { port: number }).port;
});

afterEach(async () => {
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

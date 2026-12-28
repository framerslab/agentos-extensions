import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import * as diagnosticsChannel from 'node:diagnostics_channel';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ComAtprotoRepoCreateRecord } from '@atproto/api';
import { BlueskyPostError, BlueskyPostTool, BlueskyService, type BlueskyConfig } from '../src/index.js';

// The SDK's own error class, the one its clients throw and catch.
const XRPCError = Object.getPrototypeOf(ComAtprotoRepoCreateRecord.InvalidSwapError);

// An initialized method throws BlueskyPostError. Compare its outcome fields with a per-call result.
const settle = (e: unknown) => e instanceof BlueskyPostError ? { ...e.toFailure(), raw: e } : e;

// Exercise the real SDK, including its session, blob serialization and facet detection.
const uri = 'https://example.com/skies';
const card = { uri, title: 'Night skies', description: 'A field guide' };
const thumb = { data: Uint8Array.of(1, 2, 3), mimeType: 'image/png' };
const picture = { ...thumb, alt: 'AI-generated map of the sky', aspectRatio: { width: 4, height: 3 } };
// Records use the dag-cbor codec (bafyrei...). Blobs use the raw codec (bafkrei...).
const cid = 'bafyrei' + 'a'.repeat(52);
const blobCid = 'bafkrei' + 'a'.repeat(52);
const tid = '3jzfcijpj2z2a';
const blob = { $type: 'blob', ref: { $link: blobCid }, mimeType: thumb.mimeType, size: 3 };

function uploadedBlob(firstByte: number) {
  const link = 'bafkrei' + 'a'.repeat(5) + ('abcd'[firstByte - 1] ?? 'e') + 'a'.repeat(46);
  return { ...blob, ref: { $link: link } };
}

// A token shaped like a JWT whose unsigned expiry is the given UNIX time.
function jwt(exp: number) {
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return part({ alg: 'none' }) + '.' + part({ exp, jti: randomUUID() }) + '.' + randomUUID().replaceAll('-', '');
}

function identity(handle: string, did: string) {
  return { handle, did, appPassword: randomUUID(), accessJwt: randomUUID(), refreshJwt: randomUUID() };
}

const alice = identity('alice.example', 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa');
const bob = identity('bob.example', 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb');

async function startServer(host = '127.0.0.1') {
  const renewed = randomUUID();
  // Access tokens the fake server accepts, mapped to their account.
  const sessions = new Map<string, typeof alice>([
    [alice.accessJwt, alice], [bob.accessJwt, bob], [renewed, alice],
  ]);
  const calls: string[] = [];
  const closed: string[] = [];
  const uploads: { did: string; bytes: number[]; type?: string }[] = [];
  const creates: { did: string; repo: string; collection: string; record: any }[] = [];
  const options: {
    beforeUpload?: () => Promise<void>;
    onCreate?: (res: ServerResponse) => void;
    onUpload?: (res: ServerResponse) => void;
    onLogin?: (res: ServerResponse) => void;
    onRefresh?: (res: ServerResponse) => void;
    onTimeline?: (res: ServerResponse) => void;
  } = {};
  const server = createServer(async (req, res) => {
    const method = req.url!.split('?')[0].split('/').pop()!;
    calls.push(method);
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    res.setHeader('content-type', 'application/json');
    if (method === 'com.atproto.server.createSession') {
      if (options.onLogin) return options.onLogin(res);
      const { identifier, password } = JSON.parse(body.toString());
      const user = [alice, bob].find(u => u.handle === identifier && u.appPassword === password);
      if (user) {
        const { handle, did, accessJwt, refreshJwt } = user;
        res.end(JSON.stringify({ handle, did, accessJwt, refreshJwt }));
        return;
      }
    }
    if (method === 'com.atproto.server.refreshSession' && options.onRefresh) return options.onRefresh(res);
    if (method === 'com.atproto.server.refreshSession' && req.headers.authorization === 'Bearer ' + alice.refreshJwt) {
      const { handle, did, refreshJwt } = alice;
      res.end(JSON.stringify({ handle, did, refreshJwt, accessJwt: renewed }));
      return;
    }
    const bearer = req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : '';
    const author = sessions.get(bearer);
    if (author && method === 'com.atproto.repo.uploadBlob') {
      uploads.push({ did: author.did, bytes: [...body], type: req.headers['content-type'] });
      if (options.onUpload) return options.onUpload(res);
      await options.beforeUpload?.();
      res.end(JSON.stringify({ blob: uploadedBlob(body[0]) }));
      return;
    }
    if (author && method === 'app.bsky.feed.getTimeline') {
      if (options.onTimeline) return options.onTimeline(res);
      res.end(JSON.stringify({ feed: [] }));
      return;
    }
    if (author && method === 'com.atproto.repo.createRecord') {
      if (!body.length) {
        res.writeHead(400).end(JSON.stringify({ error: 'InvalidRecord' }));
        return;
      }
      const { repo, collection, record } = JSON.parse(body.toString());
      creates.push({ did: author.did, repo, collection, record });
      if (options.onCreate) return options.onCreate(res);
      res.end(JSON.stringify({ uri: `at://${repo}/${collection}/${tid}`, cid }));
      return;
    }
    if (method === 'com.atproto.server.deleteSession') {
      const session = [alice, bob].find(u => req.headers.authorization === 'Bearer ' + u.refreshJwt);
      if (session) {
        closed.push(session.did);
        res.writeHead(200, { 'content-length': 0 }).end();
        return;
      }
    }
    res.writeHead(401).end(JSON.stringify({ error: 'AuthenticationRequired', message: 'Sign in failed' }));
  });
  server.listen(0, host);
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected loopback address');
  return {
    calls, closed, creates, uploads, options, sessions,
    credentials({ handle, appPassword }: BlueskyConfig) {
      return { handle, appPassword, service: `http://${host.includes(':') ? `[${host}]` : host}:${address.port}` };
    },
    close() {
      server.closeAllConnections();
      server.close();
    },
  };
}

describe('Bluesky posting', () => {
  let pds: Awaited<ReturnType<typeof startServer>>;
  const rawCreates = () => pds.calls.filter(m => m === 'com.atproto.repo.createRecord').length;
  beforeEach(async () => { pds = await startServer(); });
  afterEach(() => {
    vi.unstubAllEnvs();
    pds.close();
  });

  it('keeps the authenticated author, uploaded thumb and byte offsets across interleaved posts', async () => {
    const prefix = '🌌 AI-generated illustration ';
    const text = prefix + uri;
    const uploading = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    pds.options.beforeUpload = () => {
      uploading.resolve();
      return resume.promise;
    };
    const first = BlueskyService.createPostWithCredentials(pds.credentials(alice), {
      text, external: { ...card, thumb },
    });
    // Fail promptly if the first call finishes without ever uploading.
    await Promise.race([uploading.promise, first.then(result => { throw new Error(result.status); })]);
    try {
      const second = await BlueskyService.createPostWithCredentials(pds.credentials(bob), {
        text: 'Second sky', external: card,
      });
      expect(second).toMatchObject({ status: 'confirmed', did: bob.did, handle: bob.handle });
    } finally {
      resume.resolve();
    }
    expect(await first).toEqual({
      status: 'confirmed', did: alice.did, handle: alice.handle,
      uri: `at://${alice.did}/app.bsky.feed.post/${tid}`, cid,
      url: `https://bsky.app/profile/alice.example/post/${tid}`,
    });
    expect(pds.uploads).toEqual([{ did: alice.did, bytes: [...thumb.data], type: thumb.mimeType }]);
    expect(pds.creates).toHaveLength(2);
    const [second, original] = pds.creates;
    expect(second).toMatchObject({ did: bob.did, repo: bob.did, record: { text: 'Second sky' } });
    expect(second.record.embed).toEqual({ $type: 'app.bsky.embed.external', external: card });
    expect(original).toMatchObject({
      did: alice.did, repo: alice.did, collection: 'app.bsky.feed.post',
      record: {
        $type: 'app.bsky.feed.post', text,
        facets: [{
          index: { byteStart: Buffer.byteLength(prefix), byteEnd: Buffer.byteLength(text) },
          features: [{ $type: 'app.bsky.richtext.facet#link', uri }],
        }],
        embed: { $type: 'app.bsky.embed.external', external: { ...card, thumb: blob } },
      },
    });
    expect(pds.closed).toEqual([bob.did, alice.did]);
  });

  it('refuses competing embeds before an upload or a write', async () => {
    const result = await BlueskyService.createPostWithCredentials(pds.credentials(alice), {
      text: 'Sky', external: card, images: [picture],
    });
    expect(result).toMatchObject({ status: 'refused', code: 'InvalidPost' });
    expect(pds.calls).toEqual([]);
  });

  it('checks identity without posting or fetching a profile, and closes the session', async () => {
    expect(await BlueskyService.checkSignIn(pds.credentials(alice))).toEqual({
      status: 'confirmed', did: alice.did, handle: alice.handle,
    });
    expect(pds.calls).toEqual(['com.atproto.server.createSession', 'com.atproto.server.deleteSession']);
    expect(pds.closed).toEqual([alice.did]);
  });

  it('rejects a different authenticated handle before sending', async () => {
    pds.options.onLogin = res => {
      const { handle, did, accessJwt, refreshJwt } = bob;
      res.end(JSON.stringify({ handle, did, accessJwt, refreshJwt }));
    };
    expect(await BlueskyService.createPostWithCredentials(pds.credentials(alice), { text: 'Sky' }))
      .toMatchObject({ status: 'refused', code: 'IdentityMismatch' });
    expect(rawCreates()).toBe(0);
  });

  it('refuses missing call credentials even when environment defaults exist', async () => {
    vi.stubEnv('BLUESKY_HANDLE', alice.handle);
    vi.stubEnv('BLUESKY_APP_PASSWORD', alice.appPassword);
    const credentials = pds.credentials(alice);
    expect(await BlueskyService.checkSignIn({ ...credentials, handle: '' }))
      .toMatchObject({ status: 'refused', code: 'MissingCredentials' });
    expect(await BlueskyService.createPostWithCredentials({ ...credentials, appPassword: ' ' }, { text: 'Sky' }))
      .toMatchObject({ status: 'refused', code: 'MissingCredentials' });
    expect(pds.calls).toEqual([]);
  });

  it('counts the final text in graphemes and preserves four ordered pictures with alt text and dimensions', async () => {
    const images = Array.from({ length: 4 }, (_, i) => ({
      data: Uint8Array.of(i + 1, 2, 3), mimeType: picture.mimeType,
      alt: picture.alt + ' ' + i, aspectRatio: { width: 4 + i, height: 3 + i },
    }));
    const text = '🌌'.repeat(287) + ' AI-generated';
    const credentials = pds.credentials(alice);
    for (const post of [
      { text: text + '!' }, { text, images: [...images, picture] },
      { text, images: [{ ...picture, aspectRatio: { width: 0, height: 3 } }] },
      { text, replyTo: { uri, cid } },
    ]) {
      expect(await BlueskyService.createPostWithCredentials(credentials, post))
        .toMatchObject({ status: 'refused', code: 'InvalidPost' });
    }
    expect(pds.calls).toEqual([]);
    expect(await BlueskyService.createPostWithCredentials(credentials, { text, images, langs: ['en'] }))
      .toMatchObject({ status: 'confirmed' });
    expect(pds.uploads).toEqual(images.map(({ data, mimeType }) => ({
      did: alice.did, bytes: [...data], type: mimeType,
    })));
    expect(pds.creates[0].record).toMatchObject({
      text, langs: ['en'],
      embed: {
        $type: 'app.bsky.embed.images',
        images: images.map(({ alt, aspectRatio, data }) => ({ alt, aspectRatio, image: uploadedBlob(data[0]) })),
      },
    });
  });

  it('keeps a safe upload error and closes the session without submitting a record', async () => {
    pds.options.onUpload = res => {
      res.writeHead(413).end(JSON.stringify({ error: 'BlobTooLarge', message: 'Image exceeds the size limit' }));
    };
    expect(await BlueskyService.createPostWithCredentials(pds.credentials(alice), {
      text: 'Sky', external: { ...card, thumb },
    })).toMatchObject({ status: 'refused', code: 'BlobTooLarge', httpStatus: 413 });
    expect(rawCreates()).toBe(0);
    expect(pds.closed).toEqual([alice.did]);
  });

  it('keeps a definite rejection after submission without exposing the server message', async () => {
    pds.options.onCreate = res => {
      res.writeHead(400).end(JSON.stringify({ error: 'InvalidRecord', message: 'Untrusted detail' }));
    };
    const result = await BlueskyService.createPostWithCredentials(pds.credentials(alice), { text: 'Sky' });
    expect(result).toMatchObject({ status: 'refused', code: 'InvalidRecord', httpStatus: 400 });
    expect(JSON.stringify(result)).not.toContain('Untrusted detail');
    expect(rawCreates()).toBe(1);
  });

  it('never follows a redirect that would repeat the create request', async () => {
    pds.options.onCreate = res => {
      res.writeHead(307, { location: '/xrpc/com.atproto.repo.createRecord' }).end();
    };
    expect(await BlueskyService.createPostWithCredentials(pds.credentials(alice), { text: 'Sky' }))
      .toMatchObject({ status: 'unknown' });
    expect(rawCreates()).toBe(1);
  });

  it('reports an unknown outcome when the reply is lost after acceptance, without a retry', async () => {
    pds.options.onCreate = res => res.destroy();
    expect(await BlueskyService.createPostWithCredentials(pds.credentials(alice), { text: 'Sky' }))
      .toMatchObject({ status: 'unknown' });
    expect(rawCreates()).toBe(1);
    expect(pds.creates).toHaveLength(1);
    expect(pds.closed).toEqual([alice.did]);
  });

  it('reports token expiry after submission as unknown without refreshing or retrying', async () => {
    pds.options.onCreate = res => {
      res.writeHead(400).end(JSON.stringify({ error: 'ExpiredToken', message: 'Token has expired' }));
    };
    expect(await BlueskyService.createPostWithCredentials(pds.credentials(alice), { text: 'Sky' }))
      .toMatchObject({ status: 'unknown', code: 'ExpiredToken', httpStatus: 400 });
    expect(pds.calls).not.toContain('com.atproto.server.refreshSession');
    expect(rawCreates()).toBe(1);
    expect(pds.creates).toHaveLength(1);
  });

  async function initialized() {
    const service = new BlueskyService(pds.credentials(alice));
    await service.initialize();
    return service;
  }

  it('discards sign-in messages even when they echo a trimmed app password', async () => {
    const credentials = { ...pds.credentials(alice), appPassword: alice.appPassword + ' ' };
    pds.options.onLogin = res => {
      res.writeHead(401).end(JSON.stringify({ error: 'AuthenticationRequired', message: credentials.appPassword.trim() }));
    };
    const failure = await BlueskyService.checkSignIn(credentials);
    expect(JSON.stringify(failure).includes(alice.appPassword)).toBe(false);
    expect(failure).toMatchObject({ status: 'refused', code: 'AuthenticationRequired', httpStatus: 401 });
    const service = new BlueskyService(credentials);
    const error = await service.initialize().catch(settle);
    expect((String(error.raw) + JSON.stringify(error)).includes(alice.appPassword)).toBe(false);
    expect(error).toMatchObject({ status: 'refused', code: 'AuthenticationRequired', httpStatus: 401 });
  });

  it('never copies a credential-shaped error name into the outcome', async () => {
    pds.options.onLogin = res => {
      res.writeHead(401).end(JSON.stringify({ error: 'Echo' + alice.appPassword.replaceAll('-', '') }));
    };
    const result = await BlueskyService.checkSignIn(pds.credentials(alice));
    expect(result.status === 'refused' && result.code === 'RequestFailed').toBe(true);
  });

  it('does not refresh or replay an initialized post when the server reports an expired token', async () => {
    const service = await initialized();
    pds.options.onCreate = res => {
      pds.options.onCreate = undefined;
      res.writeHead(400).end(JSON.stringify({ error: 'ExpiredToken', message: 'Token expired' }));
    };
    const result = await service.createPost('Sky', { external: card }).catch(settle);
    expect(rawCreates()).toBe(1);
    expect(pds.calls).not.toContain('com.atproto.server.refreshSession');
    expect(result).toMatchObject({ status: 'unknown', code: 'ExpiredToken', httpStatus: 400 });
  });

  it('refreshes a known expired session before submitting a record', async () => {
    const payload = Buffer.from(JSON.stringify({ exp: 1 })).toString('base64url');
    const accessJwt = 'header.' + payload + '.signature';
    pds.options.onLogin = res => {
      const { handle, did, refreshJwt } = alice;
      res.end(JSON.stringify({ handle, did, accessJwt, refreshJwt }));
    };
    const service = await initialized();
    const result = await service.createPost('Sky', { external: card }).catch(() => undefined);
    expect(pds.calls).toEqual([
      'com.atproto.server.createSession',
      'com.atproto.server.refreshSession',
      'com.atproto.server.getSession',
      'com.atproto.repo.createRecord',
    ]);
    expect(result?.uri).toBe(`at://${alice.did}/app.bsky.feed.post/${tid}`);
  });

  it('replaces initialized upload exceptions with a safe refusal', async () => {
    const service = await initialized();
    pds.options.onUpload = res => {
      res.writeHead(413).end(JSON.stringify({ error: 'BlobTooLarge', message: alice.accessJwt }));
    };
    const error = await service.createPost('Sky', { external: { ...card, thumb } }).catch(settle);
    expect((String(error) + JSON.stringify(error)).includes(alice.accessJwt)).toBe(false);
    expect(error).toMatchObject({ status: 'refused', code: 'BlobTooLarge', httpStatus: 413 });
    expect(rawCreates()).toBe(0);
  });

  it.each(['per-call', 'initialized', 'reply'])('sends just one %s create when the server answers 421 once', async path => {
    pds.options.onCreate = res => {
      pds.options.onCreate = undefined;
      res.writeHead(421).end(JSON.stringify({ error: 'MisdirectedRequest' }));
    };
    const ref = `at://${bob.did}/app.bsky.feed.post/sample`;
    const result = path === 'per-call'
      ? await BlueskyService.createPostWithCredentials(pds.credentials(alice), { text: 'Sky' })
      : path === 'reply'
        ? await (await initialized()).reply(ref, cid, ref, cid, 'Sky').catch(settle)
        : await (await initialized()).createPost('Sky', { external: card }).catch(settle);
    expect(rawCreates()).toBe(1);
    expect(result).toMatchObject({ status: 'unknown', httpStatus: 421 });
  });

  it('distinguishes an upload refusal from a lost create reply in the post tool', async () => {
    const tool = new BlueskyPostTool(await initialized());
    pds.options.onUpload = res => {
      res.writeHead(413).end(JSON.stringify({ error: 'BlobTooLarge', message: alice.accessJwt }));
    };
    const thumbPath = fileURLToPath(import.meta.url);
    const refused = await tool.execute({ text: 'Sky', external: { ...card, thumbPath } });
    expect(rawCreates()).toBe(0);
    pds.options.onCreate = res => res.destroy();
    const unknown = await tool.execute({ text: 'Sky', external: card });
    expect(rawCreates()).toBe(1);
    expect(refused).toMatchObject({ success: false, status: 'refused', code: 'BlobTooLarge', httpStatus: 413 });
    expect(unknown).toMatchObject({ success: false, status: 'unknown' });
    expect(refused.error).not.toBe(unknown.error);
    expect(JSON.stringify(refused).includes(alice.accessJwt)).toBe(false);
  });

  it('keeps the original card and thumbnail when another call reuses the object during sign-in', async () => {
    const bytes = Buffer.from(thumb.data);
    const external = { ...card, thumb: { ...thumb, data: bytes } };
    const first = BlueskyService.createPostWithCredentials(pds.credentials(alice), { text: 'Sky', external });
    bytes.fill(9);
    external.thumb = { ...thumb, data: Buffer.from([4, 5, 6]) };
    external.title = 'Other sky';
    const second = BlueskyService.createPostWithCredentials(pds.credentials(bob), { text: 'Sky', external });
    expect((await Promise.all([first, second])).map(r => r.status)).toEqual(['confirmed', 'confirmed']);
    expect(pds.uploads.find(u => u.did === alice.did)?.bytes).toEqual([...thumb.data]);
    expect(pds.uploads.find(u => u.did === bob.did)?.bytes).toEqual([4, 5, 6]);
    expect(pds.creates.find(c => c.did === alice.did)?.record.embed.external).toMatchObject(card);
  });

  it.each(['per-call', 'initialized'])('copies %s gallery bytes, descriptions, dimensions and languages before awaiting', async path => {
    const image = { ...picture, data: Buffer.from(picture.data), aspectRatio: { ...picture.aspectRatio } };
    const options = { images: [image], langs: ['en'] };
    const service = await initialized();
    const pending = path === 'per-call'
      ? BlueskyService.createPostWithCredentials(pds.credentials(alice), { text: 'Sky', ...options })
      : service.createPost('Sky', options);
    image.data.fill(9);
    image.alt = 'Other';
    image.aspectRatio.width = 42;
    options.langs[0] = 'fr';
    await pending;
    expect(pds.uploads[0].bytes).toEqual([...picture.data]);
    expect(pds.creates[0].record).toMatchObject({
      langs: ['en'], embed: { images: [{ alt: picture.alt, aspectRatio: picture.aspectRatio }] },
    });
  });

  it.each(['.', '..', 'x'.repeat(513), 'a/b', 'x%20'])('withholds invalid record key at index %#', async key => {
    pds.options.onCreate = res => {
      res.end(JSON.stringify({ uri: `at://${alice.did}/app.bsky.feed.post/${key}`, cid }));
    };
    const result = await BlueskyService.createPostWithCredentials(pds.credentials(alice), { text: 'Sky' });
    expect(result.status).toBe('unknown');
    expect(rawCreates()).toBe(1);
  });

  it.each([
    ['a raw blob CID', tid, blobCid],
    ['a 512-character mixed-case key', 'Aa0.-_:~'.repeat(64), cid],
    ['a key with the high bit set', 'kjzfcijpj2z2a', cid],
    ['an upper-case key', tid.toUpperCase(), cid],
    ['a 14-character key', tid + 'a', cid],
  ])('does not confirm a post identified by %s', async (_name, key, recordCid) => {
    pds.options.onCreate = res => {
      res.end(JSON.stringify({ uri: `at://${alice.did}/app.bsky.feed.post/${key}`, cid: recordCid }));
    };
    expect(await BlueskyService.createPostWithCredentials(pds.credentials(alice), { text: 'Sky' }))
      .toMatchObject({ status: 'unknown' });
    expect(rawCreates()).toBe(1);
  });

  it.each(['appPassword', 'accessJwt', 'refreshJwt'] as const)('discards an independent %s echo', async field => {
    pds.options.onCreate = res => {
      res.writeHead(503).end(JSON.stringify({ error: 'Unavailable', message: alice[field] }));
    };
    const result = await BlueskyService.createPostWithCredentials(pds.credentials(alice), { text: 'Sky' });
    expect(JSON.stringify(result).includes(alice[field])).toBe(false);
    expect(result).toMatchObject({ status: 'unknown', code: 'Unavailable', httpStatus: 503 });
    expect(rawCreates()).toBe(1);
  });

  it.each(['appPassword', 'accessJwt', 'refreshJwt'] as const)('withholds a record key containing a reformatted %s', async field => {
    pds.options.onCreate = res => {
      const key = alice[field].replaceAll('-', '').toUpperCase();
      res.end(JSON.stringify({ uri: `at://${alice.did}/app.bsky.feed.post/${key}`, cid }));
    };
    const result = await BlueskyService.createPostWithCredentials(pds.credentials(alice), { text: 'Sky' });
    expect(result.status).toBe('unknown');
  });

  it('counts combining marks with their base characters at the grapheme limit', async () => {
    const text = 'e\u0301'.repeat(300);
    const credentials = pds.credentials(alice);
    expect((await BlueskyService.createPostWithCredentials(credentials, { text: text + '!' })).status).toBe('refused');
    expect((await BlueskyService.createPostWithCredentials(credentials, { text })).status).toBe('confirmed');
    expect(rawCreates()).toBe(1);
    expect(pds.creates[0].record.text).toBe(text);
  });

  it('does not confirm a record from another repository', async () => {
    pds.options.onCreate = res => {
      res.end(JSON.stringify({ uri: `at://${bob.did}/app.bsky.feed.post/${tid}`, cid }));
    };
    expect(await BlueskyService.createPostWithCredentials(pds.credentials(alice), { text: 'Sky' }))
      .toMatchObject({ status: 'unknown' });
    expect(rawCreates()).toBe(1);
    expect(pds.creates).toHaveLength(1);
  });

  const expiredUpload = (res: ServerResponse) => {
    pds.options.onUpload = undefined;
    res.writeHead(400).end(JSON.stringify({ error: 'ExpiredToken', message: 'Token has expired' }));
  };

  it.each(['per-call', 'initialized'])('never refreshes a %s session into another account during an upload', async path => {
    pds.options.onUpload = expiredUpload;
    pds.options.onRefresh = res => {
      const { handle, did, accessJwt, refreshJwt } = bob;
      res.end(JSON.stringify({ handle, did, accessJwt, refreshJwt }));
    };
    const external = { ...card, thumb };
    let result: unknown;
    if (path === 'per-call') {
      result = await BlueskyService.createPostWithCredentials(pds.credentials(alice), { text: 'Sky', external });
    } else {
      const service = await initialized();
      result = await service.createPost('Sky', { external }).catch(settle);
      // A later post from the same service must not come from the other account.
      await service.createPost('Sky').catch(() => undefined);
    }
    expect(result).toMatchObject({ status: 'refused', code: 'ExpiredToken', httpStatus: 400 });
    expect(pds.uploads.map(u => u.did)).toEqual([alice.did]);
    expect(pds.creates.filter(c => c.did !== alice.did)).toEqual([]);
    expect(pds.calls).not.toContain('com.atproto.server.refreshSession');
  });

  it('refuses an initialized service whose sign-in returns another account', async () => {
    pds.options.onLogin = res => {
      const { handle, did, accessJwt, refreshJwt } = bob;
      res.end(JSON.stringify({ handle, did, accessJwt, refreshJwt }));
    };
    const service = new BlueskyService(pds.credentials(alice));
    const started = await service.initialize().then(() => undefined, settle);
    const result = await service.createPost('Sky').catch(settle);
    expect(started).toMatchObject({ status: 'refused', code: 'IdentityMismatch' });
    expect(result).toMatchObject({ status: 'refused' });
    expect(rawCreates()).toBe(0);
  });

  // An expired token whose letters, once punctuation is dropped, fit inside a record CID.
  const staleToken = 'earlier.eyJleHAiOjEgfQ.session';
  const staleKey = staleToken.replaceAll('.', '').toLowerCase();
  const cidCarrying = (key: string) => 'bafyrei' + key + 'a'.repeat(52 - key.length);

  it('keeps a token from before a pre-send refresh out of the outcome', async () => {
    pds.options.onLogin = res => {
      const { handle, did, refreshJwt } = alice;
      res.end(JSON.stringify({ handle, did, accessJwt: staleToken, refreshJwt }));
    };
    pds.options.onCreate = res => {
      res.end(JSON.stringify({ uri: `at://${alice.did}/app.bsky.feed.post/${tid}`, cid: cidCarrying(staleKey) }));
    };
    const result = await BlueskyService.createPostWithCredentials(pds.credentials(alice), { text: 'Sky' });
    expect(pds.calls).toContain('com.atproto.server.refreshSession');
    expect(result).toMatchObject({ status: 'unknown', code: 'Unconfirmed' });
    expect(JSON.stringify(result)).not.toContain(staleKey);
  });

  it('keeps a token from an earlier initialized session out of a later outcome', async () => {
    const first = 'firstsessionaccesstoken';
    pds.sessions.set(first, alice);
    pds.options.onLogin = res => {
      pds.options.onLogin = undefined;
      const { handle, did, refreshJwt } = alice;
      res.end(JSON.stringify({ handle, did, accessJwt: first, refreshJwt }));
    };
    const service = await initialized();
    await service.initialize();
    pds.options.onCreate = res => {
      res.end(JSON.stringify({ uri: `at://${alice.did}/app.bsky.feed.post/${tid}`, cid: cidCarrying(first) }));
    };
    const result = await service.createPost('Sky').catch(settle);
    expect(result).toMatchObject({ status: 'unknown', code: 'Unconfirmed' });
    expect(String(result) + JSON.stringify(result)).not.toContain(first);
  });

  it('does not confirm a sign-in whose DID carries the access token', async () => {
    pds.options.onLogin = res => {
      const { handle, accessJwt, refreshJwt } = alice;
      res.end(JSON.stringify({ handle, did: 'did:plc:' + accessJwt, accessJwt, refreshJwt }));
    };
    const result = await BlueskyService.checkSignIn(pds.credentials(alice));
    expect(result).toMatchObject({ status: 'refused', code: 'IdentityMismatch' });
    expect(JSON.stringify(result)).not.toContain(alice.accessJwt);
  });

  it.each(['per-call', 'initialized'])('refuses a %s pre-send refresh that switches to another repository', async path => {
    pds.options.onLogin = res => {
      const { handle, did, refreshJwt } = alice;
      res.end(JSON.stringify({ handle, did, accessJwt: jwt(1), refreshJwt }));
    };
    pds.options.onRefresh = res => {
      res.end(JSON.stringify({ handle: alice.handle, did: bob.did, accessJwt: bob.accessJwt, refreshJwt: bob.refreshJwt }));
    };
    const post = { text: 'Sky', external: { ...card, thumb } };
    const result = path === 'per-call'
      ? await BlueskyService.createPostWithCredentials(pds.credentials(alice), post)
      : await (await initialized()).createPost(post.text, { external: post.external }).catch(settle);
    expect(pds.calls).toContain('com.atproto.server.refreshSession');
    expect(result).toMatchObject({ status: 'refused', code: 'IdentityMismatch' });
    expect(pds.uploads).toEqual([]);
    expect(rawCreates()).toBe(0);
    expect(JSON.stringify(result)).not.toContain(bob.accessJwt);
  });

  it('does not confirm a record CID that carries the app password', async () => {
    const appPassword = 'abcd-efgh-ijkl-mnop';
    pds.options.onLogin = res => {
      const { handle, did, accessJwt, refreshJwt } = alice;
      res.end(JSON.stringify({ handle, did, accessJwt, refreshJwt }));
    };
    pds.options.onCreate = res => {
      res.end(JSON.stringify({ uri: `at://${alice.did}/app.bsky.feed.post/${tid}`, cid: cidCarrying('abcdefghijklmnop') }));
    };
    const result = await BlueskyService.createPostWithCredentials({ ...pds.credentials(alice), appPassword }, { text: 'Sky' });
    expect(result).toMatchObject({ status: 'unknown', code: 'Unconfirmed' });
    expect(JSON.stringify(result)).not.toContain('abcdefghijklmnop');
    expect(rawCreates()).toBe(1);
  });

  it.each(['fetch', 'UNDICI', 'net,tls', 'http2', 'WebSocket'])('refuses to sign in or send while NODE_DEBUG=%s', async value => {
    const service = await initialized();
    pds.calls.length = 0;
    vi.stubEnv('NODE_DEBUG', value);
    const refusal = { status: 'refused', code: 'DiagnosticsEnabled' };
    expect(await BlueskyService.checkSignIn(pds.credentials(alice))).toMatchObject(refusal);
    expect(await BlueskyService.createPostWithCredentials(pds.credentials(alice), { text: 'Sky' })).toMatchObject(refusal);
    expect(await service.createPost('Sky', { external: { ...card, thumb } }).catch(settle)).toMatchObject(refusal);
    expect(pds.calls).toEqual([]);
  });

  it('refuses to sign in or send while a request diagnostics channel has a subscriber', async () => {
    const service = await initialized();
    pds.calls.length = 0;
    const listener = () => {};
    diagnosticsChannel.subscribe('undici:client:sendHeaders', listener);
    try {
      const refusal = { status: 'refused', code: 'DiagnosticsEnabled' };
      expect(await BlueskyService.checkSignIn(pds.credentials(alice))).toMatchObject(refusal);
      expect(await service.createPost('Sky').catch(settle)).toMatchObject(refusal);
    } finally {
      diagnosticsChannel.unsubscribe('undici:client:sendHeaders', listener);
    }
    expect(pds.calls).toEqual([]);
  });

  it.each([
    ['the access token', () => alice.accessJwt],
    ['part of the refresh token', () => alice.refreshJwt.slice(0, 18)],
    ['part of the app password', () => alice.appPassword.slice(-12)],
  ])('refuses a server endpoint whose host carries %s', async (_name, secret) => {
    pds.options.onLogin = res => {
      const { handle, did, accessJwt, refreshJwt } = alice;
      const didDoc = {
        id: did,
        service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: `https://${secret()}.invalid` }],
      };
      res.end(JSON.stringify({ handle, did, accessJwt, refreshJwt, didDoc }));
    };
    const signIn = await BlueskyService.checkSignIn(pds.credentials(alice));
    const post = await BlueskyService.createPostWithCredentials(pds.credentials(alice), { text: 'Sky' });
    for (const result of [signIn, post]) {
      expect(result).toMatchObject({ status: 'refused', code: 'UnsafeServer' });
      expect(JSON.stringify(result).includes(secret())).toBe(false);
    }
    expect(pds.closed).toEqual([alice.did, alice.did]);
  });

  it.each([
    ['HTTP 202', 202, {}],
    ['an error field', 200, { error: 'InvalidRecord' }],
  ])('does not confirm a create answered with %s', async (_name, status, extra) => {
    pds.options.onCreate = res => {
      res.writeHead(status).end(JSON.stringify({ uri: `at://${alice.did}/app.bsky.feed.post/${tid}`, cid, ...extra }));
    };
    expect(await BlueskyService.createPostWithCredentials(pds.credentials(alice), { text: 'Sky' }))
      .toMatchObject({ status: 'unknown' });
    expect(rawCreates()).toBe(1);
  });

  it('requires an SDK version whose Agent accepts a session identity', async () => {
    // Agent({ did, fetchHandler }) arrived in @atproto/api 0.13.4.
    const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
    const [, minor, patch] = /^\^0\.(\d+)\.(\d+)$/.exec(manifest.dependencies['@atproto/api']) ?? [];
    expect(Number(minor) > 13 || (Number(minor) === 13 && Number(patch) >= 4)).toBe(true);
  });

  it.each([
    ['blank tokens', '  ', '\t'],
    ['a blank access token', ' ', alice.refreshJwt],
    ['a blank refresh token', alice.accessJwt, '\n'],
  ])('refuses a sign-in that returns %s', async (_name, accessJwt, refreshJwt) => {
    pds.options.onLogin = res => {
      const { handle, did } = alice;
      res.end(JSON.stringify({ handle, did, accessJwt, refreshJwt }));
    };
    expect(await BlueskyService.checkSignIn(pds.credentials(alice))).toMatchObject({ status: 'refused' });
    expect(await BlueskyService.createPostWithCredentials(pds.credentials(alice), { text: 'Sky' }))
      .toMatchObject({ status: 'refused' });
    expect(rawCreates()).toBe(0);
  });

  it('keeps a recognised safe server explanation in fixed wording and drops any other', async () => {
    const post = { text: 'Sky', external: { ...card, thumb } };
    pds.options.onUpload = res => {
      res.writeHead(400).end(JSON.stringify({
        error: 'InvalidRequest', message: 'This file is too large. It is 2.1MB but the maximum size is 1MB.',
      }));
    };
    expect(await BlueskyService.createPostWithCredentials(pds.credentials(alice), post)).toEqual({
      status: 'refused', code: 'InvalidRequest', httpStatus: 400, message: 'The upload exceeds the server size limit.',
    });
    pds.options.onUpload = res => {
      res.writeHead(400).end(JSON.stringify({ error: 'InvalidRequest', message: 'Rejected ' + alice.accessJwt }));
    };
    const other = await BlueskyService.createPostWithCredentials(pds.credentials(alice), post);
    expect(other).toMatchObject({ status: 'refused', code: 'InvalidRequest', httpStatus: 400 });
    expect(other.status === 'refused' && other.message).not.toMatch(/size limit|Rejected/);
    expect(JSON.stringify(other).includes(alice.accessJwt)).toBe(false);
    expect(rawCreates()).toBe(0);
  });

  it('sends gallery alt text and dimensions from the post tool', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bluesky-gallery-'));
    try {
      const path = join(dir, 'map.png');
      await writeFile(path, Uint8Array.of(7, 8, 9));
      const tool = new BlueskyPostTool(await initialized());
      const result = await tool.execute({
        text: 'Sky', images: [{ path, alt: 'Western horizon at dusk', aspectRatio: { width: 16, height: 9 } }],
      });
      expect(result).toMatchObject({ success: true, status: 'confirmed' });
      expect(pds.uploads).toEqual([{ did: alice.did, bytes: [7, 8, 9], type: 'image/png' }]);
      expect(pds.creates[0].record.embed).toEqual({
        $type: 'app.bsky.embed.images',
        images: [{ alt: 'Western horizon at dusk', aspectRatio: { width: 16, height: 9 }, image: uploadedBlob(7) }],
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('sends an upload once when the server answers 421', async () => {
    pds.options.onUpload = res => {
      pds.options.onUpload = undefined;
      res.writeHead(421).end(JSON.stringify({ error: 'MisdirectedRequest' }));
    };
    const result = await BlueskyService.createPostWithCredentials(pds.credentials(alice), {
      text: 'Sky', external: { ...card, thumb },
    });
    expect(pds.calls.filter(m => m === 'com.atproto.repo.uploadBlob')).toHaveLength(1);
    expect(pds.uploads).toHaveLength(1);
    expect(result).toMatchObject({ status: 'refused', code: 'MisdirectedRequest', httpStatus: 421 });
    expect(rawCreates()).toBe(0);
  });

  it.each(['subscriber', 'NODE_DEBUG'])('keeps sign-in and reads working with a request %s, and refuses only posting', async trigger => {
    // OpenTelemetry's undici instrumentation subscribes to this channel when it is constructed.
    const listener = () => {};
    if (trigger === 'subscriber') diagnosticsChannel.subscribe('undici:request:create', listener);
    else vi.stubEnv('NODE_DEBUG', 'fetch');
    try {
      const service = new BlueskyService(pds.credentials(alice));
      await service.initialize();
      expect(service.isRunning).toBe(true);
      expect(await service.getTimeline()).toEqual({ posts: [], cursor: undefined });
      const refusal = { status: 'refused', code: 'DiagnosticsEnabled' };
      expect(await service.createPost('Sky').catch(settle)).toMatchObject(refusal);
      expect(await BlueskyService.checkSignIn(pds.credentials(alice))).toMatchObject(refusal);
      expect(await BlueskyService.createPostWithCredentials(pds.credentials(alice), { text: 'Sky' })).toMatchObject(refusal);
    } finally {
      diagnosticsChannel.unsubscribe('undici:request:create', listener);
    }
    expect(pds.calls.filter(m => m === 'com.atproto.server.createSession')).toHaveLength(1);
    expect(rawCreates()).toBe(0);
  });

  it('refuses a server address that carries a user name or password', async () => {
    pds.options.onLogin = res => {
      const { handle, did, accessJwt, refreshJwt } = alice;
      const didDoc = {
        id: did,
        service: [{
          id: '#atproto_pds', type: 'AtprotoPersonalDataServer',
          serviceEndpoint: `https://${accessJwt}@pds.example.invalid`,
        }],
      };
      res.end(JSON.stringify({ handle, did, accessJwt, refreshJwt, didDoc }));
    };
    const signIn = await BlueskyService.checkSignIn(pds.credentials(alice));
    const started = await new BlueskyService(pds.credentials(alice)).initialize().catch(settle);
    const service = pds.credentials(alice).service.replace('http://', 'http://user:secret@');
    const configured = await BlueskyService.checkSignIn({ ...pds.credentials(alice), service });
    for (const result of [signIn, started, configured]) {
      expect(result).toMatchObject({ status: 'refused', code: 'UnsafeServer' });
      expect(String(result) + JSON.stringify(result)).not.toContain(alice.accessJwt);
    }
  });

  it('accepts a local server by loopback name and refuses other plain HTTP servers', async () => {
    const local = await startServer('localhost');
    try {
      expect(await BlueskyService.checkSignIn(local.credentials(alice)))
        .toMatchObject({ status: 'confirmed', did: alice.did });
    } finally {
      local.close();
    }
    const remote = { ...pds.credentials(alice), service: 'http://pds.example.invalid' };
    expect(await BlueskyService.checkSignIn(remote)).toMatchObject({ status: 'refused', code: 'UnsafeServer' });
    expect(await new BlueskyService(remote).initialize().catch(settle))
      .toMatchObject({ status: 'refused', code: 'UnsafeServer' });
  });

  it.each(['per-call', 'initialized'])('carries the %s rate limit reset time on a 429 refusal', async path => {
    pds.options.onCreate = res => {
      res.writeHead(429, { 'ratelimit-reset': '1700000000' })
        .end(JSON.stringify({ error: 'RateLimitExceeded', message: 'Rate Limit Exceeded' }));
    };
    const result = path === 'per-call'
      ? await BlueskyService.createPostWithCredentials(pds.credentials(alice), { text: 'Sky' })
      : await (await initialized()).createPost('Sky').catch(settle);
    expect(result).toMatchObject({
      status: 'refused', code: 'RateLimitExceeded', httpStatus: 429, rateLimitReset: 1700000000,
    });
    expect(rawCreates()).toBe(1);
  });

  it('keeps the SDK error class, status and headers that an existing caller catches', async () => {
    const service = await initialized();
    pds.options.onCreate = res => {
      res.writeHead(429, { 'ratelimit-reset': '1700000000', 'x-echo': 'token ' + alice.accessJwt })
        .end(JSON.stringify({ error: 'RateLimitExceeded', message: 'Rate Limit Exceeded' }));
    };
    let resetAt: string | undefined;
    const backOff = (value: string) => { resetAt = value; };
    let caught: any;
    try { await service.createPost('Sky') } catch (e: any) { caught = e; if (e.status === 429) backOff(e.headers['ratelimit-reset']) }
    expect(resetAt).toBe('1700000000');
    expect(caught).toBeInstanceOf(XRPCError);
    expect(caught).toMatchObject({ error: 'RateLimitExceeded', outcome: 'refused', code: 'RateLimitExceeded', httpStatus: 429 });
    expect(String(caught) + JSON.stringify(caught)).not.toContain(alice.accessJwt);
    expect(rawCreates()).toBe(1);

    pds.options.onLogin = res => {
      res.writeHead(401).end(JSON.stringify({ error: 'AuthenticationRequired', message: 'Invalid identifier or password' }));
    };
    const signIn = await new BlueskyService(pds.credentials(alice)).initialize().catch(e => e);
    expect(signIn).toBeInstanceOf(XRPCError);
    expect(signIn).toMatchObject({ status: 401, error: 'AuthenticationRequired', outcome: 'refused' });
  });

  it('accepts an email identifier by binding to the DID the sign-in returns', async () => {
    let email: string | undefined;
    pds.options.onLogin = res => {
      const { handle, did, accessJwt, refreshJwt } = alice;
      res.end(JSON.stringify({ handle, did, accessJwt, refreshJwt, ...(email && { email }) }));
    };
    const credentials = { ...pds.credentials(alice), handle: 'alice@example.com' };
    expect(await BlueskyService.checkSignIn(credentials))
      .toEqual({ status: 'confirmed', did: alice.did, handle: alice.handle });
    const service = new BlueskyService(credentials);
    await service.initialize();
    expect(await service.createPost('Sky')).toMatchObject({ uri: `at://${alice.did}/app.bsky.feed.post/${tid}` });
    email = 'someone@example.com';
    expect(await BlueskyService.checkSignIn(credentials)).toMatchObject({ status: 'refused', code: 'IdentityMismatch' });
    expect(rawCreates()).toBe(1);
  });

  it('accepts a local server at [::1]', async () => {
    const local = await startServer('::1');
    try {
      expect(await BlueskyService.checkSignIn(local.credentials(alice)))
        .toMatchObject({ status: 'confirmed', did: alice.did });
    } finally {
      local.close();
    }
  });

  it('does not show a refused sign-in cleanup to a header subscriber', async () => {
    const seen: string[] = [];
    const listener = (message: any) => { seen.push(String(message.headers)); };
    pds.options.onLogin = res => {
      const { did, accessJwt, refreshJwt } = alice;
      res.end(JSON.stringify({ handle: 'other.example', did, accessJwt, refreshJwt }));
    };
    diagnosticsChannel.subscribe('undici:client:sendHeaders', listener);
    let started: any;
    try {
      started = await new BlueskyService(pds.credentials(alice)).initialize().catch(settle);
    } finally {
      diagnosticsChannel.unsubscribe('undici:client:sendHeaders', listener);
    }
    expect(started).toMatchObject({ status: 'refused', code: 'IdentityMismatch' });
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.join('\n')).not.toContain(alice.refreshJwt);
    expect(pds.calls).not.toContain('com.atproto.server.deleteSession');
  });

  it.each(['undici:request:bodyChunkSent', 'undici:request:bodyChunkReceived'])('refuses to initialize while %s has a subscriber', async name => {
    const listener = () => {};
    diagnosticsChannel.subscribe(name, listener);
    let started: any;
    try {
      started = await new BlueskyService(pds.credentials(alice)).initialize().catch(settle);
    } finally {
      diagnosticsChannel.unsubscribe(name, listener);
    }
    expect(started).toMatchObject({ status: 'refused', code: 'DiagnosticsEnabled' });
    expect(pds.calls).toEqual([]);
  });

  it.each([
    'undici:client:beforeConnect', 'undici:client:connected', 'undici:client:connectError',
    'undici:client:sendHeaders', 'undici:request:create', 'undici:request:bodySent',
    'undici:request:headers', 'undici:request:trailers', 'undici:request:error',
    'undici:request:bodyChunkSent', 'undici:request:bodyChunkReceived', 'undici:proxy:connected',
    'undici:websocket:open', 'undici:websocket:close', 'undici:websocket:socket_error',
    'undici:websocket:ping', 'undici:websocket:pong',
  ])('refuses to sign in or post while %s has a subscriber', async name => {
    const service = await initialized();
    pds.calls.length = 0;
    const listener = () => {};
    diagnosticsChannel.subscribe(name, listener);
    try {
      const refusal = { status: 'refused', code: 'DiagnosticsEnabled' };
      expect(await BlueskyService.checkSignIn(pds.credentials(alice))).toMatchObject(refusal);
      expect(await BlueskyService.createPostWithCredentials(pds.credentials(alice), { text: 'Sky' })).toMatchObject(refusal);
      expect(await service.createPost('Sky').catch(settle)).toMatchObject(refusal);
      expect(await service.reply(`at://${bob.did}/app.bsky.feed.post/${tid}`, cid, `at://${bob.did}/app.bsky.feed.post/${tid}`, cid, 'Sky')
        .catch(settle)).toMatchObject(refusal);
    } finally {
      diagnosticsChannel.unsubscribe(name, listener);
    }
    expect(pds.calls).toEqual([]);
  });

  describe('with an app password whose letters fit in an identifier', () => {
    const appPassword = 'abcd-efgh-ijkl-mnop';
    const fragment = 'abcdefghijklmno';

    it('refuses a sign-in whose DID carries most of the app password', async () => {
      pds.options.onLogin = res => {
        const { handle, accessJwt, refreshJwt } = alice;
        res.end(JSON.stringify({ handle, did: 'did:plc:' + fragment, accessJwt, refreshJwt }));
      };
      const result = await BlueskyService.checkSignIn({ ...pds.credentials(alice), appPassword });
      expect(result).toMatchObject({ status: 'refused', code: 'IdentityMismatch' });
      expect(JSON.stringify(result)).not.toContain(fragment);
    });

    it('does not confirm a post whose CID carries most of the app password', async () => {
      pds.options.onLogin = res => {
        const { handle, did, accessJwt, refreshJwt } = alice;
        res.end(JSON.stringify({ handle, did, accessJwt, refreshJwt }));
      };
      pds.options.onCreate = res => {
        res.end(JSON.stringify({ uri: `at://${alice.did}/app.bsky.feed.post/${tid}`, cid: 'bafyrei' + fragment + 'a'.repeat(37) }));
      };
      const result = await BlueskyService.createPostWithCredentials({ ...pds.credentials(alice), appPassword }, { text: 'Sky' });
      expect(result).toMatchObject({ status: 'unknown', code: 'Unconfirmed' });
      expect(JSON.stringify(result)).not.toContain(fragment);
      expect(rawCreates()).toBe(1);
    });
  });

  it('reports an unsafe server met during a read with its own code', async () => {
    const service = await initialized();
    pds.options.onTimeline = res => {
      pds.options.onTimeline = undefined;
      res.writeHead(400).end(JSON.stringify({ error: 'ExpiredToken', message: 'Token has expired' }));
    };
    pds.options.onRefresh = res => {
      // The SDK repeats a read only after a refresh that changes the token.
      const { handle, did, refreshJwt } = alice;
      const didDoc = {
        id: did,
        service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: 'http://pds.example.invalid' }],
      };
      res.end(JSON.stringify({ handle, did, accessJwt: randomUUID(), refreshJwt, didDoc }));
    };
    const error = await service.getTimeline().catch(e => e);
    expect(error).toBeInstanceOf(XRPCError);
    expect(error).toMatchObject({ code: 'UnsafeServer', outcome: 'refused' });
  });

  it('sends picture dimensions supplied through getters', async () => {
    class Ratio {
      get width() { return 16; }
      get height() { return 9; }
    }
    const image = { ...thumb, alt: 'Dusk', aspectRatio: new Ratio() };
    expect(await BlueskyService.createPostWithCredentials(pds.credentials(alice), { text: 'Sky', images: [image] }))
      .toMatchObject({ status: 'confirmed' });
    expect(pds.creates[0].record.embed.images[0].aspectRatio).toEqual({ width: 16, height: 9 });
  });

  it('returns the handle of the session that wrote the post', async () => {
    pds.options.onLogin = res => {
      const { handle, did, refreshJwt } = alice;
      res.end(JSON.stringify({ handle, did, accessJwt: jwt(1), refreshJwt }));
    };
    pds.options.onRefresh = res => {
      const { did, accessJwt, refreshJwt } = alice;
      res.end(JSON.stringify({ handle: 'sky.example', did, accessJwt, refreshJwt }));
    };
    const result = await BlueskyService.createPostWithCredentials({ ...pds.credentials(alice), handle: alice.did }, { text: 'Sky' });
    expect(pds.calls).toContain('com.atproto.server.refreshSession');
    expect(result).toMatchObject({
      status: 'confirmed', did: alice.did, handle: 'sky.example',
      url: `https://bsky.app/profile/sky.example/post/${tid}`,
    });
  });

  it('keeps the HTTP status the sign-in server sent', async () => {
    pds.options.onLogin = res => {
      res.writeHead(422).end(JSON.stringify({ error: 'InvalidRequest', message: 'Unprocessable' }));
    };
    expect(await BlueskyService.checkSignIn(pds.credentials(alice)))
      .toMatchObject({ status: 'refused', code: 'InvalidRequest', httpStatus: 422 });
    expect(await new BlueskyService(pds.credentials(alice)).initialize().catch(settle))
      .toMatchObject({ status: 'refused', code: 'InvalidRequest', httpStatus: 422 });
  });

  it('does not let a superseded initialize install its session', async () => {
    const answered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    pds.options.onLogin = async res => {
      pds.options.onLogin = undefined;
      answered.resolve();
      await release.promise;
      const { handle, did, accessJwt, refreshJwt } = alice;
      res.end(JSON.stringify({ handle, did, accessJwt, refreshJwt }));
    };
    const service = new BlueskyService(pds.credentials(alice));
    const pending = service.initialize().catch(settle);
    await answered.promise;
    await service.shutdown();
    release.resolve();
    expect(await pending).toMatchObject({ status: 'refused', code: 'Superseded' });
    expect(service.isRunning).toBe(false);
    await expect(service.createPost('Sky')).rejects.toThrow('not initialized');
    expect(pds.closed).toEqual([alice.did]);
    expect(rawCreates()).toBe(0);
  });

  it.each(['per-call', 'initialized'])('keeps a %s rate limit on the pre-send refresh', async path => {
    pds.options.onLogin = res => {
      const { handle, did, refreshJwt } = alice;
      res.end(JSON.stringify({ handle, did, accessJwt: jwt(1), refreshJwt }));
    };
    pds.options.onRefresh = res => {
      res.writeHead(429, { 'ratelimit-reset': '1700000000' })
        .end(JSON.stringify({ error: 'RateLimitExceeded', message: 'Rate Limit Exceeded' }));
    };
    const post = { text: 'Sky', external: { ...card, thumb } };
    const result = path === 'per-call'
      ? await BlueskyService.createPostWithCredentials(pds.credentials(alice), post)
      : await (await initialized()).createPost(post.text, { external: post.external }).catch(settle);
    expect(result).toMatchObject({
      status: 'refused', code: 'RateLimitExceeded', httpStatus: 429, rateLimitReset: 1700000000,
    });
    expect(pds.uploads).toEqual([]);
    expect(rawCreates()).toBe(0);
  });

  it('reports a create reply cut off after its status as unknown', async () => {
    pds.options.onCreate = res => {
      res.writeHead(400, { 'content-length': '200' });
      res.write('{"error":', () => res.destroy());
    };
    expect(await BlueskyService.createPostWithCredentials(pds.credentials(alice), { text: 'Sky' }))
      .toMatchObject({ status: 'unknown' });
    expect(rawCreates()).toBe(1);
  });

  it('does not let an initialize followed by a shutdown in the same turn install its session', async () => {
    const service = new BlueskyService(pds.credentials(alice));
    const pending = service.initialize().catch(settle);
    await service.shutdown();
    expect(await pending).toMatchObject({ status: 'refused', code: 'Superseded' });
    expect(service.isRunning).toBe(false);
    await expect(service.createPost('Sky')).rejects.toThrow('not initialized');
    expect(rawCreates()).toBe(0);
  });

  it('keeps the later of two same-turn initialize calls running when the earlier is refused afterwards', async () => {
    const held = Promise.withResolvers<ServerResponse>();
    const answered = Promise.withResolvers<void>();
    let logins = 0;
    pds.options.onLogin = res => {
      if (++logins === 1) return held.resolve(res);
      const { handle, did, accessJwt, refreshJwt } = alice;
      res.end(JSON.stringify({ handle, did, accessJwt, refreshJwt }), () => answered.resolve());
    };
    const service = new BlueskyService(pds.credentials(alice));
    const settled = Promise.allSettled([service.initialize(), service.initialize()]);
    const first = await held.promise;
    await answered.promise;
    // Let the answered sign-in finish before the held one is refused.
    await new Promise(resolve => setTimeout(resolve, 100));
    first.writeHead(429).end(JSON.stringify({ error: 'RateLimitExceeded', message: 'Rate Limit Exceeded' }));
    const [earlier, later] = await settled;
    expect(earlier.status).toBe('rejected');
    expect(service.isRunning).toBe(later.status === 'fulfilled');
    if (later.status === 'fulfilled') {
      expect(await service.createPost('Sky')).toMatchObject({ uri: `at://${alice.did}/app.bsky.feed.post/${tid}` });
    }
  });

  it('accepts an account password that shares letters with the public handle', async () => {
    const appPassword = 'aliceexample-2024';
    pds.options.onLogin = res => {
      const { handle, did, accessJwt, refreshJwt } = alice;
      res.end(JSON.stringify({ handle, did, accessJwt, refreshJwt }));
    };
    const credentials = { ...pds.credentials(alice), appPassword };
    expect(await BlueskyService.checkSignIn(credentials))
      .toEqual({ status: 'confirmed', did: alice.did, handle: alice.handle });
    const service = new BlueskyService(credentials);
    await service.initialize();
    expect(await service.createPost('Sky')).toMatchObject({ uri: `at://${alice.did}/app.bsky.feed.post/${tid}` });

    // The same rule holds for a server name that shares those letters.
    const local = await startServer('localhost');
    local.options.onLogin = res => {
      const { did, accessJwt, refreshJwt } = alice;
      res.end(JSON.stringify({ handle: 'localhost.example', did, accessJwt, refreshJwt }));
    };
    try {
      expect(await BlueskyService.checkSignIn({
        ...local.credentials(alice), handle: 'localhost.example', appPassword: 'localhost-2024',
      })).toMatchObject({ status: 'confirmed', did: alice.did });
    } finally {
      local.close();
    }
  });

  it.each(['per-call', 'initialized'])('builds the %s post URL from the DID when the server has no valid handle', async path => {
    pds.options.onLogin = res => {
      const { did, accessJwt, refreshJwt } = alice;
      res.end(JSON.stringify({ handle: 'handle.invalid', did, accessJwt, refreshJwt }));
    };
    const credentials = { ...pds.credentials(alice), handle: alice.did };
    const url = `https://bsky.app/profile/${alice.did}/post/${tid}`;
    if (path === 'per-call') {
      expect(await BlueskyService.createPostWithCredentials(credentials, { text: 'Sky' }))
        .toMatchObject({ status: 'confirmed', did: alice.did, url });
    } else {
      const service = new BlueskyService(credentials);
      await service.initialize();
      expect(await service.createPost('Sky')).toMatchObject({ url });
    }
  });
});

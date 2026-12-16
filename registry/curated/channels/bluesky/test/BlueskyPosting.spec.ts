import { RichText } from '@atproto/api';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { createServer, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BlueskyPostTool, BlueskyService, type BlueskyConfig } from '../src/index.js';

// Exercise the real SDK, including its session, blob serialization and facet detection.
const uri = 'https://example.com/skies';
const card = { uri, title: 'Night skies', description: 'A field guide' };
const thumb = { data: Uint8Array.of(1, 2, 3), mimeType: 'image/png' };
const picture = { ...thumb, alt: 'AI-generated map of the sky', aspectRatio: { width: 4, height: 3 } };
const cid = 'bafkrei' + 'a'.repeat(52);
const blob = { $type: 'blob', ref: { $link: cid }, mimeType: thumb.mimeType, size: 3 };

function uploadedBlob(firstByte: number) {
  const link = 'bafkrei' + 'a'.repeat(5) + ('abcd'[firstByte - 1] ?? 'e') + 'a'.repeat(46);
  return { ...blob, ref: { $link: link } };
}

function identity(handle: string, did: string) {
  return { handle, did, appPassword: randomUUID(), accessJwt: randomUUID(), refreshJwt: randomUUID() };
}

const alice = identity('alice.example', 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa');
const bob = identity('bob.example', 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb');

async function startServer() {
  const renewed = randomUUID();
  const calls: string[] = [];
  const closed: string[] = [];
  const uploads: { did: string; bytes: number[]; type?: string }[] = [];
  const creates: { did: string; repo: string; collection: string; record: any }[] = [];
  const options: {
    beforeUpload?: () => Promise<void>;
    onCreate?: (res: ServerResponse) => void;
    onUpload?: (res: ServerResponse) => void;
    onLogin?: (res: ServerResponse) => void;
  } = {};
  const server = createServer(async (req, res) => {
    const method = req.url!.split('/').pop()!;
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
    if (method === 'com.atproto.server.refreshSession' && req.headers.authorization === 'Bearer ' + alice.refreshJwt) {
      const { handle, did, refreshJwt } = alice;
      res.end(JSON.stringify({ handle, did, refreshJwt, accessJwt: renewed }));
      return;
    }
    const author = req.headers.authorization === 'Bearer ' + renewed
      ? alice : [alice, bob].find(u => req.headers.authorization === 'Bearer ' + u.accessJwt);
    if (author && method === 'com.atproto.repo.uploadBlob') {
      uploads.push({ did: author.did, bytes: [...body], type: req.headers['content-type'] });
      if (options.onUpload) return options.onUpload(res);
      await options.beforeUpload?.();
      res.end(JSON.stringify({ blob: uploadedBlob(body[0]) }));
      return;
    }
    if (author && method === 'com.atproto.repo.createRecord') {
      const { repo, collection, record } = JSON.parse(body.toString());
      creates.push({ did: author.did, repo, collection, record });
      if (options.onCreate) return options.onCreate(res);
      res.end(JSON.stringify({ uri: `at://${repo}/${collection}/sample`, cid }));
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
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected loopback address');
  return {
    calls, closed, creates, uploads, options,
    credentials({ handle, appPassword }: BlueskyConfig) {
      return { handle, appPassword, service: `http://127.0.0.1:${address.port}` };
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
    vi.restoreAllMocks();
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
      uri: `at://${alice.did}/app.bsky.feed.post/sample`, cid,
      url: 'https://bsky.app/profile/alice.example/post/sample',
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
    // Temporary negative control: reuse the first picture while retaining the descriptions.
    const repeated = images.map(({ alt }) => ({ ...images[0], alt }));
    expect(await BlueskyService.createPostWithCredentials(credentials, { text, images: repeated, langs: ['en'] }))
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
    // Temporary negative control: replay without credentials after the lost reply.
    await fetch(pds.credentials(alice).service + '/xrpc/com.atproto.repo.createRecord', { method: 'POST' });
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
    const error = await service.initialize().catch(e => e);
    expect(String(error).includes(alice.appPassword)).toBe(false);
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
    const result = await service.createPost('Sky', { external: card }).catch(e => e);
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
      'com.atproto.server.createSession', 'com.atproto.server.refreshSession', 'com.atproto.repo.createRecord',
    ]);
    expect(result?.uri).toBe(`at://${alice.did}/app.bsky.feed.post/sample`);
  });

  it('replaces initialized upload exceptions with a safe refusal', async () => {
    const service = await initialized();
    pds.options.onUpload = res => {
      res.writeHead(413).end(JSON.stringify({ error: 'BlobTooLarge', message: alice.accessJwt }));
    };
    const error = await service.createPost('Sky', { external: { ...card, thumb } }).catch(e => e);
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
        ? await (await initialized()).reply(ref, cid, ref, cid, 'Sky').catch(e => e)
        : await (await initialized()).createPost('Sky', { external: card }).catch(e => e);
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

  it('preserves a 512-character mixed-case record key', async () => {
    const key = 'Aa0.-_:~'.repeat(64);
    pds.options.onCreate = res => {
      res.end(JSON.stringify({ uri: `at://${alice.did}/app.bsky.feed.post/${key}`, cid }));
    };
    expect(await BlueskyService.createPostWithCredentials(pds.credentials(alice), { text: 'Sky' }))
      .toMatchObject({ status: 'confirmed', url: `https://bsky.app/profile/${alice.handle}/post/${key}` });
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
    // Temporary negative control: count code points instead of graphemes.
    vi.spyOn(RichText.prototype, 'graphemeLength', 'get').mockImplementation(function (this: RichText) {
      return [...this.text].length;
    });
    const text = 'e\u0301'.repeat(300);
    const credentials = pds.credentials(alice);
    expect((await BlueskyService.createPostWithCredentials(credentials, { text: text + '!' })).status).toBe('refused');
    expect((await BlueskyService.createPostWithCredentials(credentials, { text })).status).toBe('confirmed');
    expect(rawCreates()).toBe(1);
    expect(pds.creates[0].record.text).toBe(text);
  });

  it('does not confirm a record from another repository', async () => {
    pds.options.onCreate = res => {
      res.end(JSON.stringify({ uri: `at://${bob.did}/app.bsky.feed.post/sample`, cid }));
    };
    expect(await BlueskyService.createPostWithCredentials(pds.credentials(alice), { text: 'Sky' }))
      .toMatchObject({ status: 'unknown' });
    expect(rawCreates()).toBe(1);
    expect(pds.creates).toHaveLength(1);
  });
});

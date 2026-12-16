import { randomUUID } from 'node:crypto';
import { createServer, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BlueskyService, type BlueskyConfig } from '../src/index.js';

// Exercise the real SDK, including its session, blob serialization and facet detection.
const uri = 'https://example.com/skies';
const card = { uri, title: 'Night skies', description: 'A field guide' };
const thumb = { data: Uint8Array.of(1, 2, 3), mimeType: 'image/png' };
const picture = { ...thumb, alt: 'AI-generated map of the sky', aspectRatio: { width: 4, height: 3 } };
const cid = 'bafkrei' + 'a'.repeat(52);
const blob = { $type: 'blob', ref: { $link: cid }, mimeType: thumb.mimeType, size: 3 };

function identity(handle: string, did: string) {
  return { handle, did, appPassword: randomUUID(), accessJwt: randomUUID(), refreshJwt: randomUUID() };
}

const alice = identity('alice.example', 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa');
const bob = identity('bob.example', 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb');

async function startServer() {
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
    const author = [alice, bob].find(u => req.headers.authorization === 'Bearer ' + u.accessJwt);
    if (author && method === 'com.atproto.repo.uploadBlob') {
      uploads.push({ did: author.did, bytes: [...body], type: req.headers['content-type'] });
      if (options.onUpload) return options.onUpload(res);
      await options.beforeUpload?.();
      res.end(JSON.stringify({ blob }));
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

describe('Bluesky per-call posting', () => {
  let pds: Awaited<ReturnType<typeof startServer>>;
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
    expect(pds.creates).toHaveLength(0);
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
    const images = Array.from({ length: 4 }, (_, i) => ({ ...picture, alt: picture.alt + ' ' + i }));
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
    expect(pds.uploads).toHaveLength(4);
    expect(pds.creates[0].record).toMatchObject({
      text, langs: ['en'],
      embed: {
        $type: 'app.bsky.embed.images',
        images: images.map(({ alt, aspectRatio }) => ({ alt, aspectRatio, image: blob })),
      },
    });
  });

  it('keeps a safe upload error and closes the session without submitting a record', async () => {
    pds.options.onUpload = res => {
      res.writeHead(413).end(JSON.stringify({ error: 'BlobTooLarge', message: 'Image exceeds the size limit' }));
    };
    expect(await BlueskyService.createPostWithCredentials(pds.credentials(alice), {
      text: 'Sky', external: { ...card, thumb },
    })).toEqual({ status: 'refused', code: 'BlobTooLarge', message: 'Image exceeds the size limit' });
    expect(pds.creates).toHaveLength(0);
    expect(pds.closed).toEqual([alice.did]);
  });

  it('never follows a redirect that would repeat the create request', async () => {
    pds.options.onCreate = res => {
      res.writeHead(307, { location: '/xrpc/com.atproto.repo.createRecord' }).end();
    };
    expect(await BlueskyService.createPostWithCredentials(pds.credentials(alice), { text: 'Sky' }))
      .toMatchObject({ status: 'unknown' });
    expect(pds.calls.filter(m => m.endsWith('.createRecord'))).toHaveLength(1);
  });

  it('reports an unknown outcome when the reply is lost after acceptance, without a retry', async () => {
    pds.options.onCreate = res => res.destroy();
    expect(await BlueskyService.createPostWithCredentials(pds.credentials(alice), { text: 'Sky' }))
      .toMatchObject({ status: 'unknown' });
    expect(pds.creates).toHaveLength(1);
    expect(pds.closed).toEqual([alice.did]);
  });

  it('keeps a definite refusal and does not let the SDK refresh and retry', async () => {
    pds.options.onCreate = res => {
      res.writeHead(400).end(JSON.stringify({ error: 'ExpiredToken', message: 'Token has expired' }));
    };
    expect(await BlueskyService.createPostWithCredentials(pds.credentials(alice), { text: 'Sky' }))
      .toMatchObject({ status: 'refused', code: 'ExpiredToken', message: 'Token has expired' });
    expect(pds.calls).not.toContain('com.atproto.server.refreshSession');
    expect(pds.creates).toHaveLength(1);
  });

  it('withholds echoed credentials on a server error and never assumes refusal after a write', async () => {
    pds.options.onCreate = res => {
      res.writeHead(503).end(JSON.stringify({
        error: 'Unavailable', message: [alice.appPassword, alice.accessJwt, alice.refreshJwt].join(' '),
      }));
    };
    const result = await BlueskyService.createPostWithCredentials(pds.credentials(alice), { text: 'Sky' });
    expect(result).toMatchObject({ status: 'unknown', code: 'Unavailable' });
    for (const value of [alice.appPassword, alice.accessJwt, alice.refreshJwt]) {
      expect(JSON.stringify(result).includes(value)).toBe(false);
    }
    expect(pds.creates).toHaveLength(1);
  });

  it('does not confirm a record from another repository', async () => {
    pds.options.onCreate = res => {
      res.end(JSON.stringify({ uri: `at://${bob.did}/app.bsky.feed.post/sample`, cid }));
    };
    expect(await BlueskyService.createPostWithCredentials(pds.credentials(alice), { text: 'Sky' }))
      .toMatchObject({ status: 'unknown' });
    expect(pds.creates).toHaveLength(1);
  });
});

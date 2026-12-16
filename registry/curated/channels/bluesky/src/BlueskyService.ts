/**
 * @fileoverview Bluesky AT Protocol service layer.
 *
 * Wraps @atproto/api for post creation, engagement, search,
 * feed reading, following, and analytics on the Bluesky network.
 */

import { Agent, BskyAgent, RichText, type AppBskyFeedPost, type AtpSessionData } from '@atproto/api';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface BlueskyConfig {
  /** Bluesky handle (e.g. "alice.bsky.social") */
  handle: string;
  /** App password (not your main password — generate via Settings > App Passwords) */
  appPassword: string;
  /** PDS service URL (defaults to https://bsky.social) */
  service?: string;
}

/** Image bytes to upload to the authenticated repository. */
export interface BlueskyBlob {
  data: Uint8Array;
  mimeType: string;
}

/** A gallery image with its approved description and original dimensions. */
export interface BlueskyImage extends BlueskyBlob {
  alt?: string;
  aspectRatio?: { width: number; height: number };
}

/** Link preview supplied by the caller. The service never fetches the URI. */
export interface BlueskyExternal {
  uri: string;
  title: string;
  description: string;
  thumb?: BlueskyBlob;
}

/** Options for an initialized service, including the existing reply and quote paths. */
export interface PostOptions {
  /** Post text (max 300 graphemes) */
  text: string;
  /** Images to attach (max 4) */
  images?: BlueskyImage[];
  /** Link card, exclusive with a gallery or quote. */
  external?: BlueskyExternal;
  /** Reply-to reference */
  replyTo?: { uri: string; cid: string };
  /** Quote-post reference */
  quote?: { uri: string; cid: string };
  /** Language tags (e.g. ["en"]) */
  langs?: string[];
}

/** A standalone post with final text, including any required disclosures. */
export type BlueskyPostInput = Pick<PostOptions, 'text' | 'images' | 'external' | 'langs'>;

/** Public identity returned by the sign-in server. */
export interface BlueskyIdentity {
  handle: string;
  did: string;
}

/** A refusal is definitive. An unknown outcome needs reconciliation before another attempt. */
export type BlueskyFailure = {
  status: 'refused' | 'unknown';
  code: string;
  httpStatus?: number;
  message: string;
};

/** Result of checking credentials without creating a record. */
export type BlueskySignInResult = ({ status: 'confirmed' } & BlueskyIdentity) | BlueskyFailure;

/** Result of one standalone post attempt. */
export type BlueskyPostOutcome = ({ status: 'confirmed' } & BlueskyIdentity & PostResult) | BlueskyFailure;

/** Network and browser identifiers for a published post. */
export interface PostResult {
  /** AT URI (at://did:plc:.../app.bsky.feed.post/...) */
  uri: string;
  /** Content hash */
  cid: string;
  /** Human-readable Bluesky URL */
  url: string;
}

export interface PostView {
  uri: string;
  cid: string;
  text: string;
  authorHandle: string;
  authorDisplayName?: string;
  createdAt?: string;
  likeCount: number;
  repostCount: number;
  replyCount: number;
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

function validImage(image: BlueskyBlob): boolean {
  return image?.data instanceof Uint8Array && image.data.byteLength > 0 &&
    typeof image.mimeType === 'string' && /^image\/[a-z0-9.+-]+$/i.test(image.mimeType);
}

function postProblem(text: string, options: Omit<PostOptions, 'text'>): string | undefined {
  const { images, external, quote } = options;
  if (typeof text !== 'string' || Buffer.byteLength(text) > 3000 || new RichText({ text }).graphemeLength > 300) {
    return 'Post text must fit within 300 graphemes and 3000 UTF-8 bytes.';
  }
  if (external !== undefined) {
    if (images?.length || quote) return 'Choose a link card, pictures or a quote.';
    if (!external || typeof external.uri !== 'string' || !URL.canParse(external.uri) ||
        !/^https?:\/\//i.test(external.uri) || typeof external.title !== 'string' ||
        typeof external.description !== 'string' || (external.thumb !== undefined && !validImage(external.thumb))) {
      return 'Supply a link card with an HTTP(S) URI, title, description and optional image.';
    }
  }
  if (images !== undefined) {
    if (!Array.isArray(images) || images.length > 4) return 'Supply at most four pictures.';
    if (images.length && quote) return 'Choose pictures or a quote.';
    for (const image of images) {
      if (!validImage(image) || (image.alt !== undefined && typeof image.alt !== 'string')) {
        return 'Supply image bytes, an image MIME type and optional alt text.';
      }
      const ratio = image.aspectRatio;
      if (ratio !== undefined && (!ratio || !Number.isSafeInteger(ratio.width) || ratio.width < 1 ||
          !Number.isSafeInteger(ratio.height) || ratio.height < 1)) {
        return 'Image width and height must be positive integers.';
      }
    }
  }
}

// Only known protocol names can cross the service boundary. Even a short,
// printable message or an arbitrary error name can contain credentials.
const publicErrors = [
  'AccountDeactivated', 'AccountTakedown', 'AuthenticationRequired', 'AuthFactorTokenRequired',
  'InvalidIdentifier', 'InvalidPassword', 'InvalidToken', 'ExpiredToken', 'Forbidden',
  'InvalidRequest', 'InvalidRecord', 'InvalidSwap', 'InvalidBlob', 'BlobTooLarge',
  'PayloadTooLarge', 'UnsupportedMediaType', 'RateLimitExceeded', 'InternalServerError',
  'UpstreamFailure', 'UpstreamTimeout', 'NotEnoughResources', 'Unavailable', 'MisdirectedRequest',
];

/** Safe failure for callers of the initialized service. */
export class BlueskyPostError extends Error implements BlueskyFailure {
  readonly status: BlueskyFailure['status'];
  readonly code: string;
  readonly httpStatus?: number;

  constructor(failure: BlueskyFailure) {
    super(failure.message);
    this.status = failure.status;
    this.code = failure.code;
    this.httpStatus = failure.httpStatus;
  }

  toFailure(): BlueskyFailure {
    return {
      status: this.status, code: this.code, message: this.message,
      ...(this.httpStatus !== undefined && { httpStatus: this.httpStatus }),
    };
  }
}

function failure(error: unknown, sent = false, responseStatus?: number): BlueskyFailure {
  if (error instanceof BlueskyPostError) return error.toFailure();
  const remote = (error ?? {}) as { error?: unknown; status?: unknown };
  const status = sent ? responseStatus : remote.status;
  const httpStatus = typeof status === 'number' && Number.isInteger(status) && status >= 400 && status < 600
    ? status : undefined;
  const code = (httpStatus && publicErrors.find(name => name === remote.error)) || 'RequestFailed';
  const refused = !sent || (httpStatus !== undefined && httpStatus < 500 &&
    httpStatus !== 408 && httpStatus !== 421 && code !== 'ExpiredToken');
  let message = 'Bluesky declined the request or it could not be submitted.';
  if (!refused) message = 'Bluesky did not confirm the post. Check its delivery before posting again.';
  else if (httpStatus === 413) message = 'The upload exceeds the server size limit.';
  else if (httpStatus === 401) message = 'Check the handle and app password.';
  else if (httpStatus === 429) message = 'Bluesky rate limited the request.';
  return {
    status: refused ? 'refused' : 'unknown',
    code,
    ...(httpStatus !== undefined && { httpStatus }),
    message,
  };
}

function containsCredential(value: string, credentials: string[]): boolean {
  // Identifiers can contain punctuation, but credentials never belong in them.
  const compact = (s: string) => s.normalize('NFKC').replace(/[^a-z0-9]/gi, '').toLowerCase();
  const normalized = compact(value);
  return credentials.some(secret => {
    const trimmed = secret.trim();
    if (!trimmed) return false;
    const bytes = Buffer.from(trimmed);
    return [trimmed, bytes.toString('base64url'), bytes.toString('hex')].some(candidate => {
      const key = compact(candidate);
      return key ? normalized.includes(key) : value.includes(candidate);
    });
  });
}

function expiresSoon(token: string): boolean {
  // The unsigned expiry is only a hint to refresh. It never authenticates a user.
  try {
    const payload = token.split('.')[1];
    if (!payload) return false;
    const { exp } = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return typeof exp === 'number' && exp * 1000 <= Date.now() + 30_000;
  } catch {
    return false;
  }
}

function requireSecureServer(url: URL): void {
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && url.hostname === '127.0.0.1')) {
    throw new Error('A secure service URL is required.');
  }
}

type EmbedOptions = Omit<PostOptions, 'text'>;

// Copy before sign-in or facet detection yields control, including Buffer views.
function snapshot(text: string, options: EmbedOptions): EmbedOptions {
  const problem = postProblem(text, options);
  if (problem) throw new BlueskyPostError({ status: 'refused', code: 'InvalidPost', message: problem });
  const { external, images, langs, quote, replyTo } = options;
  const copyBlob = ({ data, mimeType }: BlueskyBlob) => ({ data: new Uint8Array(data), mimeType });
  return {
    external: external && {
      uri: external.uri, title: external.title, description: external.description,
      thumb: external.thumb && copyBlob(external.thumb),
    },
    images: images?.map(image => ({
      ...copyBlob(image), alt: image.alt,
      aspectRatio: image.aspectRatio && { ...image.aspectRatio },
    })),
    langs: langs && [...langs],
    quote: quote && { uri: quote.uri, cid: quote.cid },
    replyTo: replyTo && { uri: replyTo.uri, cid: replyTo.cid },
  };
}

/** Bluesky operations with either an explicitly initialized or a single-call session. */
export class BlueskyService {
  private agent: BskyAgent | null = null;
  private config: BlueskyConfig;
  private running = false;

  constructor(config: BlueskyConfig) {
    this.config = {
      ...config,
      service: config.service ?? 'https://bsky.social',
    };
  }

  /** Verify the supplied handle and app password without reading a profile or posting. */
  static checkSignIn(credentials: BlueskyConfig): Promise<BlueskySignInResult> {
    return BlueskyService.withSession(credentials, async (_service, identity) => identity);
  }

  /** Publish one standalone post, without using or changing any existing session. */
  static async createPostWithCredentials(
    credentials: BlueskyConfig,
    post: BlueskyPostInput,
  ): Promise<BlueskyPostOutcome> {
    if (!post || typeof post !== 'object' || 'replyTo' in post || 'quote' in post) {
      return { status: 'refused', code: 'InvalidPost', message: 'Supply a standalone post.' };
    }
    try {
      const { text, images, external, langs } = post;
      const options = snapshot(text, { images, external, langs });
      return await BlueskyService.withSession(credentials, async (service, identity) => ({
        ...identity, ...await service.publish(text, options),
      }));
    } catch (error) {
      return failure(error);
    }
  }

  private static async withSession<T extends BlueskyIdentity>(
    credentials: BlueskyConfig,
    perform: (service: BlueskyService, identity: BlueskyIdentity) => Promise<T>,
  ): Promise<({ status: 'confirmed' } & T) | BlueskyFailure> {
    if (typeof credentials?.handle !== 'string' || !credentials.handle.trim() ||
        typeof credentials.appPassword !== 'string' || !credentials.appPassword.trim()) {
      return { status: 'refused', code: 'MissingCredentials', message: 'Supply a handle and app password.' };
    }

    const service = new BlueskyService(credentials);
    try {
      await service.initialize();
      const session = service.requireAgent().session;
      if (!session || !service.validIdentity(session) ||
          session.handle.toLowerCase() !== service.config.handle.toLowerCase()) {
        return { status: 'refused', code: 'IdentityMismatch', message: 'The active identity could not be verified.' };
      }
      const result = await perform(service, { did: session.did, handle: session.handle });
      return { status: 'confirmed', ...result };
    } catch (error) {
      return failure(error);
    } finally {
      // A cleanup failure cannot change the outcome of a completed write.
      await service.agent?.logout().catch(() => {});
      await service.shutdown();
    }
  }

  private validIdentity({ accessJwt, refreshJwt, active, handle, did }: AtpSessionData): boolean {
    return Boolean(accessJwt && refreshJwt && active !== false &&
      typeof handle === 'string' && /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(handle) &&
      typeof did === 'string' && /^did:[a-z]+:[a-z0-9._:-]+$/i.test(did) &&
      !containsCredential(handle + '/' + did, [this.config.appPassword, accessJwt, refreshJwt]));
  }

  /** Authenticate the service with the configured handle and app password. */
  async initialize(): Promise<void> {
    try {
      const agent: BskyAgent = new BskyAgent({
        service: this.config.service!,
        fetch: async (input, init) => {
          const request = new Request(input, { ...init, redirect: 'error', signal: AbortSignal.timeout(30_000) });
          const url = new URL(request.url);
          requireSecureServer(url);
          // deleteSession requires the refresh token on the original sign-in server.
          if (url.pathname === '/xrpc/com.atproto.server.deleteSession') {
            const refresh = agent.session?.refreshJwt;
            if (!refresh || url.origin !== agent.serviceUrl.origin) {
              throw new Error('Invalid session cleanup destination.');
            }
            request.headers.set('authorization', `Bearer ${refresh}`);
          }
          return fetch(request);
        },
      });
      await agent.login({ identifier: this.config.handle, password: this.config.appPassword });
      this.agent = agent;
      this.running = true;
    } catch (error) {
      await this.shutdown();
      throw new BlueskyPostError(failure(error));
    }
  }

  async shutdown(): Promise<void> {
    this.agent = null;
    this.running = false;
  }

  get isRunning(): boolean {
    return this.running;
  }

  get handle(): string {
    return this.config.handle;
  }

  // ── Posting ──────────────────────────────────────────────────────────────

  /**
   * Create a post with rich-text facet detection (mentions, links, hashtags).
   * Attach a link card, up to four images or a quote. Existing replies are supported.
   */
  async createPost(text: string, options?: Omit<PostOptions, 'text'>): Promise<PostResult> {
    try {
      return await this.publish(text, snapshot(text, options ?? {}));
    } catch (error) {
      throw new BlueskyPostError(failure(error));
    }
  }

  /** Reply with distinct parent and root references using the same write path. */
  async reply(
    parentUri: string,
    parentCid: string,
    rootUri: string,
    rootCid: string,
    text: string,
  ): Promise<PostResult> {
    try {
      return await this.publish(text, snapshot(text, {
        replyTo: { uri: parentUri, cid: parentCid },
      }), { uri: rootUri, cid: rootCid });
    } catch (error) {
      throw new BlueskyPostError(failure(error));
    }
  }

  private async publish(
    text: string,
    options: EmbedOptions,
    root = options.replyTo,
  ): Promise<PostResult> {
    const agent = this.requireAgent();
    const initial = agent.session;
    if (!initial || !this.validIdentity(initial)) {
      throw new BlueskyPostError({ status: 'refused', code: 'IdentityMismatch', message: 'Check the active identity.' });
    }

    // Detect facets only after checking the exact text that will be sent.
    const rt = new RichText({ text });
    await rt.detectFacets(agent);

    // Build the record
    const record: AppBskyFeedPost.Record = {
      $type: 'app.bsky.feed.post',
      text: rt.text,
      facets: rt.facets,
      createdAt: new Date().toISOString(),
    };

    const upload = async ({ data, mimeType }: BlueskyBlob) =>
      (await agent.uploadBlob(data, { encoding: mimeType })).data.blob;

    if (options.external) {
      const { uri, title, description, thumb } = options.external;
      record.embed = {
        $type: 'app.bsky.embed.external',
        external: { uri, title, description, ...(thumb && { thumb: await upload(thumb) }) },
      };
    } else if (options.images?.length) {
      const images = [];
      for (const image of options.images) {
        const { alt = '', aspectRatio } = image;
        images.push({
          alt,
          image: await upload(image),
          ...(aspectRatio && { aspectRatio: { width: aspectRatio.width, height: aspectRatio.height } }),
        });
      }
      record.embed = { $type: 'app.bsky.embed.images', images };
    } else if (options.quote) {
      record.embed = {
        $type: 'app.bsky.embed.record',
        record: { uri: options.quote.uri, cid: options.quote.cid },
      };
    }

    if (options.replyTo && root) {
      record.reply = { root, parent: options.replyTo };
    }
    if (options.langs?.length) record.langs = options.langs;

    // Uploads and facet resolution can refresh the session. Check the current
    // token and repository immediately before handing off the final record.
    if (agent.session && expiresSoon(agent.session.accessJwt)) {
      await agent.sessionManager.refreshSession();
    }
    const session = agent.session;
    if (!session || !this.validIdentity(session) || session.did !== initial.did ||
        session.handle !== initial.handle || expiresSoon(session.accessJwt)) {
      throw new BlueskyPostError({ status: 'refused', code: 'InvalidToken', message: 'Sign in again before posting.' });
    }

    // This writer uses the SDK's record serialization without its credential
    // session, so it cannot refresh and replay a submitted record.
    let sent = false;
    let responseStatus: number | undefined;
    const writer = new Agent({
      did: session.did,
      fetchHandler: async (path, init) => {
        const url = new URL(path, agent.dispatchUrl);
        requireSecureServer(url);
        const request = new Request(url, init);
        if (sent || !request.body || url.pathname !== '/xrpc/com.atproto.repo.createRecord') {
          throw new Error('Invalid create request.');
        }
        request.headers.set('authorization', `Bearer ${session.accessJwt}`);
        // Pass the stream explicitly. Reusing the serialized body allows
        // Node fetch to replay the POST on HTTP 421 within one fetch call.
        const once = {
          method: 'POST', headers: request.headers, body: request.body,
          duplex: 'half' as const, redirect: 'error' as const, signal: AbortSignal.timeout(30_000),
        };
        sent = true;
        const response = await fetch(url, once);
        responseStatus = response.status;
        return response;
      },
    });

    try {
      const { uri, cid } = await writer.post(record);
      const prefix = `at://${session.did}/app.bsky.feed.post/`;
      const key = typeof uri === 'string' && uri.startsWith(prefix) ? uri.slice(prefix.length) : '';
      if (key === '.' || key === '..' || !/^[a-zA-Z0-9._~:-]{1,512}$/.test(key) ||
          typeof cid !== 'string' || !/^b[a-z2-7]{58}$/.test(cid) ||
          containsCredential(uri + '/' + cid, [
            this.config.appPassword, initial.accessJwt, initial.refreshJwt, session.accessJwt, session.refreshJwt,
          ])) {
        throw new Error('Invalid post confirmation.');
      }
      return { uri, cid, url: this.buildPostUrl(session.handle, key) };
    } catch (error) {
      throw new BlueskyPostError(failure(error, sent, responseStatus));
    }
  }

  // ── Engagement ───────────────────────────────────────────────────────────

  /** Like a post. Returns the like record URI (needed for unlike). */
  async like(uri: string, cid: string): Promise<{ uri: string }> {
    const agent = this.requireAgent();
    const result = await agent.like(uri, cid);
    return { uri: result.uri };
  }

  /** Remove a like by its record URI. */
  async unlike(likeUri: string): Promise<void> {
    const agent = this.requireAgent();
    await agent.deleteLike(likeUri);
  }

  /** Repost a post. Returns the repost record URI (needed for unrepost). */
  async repost(uri: string, cid: string): Promise<{ uri: string }> {
    const agent = this.requireAgent();
    const result = await agent.repost(uri, cid);
    return { uri: result.uri };
  }

  /** Remove a repost by its record URI. */
  async unrepost(repostUri: string): Promise<void> {
    const agent = this.requireAgent();
    await agent.deleteRepost(repostUri);
  }

  // ── Search ───────────────────────────────────────────────────────────────

  /** Search posts by query string. */
  async searchPosts(query: string, limit: number = 25): Promise<PostView[]> {
    const agent = this.requireAgent();
    const result = await agent.app.bsky.feed.searchPosts({
      q: query,
      limit: Math.min(limit, 100),
    });

    return (result.data.posts ?? []).map((p: any) => this.mapPostView(p));
  }

  /** Search for actors (users) by query string. */
  async searchActors(query: string, limit: number = 25): Promise<Array<{ did: string; handle: string; displayName?: string; description?: string }>> {
    const agent = this.requireAgent();
    const result = await agent.searchActors({
      term: query,
      limit: Math.min(limit, 100),
    });

    return (result.data.actors ?? []).map((a: any) => ({
      did: a.did,
      handle: a.handle,
      displayName: a.displayName,
      description: a.description,
    }));
  }

  // ── Feeds ────────────────────────────────────────────────────────────────

  /** Get the authenticated user's timeline. */
  async getTimeline(limit: number = 50, cursor?: string): Promise<{ posts: PostView[]; cursor?: string }> {
    const agent = this.requireAgent();
    const result = await agent.getTimeline({
      limit: Math.min(limit, 100),
      cursor,
    });

    const posts = (result.data.feed ?? []).map((item: any) => this.mapPostView(item.post));
    return { posts, cursor: result.data.cursor };
  }

  /** Get a specific author's feed. */
  async getAuthorFeed(handle: string, limit: number = 50): Promise<PostView[]> {
    const agent = this.requireAgent();
    const result = await agent.getAuthorFeed({
      actor: handle,
      limit: Math.min(limit, 100),
    });

    return (result.data.feed ?? []).map((item: any) => this.mapPostView(item.post));
  }

  // ── Following ────────────────────────────────────────────────────────────

  /** Follow a user by DID. Returns the follow record URI (needed for unfollow). */
  async follow(did: string): Promise<{ uri: string }> {
    const agent = this.requireAgent();
    const result = await agent.follow(did);
    return { uri: result.uri };
  }

  /** Unfollow a user by removing the follow record URI. */
  async unfollow(followUri: string): Promise<void> {
    const agent = this.requireAgent();
    await agent.deleteFollow(followUri);
  }

  // ── Profile ──────────────────────────────────────────────────────────────

  /** Get a user's profile. Defaults to the authenticated user. */
  async getProfile(handle?: string): Promise<{
    did: string;
    handle: string;
    displayName?: string;
    description?: string;
    followersCount: number;
    followsCount: number;
    postsCount: number;
    avatar?: string;
  }> {
    const agent = this.requireAgent();
    const result = await agent.getProfile({ actor: handle ?? this.config.handle });
    const p = result.data;
    return {
      did: p.did,
      handle: p.handle,
      displayName: p.displayName,
      description: p.description,
      followersCount: p.followersCount ?? 0,
      followsCount: p.followsCount ?? 0,
      postsCount: p.postsCount ?? 0,
      avatar: p.avatar,
    };
  }

  // ── Thread ───────────────────────────────────────────────────────────────

  /** Get a full post thread (ancestors + replies). */
  async getPostThread(uri: string): Promise<any> {
    const agent = this.requireAgent();
    const result = await agent.getPostThread({ uri });
    return result.data.thread;
  }

  // ── Delete ───────────────────────────────────────────────────────────────

  /** Delete a post by its AT URI. */
  async deletePost(uri: string): Promise<void> {
    const agent = this.requireAgent();
    await agent.deletePost(uri);
  }

  // ── Resolve Handle ───────────────────────────────────────────────────────

  /** Resolve a handle to a DID. */
  async resolveHandle(handle: string): Promise<string> {
    const agent = this.requireAgent();
    const result = await agent.resolveHandle({ handle });
    return result.data.did;
  }

  // ── Helpers ──────────────────────────────────────────────────────────────

  /**
   * Build a human-readable Bluesky post URL.
   * @param handle - The author's handle (e.g. "alice.bsky.social")
   * @param rkey - The record key (last segment of the AT URI)
   */
  buildPostUrl(handle: string, rkey: string): string {
    return `https://bsky.app/profile/${handle}/post/${rkey}`;
  }

  // ── Internal ─────────────────────────────────────────────────────────────

  private requireAgent(): BskyAgent {
    if (!this.agent) {
      throw new Error('Bluesky service not initialized. Call initialize() first.');
    }
    return this.agent;
  }

  /** Map a raw post object to a PostView. */
  private mapPostView(post: any): PostView {
    return {
      uri: post.uri,
      cid: post.cid,
      text: post.record?.text ?? '',
      authorHandle: post.author?.handle ?? '',
      authorDisplayName: post.author?.displayName,
      createdAt: post.record?.createdAt ?? post.indexedAt,
      likeCount: post.likeCount ?? 0,
      repostCount: post.repostCount ?? 0,
      replyCount: post.replyCount ?? 0,
    };
  }
}

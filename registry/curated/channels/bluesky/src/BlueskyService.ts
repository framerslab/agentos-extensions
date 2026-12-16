/**
 * @fileoverview Bluesky AT Protocol service layer.
 *
 * Wraps @atproto/api for post creation, engagement, search,
 * feed reading, following, and analytics on the Bluesky network.
 */

import { BskyAgent, RichText, type AppBskyFeedPost, type AtpSessionEvent, type AtpSessionData } from '@atproto/api';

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

function containsSecret(value: string, secrets: string[]): boolean {
  return secrets.some(secret => secret && value.includes(secret));
}

// Only pass through short, safe XRPC fields. Transport exceptions can include
// request headers, credentials or entire response bodies.
function failure(error: unknown, status: BlueskyFailure['status'], secrets: string[]): BlueskyFailure {
  const fallback = status === 'unknown' ? 'Bluesky did not confirm the request.' : 'Bluesky declined the request.';
  const { error: code, message, status: http } = (error ?? {}) as {
    error?: unknown; message?: unknown; status?: number;
  };
  const remote = http !== undefined && http >= 400 && http < 600;
  return {
    status,
    code: remote && typeof code === 'string' && /^[a-z][a-z0-9_]{0,63}$/i.test(code) &&
      !containsSecret(code, secrets) ? code : 'RequestFailed',
    message: remote && typeof message === 'string' && message.length > 0 && message.length <= 256 &&
      !/[\x00-\x1f]|bearer |authorization|password[=:]|jwt[=:]|https?:\/\//i.test(message) &&
      !containsSecret(message, secrets) ? message : fallback,
  };
}

/** Bluesky operations with either an explicitly initialized or a single-call session. */
export class BlueskyService {
  private agent: BskyAgent | null = null;
  private config: BlueskyConfig;
  private running = false;
  private sessionData: AtpSessionData | null = null;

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
    const { text, images, external, langs } = post;
    const problem = postProblem(text, { images, external });
    if (problem) return { status: 'refused', code: 'InvalidPost', message: problem };

    return BlueskyService.withSession(credentials, async (service, identity) => {
      const result = await service.createPost(text, { images, external, langs });
      const prefix = `at://${identity.did}/app.bsky.feed.post/`;
      if (!result.uri.startsWith(prefix) || !/^[a-z0-9._~:-]+$/i.test(result.uri.slice(prefix.length)) ||
          !result.cid || !/^[a-z0-9]+$/i.test(result.cid)) {
        throw new Error('Invalid post confirmation.');
      }
      return { ...identity, ...result };
    });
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
    const { handle, appPassword } = service.config;
    const secrets = [appPassword];
    let creating = false;
    let createStatus: number | undefined;
    try {
      const agent = new BskyAgent({
        service: service.config.service!,
        fetch: async (input, init) => {
          const request = new Request(input, { ...init, redirect: 'error', signal: AbortSignal.timeout(30_000) });
          const url = new URL(request.url);
          if (url.protocol !== 'https:' && !(url.protocol === 'http:' && url.hostname === '127.0.0.1')) {
            throw new Error('A secure service URL is required.');
          }
          // The SDK's logout sends the access token. deleteSession requires
          // the refresh token, which must stay on the original sign-in server.
          if (url.pathname === '/xrpc/com.atproto.server.deleteSession') {
            const refresh = service.agent?.session?.refreshJwt;
            if (!refresh || url.origin !== service.agent?.serviceUrl.origin) {
              throw new Error('Invalid session cleanup destination.');
            }
            request.headers.set('authorization', `Bearer ${refresh}`);
          }
          if (!url.pathname.endsWith('/com.atproto.repo.createRecord')) return fetch(request);
          // Track the actual write boundary so upload failures are definite refusals.
          if (creating) throw new Error('Duplicate create request.');
          creating = true;
          const response = await fetch(request);
          createStatus = response.status;
          return response;
        },
      });
      service.agent = agent;
      const { data } = await agent.login({ identifier: handle, password: appPassword });
      secrets.push(data.accessJwt, data.refreshJwt);
      if (!data.accessJwt || data.active === false || data.handle.toLowerCase() !== handle.toLowerCase() ||
          !/^did:[a-z]+:[a-z0-9._:%-]+$/i.test(data.did) || containsSecret(data.did, secrets) ||
          containsSecret(data.handle, secrets)) {
        return { status: 'refused', code: 'IdentityMismatch', message: 'The active identity could not be verified.' };
      }

      // An explicit Authorization header bypasses the SDK's automatic refresh
      // and replay of requests that receive ExpiredToken.
      agent.setHeader('authorization', `Bearer ${data.accessJwt}`);
      service.config.handle = data.handle;
      const result = await perform(service, { did: data.did, handle: data.handle });
      if (containsSecret(JSON.stringify(result), secrets)) throw new Error('Unsafe confirmation.');
      return { status: 'confirmed', ...result };
    } catch (error) {
      const rejected = createStatus !== undefined && createStatus >= 400 && createStatus < 500 && createStatus !== 408;
      return failure(error, creating && !rejected ? 'unknown' : 'refused', secrets);
    } finally {
      // A cleanup failure cannot change the outcome of a completed write.
      await service.agent?.logout().catch(() => {});
      await service.shutdown();
    }
  }

  /**
   * Initialize the Bluesky agent and authenticate.
   * Creates a BskyAgent, logs in with the configured handle and app password.
   */
  async initialize(): Promise<void> {
    this.agent = new BskyAgent({
      service: this.config.service!,
      persistSession: (_evt: AtpSessionEvent, sess?: AtpSessionData) => {
        if (sess) {
          this.sessionData = sess;
        }
      },
    });

    await this.agent.login({
      identifier: this.config.handle,
      password: this.config.appPassword,
    });

    this.running = true;
  }

  async shutdown(): Promise<void> {
    this.agent = null;
    this.sessionData = null;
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
    const agent = this.requireAgent();

    const problem = postProblem(text, options ?? {});
    if (problem) throw new Error(problem);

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

    if (options?.external) {
      const { uri, title, description, thumb } = options.external;
      record.embed = {
        $type: 'app.bsky.embed.external',
        external: { uri, title, description, ...(thumb && { thumb: await upload(thumb) }) },
      };
    } else if (options?.images?.length) {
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
    } else if (options?.quote) {
      record.embed = {
        $type: 'app.bsky.embed.record',
        record: { uri: options.quote.uri, cid: options.quote.cid },
      };
    }

    // Reply reference
    if (options?.replyTo) {
      record.reply = {
        root: {
          uri: options.replyTo.uri,
          cid: options.replyTo.cid,
        },
        parent: {
          uri: options.replyTo.uri,
          cid: options.replyTo.cid,
        },
      };
    }

    // Language tags
    if (options?.langs?.length) {
      record.langs = options.langs;
    }

    const result = await agent.post(record);
    const rkey = result.uri.split('/').pop() ?? '';
    const url = this.buildPostUrl(this.config.handle, rkey);

    return { uri: result.uri, cid: result.cid, url };
  }

  // ── Reply ────────────────────────────────────────────────────────────────

  /**
   * Reply to a post. Uses the parent/root threading model required by AT Protocol.
   */
  async reply(
    parentUri: string,
    parentCid: string,
    rootUri: string,
    rootCid: string,
    text: string,
  ): Promise<PostResult> {
    const agent = this.requireAgent();

    const rt = new RichText({ text });
    await rt.detectFacets(agent);

    const record: Record<string, unknown> = {
      $type: 'app.bsky.feed.post',
      text: rt.text,
      facets: rt.facets,
      createdAt: new Date().toISOString(),
      reply: {
        root: { uri: rootUri, cid: rootCid },
        parent: { uri: parentUri, cid: parentCid },
      },
    };

    const result = await agent.post(record as any);
    const rkey = result.uri.split('/').pop() ?? '';
    const url = this.buildPostUrl(this.config.handle, rkey);

    return { uri: result.uri, cid: result.cid, url };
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

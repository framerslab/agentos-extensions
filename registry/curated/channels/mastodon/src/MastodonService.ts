// @ts-nocheck
/**
 * @fileoverview Mastodon API service layer.
 *
 * Wraps the `masto` npm package for status posting, engagement, search,
 * trending, follows, timelines, and analytics.
 */

import { createRestAPIClient, type mastodon } from 'masto';
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import {
  originOf, safeId, sendStatus, statusUrl, uploadAttachment, verifyAccount,
  type MastodonAccountResult, type MastodonSendResult,
} from './posting.js';
import { inOwnWords, MastodonRequestError, NOT_INITIALIZED } from './failures.js';
import type { MastodonSendOptions } from './limits.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface MastodonConfig {
  accessToken: string;
  instanceUrl: string;
}

export interface StatusOptions {
  text: string;
  spoilerText?: string;
  visibility?: 'public' | 'unlisted' | 'private' | 'direct';
  mediaIds?: string[];
  inReplyToId?: string;
  sensitive?: boolean;
  language?: string;
  scheduledAt?: string;
}

export interface StatusResult {
  id: string;
  url: string | null;
  content: string;
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export class MastodonService {
  private client: mastodon.rest.Client | null = null;
  private config: MastodonConfig;
  private running = false;

  constructor(config: MastodonConfig = { accessToken: '', instanceUrl: '' }) {
    this.config = config;
  }

  async initialize(): Promise<void> {
    if (!this.config.accessToken) {
      throw new Error(
        'Mastodon: no access token provided. Set MASTODON_ACCESS_TOKEN or provide it via options/secrets.',
      );
    }

    // Keep the account checked here. A later change to the caller's object changes nothing.
    this.config = { accessToken: this.config.accessToken, instanceUrl: this.config.instanceUrl };
    this.client = createRestAPIClient({
      url: this.config.instanceUrl,
      accessToken: this.config.accessToken,
    });

    this.running = true;
  }

  async shutdown(): Promise<void> {
    this.client = null;
    this.running = false;
  }

  get isRunning(): boolean {
    return this.running;
  }

  // ── Profile ──

  /** Verify the supplied credentials and read the chosen instance's current posting limits. */
  verifyAccount(credentials: MastodonConfig): Promise<MastodonAccountResult> {
    return verifyAccount(credentials);
  }

  async getProfile(): Promise<mastodon.v1.CredentialAccount> {
    const client = this.requireClient();
    return inOwnWords(() => client.v1.accounts.verifyCredentials(), 'Could not read the profile.');
  }

  // ── Posting ──

  /** Check fresh limits and make at most one create request using only this call's credentials. */
  sendStatus(credentials: MastodonConfig, post: MastodonSendOptions): Promise<MastodonSendResult> {
    return sendStatus(credentials, post);
  }

  /** sendStatus with the configured account, for the post tool. Requires initialize(). */
  async sendConfiguredStatus(post: MastodonSendOptions): Promise<MastodonSendResult> {
    this.requireClient();
    return sendStatus(this.config, post);
  }

  async postStatus(options: StatusOptions): Promise<StatusResult> {
    const client = this.requireClient();
    const baseParams = {
      status: options.text,
      spoilerText: options.spoilerText,
      visibility: options.visibility,
      mediaIds: options.mediaIds,
      inReplyToId: options.inReplyToId,
      sensitive: options.sensitive,
      language: options.language,
    };

    // The server can echo the bearer, so no text it sends is returned or thrown. The content is
    // the text captured for the request, so a later change to the caller's object changes nothing,
    // and the address only when it passes the receipt check on the configured origin.
    const token = this.config.accessToken;
    const message = 'Could not post the status.';
    if (options.scheduledAt) {
      const scheduled = await inOwnWords(() => client.v1.statuses.create({
        ...baseParams,
        scheduledAt: options.scheduledAt,
      }), message);
      if (!safeId(scheduled?.id, token)) throw new MastodonRequestError('Could not confirm the created status.', 'invalid_receipt');
      return { id: scheduled.id, url: null, content: baseParams.status };
    }

    const status = await inOwnWords(() => client.v1.statuses.create(baseParams), message);
    if (!safeId(status?.id, token)) throw new MastodonRequestError('Could not confirm the created status.', 'invalid_receipt');
    const origin = originOf(this.config.instanceUrl);
    const url = origin ? statusUrl(status.url, origin, status.id, token) ?? null : null;
    return { id: status.id, url, content: baseParams.status };
  }

  // ── Media ──

  /** Upload with the configured account and wait for processing. Errors carry no server text. */
  async uploadMedia(filePath: string, description?: string): Promise<string> {
    this.requireClient();
    const origin = originOf(this.config.instanceUrl);
    if (!origin) throw new Error('Mastodon: the configured instance is not an https origin.');
    const fileBuffer = await readFile(filePath);
    const file = new File([new Blob([fileBuffer])], basename(filePath));
    let id: string | undefined;
    try {
      id = await uploadAttachment(origin, this.config.accessToken, file, description);
    } catch {
      id = undefined;
    }
    if (!id) throw new Error('Could not upload the media.');
    return id;
  }

  // ── Reply ──

  async replyToStatus(statusId: string, text: string, spoilerText?: string): Promise<StatusResult> {
    return this.postStatus({ text, inReplyToId: statusId, spoilerText });
  }

  // ── Boost (Reblog) ──

  async boostStatus(statusId: string): Promise<mastodon.v1.Status> {
    const client = this.requireClient();
    return inOwnWords(() => client.v1.statuses.$select(statusId).reblog(), 'Could not boost the status.');
  }

  async unboostStatus(statusId: string): Promise<mastodon.v1.Status> {
    const client = this.requireClient();
    return inOwnWords(() => client.v1.statuses.$select(statusId).unreblog(), 'Could not undo the boost.');
  }

  // ── Favourite ──

  async favouriteStatus(statusId: string): Promise<mastodon.v1.Status> {
    const client = this.requireClient();
    return inOwnWords(() => client.v1.statuses.$select(statusId).favourite(), 'Could not favourite the status.');
  }

  async unfavouriteStatus(statusId: string): Promise<mastodon.v1.Status> {
    const client = this.requireClient();
    return inOwnWords(() => client.v1.statuses.$select(statusId).unfavourite(), 'Could not undo the favourite.');
  }

  // ── Search ──

  async searchAll(
    query: string,
    options?: { type?: 'accounts' | 'hashtags' | 'statuses'; limit?: number },
  ): Promise<mastodon.v2.Search> {
    const client = this.requireClient();
    // masto 7 replaced search.fetch with search.list; awaiting the list
    // sends the same GET /api/v2/search and gives its first page.
    return inOwnWords(() => client.v2.search.list({
      q: query,
      type: options?.type,
      limit: options?.limit,
    }), 'Could not search.');
  }

  // ── Trending ──

  async getTrending(
    type: 'tags' | 'statuses' | 'links' = 'tags',
    limit?: number,
  ): Promise<mastodon.v1.Tag[] | mastodon.v1.Status[] | mastodon.v1.TrendLink[]> {
    const client = this.requireClient();
    const params = typeof limit === 'number' ? { limit } : undefined;

    return inOwnWords(async () => {
      switch (type) {
        case 'tags':
          return params ? client.v1.trends.tags.list(params) : client.v1.trends.tags.list();
        case 'statuses':
          return client.v1.trends.statuses.list(params);
        case 'links':
          return client.v1.trends.links.list(params);
        default:
          return params ? client.v1.trends.tags.list(params) : client.v1.trends.tags.list();
      }
    }, 'Could not read the trends.');
  }

  // ── Follow ──

  async followAccount(accountId: string): Promise<mastodon.v1.Relationship> {
    const client = this.requireClient();
    return inOwnWords(() => client.v1.accounts.$select(accountId).follow(), 'Could not follow the account.');
  }

  async unfollowAccount(accountId: string): Promise<mastodon.v1.Relationship> {
    const client = this.requireClient();
    return inOwnWords(() => client.v1.accounts.$select(accountId).unfollow(), 'Could not unfollow the account.');
  }

  // ── Status Context ──

  async getStatusContext(statusId: string): Promise<mastodon.v1.Context> {
    const client = this.requireClient();
    return inOwnWords(() => client.v1.statuses.$select(statusId).context.fetch(), 'Could not read the thread.');
  }

  // ── Single Status ──

  async getStatus(statusId: string): Promise<mastodon.v1.Status> {
    const client = this.requireClient();
    return inOwnWords(() => client.v1.statuses.$select(statusId).fetch(), 'Could not read the status.');
  }

  // ── Delete Status ──

  async deleteStatus(statusId: string): Promise<mastodon.v1.Status> {
    const client = this.requireClient();
    return inOwnWords(() => client.v1.statuses.$select(statusId).remove(), 'Could not delete the status.');
  }

  // ── Timeline ──

  async getTimeline(
    type: 'home' | 'public' | 'local' = 'home',
    limit?: number,
  ): Promise<mastodon.v1.Status[]> {
    const client = this.requireClient();
    const params = limit ? { limit } : {};

    return inOwnWords(async () => {
      switch (type) {
        case 'home':
          return client.v1.timelines.home.list(params);
        case 'public':
          return client.v1.timelines.public.list(params);
        case 'local':
          return client.v1.timelines.public.list({ ...params, local: true });
        default:
          return client.v1.timelines.home.list(params);
      }
    }, 'Could not read the timeline.');
  }

  // ── Account Lookup ──

  async lookupAccount(acct: string): Promise<mastodon.v1.Account> {
    const client = this.requireClient();
    return inOwnWords(() => client.v1.accounts.lookup({ acct }), 'Could not look up the account.');
  }

  // ── Internal ──

  private requireClient(): mastodon.rest.Client {
    if (!this.client) throw new Error(NOT_INITIALIZED);
    return this.client;
  }
}

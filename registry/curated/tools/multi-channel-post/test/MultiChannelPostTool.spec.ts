// @ts-nocheck
/**
 * @fileoverview Unit tests for MultiChannelPostTool.
 *
 * Tests cover: tool metadata, dry-run mode, multi-platform posting,
 * per-platform versions, partial failures, content adaptation
 * (limits in each platform's unit, whole-word cuts, hashtag placement,
 * title fallbacks), supplied counts, and missing executor handling.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { RichText } from '@atproto/api';
import { countMastodonCharacters } from '@framers/agentos-ext-channel-mastodon';
import {
  MultiChannelPostTool,
  type ToolExecutorFn,
  type MultiChannelPostInput,
} from '../src/index.js';

/* ------------------------------------------------------------------ */
/*  Helpers                                                            */
/* ------------------------------------------------------------------ */

function createMockExecutor(
  overrides?: Partial<Record<string, { success: boolean; data?: Record<string, unknown>; error?: string }>>,
): ToolExecutorFn {
  return vi.fn(async (toolName: string, _args: Record<string, unknown>) => {
    if (overrides?.[toolName]) return overrides[toolName]!;
    return {
      success: true,
      data: { id: `post-${toolName}-001`, url: `https://${toolName}.example.com/post/001` },
    };
  });
}

/**
 * The counts a host supplies for X and Mastodon. For X, the earlier count and limit stand in for a weighted count;
 * Mastodon's is the Mastodon package's own, with an instance's limits.
 */
const SUPPLIED_COUNTS = {
  twitter: { count: (text: string) => text.length, limit: 280 },
  mastodon: { count: countMastodonCharacters, limits: { maxCharacters: 500, charactersReservedPerUrl: 23 } },
};

/* ------------------------------------------------------------------ */
/*  Tests                                                              */
/* ------------------------------------------------------------------ */

describe('MultiChannelPostTool', () => {
  let tool: MultiChannelPostTool;

  beforeEach(() => {
    tool = new MultiChannelPostTool();
    tool.setSuppliedCounts(SUPPLIED_COUNTS);
  });

  /* ── Metadata ─────────────────────────────────────────────────── */

  describe('metadata', () => {
    it('should expose the correct id and name', () => {
      expect(tool.id).toBe('multiChannelPost');
      expect(tool.name).toBe('multiChannelPost');
    });

    it('should have a display name and description', () => {
      expect(tool.displayName).toBe('Post to Multiple Platforms');
      expect(tool.description).toContain('multiple social media platforms');
    });

    it('should declare the category as social', () => {
      expect(tool.category).toBe('social');
    });

    it('should flag hasSideEffects as true', () => {
      expect(tool.hasSideEffects).toBe(true);
    });

    it('should expose a valid inputSchema with required fields', () => {
      expect(tool.inputSchema.type).toBe('object');
      expect(tool.inputSchema.required).toEqual(['content', 'platforms']);
      expect(tool.inputSchema.properties).toHaveProperty('content');
      expect(tool.inputSchema.properties).toHaveProperty('platforms');
      expect(tool.inputSchema.properties).toHaveProperty('adaptations');
      expect(tool.inputSchema.properties).toHaveProperty('mediaUrls');
      expect(tool.inputSchema.properties).toHaveProperty('platformConfigs');
      expect(tool.inputSchema.properties).toHaveProperty('hashtags');
      expect(tool.inputSchema.properties).toHaveProperty('dryRun');
    });

    // The description once omitted farcaster and lemmy, which the tool maps, so agents never chose them.
    it('names every platform the tool can post to in the platforms description', () => {
      const description = tool.inputSchema.properties.platforms.description;
      for (const platform of [
        'twitter', 'instagram', 'reddit', 'youtube', 'tiktok', 'pinterest', 'linkedin',
        'facebook', 'threads', 'bluesky', 'mastodon', 'farcaster', 'lemmy',
      ]) {
        expect(description).toContain(platform);
      }
      expect(description).toContain('communityId');
    });
  });

  /* ── Dry-run mode ─────────────────────────────────────────────── */

  describe('dry-run mode', () => {
    it('should return adapted content for each platform without posting', async () => {
      const executor = createMockExecutor();
      tool.setToolExecutor(executor);

      const result = await tool.execute({
        content: 'Hello world!',
        platforms: ['twitter', 'linkedin'],
        dryRun: true,
      });

      expect(result.success).toBe(true);
      expect(result.data!.totalPlatforms).toBe(2);
      expect(result.data!.successful).toBe(2);
      expect(result.data!.failed).toBe(0);

      // The executor should NOT have been called at all
      expect(executor).not.toHaveBeenCalled();

      // Each result should contain the adapted content
      for (const r of result.data!.results) {
        expect(r.success).toBe(true);
        expect(r.adaptedContent).toBeDefined();
        expect(r.postId).toBeUndefined();
      }
    });

    it('should use per-platform overrides in dry-run mode', async () => {
      const result = await tool.execute({
        content: 'Default text',
        platforms: ['twitter', 'linkedin'],
        adaptations: { twitter: 'Custom tweet text' },
        dryRun: true,
      });

      const twitterResult = result.data!.results.find((r) => r.platform === 'twitter')!;
      const linkedinResult = result.data!.results.find((r) => r.platform === 'linkedin')!;

      expect(twitterResult.adaptedContent).toBe('Custom tweet text');
      expect(linkedinResult.adaptedContent).toBe('Default text');
    });
  });

  /* ── Multi-platform posting ───────────────────────────────────── */

  describe('posting to multiple platforms', () => {
    it('should post to all specified platforms and aggregate results', async () => {
      const executor = createMockExecutor();
      tool.setToolExecutor(executor);

      const result = await tool.execute({
        content: 'Check out our new launch!',
        platforms: ['twitter', 'linkedin', 'facebook'],
      });

      expect(result.success).toBe(true);
      expect(result.data!.totalPlatforms).toBe(3);
      expect(result.data!.successful).toBe(3);
      expect(result.data!.failed).toBe(0);
      expect(result.data!.results).toHaveLength(3);

      // Verify correct tool names were called
      expect(executor).toHaveBeenCalledTimes(3);
      expect(executor).toHaveBeenCalledWith('twitterPost', expect.any(Object));
      expect(executor).toHaveBeenCalledWith('linkedinPost', expect.any(Object));
      expect(executor).toHaveBeenCalledWith('facebookPost', expect.any(Object));
    });

    it('should pass media URLs in tool args', async () => {
      const executor = createMockExecutor();
      tool.setToolExecutor(executor);

      await tool.execute({
        content: 'Photo post',
        platforms: ['twitter'],
        mediaUrls: ['https://example.com/photo.jpg'],
      });

      expect(executor).toHaveBeenCalledWith('twitterPost', {
        text: expect.any(String),
        mediaPath: 'https://example.com/photo.jpg',
      });
    });

    it('should extract postId and url from executor results', async () => {
      const executor = createMockExecutor({
        twitterPost: {
          success: true,
          data: { id: 'tw-999', url: 'https://twitter.com/status/999' },
        },
      });
      tool.setToolExecutor(executor);

      const result = await tool.execute({
        content: 'Hello',
        platforms: ['twitter'],
      });

      const tResult = result.data!.results[0]!;
      expect(tResult.postId).toBe('tw-999');
      expect(tResult.url).toBe('https://twitter.com/status/999');
    });

    it('should extract postId from data.postId when data.id is absent', async () => {
      const executor = createMockExecutor({
        linkedinPost: {
          success: true,
          data: { postId: 'li-555', url: 'https://linkedin.com/post/555' },
        },
      });
      tool.setToolExecutor(executor);

      const result = await tool.execute({
        content: 'LinkedIn update',
        platforms: ['linkedin'],
      });

      expect(result.data!.results[0]!.postId).toBe('li-555');
    });
  });

  /* ── Per-platform content overrides ───────────────────────────── */

  describe('per-platform content adaptations', () => {
    it('should use explicit per-platform overrides when provided', async () => {
      const executor = createMockExecutor();
      tool.setToolExecutor(executor);

      await tool.execute({
        content: 'Default content',
        platforms: ['twitter', 'instagram'],
        mediaUrls: ['https://cdn.example.com/adapt-image.jpg'],
        adaptations: {
          twitter: 'A short tweet',
          instagram: 'A longer Instagram caption with details',
        },
      });

      expect(executor).toHaveBeenCalledWith('twitterPost', expect.objectContaining({ text: 'A short tweet' }));
      expect(executor).toHaveBeenCalledWith('instagramPost', expect.objectContaining({ caption: 'A longer Instagram caption with details' }));
    });
  });

  /* ── Content adaptation (auto) ────────────────────────────────── */

  describe('automatic content adaptation', () => {
    it('should cut content over the platform limit after a whole word', async () => {
      const longContent = 'word '.repeat(70).trim(); // 349 characters, over the 280 supplied for X
      const result = await tool.execute({
        content: longContent,
        platforms: ['twitter'],
        dryRun: true,
      });

      const adapted = result.data!.results[0]!.adaptedContent!;
      expect(adapted.length).toBeLessThanOrEqual(280);
      expect(adapted.endsWith('...')).toBe(true);
      expect(longContent.startsWith(adapted.slice(0, -3))).toBe(true);
      expect(longContent[adapted.length - 3]).toBe(' ');
    });

    it('should not truncate content within platform limits', async () => {
      const shortContent = 'Short post';
      const result = await tool.execute({
        content: shortContent,
        platforms: ['twitter'],
        dryRun: true,
      });

      expect(result.data!.results[0]!.adaptedContent).toBe('Short post');
    });

    it('should append hashtags inline for Twitter', async () => {
      const result = await tool.execute({
        content: 'Great day',
        platforms: ['twitter'],
        hashtags: ['awesome', '#blessed'],
        dryRun: true,
      });

      const adapted = result.data!.results[0]!.adaptedContent!;
      expect(adapted).toBe('Great day #awesome #blessed');
    });

    it('should append hashtags as footer for Instagram', async () => {
      const result = await tool.execute({
        content: 'Check this out',
        platforms: ['instagram'],
        hashtags: ['photography', 'nature'],
        dryRun: true,
      });

      const adapted = result.data!.results[0]!.adaptedContent!;
      expect(adapted).toBe('Check this out\n\n#photography #nature');
    });

    it('should not append hashtags for platforms with none style', async () => {
      const result = await tool.execute({
        content: 'Reddit post',
        platforms: ['reddit'],
        hashtags: ['test'],
        dryRun: true,
      });

      const adapted = result.data!.results[0]!.adaptedContent!;
      expect(adapted).toBe('Reddit post');
    });
  });

  /* ── Partial failures ─────────────────────────────────────────── */

  describe('partial failures', () => {
    it('should handle a mix of successes and failures', async () => {
      const executor = createMockExecutor({
        twitterPost: { success: true, data: { id: 'tw-1' } },
        linkedinPost: { success: false, error: 'LinkedIn API is down' },
        facebookPost: { success: true, data: { id: 'fb-1' } },
      });
      tool.setToolExecutor(executor);

      const result = await tool.execute({
        content: 'Hello',
        platforms: ['twitter', 'linkedin', 'facebook'],
      });

      expect(result.success).toBe(true); // at least one succeeded
      expect(result.data!.successful).toBe(2);
      expect(result.data!.failed).toBe(1);

      const linkedinResult = result.data!.results.find((r) => r.platform === 'linkedin')!;
      expect(linkedinResult.success).toBe(false);
      expect(linkedinResult.error).toBe('LinkedIn API is down');
    });

    it('should report success=false when ALL platforms fail', async () => {
      const executor = createMockExecutor({
        twitterPost: { success: false, error: 'Fail 1' },
        linkedinPost: { success: false, error: 'Fail 2' },
      });
      tool.setToolExecutor(executor);

      const result = await tool.execute({
        content: 'Hello',
        platforms: ['twitter', 'linkedin'],
      });

      expect(result.success).toBe(false);
      expect(result.data!.successful).toBe(0);
      expect(result.data!.failed).toBe(2);
    });

    it('should catch thrown errors from executor and report them gracefully', async () => {
      const executor = vi.fn(async () => {
        throw new Error('Network timeout');
      });
      tool.setToolExecutor(executor);

      const result = await tool.execute({
        content: 'Hello',
        platforms: ['twitter'],
      });

      expect(result.success).toBe(false);
      expect(result.data!.results[0]!.error).toBe('Network timeout');
    });

    it('should catch non-Error thrown values', async () => {
      const executor = vi.fn(async () => {
        throw 'string error'; // eslint-disable-line no-throw-literal
      });
      tool.setToolExecutor(executor);

      const result = await tool.execute({
        content: 'Hello',
        platforms: ['twitter'],
      });

      expect(result.data!.results[0]!.error).toBe('string error');
    });
  });

  /* ── Missing executor ─────────────────────────────────────────── */

  describe('missing tool executor', () => {
    it('should report per-platform errors when no executor is set', async () => {
      const result = await tool.execute({
        content: 'No executor available',
        platforms: ['twitter', 'linkedin'],
      });

      expect(result.success).toBe(false);
      expect(result.data!.failed).toBe(2);
      for (const r of result.data!.results) {
        expect(r.success).toBe(false);
        expect(r.error).toContain('No tool executor available');
      }
    });
  });

  /* ── Tool name mapping ────────────────────────────────────────── */

  describe('tool name mapping', () => {
    it('should map known platforms to their expected tool names', async () => {
      const executor = createMockExecutor();
      tool.setToolExecutor(executor);

      const platforms = ['twitter', 'instagram', 'reddit', 'youtube', 'bluesky', 'mastodon', 'threads'];
      const expectedToolNames = [
        'twitterPost', 'instagramPost', 'redditSubmitPost', 'youtubeUpload',
        'blueskyPost', 'mastodonPost', 'threadsPost',
      ];

      await tool.execute({
        content: 'Test',
        platforms,
        mediaUrls: ['https://cdn.example.com/tool-map-media.mp4'],
      });

      for (const expected of expectedToolNames) {
        expect(executor).toHaveBeenCalledWith(expected, expect.any(Object));
      }
    });

    it('should fallback to "<platform>Post" for unknown platforms', async () => {
      const executor = createMockExecutor();
      tool.setToolExecutor(executor);

      await tool.execute({
        content: 'Test',
        platforms: ['myplatform'],
      });

      expect(executor).toHaveBeenCalledWith('myplatformPost', expect.any(Object));
    });
  });

  /* ── Platform-specific arg building ───────────────────────────── */

  describe('platform-specific tool arguments', () => {
    it('should build twitter args with text field', async () => {
      const executor = createMockExecutor();
      tool.setToolExecutor(executor);
      await tool.execute({ content: 'Tweet!', platforms: ['twitter'] });
      expect(executor).toHaveBeenCalledWith('twitterPost', expect.objectContaining({ text: 'Tweet!' }));
    });

    it('should build instagram args with caption + imageUrls', async () => {
      const executor = createMockExecutor();
      tool.setToolExecutor(executor);
      await tool.execute({
        content: 'IG post',
        platforms: ['instagram'],
        mediaUrls: ['https://cdn.example.com/photo.jpg'],
      });
      expect(executor).toHaveBeenCalledWith(
        'instagramPost',
        expect.objectContaining({
          caption: 'IG post',
          imageUrls: ['https://cdn.example.com/photo.jpg'],
        }),
      );
    });

    it('should build reddit args with required content/type fields', async () => {
      const executor = createMockExecutor();
      tool.setToolExecutor(executor);
      await tool.execute({ content: 'Reddit thread', platforms: ['reddit'] });
      expect(executor).toHaveBeenCalledWith(
        'redditSubmitPost',
        expect.objectContaining({
          subreddit: 'self',
          title: expect.any(String),
          content: 'Reddit thread',
          type: 'text',
        }),
      );
    });

    it('should build youtube args with required videoUrl', async () => {
      const executor = createMockExecutor();
      tool.setToolExecutor(executor);
      await tool.execute({
        content: 'Video description',
        platforms: ['youtube'],
        mediaUrls: ['https://cdn.example.com/video.mp4'],
      });
      expect(executor).toHaveBeenCalledWith(
        'youtubeUpload',
        expect.objectContaining({
          videoUrl: 'https://cdn.example.com/video.mp4',
          title: expect.any(String),
          description: 'Video description',
        }),
      );
    });

    it('should fail youtube post when no video URL is provided', async () => {
      const executor = createMockExecutor();
      tool.setToolExecutor(executor);

      const result = await tool.execute({
        content: 'Video description',
        platforms: ['youtube'],
      });

      expect(result.success).toBe(false);
      expect(result.data!.results[0]!.error).toContain('youtube requires videoUrl');
      expect(executor).not.toHaveBeenCalled();
    });

    it('should allow platformConfigs overrides for pinterest', async () => {
      const executor = createMockExecutor();
      tool.setToolExecutor(executor);

      await tool.execute({
        content: 'Pin this',
        platforms: ['pinterest'],
        mediaUrls: ['https://cdn.example.com/image.jpg'],
        platformConfigs: {
          pinterest: {
            boardId: 'board-123',
            mediaType: 'image',
          },
        },
      });

      expect(executor).toHaveBeenCalledWith(
        'pinterestPin',
        expect.objectContaining({
          boardId: 'board-123',
          mediaType: 'image',
          mediaUrl: 'https://cdn.example.com/image.jpg',
        }),
      );
    });

    it('should fail lemmy post when communityId is missing', async () => {
      const executor = createMockExecutor();
      tool.setToolExecutor(executor);

      const result = await tool.execute({
        content: 'Lemmy post',
        platforms: ['lemmy'],
      });

      expect(result.success).toBe(false);
      expect(result.data!.results[0]!.error).toContain('lemmy requires communityId');
      expect(executor).not.toHaveBeenCalled();
    });
  });
});

/* ── Fitting each version to its destination ─────────────────────── */

describe('MultiChannelPostTool fitting each version to its destination', () => {
  /** One grapheme: four emoji joined by three zero-width joiners, 11 UTF-16 code units. */
  const FAMILY = '\u{1F468}‍\u{1F469}‍\u{1F467}‍\u{1F466}';
  /** One grapheme: an e and a combining acute accent. */
  const ACCENT = 'é';
  const LINK = 'https://example.com/launch?utm_source=feed&utm_medium=social#signup';
  const COUNTS = {
    // The earlier count and limit for X, here a stand-in for the X package's weighted count.
    twitter: { count: (text: string) => text.length, limit: 280 },
    mastodon: { count: countMastodonCharacters, limits: { maxCharacters: 500, charactersReservedPerUrl: 23 } },
  };

  /** ASCII words of exactly `n` characters, ending in a letter. */
  function words(n: number): string {
    const text = 'word '.repeat(Math.ceil(n / 5) + 1).slice(0, n);
    return text.endsWith(' ') ? `${text.slice(0, -1)}z` : text;
  }

  function sentArgs(executor: ToolExecutorFn, toolName: string): Record<string, any> {
    const call = (executor as any).mock.calls.find(([name]: [string]) => name === toolName);
    expect(call).toBeDefined();
    return call[1];
  }

  let tool: MultiChannelPostTool;

  beforeEach(() => {
    tool = new MultiChannelPostTool();
    tool.setSuppliedCounts(COUNTS);
  });

  it('sends two supplied versions as written with the media, and fits the base text for the other networks', async () => {
    const executor = createMockExecutor();
    tool.setToolExecutor(executor);
    // 300 graphemes in 329 UTF-16 code units: at Bluesky's limit.
    const blueskyVersion = `${'a'.repeat(296)} ${FAMILY.repeat(3)}`;
    const mastodonVersion = `Mastodon gets its own text ${LINK}`;
    const content = words(3000);
    const media = 'https://cdn.example.com/photo.jpg';

    const result = await tool.execute({
      content,
      platforms: ['bluesky', 'mastodon', 'telegram', 'discord'],
      adaptations: { bluesky: blueskyVersion, mastodon: mastodonVersion },
      mediaUrls: [media],
    });

    expect(result.data!.successful).toBe(4);
    expect(executor).toHaveBeenCalledWith('blueskyPost', expect.objectContaining({ text: blueskyVersion }));
    expect(executor).toHaveBeenCalledWith(
      'mastodonPost',
      expect.objectContaining({ text: mastodonVersion, mediaPath: media }),
    );

    // With a photo, the Telegram text is a caption: 1,024 at most, cut after a whole word.
    const caption = sentArgs(executor, 'telegramPost');
    expect(caption.mediaPath).toBe(media);
    expect(caption.text.length).toBeLessThanOrEqual(1024);
    expect(caption.text.endsWith('...')).toBe(true);
    expect(content.startsWith(caption.text.slice(0, -3))).toBe(true);
    expect(content[caption.text.length - 3]).toBe(' ');

    const discord = sentArgs(executor, 'discordPost');
    expect(discord.text.length).toBeLessThanOrEqual(2000);
    expect(content.startsWith(discord.text.slice(0, -3))).toBe(true);
    expect(content[discord.text.length - 3]).toBe(' ');

    const byPlatform = Object.fromEntries(result.data!.results.map((r) => [r.platform, r]));
    expect(byPlatform.bluesky).toMatchObject({
      success: true, adaptedContent: blueskyVersion, count: 300, limit: 300, unit: 'graphemes',
    });
    expect(byPlatform.mastodon).toMatchObject({ success: true, adaptedContent: mastodonVersion, limit: 500, unit: 'supplied' });
    expect(byPlatform.telegram).toMatchObject({ success: true, adaptedContent: caption.text, limit: 1024, unit: 'utf16-units' });
    expect(byPlatform.telegram.omitted.text).toBe(content.slice(caption.text.length - 2));
    expect(byPlatform.discord).toMatchObject({ success: true, adaptedContent: discord.text, limit: 2000 });
  });

  it('reports a supplied version over its limit as an error that names the count and the limit, and posts the others', async () => {
    const executor = createMockExecutor();
    tool.setToolExecutor(executor);
    const version = `${'a'.repeat(297)} ${FAMILY.repeat(3)}`; // 301 graphemes

    for (const dryRun of [false, true]) {
      const result = await tool.execute({
        content: 'Short post',
        platforms: ['bluesky', 'linkedin'],
        adaptations: { bluesky: version },
        dryRun,
      });

      const bluesky = result.data!.results.find((r) => r.platform === 'bluesky')!;
      expect(bluesky).toMatchObject({ success: false, adaptedContent: version, count: 301, limit: 300 });
      expect(bluesky.error).toMatch(/301/);
      expect(bluesky.error).toMatch(/300/);
      expect(result.success).toBe(true);
      expect(result.data!.successful).toBe(1);
    }
    expect(executor).toHaveBeenCalledTimes(1);
    expect(executor).toHaveBeenCalledWith('linkedinPost', expect.objectContaining({ text: 'Short post' }));
  });

  it('leaves out whole words, never part of a word, an emoji, an accent or a web address', async () => {
    const run = async (content: string) =>
      (await tool.execute({ content, platforms: ['bluesky'], dryRun: true })).data!.results[0]!;

    const link = await run(`${'a'.repeat(280)} ${LINK}`);
    expect(link).toMatchObject({ success: true, adaptedContent: `${'a'.repeat(280)}...` });
    expect(link.omitted.text).toBe(LINK);

    // 301 UTF-16 code units but 300 graphemes: it fits whole.
    const accent = `${'a'.repeat(295)} caf${ACCENT}`;
    expect(await run(accent)).toMatchObject({ success: true, adaptedContent: accent, count: 300 });

    const emoji = await run(`${'a'.repeat(297)} ${FAMILY.repeat(3)}`);
    expect(emoji).toMatchObject({ success: true, adaptedContent: `${'a'.repeat(297)}...`, count: 300 });

    const word = await run('x'.repeat(400));
    expect(word.success).toBe(false);
    expect(word.error).toMatch(/whole word/);
  });

  it('cuts text written without spaces between words, and keeps a cut web address linkable on Bluesky', async () => {
    const run = async (content: string) =>
      (await tool.execute({ content, platforms: ['bluesky'], dryRun: true })).data!.results[0]!;

    for (const japanese of [
      '今日は新しい機能を公開しました。'.repeat(20), // 320 graphemes, no whitespace
      'C#で新しいアプリを作りました。'.repeat(20), // 320, starting with a # that is no hashtag
      'Node.jsの新しい機能を公開しました。'.repeat(15), // 315, starting with a name that is no web address
    ]) {
      const cut = await run(japanese);
      expect(cut).toMatchObject({ success: true, limit: 300 });
      expect(cut.count).toBeGreaterThan(250);
      expect(cut.adaptedContent.endsWith('...')).toBe(true);
      expect(japanese.startsWith(cut.adaptedContent.slice(0, -3))).toBe(true);
    }

    const link = await run(`${'a'.repeat(250)} https://example.com/launch ${'b'.repeat(30)}`);
    expect(link).toMatchObject({ success: true, adaptedContent: `${'a'.repeat(250)} https://example.com/launch ...` });
    const rich = new RichText({ text: link.adaptedContent });
    rich.detectFacetsWithoutResolution();
    const uris = (rich.facets ?? []).flatMap((facet) => facet.features).map((feature) => feature.uri);
    expect(uris).toEqual(['https://example.com/launch']);
  });

  it('fits the title fallbacks to whole words and keeps a title that fits as it is', async () => {
    const platforms = ['reddit', 'youtube', 'pinterest', 'lemmy'];
    const platformConfigs = { reddit: { type: 'text' }, pinterest: { boardId: 'board-1' }, lemmy: { communityId: 7 } };
    const mediaUrls = ['https://cdn.example.com/video.mp4'];

    const long = words(500);
    const executor = createMockExecutor();
    tool.setToolExecutor(executor);
    await tool.execute({ content: long, platforms, platformConfigs, mediaUrls });

    const titles = {
      reddit: [sentArgs(executor, 'redditSubmitPost').title, 300],
      youtube: [sentArgs(executor, 'youtubeUpload').title, 100],
      pinterest: [sentArgs(executor, 'pinterestPin').title, 100],
      lemmy: [sentArgs(executor, 'lemmyPost').name, 200],
    } as const;
    for (const [title, limit] of Object.values(titles)) {
      expect(title.length).toBeLessThanOrEqual(limit);
      expect(title.length).toBeGreaterThan(limit - 6);
      expect(long.startsWith(title)).toBe(true);
      expect(long[title.length]).toBe(' ');
    }

    const short = createMockExecutor();
    tool.setToolExecutor(short);
    await tool.execute({ content: 'Short title', platforms, platformConfigs, mediaUrls });
    expect(sentArgs(short, 'redditSubmitPost').title).toBe('Short title');
    expect(sentArgs(short, 'youtubeUpload').title).toBe('Short title');
    expect(sentArgs(short, 'pinterestPin').title).toBe('Short title');
    expect(sentArgs(short, 'lemmyPost').name).toBe('Short title');
  });

  it('reports a title fallback whose first word does not fit, naming the setting to supply', async () => {
    const executor = createMockExecutor();
    tool.setToolExecutor(executor);
    const result = await tool.execute({
      content: `${'x'.repeat(250)} rest`,
      platforms: ['youtube', 'lemmy'],
      platformConfigs: { lemmy: { communityId: 7 } },
      mediaUrls: ['https://cdn.example.com/video.mp4'],
    });

    const [youtube, lemmy] = result.data!.results;
    expect(youtube.success).toBe(false);
    expect(youtube.error).toMatch(/platformConfigs\.youtube\.title/);
    expect(lemmy.success).toBe(false);
    expect(lemmy.error).toMatch(/platformConfigs\.lemmy\.name/);
    expect(executor).not.toHaveBeenCalled();
  });

  it('reports a title fallback that does not fit in a dry run as a real run does', async () => {
    const result = await tool.execute({
      content: 'x'.repeat(101),
      platforms: ['youtube'],
      mediaUrls: ['https://cdn.example.com/v.mp4'],
      dryRun: true,
    });
    const [youtube] = result.data!.results;
    expect(youtube.success).toBe(false);
    expect(youtube.error).toMatch(/platformConfigs\.youtube\.title/);
  });

  it('names the omission when the first word fits only without it', async () => {
    const result = await tool.execute({ content: `${'a'.repeat(298)} bb`, platforms: ['bluesky'], dryRun: true });
    const [bluesky] = result.data!.results;
    expect(bluesky.success).toBe(false);
    expect(bluesky.error).toMatch(/"\.\.\."/);
    expect(bluesky.error).not.toMatch(/No whole word/);
  });

  it('takes a Lemmy post name on one line, and asks for a name when the content gives fewer than 3 characters', async () => {
    const executor = createMockExecutor();
    tool.setToolExecutor(executor);
    const lemmy = { lemmy: { communityId: 7 } };

    await tool.execute({ content: 'Launch day\nDetails inside', platforms: ['lemmy'], platformConfigs: lemmy });
    expect(sentArgs(executor, 'lemmyPost')).toMatchObject({
      name: 'Launch day Details inside',
      body: 'Launch day\nDetails inside',
    });

    const carriage = createMockExecutor();
    tool.setToolExecutor(carriage);
    await tool.execute({ content: 'Launch\rDetails', platforms: ['lemmy'], platformConfigs: lemmy });
    expect(sentArgs(carriage, 'lemmyPost')).toMatchObject({ name: 'Launch Details', body: 'Launch\rDetails' });

    const short = createMockExecutor();
    tool.setToolExecutor(short);
    const result = await tool.execute({ content: 'Hi', platforms: ['lemmy'], platformConfigs: lemmy });
    expect(result.data!.results[0]!.success).toBe(false);
    expect(result.data!.results[0]!.error).toMatch(/platformConfigs\.lemmy\.name/);
    expect(short).not.toHaveBeenCalled();

    // Lemmy trims the Unicode White_Space set, which holds U+0085 (NEXT LINE), before it counts: "Hi\u0085" is 2.
    const nextLine = await tool.execute({ content: 'Hi\u0085', platforms: ['lemmy'], platformConfigs: lemmy });
    expect(nextLine.data!.results[0]!.success).toBe(false);
    expect(nextLine.data!.results[0]!.error).toMatch(/platformConfigs\.lemmy\.name/);
    expect(short).not.toHaveBeenCalled();
  });

  it('posts a configured body whatever the base content counts, and takes a title from the content as before', async () => {
    const executor = createMockExecutor();
    tool.setToolExecutor(executor);
    const video = 'https://cdn.example.com/video.mp4';

    // Each platform's body comes from platformConfigs or the media, so the base content is never sent as the body.
    const result = await tool.execute({
      content: 'x'.repeat(60001),
      adaptations: { lemmy: 'y'.repeat(60001) },
      platforms: ['reddit', 'youtube', 'pinterest', 'tiktok', 'lemmy'],
      mediaUrls: [video],
      platformConfigs: {
        reddit: { title: 'Title', content: 'Actual short body', type: 'text' },
        youtube: { title: 'Title', description: 'Short description' },
        pinterest: { boardId: 'board-1', title: 'Title', description: 'Short description' },
        tiktok: { caption: 'Short caption' },
        lemmy: { communityId: 7, name: 'Title', body: 'Short body' },
      },
    });

    expect(result.data!.results.map((r) => [r.platform, r.success, r.error])).toEqual([
      ['reddit', true, undefined],
      ['youtube', true, undefined],
      ['pinterest', true, undefined],
      ['tiktok', true, undefined],
      ['lemmy', true, undefined],
    ]);
    expect(sentArgs(executor, 'redditSubmitPost')).toMatchObject({ title: 'Title', content: 'Actual short body' });
    expect(sentArgs(executor, 'youtubeUpload')).toMatchObject({ title: 'Title', description: 'Short description' });
    expect(sentArgs(executor, 'pinterestPin')).toMatchObject({ title: 'Title', description: 'Short description' });
    expect(sentArgs(executor, 'tiktokUpload')).toMatchObject({ caption: 'Short caption' });
    expect(sentArgs(executor, 'lemmyPost')).toMatchObject({ name: 'Title', body: 'Short body' });

    // An image post's body is the media address; its title still comes from the content.
    const image = createMockExecutor();
    tool.setToolExecutor(image);
    const picture = await tool.execute({
      content: `Launch day ${'x'.repeat(40001)}`,
      platforms: ['reddit'],
      mediaUrls: ['https://cdn.example.com/photo.jpg'],
    });
    expect(picture.data!.results[0]).toMatchObject({ success: true });
    expect(sentArgs(image, 'redditSubmitPost')).toMatchObject({
      title: 'Launch day',
      content: 'https://cdn.example.com/photo.jpg',
      type: 'image',
    });

    // With the body configured but no title, a first word too long for the title is reported, never sent empty.
    const untitled = createMockExecutor();
    tool.setToolExecutor(untitled);
    const noTitle = await tool.execute({
      content: 'x'.repeat(6000),
      platforms: ['youtube'],
      mediaUrls: [video],
      platformConfigs: { youtube: { description: 'Short description' } },
    });
    expect(noTitle.data!.results[0]!.success).toBe(false);
    expect(noTitle.data!.results[0]!.error).toMatch(/platformConfigs\.youtube\.title/);
    expect(untitled).not.toHaveBeenCalled();
  });

  it('needs a supplied count for X and Mastodon, and posts to the other networks', async () => {
    const bare = new MultiChannelPostTool();
    const executor = createMockExecutor();
    bare.setToolExecutor(executor);

    const result = await bare.execute({ content: 'Hello', platforms: ['twitter', 'mastodon', 'linkedin'] });

    const [twitter, mastodon, linkedin] = result.data!.results;
    expect(twitter.success).toBe(false);
    expect(twitter.error).toMatch(/"twitter" in the supplied counts/);
    expect(mastodon.success).toBe(false);
    expect(mastodon.error).toMatch(/"mastodon" in the supplied counts/);
    expect(linkedin.success).toBe(true);
    expect(executor).toHaveBeenCalledTimes(1);
    expect(executor).toHaveBeenCalledWith('linkedinPost', expect.objectContaining({ text: 'Hello' }));
  });

  it('fits a Telegram message to 4,096 and a Telegram photo caption to 1,024', async () => {
    const content = words(2000);
    const message = await tool.execute({ content, platforms: ['telegram'], dryRun: true });
    expect(message.data!.results[0]).toMatchObject({ adaptedContent: content, count: 2000, limit: 4096 });

    const photo = await tool.execute({
      content, platforms: ['telegram'], dryRun: true, mediaUrls: ['https://cdn.example.com/photo.jpg'],
    });
    const caption = photo.data!.results[0]!;
    expect(caption.limit).toBe(1024);
    expect(caption.adaptedContent!.length).toBeLessThanOrEqual(1024);
    expect(caption.adaptedContent!.endsWith('...')).toBe(true);
  });

  it('counts a Mastodon content warning with the text', async () => {
    const content = words(499);
    const plain = await tool.execute({ content, platforms: ['mastodon'], dryRun: true });
    expect(plain.data!.results[0]).toMatchObject({ adaptedContent: content, count: 499, limit: 500 });

    const warned = await tool.execute({
      content, platforms: ['mastodon'], dryRun: true, platformConfigs: { mastodon: { spoilerText: 'cw' } },
    });
    const result = warned.data!.results[0]!;
    expect(result.adaptedContent).not.toBe(content);
    expect(result.adaptedContent!.endsWith('...')).toBe(true);
    expect(result.count).toBeLessThanOrEqual(500);
    expect(result.count).toBe(countMastodonCharacters(result.adaptedContent!, COUNTS.mastodon.limits, 'cw'));
  });

  it('reports a Mastodon content warning over the limit alone as an error when there is no content', async () => {
    const executor = createMockExecutor();
    tool.setToolExecutor(executor);
    const spoilerText = 'w'.repeat(501);
    for (const dryRun of [true, false]) {
      const result = await tool.execute({
        content: '', platforms: ['mastodon'], platformConfigs: { mastodon: { spoilerText } }, dryRun,
      });
      const mastodon = result.data!.results[0]!;
      expect(mastodon).toMatchObject({ success: false, limit: 500 });
      expect(mastodon.count).toBe(countMastodonCharacters('', COUNTS.mastodon.limits, spoilerText));
      expect(mastodon.error).toMatch(/content warning/);
    }
    expect(executor).not.toHaveBeenCalled();

    const fits = await tool.execute({
      content: '', platforms: ['mastodon'], platformConfigs: { mastodon: { spoilerText: 'cw' } }, dryRun: true,
    });
    expect(fits.data!.results[0]).toMatchObject({ success: true, adaptedContent: '' });
  });
});

// @ts-nocheck
/**
 * @fileoverview Multi-Channel Post Tool — publish adapted content to N platforms.
 *
 * This tool acts as an orchestrator that delegates to per-platform post tools
 * (twitterPost, instagramPost, linkedinPost, etc.) and aggregates results.
 * It fits content to each platform's limit, in the platform's own unit, before
 * posting, leaving out whole words and never part of a word, an emoji or a web
 * address (see ./count.ts).
 */

import {
  countText,
  fitText,
  type CountUnit,
  type Destination,
  type FitInput,
  type FitOmitted,
  type SuppliedCounts,
} from './count.js';

/* ------------------------------------------------------------------ */
/*  Types                                                              */
/* ------------------------------------------------------------------ */

export interface MultiChannelPostInput {
  /** Base content to publish. */
  content: string;
  /** Target platforms (e.g., ['twitter', 'linkedin', 'instagram']). */
  platforms: string[];
  /** Optional per-platform versions, each sent as written and never shortened. */
  adaptations?: Record<string, string>;
  /** Optional media URLs to attach. */
  mediaUrls?: string[];
  /** Optional per-platform argument overrides passed to the platform tool. */
  platformConfigs?: Record<string, Record<string, unknown>>;
  /** Optional hashtags to include (adapted per platform). */
  hashtags?: string[];
  /** Optional: if true, don't actually post — just show adapted content. */
  dryRun?: boolean;
}

export interface PlatformPostResult {
  platform: string;
  success: boolean;
  postId?: string;
  url?: string;
  adaptedContent?: string;
  /** The adapted content's count, in the platform's unit. */
  count?: number;
  /** The platform's limit, in the same unit. */
  limit?: number;
  unit?: CountUnit;
  /** What the fit left out of the content and hashtags, when it left anything out. */
  omitted?: FitOmitted;
  error?: string;
}

/** The text for one platform, its count and anything the fit left out, or the reason it cannot be sent. */
interface AdaptedText {
  text?: string;
  count?: number;
  limit?: number;
  unit?: CountUnit;
  omitted?: FitOmitted;
  /** The title or post name taken from the text, for a platform that takes one and has none configured. */
  title?: string;
  error?: string;
}

/** Words for each unit in error messages. */
const UNIT_WORDS: Record<CountUnit, string> = {
  graphemes: 'graphemes',
  'code-points': 'code points',
  'utf16-units': 'UTF-16 code units',
  'utf8-bytes': 'UTF-8 bytes',
  'threads-characters': 'characters',
  supplied: 'by the supplied count',
};

/**
 * The Unicode White_Space characters at either end of a text, as Rust's str::trim removes them: U+0085 (NEXT LINE)
 * included and U+FEFF left, unlike JavaScript's trim (https://doc.rust-lang.org/std/primitive.str.html#method.trim,
 * https://www.unicode.org/Public/UCD/latest/ucd/PropList.txt).
 */
const WHITE_SPACE = String.raw`[\t-\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]`;
const WHITE_SPACE_ENDS = new RegExp(`^${WHITE_SPACE}+|${WHITE_SPACE}+$`, 'gu');

export interface MultiChannelPostOutput {
  totalPlatforms: number;
  successful: number;
  failed: number;
  results: PlatformPostResult[];
}

/* ------------------------------------------------------------------ */
/*  Tool executor callback type                                        */
/* ------------------------------------------------------------------ */

export type ToolExecutorFn = (
  toolName: string,
  args: Record<string, unknown>,
) => Promise<{ success: boolean; data?: Record<string, unknown>; error?: string }>;

/* ------------------------------------------------------------------ */
/*  MultiChannelPostTool                                               */
/* ------------------------------------------------------------------ */

export class MultiChannelPostTool {
  readonly id = 'multiChannelPost';
  readonly name = 'multiChannelPost';
  readonly displayName = 'Post to Multiple Platforms';
  readonly description =
    'Publish content to multiple social media platforms simultaneously with automatic ' +
    'platform-specific content adaptation. Supports Twitter, Instagram, Reddit, YouTube, ' +
    'TikTok, Pinterest, LinkedIn, Facebook, Threads, Bluesky, Mastodon.';
  readonly category = 'social';
  readonly version = '0.1.0';
  readonly hasSideEffects = true;

  readonly inputSchema = {
    type: 'object' as const,
    properties: {
      content: {
        type: 'string',
        description: 'Base content text to publish across platforms',
      },
      platforms: {
        type: 'array',
        items: { type: 'string' },
        // Built from TOOL_NAME_MAP, so every platform the tool can post to is named here.
        description:
          `Target platforms: ${Object.keys(MultiChannelPostTool.TOOL_NAME_MAP).join(', ')}. ` +
          'A lemmy post needs platformConfigs.lemmy.communityId.',
      },
      adaptations: {
        type: 'object',
        additionalProperties: { type: 'string' },
        description:
          'Optional per-platform versions (platform name -> text), each sent as written and never shortened. ' +
          'A version over the platform limit is reported as an error for that platform.',
      },
      mediaUrls: {
        type: 'array',
        items: { type: 'string' },
        description: 'Media URLs or file paths to attach',
      },
      platformConfigs: {
        type: 'object',
        additionalProperties: {
          type: 'object',
          additionalProperties: true,
        },
        description:
          'Optional per-platform tool argument overrides (e.g. subreddit, boardId, videoUrl, communityId).',
      },
      hashtags: {
        type: 'array',
        items: { type: 'string' },
        description: 'Hashtags to include (adapted per platform conventions)',
      },
      dryRun: {
        type: 'boolean',
        description: 'If true, return adapted content without posting',
      },
    },
    required: ['content', 'platforms'],
  };

  /* -------------------------------------------------------------- */
  /*  Platform metadata                                              */
  /* -------------------------------------------------------------- */

  /** Platform hashtag conventions. Each platform's limit and unit are in ./count.ts. */
  private static readonly HASHTAG_STYLE: Record<string, 'inline' | 'footer' | 'none'> = {
    twitter: 'inline',
    instagram: 'footer',
    linkedin: 'footer',
    facebook: 'inline',
    threads: 'inline',
    mastodon: 'inline',
    tiktok: 'inline',
    reddit: 'none',
    bluesky: 'none',
    pinterest: 'none',
    youtube: 'inline',
  };

  /** The setting a platform's title or post name is configured in; without it, the title is taken from the text. */
  private static readonly TITLE_SETTING: Record<string, string> = {
    reddit: 'title',
    youtube: 'title',
    pinterest: 'title',
    lemmy: 'name',
  };

  /** Platform name -> per-platform post tool name. */
  private static readonly TOOL_NAME_MAP: Record<string, string> = {
    twitter: 'twitterPost',
    instagram: 'instagramPost',
    reddit: 'redditSubmitPost',
    youtube: 'youtubeUpload',
    tiktok: 'tiktokUpload',
    pinterest: 'pinterestPin',
    linkedin: 'linkedinPost',
    facebook: 'facebookPost',
    threads: 'threadsPost',
    bluesky: 'blueskyPost',
    mastodon: 'mastodonPost',
    farcaster: 'farcasterCast',
    lemmy: 'lemmyPost',
  };

  /* -------------------------------------------------------------- */
  /*  Tool executor — set by the orchestrator that loads this ext    */
  /* -------------------------------------------------------------- */

  private toolExecutor?: ToolExecutorFn;

  setToolExecutor(executor: ToolExecutorFn): void {
    this.toolExecutor = executor;
  }

  /* -------------------------------------------------------------- */
  /*  Supplied counts, set by the host for X and Mastodon            */
  /* -------------------------------------------------------------- */

  private suppliedCounts: SuppliedCounts = {};

  /**
   * Supplies the counts this package does not hold: X's count function and limit as `twitter`, and Mastodon's
   * `countMastodonCharacters` with the instance's limits as `mastodon`. Without them, a twitter or mastodon post is
   * reported as an error and the other platforms go on.
   */
  setSuppliedCounts(counts: SuppliedCounts): void {
    this.suppliedCounts = counts ?? {};
  }

  /* -------------------------------------------------------------- */
  /*  execute()                                                      */
  /* -------------------------------------------------------------- */

  async execute(
    args: MultiChannelPostInput,
  ): Promise<{ success: boolean; data?: MultiChannelPostOutput; error?: string }> {
    const results: PlatformPostResult[] = [];

    for (const platform of args.platforms) {
      const platformConfig = args.platformConfigs?.[platform];
      let adapted: AdaptedText;
      try {
        adapted = this.adaptForPlatform(args, platform, platformConfig);
      } catch (err: unknown) {
        results.push({ platform, success: false, error: err instanceof Error ? err.message : String(err) });
        continue;
      }

      const adaptedContent = adapted.text;
      const counted: Partial<PlatformPostResult> = {
        count: adapted.count,
        limit: adapted.limit,
        unit: adapted.unit,
        ...(adapted.omitted ? { omitted: adapted.omitted } : {}),
      };

      if (adapted.error) {
        results.push({ platform, success: false, adaptedContent, ...counted, error: adapted.error });
        continue;
      }

      // Dry-run mode: collect adapted content without posting.
      if (args.dryRun) {
        results.push({ platform, success: true, adaptedContent, ...counted });
        continue;
      }

      // A platform's text is always set when it has no error; a missing one is refused, never sent empty.
      if (adaptedContent === undefined) {
        results.push({ platform, success: false, ...counted, error: `No text was made for ${platform}.` });
        continue;
      }

      try {
        const toolName = this.getPostToolName(platform);
        const toolArgs = this.buildToolArgs(
          platform,
          adaptedContent,
          args.mediaUrls,
          platformConfig,
          adapted.title,
        );

        if (this.toolExecutor) {
          const result = await this.toolExecutor(toolName, toolArgs);
          results.push({
            platform,
            success: result.success,
            postId: (result.data?.id ?? result.data?.postId) as string | undefined,
            url: result.data?.url as string | undefined,
            adaptedContent,
            ...counted,
            error: result.error,
          });
        } else {
          results.push({
            platform,
            success: false,
            adaptedContent,
            ...counted,
            error: `No tool executor available. Platform tool "${toolName}" cannot be invoked.`,
          });
        }
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        results.push({
          platform,
          success: false,
          adaptedContent,
          ...counted,
          error: message,
        });
      }
    }

    const successful = results.filter((r) => r.success).length;

    return {
      success: successful > 0,
      data: {
        totalPlatforms: args.platforms.length,
        successful,
        failed: args.platforms.length - successful,
        results,
      },
    };
  }

  /* -------------------------------------------------------------- */
  /*  Content adaptation                                             */
  /* -------------------------------------------------------------- */

  /**
   * The text for one platform. A supplied version is counted and sent as written, never shortened. Otherwise the
   * content and the platform's hashtags are fitted to the platform's limit: whole words from the start of the content,
   * then the hashtags while they fit, with `...` after the last word when words are left out (after a space when that
   * word holds a web address). When the platform posts a configured or media body in place of this text, the text's
   * limit blocks nothing. A title the platform takes from the text is worked out here too, so a dry run reports the
   * same title errors as a real run.
   */
  private adaptForPlatform(
    args: MultiChannelPostInput,
    platform: string,
    platformConfig?: Record<string, unknown>,
  ): AdaptedText {
    const destination = this.destinationFor(platform, args.mediaUrls, platformConfig);
    const sent = this.sendsAdaptedText(platform, args.mediaUrls, platformConfig);

    const version = args.adaptations?.[platform];
    if (version !== undefined && version !== null) {
      const counted = countText(version, destination, this.suppliedCounts);
      const adapted: AdaptedText = { text: version, ...counted };
      if (sent && counted.count > counted.limit) {
        adapted.error =
          `The ${platform} version counts ${counted.count} ${UNIT_WORDS[counted.unit]}, over the limit of ` +
          `${counted.limit}. A supplied version is sent as written and never shortened.`;
      }
      return this.withTitle(adapted, platform, platformConfig, { optional: version });
    }

    const content = args.content;
    const hashtagStyle = MultiChannelPostTool.HASHTAG_STYLE[platform] ?? 'none';
    const tags =
      args.hashtags?.length && hashtagStyle !== 'none'
        ? args.hashtags.map((t) => ({ text: t.startsWith('#') ? t : `#${t}`, required: false }))
        : [];
    const parts: FitInput = { optional: content, tags, tagPlacement: hashtagStyle === 'footer' ? 'footer' : 'inline' };
    const fit = fitText({ ...parts, omission: '...' }, destination, this.suppliedCounts);
    const omitted = fit.omitted.text || fit.omitted.tags.length ? fit.omitted : undefined;
    const adapted: AdaptedText = { text: fit.text, count: fit.count, limit: fit.limit, unit: fit.unit, omitted };
    if (sent && !fit.fits) {
      adapted.error =
        `The ${platform} post counts ${fit.count} ${UNIT_WORDS[fit.unit]} with none of the content, over the limit of ` +
        `${fit.limit}${destination.spoilerText ? ', as its content warning counts with the text' : ''}.`;
    } else if (sent && !fit.text.trim() && typeof content === 'string' && content.trim()) {
      const limit = `the ${platform} limit of ${fit.limit} ${UNIT_WORDS[fit.unit]}`;
      adapted.error = fitText(parts, destination, this.suppliedCounts).text.trim()
        ? `The first word of the content fits ${limit} only without the "..." put after it when words are left ` +
          'out, and words are never broken.'
        : `No whole word of the content fits ${limit}, and words are never broken.`;
    }
    return this.withTitle(adapted, platform, platformConfig, parts);
  }

  /**
   * Adds the title a platform takes from the text when none is configured, or the reason there is none. Left as it is
   * when the text already has an error.
   */
  private withTitle(
    adapted: AdaptedText,
    platform: string,
    platformConfig: Record<string, unknown> | undefined,
    parts: FitInput,
  ): AdaptedText {
    const setting = MultiChannelPostTool.TITLE_SETTING[platform];
    if (!setting || adapted.error || this.getOptionalString(platformConfig?.[setting])) return adapted;
    try {
      adapted.title = this.titleFromContent(platform, parts, setting);
    } catch (err: unknown) {
      adapted.error = err instanceof Error ? err.message : String(err);
    }
    return adapted;
  }

  /**
   * Whether the platform posts the adapted text as its body. A Reddit post with `content` configured, or an image or
   * link post, whose body is the media address; YouTube and Pinterest with `description`; TikTok with `caption`; and
   * Lemmy with `body` post the configured value instead, as buildToolArgs does.
   */
  private sendsAdaptedText(
    platform: string,
    mediaUrls?: string[],
    platformConfig?: Record<string, unknown>,
  ): boolean {
    const config = platformConfig ?? {};
    switch (platform) {
      case 'reddit': {
        if (this.getOptionalString(config['content'])) return false;
        const mediaUrl = this.getOptionalString(config['mediaUrl']) ?? mediaUrls?.[0];
        const type = this.getOptionalString(config['type']) ?? (mediaUrl ? 'image' : 'text');
        return type !== 'image' && type !== 'link';
      }
      case 'youtube':
      case 'pinterest':
        return !this.getOptionalString(config['description']);
      case 'tiktok':
        return !this.getOptionalString(config['caption']);
      case 'lemmy':
        return !this.getOptionalString(config['body']);
      default:
        return true;
    }
  }

  /** The destination a platform's main text fills: a Telegram post with media carries a caption. */
  private destinationFor(
    platform: string,
    mediaUrls?: string[],
    platformConfig?: Record<string, unknown>,
  ): Destination {
    const config = platformConfig ?? {};
    if (platform === 'telegram') {
      const media =
        this.getOptionalString(config['mediaPath']) ??
        this.getOptionalString(config['mediaUrl']) ??
        mediaUrls?.[0];
      return { network: platform, field: media ? 'caption' : 'text' };
    }
    if (platform === 'mastodon') {
      return { network: platform, spoilerText: this.getOptionalString(config['spoilerText']) };
    }
    return { network: platform };
  }

  /**
   * A title taken from the text when none is configured: whole words from the start of the supplied version, or of the
   * content and then its hashtags, up to the platform's title limit. Throws when not even the first word fits. A Lemmy
   * post name is put on one line, and throws when under 3 code points once trimmed: Lemmy 0.19.22 refuses a post name
   * with a line break or of fewer than 3 code points
   * (https://github.com/LemmyNet/lemmy/blob/0.19.22/crates/utils/src/utils/validation.rs#L150-L152 and #L83-L85).
   * The name is trimmed as Lemmy trims it before it counts (see WHITE_SPACE_ENDS).
   */
  private titleFromContent(platform: string, parts: FitInput, setting: string): string {
    const lemmy = platform === 'lemmy';
    const oneLine = (text?: string) => text?.replace(/\r\n|\r|\n/g, ' ');
    const titleParts = lemmy ? { ...parts, required: oneLine(parts.required), optional: oneLine(parts.optional) } : parts;
    const fit = fitText(titleParts, { network: platform, field: 'title' }, this.suppliedCounts);
    if (!fit.text.trim() && (parts.optional ?? '').trim()) {
      throw new Error(
        `No whole word of the content fits the ${platform} title limit of ${fit.limit} ${UNIT_WORDS[fit.unit]}; ` +
          `supply platformConfigs.${platform}.${setting}.`,
      );
    }
    const trimmed = fit.text.replace(WHITE_SPACE_ENDS, '');
    if (lemmy && [...trimmed].length < 3) {
      throw new Error(
        `The lemmy post name taken from the content, "${trimmed}", is under the 3 code points Lemmy ` +
          `requires; supply platformConfigs.lemmy.${setting}.`,
      );
    }
    return fit.text;
  }

  /* -------------------------------------------------------------- */
  /*  Tool name / args mapping                                       */
  /* -------------------------------------------------------------- */

  /** Map platform to its per-platform post tool name. */
  private getPostToolName(platform: string): string {
    return MultiChannelPostTool.TOOL_NAME_MAP[platform] ?? `${platform}Post`;
  }

  /** Build platform-specific tool arguments. */
  private buildToolArgs(
    platform: string,
    content: string,
    mediaUrls?: string[],
    platformConfig?: Record<string, unknown>,
    title?: string,
  ): Record<string, unknown> {
    const config = platformConfig ?? {};
    const mediaUrl = this.getOptionalString(config['mediaUrl']) ?? mediaUrls?.[0];
    const mediaPath = this.getOptionalString(config['mediaPath']) ?? mediaUrl;

    switch (platform) {
      case 'twitter':
        return { text: content, mediaPath };
      case 'instagram':
        return {
          caption: content,
          imageUrls: this.requireStringArray(
            this.getOptionalStringArray(config['imageUrls']) ?? mediaUrls,
            'instagram requires imageUrls (provide mediaUrls or platformConfigs.instagram.imageUrls)',
          ),
        };
      case 'reddit': {
        const type =
          this.getOptionalString(config['type']) ??
          (mediaUrl ? 'image' : 'text');
        const bodyContent =
          this.getOptionalString(config['content']) ??
          (type === 'image' || type === 'link'
            ? this.requireString(
                mediaUrl,
                `reddit ${type} post requires a URL (provide mediaUrls or platformConfigs.reddit.content)`,
              )
            : content);

        return {
          subreddit: this.getOptionalString(config['subreddit']) ?? 'self',
          title: this.getOptionalString(config['title']) ?? title,
          content: bodyContent,
          type,
          pollOptions: this.getOptionalStringArray(config['pollOptions']),
          pollDurationDays: this.getOptionalNumber(config['pollDurationDays']),
          flairId: this.getOptionalString(config['flairId']),
          nsfw: this.getOptionalBoolean(config['nsfw']),
          spoiler: this.getOptionalBoolean(config['spoiler']),
        };
      }
      case 'youtube':
        return {
          videoUrl: this.requireString(
            this.getOptionalString(config['videoUrl']) ?? mediaUrl,
            'youtube requires videoUrl (provide mediaUrls or platformConfigs.youtube.videoUrl)',
          ),
          title: this.getOptionalString(config['title']) ?? title,
          description:
            this.getOptionalString(config['description']) ?? content,
          tags: this.getOptionalStringArray(config['tags']),
          categoryId: this.getOptionalString(config['categoryId']),
          privacyStatus: this.getOptionalString(config['privacyStatus']),
          mimeType: this.getOptionalString(config['mimeType']),
        };
      case 'tiktok':
        return {
          videoUrl: this.requireString(
            this.getOptionalString(config['videoUrl']) ?? mediaUrl,
            'tiktok requires videoUrl (provide mediaUrls or platformConfigs.tiktok.videoUrl)',
          ),
          caption: this.getOptionalString(config['caption']) ?? content,
          hashtags: this.getOptionalStringArray(config['hashtags']),
          privacyLevel: this.getOptionalString(config['privacyLevel']),
          disableComment: this.getOptionalBoolean(config['disableComment']),
          disableDuet: this.getOptionalBoolean(config['disableDuet']),
          disableStitch: this.getOptionalBoolean(config['disableStitch']),
          coverTimestampMs: this.getOptionalNumber(config['coverTimestampMs']),
        };
      case 'pinterest': {
        const mediaUrlsForCarousel =
          this.getOptionalStringArray(config['mediaUrls']);
        return {
          boardId: this.requireString(
            this.getOptionalString(config['boardId']),
            'pinterest requires boardId (provide platformConfigs.pinterest.boardId)',
          ),
          title: this.getOptionalString(config['title']) ?? title,
          description:
            this.getOptionalString(config['description']) ?? content,
          link: this.getOptionalString(config['link']),
          mediaType:
            this.getOptionalString(config['mediaType']) ??
            (mediaUrlsForCarousel && mediaUrlsForCarousel.length > 1
              ? 'carousel'
              : 'image'),
          mediaUrl: this.requireString(
            this.getOptionalString(config['mediaUrl']) ?? mediaUrl,
            'pinterest requires mediaUrl (provide mediaUrls or platformConfigs.pinterest.mediaUrl)',
          ),
          mediaUrls: mediaUrlsForCarousel,
          coverImageUrl: this.getOptionalString(config['coverImageUrl']),
          altText: this.getOptionalString(config['altText']),
          hashtags: this.getOptionalStringArray(config['hashtags']),
        };
      }
      case 'linkedin':
        return { text: content, mediaPath };
      case 'facebook':
        return {
          text: content,
          mediaPath,
          link: this.getOptionalString(config['link']),
          mediaType: this.getOptionalString(config['mediaType']),
          pageId: this.getOptionalString(config['pageId']),
        };
      case 'threads':
        return {
          text: content,
          imageUrl: this.getOptionalString(config['imageUrl']) ?? mediaUrl,
          videoUrl: this.getOptionalString(config['videoUrl']),
          carouselItems: config['carouselItems'],
        };
      case 'bluesky':
        return {
          text: content,
          imagePaths: this.getOptionalStringArray(config['imagePaths']),
          langs: this.getOptionalStringArray(config['langs']),
        };
      case 'mastodon':
        return {
          text: content,
          mediaPath,
          spoilerText: this.getOptionalString(config['spoilerText']),
          visibility: this.getOptionalString(config['visibility']),
          sensitive: this.getOptionalBoolean(config['sensitive']),
          language: this.getOptionalString(config['language']),
        };
      case 'farcaster':
        return {
          text: content,
          embeds: this.getOptionalStringArray(config['embeds']) ??
            (mediaUrl ? [mediaUrl] : undefined),
          channelId: this.getOptionalString(config['channelId']),
        };
      case 'lemmy':
        return {
          communityId: this.requireNumber(
            this.getOptionalNumber(config['communityId']),
            'lemmy requires communityId (provide platformConfigs.lemmy.communityId)',
          ),
          name: this.getOptionalString(config['name']) ?? title,
          body: this.getOptionalString(config['body']) ?? content,
          url: this.getOptionalString(config['url']) ?? mediaUrl,
        };
      default:
        return { text: content, mediaPath };
    }
  }

  private getOptionalString(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim() !== '' ? value : undefined;
  }

  private getOptionalStringArray(value: unknown): string[] | undefined {
    if (!Array.isArray(value)) return undefined;
    const values = value.filter((v): v is string => typeof v === 'string' && v.trim() !== '');
    return values.length ? values : undefined;
  }

  private getOptionalNumber(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
  }

  private getOptionalBoolean(value: unknown): boolean | undefined {
    return typeof value === 'boolean' ? value : undefined;
  }

  private requireString(value: string | undefined, error: string): string {
    if (!value) throw new Error(error);
    return value;
  }

  private requireNumber(value: number | undefined, error: string): number {
    if (typeof value !== 'number') throw new Error(error);
    return value;
  }

  private requireStringArray(value: string[] | undefined, error: string): string[] {
    if (!value || value.length === 0) throw new Error(error);
    return value;
  }
}

// @ts-nocheck
import type { MastodonService } from '../MastodonService.js';

export class MastodonPostTool {
  readonly id = 'mastodonPost';
  readonly name = 'mastodonPost';
  readonly displayName = 'Post Status';
  readonly description = 'Post a status (toot) to Mastodon with text, optional content warning, visibility level, and media.';
  readonly category = 'social';
  readonly version = '0.1.0';
  readonly hasSideEffects = true;

  readonly inputSchema = {
    type: 'object' as const,
    properties: {
      text: { type: 'string', description: 'Status text within the configured instance’s character limit' },
      spoilerText: { type: 'string', description: 'Content warning / spoiler text' },
      visibility: {
        type: 'string',
        enum: ['public', 'unlisted', 'private', 'direct'],
        description: 'Post visibility (default: public)',
      },
      mediaPath: { type: 'string', description: 'Path to media file to attach' },
      altText: { type: 'string', description: 'Accessibility description for the attached media' },
      sensitive: { type: 'boolean', description: 'Mark media as sensitive' },
      language: { type: 'string', description: 'ISO 639-1 language code (e.g. "en")' },
    },
    required: ['text'],
  };

  constructor(private service: MastodonService) {}

  async execute(args: {
    text: string;
    spoilerText?: string;
    visibility?: 'public' | 'unlisted' | 'private' | 'direct';
    mediaPath?: string;
    altText?: string;
    sensitive?: boolean;
    language?: string;
  }): Promise<{ success: boolean; data?: any; error?: string }> {
    const mediaIds: string[] = [];
    if (args.mediaPath) {
      try {
        mediaIds.push(await this.service.uploadMedia(args.mediaPath, args.altText));
      } catch {
        // Server errors can echo the configured bearer or a local file path.
        return { success: false, error: 'Could not upload the media.' };
      }
    }
    try {
      const result = await this.service.postStatus({
        text: args.text,
        spoilerText: args.spoilerText,
        visibility: args.visibility,
        mediaIds: mediaIds.length ? mediaIds : undefined,
        sensitive: args.sensitive,
        language: args.language,
      });
      return { success: true, data: result };
    } catch {
      return { success: false, error: 'Could not confirm the status. Check the instance before posting again.' };
    }
  }
}

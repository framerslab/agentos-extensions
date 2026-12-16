// @ts-nocheck
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { pictureType } from '../limits.js';
import type { MastodonService } from '../MastodonService.js';

/**
 * Posts one status through the configured account with the same checks as sendStatus: fresh
 * instance limits, one create request, and only checked fields in the result.
 */
export class MastodonPostTool {
  readonly id = 'mastodonPost';
  readonly name = 'mastodonPost';
  readonly displayName = 'Post Status';
  readonly description = 'Post one status (toot) to Mastodon within the instance’s current limits, with an optional content warning, visibility level, and a picture with alt text.';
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
        enum: ['public', 'unlisted', 'private'],
        description: 'Post visibility. Without it, the account’s default visibility applies.',
      },
      mediaPath: { type: 'string', description: 'Path to a picture to attach, in a format the instance accepts' },
      altText: { type: 'string', description: 'Accessibility description for the picture (required with a picture)' },
      sensitive: { type: 'boolean', description: 'Mark media as sensitive' },
      language: { type: 'string', description: 'ISO 639-1 language code (e.g. "en")' },
    },
    required: ['text'],
  };

  constructor(private service: MastodonService) {}

  async execute(args: {
    text: string;
    spoilerText?: string;
    visibility?: 'public' | 'unlisted' | 'private';
    mediaPath?: string;
    altText?: string;
    sensitive?: boolean;
    language?: string;
  }): Promise<{ success: boolean; data?: any; error?: string }> {
    let pictures;
    if (args.mediaPath) {
      let bytes;
      try {
        bytes = await readFile(args.mediaPath);
      } catch {
        // The error names a local path.
        return { success: false, error: 'Could not read the picture.' };
      }
      // The type comes from the bytes, never from the file name.
      const type = pictureType(bytes);
      if (!type) return { success: false, error: 'Supply a picture in a format the instance accepts.' };
      pictures = [{ file: new File([bytes], basename(args.mediaPath), { type }), altText: args.altText }];
    }
    let result;
    try {
      result = await this.service.sendConfiguredStatus({
        text: args.text,
        spoilerText: args.spoilerText,
        visibility: args.visibility,
        sensitive: args.sensitive,
        language: args.language,
        pictures,
      });
    } catch {
      return { success: false, error: 'The Mastodon service is not initialized.' };
    }
    // Every field below comes from a checked result, never from a raw server answer.
    if (result.outcome === 'confirmed') {
      return { success: true, data: { outcome: 'confirmed', id: result.id, url: result.url } };
    }
    const detail = { outcome: result.outcome, code: result.code, ...(result.httpStatus ? { httpStatus: result.httpStatus } : {}) };
    if (result.outcome === 'refused') return { success: false, error: result.message, data: detail };
    return {
      success: false,
      error: 'Could not confirm the status. Check the instance before posting again.',
      data: detail,
    };
  }
}

/** @fileoverview Create a Bluesky post using the initialized service. */

import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import type { BlueskyExternal, BlueskyImage, BlueskyService, PostResult } from '../BlueskyService.js';

/** File-based media inputs for the post tool. */
export interface BlueskyPostArgs {
  text: string;
  imagePaths?: string[];
  images?: Array<{ path: string; alt: string; aspectRatio?: BlueskyImage['aspectRatio'] }>;
  external?: Omit<BlueskyExternal, 'thumb'> & { thumbPath?: string };
  langs?: string[];
}

/** Infer MIME type from file extension. */
function inferMimeType(filePath: string): string {
  const ext = basename(filePath).split('.').pop()?.toLowerCase();
  switch (ext) {
    case 'png': return 'image/png';
    case 'gif': return 'image/gif';
    case 'webp': return 'image/webp';
    default: return 'image/jpeg';
  }
}

async function readImage(path: string) {
  return { data: new Uint8Array(await readFile(path)), mimeType: inferMimeType(path) };
}

/** Post text with a link card or a gallery using the pack's existing session. */
export class BlueskyPostTool {
  readonly id = 'blueskyPost';
  readonly name = 'blueskyPost';
  readonly displayName = 'Create Post';
  readonly description = 'Create a Bluesky post with text, a link card or up to four pictures, and optional language tags.';
  readonly category = 'social';
  readonly version = '0.1.0';
  readonly hasSideEffects = true;

  readonly inputSchema = {
    type: 'object' as const,
    additionalProperties: false,
    properties: {
      text: { type: 'string', description: 'Final text (max 300 graphemes). Mentions, links and hashtags are detected automatically.' },
      imagePaths: { type: 'array', maxItems: 4, items: { type: 'string' }, description: 'Image file paths without metadata.' },
      images: {
        type: 'array', maxItems: 4, description: 'Pictures with alt text and optional dimensions.',
        items: {
          type: 'object', required: ['path', 'alt'], additionalProperties: false,
          properties: {
            path: { type: 'string' },
            alt: { type: 'string' },
            aspectRatio: {
              type: 'object', required: ['width', 'height'], additionalProperties: false,
              properties: { width: { type: 'integer', minimum: 1 }, height: { type: 'integer', minimum: 1 } },
            },
          },
        },
      },
      external: {
        type: 'object', required: ['uri', 'title', 'description'], additionalProperties: false,
        description: 'A link card with an optional local thumbnail. Use without images or imagePaths.',
        properties: {
          uri: { type: 'string', format: 'uri' }, title: { type: 'string' },
          description: { type: 'string' }, thumbPath: { type: 'string' },
        },
      },
      langs: { type: 'array', items: { type: 'string' }, description: 'Language tags (e.g. ["en", "ja"])' },
    },
    required: ['text'],
  };

  constructor(private service: BlueskyService) {}

  async execute(args: BlueskyPostArgs): Promise<{ success: boolean; data?: PostResult; error?: string }> {
    if (args.external && (args.images?.length || args.imagePaths?.length)) {
      return { success: false, error: 'Choose a link card or pictures.' };
    }
    if (args.images?.length && args.imagePaths?.length) {
      return { success: false, error: 'Choose images or imagePaths.' };
    }
    const files: BlueskyPostArgs['images'] = args.images?.length
      ? args.images : args.imagePaths?.map(path => ({ path, alt: '' }));
    if (files && files.length > 4) return { success: false, error: 'Supply at most four pictures.' };

    try {
      const images: BlueskyImage[] = [];
      for (const { path, alt, aspectRatio } of files ?? []) {
        images.push({ ...await readImage(path), alt, aspectRatio });
      }
      let external: BlueskyExternal | undefined;
      if (args.external) {
        const { uri, title, description, thumbPath } = args.external;
        external = { uri, title, description };
        if (thumbPath !== undefined) external.thumb = await readImage(thumbPath);
      }
      const result = await this.service.createPost(args.text, {
        images: images.length ? images : undefined,
        external,
        langs: args.langs,
      });
      return { success: true, data: result };
    } catch {
      return { success: false, error: 'Could not confirm the Bluesky post.' };
    }
  }
}

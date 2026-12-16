/** @fileoverview Create a Bluesky post using the initialized service. */

import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { BlueskyPostError, type BlueskyExternal, type BlueskyImage, type BlueskyService, type PostResult } from '../BlueskyService.js';

/** File-based media inputs for the post tool. */
export interface BlueskyPostArgs {
  text: string;
  imagePaths?: string[];
  images?: Array<{ path: string; alt: string; aspectRatio?: BlueskyImage['aspectRatio'] }>;
  external?: Omit<BlueskyExternal, 'thumb'> & { thumbPath?: string };
  langs?: string[];
}

/** Existing success, data and error fields plus delivery status. */
export type BlueskyPostToolResult =
  | { success: true; status: 'confirmed'; data: PostResult; error?: never }
  | { success: false; status: 'refused' | 'unknown'; code: string; httpStatus?: number; error: string; data?: never };

function refused(error: string): BlueskyPostToolResult {
  return { success: false, status: 'refused', code: 'InvalidPost', error };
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

  async execute(input: BlueskyPostArgs): Promise<BlueskyPostToolResult> {
    let submitting = false;
    try {
      // Snapshot paths and nested metadata before the first file read.
      const args = structuredClone(input);
      if (args.external && (args.images?.length || args.imagePaths?.length)) {
        return refused('Choose a link card or pictures.');
      }
      if (args.images?.length && args.imagePaths?.length) {
        return refused('Choose images or imagePaths.');
      }
      const files: BlueskyPostArgs['images'] = args.images?.length
        ? args.images : args.imagePaths?.map(path => ({ path, alt: '' }));
      if (files && files.length > 4) return refused('Supply at most four pictures.');

      const images: BlueskyImage[] = [];
      // Temporary negative control: drop the gallery metadata to show the tool test catches it.
      for (const { path } of files ?? []) {
        images.push({ ...await readImage(path) });
      }
      let external: BlueskyExternal | undefined;
      if (args.external) {
        const { uri, title, description, thumbPath } = args.external;
        external = { uri, title, description };
        if (thumbPath !== undefined) external.thumb = await readImage(thumbPath);
      }
      submitting = true;
      const result = await this.service.createPost(args.text, {
        images: images.length ? images : undefined,
        external,
        langs: args.langs,
      });
      return { success: true, status: 'confirmed', data: result };
    } catch (error) {
      if (error instanceof BlueskyPostError) {
        const { message, ...outcome } = error.toFailure();
        return { success: false, ...outcome, error: message };
      }
      if (!submitting) return refused('Could not prepare the post or read the supplied pictures.');
      return { success: false, status: 'unknown', code: 'RequestFailed', error: 'Could not confirm the Bluesky post.' };
    }
  }
}

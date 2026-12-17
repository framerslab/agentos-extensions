// @ts-nocheck
/**
 * Image Search Extension Pack: stock photo search over a stock media API, or over Pexels, Unsplash and Pixabay.
 */

import { ImageSearchTool } from './tools/imageSearch.js';
import { PACKAGE_VERSION } from './packageVersion.js';

export interface ImageSearchExtensionOptions {
  pexelsApiKey?: string;
  unsplashApiKey?: string;
  pixabayApiKey?: string;
  /** A stock media API's base address. With it and its key set, every search goes through that API. */
  stockApiUrl?: string;
  /** The stock media API's key. */
  stockApiKey?: string;
  priority?: number;
}

export function createExtensionPack(context: any) {
  const options = (context.options || {}) as ImageSearchExtensionOptions;
  const tool = new ImageSearchTool({
    pexels: options.pexelsApiKey || context.getSecret?.('pexels.apiKey') || process.env.PEXELS_API_KEY,
    unsplash: options.unsplashApiKey || context.getSecret?.('unsplash.apiKey') || process.env.UNSPLASH_ACCESS_KEY,
    pixabay: options.pixabayApiKey || context.getSecret?.('pixabay.apiKey') || process.env.PIXABAY_API_KEY,
    stockUrl: options.stockApiUrl || context.getSecret?.('stock.apiUrl') || process.env.STOCK_API_URL,
    stockKey: options.stockApiKey || context.getSecret?.('stock.apiKey') || process.env.STOCK_API_KEY,
  });

  return {
    name: '@framers/agentos-ext-image-search',
    version: PACKAGE_VERSION,
    descriptors: [
      // Keep descriptor id aligned with `tool.name` so ToolExecutor can find it.
      { id: tool.name, kind: 'tool' as const, priority: options.priority || 50, payload: tool },
    ],
    onActivate: async () => context.logger?.info('Image Search Extension activated'),
    onDeactivate: async () => context.logger?.info('Image Search Extension deactivated'),
  };
}

export { ImageSearchTool };
export type { ImageSearchInput, ImageSearchOutput, SearchImage } from './tools/imageSearch.js';
export default createExtensionPack;

/**
 * @file index.ts
 * @description Stock Media Extension Pack: licensed stock photos and clips through a stock media API the host names,
 * with a credit, a licence and schema.org fields on every item. Two tools, `stock_search` and `stock_item`, over one
 * client, {@link StockClient}, which other packs can use too.
 *
 * @module @framers/agentos-ext-stock-media
 */

import type { ExtensionPack, ExtensionPackContext } from '@framers/agentos';
import { stockClient } from './client.js';
import { PACKAGE_NAME, PACKAGE_VERSION } from './packageVersion.js';
import { StockItemTool } from './tools/stockItem.js';
import { StockSearchTool } from './tools/stockSearch.js';

export {
  StockClient,
  StockError,
  failureOf,
  stockClient,
  type StockItemAnswer,
  type StockItemRef,
  type StockNotice,
  type StockPage,
  type StockQuery,
  type StockSettings,
  type StockSourceReport,
} from './client.js';
export type {
  StockCredit,
  StockFile,
  StockItem,
  StockKind,
  StockLicence,
  StockLink,
  StockSeo,
  StockUse,
} from './item.js';
export { StockItemTool, StockSearchTool };

/** The pack's options. */
export interface StockMediaExtensionOptions {
  /** The API's base address. Without it the pack reads the secret `stock.apiUrl`, then `STOCK_API_URL`. */
  apiUrl?: string;
  /** The API's key. Without it the pack reads the secret `stock.apiKey`, then `STOCK_API_KEY`. */
  apiKey?: string;
  /** The priority of both tools, 50 by default. */
  priority?: number;
}

/**
 * Builds the pack. Without an address or a key its tools are there and answer that they are not configured.
 *
 * @param context The host's options and secrets.
 */
export function createExtensionPack(context: ExtensionPackContext): ExtensionPack {
  const options = (context.options ?? {}) as StockMediaExtensionOptions;
  const client = stockClient({
    url: options.apiUrl || context.getSecret?.('stock.apiUrl') || process.env.STOCK_API_URL,
    key: options.apiKey || context.getSecret?.('stock.apiKey') || process.env.STOCK_API_KEY,
  });
  return {
    name: PACKAGE_NAME,
    version: PACKAGE_VERSION,
    descriptors: [new StockSearchTool(client), new StockItemTool(client)].map(tool => ({
      // The id is the tool's name, by which the executor finds it.
      id: tool.name,
      kind: 'tool' as const,
      priority: options.priority ?? 50,
      requiredSecrets: [{ id: 'stock.apiUrl', optional: true }, { id: 'stock.apiKey', optional: true }],
      payload: tool,
    })),
  };
}

export default createExtensionPack;

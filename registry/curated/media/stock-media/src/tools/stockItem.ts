/**
 * @file stockItem.ts
 * @description The `stock_item` tool: one photo or clip by its source, kind and id.
 *
 * @module @framers/agentos-ext-stock-media/tools/stockItem
 */

import type { ITool, JSONSchemaObject, ToolExecutionContext, ToolExecutionResult } from '@framers/agentos';
import { failureOf, type StockClient, type StockItemAnswer, type StockItemRef } from '../client.js';
import { TERMS_OF_USE } from '../item.js';

/** Reads one item of a stock media API again, with files whose addresses work and its credit and licence as they are now. */
export class StockItemTool implements ITool<StockItemRef, StockItemAnswer> {
  readonly id = 'stock-item-v1';
  readonly name = 'stock_item';
  readonly displayName = 'Stock Item';
  readonly description =
    'Read one stock photo or video clip again by the source, kind and id that stock_search gave, with its files, ' +
    `credit, licence and schema.org fields. ${TERMS_OF_USE} Show the notices beside the item.`;
  readonly category = 'media';
  readonly version = '1.0.0';
  readonly hasSideEffects = false;
  readonly requiredCapabilities = ['capability:media_search'];

  readonly inputSchema: JSONSchemaObject = {
    type: 'object',
    properties: {
      source: { type: 'string', minLength: 1, description: "The item's source." },
      kind: { type: 'string', enum: ['photo', 'video'] },
      id: { type: 'string', minLength: 1, maxLength: 256, description: "The item's id at that source." },
    },
    required: ['source', 'kind', 'id'],
  };

  /** @param client The client for the host's stock API. */
  constructor(private readonly client: StockClient) {}

  /** Reads the item. */
  async execute(args: StockItemRef, _context: ToolExecutionContext): Promise<ToolExecutionResult<StockItemAnswer>> {
    try {
      return { success: true, output: await this.client.item(args) };
    } catch (error) {
      return failureOf('Stock item not read', error);
    }
  }
}

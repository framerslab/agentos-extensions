/**
 * @file stockSearch.ts
 * @description The `stock_search` tool: licensed photos and clips by words.
 *
 * @module @framers/agentos-ext-stock-media/tools/stockSearch
 */

import type { ITool, JSONSchemaObject, ToolExecutionContext, ToolExecutionResult } from '@framers/agentos';
import { failureOf, type StockClient, type StockPage, type StockQuery } from '../client.js';

/** Searches a stock media API and gives the items that may be shown as they are, each with its credit and licence. */
export class StockSearchTool implements ITool<StockQuery, StockPage> {
  readonly id = 'stock-search-v1';
  readonly name = 'stock_search';
  readonly displayName = 'Stock Search';
  readonly description =
    'Find licensed stock photos or video clips by words. Each item has its files, a credit, a licence and schema.org ' +
    'fields. Show the credit, linked to its address, beside every item you use. Inside a video put it in the written ' +
    'credits and never on the picture, and skip an item whose use.creditWhere is beside. Show the notices beside the ' +
    'results. ' +
    'An error means the search failed: never report it as no results.';
  readonly category = 'media';
  readonly version = '1.0.0';
  readonly hasSideEffects = false;
  readonly requiredCapabilities = ['capability:media_search'];

  readonly inputSchema: JSONSchemaObject = {
    type: 'object',
    properties: {
      query: { type: 'string', minLength: 1, maxLength: 100, description: 'What the picture or clip shows, in a few words.' },
      kind: { type: 'string', enum: ['photo', 'video'], default: 'photo' },
      orientation: { type: 'string', enum: ['landscape', 'portrait', 'square'] },
      size: {
        type: 'string', enum: ['small', 'medium', 'large'],
        description: 'The shorter side of the largest file: at least 720, 1080 or 2160 pixels.',
      },
      minSeconds: { type: 'number', minimum: 0, description: 'The shortest clip to give.' },
      maxSeconds: { type: 'number', minimum: 0, description: 'The longest clip to give.' },
      sources: {
        type: 'array', items: { type: 'string' }, minItems: 1,
        description: 'The sources to search, such as pexels or pixabay. Leave it out to search them all.',
      },
      perSource: { type: 'integer', enum: [5, 10, 20, 40], default: 5, description: 'The most items of each source on a page.' },
      page: { type: 'integer', minimum: 1, default: 1 },
    },
    required: ['query'],
  };

  /** @param client The client for the host's stock API. */
  constructor(private readonly client: StockClient) {}

  /** Runs one search. */
  async execute(args: StockQuery, _context: ToolExecutionContext): Promise<ToolExecutionResult<StockPage>> {
    try {
      return { success: true, output: await this.client.search(args) };
    } catch (error) {
      return failureOf('Stock search failed, which is not an empty result', error);
    }
  }
}

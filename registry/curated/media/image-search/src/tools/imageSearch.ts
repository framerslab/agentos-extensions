// @ts-nocheck
/**
 * Image Search Tool: one photo search over a stock media API, or over Pexels, Unsplash and Pixabay with the host's own
 * keys. With the stock API set, every search goes through it, whatever it answers.
 */

import type { ITool, ToolExecutionContext, ToolExecutionResult, JSONSchemaObject } from '@framers/agentos';
import {
  failureOf,
  stockClient,
  type StockClient,
  type StockCredit,
  type StockItem,
  type StockLicence,
  type StockNotice,
  type StockSeo,
  type StockUse,
} from '@framers/agentos-ext-stock-media';

/** The width a stock photo is given at: the smallest file at least this wide, or the largest there is. */
const SHOWN_WIDTH = 1200;

export interface ImageSearchInput {
  query: string;
  /**
   * The place to search. `auto` is the stock API when it is set, else the first direct provider with a key. With the
   * stock API set, a direct provider's name picks that source of the stock API.
   */
  provider?: 'stock' | 'pexels' | 'unsplash' | 'pixabay' | 'auto';
  limit?: number;
  orientation?: 'landscape' | 'portrait' | 'square';
}

export interface SearchImage {
  id: string;
  provider: string;
  url: string;
  thumbnailUrl: string;
  /** In pixels. The stock API has photos whose size it does not know, and either is then missing. */
  width?: number;
  height?: number;
  photographer?: string;
  description?: string;
  attribution: string;
  /** The photo's page at its source. This and the fields below come with the stock API's photos. */
  page?: string;
  /** The credit to show beside the photo, with the address it links to. */
  credit?: StockCredit;
  licence?: StockLicence;
  /** Alternative text and schema.org fields for the page that shows the photo. */
  seo?: StockSeo;
  /** The photo's terms of use, when the API names them: such as whether the file may only be shown from its `url`. */
  use?: StockUse;
}

export interface ImageSearchOutput {
  query: string;
  provider: string;
  images: SearchImage[];
  /** The provider's own count. The stock API gives none, so it is the number of images given. */
  totalResults: number;
  /** With the stock API: whether every source answered. */
  complete?: boolean;
  /** With the stock API: words to show beside the results. */
  notices?: StockNotice[];
  /** With the stock API: what to know of a list that is empty or partial. */
  note?: string;
}

export class ImageSearchTool implements ITool<ImageSearchInput, ImageSearchOutput> {
  readonly id = 'image-search-v1';
  readonly name = 'image_search';
  readonly displayName = 'Image Search';
  /** What the agent is told. It names the stock API only once both of its settings are set. */
  readonly description: string;
  readonly category = 'media';
  readonly version = '1.0.0';
  readonly hasSideEffects = false;

  /** The providers an agent may name. `stock` is one of them only once both stock settings are set. */
  readonly inputSchema: JSONSchemaObject;

  readonly requiredCapabilities = ['capability:media_search'];

  private pexelsKey: string;
  private unsplashKey: string;
  private pixabayKey: string;
  private stock: StockClient;

  constructor(keys?: { pexels?: string; unsplash?: string; pixabay?: string; stockUrl?: string; stockKey?: string }) {
    this.pexelsKey = keys?.pexels || process.env.PEXELS_API_KEY || '';
    this.unsplashKey = keys?.unsplash || process.env.UNSPLASH_ACCESS_KEY || '';
    this.pixabayKey = keys?.pixabay || process.env.PIXABAY_API_KEY || '';
    this.stock = stockClient({
      url: keys?.stockUrl || process.env.STOCK_API_URL,
      key: keys?.stockKey || process.env.STOCK_API_KEY,
    });
    // Someone who brings only their own keys is offered what the tool always offered, and no provider that cannot work.
    const stock = this.stock.configured;
    this.description =
      (stock ? 'Search for stock photos through a stock media API. ' : 'Search for stock photos from Pexels, Unsplash, or Pixabay. ') +
      'Returns image URLs with attribution for embedding in posts. Show the attribution, linked to credit.url when it ' +
      'is there, with every image, and follow its use when it has one: a file marked hotlinkOnly is shown from its url ' +
      'and never from a copy. Show the notices beside the results when there are any: a source can ask for its name ' +
      'and a link wherever its results are shown. An error means the search failed: never report it as no results.';
    this.inputSchema = {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Image search query.' },
        provider: { type: 'string', enum: [...(stock ? ['stock'] : []), 'pexels', 'unsplash', 'pixabay', 'auto'], default: 'auto' },
        limit: { type: 'integer', minimum: 1, maximum: 10, default: 3 },
        orientation: { type: 'string', enum: ['landscape', 'portrait', 'square'] },
      },
      required: ['query'],
    };
  }

  async execute(
    args: ImageSearchInput,
    _context: ToolExecutionContext,
  ): Promise<ToolExecutionResult<ImageSearchOutput>> {
    const provider = args.provider || 'auto';
    const limit = args.limit || 3;

    // Every search, a direct provider's name included: an agent told that the stock API is at its limit would
    // otherwise name the next provider and go round it.
    if (provider === 'stock' || this.stock.configured) return this.searchStock(args, limit);

    let selected: 'pexels' | 'unsplash' | 'pixabay';
    if (provider === 'auto') {
      if (this.pexelsKey) selected = 'pexels';
      else if (this.unsplashKey) selected = 'unsplash';
      else if (this.pixabayKey) selected = 'pixabay';
      else return { success: false, error: 'No image API keys configured.' };
    } else {
      selected = provider;
    }

    try {
      switch (selected) {
        case 'pexels': return await this.searchPexels(args.query, limit, args.orientation);
        case 'unsplash': return await this.searchUnsplash(args.query, limit, args.orientation);
        case 'pixabay': return await this.searchPixabay(args.query, limit, args.orientation);
      }
    } catch (err: any) {
      return { success: false, error: `Image search failed: ${err.message}` };
    }
  }

  private async searchStock({ query, provider, orientation }: ImageSearchInput, limit: number): Promise<ToolExecutionResult<ImageSearchOutput>> {
    const sources = provider && provider !== 'auto' && provider !== 'stock' ? [provider] : undefined;
    try {
      // An image here is shown with its attribution beside it, so an item whose terms put its credit in the credits of a
      // programme is left out.
      const { items, complete, notices, note } = await this.stock.search({
        query, orientation, sources, perSource: limit > 5 ? 10 : 5, besideOnly: true,
      });
      const images = items.slice(0, limit).map(stockImage);
      return { success: true, output: { query, provider: 'stock', images, totalResults: images.length, complete, notices, note } };
    } catch (err) {
      return failureOf('Image search failed, which is not an empty result', err);
    }
  }

  private async searchPexels(query: string, limit: number, orientation?: string): Promise<ToolExecutionResult<ImageSearchOutput>> {
    if (!this.pexelsKey) return { success: false, error: 'PEXELS_API_KEY not set.' };
    const params = new URLSearchParams({ query, per_page: String(limit) });
    if (orientation) params.set('orientation', orientation);
    const res = await fetch(`https://api.pexels.com/v1/search?${params}`, { headers: { Authorization: this.pexelsKey } });
    if (!res.ok) return { success: false, error: `Pexels: ${res.status}` };
    const data = (await res.json()) as any;
    return {
      success: true,
      output: {
        query, provider: 'pexels', totalResults: data.total_results || 0,
        images: (data.photos || []).map((p: any) => ({
          id: String(p.id), provider: 'pexels', url: p.src?.large || p.src?.original,
          thumbnailUrl: p.src?.medium, width: p.width, height: p.height,
          photographer: p.photographer, description: p.alt || '',
          attribution: `Photo by ${p.photographer} on Pexels`,
        })),
      },
    };
  }

  private async searchUnsplash(query: string, limit: number, orientation?: string): Promise<ToolExecutionResult<ImageSearchOutput>> {
    if (!this.unsplashKey) return { success: false, error: 'UNSPLASH_ACCESS_KEY not set.' };
    const params = new URLSearchParams({ query, per_page: String(limit) });
    if (orientation) params.set('orientation', orientation);
    const res = await fetch(`https://api.unsplash.com/search/photos?${params}`, { headers: { Authorization: `Client-ID ${this.unsplashKey}` } });
    if (!res.ok) return { success: false, error: `Unsplash: ${res.status}` };
    const data = (await res.json()) as any;
    return {
      success: true,
      output: {
        query, provider: 'unsplash', totalResults: data.total || 0,
        images: (data.results || []).map((p: any) => ({
          id: p.id, provider: 'unsplash', url: p.urls?.regular, thumbnailUrl: p.urls?.small,
          width: p.width, height: p.height, photographer: p.user?.name,
          description: p.description || p.alt_description || '',
          attribution: `Photo by ${p.user?.name} on Unsplash`,
        })),
      },
    };
  }

  private async searchPixabay(query: string, limit: number, orientation?: string): Promise<ToolExecutionResult<ImageSearchOutput>> {
    if (!this.pixabayKey) return { success: false, error: 'PIXABAY_API_KEY not set.' };
    // Pixabay requires per_page 3–200
    const params = new URLSearchParams({ key: this.pixabayKey, q: query, per_page: String(Math.max(3, limit)), safesearch: 'true' });
    if (orientation && orientation !== 'square') params.set('orientation', orientation);
    const res = await fetch(`https://pixabay.com/api/?${params}`);
    if (!res.ok) return { success: false, error: `Pixabay: ${res.status}` };
    const data = (await res.json()) as any;
    return {
      success: true,
      output: {
        query, provider: 'pixabay', totalResults: data.totalHits || 0,
        images: (data.hits || []).map((h: any) => ({
          id: String(h.id), provider: 'pixabay', url: h.largeImageURL || h.webformatURL,
          thumbnailUrl: h.previewURL, width: h.imageWidth, height: h.imageHeight,
          photographer: h.user, description: h.tags || '',
          attribution: `Image by ${h.user} on Pixabay`,
        })),
      },
    };
  }
}

/** A stock item as this tool's image: the file wide enough to show, with the credit and licence that go with it. */
function stockImage(item: StockItem): SearchImage {
  const file = item.sizes.find(size => (size.width ?? 0) >= SHOWN_WIDTH) ?? item.sizes[item.sizes.length - 1];
  // Every file of a photo has its shape, so a side the API leaves out follows from the other one.
  const shape = item.width && item.height ? item.width / item.height : undefined;
  return {
    id: item.id,
    provider: item.source,
    url: file.url,
    thumbnailUrl: item.preview?.url ?? item.sizes[0].url,
    width: file.width ?? (shape && file.height ? Math.round(file.height * shape) : undefined),
    height: file.height ?? (shape && file.width ? Math.round(file.width / shape) : undefined),
    photographer: item.maker.name,
    description: item.title,
    attribution: item.credit.text,
    page: item.page,
    credit: item.credit,
    licence: item.licence,
    // A search engine finds the picture on the page by this address, so it is the one given to show.
    seo: { ...item.seo, jsonLd: { ...item.seo.jsonLd, contentUrl: file.url } },
    ...(item.use && { use: item.use }),
  };
}

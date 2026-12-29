// @ts-nocheck
/**
 * @fileoverview Content Extraction service layer.
 *
 * Provides URL content extraction, YouTube transcript retrieval,
 * Wikipedia article extraction, PDF text extraction, and structured
 * data extraction via CSS selectors.
 */

import axios, { AxiosInstance } from 'axios';
import { attributes, elements, openTags, replaceElements, replaceTags, withoutTags } from './html.js';
import { documentField, shownText } from './pdf.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface UrlExtractionResult {
  url: string;
  title: string;
  content: string;
  format: string;
  wordCount: number;
  metadata: {
    description?: string;
    author?: string;
    publishedDate?: string;
    siteName?: string;
  };
}

export interface YouTubeExtractionResult {
  videoId: string;
  title: string;
  author: string;
  transcript: string;
  duration?: string;
  metadata: {
    channelUrl?: string;
    thumbnail?: string;
    description?: string;
  };
}

export interface WikipediaExtractionResult {
  title: string;
  content: string;
  summary: string;
  url: string;
  language: string;
  metadata: {
    description?: string;
    thumbnail?: string;
    lastModified?: string;
    categories?: string[];
  };
}

export interface PdfExtractionResult {
  url: string;
  content: string;
  pageCount?: number;
  metadata: {
    title?: string;
    author?: string;
    subject?: string;
  };
}

export interface StructuredExtractionResult {
  url: string;
  title: string;
  tables: Array<{ headers: string[]; rows: string[][] }>;
  lists: string[][];
  metadata: Record<string, string>;
  links: Array<{ text: string; href: string }>;
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export class ContentExtractionService {
  private httpClient: AxiosInstance;
  private running = false;

  constructor() {
    this.httpClient = axios.create({
      timeout: 30000,
      // A page or document larger than this is refused as it arrives.
      maxContentLength: 25 * 1024 * 1024,
      headers: { 'User-Agent': 'AgentOS-ContentExtraction/0.1.0' },
    });
  }

  async initialize(): Promise<void> {
    this.running = true;
  }

  async shutdown(): Promise<void> {
    this.running = false;
  }

  get isRunning(): boolean {
    return this.running;
  }

  // ── URL Extraction ──

  async extractUrl(url: string, format: string = 'text'): Promise<UrlExtractionResult> {
    this.requireRunning();

    const response = await this.httpClient.get(url, {
      headers: { Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' },
      timeout: 15000,
    });

    const html = response.data as string;
    const title = this.extractTitle(html);
    const meta = this.extractMetaTags(html);
    const rawContent = this.htmlToText(html);

    let content: string;
    switch (format) {
      case 'markdown':
        content = this.htmlToMarkdown(html);
        break;
      case 'html':
        content = this.extractMainContent(html);
        break;
      case 'text':
      default:
        content = rawContent;
        break;
    }

    return {
      url,
      title,
      content,
      format,
      wordCount: content.split(/\s+/).filter(Boolean).length,
      metadata: {
        description: meta['description'],
        author: meta['author'],
        publishedDate: meta['article:published_time'] ?? meta['date'],
        siteName: meta['og:site_name'],
      },
    };
  }

  // ── YouTube Extraction ──

  async extractYouTube(videoIdOrUrl: string): Promise<YouTubeExtractionResult> {
    this.requireRunning();

    const videoId = this.parseYouTubeId(videoIdOrUrl);

    // Fetch video metadata via oEmbed
    const oembed = await this.httpClient.get(
      `https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${videoId}&format=json`,
    );

    // Attempt to fetch transcript via YouTube's timedtext API
    let transcript = '';
    try {
      // Fetch the video page to extract caption track URL
      const pageRes = await this.httpClient.get(`https://www.youtube.com/watch?v=${videoId}`, {
        headers: { 'Accept-Language': 'en-US,en;q=0.9' },
      });
      const pageHtml = pageRes.data as string;

      // Extract captions from the page data
      const captionMatch = pageHtml.match(/"captions":\s*(\{[\s\S]*?"playerCaptionsTracklistRenderer"[\s\S]*?\})\s*,\s*"/);
      if (captionMatch) {
        const captionData = captionMatch[1];
        const urlMatch = captionData.match(/"baseUrl"\s*:\s*"([^"]+)"/);
        if (urlMatch) {
          const captionUrl = urlMatch[1].replace(/\\u0026/g, '&');
          const captionRes = await this.httpClient.get(captionUrl);
          const captionXml = captionRes.data as string;
          // Extract text from XML caption format
          const textSegments = captionXml.match(/<text[^>]*>([\s\S]*?)<\/text>/g) ?? [];
          transcript = textSegments
            .map((seg) => seg.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;/g, "'").replace(/&quot;/g, '"'))
            .join(' ')
            .trim();
        }
      }
    } catch {
      transcript = '(Transcript not available)';
    }

    return {
      videoId,
      title: oembed.data.title ?? '',
      author: oembed.data.author_name ?? '',
      transcript: transcript || '(Transcript not available)',
      metadata: {
        channelUrl: oembed.data.author_url,
        thumbnail: oembed.data.thumbnail_url,
      },
    };
  }

  // ── Wikipedia Extraction ──

  async extractWikipedia(title: string, language: string = 'en'): Promise<WikipediaExtractionResult> {
    this.requireRunning();

    const encodedTitle = encodeURIComponent(title.replace(/ /g, '_'));

    // Fetch summary via REST API
    const summaryRes = await this.httpClient.get(
      `https://${language}.wikipedia.org/api/rest_v1/page/summary/${encodedTitle}`,
    );
    const summary = summaryRes.data;

    // Fetch full content via MediaWiki API
    const contentRes = await this.httpClient.get(
      `https://${language}.wikipedia.org/w/api.php`,
      {
        params: {
          action: 'query',
          titles: title,
          prop: 'extracts|categories|revisions',
          explaintext: true,
          exlimit: 1,
          rvprop: 'timestamp',
          format: 'json',
        },
      },
    );

    const pages = contentRes.data?.query?.pages ?? {};
    const page = Object.values(pages)[0] as any;
    const fullContent = page?.extract ?? summary.extract ?? '';
    const categories = (page?.categories ?? []).map((c: any) => c.title?.replace('Category:', '') ?? '');
    const lastModified = page?.revisions?.[0]?.timestamp;

    return {
      title: summary.title ?? title,
      content: fullContent,
      summary: summary.extract ?? '',
      url: summary.content_urls?.desktop?.page ?? `https://${language}.wikipedia.org/wiki/${encodedTitle}`,
      language,
      metadata: {
        description: summary.description,
        thumbnail: summary.thumbnail?.source,
        lastModified,
        categories,
      },
    };
  }

  // ── PDF Extraction ──

  async extractPdf(url: string): Promise<PdfExtractionResult> {
    this.requireRunning();

    const response = await this.httpClient.get(url, {
      responseType: 'arraybuffer',
      timeout: 30000,
    });

    const pdfString = Buffer.from(response.data).toString('latin1');
    const content = this.extractTextFromPdf(pdfString);

    // Count pages
    const pageCountMatch = pdfString.match(/\/Type\s*\/Page[^s]/g);
    const pageCount = pageCountMatch?.length;

    return {
      url,
      content,
      pageCount,
      metadata: {
        title: documentField(pdfString, 'Title'),
        author: documentField(pdfString, 'Author'),
        subject: documentField(pdfString, 'Subject'),
      },
    };
  }

  // ── Structured Extraction ──

  async extractStructured(
    url: string,
    selectors?: Record<string, string>,
  ): Promise<StructuredExtractionResult> {
    this.requireRunning();

    const response = await this.httpClient.get(url, {
      headers: { Accept: 'text/html,application/xhtml+xml' },
      timeout: 15000,
    });

    const html = response.data as string;
    const title = this.extractTitle(html);

    // Extract tables
    const tables = this.extractTables(html);

    // Extract lists
    const lists = this.extractLists(html);

    // Extract metadata from meta tags
    const metadata = this.extractMetaTags(html);

    // Extract links
    const links = this.extractLinks(html);

    return { url, title, tables, lists, metadata, links };
  }

  // ── Private: HTML Processing ──

  private extractTitle(html: string): string {
    const title = elements(html, 'title').next().value;
    return title ? title.inner.trim().replace(/\s+/g, ' ') : '';
  }

  private extractMetaTags(html: string): Record<string, string> {
    const meta: Record<string, string> = {};
    for (const tag of openTags(html, 'meta')) {
      const found = attributes(tag);
      const name = found.get('name') || found.get('property');
      const content = found.get('content');
      if (name && content !== undefined) meta[name.toLowerCase()] = content;
    }
    return meta;
  }

  private extractMainContent(html: string): string {
    for (const name of ['article', 'main', 'body']) {
      const element = elements(html, name).next().value;
      if (element) return element.inner;
    }
    return html;
  }

  /** The page's main part without what is no content of it. */
  private contentOf(html: string, leftOut: string[]): string {
    return leftOut.reduce((text, name) => replaceElements(text, name, () => ''), this.extractMainContent(html));
  }

  private decodeEntities(text: string): string {
    return text
      .replace(/&nbsp;/g, ' ')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&#39;/g, "'")
      .replace(/&quot;/g, '"')
      // Last, so `&amp;lt;` stays the text `&lt;`.
      .replace(/&amp;/g, '&');
  }

  private htmlToText(html: string): string {
    let text = this.contentOf(html, ['script', 'style', 'nav', 'footer', 'header']);
    text = replaceTags(text, /<br\s*\/?>/gi, '\n')
      .replace(/<\/p>/gi, '\n\n')
      .replace(/<\/div>/gi, '\n')
      .replace(/<\/h[1-6]>/gi, '\n\n');
    text = withoutTags(replaceTags(text, /<li(?=[\s/>])[^>]*>/gi, '- '));
    return this.decodeEntities(text)
      .replace(/\n{3,}/g, '\n\n')
      .replace(/[ \t]+/g, ' ')
      .trim();
  }

  private htmlToMarkdown(html: string): string {
    let text = this.contentOf(html, ['script', 'style', 'nav', 'footer']);
    for (let level = 1; level <= 6; level++) {
      text = replaceElements(text, `h${level}`, ({ inner }) => `${'#'.repeat(level)} ${inner}\n\n`);
    }
    for (const [name, mark] of [['strong', '**'], ['b', '**'], ['em', '*'], ['i', '*'], ['code', '`']]) {
      text = replaceElements(text, name, ({ inner }) => mark + inner + mark);
    }
    text = replaceElements(text, 'a', ({ open, inner }) => {
      const href = attributes(open).get('href');
      return href === undefined ? inner : `[${inner}](${href})`;
    });
    text = replaceTags(text, /<img(?=[\s/>])[^>]*>/gi, (tag) => {
      const found = attributes(tag);
      return found.has('src') && found.has('alt') ? `![${found.get('alt')}](${found.get('src')})` : '';
    });
    text = replaceTags(text, /<br\s*\/?>/gi, '\n').replace(/<\/p>/gi, '\n\n');
    text = replaceElements(text, 'li', ({ inner }) => `- ${inner}\n`);
    text = replaceElements(text, 'blockquote', ({ inner }) => `> ${inner}\n`);
    return this.decodeEntities(withoutTags(text))
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  private extractTables(html: string): Array<{ headers: string[]; rows: string[][] }> {
    const texts = (part: string, name: string): string[] => [...elements(part, name)].map(({ inner }) => withoutTags(inner).trim());
    const tables: Array<{ headers: string[]; rows: string[][] }> = [];
    for (const { inner } of elements(html, 'table')) {
      const headers = texts(inner, 'th');
      const rows = [...elements(inner, 'tr')].map((row) => texts(row.inner, 'td')).filter((cells) => cells.length > 0);
      if (headers.length > 0 || rows.length > 0) tables.push({ headers, rows });
    }
    return tables;
  }

  private extractLists(html: string): string[][] {
    return [...elements(html, 'ul|ol')]
      .map((list) => [...elements(list.inner, 'li')].map(({ inner }) => withoutTags(inner).trim()))
      .filter((items) => items.length > 0);
  }

  private extractLinks(html: string): Array<{ text: string; href: string }> {
    const links: Array<{ text: string; href: string }> = [];
    for (const { open, inner } of elements(html, 'a')) {
      const href = attributes(open).get('href')?.trim();
      const text = withoutTags(inner).trim();
      if (href && text && !/^(?:#|(?:javascript|data|vbscript):)/i.test(href)) links.push({ text, href });
      if (links.length === 100) break; // Limit to 100 links
    }
    return links;
  }

  // ── Private: PDF Processing ──

  private extractTextFromPdf(pdf: string): string {
    // Basic PDF text extraction without external dependencies.
    // Handles common text stream encodings (uncompressed streams).
    const shown = shownText(pdf);
    if (shown.length === 0) {
      return '(PDF text extraction requires uncompressed text streams. For compressed PDFs, consider using a dedicated PDF library.)';
    }
    return shown.join('\n').trim();
  }

  // ── Private: YouTube Helpers ──

  private parseYouTubeId(input: string): string {
    // Accept full URL or plain video ID
    const urlMatch = input.match(/(?:v=|\/embed\/|youtu\.be\/|\/v\/)([a-zA-Z0-9_-]{11})/);
    if (urlMatch) return urlMatch[1];
    // If it looks like just an ID
    if (/^[a-zA-Z0-9_-]{11}$/.test(input)) return input;
    return input;
  }

  private requireRunning(): void {
    if (!this.running) throw new Error('ContentExtractionService not initialized');
  }
}

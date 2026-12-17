/**
 * @file item.ts
 * @description One stock item: what the API says of it, checked, and the schema.org fields a page that shows it writes.
 *
 * @module @framers/agentos-ext-stock-media/item
 */

/** The kinds of media the tools ask for. */
export type StockKind = 'photo' | 'video';

/** Words and the address they link to. */
export interface StockLink {
  text: string;
  url: string;
}

/** One file of an item. */
export interface StockFile {
  url: string;
  width?: number;
  height?: number;
  mime?: string;
  bytes?: number;
}

/**
 * The credit to show with an item, linked to `url`. Anything else the API gives with it, such as disclaimers or the
 * credits of works it is made from, is kept as given, since a licence can ask for it to be shown.
 */
export interface StockCredit extends StockLink {
  /** The copyright line, when the source gives one. */
  copyright?: string | null;
  [more: string]: unknown;
}

/** The licence an item is used under. */
export interface StockLicence {
  id?: string;
  name: string;
  url: string;
  version?: string;
}

/** What the API says of how an item may be used, when it says anything. */
export interface StockUse {
  commercial?: boolean;
  /** The licence asks for the credit: an item shown without it is not licensed. */
  creditRequired?: boolean;
  /** Where the credit goes: beside the item, or in the credits of the programme that uses it. */
  creditWhere?: 'beside' | 'programme' | null;
  /** The file is shown from the address given and never from a copy. */
  hotlinkOnly?: boolean;
}

/** What an agent is told of an item's terms of use: where its credit goes, and where its file is shown from. */
export const TERMS_OF_USE =
  "Show each item's credit, linked to its address, where its use.creditWhere puts it: beside the item for beside, and " +
  'in the credits of the programme that uses it for programme. With neither, show it beside the item, or inside a ' +
  'video in the written credits. Never put a credit on the picture of a video, and skip an item whose credit cannot ' +
  'go where it asks. Show a file marked use.hotlinkOnly from its url and never from a copy.';

/** What a page that shows the item writes for search engines. Plain values: the page escapes them. */
export interface StockSeo {
  /** The picture's alternative text. */
  alt: string;
  /**
   * The item as schema.org JSON-LD, with the fields Google reads a picture's licence from
   * (https://developers.google.com/search/docs/appearance/structured-data/image-license-metadata). A clip has the same
   * fields on a `VideoObject`, which that page does not cover.
   * `contentUrl` is the largest file: a page that shows another one writes that one's address there.
   */
  jsonLd: {
    '@context': 'https://schema.org';
    '@type': 'ImageObject' | 'VideoObject';
    name: string;
    contentUrl: string;
    thumbnailUrl?: string;
    license: string;
    acquireLicensePage: string;
    creditText: string;
    creator: { '@type': 'Person' | 'Organization'; name: string; url?: string };
    copyrightNotice?: string;
  };
}

/** A photo or a clip that may be shown, with everything that has to be shown with it. */
export interface StockItem {
  id: string;
  /** The API's name for the place the item comes from. */
  source: string;
  kind: StockKind;
  title: string;
  /** The item's own page at its source. */
  page: string;
  maker: { name: string; url?: string };
  width?: number;
  height?: number;
  /** The length of a clip. */
  seconds?: number;
  preview?: StockFile;
  /** The item's files, smallest first. */
  sizes: StockFile[];
  credit: StockCredit;
  licence: StockLicence;
  use?: StockUse;
  /** When the files' addresses stop working. */
  addressesExpireAt?: string;
  seo: StockSeo;
}

/** A JSON object, as opposed to an array, a null or a plain value. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The value when it is a text that says something. */
export function textOf(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

/** The value when it is an https address. */
export function httpsOf(value: unknown): string | undefined {
  return typeof value === 'string' && URL.canParse(value) && new URL(value).protocol === 'https:' ? value : undefined;
}

function numberOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** Drops the fields that hold nothing, so an agent reads only what there is. */
function given<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined)) as T;
}

function fileOf(value: unknown): StockFile | undefined {
  if (!isRecord(value)) return undefined;
  const url = httpsOf(value.url);
  return url === undefined ? undefined : given({
    url, width: numberOf(value.width), height: numberOf(value.height), mime: textOf(value.mime), bytes: numberOf(value.bytes),
  });
}

/** Whether what the API says of an item's use can be read. Terms that cannot are no terms to show an item under. */
function isUse(value: unknown): value is StockUse {
  if (!isRecord(value)) return false;
  const { commercial, creditRequired, hotlinkOnly, creditWhere } = value;
  return [commercial, creditRequired, hotlinkOnly].every(field => field === undefined || typeof field === 'boolean')
    && (creditWhere === undefined || creditWhere === null || creditWhere === 'beside' || creditWhere === 'programme');
}

/** Whether a date the API gave has passed. A date that cannot be read counts as passed. */
function over(value: unknown, now: number): boolean {
  return value !== null && value !== undefined && !(Date.parse(String(value)) > now);
}

/**
 * Reads one row of an answer.
 *
 * @param row The row as the API sent it.
 * @param now The time to check its dates against.
 * @returns The item; or nothing when a field it cannot be shown without is missing (its files, its credit, its licence,
 * its page), when its addresses or rights have run out, or when it needs a saved copy first.
 */
export function readItem(row: unknown, now: number): StockItem | undefined {
  if (!isRecord(row) || row.mustSave !== false || over(row.addressesExpireAt, now) || over(row.rightsExpireAt, now)) return undefined;
  const { kind, credit, licence } = row;
  const use = row.use ?? undefined;
  const id = textOf(row.id);
  const source = textOf(row.source);
  const page = httpsOf(row.page);
  const makerName = isRecord(row.maker) ? textOf(row.maker.name) : undefined;
  if ((kind !== 'photo' && kind !== 'video') || !id || !source || !page || !makerName) return undefined;
  if (!isRecord(credit) || !isRecord(licence) || !Array.isArray(row.sizes) || (use !== undefined && !isUse(use))) return undefined;
  const creditText = textOf(credit.text);
  const creditUrl = httpsOf(credit.url);
  const licenceName = textOf(licence.name);
  const licenceUrl = httpsOf(licence.url);
  // A file marked as a preview is a sample of the item, not the item.
  const sizes = row.sizes.filter(size => !isRecord(size) || size.role !== 'preview').map(fileOf);
  if (!creditText || !creditUrl || !licenceName || !licenceUrl || !sizes.length || sizes.includes(undefined)) return undefined;

  const files = sizes as StockFile[];
  const title = textOf(row.title) ?? creditText;
  const maker = given({ name: makerName, url: httpsOf((row.maker as Record<string, unknown>).url) });
  const preview = fileOf(row.preview);
  return given<StockItem>({
    id, source, kind, title, page, maker,
    width: numberOf(row.width), height: numberOf(row.height), seconds: numberOf(row.seconds),
    preview, sizes: files,
    credit: { ...credit, text: creditText, url: creditUrl },
    licence: given({ id: textOf(licence.id), name: licenceName, url: licenceUrl, version: textOf(licence.version) }),
    use,
    addressesExpireAt: textOf(row.addressesExpireAt),
    seo: {
      alt: title,
      jsonLd: given({
        '@context': 'https://schema.org',
        '@type': kind === 'video' ? 'VideoObject' : 'ImageObject',
        name: title,
        contentUrl: files[files.length - 1].url,
        thumbnailUrl: kind === 'video' ? preview?.url : undefined,
        license: licenceUrl,
        acquireLicensePage: page,
        creditText,
        // A catalogue that does not know an item's maker gives its own name.
        creator: { '@type': isRecord(row.origin) && row.origin.name === makerName ? 'Organization' : 'Person', ...maker },
        copyrightNotice: textOf(credit.copyright),
      } as const),
    },
  });
}

/**
 * @fileoverview Counts a finished text for its destination, and fits a text to a destination's limit without breaking a
 * word, a grapheme, a web address, a hashtag or a mention.
 *
 * Pure functions: no network call and no clock. X and Mastodon are counted by functions the caller supplies, so a
 * preview and the check before sending count alike: X by the caller's weighted count and limit, Mastodon by
 * `countMastodonCharacters` from `@framers/agentos-ext-channel-mastodon` with the instance's limits. This package does
 * not import the Mastodon package, which would make it and its dependencies required.
 *
 * @module @framers/agentos-ext-tool-multi-channel-post/count
 */

import { TOP_LEVEL_DOMAINS } from './tlds.js';

/* ------------------------------------------------------------------ */
/*  Types                                                              */
/* ------------------------------------------------------------------ */

/**
 * The unit a destination counts in.
 *
 * - `graphemes`: user-perceived characters (extended grapheme clusters).
 * - `code-points`: Unicode code points.
 * - `utf16-units`: UTF-16 code units, the length of a JavaScript string.
 * - `utf8-bytes`: bytes of the text encoded as UTF-8.
 * - `threads-characters`: Threads' count, where an emoji counts as its UTF-8 bytes and any other character as its UTF-16
 *   code units.
 * - `supplied`: the count function the caller supplied (X and Mastodon).
 */
export type CountUnit =
  | 'graphemes'
  | 'code-points'
  | 'utf16-units'
  | 'utf8-bytes'
  | 'threads-characters'
  | 'supplied';

/**
 * The part of a post a text fills. `text` is the post's main text (a status, a caption, a description or a body);
 * `title` is a Reddit, YouTube or Pinterest title or a Lemmy post name; `caption` is a Telegram photo caption.
 */
export type TextField = 'text' | 'title' | 'caption';

/** Where a text goes. */
export interface Destination {
  /**
   * The network, by the multi-channel tool's platform name: `bluesky`, `twitter` (X; `x` is read as `twitter`),
   * `mastodon`, `telegram`, `discord`, `threads`, `farcaster`, `instagram`, `tiktok`, `pinterest`, `linkedin`,
   * `facebook`, `reddit`, `youtube`, `lemmy`, `devto` or `medium`. Any other name is counted in UTF-16 code units
   * against 5,000.
   */
  readonly network: string;
  /** The part of the post the text fills; `text` when left out. */
  readonly field?: TextField;
  /** Mastodon only: the content warning sent with the status, which Mastodon counts with the text. */
  readonly spoilerText?: string;
}

/** A count function and its limit, supplied by the caller. X takes this form: its weighted count and the limit. */
export interface SuppliedCount {
  readonly count: (text: string) => number;
  /** The most the count may reach, a positive whole number. */
  readonly limit: number;
}

/**
 * Mastodon's count, supplied by the caller: `countMastodonCharacters` from `@framers/agentos-ext-channel-mastodon`
 * and the instance's `MastodonInstanceLimits`, as they are. The limit is the instance's `maxCharacters`, and each web
 * address weighs its `charactersReservedPerUrl`.
 */
export interface MastodonCount {
  readonly count: (
    text: string,
    limits: { readonly charactersReservedPerUrl: number },
    spoilerText?: string,
  ) => number;
  readonly limits: { readonly maxCharacters: number; readonly charactersReservedPerUrl: number };
}

/** The counts the caller supplies for the networks this package does not count itself. */
export interface SuppliedCounts {
  /** X. Without it, counting or fitting for X throws. */
  readonly twitter?: SuppliedCount;
  /** Mastodon. Without it, counting or fitting for Mastodon throws. */
  readonly mastodon?: MastodonCount;
}

/** A text's count and the destination's limit, in the same unit. The text fits when `count` is at most `limit`. */
export interface TextCount {
  readonly count: number;
  readonly limit: number;
  readonly unit: CountUnit;
}

/** A tag or a disclosure, and whether it must appear. */
export interface FitItem {
  readonly text: string;
  /** A required item is reserved before any optional word; an optional one is added only after every optional word. */
  readonly required: boolean;
}

/**
 * The parts of a text to fit, assembled in this order: the required text; the optional text, a space after it; each web
 * address, a space before it; the tags, after a space (`inline`) or a blank line (`footer`); the disclosures, after a
 * blank line. Empty parts and their separators are left out.
 */
export interface FitInput {
  /** Text that always appears whole. */
  readonly required?: string;
  /** Text added whole word by whole word, from its start, while the limit allows. */
  readonly optional?: string;
  /** Web addresses, each kept whole with its query and fragment. */
  readonly links?: readonly string[];
  /** Tags such as `#launch`. */
  readonly tags?: readonly FitItem[];
  /** Where the tags go: after a space (`inline`, the default) or after a blank line (`footer`). */
  readonly tagPlacement?: 'inline' | 'footer';
  /** Disclosures such as `Paid partnership with Acme`. */
  readonly disclosures?: readonly FitItem[];
  /**
   * Text put after the last kept word when words of the optional text are left out, such as `...`; counted. When the
   * last kept word holds a web address, a space comes before it, so the address stays as it was.
   */
  readonly omission?: string;
}

/** What a fit left out: the optional text from the first word it left out, and the optional tags and disclosures. */
export interface FitOmitted {
  readonly text: string;
  readonly tags: readonly string[];
  readonly disclosures: readonly string[];
}

/** A measure a text is over, and by how much, in that measure's unit. */
export interface Overflow extends TextCount {
  readonly overflow: number;
}

/** The fitted text, its count against the limit, and what was left out. */
export interface FitResult extends TextCount {
  /** The exact final text. */
  readonly text: string;
  /** Whether `count` is at most `limit`. False only when the required parts alone are over the limit. */
  readonly fits: boolean;
  readonly omitted: FitOmitted;
  /** How far the required parts alone are over the limit, in the same unit; present only then. */
  readonly overflow?: number;
  /**
   * Every measure the required parts alone are over, in the destination's order, each with its own overflow; present
   * only then. Bluesky counts graphemes and UTF-8 bytes, and a text can be over both.
   */
  readonly overflows?: readonly Overflow[];
}

/* ------------------------------------------------------------------ */
/*  Rules                                                              */
/* ------------------------------------------------------------------ */

type OwnUnit = Exclude<CountUnit, 'supplied'>;

interface Measure {
  readonly unit: OwnUnit;
  readonly limit: number;
}

type Rule = Partial<Record<TextField, readonly Measure[]>>;

// Where a network's page says "characters" without naming a unit, the text is counted in UTF-16 code units. No other
// reading of "characters" counts more (a code point is one or two code units, a grapheme one or more code points), so a
// text that fits here fits the network's own count.
const utf16 = (limit: number): Measure => ({ unit: 'utf16-units', limit });
const codePoints = (limit: number): Measure => ({ unit: 'code-points', limit });

const RULES: Readonly<Record<string, Rule>> = {
  // A post's text holds at most 300 graphemes and 3,000 bytes (maxGraphemes and maxLength of app.bsky.feed.post,
  // https://github.com/bluesky-social/atproto/blob/941254a16eff3521541b00235d0fce711bdf7b22/packages/api/lexicons/app/bsky/feed/post.json#L13-L18);
  // maxLength counts UTF-8 bytes (https://atproto.com/specs/lexicon).
  bluesky: { text: [{ unit: 'graphemes', limit: 300 }, { unit: 'utf8-bytes', limit: 3000 }] },
  // sendMessage text: 1-4096 characters; sendPhoto caption: 0-1024 characters, both after entities parsing
  // (https://core.telegram.org/bots/api#sendmessage, https://core.telegram.org/bots/api#sendphoto).
  telegram: { text: [utf16(4096)], caption: [utf16(1024)] },
  // Create Message content: up to 2000 characters (https://docs.discord.com/developers/resources/message).
  discord: { text: [utf16(2000)] },
  // Text posts are limited to 500 characters, and emojis count as their UTF-8 bytes
  // (https://developers.facebook.com/docs/threads/posts).
  threads: { text: [{ unit: 'threads-characters', limit: 500 }] },
  // A cast's text is at most 320 bytes; a longer one is a different cast type
  // (https://github.com/farcasterxyz/protocol/blob/5a84018711f6684b3428d76080baa37cfb28d23d/docs/SPECIFICATION.md#L314-L315).
  farcaster: { text: [{ unit: 'utf8-bytes', limit: 320 }] },
  // caption: maximum 2200 characters
  // (https://developers.facebook.com/docs/instagram-platform/instagram-graph-api/reference/ig-user/media).
  instagram: { text: [utf16(2200)] },
  // post_info.title, the video caption: maximum 2,200 UTF-16 runes
  // (https://developers.tiktok.com/doc/content-posting-api-reference-direct-post).
  tiktok: { text: [utf16(2200)] },
  // PinCreate description maxLength 800 and title maxLength 100
  // (https://github.com/pinterest/api-description/blob/5c6c1fc9a6dbdee1df537f3f805f09262c496917/v5/openapi.yaml#L53128-L53160).
  // A schema's maxLength counts characters as JSON defines them, code points
  // (https://json-schema.org/draft/2020-12/json-schema-validation#section-6.3.1).
  pinterest: { text: [codePoints(800)], title: [codePoints(100)] },
  // The Posts API pages name no limit for commentary
  // (https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/posts-api and
  // https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/post-api-schema), so the tool's
  // earlier 3,000 stays.
  linkedin: { text: [utf16(3000)] },
  // The Page feed reference names no limit for a post's message
  // (https://developers.facebook.com/docs/graph-api/reference/page/feed), so the tool's earlier 63,206 stays.
  facebook: { text: [utf16(63206)] },
  // Reddit's API page (https://www.reddit.com/dev/api/#POST_api_submit) could not be read (it answered HTTP 403), so
  // the tool's earlier 40,000 for the body and 300 for the title stay.
  reddit: { text: [utf16(40000)], title: [utf16(300)] },
  // snippet.title: a maximum length of 100 characters; snippet.description: 5,000 characters
  // (https://developers.google.com/youtube/v3/docs/videos).
  youtube: { text: [utf16(5000)], title: [utf16(100)] },
  // Lemmy 0.19.22: a post title of at most 200 code points once trimmed, and a post body of at most 50,000 UTF-16 code
  // units (https://github.com/LemmyNet/lemmy/blob/0.19.22/crates/utils/src/utils/validation.rs#L150-L168 and #L209-L216).
  lemmy: { text: [utf16(50000)], title: [codePoints(200)] },
  // The API reference names no limit for an article's body (https://developers.forem.com/api/v1), so the tool's earlier
  // 100,000 stays.
  devto: { text: [utf16(100000)] },
  // The API documentation names no limit for a post's content (https://github.com/Medium/medium-api-docs), so the
  // tool's earlier 100,000 stays.
  medium: { text: [utf16(100000)] },
};

/** A network without a rule of its own: the tool's earlier limit for such a network. */
const DEFAULT_RULE: Rule = { text: [utf16(5000)] };

/* ------------------------------------------------------------------ */
/*  Units                                                              */
/* ------------------------------------------------------------------ */

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

// A grapheme that holds an emoji: a pictographic character, a regional indicator (flags), a keycap mark or the emoji
// presentation selector.
const EMOJI = /\p{Extended_Pictographic}|\p{Regional_Indicator}|⃣|️/u;

// Whitespace that separates words. No-break spaces join the words around them.
const SEPARATOR = /^[^\S   ﻿]+$/u;

const wordSegmenter = new Intl.Segmenter(undefined, { granularity: 'word' });

// A web address in a word: a scheme, or a dot followed by a letter as before a domain's last label. A word that only
// looks like one, such as `e.g.` or `Node.js`, is treated as one when a cut ends with it: it gets a space before the
// omission.
const ADDRESS = /:\/\/|[\p{L}\p{N}_-]\.\p{L}/u;

// A character of a scheme.
const SCHEME_CHAR = /^[A-Za-z0-9+.-]$/;

// A hashtag mark that may start a hashtag: one at a run's start or after a character that is not a letter, a mark or a
// decimal digit. After one of those, no network here reads a hashtag: Bluesky needs whitespace or the text's start
// before the mark (TAG_REGEX in https://unpkg.com/@atproto/api@0.13.35/src/rich-text/util.ts), X refuses a letter, a
// mark or a digit (https://github.com/twitter/twitter-text/blob/v3.1.0/js/src/regexp/hashtagBoundary.js), and Mastodon
// refuses \p{Alnum} (https://github.com/mastodon/mastodon/blob/v4.3.2/app/models/tag.rb#L42), which Ruby's regular
// expressions define as a letter, a mark or a decimal digit (https://github.com/k-takata/Onigmo/blob/master/doc/RE).
const TAG_START = /(?<![\p{L}\p{M}\p{Nd}])[#＃]/u;

// A mention with a domain, @user@domain, where it may start one, as for a hashtag mark. Mastodon reads its domain part
// as word characters, letters of any script included, so it runs on into text written without spaces
// (https://github.com/mastodon/mastodon/blob/v4.3.2/app/models/account.rb#L71-L72). A mention without a domain is
// ASCII on Bluesky, X and Mastodon, so it ends at the first character of such a script and no cut shortens it.
const DOMAIN_MENTION = /(?<![\p{L}\p{M}\p{Nd}])[@＠][A-Za-z0-9_]+(?:[.-]+[A-Za-z0-9_]+)*@/u;

// A host without a scheme where Bluesky may link one: at a run's start or after whitespace or "(", ASCII letters and
// digits in labels between dots (URL_REGEX in https://unpkg.com/@atproto/api@0.13.35/src/rich-text/util.ts). Bluesky
// links it only when its last label is a top-level domain (isValidDomain in
// https://unpkg.com/@atproto/api@0.13.35/src/rich-text/detection.ts).
const BARE_HOST = /(?:^|(?<=[\s(]))[a-z][a-z0-9]*(?:\.[a-z0-9]+)+/i;

// A hashtag or mention mark. A run is never split right after one, so a mark stays with the word it starts.
const MARK = /^[#＃@＠]$/u;

// Scripts written without spaces between words.
const NO_SPACE_SCRIPT = /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Thai}\p{sc=Lao}\p{sc=Khmer}\p{sc=Myanmar}]/u;

function countGraphemes(text: string): number {
  let count = 0;
  for (const _segment of graphemeSegmenter.segment(text)) count++;
  return count;
}

function countCodePoints(text: string): number {
  let count = 0;
  for (const _char of text) count++;
  return count;
}

// A lone surrogate counts 3, the bytes of the replacement character UTF-8 encoders write in its place.
function countUtf8Bytes(text: string): number {
  let bytes = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return bytes;
}

// Each emoji counts its UTF-8 bytes, as Threads states. Any other grapheme counts its UTF-16 code units, as any
// "characters" without a named unit here, since no other reading counts more.
function countThreadsCharacters(text: string): number {
  let count = 0;
  for (const { segment } of graphemeSegmenter.segment(text)) {
    count += EMOJI.test(segment) ? countUtf8Bytes(segment) : segment.length;
  }
  return count;
}

function measure(unit: OwnUnit, text: string): number {
  switch (unit) {
    case 'graphemes':
      return countGraphemes(text);
    case 'code-points':
      return countCodePoints(text);
    case 'utf16-units':
      return text.length;
    case 'utf8-bytes':
      return countUtf8Bytes(text);
    case 'threads-characters':
      return countThreadsCharacters(text);
    default:
      throw new Error(`Unknown unit ${String(unit)}.`);
  }
}

/** The count closest to its limit, the one that decides whether the text fits. */
function binding(counts: readonly TextCount[]): TextCount {
  let result: TextCount | undefined;
  for (const counted of counts) {
    if (!result || counted.count / counted.limit > result.count / result.limit) result = counted;
  }
  if (!result) throw new Error('A destination rule has no measure.');
  return result;
}

/* ------------------------------------------------------------------ */
/*  Counters                                                           */
/* ------------------------------------------------------------------ */

/** A text's count in every measure of its destination, in the destination's order. */
type Counter = (text: string) => TextCount[];

function positiveWhole(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function suppliedResult(network: string, count: unknown, limit: number): TextCount {
  if (typeof count !== 'number' || !Number.isFinite(count) || count < 0) {
    throw new Error(`The supplied ${network} count returned ${String(count)}, not a count.`);
  }
  return { count, limit, unit: 'supplied' };
}

function counterFor(destination: Destination, supplied: SuppliedCounts | undefined): Counter {
  if (!destination || typeof destination.network !== 'string') throw new TypeError('A destination names its network.');
  const network = destination.network === 'x' ? 'twitter' : destination.network;
  const field = destination.field ?? 'text';

  if (network === 'twitter' || network === 'mastodon') {
    if (field !== 'text') throw new Error(`${network} has no ${field} field.`);
  }
  if (network === 'twitter') {
    const x = supplied?.twitter;
    if (!x || typeof x.count !== 'function' || !positiveWhole(x.limit)) {
      throw new Error(
        'X (twitter) has no count in this package: pass its count function and limit as "twitter" in the supplied counts.',
      );
    }
    return (text) => [suppliedResult(network, x.count(text), x.limit)];
  }
  if (network === 'mastodon') {
    const mastodon = supplied?.mastodon;
    if (!mastodon || typeof mastodon.count !== 'function' || !positiveWhole(mastodon.limits?.maxCharacters)) {
      throw new Error(
        'Mastodon has no count in this package: pass countMastodonCharacters from ' +
          '@framers/agentos-ext-channel-mastodon and the instance\'s limits as "mastodon" in the supplied counts.',
      );
    }
    const spoilerText = destination.spoilerText ?? '';
    return (text) => [
      suppliedResult(network, mastodon.count(text, mastodon.limits, spoilerText), mastodon.limits.maxCharacters),
    ];
  }

  const rule = Object.hasOwn(RULES, network) ? RULES[network] : DEFAULT_RULE;
  const measures = rule[field];
  if (!measures) throw new Error(`${network} has no ${field} field.`);
  return (text) => measures.map(({ unit, limit }) => ({ count: measure(unit, text), limit, unit }));
}

function requireText(text: unknown, name: string): string {
  if (typeof text !== 'string') throw new TypeError(`${name} must be a string.`);
  return text;
}

/* ------------------------------------------------------------------ */
/*  countText                                                          */
/* ------------------------------------------------------------------ */

/**
 * Counts a finished text, tags and disclosures included, for its destination, in the destination's own unit.
 *
 * @throws When the destination is X or Mastodon and the matching count is not supplied, or names a field its network
 * does not have.
 */
export function countText(text: string, destination: Destination, supplied?: SuppliedCounts): TextCount {
  return binding(counterFor(destination, supplied)(requireText(text, 'The text')));
}

/* ------------------------------------------------------------------ */
/*  fitText                                                            */
/* ------------------------------------------------------------------ */

interface Span {
  readonly start: number;
  readonly end: number;
}

/**
 * The words of a text, as UTF-16 offsets: runs of graphemes that are not all separator whitespace. A run in a script
 * written without spaces (Chinese, Japanese, Thai, Lao, Khmer, Burmese) is split further at the word boundaries
 * `Intl.Segmenter` finds, each word keeping the punctuation after it but a hashtag or mention mark, which stays with the
 * word after it, up to where the run is kept whole (see wholeFrom).
 */
function wordSpans(text: string): Span[] {
  const spans: Span[] = [];
  let start = -1;
  let end = -1;
  let graphemeStarts = new Set<number>();
  const close = () => {
    if (start >= 0) runSpans(text, start, end, graphemeStarts, spans);
    start = -1;
    graphemeStarts = new Set<number>();
  };
  for (const { segment, index } of graphemeSegmenter.segment(text)) {
    if (SEPARATOR.test(segment)) {
      close();
    } else {
      if (start < 0) start = index;
      graphemeStarts.add(index);
      end = index + segment.length;
    }
  }
  close();
  return spans;
}

/**
 * Adds the words of one run between separators to `spans`: the run whole, or split between words of a script written
 * without spaces, before the part kept whole.
 */
function runSpans(text: string, start: number, end: number, graphemeStarts: ReadonlySet<number>, spans: Span[]): void {
  const run = text.slice(start, end);
  if (!NO_SPACE_SCRIPT.test(run)) {
    spans.push({ start, end });
    return;
  }
  const whole = start + wholeFrom(run);
  let spanStart = start;
  let previous: string | undefined;
  for (const { segment, index, isWordLike } of wordSegmenter.segment(run)) {
    if (!isWordLike) continue;
    const at = start + index;
    if (at > whole) break;
    const splits = previous !== undefined && (NO_SPACE_SCRIPT.test(previous) || NO_SPACE_SCRIPT.test(segment));
    if (splits && at > spanStart && graphemeStarts.has(at) && !MARK.test(text[at - 1])) {
      spans.push({ start: spanStart, end: at });
      spanStart = at;
    }
    previous = segment;
  }
  spans.push({ start: spanStart, end });
}

/**
 * Where a run written without spaces stops being split, as an offset into the run: at its first hashtag mark or mention
 * with a domain that may start one (see TAG_START and DOMAIN_MENTION), at its first web address with a scheme, or at
 * its first host without a scheme that Bluesky links (see BARE_HOST). Bluesky takes a hashtag and a link to the next
 * whitespace (TAG_REGEX and URL_REGEX in https://unpkg.com/@atproto/api@0.13.35/src/rich-text/util.ts), and Mastodon
 * takes an address with a scheme to it (valid_general_url_path_chars in
 * https://github.com/mastodon/mastodon/blob/v4.3.2/config/initializers/twitter_regex.rb#L11), so a cut after one would
 * leave a shorter tag, mention or address. Any other host is not linked by Bluesky, and X links only its ASCII host and
 * the path after it (https://github.com/twitter/twitter-text/blob/v3.1.0/js/src/extractUrlsWithIndices.js#L36-L62),
 * which hold no character of a script written without spaces, and a run is split only next to such a character. The
 * run's length when none of these is in it.
 */
function wholeFrom(run: string): number {
  let from = run.length;
  const tag = run.search(TAG_START);
  if (tag >= 0) from = tag;
  const mention = run.search(DOMAIN_MENTION);
  if (mention >= 0 && mention < from) from = mention;

  const scheme = run.indexOf('://');
  if (scheme >= 0 && scheme < from) {
    let i = scheme;
    while (i > 0 && SCHEME_CHAR.test(run[i - 1])) i--;
    from = i;
  }

  const hosts = new RegExp(BARE_HOST, 'gi');
  for (let match = hosts.exec(run); match && match.index < from; match = hosts.exec(run)) {
    const host = match[0];
    if (TOP_LEVEL_DOMAINS.has(host.slice(host.lastIndexOf('.') + 1).toLowerCase())) return match.index;
  }
  return from;
}

function items(list: readonly FitItem[] | undefined, name: string): readonly FitItem[] {
  if (list === undefined) return [];
  if (!Array.isArray(list)) throw new TypeError(`${name} must be a list.`);
  for (const item of list) {
    if (!item || typeof item.text !== 'string' || typeof item.required !== 'boolean') {
      throw new TypeError(`Each of ${name} needs its text and whether it is required.`);
    }
  }
  return list;
}

/**
 * Fits a text to its destination's limit. The required text, each web address, and the tags and disclosures marked
 * required are reserved first. Then whole words of the optional text are added from its start, and when every one of
 * them fits, the optional disclosures and then the optional tags, in order, until one does not fit. No word, grapheme,
 * web address, hashtag or mention is ever broken. A text that fits whole is returned exactly as assembled; one over the
 * limit only by whitespace after its last word keeps every word.
 *
 * When the required parts alone are over the limit, the result carries them unshortened with `fits` false, the
 * `overflow` in the measure that decides, and `overflows` in every measure they are over.
 *
 * @throws When the destination is X or Mastodon and the matching count is not supplied, or names a field its network
 * does not have.
 */
export function fitText(input: FitInput, destination: Destination, supplied?: SuppliedCounts): FitResult {
  const counts = counterFor(destination, supplied);
  const counter = (text: string) => binding(counts(text));
  if (!input || typeof input !== 'object') throw new TypeError('The parts to fit must be an object.');
  const required = requireText(input.required ?? '', 'The required text');
  const optional = requireText(input.optional ?? '', 'The optional text');
  const omission = requireText(input.omission ?? '', 'The omission');
  const links = input.links ?? [];
  if (!Array.isArray(links)) throw new TypeError('The links must be a list.');
  for (const link of links) requireText(link, 'Each link');
  const tags = items(input.tags, 'the tags');
  const disclosures = items(input.disclosures, 'the disclosures');
  const tagSeparator = input.tagPlacement === 'footer' ? '\n\n' : ' ';
  const words = wordSpans(optional);

  // The optional text exactly as given (`asGiven`), or its first `kept` whole words, with the omission after them when
  // words are left out.
  const compose = (
    kept: number,
    tagOn: readonly boolean[],
    disclosureOn: readonly boolean[],
    asGiven = false,
  ): string => {
    let body: string;
    if (asGiven) body = optional;
    else if (kept === 0) body = '';
    else {
      const last = words[kept - 1];
      const cut = kept < words.length;
      const joint = cut && omission && ADDRESS.test(optional.slice(last.start, last.end)) ? ' ' : '';
      body = optional.slice(0, last.end) + (cut ? joint + omission : '');
    }
    let text = '';
    const add = (separator: string, piece: string) => {
      if (piece) text = text ? text + separator + piece : piece;
    };
    add('', required);
    add(' ', body);
    for (const link of links) add(' ', link);
    add(tagSeparator, tags.filter((_, i) => tagOn[i]).map((tag) => tag.text).join(' '));
    add('\n\n', disclosures.filter((_, i) => disclosureOn[i]).map((item) => item.text).join(' '));
    return text;
  };

  const leftOut = (kept: number, tagOn: readonly boolean[], disclosureOn: readonly boolean[]): FitOmitted => ({
    text: kept < words.length ? optional.slice(words[kept].start) : '',
    tags: tags.filter((_, i) => !tagOn[i]).map((tag) => tag.text),
    disclosures: disclosures.filter((_, i) => !disclosureOn[i]).map((item) => item.text),
  });

  const answer = (text: string, counted: TextCount, omitted: FitOmitted): FitResult => ({
    text,
    count: counted.count,
    limit: counted.limit,
    unit: counted.unit,
    fits: counted.count <= counted.limit,
    omitted,
  });

  // Everything, as given.
  const allTags = tags.map(() => true);
  const allDisclosures = disclosures.map(() => true);
  const whole = compose(words.length, allTags, allDisclosures, true);
  const wholeCount = counter(whole);
  if (wholeCount.count <= wholeCount.limit) return answer(whole, wholeCount, leftOut(words.length, allTags, allDisclosures));

  // The required parts alone.
  const tagOn = tags.map((tag) => tag.required);
  const disclosureOn = disclosures.map((item) => item.required);
  const base = compose(0, tagOn, disclosureOn);
  const baseCount = counter(base);
  if (baseCount.count > baseCount.limit) {
    return {
      ...answer(base, baseCount, leftOut(0, tagOn, disclosureOn)),
      overflow: baseCount.count - baseCount.limit,
      overflows: counts(base)
        .filter(({ count, limit }) => count > limit)
        .map((counted) => ({ ...counted, overflow: counted.count - counted.limit })),
    };
  }

  // Every optional word, as given or else without the whitespace after the last word, then the optional disclosures
  // and tags in order until one does not fit.
  let asGiven = true;
  let allWords = compose(words.length, tagOn, disclosureOn, asGiven);
  let allWordsCount = counter(allWords);
  if (allWordsCount.count > allWordsCount.limit) {
    asGiven = false;
    allWords = compose(words.length, tagOn, disclosureOn, asGiven);
    allWordsCount = counter(allWords);
  }
  if (allWordsCount.count <= allWordsCount.limit) {
    let text = allWords;
    let counted = allWordsCount;
    const optionalItems: Array<[boolean[], number]> = [
      ...disclosures.flatMap((item, i): Array<[boolean[], number]> => (item.required ? [] : [[disclosureOn, i]])),
      ...tags.flatMap((tag, i): Array<[boolean[], number]> => (tag.required ? [] : [[tagOn, i]])),
    ];
    for (const [on, i] of optionalItems) {
      on[i] = true;
      const candidate = compose(words.length, tagOn, disclosureOn, asGiven);
      const candidateCount = counter(candidate);
      if (candidateCount.count > candidateCount.limit) {
        on[i] = false;
        break;
      }
      text = candidate;
      counted = candidateCount;
    }
    return answer(text, counted, leftOut(words.length, tagOn, disclosureOn));
  }

  // The most whole words that fit with the omission after them; none when not even the first one does.
  let kept = 0;
  let text = base;
  let counted = baseCount;
  let low = 1;
  let high = words.length - 1;
  while (low <= high) {
    const middle = (low + high) >>> 1;
    const candidate = compose(middle, tagOn, disclosureOn);
    const candidateCount = counter(candidate);
    if (candidateCount.count <= candidateCount.limit) {
      kept = middle;
      text = candidate;
      counted = candidateCount;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return answer(text, counted, leftOut(kept, tagOn, disclosureOn));
}

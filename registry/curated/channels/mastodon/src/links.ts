import { graphemeClusters } from './clusters.js';
import { COUNTRY_TLDS, GENERIC_TLDS } from './tlds.js';
import { unassignedIn32 } from './unassigned.js';

// A port of the entity extraction Mastodon uses to count a status.
// Mastodon v4.5.0 counts with StatusLengthValidator, which extracts links and mentions,
// drops overlapping entities and replaces each with its counted form:
// https://github.com/mastodon/mastodon/blob/v4.5.0/app/validators/status_length_validator.rb#L28-L58
// Line references below name these files:
// regex.rb          https://github.com/twitter/twitter-text/blob/v3.1.0/rb/lib/twitter-text/regex.rb
// extractor.rb      https://github.com/twitter/twitter-text/blob/v3.1.0/rb/lib/twitter-text/extractor.rb
// twitter_regex.rb  https://github.com/mastodon/mastodon/blob/v4.5.0/config/initializers/twitter_regex.rb
// Mastodon calls extractor.rb#L206-L256 extract_urls_with_indices with extract_url_without_protocol
// false, using the URL expression twitter_regex.rb#L11-L52 redefines. The expression runs here as a
// scanner. Everything after the domain is optional, so the backtracking expression keeps the longest
// prefix of each part that ends on an allowed character. Positions are code points, as in Ruby.

// regex.rb#L44-L57 UNICODE_SPACES
const UNICODE_SPACE = /[\u0009-\u000d\u0020\u0085\u00a0\u1680\u180e\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]/u;
// regex.rb#L60-L73 DIRECTIONAL_CHARACTERS
const DIRECTIONAL = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
// regex.rb#L77-L80 INVALID_CHARACTERS
const INVALID = /[\ufeff\ufffe\uffff]/u;
// regex.rb#L122-L124 PUNCTUATION_CHARS, SPACE_CHARS and CTRL_CHARS. PUNCTUATION_CHARS is a
// single-quoted Ruby string, so its backslashes escape the next character inside the class
// and the backslash itself stays a valid domain character.
const NOT_IN_DOMAIN = /[\x00-\x20\x21-\x2f\x3a-\x40\x5b\x5d-\x60\x7b-\x7f]/u;
// regex.rb#L94-L113 LATIN_ACCENTS
const LATIN_ACCENTS = '\u00c0-\u00d6\u00d8-\u00f6\u00f8-\u00ff\u0100-\u024f\u0253\u0254\u0256\u0257\u0259\u025b'
  + '\u0263\u0268\u026f\u0272\u0289\u028b\u02bb\u0300-\u036f\u1e00-\u1eff';
// regex.rb#L184 valid_url_preceding_chars, case-insensitive
const NOT_BEFORE_URL = /[a-z0-9@\uff20$#\uff03\ufeff\ufffe\uffff]/iu;
// twitter_regex.rb#L45 the schemes Mastodon recognises
const PROTOCOL = /^(?:https?|dat|dweb|ipfs|ipns|ssb|gopher|gemini):\/\//i;
// regex.rb#L195 and L202 the lookahead after a top-level domain
const AFTER_TLD = /[0-9a-z@+-]/i;
// regex.rb#L205 valid_punycode
const PUNYCODE_BODY = /[0-9a-z]/i;
// twitter_regex.rb#L11 valid_general_url_path_chars
const PATH = /[^\p{White_Space}<>()?]/u;
// twitter_regex.rb#L12 valid_url_path_ending_chars, first alternative
const PATH_END = /[^\p{White_Space}()?!*"'\u300c\u300d<>;:=,.$%[\]~&|]/u;
// regex.rb#L223 the original valid_general_url_path_chars. twitter_regex.rb#L12 embeds the original
// valid_url_balanced_parens, built from these characters, because it runs before L13 redefines it.
const ORIGINAL_PATH = new RegExp(`[a-z\\p{Script=Cyrillic}0-9!*';:=+,.$/%#\\[\\]\\p{Pd}_~&|@${LATIN_ACCENTS}]`, 'iu');
// twitter_regex.rb#L30 UCHARS
const UCHARS = '\\u{a0}-\\u{d7ff}\\u{f900}-\\u{fdcf}\\u{fdf0}-\\u{ffef}\\u{10000}-\\u{1fffd}\\u{20000}-\\u{2fffd}'
  + '\\u{30000}-\\u{3fffd}\\u{40000}-\\u{4fffd}\\u{50000}-\\u{5fffd}\\u{60000}-\\u{6fffd}\\u{70000}-\\u{7fffd}'
  + '\\u{80000}-\\u{8fffd}\\u{90000}-\\u{9fffd}\\u{a0000}-\\u{afffd}\\u{b0000}-\\u{bfffd}\\u{c0000}-\\u{cfffd}'
  + '\\u{d0000}-\\u{dfffd}\\u{e1000}-\\u{efffd}\\u{e000}-\\u{f8ff}\\u{f0000}-\\u{ffffd}\\u{100000}-\\u{10fffd}';
// twitter_regex.rb#L32 valid_url_query_chars
const QUERY = new RegExp(`[a-z0-9!?*'();:&=+$/%#\\[\\]\\-_.,~|@^${UCHARS}]`, 'iu');
// twitter_regex.rb#L33 valid_url_query_ending_chars
const QUERY_END = new RegExp(`[a-z0-9_&=#/\\-${UCHARS}]`, 'iu');
// extractor.rb#L58 MAX_URL_LENGTH and L61 MAX_TCO_SLUG_LENGTH
const MAX_URL_LENGTH = 4096;
const MAX_TCO_SLUG_LENGTH = 40;
// regex.rb#L219 valid_tco_url
const TCO = /^https?:\/\/t\.co\/([a-z0-9]+)/i;

// regex.rb#L192-L211 the generic names come before the country codes in the alternation.
const TLD_RANK = new Map<string, number>();
for (const tld of [...GENERIC_TLDS, ...COUNTRY_TLDS]) if (!TLD_RANK.has(tld)) TLD_RANK.set(tld, TLD_RANK.size);
const TLD_LENGTHS = [...new Set([...TLD_RANK.keys()].map(tld => Array.from(tld).length))];

// https://github.com/mastodon/mastodon/blob/v4.5.0/app/models/account.rb#L75-L76 MENTION_RE.
// Ruby's [[:word:]] is Letter, Mark, Decimal_Number and Connector_Punctuation.
const MENTION = /(?<![=\/\p{L}\p{M}\p{Nd}\p{Pc}])@([a-z0-9_]+(?:[.-]+[a-z0-9_]+)*(?:@[\p{L}\p{M}\p{Nd}\p{Pc}]+(?:[.-]+[\p{L}\p{M}\p{Nd}\p{Pc}]+)*)?)/giu;
// regex.rb#L181 end_mention_match
const END_MENTION = new RegExp(`^(?:[@\uff20]|[${LATIN_ACCENTS}]|://)`, 'iu');
// https://github.com/mastodon/mastodon/blob/v4.5.0/app/lib/extractor.rb#L4 MAX_DOMAIN_LENGTH
const MAX_DOMAIN_LENGTH = 253;

/** An entity's range and counted form. `charge` marks a link counted apart from the text around it. */
interface Entity { start: number; end: number; replacement: string; url: boolean; charge?: number }

/**
 * Links Mastodon counts at the instance's URL weight, as code point ranges. A link whose domain
 * the IDNA versions may judge differently is charged the larger of its own clusters and the weight.
 */
function extractLinks(chars: string[], weight: number): Entity[] {
  const n = chars.length;
  const domainChar = chars.map(c => !DIRECTIONAL.test(c) && !NOT_IN_DOMAIN.test(c) && !INVALID.test(c) && !UNICODE_SPACE.test(c));
  // End of the run of label characters starting at each position (regex.rb#L189-L190).
  const labelEnd = new Int32Array(n + 1).fill(n);
  const nextUnderscore = new Int32Array(n + 1).fill(n);
  const pathEnd = new Int32Array(n + 1).fill(n);
  const originalPathEnd = new Int32Array(n + 1).fill(n);
  for (let i = n - 1; i >= 0; i--) {
    const c = chars[i];
    labelEnd[i] = domainChar[i] || c === '_' || c === '-' ? labelEnd[i + 1] : i;
    nextUnderscore[i] = c === '_' ? i : nextUnderscore[i + 1];
    pathEnd[i] = PATH.test(c) ? pathEnd[i + 1] : i;
    originalPathEnd[i] = ORIGINAL_PATH.test(c) ? originalPathEnd[i + 1] : i;
  }

  // valid_gTLD | valid_ccTLD | valid_punycode at one position: the end of the first that matches.
  const tldMemo = new Map<number, number>();
  const tldEnd = (at: number): number => {
    let end = tldMemo.get(at);
    if (end !== undefined) return end;
    end = -1;
    let rank = Infinity;
    for (const length of TLD_LENGTHS) {
      if (at + length > n || (at + length < n && AFTER_TLD.test(chars[at + length]))) continue;
      const found = TLD_RANK.get(chars.slice(at, at + length).join('').toLowerCase());
      if (found !== undefined && found < rank) [rank, end] = [found, at + length];
    }
    if (end < 0 && chars.slice(at, at + 4).join('').toLowerCase() === 'xn--' && PUNYCODE_BODY.test(chars[at + 4] ?? '')) {
      end = at + 5;
      while (end < n && PUNYCODE_BODY.test(chars[end])) end++;
    }
    tldMemo.set(at, end);
    return end;
  };

  // valid_domain: valid_subdomain* valid_domain_name TLD. The greedy subdomain loop keeps the
  // most labels it can, so the domain ends at the TLD after the last label that allows one.
  const domainMemo = new Map<number, number>();
  const domainEnd = (start: number): number => {
    const chain: number[] = [];
    let at = start;
    while (!domainMemo.has(at)) {
      chain.push(at);
      const end = labelEnd[at];
      if (!(end > at && domainChar[at] && domainChar[end - 1] && chars[end] === '.')) break;
      at = end + 1;
    }
    for (let i = chain.length - 1; i >= 0; i--) {
      const label = chain[i];
      const end = labelEnd[label];
      let result = -1;
      if (end > label && domainChar[label] && domainChar[end - 1] && chars[end] === '.') {
        result = domainMemo.get(end + 1) ?? -1;
        // valid_domain_name allows hyphens but not underscores.
        if (result < 0 && nextUnderscore[label] >= end) result = tldEnd(end + 1);
      }
      domainMemo.set(label, result);
    }
    return domainMemo.get(start)!;
  };

  // valid_url_balanced_parens: one level of nesting, from the given run table.
  const balanced = (open: number, runEnd: Int32Array): number => {
    const first = runEnd[open + 1];
    if (first > open + 1 && chars[first] === ')') return first + 1;
    if (chars[first] !== '(') return -1;
    const inner = runEnd[first + 1];
    if (inner === first + 1 || chars[inner] !== ')') return -1;
    const last = runEnd[inner + 1];
    return chars[last] === ')' ? last + 1 : -1;
  };

  // twitter_regex.rb#L34-L40 valid_url_path after its slash: path characters and balanced
  // parentheses, ending on a path ending character or an originally valid parenthesised group.
  const urlPathEnd = (slash: number): number => {
    let end = slash + 1;
    let at = slash + 1;
    while (at < n) {
      if (PATH.test(chars[at])) {
        if (PATH_END.test(chars[at])) end = at + 1;
        at++;
      } else if (chars[at] === '(') {
        const group = balanced(at, pathEnd);
        if (group < 0) break;
        if (balanced(at, originalPathEnd) === group) end = group;
        at = group;
      } else break;
    }
    return end;
  };

  // twitter_regex.rb#L49 the query: query characters ending on a query ending character.
  const queryEnd = (mark: number): number => {
    let end = mark;
    for (let at = mark + 1; at < n && QUERY.test(chars[at]); at++) if (QUERY_END.test(chars[at])) end = at + 1;
    return end;
  };

  // twitter_regex.rb#L41-L52 valid_url from one start.
  const match = (start: number) => {
    if (start >= n) return;
    const protocol = PROTOCOL.exec(chars.slice(start, start + 9).join(''))?.[0].length ?? 0;
    let host = start + protocol;
    let end = protocol ? domainEnd(host) : -1;
    if (end < 0) [host, end] = [start, domainEnd(start)];
    if (end < 0) return;
    const domain = chars.slice(host, end).join('');
    const withProtocol = host > start;
    if (chars[end] === ':' && /[0-9]/.test(chars[end + 1] ?? '')) {
      end += 2;
      while (/[0-9]/.test(chars[end] ?? '')) end++;
    }
    if (chars[end] === '/') end = urlPathEnd(end);
    if (chars[end] === '?') end = queryEnd(end);
    return { end, domain, withProtocol };
  };

  const links: Entity[] = [];
  let from = 0;
  while (from < n) {
    let start = -1;
    let found: ReturnType<typeof match> = undefined;
    // String#scan: the leftmost match. The preceding character comes first; ^ matches at a line start.
    for (let at = from; at < n && !found; at++) {
      if (!NOT_BEFORE_URL.test(chars[at]) || DIRECTIONAL.test(chars[at])) [start, found] = [at + 1, match(at + 1)];
      if (!found && (at === 0 || chars[at - 1] === '\n')) [start, found] = [at, match(at)];
    }
    if (!found) break;
    from = found.end;
    // extractor.rb#L218-L219 links without a protocol are matched, skipped and not rescanned.
    if (!found.withProtocol) continue;
    let end = found.end;
    // extractor.rb#L241-L245 t.co links keep only their slug.
    const tco = TCO.exec(chars.slice(start, end).join(''));
    if (tco) {
      if (Array.from(tco[1]).length > MAX_TCO_SLUG_LENGTH) continue;
      end = start + Array.from(tco[0]).length;
    }
    const validity = domainValidity(end - start, found.domain);
    if (validity === 'invalid') continue;
    if (validity === 'uncertain') {
      // Mastodon reads this link either as text or as the weight in placeholder characters, and the
      // characters beside it can join one reading's first or last cluster but not the other's.
      // Counting the link apart from them is never lower than either reading, since joining two
      // texts never adds a cluster. As text, the link still covers any mention inside it, which
      // can only add to the count.
      const link = chars.slice(start, end).join('');
      links.push({ start, end, replacement: '', url: false, charge: Math.max(graphemeClusters(link), weight) });
    } else links.push({ start, end, replacement: 'x', url: true });
  }
  return links;
}

// extractor.rb#L372-L385 is_valid_domain: the link plus any IDNA expansion of its domain.
// IDN::Idna.toASCII fails on a label outside 1 to 63 characters (RFC 3490, section 4.1, step 8:
// https://www.rfc-editor.org/rfc/rfc3490#section-4.1) and on what it cannot encode. Mastodon pins
// idn-ruby 0.1.5, which calls libidn's idna_to_ascii_8z with flags 0, without IDNA_ALLOW_UNASSIGNED
// (https://github.com/deepfryed/idn-ruby/blob/v0.1.5/ext/idna.c#L84-L89,
// https://www.gnu.org/software/libidn/manual/libidn.html#Control-Flags). A label holding a code
// point unassigned in Unicode 3.2, such as an emoji, therefore fails.
// libidn applies IDNA 2003: nameprep maps some characters to nothing and refuses some bidirectional
// labels (https://www.rfc-editor.org/rfc/rfc3491#section-6). Node's domainToASCII applies UTS 46,
// which differs on both. Any other label with a character outside ASCII is therefore uncertain.
function domainValidity(length: number, domain: string): 'valid' | 'invalid' | 'uncertain' {
  let uncertain = false;
  const labels = domain.split(/[.\u3002\uff0e\uff61]/u);
  for (const label of labels) {
    if (Array.from(label).some(char => unassignedIn32(char.codePointAt(0)!))) return 'invalid';
    if (!/^\p{ASCII}*$/u.test(label)) uncertain = true;
    else if (label.length > 63) return 'invalid';
  }
  if (uncertain) return 'uncertain';
  // ASCII labels encode as themselves, so only the link's own length counts.
  return length <= MAX_URL_LENGTH ? 'valid' : 'invalid';
}

/** Mentions, each counted as its local part. */
function extractMentions(text: string, offsets: Map<number, number>): Entity[] {
  const mentions: Entity[] = [];
  for (const found of text.matchAll(MENTION)) {
    const begin = found.index ?? 0;
    const end = begin + found[0].length;
    // https://github.com/mastodon/mastodon/blob/v4.5.0/app/lib/extractor.rb#L28-L44
    if (END_MENTION.test(text.slice(end, end + 3))) continue;
    const [local, domain] = found[1].split('@');
    if (domain && Array.from(domain).length > MAX_DOMAIN_LENGTH) continue;
    mentions.push({ start: offsets.get(begin)!, end: offsets.get(end)!, replacement: '@' + local, url: false });
  }
  return mentions;
}

/**
 * The status text as Mastodon counts it, with each link as one placeholder character. A link the
 * IDNA versions may judge differently splits the text into parts, to be counted apart, and adds
 * its charge. Returns the parts, the number of placeholder links and the total charge. The weight
 * is the instance's URL weight.
 */
export function countableText(text: string, weight: number): { parts: string[]; links: number; charge: number } {
  // status_length_validator.rb#L29 a blank status counts as empty.
  if (/^\p{White_Space}*$/u.test(text)) return { parts: [''], links: 0, charge: 0 };
  const chars = Array.from(text);
  const offsets = new Map<number, number>();
  let unit = 0;
  chars.forEach((char, index) => {
    offsets.set(unit, index);
    unit += char.length;
  });
  offsets.set(unit, chars.length);
  // extractor.rb#L67-L75 remove_overlapping_entities: sort by start, keep each that starts after the last kept.
  const entities = [...extractLinks(chars, weight), ...extractMentions(text, offsets)].sort((a, b) => a.start - b.start);
  const parts: string[] = [];
  let result = '';
  let last = 0;
  let links = 0;
  let charge = 0;
  for (const entity of entities) {
    if (entity.start < last) continue;
    result += chars.slice(last, entity.start).join('') + entity.replacement;
    last = entity.end;
    if (entity.url) links++;
    if (entity.charge !== undefined) {
      parts.push(result);
      result = '';
      charge += entity.charge;
    }
  }
  parts.push(result + chars.slice(last).join(''));
  return { parts, links, charge };
}

import { graphemeClusters15 } from './graphemes15.js';

// Grapheme clusters as Mastodon counts them, counted two ways and the larger taken.
// Mastodon v4.5.0 runs on Ruby 3.4.7 (https://github.com/mastodon/mastodon/blob/v4.5.0/.ruby-version),
// whose grapheme clusters follow Unicode 15.0.0 (https://github.com/ruby/ruby/blob/v3_4_7/common.mk#L23).
// graphemes15.ts applies the Unicode 15.0 rules and data. Intl.Segmenter applies the Unicode
// version of the ICU the runtime ships, which changes between Node releases: ICU 74.2 in
// https://github.com/nodejs/node/blob/v22.0.0/tools/icu/current_ver.dep, 77.1 in
// https://github.com/nodejs/node/blob/v24.0.0/tools/icu/current_ver.dep and 78.3 in
// https://github.com/nodejs/node/blob/v22.23.5/tools/icu/current_ver.dep.
// Where the two differ, the larger count may refuse a status Mastodon would accept, but never
// lets through one Mastodon would refuse.
// Unicode 15.1 added rule GB9c, which keeps a consonant, a virama and the next consonant in one
// cluster. ICU applies it from release 74 (rule GB 9.3,
// https://github.com/unicode-org/icu/blob/release-74-2/icu4c/source/data/brkitr/rules/char.txt#L68).
// Ruby has no such rule, so the runtime count splits those clusters again.

// Indic_Conjunct_Break=Consonant, the consonants GB9c joins, from Unicode 17.0.0
// https://www.unicode.org/Public/17.0.0/ucd/DerivedCoreProperties.txt (lines 13106 to 13181).
// The later lists only add scripts, so the newest covers every ICU release.
const CONJUNCT_CONSONANT = new RegExp('[' +
  '\\u0915-\\u0939\\u0958-\\u095F\\u0978-\\u097F\\u0995-\\u09A8\\u09AA-\\u09B0\\u09B2\\u09B6-\\u09B9'
  + '\\u09DC-\\u09DD\\u09DF\\u09F0-\\u09F1\\u0A95-\\u0AA8\\u0AAA-\\u0AB0\\u0AB2-\\u0AB3\\u0AB5-\\u0AB9\\u0AF9'
  + '\\u0B15-\\u0B28\\u0B2A-\\u0B30\\u0B32-\\u0B33\\u0B35-\\u0B39\\u0B5C-\\u0B5D\\u0B5F\\u0B71\\u0C15-\\u0C28'
  + '\\u0C2A-\\u0C39\\u0C58-\\u0C5A\\u0D15-\\u0D3A\\u1000-\\u102A\\u103F\\u1050-\\u1055\\u105A-\\u105D\\u1061'
  + '\\u1065-\\u1066\\u106E-\\u1070\\u1075-\\u1081\\u108E\\u1780-\\u17B3\\u1A20-\\u1A54\\u1B0B-\\u1B0C'
  + '\\u1B13-\\u1B33\\u1B45-\\u1B4C\\u1B83-\\u1BA0\\u1BAE-\\u1BAF\\u1BBB-\\u1BBD\\uA989-\\uA98B\\uA98F-\\uA9B2'
  + '\\uA9E0-\\uA9E4\\uA9E7-\\uA9EF\\uA9FA-\\uA9FE\\uAA60-\\uAA6F\\uAA71-\\uAA73\\uAA7A\\uAA7E-\\uAA7F'
  + '\\uAAE0-\\uAAEA\\uABC0-\\uABDA\\u{10A00}\\u{10A10}-\\u{10A13}\\u{10A15}-\\u{10A17}\\u{10A19}-\\u{10A35}'
  + '\\u{11103}-\\u{11126}\\u{11144}\\u{11147}\\u{11380}-\\u{11389}\\u{1138B}\\u{1138E}\\u{11390}-\\u{113B5}'
  + '\\u{11900}-\\u{11906}\\u{11909}\\u{1190C}-\\u{11913}\\u{11915}-\\u{11916}\\u{11918}-\\u{1192F}\\u{11A00}'
  + '\\u{11A0B}-\\u{11A32}\\u{11A50}\\u{11A5C}-\\u{11A83}\\u{11F04}-\\u{11F10}\\u{11F12}-\\u{11F33}'
  + ']', 'u');

// Grapheme_Cluster_Break=Prepend in Unicode 15.0.0, which joins the next character under rule GB9b
// https://www.unicode.org/Public/15.0.0/ucd/auxiliary/GraphemeBreakProperty.txt (lines 21 to 35).
const PREPEND = /[\u0600-\u0605\u06DD\u070F\u0890-\u0891\u08E2\u0D4E\u{110BD}\u{110CD}\u{111C2}-\u{111C3}\u{1193F}\u{11941}\u{11A3A}\u{11A84}-\u{11A89}\u{11D46}\u{11F02}]/u;

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/**
 * The runtime's grapheme clusters, each split again before every conjunct consonant inside it.
 * Under Unicode 15.0 a consonant has Grapheme_Cluster_Break=Other, so only a Prepend character
 * before it keeps it in the cluster.
 */
function runtimeClusters(text: string): number {
  let count = 0;
  for (const { segment } of segmenter.segment(text)) {
    count++;
    const chars = Array.from(segment);
    for (let i = 1; i < chars.length; i++) {
      if (CONJUNCT_CONSONANT.test(chars[i]) && !PREPEND.test(chars[i - 1])) count++;
    }
  }
  return count;
}

/** The larger of the Unicode 15.0 count and the runtime count. */
export function graphemeClusters(text: string): number {
  return Math.max(graphemeClusters15(text), runtimeClusters(text));
}

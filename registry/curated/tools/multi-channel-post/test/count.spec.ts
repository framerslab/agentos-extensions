/**
 * @fileoverview Counting and fitting through the package's public entry: each destination's unit and limit, at, one
 * under and one over it, and texts no fit may break (a joined emoji, an accent in two parts, a long word, a web
 * address with its query and fragment, a required disclosure, text written without spaces).
 */

import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { RichText } from '@atproto/api';
import { countMastodonCharacters } from '@framers/agentos-ext-channel-mastodon';
import { countText, fitText } from '../src/index.js';

/** One grapheme: four emoji joined by three zero-width joiners. 7 code points, 11 UTF-16 code units, 25 UTF-8 bytes. */
const FAMILY = '\u{1F468}‍\u{1F469}‍\u{1F467}‍\u{1F466}';
/** One grapheme: an e and a combining acute accent. 2 code points, 2 UTF-16 code units, 3 UTF-8 bytes. */
const ACCENT = 'é';
/** A tagged web address, with a query and a fragment. */
const LINK = 'https://example.com/launch?utm_source=feed&utm_medium=social#signup';

/** A stand-in for a weighted X count: each web address weighs 23, every other UTF-16 code unit 1. */
const xCount = (text: string) => text.replace(/https?:\/\/\S+/g, 'u'.repeat(23)).length;
const MASTODON_LIMITS = { maxCharacters: 500, charactersReservedPerUrl: 23 };
const SUPPLIED = {
  twitter: { count: xCount, limit: 280 },
  mastodon: { count: countMastodonCharacters, limits: MASTODON_LIMITS },
};

/** The web addresses Bluesky links in a text, found as the Bluesky pack finds them before it posts. */
function blueskyLinks(text: string): string[] {
  const rich = new RichText({ text });
  rich.detectFacetsWithoutResolution();
  return (rich.facets ?? [])
    .flatMap((facet) => facet.features)
    .filter((feature) => feature.$type === 'app.bsky.richtext.facet#link')
    .map((feature) => String(feature.uri));
}

/** The hashtags Bluesky tags in a text, found as the Bluesky pack finds them before it posts. */
function blueskyTags(text: string): string[] {
  const rich = new RichText({ text });
  rich.detectFacetsWithoutResolution();
  return (rich.facets ?? [])
    .flatMap((facet) => facet.features)
    .filter((feature) => feature.$type === 'app.bsky.richtext.facet#tag')
    .map((feature) => String(feature.tag));
}

/** ASCII words of exactly `n` characters, ending in a letter. ASCII counts the same in every unit. */
function words(n: number): string {
  const text = 'word '.repeat(Math.ceil(n / 5) + 1).slice(0, n);
  return text.endsWith(' ') ? `${text.slice(0, -1)}z` : text;
}

const LIMITS = [
  { destination: { network: 'bluesky' }, limit: 300, unit: 'graphemes' },
  { destination: { network: 'telegram' }, limit: 4096, unit: 'utf16-units' },
  { destination: { network: 'telegram', field: 'caption' }, limit: 1024, unit: 'utf16-units' },
  { destination: { network: 'discord' }, limit: 2000, unit: 'utf16-units' },
  { destination: { network: 'threads' }, limit: 500, unit: 'threads-characters' },
  { destination: { network: 'farcaster' }, limit: 320, unit: 'utf8-bytes' },
  { destination: { network: 'instagram' }, limit: 2200, unit: 'utf16-units' },
  { destination: { network: 'tiktok' }, limit: 2200, unit: 'utf16-units' },
  { destination: { network: 'pinterest' }, limit: 800, unit: 'code-points' },
  { destination: { network: 'pinterest', field: 'title' }, limit: 100, unit: 'code-points' },
  { destination: { network: 'linkedin' }, limit: 3000, unit: 'utf16-units' },
  { destination: { network: 'facebook' }, limit: 63206, unit: 'utf16-units' },
  { destination: { network: 'reddit' }, limit: 40000, unit: 'utf16-units' },
  { destination: { network: 'reddit', field: 'title' }, limit: 300, unit: 'utf16-units' },
  { destination: { network: 'youtube' }, limit: 5000, unit: 'utf16-units' },
  { destination: { network: 'youtube', field: 'title' }, limit: 100, unit: 'utf16-units' },
  { destination: { network: 'lemmy' }, limit: 50000, unit: 'utf16-units' },
  { destination: { network: 'lemmy', field: 'title' }, limit: 200, unit: 'code-points' },
  { destination: { network: 'devto' }, limit: 100000, unit: 'utf16-units' },
  { destination: { network: 'medium' }, limit: 100000, unit: 'utf16-units' },
  { destination: { network: 'a-network-without-a-rule' }, limit: 5000, unit: 'utf16-units' },
  { destination: { network: 'twitter' }, limit: 280, unit: 'supplied' },
  { destination: { network: 'mastodon' }, limit: 500, unit: 'supplied' },
] as const;

describe('each destination at, one under and one over its limit', () => {
  for (const { destination, limit, unit } of LIMITS) {
    const name = `${destination.network}${'field' in destination ? ` ${destination.field}` : ''}`;

    it(`${name}: counts ${limit} ${unit} at the limit`, () => {
      expect(countText(words(limit), destination, SUPPLIED)).toEqual({ count: limit, limit, unit });
    });

    it(`${name}: keeps a text at the limit and one under it as given`, () => {
      for (const n of [limit, limit - 1]) {
        const fit = fitText({ optional: words(n) }, destination, SUPPLIED);
        expect(fit.text).toBe(words(n));
        expect(fit).toMatchObject({ count: n, limit, unit, fits: true });
        expect(fit.omitted).toEqual({ text: '', tags: [], disclosures: [] });
        expect(fit.overflow).toBeUndefined();
      }
    });

    it(`${name}: leaves out the last whole word of a text one over the limit`, () => {
      const optional = words(limit + 1);
      const fit = fitText({ optional }, destination, SUPPLIED);
      expect(fit.fits).toBe(true);
      expect(fit.count).toBeLessThanOrEqual(limit);
      expect(optional.startsWith(fit.text)).toBe(true);
      expect(optional[fit.text.length]).toBe(' ');
      expect(fit.omitted.text).toBe(optional.slice(fit.text.length + 1));
      expect(fit.omitted.text).not.toBe('');
    });
  }
});

describe('countText', () => {
  it('counts a joined family emoji in each destination unit', () => {
    // Nine letters and the emoji: 10 of 300 graphemes is closer to its limit than 34 of 3,000 bytes.
    expect(countText(`${'a'.repeat(9)}${FAMILY}`, { network: 'bluesky' })).toEqual({ count: 10, limit: 300, unit: 'graphemes' });
    // The emoji alone: 25 of 3,000 bytes is closer to its limit than 1 of 300 graphemes.
    expect(countText(FAMILY, { network: 'bluesky' })).toEqual({ count: 25, limit: 3000, unit: 'utf8-bytes' });
    expect(countText(FAMILY, { network: 'farcaster' })).toEqual({ count: 25, limit: 320, unit: 'utf8-bytes' });
    expect(countText(FAMILY, { network: 'threads' })).toEqual({ count: 25, limit: 500, unit: 'threads-characters' });
    expect(countText(FAMILY, { network: 'pinterest' }).count).toBe(7);
    expect(countText(FAMILY, { network: 'discord' }).count).toBe(11);
  });

  it('counts an accent written as two code points in each destination unit', () => {
    const word = `caf${ACCENT}`;
    expect(countText(word, { network: 'bluesky' }).count).toBe(4);
    expect(countText(word, { network: 'pinterest' }).count).toBe(5);
    expect(countText(word, { network: 'threads' }).count).toBe(5);
    expect(countText(word, { network: 'discord' }).count).toBe(5);
    expect(countText(word, { network: 'farcaster' }).count).toBe(6);
  });

  it('counts a Threads character that is not an emoji in UTF-16 code units, which no reading of "characters" exceeds', () => {
    // Mathematical bold capital A: one code point, two UTF-16 code units.
    const bold = '\u{1D400}';
    expect(countText(bold.repeat(250), { network: 'threads' })).toEqual({ count: 500, limit: 500, unit: 'threads-characters' });
    expect(countText(bold.repeat(500), { network: 'threads' })).toEqual({ count: 1000, limit: 500, unit: 'threads-characters' });
    expect(countText(`${bold}${FAMILY}`, { network: 'threads' }).count).toBe(27);
  });

  it('reports the Bluesky byte limit when it binds before the grapheme limit', () => {
    expect(countText(FAMILY.repeat(120), { network: 'bluesky' })).toEqual({ count: 3000, limit: 3000, unit: 'utf8-bytes' });
    expect(countText(FAMILY.repeat(121), { network: 'bluesky' })).toEqual({ count: 3025, limit: 3000, unit: 'utf8-bytes' });
  });

  it('counts a Telegram message and a Telegram photo caption against their own limits', () => {
    expect(countText('hello', { network: 'telegram' }).limit).toBe(4096);
    expect(countText('hello', { network: 'telegram', field: 'caption' }).limit).toBe(1024);
  });

  it('refuses to count X without a supplied count, and counts with the one supplied', () => {
    expect(() => countText('hello', { network: 'twitter' })).toThrow(/"twitter" in the supplied counts/);
    expect(() => countText('hello', { network: 'x' })).toThrow(/"twitter" in the supplied counts/);
    expect(() => countText('hello', { network: 'twitter' }, { twitter: { count: xCount, limit: 0 } })).toThrow(
      /"twitter" in the supplied counts/,
    );
    expect(countText(`Read ${LINK}`, { network: 'twitter' }, SUPPLIED)).toEqual({ count: 28, limit: 280, unit: 'supplied' });
    expect(countText(`Read ${LINK}`, { network: 'x' }, SUPPLIED)).toEqual({ count: 28, limit: 280, unit: 'supplied' });
  });

  it('refuses to count Mastodon without a supplied count, and counts with the Mastodon package and the instance limits', () => {
    expect(() => countText('hello', { network: 'mastodon' })).toThrow(/"mastodon" in the supplied counts/);
    const text = `Read ${LINK}`;
    const counted = countText(text, { network: 'mastodon' }, SUPPLIED);
    expect(counted).toEqual({ count: countMastodonCharacters(text, MASTODON_LIMITS), limit: 500, unit: 'supplied' });
    expect(counted.count).toBe(28);
    expect(countText('hello', { network: 'mastodon', spoilerText: 'cw' }, SUPPLIED).count).toBe(7);
  });

  it('refuses a field the network does not have', () => {
    expect(() => countText('hello', { network: 'bluesky', field: 'title' })).toThrow(/bluesky has no title/);
    expect(() => countText('hello', { network: 'discord', field: 'caption' })).toThrow(/discord has no caption/);
  });
});

describe('fitText', () => {
  const bluesky = { network: 'bluesky' } as const;

  it('returns a text that fits exactly as given, its spacing included', () => {
    const fit = fitText({ optional: 'Hello  world ' }, bluesky);
    expect(fit).toEqual({
      text: 'Hello  world ',
      count: 13,
      limit: 300,
      unit: 'graphemes',
      fits: true,
      omitted: { text: '', tags: [], disclosures: [] },
    });
  });

  it('never breaks a joined emoji', () => {
    const at = `${'a'.repeat(296)} ${FAMILY.repeat(3)}`;
    expect(fitText({ optional: at }, bluesky)).toMatchObject({ text: at, count: 300 });

    const over = `${'a'.repeat(297)} ${FAMILY.repeat(3)}`;
    const fit = fitText({ optional: over }, bluesky);
    expect(fit.text).toBe('a'.repeat(297));
    expect(fit.omitted.text).toBe(FAMILY.repeat(3));

    const bytesAt = `${'a'.repeat(294)} ${FAMILY}`;
    expect(fitText({ optional: bytesAt }, { network: 'farcaster' })).toMatchObject({ text: bytesAt, count: 320 });
    const bytesOver = `${'a'.repeat(295)} ${FAMILY}`;
    expect(fitText({ optional: bytesOver }, { network: 'farcaster' })).toMatchObject({ text: 'a'.repeat(295), count: 295 });
  });

  it('never breaks an accent written as two code points', () => {
    // 300 graphemes in 301 UTF-16 code units: it fits Bluesky whole.
    const at = `${'a'.repeat(295)} caf${ACCENT}`;
    expect(at.length).toBe(301);
    expect(fitText({ optional: at }, bluesky)).toMatchObject({ text: at, count: 300 });

    const over = `${'a'.repeat(296)} caf${ACCENT}`;
    expect(fitText({ optional: over }, bluesky)).toMatchObject({ text: 'a'.repeat(296), omitted: { text: `caf${ACCENT}` } });

    const titleAt = `${'a'.repeat(94)} caf${ACCENT}`;
    expect(fitText({ optional: titleAt }, { network: 'pinterest', field: 'title' })).toMatchObject({ text: titleAt, count: 100 });
    const titleOver = `${'a'.repeat(95)} caf${ACCENT}`;
    expect(fitText({ optional: titleOver }, { network: 'pinterest', field: 'title' }).text).toBe('a'.repeat(95));
  });

  it('leaves out a long unbroken word whole', () => {
    const word = 'x'.repeat(400);
    expect(fitText({ optional: word }, bluesky)).toEqual({
      text: '',
      count: 0,
      limit: 300,
      unit: 'graphemes',
      fits: true,
      omitted: { text: word, tags: [], disclosures: [] },
    });
    const fit = fitText({ required: 'Launch:', optional: `today ${word}`, omission: '...' }, bluesky);
    expect(fit).toMatchObject({ text: 'Launch: today...', count: 16, omitted: { text: word } });
  });

  it('keeps a tagged web address whole, or leaves it out whole, on the boundary', () => {
    const discord = { network: 'discord' } as const;
    const exact = `${'a'.repeat(2000 - LINK.length - 1)} ${LINK}`;
    expect(fitText({ optional: exact }, discord)).toMatchObject({ text: exact, count: 2000 });

    const across = `${'a'.repeat(1990)} ${LINK} more`;
    const fit = fitText({ optional: across }, discord);
    expect(fit.text).toBe('a'.repeat(1990));
    expect(fit.text).not.toContain('http');
    expect(fit.omitted.text).toBe(`${LINK} more`);

    const reserved = fitText({ optional: words(3000), links: [LINK], omission: '...' }, discord);
    expect(reserved.text.endsWith(`... ${LINK}`)).toBe(true);
    expect(reserved.text.split(LINK)).toHaveLength(2);
    expect(reserved.count).toBeLessThanOrEqual(2000);
  });

  it('never joins the omission to a web address, so Bluesky links the address it linked before the cut', () => {
    const content = `${'a'.repeat(200)} ${LINK} ${'b'.repeat(40)}`;
    const fit = fitText({ optional: content, omission: '...' }, bluesky);
    expect(fit.text).toBe(`${'a'.repeat(200)} ${LINK} ...`);
    expect(blueskyLinks(fit.text)).toEqual([LINK]);

    const long = 'x'.repeat(400);
    for (const [kept, address] of [
      ['see https://example.com/a.', 'https://example.com/a'],
      ['see example.com/a', 'https://example.com/a'],
      ['see www.example.com/a/', 'https://www.example.com/a/'],
    ]) {
      expect(blueskyLinks(`${kept} ${long}`)).toEqual([address]);
      const cut = fitText({ optional: `${kept} ${long}`, omission: '...' }, bluesky);
      expect(cut.text).toBe(`${kept} ...`);
      expect(blueskyLinks(cut.text)).toEqual([address]);
    }
  });

  it('cuts Japanese and Thai, written without spaces, between whole words', () => {
    const wordStarts = (text: string) =>
      new Set([...new Intl.Segmenter(undefined, { granularity: 'word' }).segment(text)].map((segment) => segment.index));
    for (const sentence of ['今日は新しい機能を公開しました。', 'วันนี้เราเปิดตัวฟีเจอร์ใหม่ให้ทุกคนได้ลองใช้งาน']) {
      const content = sentence.repeat(30);
      expect(countText(content, bluesky).count).toBeGreaterThan(300);
      const fit = fitText({ optional: content, omission: '...' }, bluesky);
      expect(fit.fits).toBe(true);
      expect(fit.count).toBeGreaterThan(250);
      expect(fit.text.endsWith('...')).toBe(true);
      const kept = fit.text.slice(0, -3);
      expect(content.startsWith(kept)).toBe(true);
      expect(wordStarts(content).has(kept.length)).toBe(true);
      expect(fit.omitted.text).toBe(content.slice(kept.length));
    }

    // A run without spaces is split before a web address in it; the address and the rest of the run stay whole.
    const linked = '詳しくはhttps://example.com/launchをご覧ください';
    expect(fitText({ optional: `${'a'.repeat(280)} ${linked}`, omission: '...' }, bluesky)).toMatchObject({
      text: `${'a'.repeat(280)} 詳しくは...`,
      omitted: { text: 'https://example.com/launchをご覧ください' },
    });
  });

  it('never cuts a hashtag written without spaces into a shorter one', () => {
    const latin = `${'a'.repeat(292)} #AI活用 ${'b'.repeat(20)}`;
    expect(fitText({ optional: latin, omission: '...' }, bluesky).text).toBe(`${'a'.repeat(292)}...`);

    for (const content of [
      latin,
      `${'a'.repeat(290)} #東京オリンピック ${'b'.repeat(20)}`,
      `${'今日は新しい機能を公開しました。'.repeat(18)} #東京オリンピック #新機能`,
    ]) {
      const fit = fitText({ optional: content, omission: '...' }, bluesky);
      expect(fit.fits).toBe(true);
      const tags = blueskyTags(content);
      for (const tag of blueskyTags(fit.text)) expect(tags).toContain(tag);
    }
  });

  it('splits text without spaces around a name with a dot in it, and keeps the name and a web address whole', () => {
    const named = '今日はNode.jsの新しい機能を公開しました。'.repeat(15); // 360 graphemes, no whitespace
    const fit = fitText({ optional: named, omission: '...' }, bluesky);
    expect(fit.fits).toBe(true);
    expect(fit.count).toBeGreaterThan(250);
    const kept = fit.text.replace(/ ?\.\.\.$/, '');
    expect(named.startsWith(kept)).toBe(true);
    expect(kept.split('Node').length).toBe(kept.split('Node.js').length);

    const linked = `${'今日は新しい機能を公開しました。'.repeat(24)}詳しくはhttps://example.com/launchをご覧ください`;
    const cut = fitText({ optional: linked, omission: '...' }, bluesky);
    expect(cut.fits).toBe(true);
    expect(cut.count).toBeGreaterThan(250);
    expect(cut.text).not.toContain('http');
    expect(linked.startsWith(cut.text.slice(0, -3))).toBe(true);
  });

  it('cuts a run without spaces that starts with a mark or a dotted name no network links there', () => {
    for (const content of [
      'C#で新しいアプリを作りました。'.repeat(20), // 320 graphemes: C# is no hashtag
      `@aliceさん、${'今日は新しい機能を公開しました。'.repeat(20)}`, // 329: a handle with no domain
      `今日は@aliceさんと${'新しい機能を公開しました。'.repeat(25)}`, // 337
      'Node.jsの新しい機能を公開しました。'.repeat(15), // 315: js is no top-level domain
      'Thanks.今日は新しい機能を公開しました。'.repeat(15), // 345
    ]) {
      expect(countText(content, bluesky).count).toBeGreaterThan(300);
      expect(blueskyLinks(content)).toEqual([]);
      const fit = fitText({ optional: content, omission: '...' }, bluesky);
      expect(fit.fits).toBe(true);
      expect(fit.count).toBeGreaterThan(250);
      expect(content.startsWith(fit.text.slice(0, -3))).toBe(true);
    }

    // A mark that starts no hashtag or mention here still stays with the word after it: the limit falls right after it.
    const lead = `${'今日は新しい機能を公開しました。'.repeat(18)}今日は新しい機能`; // 296 graphemes
    for (const mark of ['@', '#']) {
      const content = `${lead}${mark}alice${'さんと新しい機能を公開しました。'.repeat(3)}`;
      const fit = fitText({ optional: content, omission: '...' }, bluesky);
      expect(fit.fits).toBe(true);
      expect(fit.text).not.toMatch(/[#@]\.\.\.$/);
      expect(content.startsWith(fit.text.slice(0, -3))).toBe(true);
    }
  });

  it('keeps whole the rest of a run from a hashtag, a mention with a domain or a host a network links there', () => {
    const before = '今日は新しい機能を公開しました。'.repeat(17);
    for (const [content, mark] of [
      [`${before}${'#東京オリンピックの開会式を見ました。'.repeat(2)}`, '#'],
      [`${before}${'@alice@example.social今日の配信です。'.repeat(2)}`, '@'],
    ]) {
      const fit = fitText({ optional: content, omission: '...' }, bluesky);
      expect(fit.fits).toBe(true);
      expect(fit.count).toBeGreaterThan(250);
      expect(fit.text).not.toContain(mark);
      expect(content.startsWith(fit.text.slice(0, -3))).toBe(true);
    }

    // Bluesky links a host without a scheme at a run's start when its last label is a top-level domain, and reads the
    // link to the next whitespace. The tlds list is the one Bluesky checks.
    const hosted = 'example.jpの新しい機能を公開しました。'.repeat(15);
    expect(blueskyLinks(hosted)).toHaveLength(1);
    const lead = 'a'.repeat(250);
    const tlds: string[] = createRequire(createRequire(import.meta.url).resolve('@atproto/api'))('tlds');
    const ascii = tlds.filter((tld) => /^[a-z0-9]+$/.test(tld));
    expect(ascii.length).toBeGreaterThan(1000);
    for (const tld of ascii) {
      const run = `x.${tld}の新しい機能を公開しました。`.repeat(4);
      expect(fitText({ optional: `${lead} ${run}`, omission: '...' }, bluesky).text, tld).toBe(`${lead}...`);
    }
  });

  it('keeps every word of a text that is over the limit only by its trailing whitespace', () => {
    expect(fitText({ optional: `${'a'.repeat(300)}\n` }, bluesky)).toMatchObject({
      text: 'a'.repeat(300),
      count: 300,
      fits: true,
      omitted: { text: '' },
    });
    expect(fitText({ optional: `${'word '.repeat(60)}\n`, omission: '...' }, bluesky)).toMatchObject({
      text: 'word '.repeat(60).trimEnd(),
      count: 299,
      omitted: { text: '' },
    });
  });

  it('leaves out optional text that is only whitespace when the whole is over the limit, and keeps it when it fits', () => {
    expect(fitText({ required: 'Hi', optional: ' '.repeat(400) }, bluesky)).toEqual({
      text: 'Hi',
      count: 2,
      limit: 300,
      unit: 'graphemes',
      fits: true,
      omitted: { text: '', tags: [], disclosures: [] },
    });
    expect(fitText({ optional: ' '.repeat(400) }, bluesky)).toMatchObject({ text: '', count: 0, fits: true });
    expect(fitText({ required: 'Hi', optional: '  ' }, bluesky).text).toBe('Hi   ');
  });

  it('fits a long text without spaces whole word by whole word', { timeout: 60_000 }, () => {
    const content = '我们今天发布了新功能'.repeat(30000); // 300,000 characters in one run
    const fit = fitText({ optional: content, omission: '...' }, bluesky);
    expect(fit.fits).toBe(true);
    expect(fit.text.endsWith('...')).toBe(true);
    expect(content.startsWith(fit.text.slice(0, -3))).toBe(true);
  });

  it('counts a web address at the weight the supplied count gives it', () => {
    const long = `https://example.com/${'p'.repeat(180)}`;
    const mastodon = `${'a'.repeat(470)} ${long}`;
    const fit = fitText({ optional: mastodon }, { network: 'mastodon' }, SUPPLIED);
    expect(mastodon.length).toBeGreaterThan(500);
    expect(fit.text).toBe(mastodon);
    expect(fit.count).toBe(countMastodonCharacters(mastodon, MASTODON_LIMITS));
    expect(fit.count).toBeLessThanOrEqual(500);

    const x = `${'a'.repeat(250)} ${LINK}`;
    expect(fitText({ optional: x }, { network: 'twitter' }, SUPPLIED)).toMatchObject({ text: x, count: 274, limit: 280 });
  });

  it('reserves a required disclosure and fits whole words before it', () => {
    const disclosure = 'Paid partnership with Acme';
    const optional = words(600);
    const fit = fitText({ optional, disclosures: [{ text: disclosure, required: true }], omission: '...' }, bluesky);
    const tail = `...\n\n${disclosure}`;
    expect(fit.fits).toBe(true);
    expect(fit.count).toBeLessThanOrEqual(300);
    expect(fit.text.endsWith(tail)).toBe(true);
    const kept = fit.text.slice(0, -tail.length);
    expect(optional.startsWith(kept)).toBe(true);
    expect(optional[kept.length]).toBe(' ');

    const optionalDisclosure = fitText({ optional, disclosures: [{ text: disclosure, required: false }] }, bluesky);
    expect(optionalDisclosure.text).not.toContain(disclosure);
    expect(optionalDisclosure.omitted.disclosures).toEqual([disclosure]);
  });

  it('reports an overflow and returns the required parts unshortened when they alone are over the limit', () => {
    const required = words(290);
    const disclosure = 'Paid partnership with Acme';
    const fit = fitText(
      { required, optional: 'more words', disclosures: [{ text: disclosure, required: true }] },
      bluesky,
    );
    expect(fit).toEqual({
      text: `${required}\n\n${disclosure}`,
      count: 318,
      limit: 300,
      unit: 'graphemes',
      fits: false,
      overflow: 18,
      overflows: [{ count: 318, limit: 300, unit: 'graphemes', overflow: 18 }],
      omitted: { text: 'more words', tags: [], disclosures: [] },
    });
  });

  it('reports the overflow in every measure the required parts alone are over', () => {
    const fit = fitText({ required: FAMILY.repeat(200) + 'a'.repeat(400) }, bluesky);
    expect(fit).toMatchObject({ fits: false, count: 600, limit: 300, unit: 'graphemes', overflow: 300 });
    expect(fit.overflows).toEqual([
      { count: 600, limit: 300, unit: 'graphemes', overflow: 300 },
      { count: 5400, limit: 3000, unit: 'utf8-bytes', overflow: 2400 },
    ]);
  });

  it('reserves required tags, adds optional tags only after every word, and places them as asked', () => {
    const tags = [
      { text: '#launch', required: true },
      { text: '#news', required: false },
    ];
    const cut = fitText({ optional: words(600), tags, tagPlacement: 'footer' }, bluesky);
    expect(cut.text.endsWith('\n\n#launch')).toBe(true);
    expect(cut.count).toBeLessThanOrEqual(300);
    expect(cut.omitted.tags).toEqual(['#news']);

    const whole = fitText({ optional: 'Great day', tags }, bluesky);
    expect(whole.text).toBe('Great day #launch #news');

    const tagOver = fitText({ optional: words(295), tags: [{ text: '#news', required: false }] }, bluesky);
    expect(tagOver).toMatchObject({ text: words(295), omitted: { text: '', tags: ['#news'] } });
  });
});

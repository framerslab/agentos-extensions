/**
 * Reads the few things this extension needs from a page somebody else wrote, in time linear in the page's length.
 *
 * A pattern that searches from every `<` to an end that never comes takes the square of the length, and one with two
 * ways to split a run of spaces takes the cube: a page of 4 KB could hold the process for seconds. So every pattern here
 * is run only up to the last `>`, where a tag always ends, and a missing closing tag stops the search for good.
 */

/** One element: its opening tag and what lies between that and the first closing tag after it. */
export interface HtmlElement {
  start: number;
  end: number;
  open: string;
  inner: string;
}

/** The part of a page that can hold tags: up to its last `>`. */
const tagged = (html: string): string => html.slice(0, html.lastIndexOf('>') + 1);

/** Where a tag ends, a `>` inside a quoted value left out; -1 when a quote or the tag never ends. */
function endOfTag(text: string, from: number): number {
  let before = '';
  for (let at = from; at < text.length; at++) {
    const char = text[at];
    if (char === '>') return at + 1;
    if ((char === '"' || char === "'") && before === '=') {
      at = text.indexOf(char, at + 1);
      if (at === -1) return -1;
      before = char;
    } else if (!/\s/.test(char)) {
      before = char;
    }
  }
  return -1;
}

/** The opening tags of some names (`ul|ol`) in page order. The boundary keeps `b` from matching `<body>`. */
function* tags(html: string, names: string): Generator<{ start: number; end: number; open: string }> {
  const text = tagged(html);
  const start = new RegExp(`<(?:${names})(?=[\\s/>])`, 'gi');
  // Once a quote has run off the page, every later tag ends at the next `>`, so the page is searched to its end once.
  let quotes = true;
  for (let at = start.exec(text); at !== null; at = start.exec(text)) {
    let end = quotes ? endOfTag(text, start.lastIndex) : -1;
    if (end === -1) {
      quotes = false;
      end = text.indexOf('>', start.lastIndex) + 1;
      if (end === 0) return;
    }
    start.lastIndex = end;
    yield { start: at.index, end, open: text.slice(at.index, end) };
  }
}

/** The elements of a name in page order, each up to the first closing tag after it, none inside another. */
export function* elements(html: string, names: string): Generator<HtmlElement> {
  const close = new RegExp(`</(?:${names})>`, 'gi');
  let inside = 0;
  for (const tag of tags(html, names)) {
    if (tag.start < inside) continue;
    close.lastIndex = tag.end;
    const end = close.exec(html);
    if (end === null) return; // and none for a later opening tag either
    inside = close.lastIndex;
    yield { start: tag.start, end: inside, open: tag.open, inner: html.slice(tag.end, end.index) };
  }
}

/** The page with each element of a name replaced. */
export function replaceElements(html: string, names: string, replacement: (element: HtmlElement) => string): string {
  return replaced(html, elements(html, names), replacement);
}

/** The page with each opening tag of a name replaced. */
export function replaceTags(html: string, names: string, replacement: (open: string) => string): string {
  return replaced(html, tags(html, names), ({ open }) => replacement(open));
}

function replaced<T extends { start: number; end: number }>(html: string, parts: Iterable<T>, replacement: (part: T) => string): string {
  let out = '';
  let from = 0;
  for (const part of parts) {
    out += html.slice(from, part.start) + replacement(part);
    from = part.end;
  }
  return out + html.slice(from);
}

/** Every opening tag of a name. */
export const openTags = (html: string, name: string): string[] => [...tags(html, name)].map(({ open }) => open);

/** The attributes of one tag, their names in lower case; the first of a repeated name counts, as in a browser. */
export function attributes(tag: string): Map<string, string> {
  const found = new Map<string, string>();
  // Each step takes at least one character, and no two of its parts can take the same one.
  const step = /[\s/]+|([^\s=/"'<>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?|[^]/y;
  step.lastIndex = /^<[^\s/>]*/.exec(tag)?.[0].length ?? 0;
  for (let part = step.exec(tag); part !== null; part = step.exec(tag)) {
    const name = part[1]?.toLowerCase();
    if (name !== undefined && !found.has(name)) found.set(name, part[2] ?? part[3] ?? part[4] ?? '');
  }
  return found;
}

/** Text with its tags taken out. It is text, not markup: what is left is never safe to put in a page as it is. */
export function withoutTags(html: string): string {
  let out = '';
  let from = 0;
  for (let at = html.indexOf('<'); at !== -1; at = html.indexOf('<', from)) {
    const end = html.indexOf('>', at + 2);
    if (end === -1) break;
    out += html.slice(from, at);
    from = end + 1;
  }
  return out + html.slice(from);
}

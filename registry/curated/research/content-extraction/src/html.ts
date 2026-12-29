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

/** An opening tag of one of the names (`ul|ol`). The boundary keeps `b` from matching `<body>`. */
const openTag = (names: string): RegExp => new RegExp(`<(?:${names})(?=[\\s/>])[^>]*>`, 'gi');

/** The elements of a name in page order, each up to the first closing tag after it, none inside another. */
export function* elements(html: string, names: string): Generator<HtmlElement> {
  const text = tagged(html);
  const open = openTag(names);
  const close = new RegExp(`</(?:${names})>`, 'gi');
  for (let at = open.exec(text); at !== null; at = open.exec(text)) {
    close.lastIndex = open.lastIndex;
    const end = close.exec(text);
    if (end === null) return; // and none for a later opening tag either
    yield { start: at.index, end: close.lastIndex, open: at[0], inner: text.slice(open.lastIndex, end.index) };
    open.lastIndex = close.lastIndex;
  }
}

/** The page with each element of a name replaced. */
export function replaceElements(html: string, names: string, replacement: (element: HtmlElement) => string): string {
  let out = '';
  let from = 0;
  for (const element of elements(html, names)) {
    out += html.slice(from, element.start) + replacement(element);
    from = element.end;
  }
  return out + html.slice(from);
}

/** The page with each single tag a pattern matches replaced. The pattern must end with `>`. */
export function replaceTags(html: string, tag: RegExp, replacement: string | ((tag: string) => string)): string {
  const text = tagged(html);
  return text.replace(tag, replacement as string) + html.slice(text.length);
}

/** Every opening tag of a name. */
export const openTags = (html: string, name: string): string[] => tagged(html).match(openTag(name)) ?? [];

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

/** Text with its tags taken out. */
export const withoutTags = (html: string): string => replaceTags(html, /<[^>]+>/g, '');

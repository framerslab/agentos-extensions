/** Reads uncompressed PDF text and document fields, in time linear in the file's length: see `html.ts` for why. */

/** The contents of the file's streams, in order. */
function* streams(pdf: string): Generator<string> {
  for (let at = pdf.indexOf('stream'); at !== -1; ) {
    const from = pdf.startsWith('\r\n', at + 6) ? at + 8 : pdf[at + 6] === '\n' ? at + 7 : -1;
    if (from === -1) { at = pdf.indexOf('stream', at + 6); continue; }
    // On a line of its own: the word can be part of the text a stream shows.
    const end = pdf.indexOf('\nendstream', from - 1);
    if (end === -1) return;
    yield pdf.slice(from, Math.max(from, end));
    at = pdf.indexOf('stream', end + 10);
  }
}

/** The strings a stream shows, by `(text) Tj` and `[(te) -20 (xt)] TJ`, in order. */
export function shownText(pdf: string): string[] {
  const shown: string[] = [];
  for (const content of streams(pdf)) {
    // After the last closing parenthesis no string begins, so an opening one there is blanked instead of searched from.
    const strings = content.lastIndexOf(')') + 1;
    const text = content.slice(0, strings) + content.slice(strings).replaceAll('(', ' ');
    let array: string[] | null = null;
    let ready: string | null = null;
    let after = 0;
    for (const token of text.matchAll(/\(([^)]*)\)|\[|\]|T[Jj]/g)) {
      const [whole, string] = token;
      if (string !== undefined) {
        if (array) array.push(string);
        else ready = string;
      } else if (whole === '[') {
        array = [];
        ready = null;
      } else if (whole === ']') {
        ready = array ? array.join('') : null;
        array = null;
      } else {
        // The operator shows the operand right before it.
        if (ready?.trim() && text.slice(after, token.index).trim() === '') shown.push(ready);
        ready = null;
      }
      after = token.index + whole.length;
    }
  }
  return shown;
}

/** A field of the document's information, such as `Title`. */
export function documentField(pdf: string, name: string): string | undefined {
  const label = `/${name}`;
  for (let at = pdf.indexOf(label); at !== -1; at = pdf.indexOf(label, at + label.length)) {
    let from = at + label.length;
    while (/\s/.test(pdf[from] ?? '')) from++;
    if (pdf[from] !== '(') continue;
    const end = pdf.indexOf(')', from);
    return end === -1 ? undefined : pdf.slice(from + 1, end);
  }
  return undefined;
}

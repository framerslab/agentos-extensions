/**
 * @fileoverview The route an unsubscribe link opens, as one function from a web `Request` to a `Response`, so a host
 * mounts it on any server on Node.js that speaks them (a Next.js route handler on the Node.js runtime, Hono, a Node
 * server through an adapter). The route reads the request with web APIs alone; the package it ships in loads Node's
 * modules. A GET shows a page that asks and changes nothing, since link scanners follow links. A POST suppresses at
 * once: a mailbox provider's one-click POST (RFC 8058 section 3.1) and the page's buttons alike, the token in the
 * address the only thing it depends on. A POST of the page's form that asks to turn a mail's own list back on lifts
 * that list alone, for the address the token names; `resumeList` does the same for a host's own route. The route holds
 * no transport, so an unsubscribe is never answered by a mail.
 */
import type { RecipientCapability } from './preferences/RecipientCapability.js';
import type { SuppressionStore } from './preferences/SuppressionStore.js';
import { ADDRESS_HASH, OPTIONAL_MAIL_SCOPE, categoryOfScope, escapeHtml, listOfScope, listScope, requireLine } from './unsubscribe.js';

/** What the route takes: the stores the service draws in and reads, and the page's words. */
export interface UnsubscribeHandlerOptions {
  /** The store the service's tokens were drawn in. */
  readonly tokens: RecipientCapability;
  /**
   * The suppression record the service reads before each send. Its `lift`, when it has one, turns a mail's own list
   * back on; over a store without it the page offers no way back on.
   */
  readonly suppressions: SuppressionStore;
  /** The sender's name, shown above the page's heading. */
  readonly productName?: string;
  /** The words a page names each category by, such as `{ 'weekly-summary': 'weekly summary' }`; the category with its hyphens and underscores as spaces when not given. */
  readonly categoryNames?: Readonly<Record<string, string>>;
  /** Where a person deletes their account: an https address or a path, linked on the page of a required mail's link. */
  readonly deleteAccountUrl?: string;
  /** The clock the day of each suppression is read from, in epoch milliseconds: `Date.now` unless given. */
  readonly now?: () => number;
  /** Writes the page in place of the route's own, given what the token found and what was done. */
  readonly render?: (view: UnsubscribeView) => string;
  /**
   * Whether the page may turn a mail's own list back on, given the list, such as `order:1042`: every list when not
   * given. A list it answers anything but `true` for is never offered, and a POST that asks to turn it back on lifts
   * nothing.
   */
  readonly resumable?: (list: string) => boolean;
}

/**
 * What a page shows. `category` is the category the link stops, or `null` for a required mail's link, which turns off
 * every optional mail, and for a mail's own list's link, which names its list in `list` and stops that list alone.
 * `ask` carries the token, so a page of the host's own can post it back; so does the answer for a list's link, with
 * `resumable` saying whether the page may turn the list back on, by posting the token with `action=resume`.
 */
export type UnsubscribeView =
  | {
      readonly state: 'ask';
      readonly category: string | null;
      readonly token: string;
      /** The mail's own list the link stops, only for a list's link. */
      readonly list?: string;
    }
  | {
      readonly state: 'done';
      readonly category: string | null;
      readonly all: boolean;
      /** The mail's own list the link stopped, only for a list's link. */
      readonly list?: string;
      /** Whether the page may turn the list back on, only for a list's link. */
      readonly resumable?: boolean;
      /** The link's token, only for a list's link. */
      readonly token?: string;
    }
  | {
      readonly state: 'resumed';
      /** Always `null`, as for every view of a list's link, so a page that reads `category` once `invalid` is set aside still reads one. */
      readonly category: null;
      /** The mail's own list the link turned back on. */
      readonly list: string;
      /** The link's token, so the page can offer the stop again. */
      readonly token: string;
    }
  | { readonly state: 'invalid' };

/** The stores `resumeList` reads and writes: the ones the service draws its tokens in and reads before each send. */
export interface ResumeListOptions {
  /** The store the link's token was drawn in. */
  readonly tokens: RecipientCapability;
  /** The suppression record the service reads before each send; it needs `lift`. */
  readonly suppressions: SuppressionStore;
}

/** What a token names, when it is an unsubscribe link's. */
interface Found {
  readonly addressHash: string;
  readonly scope: string;
  readonly category: string | null;
  /** The mail's own list, for a list's link; `null` for a category's or a required mail's. */
  readonly list: string | null;
}

/** The most bytes of a form the route reads; a longer body counts as a one-click POST. */
const MOST_FORM_BYTES = 4096;

/** Every answer: kept by no cache, sending no referrer, as the address carries the token, and kept out of search. */
const PRIVATE: Readonly<Record<string, string>> = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Robots-Tag': 'noindex',
};

/** A page's answer: HTML that loads nothing, runs nothing and posts only to its own origin. */
const PAGE_HEADERS: Readonly<Record<string, string>> = {
  ...PRIVATE,
  'Content-Type': 'text/html; charset=utf-8',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
};

/** The page's style: phone first, 16-pixel text, 44-pixel buttons, light and dark. */
const STYLE = [
  ':root{color-scheme:light dark}',
  'body{margin:0;font:16px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}',
  'main{max-width:32rem;margin:0 auto;padding:32px 16px}',
  '.from{margin:0 0 8px;font-size:14px}',
  'h1{font-size:22px;line-height:1.3;margin:0 0 16px}',
  'p{margin:0 0 16px}',
  'form{margin:0 0 12px}',
  'button{font:inherit;width:100%;min-height:44px;padding:10px 16px;border-radius:8px;border:1px solid currentColor;background:transparent;color:inherit;cursor:pointer}',
  'button.primary{background:#1a73e8;border-color:#1a73e8;color:#fff}',
  '.note{font-size:14px}',
].join('');

/** What still comes once optional mail is off, said on every page that turns mail off. */
const STILL_COMES =
  'Mail that is part of your account still comes when it is due: sign-in codes you ask for, receipts when you pay, replies to mail you write to us, and security and legal notices.';

/** What a list's link leaves as it was, said on its pages. */
const OTHER_MAIL = 'Only these emails stop: other mail to this address still comes.';

/** A link on the page, checked: an https address or a path that starts with one slash. */
function requireLink(value: unknown): string {
  if (typeof value === 'string' && !/[\s"'<>]/.test(value)) {
    if (value.startsWith('/') && !value.startsWith('//')) return value;
    try {
      if (new URL(value).protocol === 'https:') return value;
    } catch {
      // Refused below.
    }
  }
  throw new TypeError('The deleteAccountUrl was refused: give an https address or a path that starts with one slash');
}

/** The day of an epoch reading in UTC, `YYYY-MM-DD`. */
function dayOf(reading: number): string {
  return new Date(reading).toISOString().slice(0, 10);
}

/** The token an address carries in `t`, or the empty string. */
function tokenOf(request: Request): string {
  try {
    return new URL(request.url).searchParams.get('t') ?? '';
  } catch {
    return '';
  }
}

/**
 * What a token names when it is an unsubscribe link's: an address's hash with `OPTIONAL_MAIL_SCOPE`, a category's list
 * or a mail's own list. A token of any other scope, such as one a host drew for a purpose of its own in the same store,
 * finds nothing, so a link can only ever stop mail, and turn a mail's own list back on for its own address.
 */
async function found(tokens: RecipientCapability, token: string): Promise<Found | null> {
  if (token === '') return null;
  const grant = await tokens.find(token);
  if (grant === null || !ADDRESS_HASH.test(grant.recipient)) return null;
  if (grant.scope === OPTIONAL_MAIL_SCOPE) return { addressHash: grant.recipient, scope: grant.scope, category: null, list: null };
  const list = listOfScope(grant.scope);
  if (list !== null) return { addressHash: grant.recipient, scope: grant.scope, category: null, list };
  const category = categoryOfScope(grant.scope);
  return category === null ? null : { addressHash: grant.recipient, scope: grant.scope, category, list: null };
}

/**
 * The form of a POST the route can read, or `null` for a one-click POST or any body that is no form or is longer than
 * 4,096 bytes.
 */
async function formOf(request: Request): Promise<URLSearchParams | null> {
  const type = request.headers.get('content-type') ?? '';
  if (!/^application\/x-www-form-urlencoded\b/i.test(type) || request.body === null) return null;
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let form = '';
  let bytes = 0;
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    const chunk: Uint8Array = next.value;
    bytes += chunk.byteLength;
    if (bytes > MOST_FORM_BYTES) {
      await reader.cancel();
      return null;
    }
    form += decoder.decode(chunk, { stream: true });
  }
  form += decoder.decode();
  return new URLSearchParams(form);
}

/**
 * The page's choice from a form: `all` for every optional mail, `this` for the link's own list, and `null` for a
 * one-click POST or any form that names no choice.
 */
function choiceOf(form: URLSearchParams | null): 'this' | 'all' | null {
  const choice = form?.get('choice') ?? null;
  if (choice === null) return null;
  return choice === 'all' ? 'all' : 'this';
}

/**
 * Turns a mail's own list back on for the address a link's token names: when the token was drawn for that list (its
 * scope is `listScope(list)`), removes that list's record of the address through the store's `lift`, and nothing
 * else. A token that finds nothing (malformed, unknown, revoked or past its expiry), or that was drawn for any other
 * list, a category's and the list of all optional mail among them, lifts nothing. Nothing is mailed.
 *
 * @param options The store the token was drawn in, and the suppression record with its `lift`.
 * @param token The token, as the link carried it.
 * @param list The mail's own list to turn back on, such as `order:1042`.
 * @returns `true` when the token was drawn for that list: the list no longer holds the address, whether this call
 * removed it or it was not there. `false` when the token is refused.
 * Rejects with a `TypeError`, before any store is read, when the stores lack `find` or `lift` or the list does not fit
 * `listScope`; an error of a store passes through as it was thrown.
 */
export async function resumeList(options: ResumeListOptions, token: string, list: string): Promise<boolean> {
  if (typeof options !== 'object' || options === null) throw new TypeError('The resume options were refused: give them as an object');
  const { tokens, suppressions } = options;
  if (typeof tokens?.find !== 'function') throw new TypeError('The resume tokens were refused: give a store with find');
  const lift = suppressions?.lift;
  if (typeof lift !== 'function') throw new TypeError('The resume suppressions were refused: give a store with lift');
  const scope = listScope(list);
  if (typeof token !== 'string' || token === '') return false;
  const grant = await tokens.find(token);
  if (grant === null || grant.scope !== scope || !ADDRESS_HASH.test(grant.recipient)) return false;
  await lift.call(suppressions, scope, grant.recipient);
  return true;
}

/**
 * The route an unsubscribe link opens, as a function from a `Request` to a `Response`, mounted at the path of the
 * service's `pageUrl`:
 *
 * - GET and HEAD show a page that asks and change nothing, whatever the address's query names: for a category's link, a
 *   button that stops the category and one that turns off every optional mail; for a required mail's link, one button
 *   that turns off every optional mail, what still comes and why, and a link to delete the account when
 *   `deleteAccountUrl` is given; for a mail's own list's link, one button that stops that list. A token that finds
 *   nothing answers 404 with a page that says so.
 * - POST suppresses at once, with the reason `manual` on the day `now` reads: a one-click POST, or any POST that names
 *   no choice, writes the link's own list and answers a blank 200, never a redirect (RFC 8058 section 3.2); the page's
 *   buttons post `choice=this` or `choice=all` and get the page that says what was done. A required mail's link always
 *   writes `OPTIONAL_MAIL_SCOPE`. A mail's own list's link writes that list alone, whatever the form chooses, and the
 *   page after its button offers to turn the list back on when `resumable` lets it and the store has `lift`. A token
 *   that finds nothing writes nothing and gets the same blank 200, or the 404 page from a button.
 * - A POST whose form names `action=resume`, and neither the one-click marker nor a `choice`, turns a mail's own list
 *   back on: it lifts the list the token was drawn for, for the address the token names and nothing else, and answers
 *   the page that says so. A form that names a stop beside it is a stop. The form is read before the token is looked
 *   up, so a token revoked while the form arrives lifts nothing. A category's or a required mail's link, a token that
 *   finds nothing, a list `resumable` refuses and a store with no `lift` lift nothing and get the 404 page.
 * - Any other method answers 405.
 *
 * Every answer is kept by no cache and sends no referrer. Nothing is mailed, so no unsubscribe is ever confirmed by a
 * mail. An error of a store passes through as it was thrown, so the server answers 500 and a mailbox provider tries
 * again.
 *
 * @param options The stores and the page's words; each is checked here, and a `TypeError` names the first one at fault.
 */
export function createUnsubscribeHandler(options: UnsubscribeHandlerOptions): (request: Request) => Promise<Response> {
  if (typeof options !== 'object' || options === null) throw new TypeError('The unsubscribe route options were refused: give them as an object');
  const { tokens, suppressions } = options;
  if (typeof tokens?.find !== 'function') throw new TypeError('The unsubscribe route tokens were refused: give a store with find');
  if (typeof suppressions?.suppress !== 'function') throw new TypeError('The unsubscribe route suppressions were refused: give a store with suppress');
  const productName = options.productName === undefined ? undefined : requireLine('product name', options.productName, 120);
  // A map, so a category no name is given for, such as `constructor`, finds no name an object inherits.
  const names = new Map<string, string>();
  for (const [category, name] of Object.entries(options.categoryNames ?? {})) names.set(category, requireLine('category name', name, 120));
  const deleteAccountUrl = options.deleteAccountUrl === undefined ? undefined : requireLink(options.deleteAccountUrl);
  const now = options.now ?? Date.now;
  if (typeof now !== 'function') throw new TypeError('The unsubscribe route clock was refused: give a function or leave it out');
  const render = options.render;
  if (render !== undefined && typeof render !== 'function') throw new TypeError('The unsubscribe route render was refused: give a function or leave it out');
  const resumable = options.resumable;
  if (resumable !== undefined && typeof resumable !== 'function') {
    throw new TypeError('The unsubscribe route resumable was refused: give a function or leave it out');
  }

  /** The words a page names a category by. */
  const nameOf = (category: string): string => names.get(category) ?? category.replace(/[-_]+/g, ' ');

  /** Whether the page may turn a mail's own list back on: the host lets it, and the store can lift. */
  const mayResume = (list: string): boolean => typeof suppressions.lift === 'function' && (resumable === undefined || resumable(list) === true);

  /** A form that posts one field back to the link, with its button. */
  const buttonFor = (token: string, field: 'choice' | 'action', value: string, words: string, primary: boolean): string =>
    `<form method="post" action="?t=${escapeHtml(token)}"><input type="hidden" name="${field}" value="${value}"><button type="submit"${primary ? ' class="primary"' : ''}>${escapeHtml(words)}</button></form>`;

  /** The route's own page for a view. */
  const pageOf = (view: UnsubscribeView): string => {
    const parts: string[] = [];
    let title: string;
    if (view.state === 'invalid') {
      title = 'This link does not work';
      parts.push(`<h1>${title}</h1>`, '<p>Use the unsubscribe link at the foot of a newer mail.</p>');
    } else if (view.state === 'resumed') {
      title = 'These emails are on again';
      parts.push(
        `<h1>${title}</h1>`,
        '<p>You turned these emails back on for this address.</p>',
        buttonFor(view.token, 'choice', 'this', 'Unsubscribe from these emails', false),
      );
    } else if (view.state === 'done') {
      title = 'You are unsubscribed';
      if (view.list !== undefined) {
        parts.push(`<h1>${title}</h1>`, '<p>No more of these emails go to this address.</p>');
        if (view.resumable === true && view.token !== undefined) {
          parts.push(buttonFor(view.token, 'action', 'resume', 'Turn these emails back on', false));
        }
        parts.push(`<p class="note">${escapeHtml(OTHER_MAIL)}</p>`);
      } else {
        const what = view.all || view.category === null ? 'Every optional mail to this address is off.' : `No more ${escapeHtml(nameOf(view.category))} mail goes to this address.`;
        parts.push(`<h1>${title}</h1>`, `<p>${what}</p>`, `<p class="note">${escapeHtml(STILL_COMES)}</p>`);
      }
    } else {
      const token = view.token;
      const button = (choice: 'this' | 'all', words: string, primary: boolean): string => buttonFor(token, 'choice', choice, words, primary);
      if (view.list !== undefined) {
        title = 'Unsubscribe';
        parts.push(
          `<h1>${title}</h1>`,
          '<p>Stop these emails to this address?</p>',
          button('this', 'Unsubscribe from these emails', true),
          `<p class="note">${escapeHtml(OTHER_MAIL)}</p>`,
        );
      } else if (view.category === null) {
        title = 'Turn off optional mail';
        parts.push(
          `<h1>${title}</h1>`,
          `<p>${escapeHtml(STILL_COMES)}</p>`,
          '<p>Turn off every optional mail to this address?</p>',
          button('all', 'Turn off all optional mail', true),
        );
        if (deleteAccountUrl !== undefined) {
          parts.push(`<p class="note">To stop that mail too, <a href="${escapeHtml(deleteAccountUrl)}">delete your account</a>.</p>`);
        }
      } else {
        title = 'Unsubscribe';
        const name = escapeHtml(nameOf(view.category));
        parts.push(
          `<h1>${title}</h1>`,
          `<p>Stop ${name} mail to this address?</p>`,
          button('this', `Unsubscribe from ${nameOf(view.category)} mail`, true),
          button('all', 'Unsubscribe from all optional mail', false),
          `<p class="note">${escapeHtml(STILL_COMES)}</p>`,
        );
      }
    }
    const from = productName === undefined ? '' : `<p class="from">${escapeHtml(productName)}</p>`;
    return [
      '<!doctype html>',
      '<html lang="en"><head><meta charset="utf-8">',
      '<meta name="viewport" content="width=device-width, initial-scale=1">',
      '<meta name="robots" content="noindex">',
      `<title>${escapeHtml(title)}</title><style>${STYLE}</style></head>`,
      `<body><main>${from}${parts.join('')}</main></body></html>`,
    ].join('');
  };

  /** A page's answer, its body left out for HEAD. */
  const page = (view: UnsubscribeView, status: number, head: boolean): Response =>
    new Response(head ? null : render === undefined ? pageOf(view) : render(view), { status, headers: PAGE_HEADERS });

  /** The blank answer a one-click POST gets. */
  const blank = (): Response => new Response(null, { status: 200, headers: PRIVATE });

  return async (request: Request): Promise<Response> => {
    const method = request.method.toUpperCase();
    if (method !== 'GET' && method !== 'HEAD' && method !== 'POST') {
      return new Response(null, { status: 405, headers: { ...PRIVATE, Allow: 'GET, HEAD, POST' } });
    }
    const token = tokenOf(request);
    // A POST's form is read before its token is looked up, so a token revoked while the form arrives is refused.
    const form = method === 'POST' ? await formOf(request) : null;
    const link = await found(tokens, token);
    if (method !== 'POST') {
      if (link === null) return page({ state: 'invalid' }, 404, method === 'HEAD');
      const asked: UnsubscribeView =
        link.list === null ? { state: 'ask', category: link.category, token } : { state: 'ask', category: null, token, list: link.list };
      return page(asked, 200, method === 'HEAD');
    }
    // A form that also carries a stop, the one-click marker or a choice, is a stop: nothing turns mail back on.
    if (form !== null && form.get('action') === 'resume' && !form.has('List-Unsubscribe') && !form.has('choice')) {
      // Only a mail's own list comes back on, for the address its token names, and only where the page may offer it.
      const lift = suppressions.lift;
      if (link === null || link.list === null || typeof lift !== 'function' || !mayResume(link.list)) {
        return page({ state: 'invalid' }, 404, false);
      }
      await lift.call(suppressions, link.scope, link.addressHash);
      return page({ state: 'resumed', category: null, list: link.list, token }, 200, false);
    }
    const choice = choiceOf(form);
    if (link === null) return choice === null ? blank() : page({ state: 'invalid' }, 404, false);
    const day = dayOf(now());
    await suppressions.suppress(link.scope, link.addressHash, 'manual', day);
    if (link.list !== null) {
      // A mail's own list's link writes that list alone, whatever the form chooses.
      if (choice === null) return blank();
      return page({ state: 'done', category: null, all: false, list: link.list, resumable: mayResume(link.list), token }, 200, false);
    }
    const all = link.category === null || choice === 'all';
    if (all && link.scope !== OPTIONAL_MAIL_SCOPE) await suppressions.suppress(OPTIONAL_MAIL_SCOPE, link.addressHash, 'manual', day);
    return choice === null ? blank() : page({ state: 'done', category: link.category, all }, 200, false);
  };
}

/**
 * A mail of its own list, end to end: `sendEmail`'s `list` on a service configured with `unsubscribe` over the
 * suppression record and the recipient capabilities on a SQLite database through sql.js, sending through Resend's API on
 * the loopback stand-in and through SMTP with nodemailer's stream transport, and the link's route answering a mailbox
 * provider's one-click POST, the page's forms and a person's browser. Such a mail is held only by the do-not-contact
 * list, the provider's record of bounces and complaints and its own list; its link writes its own list alone, and the
 * same token turns that list, and nothing else, back on. Nothing leaves the machine.
 */
import { createHash, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSqlJsAdapter, type StorageAdapter } from '@framers/sql-storage-adapter';

const { sent } = vi.hoisted(() => ({ sent: [] as Array<{ message: string; recipients: string[] }> }));

vi.mock('nodemailer', async (importOriginal) => {
  const real = await importOriginal<typeof import('nodemailer')>();
  return {
    ...real,
    // The transport the service opens: nodemailer's stream transport, which composes each message and sends nothing.
    createTransport: () => {
      const transport = real.createTransport({ streamTransport: true, buffer: true, newline: 'unix' });
      const compose = transport.sendMail.bind(transport);
      return Object.assign(transport, {
        sendMail: async (mail: Parameters<typeof compose>[0]) => {
          const info = await compose(mail);
          sent.push({ message: String(info.message), recipients: info.envelope.to });
          return info;
        },
      });
    },
  };
});

import {
  DEFAULT_SUPPRESSION_SCOPE,
  DO_NOT_CONTACT_SCOPE,
  EmailService,
  EmailSuppressedError,
  OPTIONAL_MAIL_SCOPE,
  SqlRecipientCapability,
  SqlSuppressionStore,
  categoryScope,
  createUnsubscribeHandler,
  emailPreferencesDdl,
  listScope,
  resumeList,
  type UnsubscribeView,
} from '../src/index';
import { startResendStandIn, type ResendStandIn } from './stand-in';

/** The From of every service. */
const FROM = 'Example <hello@example.com>';

/** The page each link opens. */
const PAGE = 'https://example.com/email/unsubscribe';

/** The sender's postal address, as a product's legal pages would give it. */
const POSTAL = 'Example LLC, 1 Example Street, Example City, EX 00000';

/** The key the tokens are drawn under: 32 bytes. */
const KEY = Buffer.alloc(32, 7);

/** A link the service writes: the page with `t` and a 43-character token. */
const LINK = /^https:\/\/example\.com\/email\/unsubscribe\?t=[A-Za-z0-9_-]{43}$/;

/** A form's content type, as a mailbox provider's one-click POST and the page's forms send it. */
const FORM = { 'content-type': 'application/x-www-form-urlencoded' };

/** The reader every case mails unless it names another address. */
const READER = 'reader@example.com';

/** The updates of one order: mail of the order's own list. */
const ORDER = { to: READER, subject: 'Your order shipped', body: 'Plain words.', list: 'order:1042' };

/** The updates of another order: another list. */
const OTHER_ORDER = { ...ORDER, subject: 'Your other order shipped', list: 'order:1043' };

/** A weekly summary: optional mail of one category. */
const WEEKLY = { to: READER, subject: 'Your week', body: 'Plain words.', category: 'weekly-summary' };

/** A receipt: required mail. */
const RECEIPT = { to: READER, subject: 'Your receipt', body: 'Paid.', required: true };

/** How the record names an address by default: the SHA-256 of the address trimmed and lower-cased, in hex. */
function hashOf(address: string): string {
  return createHash('sha256').update(address.trim().toLowerCase()).digest('hex');
}

let db: StorageAdapter;
let prefix: string;
let tokens: SqlRecipientCapability;
let suppressions: SqlSuppressionStore;
let standIn: ResendStandIn;
let resend: EmailService;
let smtp: EmailService;
let handler: (request: Request) => Promise<Response>;

/** The unsubscribe configuration of every service, with `extra` over it. */
function unsubscribeOf(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { pageUrl: PAGE, mailto: 'unsubscribe@example.com', tokens, suppressions, key: KEY, postalAddress: POSTAL, ...extra };
}

beforeAll(async () => {
  db = createSqlJsAdapter();
  await db.open();
});

afterAll(async () => {
  await db.close();
});

beforeEach(async () => {
  sent.length = 0;
  prefix = `ul_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  await db.exec(emailPreferencesDdl(prefix));
  tokens = new SqlRecipientCapability(db, prefix);
  suppressions = new SqlSuppressionStore(db, prefix);
  standIn = await startResendStandIn();
  resend = new EmailService({
    resend: { apiKey: 're_test_not_a_real_key', baseUrl: standIn.url },
    from: FROM,
    unsubscribe: unsubscribeOf(),
  } as never);
  smtp = new EmailService({
    smtp: { host: 'smtp.example.com', user: 'hello@example.com', password: 'not-a-real-password' },
    from: FROM,
    unsubscribe: unsubscribeOf(),
  } as never);
  await resend.initialize();
  await smtp.initialize();
  handler = createUnsubscribeHandler({ tokens, suppressions, productName: 'Example' });
});

afterEach(async () => {
  await smtp.shutdown();
  await standIn.close();
});

/** The https link that the last mail through Resend's stand-in names first in its List-Unsubscribe. */
function lastLink(): string {
  const headers = (standIn.received[standIn.received.length - 1]?.body.headers ?? {}) as Record<string, string>;
  const match = /^<(https:[^>]+)>/.exec(headers['List-Unsubscribe'] ?? '');
  if (match === null) throw new Error('List-Unsubscribe names no https link');
  return match[1] as string;
}

/** The token a link carries. */
function tokenOf(link: string): string {
  return new URL(link).searchParams.get('t') ?? '';
}

/** A mailbox provider's one-click POST to a link (RFC 8058 section 3.1). */
function oneClick(link: string): Request {
  return new Request(link, { method: 'POST', headers: FORM, body: 'List-Unsubscribe=One-Click' });
}

/** A form a page posts to a link. */
function posted(link: string, form: string): Request {
  return new Request(link, { method: 'POST', headers: FORM, body: form });
}

/** What a promise rejects with, or `undefined` when it resolves. */
async function refusalOf(sending: Promise<unknown>): Promise<Error | undefined> {
  return sending.then(
    () => undefined,
    (error: unknown) => error as Error,
  );
}

/** The rows of one of the two tables under this case's prefix. */
async function rows(table: 'suppressions' | 'capabilities'): Promise<number> {
  const row = await db.get<{ n: unknown }>(`SELECT COUNT(*) AS n FROM ${prefix}_${table}`, []);
  return Number(row?.n ?? 0);
}

/** Every list the record holds an address on, sorted. */
async function listsHolding(address: string = READER): Promise<string[]> {
  const held = await db.all<{ scope: string }>(`SELECT scope FROM ${prefix}_suppressions WHERE address_hash = ?`, [hashOf(address)]);
  return held.map((row) => row.scope).sort();
}

/** Puts an address on a list, as its link, the provider's events or an operator would. */
function stop(scope: string, address: string = READER, reason: 'manual' | 'bounce' = 'manual'): Promise<boolean> {
  return suppressions.suppress(scope, hashOf(address), reason, '2026-12-01');
}

describe('a mail of its own list', () => {
  it('goes out while the address is off every optional mail, a category and another list, through both transports', async () => {
    await stop(OPTIONAL_MAIL_SCOPE);
    await stop(categoryScope('weekly-summary'));
    await stop(listScope('order:1043'));
    await resend.sendEmail(ORDER as never);
    await smtp.sendEmail(ORDER as never);
    expect(standIn.received).toHaveLength(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.recipients).toEqual([READER]);

    // It carries a link of its own and RFC 8058's two fields, as every mail does with unsubscribe on, and no mailto:
    // a request by mail names no list, so only the link and its one-click POST can stop this one.
    const link = lastLink();
    expect(link).toMatch(LINK);
    const headers = standIn.received[0]?.body.headers as Record<string, string>;
    expect(headers['List-Unsubscribe']).toBe(`<${link}>`);
    expect(headers['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
    expect(standIn.received[0]?.body.text).toBe(`Plain words.\n\nUnsubscribe: ${link}\n${POSTAL}\n`);
    expect(sent[0]?.message).toMatch(/^List-Unsubscribe-Post: List-Unsubscribe=One-Click$/m);
    expect(sent[0]?.message).not.toContain('mailto:');
    // The token names the address's hash and the mail's own list, and nothing else.
    expect(await tokens.find(tokenOf(link))).toEqual({ recipient: hashOf(READER), scope: listScope('order:1042') });

    // The general list is stopped indeed: it holds the category's mail.
    const held = await refusalOf(resend.sendEmail(WEEKLY as never));
    expect(held).toBeInstanceOf(EmailSuppressedError);
    expect((held as EmailSuppressedError).scope).toBe(OPTIONAL_MAIL_SCOPE);
  });

  it("is held by the do-not-contact list, the provider's record and its own list, before a token is drawn or anything is sent", async () => {
    const cases: Array<[string, string, 'manual' | 'bounce']> = [
      [DO_NOT_CONTACT_SCOPE, 'asked-never@example.com', 'manual'],
      [DEFAULT_SUPPRESSION_SCOPE, 'bounced@example.com', 'bounce'],
      [listScope('order:1042'), 'stopped@example.com', 'manual'],
    ];
    for (const [scope, address, reason] of cases) {
      await stop(scope, address, reason);
      for (const service of [resend, smtp]) {
        const refusal = await refusalOf(service.sendEmail({ ...ORDER, to: address } as never));
        expect(refusal).toBeInstanceOf(EmailSuppressedError);
        expect((refusal as EmailSuppressedError).scope).toBe(scope);
        expect(refusal?.message).not.toContain(address);
      }
    }
    expect(standIn.received).toHaveLength(0);
    expect(sent).toHaveLength(0);
    expect(await rows('capabilities')).toBe(0);
  });

  it('takes a category, required or commercial given as null or false beside its list', async () => {
    await resend.sendEmail({ ...ORDER, category: null, required: false, commercial: false } as never);
    expect(await tokens.find(tokenOf(lastLink()))).toEqual({ recipient: hashOf(READER), scope: listScope('order:1042') });
  });
});

describe("a list's link", () => {
  it('stops its list from a one-click POST, and holds no mail of another list, of a category or required mail', async () => {
    await resend.sendEmail(ORDER as never);
    const clicked = await handler(oneClick(lastLink()));
    expect(clicked.status).toBe(200);
    expect(await clicked.text()).toBe('');
    expect(await listsHolding()).toEqual([listScope('order:1042')]);

    for (const service of [resend, smtp]) {
      const refusal = await refusalOf(service.sendEmail(ORDER as never));
      expect(refusal).toBeInstanceOf(EmailSuppressedError);
      expect((refusal as EmailSuppressedError).scope).toBe(listScope('order:1042'));
    }
    await resend.sendEmail(OTHER_ORDER as never);
    await resend.sendEmail(WEEKLY as never);
    await resend.sendEmail(RECEIPT as never);
    expect(standIn.received).toHaveLength(4);
    expect(sent).toHaveLength(0);
    // A category's mail and required mail still offer the mailto beside their link.
    for (const received of standIn.received.slice(2)) {
      expect((received.body.headers as Record<string, string>)['List-Unsubscribe']).toMatch(/>, <mailto:unsubscribe@example\.com\?subject=unsubscribe>$/);
    }
  });

  it("writes its list alone from the page's button, and from a form that asks for every optional mail", async () => {
    await resend.sendEmail(ORDER as never);
    const done = await handler(posted(lastLink(), 'choice=this'));
    expect(done.status).toBe(200);
    expect(await done.text()).toContain('No more of these emails go to this address.');
    expect(await listsHolding()).toEqual([listScope('order:1042')]);

    await resend.sendEmail(OTHER_ORDER as never);
    const all = await handler(posted(lastLink(), 'choice=all'));
    expect(all.status).toBe(200);
    expect(await all.text()).toContain('No more of these emails go to this address.');
    expect(await listsHolding()).toEqual([listScope('order:1042'), listScope('order:1043')]);
    expect(await suppressions.isSuppressed(OPTIONAL_MAIL_SCOPE, hashOf(READER))).toBe(false);
    await resend.sendEmail(WEEKLY as never);
    expect(standIn.received).toHaveLength(3);
  });

  it('asks on a GET or a HEAD with one button that stops its list, and changes nothing', async () => {
    await resend.sendEmail(ORDER as never);
    const link = lastLink();
    const asked = await handler(new Request(link));
    expect(asked.status).toBe(200);
    expect(asked.headers.get('cache-control')).toBe('no-store');
    const page = await asked.text();
    expect(page).toContain('Stop these emails to this address?');
    expect(page).toContain('name="choice" value="this"');
    expect(page).not.toContain('value="all"');
    expect(page).not.toContain('value="resume"');
    const head = await handler(new Request(link, { method: 'HEAD' }));
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
    expect(await rows('suppressions')).toBe(0);
    await resend.sendEmail(ORDER as never);
    expect(standIn.received).toHaveLength(2);
  });

  it('changes nothing on a GET or a HEAD that names a choice or asks to turn its list back on', async () => {
    await resend.sendEmail(ORDER as never);
    const link = lastLink();
    expect((await handler(oneClick(link))).status).toBe(200);
    for (const query of ['&action=resume', '&choice=all', '&action=resume&choice=this']) {
      expect((await handler(new Request(`${link}${query}`))).status).toBe(200);
      expect((await handler(new Request(`${link}${query}`, { method: 'HEAD' }))).status).toBe(200);
    }
    expect(await listsHolding()).toEqual([listScope('order:1042')]);
  });
});

describe('turning a list back on', () => {
  it('lifts the list its token names for the address it names, and no other list or address', async () => {
    await resend.sendEmail(ORDER as never);
    const link = lastLink();
    await resend.sendEmail(OTHER_ORDER as never);
    const other = lastLink();
    await resend.sendEmail({ ...ORDER, to: 'other@example.com' } as never);
    const theirs = lastLink();
    for (const each of [link, other, theirs]) expect((await handler(oneClick(each))).status).toBe(200);
    expect(await listsHolding()).toEqual([listScope('order:1042'), listScope('order:1043')]);
    expect(await listsHolding('other@example.com')).toEqual([listScope('order:1042')]);

    const resumed = await handler(posted(link, 'action=resume'));
    expect(resumed.status).toBe(200);
    expect(resumed.headers.get('cache-control')).toBe('no-store');
    expect(await resumed.text()).toContain('These emails are on again');
    expect(await listsHolding()).toEqual([listScope('order:1043')]);
    expect(await listsHolding('other@example.com')).toEqual([listScope('order:1042')]);

    await resend.sendEmail(ORDER as never);
    expect(standIn.received).toHaveLength(4);
    const refusal = await refusalOf(resend.sendEmail(OTHER_ORDER as never));
    expect((refusal as EmailSuppressedError).scope).toBe(listScope('order:1043'));
  });

  it('offers it in the answer to a stop, and offers the stop again in the answer to it', async () => {
    await resend.sendEmail(ORDER as never);
    const link = lastLink();
    const done = await (await handler(posted(link, 'choice=this'))).text();
    expect(done).toContain('name="action" value="resume"');
    expect(done).toContain('Turn these emails back on');
    const resumed = await (await handler(posted(link, 'action=resume'))).text();
    expect(resumed).toContain('name="choice" value="this"');
    // It says what the person changed, and promises no delivery that another list could still hold.
    expect(resumed).toContain('You turned these emails back on for this address.');
    expect(resumed).not.toContain('They come to this address again');
    expect(await listsHolding()).toEqual([]);
    expect((await handler(posted(link, 'choice=this'))).status).toBe(200);
    expect(await listsHolding()).toEqual([listScope('order:1042')]);
  });

  it('through resumeList, lifts the list it names with a token drawn for that list, and refuses a token drawn for another', async () => {
    await resend.sendEmail(ORDER as never);
    const token = tokenOf(lastLink());
    await resend.sendEmail(OTHER_ORDER as never);
    const otherToken = tokenOf(lastLink());
    await resend.sendEmail(WEEKLY as never);
    const weeklyToken = tokenOf(lastLink());
    await stop(listScope('order:1042'));
    await stop(listScope('order:1043'));
    await stop(categoryScope('weekly-summary'));
    const stores = { tokens, suppressions };
    const allThree = [categoryScope('weekly-summary'), listScope('order:1042'), listScope('order:1043')].sort();

    expect(await resumeList(stores, otherToken, 'order:1042')).toBe(false);
    expect(await resumeList(stores, weeklyToken, 'order:1042')).toBe(false);
    expect(await resumeList(stores, weeklyToken, 'weekly-summary')).toBe(false);
    expect(await resumeList(stores, 'A'.repeat(43), 'order:1042')).toBe(false);
    expect(await resumeList(stores, 'not a token', 'order:1042')).toBe(false);
    expect(await listsHolding()).toEqual(allThree);

    expect(await resumeList(stores, token, 'order:1042')).toBe(true);
    const left = [categoryScope('weekly-summary'), listScope('order:1043')].sort();
    expect(await listsHolding()).toEqual(left);
    // A list already on stays on, and the token still proves it.
    expect(await resumeList(stores, token, 'order:1042')).toBe(true);
    expect(await listsHolding()).toEqual(left);
  });

  it('is never done by a form that also carries a stop, which stops the list', async () => {
    await resend.sendEmail(ORDER as never);
    const link = lastLink();
    expect((await handler(oneClick(link))).status).toBe(200);

    const clicked = await handler(posted(link, 'List-Unsubscribe=One-Click&action=resume'));
    expect(clicked.status).toBe(200);
    expect(await clicked.text()).toBe('');
    expect(await listsHolding()).toEqual([listScope('order:1042')]);

    for (const form of ['choice=this&action=resume', 'action=resume&choice=all']) {
      const chosen = await handler(posted(link, form));
      expect(chosen.status).toBe(200);
      expect(await chosen.text()).toContain('No more of these emails go to this address.');
      expect(await listsHolding()).toEqual([listScope('order:1042')]);
    }
  });

  it('refuses a token revoked while its form is still arriving, and lifts nothing', async () => {
    await resend.sendEmail(ORDER as never);
    const link = lastLink();
    expect((await handler(oneClick(link))).status).toBe(200);
    let arrive: (text: string) => void = () => undefined;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        arrive = (text) => {
          controller.enqueue(new TextEncoder().encode(text));
          controller.close();
        };
      },
    });
    const answering = handler(new Request(link, { method: 'POST', headers: FORM, body, duplex: 'half' } as RequestInit));
    // Whatever the route reads before the form has arrived, it has read by now.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await tokens.revoke(hashOf(READER))).toBe(1);
    arrive('action=resume');
    const answer = await answering;
    expect(answer.status).toBe(404);
    expect(await answer.text()).toContain('This link does not work');
    expect(await listsHolding()).toEqual([listScope('order:1042')]);
  });

  it("is refused through the route for a category's or a required mail's link and for a token that finds nothing, which lift nothing", async () => {
    await resend.sendEmail(WEEKLY as never);
    const weekly = lastLink();
    await resend.sendEmail(RECEIPT as never);
    const receipt = lastLink();
    expect((await handler(posted(weekly, 'choice=this'))).status).toBe(200);
    expect((await handler(oneClick(receipt))).status).toBe(200);
    const stopped = [OPTIONAL_MAIL_SCOPE, categoryScope('weekly-summary')].sort();
    expect(await listsHolding()).toEqual(stopped);

    for (const link of [weekly, receipt, `${PAGE}?t=${'A'.repeat(43)}`, PAGE]) {
      const refused = await handler(posted(link, 'action=resume'));
      expect(refused.status).toBe(404);
      expect(await refused.text()).toContain('This link does not work');
    }
    expect(await listsHolding()).toEqual(stopped);
  });

  it('is offered and done only for the lists the host lets the page turn back on', async () => {
    const route = createUnsubscribeHandler({ tokens, suppressions, resumable: (list: string) => list.startsWith('order:') });
    await resend.sendEmail({ ...ORDER, list: 'codes' } as never);
    const codes = lastLink();
    await resend.sendEmail(ORDER as never);
    const order = lastLink();

    const codesDone = await (await route(posted(codes, 'choice=this'))).text();
    expect(codesDone).toContain('No more of these emails go to this address.');
    expect(codesDone).not.toContain('value="resume"');
    expect((await route(posted(codes, 'action=resume'))).status).toBe(404);
    expect(await listsHolding()).toEqual([listScope('codes')]);

    expect(await (await route(posted(order, 'choice=this'))).text()).toContain('name="action" value="resume"');
    expect((await route(posted(order, 'action=resume'))).status).toBe(200);
    expect(await listsHolding()).toEqual([listScope('codes')]);
  });

  it('is neither offered nor done over a suppression store with no lift', async () => {
    const plain = {
      isSuppressed: (scope: string, addressHash: string) => suppressions.isSuppressed(scope, addressHash),
      suppress: (scope: string, addressHash: string, reason: 'manual', day: string) => suppressions.suppress(scope, addressHash, reason, day),
    };
    const route = createUnsubscribeHandler({ tokens, suppressions: plain });
    await resend.sendEmail(ORDER as never);
    const link = lastLink();
    expect(await (await route(posted(link, 'choice=this'))).text()).not.toContain('value="resume"');
    expect((await route(posted(link, 'action=resume'))).status).toBe(404);
    await expect(resumeList({ tokens, suppressions: plain }, tokenOf(link), 'order:1042')).rejects.toThrow(TypeError);
    expect(await listsHolding()).toEqual([listScope('order:1042')]);
  });

  it("gives a page of the host's own each view of a list's link, and a category's link the views it gave before", async () => {
    const views: UnsubscribeView[] = [];
    const route = createUnsubscribeHandler({
      tokens,
      suppressions,
      render: (view: UnsubscribeView) => {
        views.push(view);
        return '<p>Host page</p>';
      },
    });
    await resend.sendEmail(ORDER as never);
    const link = lastLink();
    const token = tokenOf(link);
    expect(await (await route(new Request(link))).text()).toBe('<p>Host page</p>');
    await route(posted(link, 'choice=this'));
    await route(posted(link, 'action=resume'));
    expect(views).toStrictEqual([
      { state: 'ask', category: null, token, list: 'order:1042' },
      { state: 'done', category: null, all: false, list: 'order:1042', resumable: true, token },
      { state: 'resumed', category: null, list: 'order:1042', token },
    ]);
    // Every view but `invalid` carries `category`, so a page that reads it once it has set `invalid` aside still reads it.
    for (const view of views) expect(view.state === 'invalid' ? null : view.category).toBeNull();

    views.length = 0;
    await resend.sendEmail(WEEKLY as never);
    const weekly = lastLink();
    await route(new Request(weekly));
    await route(posted(weekly, 'choice=this'));
    expect(views).toStrictEqual([
      { state: 'ask', category: 'weekly-summary', token: tokenOf(weekly) },
      { state: 'done', category: 'weekly-summary', all: false },
    ]);
  });
});

describe('a send the list refuses', () => {
  it.each([
    ['a list beside a category', { ...ORDER, category: 'weekly-summary' }],
    ['a list on required mail', { ...ORDER, required: true }],
    ['a list on commercial mail', { ...ORDER, commercial: true }],
    ['an empty list', { ...ORDER, list: '' }],
    ['a list with a space', { ...ORDER, list: 'order 1042' }],
    ['a list that starts with a colon', { ...ORDER, list: ':1042' }],
    ['a list past 128 characters', { ...ORDER, list: `o${'r'.repeat(128)}` }],
    ['a list with a character past US-ASCII', { ...ORDER, list: 'order:1042\u00e9' }],
    ['a list that is not text', { ...ORDER, list: 1042 }],
  ])('refuses %s with a TypeError, before any list is read or anything is drawn or sent', async (_case, mail) => {
    const reads: string[] = [];
    const watched = {
      isSuppressed: async (scope: string, addressHash: string) => {
        reads.push(scope);
        return suppressions.isSuppressed(scope, addressHash);
      },
      suppress: (scope: string, addressHash: string, reason: 'manual', day: string) => suppressions.suppress(scope, addressHash, reason, day),
    };
    const service = new EmailService({
      resend: { apiKey: 're_test_not_a_real_key', baseUrl: standIn.url },
      from: FROM,
      unsubscribe: unsubscribeOf({ suppressions: watched }),
    } as never);
    await service.initialize();
    const refusal = await refusalOf(service.sendEmail(mail as never));
    expect(refusal).toBeInstanceOf(TypeError);
    expect(reads).toHaveLength(0);
    expect(standIn.received).toHaveLength(0);
    expect(await rows('capabilities')).toBe(0);
  });

  it('refuses a list on a service with no unsubscribe configuration', async () => {
    const service = new EmailService({ resend: { apiKey: 're_test_not_a_real_key', baseUrl: standIn.url }, from: FROM });
    await service.initialize();
    const refusal = await refusalOf(service.sendEmail(ORDER as never));
    expect(refusal).toBeInstanceOf(Error);
    expect(refusal?.message).toContain('list');
    expect(standIn.received).toHaveLength(0);
  });

  it('names a list by listScope, which refuses a list that does not fit', () => {
    expect(listScope('order:1042')).toBe('list:order:1042');
    expect(listScope('Ticket.7_A-1')).toBe('list:Ticket.7_A-1');
    expect(listScope('thread:abc')).toBe('list:thread:abc');
    expect(listScope(`o${'r'.repeat(127)}`)).toBe(`list:o${'r'.repeat(127)}`);
    for (const wrong of ['', ' order', 'order 1042', ':order', '-order', `o${'r'.repeat(128)}`, 'order\n1042', 1042, null, undefined]) {
      expect(() => listScope(wrong as string)).toThrow(TypeError);
    }
  });
});

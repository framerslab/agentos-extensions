/**
 * @file client.ts
 * @description The client for a stock media API: one request a read, answers checked before they are passed on, and no
 * request while the API has asked for a wait. It asks that API alone, and never a photo library.
 *
 * @module @framers/agentos-ext-stock-media/client
 */

import { httpsOf, isRecord, readItem, textOf, type StockItem, type StockKind, type StockLink } from './item.js';

const MINUTE = 60_000;
const TIMEOUT = 10_000;
/** The questions whose waits are kept. Past it the one that ends soonest goes. */
const MOST_WAITS = 1000;

/** Where the API is and the key it takes. Neither has a default. */
export interface StockSettings {
  url?: string;
  key?: string;
}

/** A source's name and the words and link to show beside results from it. */
export interface StockNotice extends StockLink {
  source: string;
}

/** How one source answered. */
export interface StockSourceReport {
  id: string;
  /** `fresh` or `stale` when it answered, `failed` or `off` when it did not. */
  state: string;
  /** Why it did not, or why its answer is an older one, such as `limited`, `budget` or `timeout`. */
  reason?: string;
  /** When the source is asked again. */
  retryAt?: string;
}

/** A search. */
export interface StockQuery {
  query: string;
  kind?: StockKind;
  orientation?: 'landscape' | 'portrait' | 'square';
  size?: 'small' | 'medium' | 'large';
  minSeconds?: number;
  maxSeconds?: number;
  /** The sources to search, by the API's names. All of its usual ones when left out. */
  sources?: string[];
  /** The rows of each source on a page. */
  perSource?: 5 | 10 | 20 | 40;
  page?: number;
  /**
   * Leave out items whose credit goes in the credits of a programme, for a caller that shows each item with its credit
   * beside it. They are counted in the `note`, and a partial page left with nothing is a failure.
   */
  besideOnly?: boolean;
}

/** One page of a search. */
export interface StockPage {
  query: string;
  kind: StockKind;
  page: number;
  /** There once a source has more. */
  nextPage?: number;
  /** True only when every source answered and every row could be read. */
  complete: boolean;
  items: StockItem[];
  /** Words to show beside the results. */
  notices: StockNotice[];
  sources: StockSourceReport[];
  /** What to know of a page that is empty, partial or shorter than the answer. */
  note?: string;
}

/** Which item to read. */
export interface StockItemRef {
  source: string;
  kind: StockKind;
  id: string;
}

/** One item as it was read. */
export interface StockItemAnswer {
  item: StockItem;
  notices: StockNotice[];
  /** `fresh`, or `stale` for an older answer. */
  state: string;
}

/** A read with no answer to give. Its message names no address and no key, so it can be shown and logged. */
export class StockError extends Error {
  /**
   * @param code The API's own code, or one of `NOT_CONFIGURED`, `NO_ANSWER`, `BAD_ANSWER`, `INCOMPLETE` and
   * `NEEDS_SAVED_COPY`.
   * @param message What happened, in words for the agent.
   * @param retryAt When to ask again.
   * @param sources How each source answered, when the API said.
   */
  constructor(readonly code: string, message: string, readonly retryAt?: string, readonly sources: StockSourceReport[] = []) {
    super(message);
    this.name = 'StockError';
  }
}

/**
 * A failed read as a tool's result. Anything but a {@link StockError} is named by its class alone, since its message
 * could quote the request.
 *
 * @param what What failed, in the tool's words.
 * @param error What was thrown.
 */
export function failureOf(what: string, error: unknown): { success: false; error: string; details?: Record<string, unknown> } {
  if (!(error instanceof StockError)) return { success: false, error: `${what}: ${error instanceof Error ? error.name : 'unknown error'}.` };
  const { code, message, retryAt, sources } = error;
  return { success: false, error: `${what}: ${message}`, details: { code, ...(retryAt && { retryAt }), sources } };
}

/** The API's base with no slash at its end, or nothing for an address the key must not go to. */
function baseOf(address: string): string | undefined {
  if (!URL.canParse(address)) return undefined;
  const url = new URL(address);
  const local = url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  // An empty query or fragment is no `search` or `hash`, but its mark stays in the address, and a route would follow it.
  if ((url.protocol !== 'https:' && !local) || url.username || url.password || /[?#]/.test(url.href)) return undefined;
  return url.href.replace(/\/+$/, '');
}

function listOf(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

function reportsOf(value: unknown): StockSourceReport[] {
  return listOf(value).flatMap(row => {
    const id = textOf(row.id);
    const reason = textOf(row.reason);
    const retryAt = textOf(row.retryAt);
    return id ? [{ id, state: textOf(row.state) ?? 'failed', ...(reason && { reason }), ...(retryAt && { retryAt }) }] : [];
  });
}

function noticesOf(value: unknown): StockNotice[] {
  return listOf(value).flatMap(row => {
    const source = textOf(row.source);
    const text = textOf(row.text);
    const url = httpsOf(row.url);
    return source && text && url ? [{ source, text, url }] : [];
  });
}

/** Names the sources that gave no answer, with their reasons, as a sentence that starts with a space. */
function silent(sources: StockSourceReport[]): string {
  const names = sources.filter(({ state }) => state !== 'fresh' && state !== 'stale').map(({ id, state, reason, retryAt }) =>
    `${id} (${reason ?? state}${retryAt ? `, again after ${retryAt}` : ''})`);
  return names.length ? ` No answer from: ${names.join(', ')}.` : '';
}

/** A time the API gave, when it is a date to come. */
function timeOf(value: number | string | undefined, now: number): number | undefined {
  const time = new Date(value ?? '').getTime();
  return time > now ? time : undefined;
}

/** When to ask again: the time in the answer, else the one in its header, else in a minute. A header of 0 is now. */
function retryTime(error: Record<string, unknown>, header: string | null, now: number): number {
  const asked = header && /^\d+$/.test(header) ? now + Number(header) * 1000 : header ?? undefined;
  return timeOf(textOf(error.retryAt), now) ?? timeOf(asked, now) ?? (asked === now ? now : now + MINUTE);
}

/** A time before which a read is answered with the same failure and not sent. */
interface Wait {
  until: number;
  error: StockError;
}

/** The wait that ends later, so that a late answer never shortens one that is under way. */
function longer(held: Wait | undefined, wait: Wait): Wait {
  return held && held.until > wait.until ? held : wait;
}

/** Reads a stock media API. Every failure is a {@link StockError}, and never an empty page. */
export class StockClient {
  /** True once both the address and the key are set, whether or not they are right. */
  readonly configured: boolean;
  /** The wait of every read, kept apart so that no number of questions' own waits can push it out. */
  private every?: Wait;
  /** The waits of single reads, by their paths. */
  private readonly waits = new Map<string, Wait>();

  /** @param settings The API's address and key. */
  constructor(private readonly settings: StockSettings) {
    this.configured = Boolean(settings.url && settings.key);
  }

  /**
   * Searches the API's sources.
   *
   * @param ask The words and the filters.
   * @returns A page of items that may be shown as they are. An empty one means nothing matched, unless its `note` says
   * that items were left out.
   * @throws StockError when the search failed, also when a source gave no answer and the others had nothing.
   */
  async search(ask: StockQuery): Promise<StockPage> {
    const { kind = 'photo', page = 1, perSource = 5, sources: wanted, orientation, size, minSeconds, maxSeconds, besideOnly } = ask;
    const query = String(ask.query ?? '').trim();
    const filters = { q: query, kind, orientation, size, minSeconds, maxSeconds, sources: wanted?.join(',') || undefined, perSource, page };
    const params = new URLSearchParams();
    for (const [name, value] of Object.entries(filters)) {
      if (value !== undefined && value !== null) params.set(name, String(value));
    }
    const path = `/search?${params}`;
    // A wait that comes of leaving items out holds only the searches that leave them out.
    const questions = besideOnly ? [path, `${path} besideOnly`] : [path];
    const data = await this.read(path, questions);
    if (data.kind !== kind || !Array.isArray(data.items)) throw new StockError('BAD_ANSWER', 'The stock API gave an answer that cannot be read.');

    const now = Date.now();
    const sources = reportsOf(data.sources);
    const items: StockItem[] = [];
    let unsaved = 0;
    let unread = 0;
    let programme = 0;
    for (const row of data.items) {
      const item = readItem(row, now);
      if (item?.kind === kind && besideOnly && item.use?.creditWhere === 'programme') programme++;
      else if (item?.kind === kind) items.push(item);
      else if (isRecord(row) && row.mustSave === true) unsaved++;
      else unread++;
    }
    const complete = data.complete === true && !unread;
    const failed = `${silent(sources)}${unread ? ` ${unread} of the items could not be read.` : ''}`;
    if (!items.length && !complete) {
      const times = sources.filter(({ state }) => state === 'failed').map(({ retryAt }) => timeOf(retryAt, now) ?? 0);
      const until = Math.min(...times);
      const message = `The search did not finish.${failed}`;
      // Had it kept the items it left out, the page would not have been empty.
      if (times.length && until) throw this.wait(questions[programme ? 1 : 0], questions, 'INCOMPLETE', message, until, sources);
      // A source that gave no time, such as one that was slow, may answer at once, unless a wait another read was
      // given meanwhile holds the question.
      const retryAt = this.holding(questions)?.error.retryAt;
      throw new StockError('INCOMPLETE', retryAt ? `${message} Ask again after ${retryAt}.` : message, retryAt, sources);
    }

    const note = [
      !items.length && !unsaved && !programme && 'Nothing matched.',
      unsaved && `${unsaved} left out: they may only be shown from a saved copy.`,
      programme && `${programme} left out: their credit goes in the credits of a programme.`,
      !complete && `This list is partial.${failed}`,
    ].filter(Boolean).join(' ');
    return {
      query, kind, page,
      ...(listOf(data.sources).some(source => source.nextPage) && { nextPage: page + 1 }),
      complete, items, notices: noticesOf(data.notices), sources,
      ...(note && { note }),
    };
  }

  /**
   * Reads one item.
   *
   * @param ref The item's source, kind and id.
   * @returns The item, which may be shown as it is.
   * @throws StockError when the API has no such item, gives another, or gave no answer, and when the item may only be
   * shown from a saved copy.
   */
  async item({ source, kind, id }: StockItemRef): Promise<StockItemAnswer> {
    const parts = [source, kind, id];
    // A dot segment survives encoding, and fetch would resolve it to another address of the API.
    if (parts.some(part => !textOf(part) || part === '.' || part === '..')) {
      throw new StockError('INVALID_REQUEST', 'An item is read by its source, kind and id.');
    }
    const data = await this.read(`/items/${parts.map(encodeURIComponent).join('/')}`);
    if (isRecord(data.item) && data.item.mustSave === true) {
      throw new StockError('NEEDS_SAVED_COPY', 'This item may only be shown from a saved copy, and this extension saves none.');
    }
    const item = readItem(data.item, Date.now());
    if (!item || item.source !== source || item.kind !== kind || item.id !== id) {
      throw new StockError('BAD_ANSWER', 'The stock API gave an answer that cannot be read.');
    }
    return { item, notices: noticesOf(data.notices), state: textOf(data.state) ?? 'fresh' };
  }

  /**
   * Sends one read, unless the API has asked for a wait that is not over, and gives the answer's data.
   *
   * @param path The route and its query.
   * @param questions The questions whose waits hold this read: the path, and for a search that leaves items out, that
   * search's own.
   */
  private async read(path: string, questions = [path]): Promise<Record<string, unknown>> {
    const { url, key } = this.settings;
    if (!url || !key) {
      const missing = [!url && 'STOCK_API_URL', !key && 'STOCK_API_KEY'].filter(Boolean).join(' and ');
      throw new StockError('NOT_CONFIGURED', `The stock API is not configured: set ${missing}.`);
    }
    const base = baseOf(url);
    if (!base) {
      throw new StockError('NOT_CONFIGURED', 'STOCK_API_URL must be an https address with no name, password, query or fragment in it.');
    }
    const holding = this.holding(questions);
    if (holding) throw holding.error;

    let response: Response;
    try {
      // A redirect would carry the key to another address.
      response = await fetch(base + path, {
        headers: { 'X-API-Key': key, Accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT),
      });
    } catch {
      // The cause can quote the request, key included, so it goes no further.
      throw this.wait(undefined, questions, 'NO_ANSWER', 'The stock API did not answer.', Date.now() + MINUTE);
    }
    // A gateway's page is no JSON, and its Retry-After counts all the same.
    const body: unknown = await response.json().catch(() => undefined);
    const answer = isRecord(body) ? body : {};
    if (response.ok && answer.success === true && isRecord(answer.data)) return answer.data;

    const error = isRecord(answer.error) ? answer.error : {};
    const code = textOf(error.code);
    const { status } = response;
    const until = retryTime(error, response.headers.get('Retry-After'), Date.now());
    if (!code || response.ok) throw this.wait(undefined, questions, 'NO_ANSWER', 'The stock API did not answer.', until);
    if (status === 401 || status === 403) throw this.wait(undefined, questions, code, 'The stock API refused the key in STOCK_API_KEY.', until);
    if (status === 429) throw this.wait(undefined, questions, code, 'The stock API has had too many requests with this key.', until);
    if (status === 404) {
      throw new StockError(code, code === 'ITEM_NOT_FOUND' ? 'The stock API has no such item.' : 'STOCK_API_URL is not the base address of a stock API.');
    }
    if (status < 500) {
      const field = textOf(error.field);
      throw new StockError(code, `The stock API refused the request${field ? ` for its ${field}` : ''}.`);
    }
    const sources = reportsOf(error.sources);
    throw this.wait(path, questions, code, `The stock API could not answer.${silent(sources)}`, until, sources);
  }

  /** Of the waits that hold a read of these questions, the one that ends last, since its time is the one that frees it. */
  private holding(questions: string[]): Wait | undefined {
    const now = Date.now();
    let held: Wait | undefined;
    for (const wait of [this.every, ...questions.map(question => this.waits.get(question))]) {
      if (wait && wait.until > now) held = longer(held, wait);
    }
    return held;
  }

  /**
   * Holds one question, or every read with the key when none is given, and gives the failure to answer a read of these
   * questions with until then. That is the failure of the wait on them that ends last, since another read of the same
   * question may have been told to wait longer while this one was on its way, so the time it names is the one the
   * client keeps to. A time that has come holds nothing.
   */
  private wait(
    question: string | undefined, questions: string[], code: string, message: string, until: number, sources?: StockSourceReport[],
  ): StockError {
    const retryAt = new Date(until).toISOString();
    const error = new StockError(code, `${message} Ask again after ${retryAt}.`, retryAt, sources);
    if (question === undefined) {
      this.every = longer(this.every, { until, error });
    } else {
      this.waits.set(question, longer(this.waits.get(question), { until, error }));
      if (this.waits.size > MOST_WAITS) {
        const [[soonest]] = [...this.waits].sort(([, a], [, b]) => a.until - b.until);
        this.waits.delete(soonest);
      }
    }
    return (this.holding(questions) ?? { error }).error;
  }
}

const clients = new Map<string, StockClient>();

/**
 * The client for an API and key, one for the whole process. A host builds a pack for each agent it runs, and a wait
 * the API asked one of them for holds for them all.
 *
 * @param settings The API's address and key.
 */
export function stockClient({ url, key }: StockSettings): StockClient {
  const address = url?.trim();
  // One address can be written in more than one way. One that is refused stays as it is, to be named as wrong.
  const settings = { url: (address && baseOf(address)) ?? address, key: key?.trim() };
  const id = JSON.stringify([settings.url, settings.key]);
  const client = clients.get(id) ?? new StockClient(settings);
  clients.set(id, client);
  return client;
}

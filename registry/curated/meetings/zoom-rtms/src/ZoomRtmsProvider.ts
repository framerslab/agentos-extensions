/**
 * AgentOS's meeting-provider interface for Zoom through Realtime Media Streams. No participant joins the meeting and no
 * chat is read: the provider declares so, and a host writes its notice and its stop path from the declaration. A run is
 * registered with the media worker, then started at Zoom with its owner's token; Zoom confirms with a webhook, which
 * the host's route hands to `handleWebhook`, which hands it to the worker; the worker reports the run's life to the
 * host's events route, and forwards Zoom's own start and stop there under the run's token, where `verifyEvent` asks for
 * Zoom's signature as well.
 *
 * @module
 */
import {
  DispatchRefusedError,
  NoCapacityError,
  MemoryDurableInbox,
  type IDurableInbox,
  type InboxEntry,
  workerTokenMatches,
  type DispatchInput,
  type DispatchResult,
  type IMeetingBotProvider,
  type MeetingBotCapabilities,
  type MeetingLeaveReason,
  type MeetingPlatform,
  type MeetingRunRecord,
  type NormalizedMeetingEvent,
  type ProviderCommand,
  type ProviderEventContext,
  type ProviderParseResult,
  type ProviderUsage,
  type ProviderVerificationResult,
} from '@framers/agentos/io/channels/meetings';
import { ZoomApi, ZoomApiError } from './api.js';
import { checkZoomEligibility, refusalOfStart, type ZoomEligibility } from './eligibility.js';
import { parseZoomJoinUrl } from './links.js';
import { OWN_REVOCATION_KEEP_MS, ownRevocationBehind, zoomOwnRevocations, type StandingRevocation, type ZoomOwnRevocation, type ZoomRevocation } from './ownRevocations.js';
import { ZoomCommandAnswer, ZoomReportPost, ZoomRunStatus, ZoomWebhookAnswer, zoomReportEventId, type ZoomStartRun } from './protocol.js';
import { ZoomNotConnectedError, type ZoomTokenKeeper } from './tokens.js';
import { STREAM_REVOKED, ZOOM_SIGNATURE_HEADER, ZOOM_TIMESTAMP_HEADER, ZOOM_WEBHOOK_MAX_BYTES, answerUrlValidation, eventsOfWebhook, headerOf, readZoomWebhook, verifyZoomWebhook, verifyFreshZoomWebhook, zoomDeliveryId, type HeaderBag, type ZoomWebhook } from './webhook.js';

/** A webhook delivery kept in the durable inbox until it is acted on: its headers, its raw body, and the connections it may concern. */
export interface ZoomInboxValue {
  headers: Record<string, string>;
  rawBody: string;
  /** On a deauthorization. When each was made is kept beside it, since a connection may be gone by the time the event is judged. */
  connections?: Array<{ ownerRef: string; generation: string; createdAt?: number }>;
  /**
   * On the entry of a deletion, which the provider keeps in the place of the webhook that asked for it: the run whose stream
   * Zoom revoked, as the media worker named it, and the time in milliseconds from which the host's `onRevoked` is asked.
   */
  revoked?: { runId: string; after: number };
  /** On the record of a revocation of our own, which is no webhook: its headers and body are empty. */
  ownRevocation?: ZoomOwnRevocation;
}

/**
 * The fields beside a line of `info`, and nothing of a person's: what Zoom answered to a revocation of our own, and whose
 * doing an `app_deauthorized` was that came near one, with Zoom's time of it less that of the revocation's start.
 */
export type ZoomRtmsLogFields =
  | { state: 'revocation'; outcome: ZoomRevocation['outcome']; status?: number }
  | { state: 'own_revocation' | 'removal_after_own'; ms: number };

/** Where the provider's lines go. A host that gives `warn` alone gets the warnings and no other line. */
export interface ZoomRtmsLogger {
  warn(message: string): void;
  info?(message: string, fields?: ZoomRtmsLogFields): void;
}

/** What the provider needs: the Zoom app's client id and webhook secret, the media worker's address, token and id, the token keeper, the API client, and the host's hooks (a run lookup, deauthorization, a revocation, the durable inbox, connection binding, usage recording). */
export interface ZoomRtmsProviderOptions {
  /** Persisted by the host before a stream can start, retained after credential removal. */
  bindConnection?: (runId: string, generation: string) => Promise<void>;
  recordUsage?: (runId: string, usage: import('@framers/agentos/io/channels/meetings').SupplierUsage) => Promise<void>;
  inbox?: IDurableInbox<ZoomInboxValue>;
  clock?: () => number;
  /** The Zoom app's client id, which a start names. */
  clientId: string;
  /** The app's webhook secret token. */
  webhookSecret: string;
  /** The media worker's base address, and the credential it accepts from this provider. */
  workerUrl: string;
  workerToken: string;
  workerId: string;
  /** The owners' connections to Zoom. */
  tokens: ZoomTokenKeeper;
  api?: ZoomApi;
  /** The run a command names. A host passes its manager's `getRun`; without it, a leave the worker could not close is not stopped at Zoom. */
  runOf?: (runId: string) => Promise<MeetingRunRecord | undefined>;
  /**
   * A person removed the app in Zoom. Resolves only after active and historical associated content has been purged.
   * Credentials remain until then. It is not called for a disconnect of our own, which Zoom answers with the same event:
   * what a host deletes with a disconnect, it deletes where it calls the keeper's `disconnect`.
   */
  onDeauthorized?: (input: { zoomUserId: string; connections: Array<{ ownerRef: string; generation: string }> }) => Promise<void>;
  /**
   * Deletes what a run took, whatever the run keeps: Zoom's webhook says that it revoked the run's stream. The manager's
   * `purgeRun` does this, and returns at once for a run that is purged. It is asked for every run the media worker knows,
   * also when the run's own report told the manager, since the worker cannot see whether anything was deleted on it: an
   * AgentOS that does not read `data.revoked` (0.24.16 and before) lets a run sent with `onParticipantStop: 'leave'` keep
   * what it took, and drops a stop of a run that is over. A run the worker holds has half a minute first, in which its
   * reports reach the manager. It resolves only once the run is deleted. One that rejects, or has not ended after five
   * minutes, is asked again after a pause of its own, also after a restart of this process or of the worker, and no other
   * webhook waits for it. Without it, a warning line names a run of which the host had taken no report that said so, and
   * what the run took stays.
   */
  onRevoked?: (input: { runId: string }) => Promise<void>;
  /**
   * The identity a run's start names to the media worker. Default `bot`. It does not set the identity the worker
   * publishes under: the worker joins the run's room with the publish token alone, and LiveKit reads a participant's
   * identity from its token (https://docs.livekit.io/frontends/reference/tokens-grants.md), so the speaker texts arrive
   * under the identity the publish token names: `bot` when AgentOS's `MeetingRoom` mints it with its default.
   */
  botIdentity?: string;
  fetchImpl?: typeof fetch;
  /**
   * Where the provider's lines go: warnings, each a run's id with a reason of the provider's own and never a word of a
   * meeting, and, where the logger has `info`, what became of a revocation of our own, with no id at all.
   */
  logger?: ZoomRtmsLogger;
}

/** The pause after a failed attempt at the inbox: one second, doubled after each further failure up to {@link INBOX_RETRY_MAX_MS}. */
const INBOX_RETRY_BASE_MS = 1_000;
/** The longest pause between two attempts at the inbox: a stream event waiting behind a failure is time-sensitive, as a run waits two minutes for its stream. */
const INBOX_RETRY_MAX_MS = 30_000;

/** How long the reports of a run the media worker holds have before the host's `onRevoked` is asked for it: they reach the manager first, which then tells its handlers that the platform asked. */
const REPORTS_FIRST_MS = 30_000;
/** How long the host's `onRevoked` may be at work on one deletion before that counts as failed, and is asked for again beside it. */
const DELETION_WAIT_MS = 300_000;

/** The pause after this many failed attempts in a row. */
function pauseAfter(failures: number): number {
  return Math.min(INBOX_RETRY_BASE_MS * 2 ** Math.min(failures - 1, 16), INBOX_RETRY_MAX_MS);
}

/** A delivery that may be taken later: it and every delivery after it wait for the next attempt. Its message names no word of a meeting. */
class InboxPending extends Error {
  name = 'InboxPending';
}

/** An error's class alone: the message of an error the provider did not make may carry anything. */
function nameOf(error: unknown): string {
  return error instanceof Error ? error.name : 'unknown';
}

/** Whether an answer of the media worker refuses a delivery for good: a 4xx other than 408 and 429, which a later attempt cannot change. */
function refusedForGood(status: number): boolean {
  return status >= 400 && status < 500 && status !== 408 && status !== 429;
}

/** When the grant ended: the earlier of the event's two times, the one Zoom sent it at and the one it names. */
function endedAtOf(webhook: Extract<ZoomWebhook, { kind: 'app_deauthorized' }>): number {
  return Math.min(webhook.at, Date.parse(webhook.payload.deauthorization_time));
}

/**
 * The same end on the provider's own clock: when the delivery was accepted, less the time from that end to the delivery,
 * which Zoom's own times tell (https://developers.zoom.us/docs/api/webhooks/, "Delivery latency"). So neither a delivery
 * Zoom had to repeat nor a clock of its own moves it. The end is the one {@link endedAtOf} gives, the earlier of the
 * event's two times: an event dated after the removal it names tells of a grant that ended at the removal.
 */
function endedHereOf(webhook: Extract<ZoomWebhook, { kind: 'app_deauthorized' }>, entry: InboxEntry<ZoomInboxValue>): number {
  const sentAt = Number(headerOf(entry.value.headers, ZOOM_TIMESTAMP_HEADER)) * 1_000;
  return entry.acceptedAt - (sentAt - endedAtOf(webhook));
}

/** A body's text. */
function textOf(body: string | Buffer): string {
  return typeof body === 'string' ? body : body.toString('utf8');
}

/** Whether a parsed body is one of Zoom's webhooks (it names an `event`) and not a worker's report (which names `type: 'report'`). */
function isZoomBody(json: unknown): boolean {
  return typeof json === 'object' && json !== null && typeof (json as { event?: unknown }).event === 'string' && (json as { type?: unknown }).type === undefined;
}

/**
 * AgentOS's meeting provider for Zoom through Realtime Media Streams. No participant joins the meeting: the provider checks
 * who may start a stream, registers the run with the media worker, starts and stops the stream through Zoom's API with the
 * owner's token, relays the manager's commands, and authenticates the worker's reports and Zoom's webhooks.
 */
export class ZoomRtmsProvider implements IMeetingBotProvider {
  readonly name = 'zoom-rtms';
  readonly platforms: readonly MeetingPlatform[] = ['zoom'];
  readonly capabilities: MeetingBotCapabilities = {
    joinsAsParticipant: false,
    postsChat: false,
    readsChat: false,
    audioPath: 'media_stream',
    recordsAudio: false,
    transcribes: false,
    keeps: 'nothing',
    stopPath: 'link',
  };
  readonly api: ZoomApi;
  private readonly fetch: typeof fetch;
  private readonly inbox: IDurableInbox<ZoomInboxValue>;
  private drainingInbox: Promise<void> | undefined;
  private readonly inboxTimer: ReturnType<typeof setInterval>;
  /** Failed attempts at the inbox since its last full drain, and the time before which the timer and a new delivery do not try again. */
  private inboxFailures = 0;
  private inboxRetryAt = 0;
  /** The deletions asked of the host's `onRevoked` and not finished, by their entries in the inbox: whether a call is at work, the failed attempts, and the time before which it is not asked again. */
  private readonly undeleted = new Map<string, { atWork: boolean; failures: number; retryAt: number }>();

  constructor(private readonly options: ZoomRtmsProviderOptions) {
    this.api = options.api ?? new ZoomApi({ fetchImpl: options.fetchImpl });
    this.fetch = options.fetchImpl ?? globalThis.fetch;
    this.inbox = options.inbox ?? new MemoryDurableInbox<ZoomInboxValue>();
    options.tokens.recordRevocations(zoomOwnRevocations(this.inbox, { clock: options.clock, logger: options.logger }));
    this.inboxTimer = setInterval(() => this.drainSoon(), INBOX_RETRY_BASE_MS);
    this.inboxTimer.unref?.();
  }

  checkJoinUrl(url: string): { ok: true; platform: MeetingPlatform } | { ok: false; message: string } {
    const link = parseZoomJoinUrl(url);
    return link.ok ? { ok: true, platform: 'zoom' } : { ok: false, message: link.message };
  }

  /** A report needs the run's own token; one of Zoom's bodies needs Zoom's signature as well. */
  verifyEvent(ctx: ProviderEventContext, run: MeetingRunRecord | undefined): ProviderVerificationResult {
    const authorization = headerOf(ctx.headers, 'authorization');
    if (authorization === undefined || !authorization.startsWith('Bearer ')) return { valid: false, error: 'no bearer token' };
    if (run?.dispatch?.workerTokenHash === undefined) return { valid: false, error: 'the run has no dispatch record' };
    if (!workerTokenMatches(authorization.slice(7), run.dispatch.workerTokenHash)) return { valid: false, error: 'token mismatch' };
    const text = textOf(ctx.body);
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      return { valid: false, error: 'not json' };
    }
    if (isZoomBody(json) && !verifyZoomWebhook({ secretToken: this.options.webhookSecret, headers: ctx.headers, rawBody: text })) {
      return { valid: false, error: "Zoom's signature did not verify" };
    }
    return { valid: true };
  }

  parseEvent(ctx: ProviderEventContext): ProviderParseResult {
    const text = textOf(ctx.body);
    const json: unknown = JSON.parse(text);
    if (isZoomBody(json)) {
      if (ctx.runId === undefined) throw new Error('a forwarded webhook names its run in the address');
      const webhook = readZoomWebhook(text);
      return { events: eventsOfWebhook(ctx.runId, webhook), rawData: { kind: webhook.kind } };
    }
    const post = ZoomReportPost.parse(json);
    const event: NormalizedMeetingEvent = { eventId: zoomReportEventId(post.runId, post.seq, post.event), runId: post.runId, type: post.event, at: post.at };
    // the report's schema admits the channel's leave reasons and the worker's own words alone, so its data is the event's as it stands
    if (post.data !== undefined) event.data = post.data;
    return { events: [event], rawData: { seq: post.seq, event: post.event } };
  }

  private worker(path: string, init: { method: string; body?: unknown }): Promise<Response> {
    return this.fetch(`${this.options.workerUrl}${path}`, {
      method: init.method,
      headers: { authorization: `Bearer ${this.options.workerToken}`, 'content-type': 'application/json' },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      redirect: 'error',
    });
  }

  /** Runs a call with the owner's token; a token Zoom refuses is refreshed once and the call made again. */
  private async withToken<T>(ownerRef: string, call: (token: string) => Promise<T>): Promise<T> {
    const token = await this.options.tokens.accessToken(ownerRef);
    try {
      return await call(token);
    } catch (error) {
      if (!(error instanceof ZoomApiError) || error.status !== 401) throw error;
      return call(await this.options.tokens.accessToken(ownerRef, true));
    }
  }

  /** The person's place in the meeting, before a host reserves anything for the run. */
  async eligibility(ownerRef: string, meetingUrl: string): Promise<ZoomEligibility | { ok: false; reason: 'not_connected' | 'bad_link' }> {
    const link = parseZoomJoinUrl(meetingUrl);
    if (!link.ok) return { ok: false, reason: 'bad_link' };
    try {
      const connection = await this.options.tokens.connectionOf(ownerRef);
      if (connection === undefined || connection.closing) return { ok: false, reason: 'not_connected' };
      return await this.withToken(ownerRef, (token) => checkZoomEligibility(this.api, token, link.link.meetingNumber));
    } catch (error) {
      if (error instanceof ZoomNotConnectedError) return { ok: false, reason: 'not_connected' };
      if (error instanceof ZoomApiError && error.status === 401) return { ok: false, reason: 'not_connected' };
      throw error;
    }
  }

  async dispatch(input: DispatchInput): Promise<DispatchResult> {
    const runId = input.run.runId;
    const owner = input.run.ownerRef;
    const link = parseZoomJoinUrl(input.run.meetingUrl);
    const zero = { streamSeconds: 0, captureSeconds: 0, final: true };
    if (!link.ok) {
      await this.options.recordUsage?.(runId, zero);
      throw new DispatchRefusedError('permission_denied', 'not_found');
    }
    let registered = false;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await this.options.tokens.accessToken(owner, attempt === 1);
        return await this.options.tokens.store.withRefreshLease(owner, async (store) => {
          const connection = await store.get(owner);
          if (connection === undefined || connection.closing) throw new ZoomNotConnectedError(owner, 'none');
          await this.options.bindConnection?.(runId, connection.generation);
          const start: ZoomStartRun = {
            runId, connectionGeneration: connection.generation, connectionCreatedAt: connection.createdAt,
            runGeneration: zoomDeliveryId(input.workerToken),
            requestedAt: input.run.dispatchedAt ?? input.run.joinAt,
            meetingNumber: link.link.meetingNumber, zoomUserId: connection.zoomUserId,
            livekit: { url: input.room.url, token: input.room.publishToken, identity: this.options.botIdentity ?? 'bot' },
            workerToken: input.workerToken, reportUrl: input.reportUrl, totalMs: input.run.limits.totalMs,
          };
          const accepted = await this.worker('/runs', { method: 'POST', body: start });
          if (accepted.status === 409) {
            const answer = await accepted.json() as { error?: string };
            if (answer.error === 'no slot') throw new NoCapacityError();
            throw new Error('run registration fenced');
          }
          if (accepted.status !== 201) throw new Error(`the media worker refused the run: ${accepted.status}`);
          registered = true;
          await this.api.setRtmsStatus(connection.accessToken, link.link.meetingNumber, 'start', {
            clientId: this.options.clientId, participantUserId: connection.zoomUserId,
          });
          return { workerId: this.options.workerId, providerRunRef: runId };
        });
      } catch (error) {
        // Release the lease before refreshing or recovering a stop.
        if (attempt === 0 && error instanceof ZoomApiError && error.status === 401) continue;
        if (registered) {
          // withdrawn, not killed: the worker posts no end of this attempt, which the manager retries or ends with its reason
          await this.closeRun(runId, { name: 'withdraw' });
          await this.deleteRun({ runId });
        } else if (error instanceof NoCapacityError || error instanceof ZoomNotConnectedError) {
          await this.options.recordUsage?.(runId, zero);
        }
        if (error instanceof ZoomNotConnectedError) throw new DispatchRefusedError('permission_denied', 'not_connected');
        if (error instanceof ZoomApiError) {
          const refusal = refusalOfStart(error);
          if (refusal !== undefined) throw new DispatchRefusedError(refusal === 'no_credits' ? 'no_capacity' : 'permission_denied', refusal);
        }
        throw error;
      }
    }
    throw new Error('start retry exhausted');
  }

  async command(runId: string, command: ProviderCommand): Promise<void> {
    if (command.name === 'postChat') return;
    if (command.name === 'leave' || command.name === 'kill') {
      await this.closeRun(runId, command.name === 'leave' ? { name: 'leave', reason: command.reason } : { name: 'kill' });
      return;
    }
    const response = await this.worker(`/runs/${encodeURIComponent(runId)}/command`, { method: 'POST', body: { name: command.name } });
    if (!response.ok) throw new Error('capture command unconfirmed');
  }

  /**
   * Ends a run at the worker and proves its stream closed: by the worker's own close request, or, when the worker could
   * not close it, does not know the run or cannot be reached, by Zoom's REST stop and the worker's acknowledgement of it.
   */
  private async closeRun(runId: string, body: { name: 'leave' | 'kill' | 'withdraw'; reason?: MeetingLeaveReason }): Promise<void> {
    let response: Response | undefined;
    try {
      response = await this.worker(`/runs/${encodeURIComponent(runId)}/command`, { method: 'POST', body });
    } catch {
      // an unreachable worker is answered by the stop through Zoom's API below
    }
    if (response?.ok) {
      const answer = ZoomCommandAnswer.parse(await response.json());
      if (answer.supplierUsage !== undefined) await this.options.recordUsage?.(runId, answer.supplierUsage);
      if (answer.closed) return;
    }
    // Missing workers, failed close responses and network faults all need an authoritative REST stop.
    await this.stopAtZoom(runId);
    const confirmed = await this.worker(`/runs/${encodeURIComponent(runId)}/command`, {
      method: 'POST', body: { name: 'confirmClosed', reason: body.name === 'leave' ? body.reason : 'stopped_by_owner' },
    });
    if (!confirmed.ok) throw new Error('closure acknowledgement pending');
    const answer = ZoomCommandAnswer.parse(await confirmed.json());
    if (answer.supplierUsage !== undefined) await this.options.recordUsage?.(runId, answer.supplierUsage);
    if (!answer.closed) throw new Error('closure acknowledgement pending');
  }

  private async stopAtZoom(runId: string): Promise<void> {
    const run = await this.options.runOf?.(runId);
    if (run === undefined) throw new Error('stop recovery run unavailable');
    const link = parseZoomJoinUrl(run.meetingUrl);
    if (!link.ok) throw new Error('stop recovery meeting unavailable');
    const connection = await this.options.tokens.connectionOf(run.ownerRef);
    if (connection === undefined || (run.providerConnectionRef !== undefined && connection.generation !== run.providerConnectionRef)) {
      throw new Error('stop recovery connection unavailable');
    }
    try {
      await this.withToken(run.ownerRef, (token) => this.api.setRtmsStatus(token, link.link.meetingNumber, 'stop', {
        clientId: this.options.clientId, participantUserId: connection.zoomUserId,
      }));
    } catch (error) {
      // Only these documented endpoint codes prove no stream remains. Other 4xx and all network faults retry.
      if (error instanceof ZoomApiError &&
          ((error.status === 400 && error.code === 13277) || (error.status === 404 && error.code === 3001))) return;
      throw error;
    }
  }

  async deleteRun(input: { runId: string }): Promise<{ deleted: boolean }> {
    const response = await this.worker(`/runs/${encodeURIComponent(input.runId)}`, { method: 'DELETE' });
    if (!response.ok && response.status !== 404) throw new Error('stream closure pending');
    return { deleted: true }; // pending content-free reports remain until acknowledged
  }

  async usage(input: { runIds?: string[] }): Promise<ProviderUsage[]> {
    const response = await this.worker('/runs', { method: 'GET' });
    if (!response.ok) throw new Error(`the media worker's runs are unavailable: ${response.status}`);
    const statuses = ZoomRunStatus.array().parse(await response.json());
    for (const status of statuses) {
      if (status.state === 'ending') {
        // A run whose closure cannot be proved yet stays ending and is tried again on the next pass: it holds back no
        // other run's answer, which the host's reconciliation and dispatch recovery read.
        try {
          await this.command(status.runId, { name: 'kill' });
        } catch (error) {
          this.options.logger?.warn(`[ZoomRtmsProvider] closure of ${status.runId} pending: ${error instanceof Error ? error.message : 'unknown error'}`);
        }
      }
      if (status.supplierUsage !== undefined) await this.options.recordUsage?.(status.runId, status.supplierUsage);
    }
    const byId = new Map(statuses.map((status) => [status.runId, status]));
    const ids = input.runIds ?? [...byId.keys()];
    return ids.map((runId) => {
      const status = byId.get(runId);
      return { runId, alive: status !== undefined && status.state !== 'ended', seconds: status?.seconds ?? 0,
        ...(status?.supplierUsage === undefined ? {} : { supplierUsage: status.supplierUsage }) };
    });
  }

  /** Stops the retry timer when the hosting process closes this provider. Pending rows remain durable. */
  close(): void { clearInterval(this.inboxTimer); }

  /**
   * Ordered durable work. A delivery the media worker refuses for good is dropped with a line and the next one is taken;
   * any other failure leaves the current delivery and every one after it pending, writes one line, and sets the pause
   * before the timer or a new delivery tries again: one second, doubled after each further failure, up to thirty seconds. A
   * call of this method itself does not wait for the pause. A deletion asked of the host's `onRevoked` is not waited for:
   * it has an entry of its own, pending until the hook resolves, and as long a pause of its own after one that fails.
   *
   * An `app_deauthorized` is held against the records of our own revocations that stand before it, each written before Zoom
   * was asked: one that answers such a record is no removal by a person. A record is let go once it is two hours old and a
   * drain has passed every entry.
   */
  drainInbox(): Promise<void> {
    if (this.drainingInbox !== undefined) return this.drainingInbox;
    this.drainingInbox = this.deliverInbox().then(() => {
      this.inboxFailures = 0;
      this.inboxRetryAt = 0;
    }, (error: unknown) => {
      this.inboxFailures += 1;
      const pause = pauseAfter(this.inboxFailures);
      // measured on the clock of the timer that keeps it, never the `clock` option, which a test may hold still
      this.inboxRetryAt = Date.now() + pause;
      const why = error instanceof InboxPending ? error.message : `the inbox failed (${nameOf(error)})`;
      this.options.logger?.warn(`[ZoomRtmsProvider] webhook deliveries pending: ${why}; next attempt in ${pause} ms`);
      throw error;
    }).finally(() => { this.drainingInbox = undefined; });
    return this.drainingInbox;
  }

  /** Drains the inbox unless a drain is running or the pause after a failed one has not run out. */
  private drainSoon(): void {
    if (this.drainingInbox !== undefined || Date.now() < this.inboxRetryAt) return;
    void this.drainInbox().catch(() => undefined); // the drain writes the failure's line and sets the pause
  }

  private async deliverInbox(): Promise<void> {
    // read before the entries: a record of ours is let go by its age then
    const readAt = (this.options.clock ?? Date.now)();
    const pending = await this.inbox.pending();
    // the host's deletions first: they need nothing of the worker, so a delivery it cannot take holds back none of them
    for (const entry of pending) if (entry.value.revoked !== undefined) await this.askDeletion(entry.id, entry.value.revoked);
    // our own revocations, as far as the walk has come: an event answers one that stands before it, and no other
    const standing: StandingRevocation[] = [];
    for (const entry of pending) {
      if (entry.value.revoked !== undefined) continue;
      if (entry.value.ownRevocation !== undefined) {
        standing.push({ id: entry.id, record: entry.value.ownRevocation });
        continue;
      }
      let webhook: ZoomWebhook;
      try {
        webhook = readZoomWebhook(entry.value.rawBody);
      } catch {
        // it was read when it was accepted: what cannot be read now never will be, and it holds back no other delivery
        this.options.logger?.warn(`[ZoomRtmsProvider] webhook delivery ${entry.id.slice(0, 12)} cannot be read; it is dropped`);
        await this.inbox.acknowledge(entry.id);
        continue;
      }
      if (webhook.kind === 'app_deauthorized') {
        try {
          await this.grantEnded(webhook, entry, standing);
        } catch (error) {
          throw error instanceof InboxPending ? error : new InboxPending(`a removal of the app failed (${nameOf(error)})`);
        }
      } else {
        const answer = await this.handOver(entry, webhook);
        if (answer?.revokedRun !== undefined) await this.oweDeletion(entry, answer.revokedRun, answer);
      }
      await this.inbox.acknowledge(entry.id);
    }
    // every delivery that could answer a record as old as that came before this walk began, and the walk has passed it
    for (const { id, record } of standing) if (readAt - record.startedAt > OWN_REVOCATION_KEEP_MS) await this.inbox.acknowledge(id);
  }

  /**
   * Keeps the deletion of a run whose stream Zoom revoked as an entry of its own in the inbox, with the run's id, in the
   * place of the webhook that asked for it: the worker, which named the run, drops what it knows of it in time, and may
   * start without its state folder. Without the host's hook nothing is kept: a line says that what the run took stays,
   * unless the run's reports tell the host, as those of a run the worker holds do, or the host had taken the one that did.
   */
  private async oweDeletion(entry: InboxEntry<ZoomInboxValue>, runId: string, answer: Pick<ZoomWebhookAnswer, 'matched' | 'told'>): Promise<void> {
    if (this.options.onRevoked === undefined) {
      if (!answer.matched && answer.told !== true) this.sayUndeleted(runId);
      return;
    }
    const id = `${entry.id}:revoked`;
    const revoked = { runId, after: answer.matched ? Date.now() + REPORTS_FIRST_MS : 0 };
    const kept = await this.inbox.accept({ id, acceptedAt: entry.acceptedAt, value: { ...entry.value, revoked } });
    if (kept) await this.askDeletion(id, revoked);
  }

  /** Says that nothing deletes what a run took whose stream Zoom revoked: the host gave no `onRevoked`. */
  private sayUndeleted(runId: string): void {
    this.options.logger?.warn(`[ZoomRtmsProvider] Zoom revoked the stream of run ${runId} and the media worker holds the run no more: with no onRevoked, what the run took is not deleted`);
  }

  /**
   * Asks the host for a deletion it owes, unless its time has not come or a call for it is at work. The call is not waited
   * for: the deliveries after it go on, since a run waits two minutes for its stream's start. A deletion kept by a provider
   * that had the hook ends with the line above on one that has none.
   */
  private async askDeletion(id: string, revoked: NonNullable<ZoomInboxValue['revoked']>): Promise<void> {
    if (this.options.onRevoked === undefined) {
      this.sayUndeleted(revoked.runId);
      await this.inbox.acknowledge(id);
      return;
    }
    const held = this.undeleted.get(id);
    if (held?.atWork === true || Date.now() < (held?.retryAt ?? revoked.after)) return;
    void this.deleteRevoked(id, revoked.runId, this.options.onRevoked);
  }

  /**
   * One call of the host's hook for a deletion, whose entry goes once the hook resolves. One that rejects, or that has not
   * ended in {@link DELETION_WAIT_MS}, is asked for again after a pause, with a line. A call given up on that resolves
   * later ends the deletion too.
   */
  private async deleteRevoked(id: string, runId: string, onRevoked: NonNullable<ZoomRtmsProviderOptions['onRevoked']>): Promise<void> {
    const deletion = { atWork: true, failures: this.undeleted.get(id)?.failures ?? 0, retryAt: 0 };
    this.undeleted.set(id, deletion);
    const failed = (why: string): void => {
      // a later call has taken this one's place, or has ended the deletion
      if (this.undeleted.get(id) !== deletion || !deletion.atWork) return;
      deletion.atWork = false;
      deletion.failures += 1;
      const pause = pauseAfter(deletion.failures);
      deletion.retryAt = Date.now() + pause;
      this.options.logger?.warn(`[ZoomRtmsProvider] the deletion of run ${runId}, whose stream Zoom revoked, ${why}; next attempt in ${pause} ms`);
    };
    const waited = setTimeout(() => failed(`has not ended in ${DELETION_WAIT_MS} ms`), DELETION_WAIT_MS);
    waited.unref?.();
    try {
      await onRevoked({ runId });
      await this.inbox.acknowledge(id);
      this.undeleted.delete(id);
    } catch (error) {
      failed(`failed (${nameOf(error)})`);
    } finally {
      clearTimeout(waited);
    }
  }

  /**
   * A grant ended: by a revocation of our own, for which the host is asked to delete nothing, or by a person who removed the
   * app. Every token made from that grant ended with it, so after our own the other connections of that Zoom user go too.
   * One that a disconnect of ours is taking down is left to that disconnect, which may hold its lease while it waits for
   * Zoom, and one made since we asked is left alone, as it may be of a newer grant.
   */
  private async grantEnded(
    webhook: Extract<ZoomWebhook, { kind: 'app_deauthorized' }>,
    entry: InboxEntry<ZoomInboxValue>,
    standing: readonly StandingRevocation[],
  ): Promise<void> {
    const zoomUserId = webhook.payload.user_id;
    const connections = entry.value.connections ?? [];
    const end = { zoomUserId, endedAt: endedAtOf(webhook), endedHere: endedHereOf(webhook, entry), madeAt: connections.flatMap((held) => held.createdAt ?? []) };
    const own = ownRevocationBehind(end, standing);
    if (own?.answers === true) {
      const leaving = new Set(standing.map(({ record }) => record.generation));
      await this.dropConnections(connections.filter((held) => !leaving.has(held.generation) && (held.createdAt ?? 0) <= own.record.startedAt));
      this.options.logger?.info?.("[ZoomRtmsProvider] Zoom's app_deauthorized answers a revocation of our own: the host is asked to delete nothing", { state: 'own_revocation', ms: own.ms });
      return;
    }
    await this.deauthorize(zoomUserId, connections.map(({ ownerRef, generation }) => ({ ownerRef, generation })));
    if (own !== undefined) this.options.logger?.info?.("[ZoomRtmsProvider] Zoom's app_deauthorized is a person's removal of the app, near a revocation of our own", { state: 'removal_after_own', ms: own.ms });
  }

  /** Marks the removed connections closing, has the host purge what they took, then removes them. */
  private async deauthorize(zoomUserId: string, connections: Array<{ ownerRef: string; generation: string }>): Promise<void> {
    if (this.options.onDeauthorized === undefined && connections.length > 0) throw new InboxPending('a removal of the app has no handler');
    for (const connection of connections) {
      await this.options.tokens.store.withRefreshLease(connection.ownerRef, (store) => store.markClosing(connection.ownerRef, connection.generation));
    }
    await this.options.onDeauthorized?.({ zoomUserId, connections });
    await this.dropConnections(connections);
  }

  /** Removes connections of a grant that is over, each under its owner's lease and only while it is the one named. */
  private async dropConnections(connections: ReadonlyArray<{ ownerRef: string; generation: string }>): Promise<void> {
    for (const target of connections) {
      await this.options.tokens.store.withRefreshLease(target.ownerRef, async (store) => {
        const held = await store.get(target.ownerRef);
        if (held?.generation === target.generation) await store.remove(target.ownerRef, held.version);
      });
    }
  }

  /**
   * Hands one of Zoom's stream events to the media worker. Returns once the worker took it, or refused it for good, which
   * is logged with the worker's answer; throws {@link InboxPending} for an answer or a fault a later attempt may change.
   * The answer's body is read either way, so its connection is let go.
   *
   * @returns The worker's answer, which names the run of a stream Zoom revoked. Undefined when it refused the event, and
   * when it took one that names no run and its answer could not be read.
   */
  private async handOver(entry: InboxEntry<ZoomInboxValue>, webhook: ZoomWebhook): Promise<ZoomWebhookAnswer | undefined> {
    let response: Response;
    try {
      response = await this.fetch(`${this.options.workerUrl}/zoom/webhook`, {
        method: 'POST',
        headers: { authorization: `Bearer ${this.options.workerToken}`, 'content-type': 'application/json',
          ...entry.value.headers, 'x-rtms-accepted-at': String(entry.acceptedAt) },
        body: entry.value.rawBody, redirect: 'error', signal: AbortSignal.timeout(2_500),
      });
    } catch (error) {
      throw new InboxPending(`the media worker could not be reached (${nameOf(error)})`);
    }
    const answer = (await response.json().catch(() => undefined)) as { error?: unknown } | undefined;
    if (response.ok) {
      const read = ZoomWebhookAnswer.safeParse(answer).data;
      // cut short, it may have named a run the host has to delete: the worker answers the same delivery the same again
      if (read === undefined && webhook.kind === 'rtms_stopped' && webhook.payload.stop_reason === STREAM_REVOKED) {
        throw new InboxPending("the media worker's answer could not be read");
      }
      return read;
    }
    if (!refusedForGood(response.status)) throw new InboxPending(`the media worker answered ${response.status}`);
    // the worker's own word for the refusal, when its answer carries one in the form it writes
    const word = typeof answer?.error === 'string' && /^[a-z][a-z ]{0,39}$/.test(answer.error) ? ` ${answer.error}` : '';
    this.options.logger?.warn(`[ZoomRtmsProvider] the media worker refused webhook delivery ${entry.id.slice(0, 12)} (${webhook.kind}) for good with ${response.status}${word}; it is dropped`);
    return undefined;
  }

  /**
   * A 200 acknowledges durable acceptance, never a failed handover. A body of more than {@link ZOOM_WEBHOOK_MAX_BYTES}
   * is refused with 413 and a warning line before it is verified, read or kept.
   */
  async handleWebhook(input: { headers: HeaderBag; rawBody: string }): Promise<{ status: number; body: unknown }> {
    if (Buffer.byteLength(input.rawBody, 'utf8') > ZOOM_WEBHOOK_MAX_BYTES) {
      this.options.logger?.warn(`[ZoomRtmsProvider] a webhook body of more than ${ZOOM_WEBHOOK_MAX_BYTES} bytes is refused`);
      return { status: 413, body: { error: 'too large' } };
    }
    const now = (this.options.clock ?? Date.now)();
    if (!verifyZoomWebhook({ secretToken: this.options.webhookSecret, ...input })) return { status: 401, body: { error: 'bad signature' } };
    let webhook: ZoomWebhook;
    try { webhook = readZoomWebhook(input.rawBody); }
    catch { return { status: 400, body: { error: 'unreadable' } }; }
    if (!verifyFreshZoomWebhook({ secretToken: this.options.webhookSecret, ...input, now })) return { status: 401, body: { error: 'expired delivery' } };
    if (webhook.kind === 'url_validation') return { status: 200, body: answerUrlValidation(this.options.webhookSecret, webhook.plainToken) };
    if (webhook.kind === 'other') return { status: 200, body: { ok: true } };
    const value: ZoomInboxValue = {
      rawBody: input.rawBody,
      headers: { [ZOOM_SIGNATURE_HEADER]: headerOf(input.headers, ZOOM_SIGNATURE_HEADER) ?? '',
        [ZOOM_TIMESTAMP_HEADER]: headerOf(input.headers, ZOOM_TIMESTAMP_HEADER) ?? '' },
    };
    if (webhook.kind === 'app_deauthorized') {
      if (webhook.payload.client_id !== this.options.clientId) return { status: 400, body: { error: 'wrong app' } };
      const endedAt = endedAtOf(webhook);
      value.connections = (await this.options.tokens.store.byZoomUser(webhook.payload.user_id))
        .filter((row) => row.zoomAccountId === webhook.payload.account_id && row.createdAt <= endedAt)
        .map((row) => ({ ownerRef: row.ownerRef, generation: row.generation, createdAt: row.createdAt }));
    }
    try {
      await this.inbox.accept({ id: zoomDeliveryId(input.rawBody), acceptedAt: now, value });
    } catch { return { status: 503, body: { error: 'durable acceptance unavailable' } }; }
    this.drainSoon();
    return { status: 200, body: { ok: true } };
  }
}

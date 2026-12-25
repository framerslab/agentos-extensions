import { DispatchRefusedError, NoCapacityError, workerTokenMatches, type DispatchInput, type DispatchResult, type IMeetingBotProvider, type MeetingBotCapabilities, type MeetingPlatform, type MeetingRunRecord, type ProviderCommand, type ProviderEventContext, type ProviderParseResult, type ProviderUsage, type ProviderVerificationResult } from '@framers/agentos/io/channels/meetings';
import { IDENTITY_NAME, ReportPost, RunStatus, reportEventId, type StartRunRequest } from './protocol.js';

/** How the provider reaches a worker's scheduler. */
export interface BrowserMeetingProviderOptions {
  /** The scheduler's base url on the worker (`https://…`). */
  schedulerUrl: string;
  /** The client credential the scheduler accepts from the product. */
  schedulerToken: string;
  /** The worker's id, as the scheduler reports it. */
  workerId: string;
  /** The identity the bot publishes under in the run's room. Default `bot`. */
  botIdentity?: string;
  /** The `fetch` the provider calls the scheduler with. Default the global `fetch`. */
  fetchImpl?: typeof fetch;
  /**
   * How long a start (`POST /runs`) waits for the scheduler, in milliseconds. Default 60 000: the scheduler may first
   * stop the run's earlier container, with five seconds' grace, before it makes and starts the new one.
   */
  startTimeoutMs?: number;
  /** How long every other call to the scheduler waits for it, in milliseconds. Default 15 000, three times that grace. */
  callTimeoutMs?: number;
  /** Platforms this worker serves. Default both. */
  platforms?: readonly MeetingPlatform[];
  /**
   * The Google Meet identity a run joins with, asked at each dispatch of a Google Meet run, a retried one and one after
   * a restart alike, and never for another platform: the product reads it from the run's own record. An answer of
   * `undefined`, or no reader, sends none, and the scheduler takes its configured default. An answer outside
   * `IDENTITY_NAME`'s folder-name form ends the dispatch as `DispatchRefusedError('permission_denied', 'no_identity')`
   * before any request, since the scheduler's schema would answer it 400, which the manager retries run after run.
   */
  identityFor?: (run: MeetingRunRecord) => Promise<string | undefined>;
}

/** How long a start waits for the scheduler by default: it may first stop the run's earlier container with five seconds' grace. */
const DEFAULT_START_TIMEOUT_MS = 60_000;
/** How long every other call waits for the scheduler by default: three times that grace. */
const DEFAULT_CALL_TIMEOUT_MS = 15_000;

/** The statuses whose answers carry no body. */
const NULL_BODY_STATUSES = new Set([204, 205, 304]);

const MEET_URL = /^https:\/\/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}(?:[?#].*)?$/;
const TEAMS_HOSTS = new Set(['teams.microsoft.com', 'teams.live.com']);

/** A join url's platform, by its host and path: no redirect is followed, no other host is accepted. */
export function classifyJoinUrl(url: string): { ok: true; platform: MeetingPlatform } | { ok: false; message: string } {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, message: 'not a url' };
  }
  if (parsed.protocol !== 'https:') return { ok: false, message: 'the link must be https' };
  if (parsed.username || parsed.password) return { ok: false, message: 'the link carries credentials' };
  if (parsed.hostname === 'meet.google.com') return MEET_URL.test(url) ? { ok: true, platform: 'google_meet' } : { ok: false, message: 'not a Google Meet join link' };
  if (TEAMS_HOSTS.has(parsed.hostname)) {
    const path = parsed.pathname;
    if (path.startsWith('/l/meetup-join/') || path.startsWith('/meet/')) return { ok: true, platform: 'microsoft_teams' };
    return { ok: false, message: 'not a Microsoft Teams join link' };
  }
  return { ok: false, message: 'not a Google Meet or Microsoft Teams link' };
}

/**
 * The browser-join meeting provider: it hands each run to a worker's scheduler
 * over HTTP and authenticates the scheduler's reports by the run's worker
 * token. It never drives a browser itself; the scheduler starts one container
 * per run.
 */
export class BrowserMeetingProvider implements IMeetingBotProvider {
  /** The name the manager registers the provider under. */
  readonly name = 'browser';
  /** The platforms this worker serves. */
  readonly platforms: readonly MeetingPlatform[];
  /** A participant that posts and reads the chat, publishes audio into a LiveKit room, and records nothing. */
  readonly capabilities: MeetingBotCapabilities = { joinsAsParticipant: true, postsChat: true, readsChat: true, audioPath: 'livekit_room', recordsAudio: false, transcribes: false, keeps: 'nothing', stopPath: 'chat' };
  private readonly fetch: typeof fetch;

  /** @param options - The scheduler's url, its client credential and the worker's id. */
  constructor(private readonly options: BrowserMeetingProviderOptions) {
    this.platforms = options.platforms ?? ['google_meet', 'microsoft_teams'];
    this.fetch = options.fetchImpl ?? globalThis.fetch;
  }

  /** Classifies a join url ({@link classifyJoinUrl}) and refuses a platform this worker does not serve. */
  checkJoinUrl(url: string): { ok: true; platform: MeetingPlatform } | { ok: false; message: string } {
    const r = classifyJoinUrl(url);
    if (r.ok && !this.platforms.includes(r.platform)) return { ok: false, message: `${r.platform} is not served by this worker` };
    return r;
  }

  /** Accepts a report whose bearer token hashes to the run's dispatch record. */
  verifyEvent(ctx: ProviderEventContext, run: MeetingRunRecord | undefined): ProviderVerificationResult {
    const raw = ctx.headers.authorization ?? ctx.headers.Authorization;
    const value = Array.isArray(raw) ? raw[0] : raw;
    if (!value?.startsWith('Bearer ')) return { valid: false, error: 'no bearer token' };
    if (!run?.dispatch?.workerTokenHash) return { valid: false, error: 'the run has no dispatch record' };
    return workerTokenMatches(value.slice(7), run.dispatch.workerTokenHash) ? { valid: true } : { valid: false, error: 'token mismatch' };
  }

  /** Reads one forwarded report; its event id is `browser:<run>:<seq>:<event>`. Throws on a body that is not a report. */
  parseEvent(ctx: ProviderEventContext): ProviderParseResult {
    const text = typeof ctx.body === 'string' ? ctx.body : ctx.body.toString('utf8');
    const post = ReportPost.parse(JSON.parse(text));
    return { events: [{ eventId: reportEventId(post.runId, post.seq, post.event), runId: post.runId, type: post.event, at: post.at, data: post.data as ProviderParseResult['events'][number]['data'] }], rawData: post };
  }

  /**
   * One request to the scheduler, ended at its deadline: `timeoutMs`, or `callTimeoutMs`. The answer's body is read
   * under the same deadline, so a scheduler that sends its headers and stalls is ended too. A request past it throws an
   * ordinary error with a fixed message, as a refusal does, so the manager's retry and purge paths take it.
   */
  private async call(path: string, init: { method: string; body?: unknown; timeoutMs?: number }): Promise<Response> {
    const timeoutMs = init.timeoutMs ?? this.options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
    const signal = AbortSignal.timeout(timeoutMs);
    try {
      const res = await this.fetch(`${this.options.schedulerUrl}${path}`, {
        method: init.method,
        headers: { authorization: `Bearer ${this.options.schedulerToken}`, 'content-type': 'application/json' },
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        redirect: 'error',
        signal,
      });
      const text = await res.text();
      // a 204, 205 or 304 carries no body, and a Response of one refuses any
      return new Response(NULL_BODY_STATUSES.has(res.status) ? null : text, { status: res.status, statusText: res.statusText, headers: res.headers });
    } catch (error) {
      if (signal.aborted) throw new Error(`scheduler did not answer within ${timeoutMs} ms`);
      throw error;
    }
  }

  /**
   * Starts a run. A Google Meet run names its identity when `identityFor` answers one, and an answer outside the
   * folder-name form throws `DispatchRefusedError('permission_denied', 'no_identity')` before any request. A 409's
   * exact `error` word picks the refusal, and no response text reaches it: `no slot` (every slot is leased), `no identity` (the default identity
   * is held by a live run) and `identity held` (the named identity is held by a live run) throw `NoCapacityError`
   * carrying the word, which the manager puts on the run's `bot:left`; `no signed-in identity` (the default identity is
   * not signed in, not provisioned or unreadable), `identity signed out` and `identity missing` (the named one) throw
   * `DispatchRefusedError('permission_denied', 'no_identity')`, and `paused` throws
   * `DispatchRefusedError('permission_denied', 'paused')`. Any other 409 body throws a fixed error, which the manager
   * treats as a fault of the moment.
   */
  async dispatch(input: DispatchInput): Promise<DispatchResult> {
    const identity = input.run.platform === 'google_meet' && this.options.identityFor ? await this.options.identityFor(input.run) : undefined;
    // the scheduler's schema refuses another form with a 400, an ordinary error the manager would retry as a fault of the moment
    if (identity !== undefined && !IDENTITY_NAME.test(identity)) throw new DispatchRefusedError('permission_denied', 'no_identity');
    // the run's rule for a participant's stop, on the record from the AgentOS release that sends runs with one; a record
    // of an earlier release holds none, and its stop purges
    const { onParticipantStop } = input.run as MeetingRunRecord & { onParticipantStop?: StartRunRequest['onParticipantStop'] };
    const body: StartRunRequest = {
      runId: input.run.runId,
      platform: input.run.platform as StartRunRequest['platform'],
      meetingUrl: input.run.meetingUrl,
      botName: input.run.botName,
      notice: input.run.notice,
      stopPhrase: input.run.stopPhrase,
      limits: { waitingRoomMs: input.run.limits.waitingRoomMs, aloneMs: input.run.limits.aloneMs, totalMs: input.run.limits.totalMs },
      livekit: { url: input.room.url, token: input.room.publishToken, identity: this.options.botIdentity ?? 'bot' },
      workerToken: input.workerToken,
      reportUrl: input.reportUrl,
      ...(onParticipantStop === undefined ? {} : { onParticipantStop }),
      ...(identity === undefined ? {} : { identity }),
    };
    const res = await this.call('/runs', { method: 'POST', body, timeoutMs: this.options.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS });
    if (res.status === 409) {
      let refused: unknown;
      try { refused = await res.json(); } catch { refused = undefined; }
      if (typeof refused === 'object' && (refused === null) === false && 'error' in refused) {
        if (refused.error === 'no signed-in identity' || refused.error === 'identity signed out' || refused.error === 'identity missing') throw new DispatchRefusedError('permission_denied', 'no_identity');
        if (refused.error === 'paused') throw new DispatchRefusedError('permission_denied', 'paused');
        // the scheduler's own word rides on the error: the product tells a held identity from a full worker by it
        if (refused.error === 'no slot' || refused.error === 'no identity' || refused.error === 'identity held') throw new NoCapacityError(refused.error);
      }
      throw new Error('scheduler refused the run: 409');
    }
    if (res.status !== 201) throw new Error(`scheduler refused the run: ${res.status}`);
    const status = RunStatus.parse(await res.json());
    return { workerId: this.options.workerId, providerRunRef: status.runId };
  }

  /** Relays a command to the run's container (`POST /runs/:id/command`); a run the scheduler no longer holds is not an error. */
  async command(runId: string, command: ProviderCommand): Promise<void> {
    const res = await this.call(`/runs/${encodeURIComponent(runId)}/command`, { method: 'POST', body: command });
    if (res.status === 404) return; // the container is gone; the report that says so is on its way
    if (!res.ok) throw new Error(`scheduler refused the command: ${res.status}`);
  }

  /**
   * Removes the run's container and the scheduler's record of the run (`DELETE /runs/:id`). A run the scheduler no
   * longer holds has nothing left to remove; any other refusal throws, so the purge that called it tries again. The
   * provider keeps no copy of a run, so nothing of its own is deleted.
   */
  async deleteRun(input: { runId: string }): Promise<{ deleted: boolean }> {
    const res = await this.call(`/runs/${encodeURIComponent(input.runId)}`, { method: 'DELETE' });
    if (!res.ok && res.status !== 404) throw new Error(`scheduler refused the delete: ${res.status}`);
    return { deleted: false }; // the worker's container and its record of the run go with the delete; the provider held neither
  }

  /** Each run the scheduler lists (`GET /runs`), alive or not, with the seconds it has counted. */
  async usage(input: { runIds?: string[] }): Promise<ProviderUsage[]> {
    const res = await this.call('/runs', { method: 'GET' });
    if (!res.ok) throw new Error(`scheduler runs unavailable: ${res.status}`);
    const statuses = RunStatus.array().parse(await res.json());
    const byId = new Map(statuses.map((s) => [s.runId, s]));
    const ids = input.runIds ?? [...byId.keys()];
    return ids.map((runId) => {
      const s = byId.get(runId);
      return { runId, alive: !!s && s.state !== 'exited', seconds: s?.seconds ?? 0 };
    });
  }
}

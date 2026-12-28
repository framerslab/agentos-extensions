import { afterEach, describe, it, expect, vi } from 'vitest';
import { DispatchRefusedError, NoCapacityError, MemoryDurableInbox, hashWorkerToken, type MeetingRunRecord } from '@framers/agentos/io/channels/meetings';
import { ZoomApi } from '../src/api.js';
import { zoomOwnRevocations } from '../src/ownRevocations.js';
import { InMemoryZoomTokenStore, ZoomTokenKeeper } from '../src/tokens.js';
import { ZOOM_WEBHOOK_MAX_BYTES, zoomDeliveryId, zoomWebhookSignature } from '../src/webhook.js';
import { ZoomRtmsProvider, type ZoomInboxValue, type ZoomRtmsProviderOptions } from '../src/ZoomRtmsProvider.js';

const SECRET = 'not-a-real-secret';
const STARTED = '{"event":"meeting.rtms_started","event_ts":1739923528000,"payload":{"meeting_uuid":"m-uuid","operator_id":"u-1","rtms_stream_id":"s-1","meeting_id":81234567890,"account_id":"a-1","is_original_host":true,"server_urls":"wss://rtms.example.test/signaling"}}';
const stopped = (reason: number) => `{"event":"meeting.rtms_stopped","event_ts":1739923528000,"payload":{"meeting_uuid":"m-uuid","rtms_stream_id":"s-1","stop_reason":${reason}}}`;
const signed = (body: string) => ({ 'x-zm-signature': zoomWebhookSignature(SECRET, '1739923528', body), 'x-zm-request-timestamp': '1739923528' });

const run = (over: Partial<MeetingRunRecord> = {}): MeetingRunRecord => ({
  runId: 'r1', ownerRef: 'owner-1', providerName: 'zoom-rtms', platform: 'zoom', state: 'dispatching', keep: 'none',
  meetingUrl: 'https://zoom.us/j/81234567890?pwd=x', botName: 'Notes', notice: { text: 'n', version: '1', lateArrivalText: 's' }, stopPhrase: 'stop',
  limits: { waitingRoomMs: 1, aloneMs: 1, totalMs: 14_400_000 }, requestedAt: 0, joinAt: 0, billedSeconds: 0, ...over,
});

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

async function setup() {
  const calls: Array<{ method: string; url: string; headers: Record<string, string>; body: string | undefined }> = [];
  const state = {
    workerStatus: 201,
    commandStatus: 200,
    closed: true,
    forwardFails: false,
    /** The answers of the next handovers to the worker; 200 once it is empty. */
    forward: [] as Array<{ status: number; error?: string }>,
    /** The answers of the next calls of Zoom's status endpoint; 204 once it is empty. */
    zoom: [] as Array<{ status: number; code?: number }>,
  };
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    const method = init?.method ?? 'GET';
    calls.push({ method, url: u, headers: (init?.headers ?? {}) as Record<string, string>, body: typeof init?.body === 'string' ? init.body : undefined });
    if (u === 'https://worker.test/runs' && method === 'POST') return json(state.workerStatus, state.workerStatus === 409 ? { error: 'no slot' } : { runId: 'r1', state: 'waiting', startedAt: 1, seconds: 0 });
    if (u === 'https://worker.test/runs' && method === 'GET') return json(200, [{ runId: 'r1', state: 'streaming', startedAt: 1, seconds: 42 }, { runId: 'r3', state: 'ended', startedAt: 1, seconds: 9 }]);
    if (u.startsWith('https://worker.test/runs/') && u.endsWith('/command')) {
      if (state.commandStatus !== 200) return json(state.commandStatus, {});
      if (JSON.parse(String(init?.body)).name === 'confirmClosed') state.closed = true;
      return json(200, { closed: state.closed });
    }
    if (u.startsWith('https://worker.test/runs/') && method === 'DELETE') return new Response(null, { status: 204 });
    if (u === 'https://worker.test/zoom/webhook') {
      if (state.forwardFails) throw new Error('down');
      const next = state.forward.shift();
      return next === undefined ? json(200, { matched: true }) : json(next.status, next.error === undefined ? {} : { error: next.error });
    }
    if (u.includes('/rtms_app/status')) {
      const next = state.zoom.shift() ?? { status: 204 };
      return next.status === 204 ? new Response(null, { status: 204 }) : json(next.status, { code: next.code, message: "words Zoom wrote about 'u-1'" });
    }
    if (u.endsWith('/oauth/token')) return json(200, { access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600, scope: '' });
    if (u.endsWith('/oauth/revoke')) return json(200, {});
    return json(404, {});
  }) as typeof fetch;
  const store = new InMemoryZoomTokenStore();
  const tokens = new ZoomTokenKeeper({ store, oauth: { clientId: 'client-id-1', clientSecret: SECRET, redirectUri: 'https://product.test/return', fetchImpl: impl }, clock: () => 1_000 });
  await tokens.connect({ ownerRef: 'owner-1', zoomUserId: 'u-1', zoomAccountId: 'a-1', tokens: { accessToken: 'access-1', refreshToken: 'refresh-1', expiresAt: 3_600_000, scope: '' } });
  const runs = new Map<string, MeetingRunRecord>([['r1', run()]]);
  const deauthorized: Array<{ zoomUserId: string; connections: Array<{ ownerRef: string; generation: string }> }> = [];
  const provider = new ZoomRtmsProvider({
    clientId: 'client-id-1', webhookSecret: SECRET, workerUrl: 'https://worker.test', workerToken: 'client-credential', workerId: 'w1', tokens,
    api: new ZoomApi({ fetchImpl: impl }), fetchImpl: impl, runOf: async (id) => runs.get(id), clock: () => 1_739_923_528_000,
    onDeauthorized: async (input) => { deauthorized.push(input); },
  });
  const dispatchInput = { run: run(), room: { url: 'wss://lk.test', name: 'bot-r1', publishToken: 'jwt' }, workerToken: 'tok-tok-tok-tok-tok', reportUrl: 'https://product.test/events/zoom-rtms/r1' };
  return { calls, state, store, tokens, provider, runs, deauthorized, dispatchInput, impl };
}

describe('ZoomRtmsProvider', () => {
  it('declares a provider with no participant, no chat, a media stream and a stop link', async () => {
    const { provider } = await setup();
    expect(provider.name).toBe('zoom-rtms');
    expect(provider.platforms).toEqual(['zoom']);
    expect(provider.capabilities).toEqual({ joinsAsParticipant: false, postsChat: false, readsChat: false, audioPath: 'media_stream', recordsAudio: false, transcribes: false, keeps: 'nothing', stopPath: 'link' });
    expect(provider.checkJoinUrl('https://us06web.zoom.us/j/81234567890')).toEqual({ ok: true, platform: 'zoom' });
    expect(provider.checkJoinUrl('https://meet.google.com/abc-defg-hij').ok).toBe(false);
  });

  it("registers the run with the worker, then starts the stream at Zoom with the owner's token", async () => {
    const { provider, calls, dispatchInput } = await setup();
    expect(await provider.dispatch(dispatchInput)).toEqual({ workerId: 'w1', providerRunRef: 'r1' });
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual(['POST https://worker.test/runs', 'PATCH https://api.zoom.us/v2/live_meetings/81234567890/rtms_app/status']);
    expect(calls[0].headers.authorization).toBe('Bearer client-credential');
    expect(JSON.parse(calls[0].body!)).toMatchObject({ runId: 'r1', connectionGeneration: expect.any(String), connectionCreatedAt: 1000, runGeneration: expect.any(String), requestedAt: 0, meetingNumber: '81234567890', zoomUserId: 'u-1', livekit: { url: 'wss://lk.test', token: 'jwt', identity: 'bot' }, workerToken: 'tok-tok-tok-tok-tok', reportUrl: 'https://product.test/events/zoom-rtms/r1', totalMs: 14_400_000 });
    expect(calls[1].headers.authorization).toBe('Bearer access-1');
    expect(JSON.parse(calls[1].body!)).toEqual({ action: 'start', settings: { client_id: 'client-id-1', participant_user_id: 'u-1' } });
  });

  it('refuses for good with a code word what Zoom will never allow, takes the run back from the worker, and keeps no word of Zoom', async () => {
    const table: Array<[number, number, 'permission_denied' | 'no_capacity', string]> = [[403, 2308, 'permission_denied', 'not_allowed'], [403, 13267, 'permission_denied', 'rtms_off'], [403, 13262, 'permission_denied', 'app_not_allowed'], [400, 3000, 'permission_denied', 'not_started'], [400, 2310, 'no_capacity', 'no_credits']];
    for (const [status, code, reason, word] of table) {
      const { provider, calls, state, dispatchInput } = await setup();
      state.zoom.push({ status, code });
      const refused = await provider.dispatch(dispatchInput).catch((error: unknown) => error);
      expect(refused, word).toBeInstanceOf(DispatchRefusedError);
      expect(refused, word).toMatchObject({ reason, message: word });
      expect(calls.at(-1), word).toMatchObject({ method: 'DELETE', url: 'https://worker.test/runs/r1' });
    }
  });

  it('refuses for good an owner with no connection, without a call to the worker', async () => {
    const { provider, calls, dispatchInput } = await setup();
    await expect(provider.dispatch({ ...dispatchInput, run: run({ ownerRef: 'nobody' }) })).rejects.toMatchObject({ name: 'DispatchRefusedError', reason: 'permission_denied', message: 'not_connected' });
    expect(calls).toEqual([]);
  });

  it('throws NoCapacityError when the worker is full, and a plain error for a fault of the moment at Zoom, with the run taken back', async () => {
    const full = await setup();
    full.state.workerStatus = 409;
    await expect(full.provider.dispatch(full.dispatchInput)).rejects.toBeInstanceOf(NoCapacityError);
    expect(full.calls.length).toBe(1);
    const flaky = await setup();
    flaky.state.zoom.push({ status: 503 });
    const error = await flaky.provider.dispatch(flaky.dispatchInput).catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(DispatchRefusedError);
    expect(error).toMatchObject({ name: 'ZoomApiError', status: 503 });
    expect(flaky.calls.at(-1)).toMatchObject({ method: 'DELETE', url: 'https://worker.test/runs/r1' });
  });

  it('takes a run back from the worker with a withdrawal when the start fails, so the worker reports no end of an attempt the manager tries again', async () => {
    const flaky = await setup();
    flaky.state.closed = false; // no stream reached the run at the worker: the closure is proved through Zoom's API
    flaky.state.zoom.push({ status: 503 });
    const error = await flaky.provider.dispatch(flaky.dispatchInput).catch((e: unknown) => e);
    expect(error).toMatchObject({ name: 'ZoomApiError', status: 503 });
    const commands = flaky.calls.filter((call) => call.url === 'https://worker.test/runs/r1/command').map((call) => JSON.parse(call.body!).name);
    expect(commands).toEqual(['withdraw', 'confirmClosed']);
    expect(flaky.calls.at(-2)).toMatchObject({ method: 'POST', url: 'https://worker.test/runs/r1/command' });
    expect(flaky.calls.at(-1)).toMatchObject({ method: 'DELETE', url: 'https://worker.test/runs/r1' });
    expect(flaky.calls.filter((call) => call.method === 'PATCH').map((call) => JSON.parse(call.body!).action)).toEqual(['start', 'stop']);
  });

  it('refreshes once when Zoom refuses the held token, and tries the start again', async () => {
    const { provider, calls, state, dispatchInput } = await setup();
    state.zoom.push({ status: 401, code: 124 });
    await provider.dispatch(dispatchInput);
    const starts = calls.filter((c) => c.url.includes('/rtms_app/status'));
    expect(starts.map((c) => c.headers.authorization)).toEqual(['Bearer access-1', 'Bearer access-2']);
  });

  it("verifies a worker's report by the run's token, and a forwarded webhook by the token and Zoom's signature both", async () => {
    const { provider } = await setup();
    const withToken = run({ dispatch: { roomName: 'bot-r1', workerTokenHash: hashWorkerToken('tok-1') } });
    const report = JSON.stringify({ type: 'report', runId: 'r1', workerId: 'w1', seq: 2, event: 'in_call', at: 5 });
    const ctx = (body: string, headers: Record<string, string>) => ({ providerName: 'zoom-rtms', method: 'POST', url: '/events/zoom-rtms/r1', headers, body, runId: 'r1' });
    expect(provider.verifyEvent(ctx(report, { authorization: 'Bearer tok-1' }), withToken).valid).toBe(true);
    expect(provider.verifyEvent(ctx(report, { authorization: 'Bearer tok-2' }), withToken).valid).toBe(false);
    expect(provider.verifyEvent(ctx(report, {}), withToken).valid).toBe(false);
    expect(provider.verifyEvent(ctx(report, { authorization: 'Bearer tok-1' }), undefined).valid).toBe(false);
    expect(provider.verifyEvent(ctx(STARTED, { authorization: 'Bearer tok-1', ...signed(STARTED) }), withToken).valid).toBe(true);
    expect(provider.verifyEvent(ctx(STARTED, { authorization: 'Bearer tok-1' }), withToken)).toEqual({ valid: false, error: "Zoom's signature did not verify" });
    expect(provider.verifyEvent(ctx(STARTED, signed(STARTED)), withToken).valid).toBe(false);
    expect(provider.verifyEvent(ctx(STARTED.replace('s-1', 's-2'), { authorization: 'Bearer tok-1', ...signed(STARTED) }), withToken).valid).toBe(false);
  });

  it("parses a report with a stable id, a forwarded start as joining, a host's stop as a stop command, and another stop as nothing", async () => {
    const { provider } = await setup();
    const ctx = (body: string) => ({ providerName: 'zoom-rtms', method: 'POST', url: '/events/zoom-rtms/r1', headers: {}, body, runId: 'r1' });
    expect(provider.parseEvent(ctx(JSON.stringify({ type: 'report', runId: 'r1', workerId: 'w1', seq: 7, event: 'left', at: 5, data: { reason: 'ended', seconds: 90 } }))).events).toEqual([{ eventId: 'zoom-rtms:r1:7:left', runId: 'r1', type: 'left', at: 5, data: { reason: 'ended', seconds: 90 } }]);
    expect(provider.parseEvent(ctx(STARTED)).events).toEqual([{ eventId: 'zoom-rtms:r1:s-1:started:1739923528000', runId: 'r1', type: 'joining', at: 1739923528000 }]);
    expect(provider.parseEvent(ctx(stopped(1))).events).toEqual([{ eventId: 'zoom-rtms:r1:s-1:stopped:1739923528000', runId: 'r1', type: 'stop_command', at: 1739923528000 }]);
    expect(provider.parseEvent(ctx(stopped(6))).events).toEqual([]);
    // a stream Zoom revoked says so to the manager, from the forwarded webhook and from the worker's own report
    expect(provider.parseEvent(ctx(stopped(8))).events).toMatchObject([{ type: 'stop_command', data: { revoked: true } }]);
    expect(provider.parseEvent(ctx(JSON.stringify({ type: 'report', runId: 'r1', workerId: 'w1', seq: 6, event: 'stop_command', at: 5, data: { revoked: true } }))).events).toEqual([{ eventId: 'zoom-rtms:r1:6:stop_command', runId: 'r1', type: 'stop_command', at: 5, data: { revoked: true } }]);
    expect(() => provider.parseEvent(ctx('{"type":"report"}'))).toThrow();
    // a report's reason and word come from fixed lists: anything else does not reach the manager
    expect(() => provider.parseEvent(ctx(JSON.stringify({ type: 'report', runId: 'r1', workerId: 'w1', seq: 8, event: 'left', at: 5, data: { reason: 'ended', message: 'the host said so' } })))).toThrow();
    expect(() => provider.parseEvent(ctx(JSON.stringify({ type: 'report', runId: 'r1', workerId: 'w1', seq: 9, event: 'left', at: 5, data: { reason: 'went_home' } })))).toThrow();
    expect(() => provider.parseEvent({ ...ctx(STARTED), runId: undefined })).toThrow();
  });

  it("relays commands; a leave the worker closed needs nothing of Zoom, and one it could not close is stopped at Zoom with the owner's token", async () => {
    const closed = await setup();
    await closed.provider.command('r1', { name: 'startCapture' });
    await closed.provider.command('r1', { name: 'leave', reason: 'stopped_by_owner' });
    expect(closed.calls.map((c) => `${c.method} ${c.url}`)).toEqual(['POST https://worker.test/runs/r1/command', 'POST https://worker.test/runs/r1/command']);
    expect(JSON.parse(closed.calls[1].body!)).toEqual({ name: 'leave', reason: 'stopped_by_owner' });
    const open = await setup();
    open.state.closed = false;
    await open.provider.command('r1', { name: 'leave', reason: 'stopped_by_participant' });
    expect(open.calls.at(-2)).toMatchObject({ method: 'PATCH', url: 'https://api.zoom.us/v2/live_meetings/81234567890/rtms_app/status' });
    expect(JSON.parse(open.calls.at(-2)!.body!)).toEqual({ action: 'stop', settings: { client_id: 'client-id-1', participant_user_id: 'u-1' } });
    expect(JSON.parse(open.calls.at(-1)!.body!)).toMatchObject({ name: 'confirmClosed' });
    const gone = await setup();
    gone.state.commandStatus = 404;
    gone.state.zoom.push({ status: 400, code: 13277 });
    await expect(gone.provider.command('r1', { name: 'kill' })).rejects.toThrow('closure acknowledgement pending');
    expect(gone.calls.some((call) => call.body?.includes('confirmClosed'))).toBe(true); // REST proved closure, but recovery and final usage still need acknowledgement
    const down = await setup();
    down.state.commandStatus = 500;
    await expect(down.provider.command('r1', { name: 'startCapture' })).rejects.toThrow();
  });

  it.each([403, 429, 500])('keeps an unconfirmed stop recoverable after REST status %s', async (status) => {
    const { provider, state, calls } = await setup();
    state.closed = false;
    state.zoom.push({ status, code: 999 });
    await expect(provider.command('r1', { name: 'leave', reason: 'stopped_by_owner' })).rejects.toThrow();
    expect(calls.some((call) => call.body?.includes('confirmClosed'))).toBe(false);
    provider.close();
  });

  it('retries a durable handover after replacing the provider instance', async () => {
    const h = await setup();
    h.provider.close();
    const inbox = new MemoryDurableInbox<ZoomInboxValue>();
    const makeProvider = () => new ZoomRtmsProvider({
      clientId: 'client-id-1', webhookSecret: SECRET, workerUrl: 'https://worker.test',
      workerToken: 'client-credential', workerId: 'w1', tokens: h.tokens,
      inbox, fetchImpl: h.impl, clock: () => 1739923528000,
    });
    let provider = makeProvider();
    h.state.forwardFails = true;
    expect((await provider.handleWebhook({ headers: signed(STARTED), rawBody: STARTED })).status).toBe(200);
    await expect(provider.drainInbox()).rejects.toThrow();
    expect(await inbox.pending()).toHaveLength(1);
    provider.close();
    provider = makeProvider();
    h.state.forwardFails = false;
    await provider.drainInbox();
    expect(await inbox.pending()).toEqual([]);
    expect(h.calls.at(-1)?.body).toBe(STARTED);
    provider.close();
  });

  it('does not remove a reconnected generation for an old signed deauthorization', async () => {
    const h = await setup();
    const previous = (await h.store.get('owner-1'))!;
    const current = await h.store.put({ ...previous, createdAt: 1739923528001, updatedAt: 1739923528001 });
    const body = JSON.stringify({ event: 'app_deauthorized', event_ts: 1739923528000,
      payload: { account_id: 'a-1', user_id: 'u-1', client_id: 'client-id-1', deauthorization_time: new Date(1739923528000).toISOString() } });
    expect((await h.provider.handleWebhook({ headers: signed(body), rawBody: body })).status).toBe(200);
    await h.provider.drainInbox();
    expect(await h.store.get('owner-1')).toMatchObject({ generation: current.generation, closing: false });
    expect(h.deauthorized).toEqual([{ zoomUserId: 'u-1', connections: [] }]);
    h.provider.close();
  });

  it('never sends a chat command to the worker', async () => {
    const { provider, calls } = await setup();
    await provider.command('r1', { name: 'postChat', text: 'x' });
    expect(calls).toEqual([]);
  });

  it('deletes a run at the worker and reads usage', async () => {
    const { provider, calls } = await setup();
    expect(await provider.deleteRun({ runId: 'r1' })).toEqual({ deleted: true });
    expect(calls.at(-1)).toMatchObject({ method: 'DELETE', url: 'https://worker.test/runs/r1' });
    expect(await provider.usage({ runIds: ['r1', 'r2', 'r3'] })).toEqual([{ runId: 'r1', alive: true, seconds: 42 }, { runId: 'r2', alive: false, seconds: 0 }, { runId: 'r3', alive: false, seconds: 9 }]);
  });

  it("answers every run's usage while one ending run's closure cannot be proved yet, and warns with its id alone", async () => {
    const h = await setup();
    const listed = [{ runId: 'r1', state: 'streaming', startedAt: 1, seconds: 42 }, { runId: 'r4', state: 'ending', startedAt: 1, seconds: 7 }];
    const impl = (async (url: string | URL | Request, init?: RequestInit) =>
      String(url) === 'https://worker.test/runs' && (init?.method ?? 'GET') === 'GET' ? json(200, listed) : h.impl(url, init)) as typeof fetch;
    const warned: string[] = [];
    const provider = new ZoomRtmsProvider({
      clientId: 'client-id-1', webhookSecret: SECRET, workerUrl: 'https://worker.test', workerToken: 'client-credential', workerId: 'w1', tokens: h.tokens,
      api: new ZoomApi({ fetchImpl: impl }), fetchImpl: impl, runOf: async () => undefined, clock: () => 1_739_923_528_000,
      logger: { warn: (message) => { warned.push(message); } },
    });
    h.state.closed = false; // the worker cannot close r4 itself, and no run record names its meeting for a stop through Zoom's API
    expect(await provider.usage({ runIds: ['r1', 'r4'] })).toEqual([{ runId: 'r1', alive: true, seconds: 42 }, { runId: 'r4', alive: true, seconds: 7 }]);
    expect(h.calls.filter((call) => call.url === 'https://worker.test/runs/r4/command').map((call) => JSON.parse(call.body!).name)).toEqual(['kill']);
    expect(warned).toEqual(['[ZoomRtmsProvider] closure of r4 pending: stop recovery run unavailable']);
    h.provider.close();
    provider.close();
  });

  it("checks eligibility with the owner's token, and says when there is no connection", async () => {
    const { provider } = await setup();
    provider.api.me = async () => ({ id: 'u-1', email: 'd@example.test', accountId: 'a-1' });
    provider.api.meeting = async () => ({ id: '81234567890', uuid: 'm', status: 'started', hostId: 'u-1', alternativeHosts: [], invitees: [] });
    expect(await provider.eligibility('owner-1', 'https://zoom.us/j/81234567890')).toEqual({ ok: true, role: 'host' });
    expect(await provider.eligibility('nobody', 'https://zoom.us/j/81234567890')).toEqual({ ok: false, reason: 'not_connected' });
    expect(await provider.eligibility('owner-1', 'https://example.test/x')).toEqual({ ok: false, reason: 'bad_link' });
  });

  describe("Zoom's webhook, as the host's route hands it over", () => {
    it('refuses a body whose signature does not verify', async () => {
      const { provider, calls } = await setup();
      expect(await provider.handleWebhook({ headers: {}, rawBody: STARTED })).toMatchObject({ status: 401 });
      expect(await provider.handleWebhook({ headers: { ...signed(STARTED) }, rawBody: STARTED.replace('u-1', 'u-2') })).toMatchObject({ status: 401 });
      expect(calls).toEqual([]);
    });
    it('refuses a body of more than a mebibyte with 413 and one line before it verifies or keeps it, and takes one of exactly that size', async () => {
      const h = await setup();
      h.provider.close();
      const warned: string[] = [];
      const inbox = new MemoryDurableInbox<ZoomInboxValue>();
      const provider = new ZoomRtmsProvider({
        clientId: 'client-id-1', webhookSecret: SECRET, workerUrl: 'https://worker.test', workerToken: 'client-credential', workerId: 'w1',
        tokens: h.tokens, inbox, fetchImpl: h.impl, clock: () => 1_739_923_528_000, logger: { warn: (message) => { warned.push(message); } },
      });
      const over = STARTED.padEnd(1_048_577, ' ');
      expect(await provider.handleWebhook({ headers: signed(over), rawBody: over })).toEqual({ status: 413, body: { error: 'too large' } });
      expect(warned).toEqual(['[ZoomRtmsProvider] a webhook body of more than 1048576 bytes is refused']);
      expect(await inbox.pending()).toEqual([]);
      const exact = STARTED.padEnd(1_048_576, ' ');
      expect(await provider.handleWebhook({ headers: signed(exact), rawBody: exact })).toEqual({ status: 200, body: { ok: true } });
      await provider.drainInbox();
      expect(h.calls.filter((call) => call.url === 'https://worker.test/zoom/webhook').map((call) => call.body)).toEqual([exact]);
      expect(warned).toHaveLength(1);
      expect(ZOOM_WEBHOOK_MAX_BYTES).toBe(1_048_576);
      provider.close();
    });
    it('answers the endpoint validation', async () => {
      const { provider } = await setup();
      const body = '{"event":"endpoint.url_validation","event_ts":1739923528000,"payload":{"plainToken":"qgg8vlvZRS6UYooatFL8Aw"}}';
      expect(await provider.handleWebhook({ headers: signed(body), rawBody: body })).toEqual({ status: 200, body: { plainToken: 'qgg8vlvZRS6UYooatFL8Aw', encryptedToken: '5c60e2f8e51bc255c11491273f33b50f223b6f4a023f9c46fa858fa078031ddd' } });
    });
    it('answers 503 and hands nothing over when the inbox cannot keep a delivery, so Zoom sends it again', async () => {
      const h = await setup();
      h.provider.close();
      const inbox = new MemoryDurableInbox<ZoomInboxValue>();
      inbox.accept = async () => { throw new Error('the database is down'); };
      const provider = new ZoomRtmsProvider({
        clientId: 'client-id-1', webhookSecret: SECRET, workerUrl: 'https://worker.test', workerToken: 'client-credential', workerId: 'w1',
        tokens: h.tokens, inbox, fetchImpl: h.impl, clock: () => 1_739_923_528_000,
      });
      expect(await provider.handleWebhook({ headers: signed(STARTED), rawBody: STARTED })).toEqual({ status: 503, body: { error: 'durable acceptance unavailable' } });
      expect(await inbox.pending()).toEqual([]);
      expect(h.calls).toEqual([]);
      provider.close();
    });
    it("hands a stream event to the worker unchanged with Zoom's two headers, and answers 200 even when the worker cannot be reached", async () => {
      const { provider, calls, state } = await setup();
      expect(await provider.handleWebhook({ headers: signed(STARTED), rawBody: STARTED })).toEqual({ status: 200, body: { ok: true } });
      await provider.drainInbox();
      expect(calls[0]).toMatchObject({ method: 'POST', url: 'https://worker.test/zoom/webhook', body: STARTED });
      expect(calls[0].headers).toMatchObject({ authorization: 'Bearer client-credential', ...signed(STARTED) });
      state.forwardFails = true;
      expect(await provider.handleWebhook({ headers: signed(stopped(6)), rawBody: stopped(6) })).toEqual({ status: 200, body: { ok: true } });
      await expect(provider.drainInbox()).rejects.toThrow();
      state.forwardFails = false;
      await provider.drainInbox();
      expect(calls.at(-1)?.body).toBe(stopped(6));
    });
    it('drops a stream event the media worker refuses for good, with a line naming its answer, and acts on the deliveries after it', async () => {
      const h = await setup();
      h.provider.close();
      const warned: string[] = [];
      const inbox = new MemoryDurableInbox<ZoomInboxValue>();
      const provider = new ZoomRtmsProvider({
        clientId: 'client-id-1', webhookSecret: SECRET, workerUrl: 'https://worker.test', workerToken: 'client-credential', workerId: 'w1',
        tokens: h.tokens, inbox, fetchImpl: h.impl, clock: () => 1_739_923_528_000,
        onDeauthorized: async (input) => { h.deauthorized.push(input); }, logger: { warn: (message) => { warned.push(message); } },
      });
      const removal = JSON.stringify({ event: 'app_deauthorized', event_ts: 1739923528000,
        payload: { account_id: 'a-1', user_id: 'u-1', client_id: 'client-id-1', deauthorization_time: new Date(1739923528000).toISOString() } });
      // the worker has fenced the stream this start names: no later attempt changes its answer
      h.state.forward.push({ status: 409, error: 'stream fenced' });
      for (const body of [STARTED, stopped(6), removal]) expect((await provider.handleWebhook({ headers: signed(body), rawBody: body })).status).toBe(200);
      await provider.drainInbox();
      await provider.drainInbox(); // a delivery accepted while the first drain ran is taken by the next
      expect(await inbox.pending()).toEqual([]);
      expect(h.calls.filter((call) => call.url === 'https://worker.test/zoom/webhook').map((call) => call.body)).toEqual([STARTED, stopped(6)]);
      expect(h.deauthorized).toHaveLength(1);
      expect(await h.store.byZoomUser('u-1')).toEqual([]);
      expect(warned).toHaveLength(1);
      expect(warned[0]).toMatch(/^\[ZoomRtmsProvider\] the media worker refused webhook delivery [0-9a-f]{12} \(rtms_started\) for good with 409 stream fenced; it is dropped$/);
      provider.close();
    });
    it('keeps a delivery the media worker may take later, and every one after it, with a line for each failed attempt and a pause that doubles up to thirty seconds', async () => {
      vi.useFakeTimers();
      try {
        const h = await setup();
        h.provider.close();
        const warned: string[] = [];
        const inbox = new MemoryDurableInbox<ZoomInboxValue>();
        const provider = new ZoomRtmsProvider({
          clientId: 'client-id-1', webhookSecret: SECRET, workerUrl: 'https://worker.test', workerToken: 'client-credential', workerId: 'w1',
          tokens: h.tokens, inbox, fetchImpl: h.impl, clock: () => 1_739_923_528_000, logger: { warn: (message) => { warned.push(message); } },
        });
        const handovers = () => h.calls.filter((call) => call.url === 'https://worker.test/zoom/webhook').map((call) => call.body);
        const pauses = () => warned.map((line) => Number(/next attempt in (\d+) ms$/.exec(line)?.[1]));
        h.state.forward.push(...Array.from({ length: 8 }, () => ({ status: 503 })));
        expect((await provider.handleWebhook({ headers: signed(STARTED), rawBody: STARTED })).status).toBe(200);
        expect((await provider.handleWebhook({ headers: signed(stopped(6)), rawBody: stopped(6) })).status).toBe(200);
        await vi.advanceTimersByTimeAsync(0);
        // one attempt at once, at the head: the stop waits behind it and brings no attempt of its own
        expect(handovers()).toEqual([STARTED]);
        expect(warned).toEqual(['[ZoomRtmsProvider] webhook deliveries pending: the media worker answered 503; next attempt in 1000 ms']);
        await vi.advanceTimersByTimeAsync(91_000);
        // tried again at 1, 3, 7, 15, 31, 61 and 91 seconds, each time the head alone
        expect(handovers()).toEqual(Array.from({ length: 8 }, () => STARTED));
        expect(pauses()).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000]);
        // the worker takes deliveries again: the next attempt, thirty seconds on, takes both in order and writes no line
        await vi.advanceTimersByTimeAsync(30_000);
        expect(handovers().slice(8)).toEqual([STARTED, stopped(6)]);
        expect(await inbox.pending()).toEqual([]);
        expect(warned).toHaveLength(8);
        // after a full drain, a failure pauses for a second again
        h.state.forwardFails = true;
        expect((await provider.handleWebhook({ headers: signed(stopped(3)), rawBody: stopped(3) })).status).toBe(200);
        await vi.advanceTimersByTimeAsync(0);
        expect(warned.at(-1)).toBe('[ZoomRtmsProvider] webhook deliveries pending: the media worker could not be reached (Error); next attempt in 1000 ms');
        provider.close();
      } finally {
        vi.useRealTimers();
      }
    });
    describe('a stream Zoom revoked, whose run the media worker names', () => {
      /**
       * A provider whose worker names run r1 in its answer to the revoked stop, or gives it the answer a test sets, with these
       * webhooks in its inbox. `another` makes the provider that starts next on the same inbox.
       */
      async function late(over: Partial<ZoomRtmsProviderOptions>, bodies: string[]) {
        const h = await setup();
        h.provider.close();
        const handed: string[] = [];
        const warned: string[] = [];
        const worker = { answer: (): Response => json(200, { matched: false, revokedRun: 'r1' }) };
        const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
          if (String(url) !== 'https://worker.test/zoom/webhook') return h.impl(url, init);
          handed.push(String(init?.body));
          return init?.body === stopped(8) ? worker.answer() : json(200, { matched: true });
        }) as typeof fetch;
        const inbox = new MemoryDurableInbox<ZoomInboxValue>();
        for (const rawBody of bodies) await inbox.accept({ id: zoomDeliveryId(rawBody), acceptedAt: 1_739_923_528_000, value: { headers: signed(rawBody), rawBody } });
        const another = (): ZoomRtmsProvider => new ZoomRtmsProvider({
          clientId: 'client-id-1', webhookSecret: SECRET, workerUrl: 'https://worker.test', workerToken: 'client-credential', workerId: 'w1',
          tokens: h.tokens, inbox, fetchImpl, clock: () => 1_739_923_528_000, logger: { warn: (message) => { warned.push(message); } }, ...over,
        });
        const waiting = async (): Promise<string[]> => (await inbox.pending()).map((entry) => entry.value.rawBody);
        return { provider: another(), another, worker, handed, warned, waiting };
      }

      it('has the host delete what the run took and asks again until it has, while no other webhook waits for that', async () => {
        vi.useFakeTimers();
        try {
          const asked: string[] = [];
          let down = true;
          const h = await late({
            onRevoked: async ({ runId }) => {
              asked.push(runId);
              if (down) throw new Error('the session store is down');
            },
          }, [stopped(8), STARTED]);
          await h.provider.drainInbox();
          expect(asked).toEqual(['r1']);
          // a run waits two minutes for its stream: the start behind the stop has gone to the worker all the same
          expect(h.handed).toEqual([stopped(8), STARTED]);
          expect(await h.waiting()).toEqual([stopped(8)]);
          expect(h.warned).toEqual(['[ZoomRtmsProvider] the deletion of run r1, whose stream Zoom revoked, failed (Error); next attempt in 1000 ms']);
          // and so has a webhook that comes before the deletion is tried again
          expect((await h.provider.handleWebhook({ headers: signed(stopped(6)), rawBody: stopped(6) })).status).toBe(200);
          await vi.advanceTimersByTimeAsync(0);
          expect(h.handed).toEqual([stopped(8), STARTED, stopped(6)]);
          expect(asked).toEqual(['r1']);
          // the pause doubles while the deletion keeps failing, and the webhook goes once it is done
          await vi.advanceTimersByTimeAsync(1_000);
          expect(asked).toEqual(['r1', 'r1']);
          expect(h.warned.at(-1)).toMatch(/failed \(Error\); next attempt in 2000 ms$/);
          down = false;
          await vi.advanceTimersByTimeAsync(2_000);
          expect(asked).toEqual(['r1', 'r1', 'r1']);
          expect(await h.waiting()).toEqual([]);
          expect(h.warned).toHaveLength(2);
          h.provider.close();
        } finally {
          vi.useRealTimers();
        }
      });

      it('says in a line that nothing of the run was deleted when the host gave no hook for it, and takes the next webhook', async () => {
        const h = await late({}, [stopped(8), STARTED]);
        await h.provider.drainInbox();
        expect(h.warned).toEqual(['[ZoomRtmsProvider] Zoom revoked the stream of run r1 and the media worker holds the run no more: with no onRevoked, what the run took is not deleted']);
        expect(h.handed).toEqual([stopped(8), STARTED]);
        expect(await h.waiting()).toEqual([]);
        h.provider.close();
      });

      it('writes no such line for a run whose reports tell the host, or told it', async () => {
        for (const answer of [{ matched: true, revokedRun: 'r1' }, { matched: false, revokedRun: 'r1', told: true }]) {
          const h = await late({}, [stopped(8)]);
          h.worker.answer = () => json(200, answer);
          await h.provider.drainInbox();
          expect({ answer, warned: h.warned, waiting: await h.waiting() }).toEqual({ answer, warned: [], waiting: [] });
          h.provider.close();
        }
      });

      // the worker drops a stream's binding a day after it forgot the run, and one that starts without its folder has none
      it('asks again for a deletion the host refused without the worker, which may know the run no more, and so does the provider that starts next', async () => {
        vi.useFakeTimers();
        try {
          const asked: string[] = [];
          let down = true;
          const h = await late({
            onRevoked: async ({ runId }) => {
              asked.push(runId);
              if (down) throw new Error('the session store is down');
            },
          }, [stopped(8)]);
          await h.provider.drainInbox();
          expect(asked).toEqual(['r1']);
          h.worker.answer = () => json(200, { matched: false });
          await vi.advanceTimersByTimeAsync(1_000);
          expect(asked).toEqual(['r1', 'r1']);
          h.provider.close();
          down = false;
          const next = h.another();
          await next.drainInbox();
          await vi.advanceTimersByTimeAsync(0);
          expect(asked).toEqual(['r1', 'r1', 'r1']);
          expect(await h.waiting()).toEqual([]);
          next.close();
        } finally {
          vi.useRealTimers();
        }
      });

      it('has the host delete half a minute after the worker says that it holds the run, so that the reports of the run go first', async () => {
        vi.useFakeTimers();
        try {
          const asked: string[] = [];
          const h = await late({ onRevoked: async ({ runId }) => { asked.push(runId); } }, [stopped(8), STARTED]);
          h.worker.answer = () => json(200, { matched: true, revokedRun: 'r1' });
          await h.provider.drainInbox();
          expect(h.handed).toEqual([stopped(8), STARTED]);
          await vi.advanceTimersByTimeAsync(29_000);
          expect(asked).toEqual([]);
          expect(await h.waiting()).toEqual([stopped(8)]);
          // another provider on the same inbox keeps to that time
          const next = h.another();
          await next.drainInbox();
          expect(asked).toEqual([]);
          next.close();
          await vi.advanceTimersByTimeAsync(2_000);
          expect(asked).toEqual(['r1']);
          expect(await h.waiting()).toEqual([]);
          h.provider.close();
        } finally {
          vi.useRealTimers();
        }
      });

      it('takes every other webhook while the host is at work on a deletion, however long that takes, and asks for it once meanwhile', async () => {
        vi.useFakeTimers();
        try {
          let asked = 0;
          let finish!: () => void;
          const h = await late({ onRevoked: () => { asked += 1; return new Promise<void>((resolve) => { finish = resolve; }); } }, [stopped(8), STARTED]);
          void h.provider.drainInbox();
          await vi.advanceTimersByTimeAsync(0);
          // a run waits two minutes for its stream's start, which came behind the stop
          expect(h.handed).toEqual([stopped(8), STARTED]);
          expect((await h.provider.handleWebhook({ headers: signed(stopped(6)), rawBody: stopped(6) })).status).toBe(200);
          await vi.advanceTimersByTimeAsync(120_000);
          expect(h.handed).toEqual([stopped(8), STARTED, stopped(6)]);
          expect(asked).toBe(1);
          expect(await h.waiting()).toEqual([stopped(8)]);
          finish();
          await vi.advanceTimersByTimeAsync(0);
          expect(await h.waiting()).toEqual([]);
          expect(h.warned).toEqual([]);
          h.provider.close();
        } finally {
          vi.useRealTimers();
        }
      });

      it('asks again, with a line, for a deletion that has not ended after five minutes', async () => {
        vi.useFakeTimers();
        try {
          let asked = 0;
          // the first call never settles, as one whose connection hangs
          const h = await late({ onRevoked: () => { asked += 1; return asked === 1 ? new Promise<void>(() => undefined) : Promise.resolve(); } }, [stopped(8)]);
          void h.provider.drainInbox();
          await vi.advanceTimersByTimeAsync(299_000);
          expect({ asked, warned: h.warned }).toEqual({ asked: 1, warned: [] });
          await vi.advanceTimersByTimeAsync(3_000);
          expect(asked).toBe(2);
          expect(h.warned).toEqual(['[ZoomRtmsProvider] the deletion of run r1, whose stream Zoom revoked, has not ended in 300000 ms; next attempt in 1000 ms']);
          expect(await h.waiting()).toEqual([]);
          h.provider.close();
        } finally {
          vi.useRealTimers();
        }
      });

      it('hands the webhook over again when the answer that may name the run could not be read', async () => {
        const asked: string[] = [];
        const h = await late({ onRevoked: async ({ runId }) => { asked.push(runId); } }, [stopped(8)]);
        const named = h.worker.answer;
        // the status came, and the connection was cut before the body
        h.worker.answer = () => new Response(new ReadableStream({ start: (controller) => { controller.error(new Error('socket hang up')); } }), { status: 200 });
        await expect(h.provider.drainInbox()).rejects.toThrow('could not be read');
        expect(await h.waiting()).toEqual([stopped(8)]);
        h.worker.answer = named;
        await h.provider.drainInbox();
        expect(asked).toEqual(['r1']);
        await vi.waitFor(async () => expect(await h.waiting()).toEqual([]));
        h.provider.close();
      });
    });
    it("removes a user's connections when Zoom says the app was removed, and tells the host whose they were", async () => {
      const { provider, tokens, store, deauthorized } = await setup();
      await tokens.connect({ ownerRef: 'owner-2', zoomUserId: 'u-1', zoomAccountId: 'a-1', tokens: { accessToken: 'a', refreshToken: 'r', expiresAt: 9, scope: '' } });
      const generations = (await store.byZoomUser('u-1')).map(({ ownerRef, generation }) => ({ ownerRef, generation }));
      const body = JSON.stringify({ event: 'app_deauthorized', event_ts: 1739923528000,
        payload: { account_id: 'a-1', user_id: 'u-1', client_id: 'client-id-1', deauthorization_time: new Date(1739923528000).toISOString() } });
      expect(await provider.handleWebhook({ headers: signed(body), rawBody: body })).toEqual({ status: 200, body: { ok: true } });
      await provider.drainInbox();
      expect(await store.byZoomUser('u-1')).toEqual([]);
      expect(deauthorized).toEqual([{ zoomUserId: 'u-1', connections: generations }]);
      expect(await provider.handleWebhook({ headers: signed(body), rawBody: body })).toMatchObject({ status: 200 }); // a repeat changes nothing
      await provider.drainInbox();
      expect(deauthorized).toHaveLength(1);
    });
    it('answers 200 to an event it has no use for, and 400 to a signed body it cannot read', async () => {
      const { provider, calls } = await setup();
      const other = '{"event":"meeting.started","event_ts":1739923528000,"payload":{}}';
      expect(await provider.handleWebhook({ headers: signed(other), rawBody: other })).toEqual({ status: 200, body: { ok: true } });
      const broken = '{"event":"meeting.rtms_started","event_ts":1,"payload":{}}';
      expect(await provider.handleWebhook({ headers: signed(broken), rawBody: broken })).toMatchObject({ status: 400 });
      expect(calls).toEqual([]);
    });
  });

  describe('a grant that ends, by our own revocation or by a person who removed the app', () => {
    const MINUTE = 60_000;
    const providers: ZoomRtmsProvider[] = [];
    afterEach(() => { for (const provider of providers.splice(0)) provider.close(); });

    /**
     * A keeper and a provider on one store, one inbox and one clock, which a case moves; `start` makes the pair of another
     * process on the same store and inbox. Zoom confirms a revocation as its page says until a case sets another answer,
     * and what a case puts into `zoom.before` happens while that answer is out.
     */
    function grants(logger?: ZoomRtmsProviderOptions['logger']) {
      const now = { t: 1_739_923_528_000 };
      const store = new InMemoryZoomTokenStore();
      const inbox = new MemoryDurableInbox<ZoomInboxValue>();
      const zoom = {
        revoked: [] as Array<string | null>,
        before: async (): Promise<void> => undefined,
        answer: (): Response => json(200, { status: 'success' }),
      };
      const worker = { status: 200, taken: [] as string[] };
      /** Whether the host has a run that has not left Zoom, for which its hook rejects, and what it was asked for and deleted. */
      const host = { waits: false, deleted: [] as Array<{ zoomUserId: string; connections: Array<{ ownerRef: string; generation: string }> }> };
      const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
        const body = String(init?.body);
        if (String(url).endsWith('/oauth/revoke')) {
          zoom.revoked.push(new URLSearchParams(body).get('token'));
          await zoom.before();
          return zoom.answer();
        }
        if (String(url) !== 'https://worker.test/zoom/webhook') return json(404, {});
        if (worker.status === 200) worker.taken.push(body);
        return json(worker.status, { matched: true });
      }) as typeof fetch;
      const oauth = { clientId: 'client-id-1', clientSecret: SECRET, redirectUri: 'https://product.test/return', fetchImpl };
      const start = () => {
        const tokens = new ZoomTokenKeeper({ store, oauth, clock: () => now.t });
        const provider = new ZoomRtmsProvider({
          clientId: 'client-id-1', webhookSecret: SECRET, workerUrl: 'https://worker.test', workerToken: 'client-credential', workerId: 'w1',
          tokens, inbox, fetchImpl, clock: () => now.t, logger,
          onDeauthorized: async (input) => {
            if (host.waits) throw new Error('a run has not left Zoom');
            host.deleted.push(input);
          },
        });
        providers.push(provider);
        return { tokens, provider };
      };
      const { tokens, provider } = start();
      let made = 0;
      /** A connection made now, with tokens of its own; of one Zoom user, unless a case names another. */
      const connect = (ownerRef: string, zoomUserId = 'u-1') => {
        made += 1;
        return tokens.connect({ ownerRef, zoomUserId, zoomAccountId: 'account-1', tokens: { accessToken: `access-${made}`, refreshToken: `refresh-${made}`, expiresAt: now.t + 1_440 * MINUTE, scope: '' } });
      };
      /** Zoom's event for the end of that user's grant at a time. It says nothing of who ended it. */
      const removal = (at = now.t): string => JSON.stringify({ event: 'app_deauthorized', event_ts: at,
        payload: { user_id: 'u-1', account_id: 'account-1', client_id: 'client-id-1', signature: `end-${at}`, deauthorization_time: new Date(at).toISOString() } });
      const statuses: number[] = [];
      /**
       * Zoom delivers a webhook now, signed at `sentAt` on Zoom's own clock, which a case may set apart from the provider's.
       * The status is kept and read at the end: what fails while Zoom's answer is out ends in the keeper.
       */
      const deliver = async (rawBody: string, to = provider, sentAt = now.t): Promise<void> => {
        const signedAt = String(Math.floor(sentAt / 1_000));
        const headers = { 'x-zm-signature': zoomWebhookSignature(SECRET, signedAt, rawBody), 'x-zm-request-timestamp': signedAt };
        statuses.push((await to.handleWebhook({ headers, rawBody })).status);
      };
      /** The webhooks nothing has acted on. */
      const waiting = async (): Promise<string[]> => (await inbox.pending()).map((entry) => entry.value.rawBody).filter((body) => body !== '');
      /**
       * What the host deleted, once every webhook was accepted and acted on: one that was refused, or that lies in the inbox,
       * deletes nothing either, and would pass for one that was read as ours.
       */
      const deleted = async (by = provider): Promise<typeof host.deleted> => {
        await by.drainInbox();
        await by.drainInbox(); // a webhook accepted while the first drain ran is taken by the next
        expect({ statuses: [...new Set(statuses)], waiting: await waiting() }).toEqual({ statuses: [200], waiting: [] });
        return host.deleted;
      };
      return { now, store, inbox, oauth, zoom, worker, host, start, tokens, provider, connect, removal, deliver, waiting, deleted };
    }

    it("has the host delete nothing when Zoom's event of our own disconnect comes before Zoom's answer to it", async () => {
      const h = grants();
      await h.connect('owner-1');
      h.now.t += MINUTE;
      h.zoom.before = () => h.deliver(h.removal());
      expect(await h.tokens.disconnect('owner-1')).toBe(true);
      expect(await h.deleted()).toEqual([]);
      expect(h.zoom.revoked).toEqual(['access-1']);
      expect(await h.store.get('owner-1')).toBeUndefined();
    });

    it('has the host delete nothing when that event comes once the connection is gone: at once, an hour later, or twice, with one body or with two', async () => {
      const arrivals: Array<[string, (h: ReturnType<typeof grants>) => Promise<void>]> = [
        ['at once', async (h) => { h.now.t += 300; await h.deliver(h.removal()); }],
        ['an hour later', async (h) => { const body = h.removal(h.now.t + 300); h.now.t += 60 * MINUTE; await h.deliver(body); }],
        ['twice, with one body', async (h) => { const body = h.removal(); await h.deliver(body); await h.deleted(); await h.deliver(body); }],
        ['twice, with two bodies', async (h) => { await h.deliver(h.removal()); await h.deleted(); await h.deliver(h.removal(h.now.t + 1)); }],
      ];
      for (const [when, arrive] of arrivals) {
        const h = grants();
        await h.connect('owner-1');
        h.now.t += MINUTE;
        await h.tokens.disconnect('owner-1');
        await arrive(h);
        expect({ when, deleted: await h.deleted() }).toEqual({ when, deleted: [] });
      }
    });

    it("has the host delete nothing of another owner who connected the same Zoom account, whichever came first and whenever the event comes, and removes that owner's connection", async () => {
      for (const [first, second] of [['owner-1', 'owner-2'], ['owner-2', 'owner-1']]) {
        for (const early of [true, false]) {
          const h = grants();
          await h.connect(first);
          h.now.t += MINUTE;
          await h.connect(second);
          h.now.t += MINUTE;
          if (early) h.zoom.before = () => h.deliver(h.removal());
          expect(await h.tokens.disconnect('owner-1')).toBe(true);
          if (!early) await h.deliver(h.removal());
          // Zoom ended the one grant both were made from: the other owner's tokens are dead
          expect({ first, early, deleted: await h.deleted(), left: await h.store.byZoomUser('u-1') }).toEqual({ first, early, deleted: [], left: [] });
        }
      }
    });

    it("has the host delete nothing after a process that ended between Zoom's answer and the connection's removal, which the next one's disconnect finishes", async () => {
      const h = grants();
      await h.connect('owner-1');
      const remove = h.store.remove.bind(h.store);
      h.store.remove = async () => { throw new Error('the process ended'); };
      await expect(h.tokens.disconnect('owner-1')).rejects.toThrow('the process ended');
      h.provider.close();
      h.store.remove = remove;
      const next = h.start();
      h.now.t += 300;
      await h.deliver(h.removal(), next.provider);
      expect(await h.deleted(next.provider)).toEqual([]);
      expect(await next.tokens.disconnect('owner-1')).toBe(true);
      expect(await h.store.get('owner-1')).toBeUndefined();
      expect(await h.deleted(next.provider)).toEqual([]);
    });

    // a host that disconnects in a process with no provider, or beside the extension pack, which makes a keeper of its own
    it('has the host delete nothing after a disconnect by a keeper that no provider was given, once its host gave it the inbox', async () => {
      for (const given of [true, false]) {
        const h = grants();
        await h.connect('owner-1');
        const keeper = new ZoomTokenKeeper({ store: h.store, oauth: h.oauth, clock: () => h.now.t });
        if (given) keeper.recordRevocations(zoomOwnRevocations(h.inbox, { clock: () => h.now.t }));
        expect(await keeper.disconnect('owner-1')).toBe(true);
        await h.deliver(h.removal());
        expect({ given, asked: (await h.deleted()).length }).toEqual({ given, asked: given ? 0 : 1 });
      }
    });

    it.each<[string, () => Response]>([
      ['a 200 whose body is cut', () => new Response(new ReadableStream({ start: (controller) => { controller.error(new Error('socket hang up')); } }), { status: 200 })],
      ['a 200 with a word its page does not show', () => json(200, { status: 'ok' })],
      ['a 200 with a refusal that names an internal error', () => json(200, { status: false, errorCode: -1, errorMessage: '500 Internal Server Error', result: null })],
      ['a 502 with a page', () => new Response('<html><title>Bad Gateway</title></html>', { status: 502 })],
      ['none at all', () => { throw new TypeError('fetch failed'); }],
    ])("has the host delete nothing when Zoom's answer to our revocation is %s", async (_answer, answer) => {
      const h = grants();
      await h.connect('owner-1');
      h.now.t += MINUTE;
      h.zoom.answer = answer;
      expect(await h.tokens.disconnect('owner-1')).toBe(true);
      await h.deliver(h.removal());
      expect(await h.deleted()).toEqual([]);
    });

    it("acts on the event, and on a stream's start behind it, while Zoom's answer is out", async () => {
      const h = grants();
      await h.connect('owner-1');
      let answered = (): void => undefined;
      h.zoom.before = () => new Promise<void>((resolve) => { answered = resolve; });
      const disconnected = h.tokens.disconnect('owner-1');
      try {
        await vi.waitFor(() => expect(h.zoom.revoked).toHaveLength(1));
        await h.deliver(h.removal());
        await h.deliver(STARTED);
        // a run waits two minutes for its stream's start, and Zoom may take fifteen seconds to answer
        await vi.waitFor(async () => {
          expect(h.worker.taken).toEqual([STARTED]);
          expect(await h.waiting()).toEqual([]);
        }, { timeout: 5_000 });
        expect(h.host.deleted).toEqual([]);
        expect(await h.store.get('owner-1')).toBeDefined(); // left to its own disconnect
      } finally {
        answered();
        await disconnected;
      }
      expect(await h.store.get('owner-1')).toBeUndefined();
    });

    it('leaves alone a connection made since our revocation, also when the event waited in the inbox for hours', async () => {
      const h = grants();
      await h.connect('owner-1');
      await h.connect('owner-2');
      h.now.t += MINUTE;
      // a third workspace connects while Zoom's answer is out: the event names its connection, which has not stood ten seconds
      h.zoom.before = async () => { h.now.t += 1; await h.connect('owner-3'); h.now.t += 9_999; };
      expect(await h.tokens.disconnect('owner-1')).toBe(true);
      h.worker.status = 503;
      await h.deliver(STARTED);
      await h.deliver(h.removal());
      await expect(h.provider.drainInbox()).rejects.toThrow('the media worker answered 503');
      // while the event waits behind a start the worker cannot take, the second workspace connects anew
      h.now.t += 180 * MINUTE;
      const anew = await h.connect('owner-2');
      h.worker.status = 200;
      expect(await h.deleted()).toEqual([]);
      expect((await h.store.byZoomUser('u-1')).map(({ ownerRef }) => ownerRef)).toEqual(['owner-2', 'owner-3']);
      expect(await h.store.get('owner-2')).toEqual(anew);
    });

    it('keeps its record for two hours, longer than any delivery of the event may take, then lets it go, and names nobody in it', async () => {
      const h = grants();
      await h.connect('owner-1');
      h.now.t += MINUTE;
      const asked = h.now.t;
      expect(await h.tokens.disconnect('owner-1')).toBe(true);
      const records = async () => (await h.inbox.pending()).filter((entry) => entry.value.rawBody === '');
      expect(await records()).toHaveLength(1);
      expect(JSON.stringify(await records())).not.toMatch(/u-1|account-1|owner-1|access-1|refresh-1/);
      // the latest end that counts as our doing, and the oldest delivery of it the provider takes
      const latest = h.removal(asked + 5 * MINUTE);
      h.now.t = asked + 95 * MINUTE;
      await h.deliver(latest);
      expect(await h.deleted()).toEqual([]);
      h.now.t = asked + 120 * MINUTE;
      await h.provider.drainInbox();
      expect(await records()).toHaveLength(1);
      h.now.t += 1;
      await h.provider.drainInbox();
      expect(await records()).toEqual([]);
    });

    it('says in lines with no id what Zoom answered and whose the event was, and says nothing more to a logger that takes warnings alone', async () => {
      const lines: Array<{ line: string; fields: unknown }> = [];
      const warned: string[] = [];
      const warn = (line: string): void => { warned.push(line); };
      const h = grants({ warn, info: (line, fields) => { lines.push({ line, fields }); } });
      const first = await h.connect('owner-1');
      await h.tokens.disconnect('owner-1');
      h.now.t += 300;
      await h.deliver(h.removal());
      await h.deleted();
      // the person connects again, and removes the app in Zoom three minutes after the disconnect
      const second = await h.connect('owner-1');
      h.now.t += 179_700;
      await h.deliver(h.removal());
      await h.deleted();
      await h.connect('owner-1');
      h.zoom.answer = () => new Response('<html></html>', { status: 502 });
      await h.tokens.disconnect('owner-1');
      expect(lines.map(({ fields }) => fields)).toEqual([
        { state: 'revocation', outcome: 'ended' },
        { state: 'own_revocation', ms: 300 },
        { state: 'removal_after_own', ms: 180_000 },
        { state: 'revocation', outcome: 'unknown', status: 502 },
      ]);
      for (const id of ['u-1', 'account-1', 'owner-1', first.generation, second.generation, 'own-revocation:']) expect(JSON.stringify(lines)).not.toContain(id);
      const quiet = grants({ warn });
      await quiet.connect('owner-1');
      expect(await quiet.tokens.disconnect('owner-1')).toBe(true);
      await quiet.deliver(quiet.removal());
      expect(await quiet.deleted()).toEqual([]);
      expect(warned).toEqual([]);
    });

    it("has the host delete for a person's removal when no disconnect of theirs is near: none, another person's, one that waits for its runs, one more than five minutes before", async () => {
      const near: Array<[string, (h: ReturnType<typeof grants>) => Promise<{ ownerRef: string; generation: string }>]> = [
        ['none', (h) => h.connect('owner-1')],
        ["another person's", async (h) => {
          const held = await h.connect('owner-1');
          await h.connect('owner-2', 'u-2');
          await h.tokens.disconnect('owner-2');
          return held;
        }],
        ['one that waits for its runs', async (h) => {
          const held = await h.connect('owner-1');
          await h.store.withRefreshLease('owner-1', (locked) => locked.markClosing('owner-1', held.generation));
          return held;
        }],
        ['one more than five minutes before', async (h) => {
          const held = await h.connect('owner-1');
          await h.connect('owner-2');
          await h.tokens.disconnect('owner-2');
          h.now.t += 5 * MINUTE + 1;
          return held;
        }],
      ];
      for (const [disconnect, arrange] of near) {
        const h = grants();
        const { ownerRef, generation } = await arrange(h);
        await h.deliver(h.removal());
        expect({ disconnect, deleted: await h.deleted(), left: await h.store.byZoomUser('u-1') })
          .toEqual({ disconnect, deleted: [{ zoomUserId: 'u-1', connections: [{ ownerRef, generation }] }], left: [] });
      }
    });

    it('has the host delete for a removal that came before our disconnect began, also when it is acted on after', async () => {
      const h = grants();
      const { ownerRef, generation } = await h.connect('owner-1');
      h.host.waits = true;
      await h.deliver(h.removal());
      await expect(h.provider.drainInbox()).rejects.toThrow('a removal of the app failed');
      h.now.t += 1_000;
      expect(await h.tokens.disconnect('owner-1')).toBe(true);
      h.host.waits = false;
      expect(await h.deleted()).toEqual([{ zoomUserId: 'u-1', connections: [{ ownerRef, generation }] }]);
    });

    it("has the host delete for a removal after Zoom refused a token that the person's later connection had replaced", async () => {
      const h = grants();
      await h.connect('owner-1');
      h.now.t += MINUTE;
      const { ownerRef, generation } = await h.connect('owner-2');
      h.now.t += MINUTE;
      h.zoom.answer = () => json(200, { status: false, errorCode: -1, errorMessage: '500 Internal Server Error', result: null });
      expect(await h.tokens.disconnect('owner-1')).toBe(true);
      h.now.t += 2_000;
      await h.deliver(h.removal());
      expect(await h.deleted()).toEqual([{ zoomUserId: 'u-1', connections: [{ ownerRef, generation }] }]);
    });

    it('has the host delete for a removal after a disconnect that failed before Zoom was asked', async () => {
      const h = grants();
      const { ownerRef, generation } = await h.connect('owner-1');
      const lease = vi.spyOn(h.store, 'withRefreshLease');
      const accept = h.inbox.accept.bind(h.inbox);
      h.inbox.accept = async (entry) => { lease.mockRejectedValue(new Error('no connection to the database in time')); return accept(entry); };
      await expect(h.tokens.disconnect('owner-1')).rejects.toThrow('no connection to the database in time');
      expect(h.zoom.revoked).toEqual([]);
      h.inbox.accept = accept;
      lease.mockRestore();
      // the person sees that it failed, and removes the app in Zoom
      h.now.t += 2 * MINUTE;
      await h.deliver(h.removal());
      expect(await h.deleted()).toEqual([{ zoomUserId: 'u-1', connections: [{ ownerRef, generation }] }]);
      expect(await h.store.get('owner-1')).toBeUndefined();
    });

    it("has the host delete what another owner's runs kept for a removal whose first delivery failed and whose next came after a disconnect, unless it was made in the minute before that", async () => {
      for (const [before, asked] of [[2 * MINUTE, true], [MINUTE + 1_000, true], [MINUTE, false]] as const) {
        const h = grants();
        await h.connect('owner-1');
        const { ownerRef, generation } = await h.connect('owner-2');
        h.now.t += MINUTE;
        const body = h.removal(); // the host is not there to take it, and Zoom sends it again five minutes later
        h.now.t += before;
        await h.tokens.disconnect('owner-1');
        h.now.t += 5 * MINUTE - before;
        await h.deliver(body);
        expect({ before, deleted: await h.deleted(), left: await h.store.byZoomUser('u-1') })
          .toEqual({ before, deleted: asked ? [{ zoomUserId: 'u-1', connections: [{ ownerRef, generation }] }] : [], left: [] });
      }
    });

    /** Disconnects owner-1 while a dispatch holds that owner's lease for forty seconds; `meanwhile` happens five seconds in. */
    async function disconnectSlowly(h: ReturnType<typeof grants>, meanwhile: () => Promise<unknown>): Promise<void> {
      let release = (): void => undefined;
      const dispatch = h.store.withRefreshLease('owner-1', () => new Promise<void>((resolve) => { release = resolve; }));
      const disconnected = h.tokens.disconnect('owner-1');
      await new Promise((resolve) => setTimeout(resolve, 0)); // it has come as far as it can without the lease
      h.now.t += 5_000;
      await meanwhile();
      h.now.t += 35_000;
      release();
      await dispatch;
      await disconnected;
    }

    it('has the host delete nothing when our own disconnect waited for the lease, and another owner connected the same Zoom account in that time', async () => {
      const h = grants();
      await h.connect('owner-1');
      h.now.t += MINUTE;
      h.zoom.before = () => h.deliver(h.removal());
      await disconnectSlowly(h, () => h.connect('owner-2'));
      expect(h.zoom.revoked).toEqual(['access-1']);
      expect(await h.deleted()).toEqual([]);
      expect(await h.store.byZoomUser('u-1')).toEqual([]);
    });

    it('has the host delete for a removal that a person made while our disconnect waited for the lease', async () => {
      const h = grants();
      const { ownerRef, generation } = await h.connect('owner-1');
      h.now.t += MINUTE;
      await disconnectSlowly(h, () => h.deliver(h.removal()));
      expect(await h.deleted()).toEqual([{ zoomUserId: 'u-1', connections: [{ ownerRef, generation }] }]);
      expect(await h.store.get('owner-1')).toBeUndefined();
    });

    it('has the host delete for a removal by a person who had connected again ten seconds before', async () => {
      const h = grants();
      await h.connect('owner-1');
      await h.tokens.disconnect('owner-1');
      h.now.t += 39_000;
      const { ownerRef, generation } = await h.connect('owner-1');
      h.now.t += 10_000;
      await h.deliver(h.removal());
      expect(await h.deleted()).toEqual([{ zoomUserId: 'u-1', connections: [{ ownerRef, generation }] }]);
    });

    it("has the host delete nothing when Zoom's clock runs ahead of ours and another owner connected the same Zoom account a second after our disconnect began", async () => {
      const h = grants();
      const ahead = 30_000; // Zoom's clock against the provider's, inside the minute a delivery may be ahead by
      await h.connect('owner-1');
      h.now.t += MINUTE;
      h.zoom.before = async () => {
        h.now.t += 1_000;
        await h.connect('owner-2');
        h.now.t += 1_000;
        await h.deliver(h.removal(h.now.t + ahead), h.provider, h.now.t + ahead);
      };
      expect(await h.tokens.disconnect('owner-1')).toBe(true);
      expect(await h.deleted()).toEqual([]);
    });

    it("has the host delete for a removal a person made two minutes before our disconnect began, though Zoom dated and sent its event after that", async () => {
      const h = grants();
      const { ownerRef, generation } = await h.connect('owner-1');
      h.now.t += MINUTE;
      const removedAt = h.now.t;
      h.now.t += 2 * MINUTE;
      h.zoom.before = async () => {
        h.now.t += 1_000;
        // the event's own time trails the removal it names: the grant ended at the earlier of the two
        await h.deliver(JSON.stringify({ event: 'app_deauthorized', event_ts: h.now.t,
          payload: { user_id: 'u-1', account_id: 'account-1', client_id: 'client-id-1', signature: 'end-late', deauthorization_time: new Date(removedAt).toISOString() } }));
      };
      expect(await h.tokens.disconnect('owner-1')).toBe(true);
      expect(await h.deleted()).toEqual([{ zoomUserId: 'u-1', connections: [{ ownerRef, generation }] }]);
    });

    // AgentOS's inbox lets its database count no changes, and answers false then for an entry it stored
    it('disconnects on an inbox whose database counts no changes', async () => {
      const h = grants();
      const accept = h.inbox.accept.bind(h.inbox);
      h.inbox.accept = async (entry) => { await accept(entry); return false; };
      await h.connect('owner-1');
      expect(await h.tokens.disconnect('owner-1')).toBe(true);
      expect(h.zoom.revoked).toEqual(['access-1']);
      expect(await h.store.get('owner-1')).toBeUndefined();
    });
  });
});

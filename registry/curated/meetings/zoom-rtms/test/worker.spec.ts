import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { zoomWebhookSignature } from '../src/webhook.js';
import type { PublisherLike } from '../src/worker/publisher-like.js';
import { RunStateFiles, type PersistedRun } from '../src/worker/runs.js';
import { ZoomMediaWorker, type ZoomMediaWorkerOptions } from '../src/worker/server.js';
import { FAKE_IDS, FakeRtms, tone, until } from './fake-zoom.js';

const SECRET = 'not-a-real-secret';

/** The host's events route: it keeps what it is posted. */
class FakeProduct {
  /** Every post as it arrived, with the status this host answered it. */
  readonly posts: Array<{ path: string; headers: IncomingHttpHeaders; raw: string; body: Record<string, any>; status: number }> = [];
  status = 200;
  /** An answer of its own for some posts, read from the body; `status` answers the rest. */
  answer?: (body: Record<string, any>) => number | undefined;
  url = '';
  private server: Server | undefined;

  async start(): Promise<void> {
    this.server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        const body = JSON.parse(raw) as Record<string, any>;
        const status = this.answer?.(body) ?? this.status;
        this.posts.push({ path: request.url ?? '', headers: request.headers, raw, body, status });
        response.writeHead(status, { 'content-type': 'application/json' });
        response.end('{"ok":true}');
      });
    });
    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => this.server?.close(() => resolve()) ?? resolve());
  }

  /** What arrived, in order: a report by its event, one of Zoom's bodies as `zoom:<event>`. */
  events(): string[] {
    return this.posts.map((post) => (post.body.type === 'report' ? String(post.body.event) : `zoom:${String(post.body.event)}`));
  }

  reports(): Array<Record<string, any>> {
    return this.posts.filter((post) => post.body.type === 'report').map((post) => post.body);
  }
}

/** A publisher that keeps what it was given while it was publishing, and counts what it was given while it was not. */
class FakePublisher implements PublisherLike {
  connected = false;
  publishing = false;
  closed = false;
  failConnect = false;
  beforeConnect?: () => Promise<void>;
  beforeStart?: () => Promise<void>;
  dropped = 0;
  /** Calls of `suspend` and `close`. The worker fences capture before it makes either. */
  stops = 0;
  readonly pushed: Int16Array[] = [];
  readonly speakers: string[] = [];

  async connect(): Promise<void> {
    await this.beforeConnect?.();
    if (this.failConnect) throw new Error('no room');
    this.connected = true;
  }
  async start(): Promise<void> {
    await this.beforeStart?.();
    this.publishing = true;
  }
  async suspend(): Promise<void> {
    this.stops += 1;
    this.publishing = false;
  }
  push(samples: Int16Array): void {
    if (this.publishing) this.pushed.push(samples);
    else this.dropped += 1;
  }
  speaker(name: string): void {
    if (this.publishing) this.speakers.push(name);
  }
  async close(): Promise<void> {
    this.stops += 1;
    this.publishing = false;
    this.closed = true;
  }
}

/** A logger that keeps each line's fields with its level. */
function logInto(lines: Array<Record<string, unknown>>): NonNullable<ZoomMediaWorkerOptions['logger']> {
  return {
    info: (_message, fields) => { lines.push({ level: 'info', ...fields }); },
    warn: (_message, fields) => { lines.push({ level: 'warn', ...fields }); },
  };
}

describe('ZoomMediaWorker', () => {
  let fake: FakeRtms;
  let product: FakeProduct;
  let worker: ZoomMediaWorker;
  let publishers: FakePublisher[];
  let failNextConnect: boolean;
  let clock: { t: number };
  let folders: string[];

  const make = (over: Partial<ZoomMediaWorkerOptions> = {}): ZoomMediaWorker =>
    new ZoomMediaWorker({
      workerId: 'w1',
      slots: 2,
      clientToken: 'client-credential',
      clientId: FAKE_IDS.clientId,
      clientSecret: FAKE_IDS.clientSecret,
      webhookSecret: SECRET,
      listen: { host: '127.0.0.1', port: 0 },
      reportOrigin: product.url,
      makePublisher: () => {
        const publisher = new FakePublisher();
        publisher.failConnect = failNextConnect;
        publishers.push(publisher);
        return publisher;
      },
      stream: { connect: fake.connect, reconnect: { baseMs: 10, maxMs: 40, signalingWindowMs: 400, mediaWindowMs: 400 } },
      startWaitMs: 300,
      heartbeatMs: 40,
      usageMs: 50,
      retryMs: 5,
      clock: () => clock.t,
      ...over,
    });

  beforeEach(async () => {
    fake = new FakeRtms();
    product = new FakeProduct();
    publishers = [];
    failNextConnect = false;
    clock = { t: 1_000_000 };
    folders = [];
    await fake.start();
    await product.start();
    worker = make();
    await worker.start();
  });
  afterEach(async () => {
    await worker.stop();
    await fake.stop();
    await product.stop();
    for (const folder of folders) rmSync(folder, { recursive: true, force: true });
  });

  const call = (method: string, path: string, body?: unknown, token = 'client-credential', headers: Record<string, string> = {}) =>
    fetch(`${worker.url}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...headers },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });
  const startBody = (runId = 'run-1', over: Record<string, unknown> = {}) => ({
    runId,
    connectionGeneration: 'connection-1', connectionCreatedAt: 0,
    runGeneration: `generation-${runId}`, requestedAt: clock.t,
    meetingNumber: '81234567890',
    zoomUserId: 'u-1',
    livekit: { url: 'wss://lk.example.test', token: 'jwt', identity: 'bot' },
    workerToken: 'tok-tok-tok-tok-tok',
    reportUrl: `${product.url}/events/zoom-rtms/${runId}`,
    totalMs: 14_400_000,
    ...over,
  });
  const startedBody = (over: Record<string, unknown> = {}) =>
    JSON.stringify({ event: 'meeting.rtms_started', event_ts: clock.t, payload: { meeting_uuid: 'm-uuid', operator_id: 'u-1', rtms_stream_id: 's-1', meeting_id: 81234567890, account_id: 'a-1', is_original_host: true, server_urls: fake.serverUrls, ...over } });
  const stoppedBody = (reason: number) => JSON.stringify({ event: 'meeting.rtms_stopped', event_ts: clock.t + 1000, payload: { meeting_uuid: 'm-uuid', rtms_stream_id: 's-1', stop_reason: reason } });
  const fromZoom = (body: string, signedBody = true) =>
    call('POST', '/zoom/webhook', body, 'client-credential', signedBody ? { 'x-zm-signature': zoomWebhookSignature(SECRET, String(Math.floor(clock.t / 1000)), body), 'x-zm-request-timestamp': String(Math.floor(clock.t / 1000)) } : {});
  /** A run accepted, its stream started by Zoom and connected, its first heartbeat reported. */
  async function streaming(runId = 'run-1'): Promise<void> {
    expect((await call('POST', '/runs', startBody(runId))).status).toBe(201);
    expect(await (await fromZoom(startedBody())).json()).toEqual({ matched: true });
    await fake.ready();
    await until(() => product.events().includes('monitor_heartbeat'));
  }

  /** Tells the run to leave and holds its end at its first step, the publisher's close: the run is ending and its stream is still open. */
  async function heldWhileLeaving(): Promise<{ release: () => void; leaving: Promise<Response> }> {
    let release!: () => void;
    let closing = false;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const publisher = publishers[0];
    const close = publisher.close.bind(publisher);
    publisher.close = async () => { closing = true; await held; await close(); };
    const leaving = call('POST', '/runs/run-1/command', { name: 'leave', reason: 'stopped_by_participant' });
    await until(() => closing);
    return { release, leaving };
  }
  /** Resolves once the worker counts the stream of a run it holds as closed, which it does as it reads Zoom's word of the stream's end. */
  async function closureConfirmed(runId = 'run-1'): Promise<void> {
    const started = Date.now();
    for (;;) {
      const held = await (await call('GET', '/runs')).json() as Array<{ runId: string; supplierUsage?: { final?: boolean } }>;
      if (held.some((run) => run.runId === runId && run.supplierUsage?.final === true)) return;
      if (Date.now() - started > 15_000) throw new Error('timed out waiting');
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }
  /** Resolves once the worker holds no run. */
  async function released(): Promise<void> {
    const started = Date.now();
    while (((await (await call('GET', '/runs')).json()) as unknown[]).length > 0) {
      if (Date.now() - started > 15_000) throw new Error('timed out waiting');
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }
  /** What the stop commands the host took carried, in order. */
  const stopsTaken = (): unknown[] => product.posts.filter((post) => post.status === 200 && post.body.event === 'stop_command').map((post) => post.body.data);

  it.each(['suspendCapture', 'leave', 'kill'] as const)('fences a start paused before publication when %s arrives', async (name) => {
    await streaming();
    let resume!: () => void;
    let entered = false;
    publishers[0].beforeStart = () => { entered = true; return new Promise<void>((resolve) => { resume = resolve; }); };
    const starting = call('POST', '/runs/run-1/command', { name: 'startCapture' });
    await until(() => entered, 10_000);
    const stopping = call('POST', '/runs/run-1/command', { name, reason: 'stopped_by_owner' });
    // the start goes on once the worker has fenced it, which it does before it suspends or closes the publisher
    await until(() => publishers[0].stops > 0, 10_000);
    resume();
    expect((await starting).status).toBe(409);
    expect((await stopping).status).toBe(200);
    expect(publishers[0].publishing).toBe(false);
    expect(product.events()).not.toContain('capture_started');
    if (name !== 'suspendCapture') {
      expect((await call('POST', '/runs/run-1/command', { name: 'startCapture' })).status).not.toBe(200);
    }
  }, 20_000);

  it('reserves slots synchronously and shares duplicate pending registrations', async () => {
    let resume!: () => void;
    let entered = false;
    const gate = new Promise<void>((resolve) => { resume = resolve; });
    await worker.stop();
    worker = make({ slots: 1, makePublisher: () => {
      const publisher = new FakePublisher();
      publisher.beforeConnect = () => { entered = true; return gate; };
      publishers.push(publisher);
      return publisher;
    } });
    await worker.start();
    const first = call('POST', '/runs', startBody());
    await until(() => entered);
    const duplicate = call('POST', '/runs', startBody());
    expect((await call('POST', '/runs', startBody('run-2'))).status).toBe(409);
    expect(publishers).toHaveLength(1);
    expect(await (await call('POST', '/drain')).json()).toEqual({ draining: true, runs: 1 });
    expect((await call('POST', '/runs', startBody('run-3'))).status).toBe(503);
    resume();
    expect((await first).status).toBe(201);
    expect((await duplicate).status).toBe(201);
  });

  it('authenticates drain and closes admission before counting pending registrations', async () => {
    expect((await call('POST', '/drain', undefined, 'wrong')).status).toBe(401);
    await streaming();
    expect(await (await call('POST', '/drain')).json()).toEqual({ draining: true, runs: 1 });
    expect((await call('POST', '/runs', startBody('run-2'))).status).toBe(503);
    await call('POST', '/runs/run-1/command', { name: 'leave' });
    await until(() => product.events().includes('done'));
    await until(asyncCountZero);
    expect(await (await call('POST', '/drain')).json()).toEqual({ draining: true, runs: 0 });
    function asyncCountZero(): boolean { return publishers[0].closed && product.events().includes('done'); }
  });

  it('retains the speaker observed before capture and publishes it at the opening', async () => {
    await streaming();
    fake.sendSpeaker('Speaker A');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(publishers[0].speakers).toEqual([]);
    await call('POST', '/runs/run-1/command', { name: 'startCapture' });
    expect(publishers[0].speakers).toEqual(['Speaker A']);
  });

  it('retains ordered terminal reports across more than three failures and a restart', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'rtms-reports-')); folders.push(folder);
    await worker.stop(); worker = make({ stateDir: folder }); await worker.start();
    await streaming();
    product.status = 503;
    await call('POST', '/runs/run-1/command', { name: 'leave' });
    // Reports leave in order and only the head is retried, so the report the host keeps refusing is whichever one met the
    // 503 first: a heartbeat or a usage report, by the timers' phase. The case counts the refused attempts, not one event.
    await until(() => product.posts.filter((post) => post.status === 503).length > 3, 10_000);
    expect(readdirSync(folder)).toContain('run-1.json');
    await worker.stop(); worker = make({ stateDir: folder }); await worker.start();
    product.status = 200;
    await until(() => product.events().includes('done'));
    await until(() => !existsSync(join(folder, 'run-1.json')));
    const terminal = product.reports().filter((post) => post.event === 'left' || post.event === 'done');
    expect(terminal.map((post) => post.event)).toEqual(['left', 'done']);
    expect(terminal[1].seq).toBe(terminal[0].seq + 1);
  }, 20_000);

  it('posts once a report the host refuses, as its route does once the run has ended there, and holds the run no more', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'rtms-refused-')); folders.push(folder);
    await worker.stop(); worker = make({ stateDir: folder }); await worker.start();
    await streaming();
    // the host's manager settles a run on its left report; its route then answers 401 to the run's reports
    product.answer = (body) => (body.event === 'done' ? 401 : undefined);
    await call('POST', '/runs/run-1/command', { name: 'leave', reason: 'stopped_by_owner' });
    await until(() => !existsSync(join(folder, 'run-1.json')));
    expect(await (await call('GET', '/capacity')).json()).toEqual({ workerId: 'w1', slots: 2, busy: 0 });
    expect(product.posts.filter((post) => post.body.event === 'done').map((post) => post.status)).toEqual([401]);
  });

  it("reads each of the host's answers to its end, a refusal's among them, so the connection is let go", async () => {
    const answers: Response[] = [];
    await worker.stop();
    worker = make({ fetchImpl: async (input, init) => {
      const answer = await fetch(input, init);
      answers.push(answer);
      return answer;
    } });
    await worker.start();
    await streaming();
    // the host settles the run on its left report and refuses what follows; every answer carries a body
    product.answer = (body) => (body.event === 'done' ? 401 : undefined);
    await call('POST', '/runs/run-1/command', { name: 'leave', reason: 'stopped_by_owner' });
    await until(() => product.posts.some((post) => post.body.event === 'done'));
    await until(() => answers.length === product.posts.length && answers.every((answer) => answer.bodyUsed), 10_000);
    expect(answers.length).toBeGreaterThan(4);
  });

  it.each([408, 429])('tries a report again when the host answers %i, and posts the rest in order once it takes it', async (status) => {
    await streaming();
    let answered = 0;
    product.answer = (body) => {
      if (body.event !== 'left' || answered === 2) return undefined;
      answered += 1;
      return status;
    };
    await call('POST', '/runs/run-1/command', { name: 'leave', reason: 'stopped_by_owner' });
    await until(() => product.events().includes('done'));
    expect(product.posts.filter((post) => post.body.event === 'left').map((post) => post.status)).toEqual([status, status, 200]);
    expect(product.events().slice(-2)).toEqual(['left', 'done']);
  });

  it('does not attach a completed stream replay to the next run', async () => {
    await streaming();
    const old = startedBody();
    await call('POST', '/runs/run-1/command', { name: 'leave' });
    await until(() => product.events().includes('done'));
    clock.t += 2000;
    expect((await call('POST', '/runs', startBody('run-2'))).status).toBe(201);
    await fromZoom(old);
    expect((await (await call('GET', '/runs')).json()).find((run: { runId: string }) => run.runId === 'run-2').state).toBe('waiting');
    expect(publishers[1].publishing).toBe(false);
  });

  it('answers its health to anyone and everything else to the credential alone', async () => {
    expect((await fetch(`${worker.url}/health`)).status).toBe(200);
    expect((await call('GET', '/runs', undefined, 'wrong')).status).toBe(401);
    expect((await call('POST', '/runs', startBody(), 'wrong')).status).toBe(401);
    expect((await fromZoom(startedBody())).status).toBe(200);
    expect((await fetch(`${worker.url}/zoom/webhook`, { method: 'POST', body: startedBody() })).status).toBe(401);
  });

  it('accepts a run and joins its room at once; refuses another origin for its reports, an id that is not one, and a run beyond its slots', async () => {
    expect((await call('POST', '/runs', startBody('run-1', { reportUrl: 'https://elsewhere.example.test/x' }))).status).toBe(400);
    expect((await call('POST', '/runs', startBody('../x'))).status).toBe(400);
    expect(publishers.length).toBe(0);
    expect((await call('POST', '/runs', startBody('run-1'))).status).toBe(201);
    expect((await call('POST', '/runs', startBody('run-1'))).status).toBe(201); // a dispatch tried again answers the run already held
    expect(publishers.length).toBe(1);
    expect(publishers[0].connected).toBe(true);
    expect((await call('POST', '/runs', startBody('run-2', { meetingNumber: '81234567891' }))).status).toBe(201);
    expect((await call('POST', '/runs', startBody('run-3', { meetingNumber: '81234567892' }))).status).toBe(409);
    expect(await (await call('GET', '/capacity')).json()).toEqual({ workerId: 'w1', slots: 2, busy: 2 });
    expect(await (await call('GET', '/runs')).json()).toMatchObject([
      { runId: 'run-1', state: 'waiting', startedAt: 1_000_000, seconds: 0, supplierUsage: { streamSeconds: 0, captureSeconds: 0, final: false } },
      { runId: 'run-2', state: 'waiting', startedAt: 1_000_000, seconds: 0, supplierUsage: { streamSeconds: 0, captureSeconds: 0, final: false } },
    ]);
  });

  it('answers 503 and holds nothing when the room cannot be reached', async () => {
    failNextConnect = true;
    expect((await call('POST', '/runs', startBody())).status).toBe(503);
    expect(await (await call('GET', '/runs')).json()).toEqual([]);
  });

  it("matches Zoom's started event to the waiting run by its meeting and its operator, forwards it first with the run's token and Zoom's headers, then reports the stream in order", async () => {
    await streaming();
    // a usage report may fall anywhere among them: the order asserted is of the others
    expect(product.events().filter((event) => event !== 'usage').slice(0, 4)).toEqual(['zoom:meeting.rtms_started', 'in_call', 'notice_posted', 'monitor_heartbeat']);
    const forwarded = product.posts.find((post) => post.body.event === 'meeting.rtms_started')!;
    expect(forwarded.path).toBe('/events/zoom-rtms/run-1');
    expect(forwarded.raw).toBe(startedBody());
    expect(forwarded.headers.authorization).toBe('Bearer tok-tok-tok-tok-tok');
    expect(forwarded.headers['x-zm-signature']).toBe(zoomWebhookSignature(SECRET, String(Math.floor(clock.t / 1000)), startedBody()));
    expect(forwarded.headers['x-zm-request-timestamp']).toBe(String(Math.floor(clock.t / 1000)));
    const reports = product.reports();
    expect(reports.map((report) => report.seq)).toEqual(reports.map((_, index) => index + 1));
    expect(reports.find((report) => report.event === 'in_call')).toMatchObject({ type: 'report', runId: 'run-1', workerId: 'w1', at: 1_000_000 });
    expect(product.posts.every((post) => post.headers.authorization === 'Bearer tok-tok-tok-tok-tok')).toBe(true);
    expect(await (await call('GET', '/runs')).json()).toMatchObject([{ runId: 'run-1', state: 'streaming', startedAt: 1_000_000, seconds: 0, supplierUsage: { streamSeconds: 0, captureSeconds: 0, final: false } }]);
  });

  it('publishes nothing until it is told to capture, then the audio and the speaker, and nothing again once suspended', async () => {
    await streaming();
    fake.sendSpeaker('Speaker A');
    fake.keepAlive(42); // answered after the speaker on the same connection: once it is, the speaker was read
    fake.sendAudio(tone(1)[0]);
    await until(() => publishers[0].dropped === 1 && fake.signalingReceived.some((message) => message.msg_type === 13 && message.timestamp === 42));
    expect(publishers[0].pushed).toEqual([]);
    expect(await (await call('POST', '/runs/run-1/command', { name: 'startCapture' })).json()).toEqual({ closed: false });
    await until(() => product.events().includes('capture_started'));
    expect(publishers[0].speakers).toEqual(['Speaker A']);
    fake.sendSpeaker('Speaker B');
    fake.sendAudio(tone(1)[0]);
    await until(() => publishers[0].pushed.length === 1 && publishers[0].speakers.length === 2);
    expect(publishers[0].speakers).toEqual(['Speaker A', 'Speaker B']);
    await call('POST', '/runs/run-1/command', { name: 'suspendCapture' });
    await until(() => product.events().includes('capture_suspended'));
    fake.sendAudio(tone(1)[0]);
    await until(() => publishers[0].dropped === 2);
    expect(publishers[0].pushed.length).toBe(1);
  });

  it("ends a run the host stopped from Zoom with a stop command, then left and done, and holds it no more", async () => {
    await streaming();
    clock.t += 90_000;
    fake.terminate(1);
    await until(() => product.events().includes('done'));
    const events = product.events();
    expect(events.slice(events.indexOf('stop_command'))).toEqual(['stop_command', 'usage', 'left', 'done']);
    expect(product.reports().find((report) => report.event === 'left')).toMatchObject({ data: { reason: 'stopped_by_participant', seconds: 90 } });
    expect(product.reports().filter((report) => report.event === 'usage').at(-1)?.data.supplierUsage).toEqual({ streamSeconds: 90, captureSeconds: 0, final: true });
    expect(publishers[0].closed).toBe(true);
    expect(await (await call('GET', '/runs')).json()).toEqual([]);
    // Zoom's own webhook of the same stop arrives after: the run is gone and nothing more is posted
    const before = product.posts.length;
    expect(await (await fromZoom(stoppedBody(1))).json()).toEqual({ matched: false });
    expect(product.posts.length).toBe(before);
  });

  // the stream's own connection tells the worker, which forgets the run before Zoom's webhook of the same stop comes
  it.each([
    [8, { revoked: true }],
    [1, undefined],
    [7, undefined],
  ])('says in its stop command whether Zoom revoked the stream, for stop reason %i', async (reason, data) => {
    await streaming();
    fake.terminate(reason);
    await until(() => product.events().includes('done'));
    expect(product.reports().filter((report) => report.event === 'stop_command').map((report) => report.data)).toEqual([data]);
  });

  it("forwards Zoom's signed stop before its own reports when the webhook is the first to tell it", async () => {
    await streaming();
    expect(await (await fromZoom(stoppedBody(8))).json()).toEqual({ matched: true, revokedRun: 'run-1' });
    await until(() => product.events().includes('done'));
    const events = product.events();
    expect(events.slice(events.indexOf('zoom:meeting.rtms_stopped'))).toEqual(['zoom:meeting.rtms_stopped', 'stop_command', 'usage', 'left', 'done']);
  });

  // a run told to leave keeps what it took when its host sent it so: a stream Zoom revokes meanwhile is deleted all the same
  it.each(["the stream's connection", "Zoom's webhook"] as const)('says that Zoom revoked the stream when %s tells it while the run is already ending', async (source) => {
    await streaming();
    const { release, leaving } = await heldWhileLeaving();
    if (source === "Zoom's webhook") expect(await (await fromZoom(stoppedBody(8))).json()).toEqual({ matched: true, revokedRun: 'run-1' });
    else fake.terminate(8);
    await closureConfirmed();
    release();
    await leaving;
    await until(() => product.events().includes('done'));
    expect(stopsTaken()).toEqual([{ revoked: true }]);
    // it leaves before the run's end, so the host deletes what the run took before it settles the run
    const events = product.events();
    expect(events.slice(events.indexOf('stop_command'))).toEqual(['stop_command', 'usage', 'left', 'done']);
    expect(product.reports().find((report) => report.event === 'left')).toMatchObject({ data: { reason: 'stopped_by_participant' } });
  });

  // Zoom may end the stream itself while the worker's close request is on its way: its reason then comes with no end of the stream's own
  it.each<[number, unknown[]]>([
    [8, [{ revoked: true }]],
    [6, []],
  ])("says that Zoom revoked the stream, and that alone, when its close request is answered with the stream's end for stop reason %i", async (reason, stops) => {
    await streaming();
    fake.closeAnsweredWithStop = reason;
    expect(await (await call('POST', '/runs/run-1/command', { name: 'leave', reason: 'stopped_by_participant' })).json()).toMatchObject({ closed: true });
    await until(() => product.events().includes('done'));
    expect(stopsTaken()).toEqual(stops);
    expect(product.events().slice(reason === 8 ? -4 : -3)).toEqual([...(reason === 8 ? ['stop_command'] : []), 'usage', 'left', 'done']);
  });

  it("keeps Zoom's word that it revoked the stream when the session's stop follows it and names no reason", async () => {
    await streaming();
    fake.closeAnsweredWithStop = 8;
    fake.sessionStopAfterEnd = true;
    await call('POST', '/runs/run-1/command', { name: 'leave', reason: 'stopped_by_participant' });
    await until(() => product.events().includes('done'));
    expect(stopsTaken()).toEqual([{ revoked: true }]);
  });

  it('says once that Zoom revoked the stream when the connection and then the webhook tell of the same stop', async () => {
    await streaming();
    // the host does not take the run's last report yet, so the worker still holds the run when Zoom's webhook comes
    product.answer = (body) => (body.event === 'done' ? 503 : undefined);
    fake.terminate(8);
    await until(() => product.posts.some((post) => post.body.event === 'done'));
    expect(await (await fromZoom(stoppedBody(8))).json()).toEqual({ matched: true, revokedRun: 'run-1' });
    product.answer = undefined;
    await until(() => product.events().includes('zoom:meeting.rtms_stopped'));
    expect(stopsTaken()).toEqual([{ revoked: true }]);
  });

  it("names the run in its answer as often as it is handed Zoom's word of a revocation, held or forgotten, and forwards that word once", async () => {
    await streaming();
    // the host does not take the run's last report yet: the run's end is queued before Zoom's webhook comes
    product.answer = (body) => (body.event === 'done' ? 503 : undefined);
    await call('POST', '/runs/run-1/command', { name: 'leave', reason: 'stopped_by_owner' });
    await until(() => product.posts.some((post) => post.body.event === 'done'));
    const told = async (): Promise<unknown> => (await fromZoom(stoppedBody(8))).json();
    // an answer may be lost on its way to the provider, which then hands the same delivery over again
    expect([await told(), await told()]).toEqual([{ matched: true, revokedRun: 'run-1' }, { matched: true, revokedRun: 'run-1' }]);
    product.answer = undefined;
    await until(() => stopsTaken().length > 0);
    await released();
    expect(product.events().filter((event) => event === 'zoom:meeting.rtms_stopped')).toHaveLength(1);
    expect(stopsTaken()).toEqual([{ revoked: true }]);
    expect(await told()).toEqual({ matched: false, revokedRun: 'run-1', told: true });
  });

  it('says it once when it starts again between the two, with the run in its state files', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'rtms-revoked-')); folders.push(folder);
    await worker.stop(); worker = make({ stateDir: folder }); await worker.start();
    await streaming();
    product.answer = (body) => (body.event === 'done' ? 503 : undefined);
    fake.terminate(8);
    await until(() => product.posts.some((post) => post.body.event === 'done'));
    // the run's last report is still owed when the worker stops, and Zoom's webhook of the stop comes to the one that starts
    await worker.stop(); worker = make({ stateDir: folder }); await worker.start();
    expect(await (await fromZoom(stoppedBody(8))).json()).toEqual({ matched: true, revokedRun: 'run-1' });
    product.answer = undefined;
    await until(() => product.events().includes('zoom:meeting.rtms_stopped'));
    await until(() => !existsSync(join(folder, 'run-1.json')));
    expect(stopsTaken()).toEqual([{ revoked: true }]);
  }, 20_000);

  // the worker closed the stream itself, so nothing on its connection gave a reason, and it forgot the run once the host
  // had its reports: Zoom's webhook alone tells of the revocation, and the worker has no token left to report it under
  it("names the run to the provider when Zoom's webhook says that the stream of a run it has forgotten was revoked, however often it is asked, after a restart too", async () => {
    const folder = mkdtempSync(join(tmpdir(), 'rtms-late-')); folders.push(folder);
    const lines: Array<Record<string, unknown>> = [];
    await worker.stop(); worker = make({ stateDir: folder, logger: logInto(lines) }); await worker.start();
    await streaming();
    expect(await (await call('POST', '/runs/run-1/command', { name: 'leave', reason: 'stopped_by_participant' })).json()).toMatchObject({ closed: true });
    await until(() => !existsSync(join(folder, 'run-1.json')));
    const posted = product.posts.length;
    const told = async (): Promise<unknown> => (await fromZoom(stoppedBody(8))).json();
    // the provider hands the delivery over again until its host has deleted what the run took: the answer stays the same
    expect([await told(), await told()]).toEqual([{ matched: false, revokedRun: 'run-1' }, { matched: false, revokedRun: 'run-1' }]);
    await worker.stop(); worker = make({ stateDir: folder, logger: logInto(lines) }); await worker.start();
    expect(await told()).toEqual({ matched: false, revokedRun: 'run-1' });
    expect(product.posts.length).toBe(posted);
    expect(readdirSync(folder)).toEqual(['receipts']);
    const line = { level: 'warn', event: 'zoom_media', state: 'revoked_after_end', run: 'run-1' };
    expect(lines.filter((candidate) => candidate.state === 'revoked_after_end')).toEqual([line, line, line]);
    // a stop of the same stream for another reason names no run, and neither does a revoked stream no run here held
    expect(await (await fromZoom(stoppedBody(1))).json()).toEqual({ matched: false });
    expect(await (await fromZoom(stoppedBody(8).replace('"s-1"', '"s-2"'))).json()).toEqual({ matched: false });
    expect(lines.filter((candidate) => candidate.state === 'revoked_after_end')).toHaveLength(3);
  }, 20_000);

  // a manager that does not read `revoked`, or drops a stop of a run that is over, takes the stop and deletes nothing, and
  // the host's route may refuse it: the run is named whatever the host answered, and a refusal told it nothing
  it.each<[number, { told?: true }, string[]]>([
    [200, { told: true }, []],
    [401, {}, ['run-1']],
  ])('names the run in that answer also when the host was told already and answered %i', async (status, told, late) => {
    const folder = mkdtempSync(join(tmpdir(), 'rtms-told-')); folders.push(folder);
    const lines: Array<Record<string, unknown>> = [];
    await worker.stop(); worker = make({ stateDir: folder, logger: logInto(lines) }); await worker.start();
    await streaming();
    product.answer = (body) => (body.event === 'stop_command' ? status : undefined);
    fake.terminate(8); // the connection tells it, the host answers the report, and the worker forgets the run
    await until(() => !existsSync(join(folder, 'run-1.json')));
    expect(product.posts.filter((post) => post.body.event === 'stop_command').map((post) => post.status)).toEqual([status]);
    expect(await (await fromZoom(stoppedBody(8))).json()).toEqual({ matched: false, revokedRun: 'run-1', ...told });
    expect(lines.filter((line) => line.state === 'revoked_after_end').map((line) => line.run)).toEqual(late);
  });

  // the provider proved the closure, so the worker left its own connection to Zoom open as it ended the run
  it('holds a run again that says Zoom revoked its stream once it was forgotten, until the host has taken that, and leaves no state file behind', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'rtms-again-')); folders.push(folder);
    await worker.stop(); worker = make({ stateDir: folder }); await worker.start();
    await streaming();
    expect(await (await call('POST', '/runs/run-1/command', { name: 'confirmClosed' })).json()).toMatchObject({ closed: true });
    await until(() => !existsSync(join(folder, 'run-1.json')));
    product.answer = (body) => (body.event === 'stop_command' ? 503 : undefined);
    fake.terminate(8);
    const tries = (): number => product.posts.filter((post) => post.body.event === 'stop_command').length;
    await until(() => tries() > 0);
    await until(() => tries() > 2, 2_000); // the retry timer ticks every five milliseconds here
    product.answer = undefined;
    await until(() => !existsSync(join(folder, 'run-1.json')));
    expect(stopsTaken()).toEqual([{ revoked: true }]);
    expect(await (await call('GET', '/runs')).json()).toEqual([]);
    expect(readdirSync(folder)).toEqual(['receipts']);
  });

  it('refuses a command whose run it forgot while the body was on its way, and leaves no state file behind', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'rtms-command-')); folders.push(folder);
    await worker.stop(); worker = make({ stateDir: folder }); await worker.start();
    await streaming();
    const body = JSON.stringify({ name: 'confirmClosed', reason: 'stopped_by_owner' });
    const slow = httpRequest(`${worker.url}/runs/run-1/command`, { method: 'POST', headers: { authorization: 'Bearer client-credential', 'content-type': 'application/json', 'content-length': body.length } });
    const answered = new Promise<number | undefined>((resolve, reject) => {
      slow.on('error', reject);
      slow.on('response', (response) => { response.resume(); resolve(response.statusCode); });
    });
    await new Promise<void>((resolve) => slow.write(body.slice(0, 8), () => resolve()));
    await new Promise((resolve) => setTimeout(resolve, 100)); // the worker has the request, and waits for the rest of its body
    await call('POST', '/runs/run-1/command', { name: 'leave', reason: 'stopped_by_owner' });
    await until(() => !existsSync(join(folder, 'run-1.json')));
    slow.end(body.slice(8));
    expect(await answered).toBe(404);
    expect(readdirSync(folder)).toEqual(['receipts']);
  });

  it("leaves no state file behind when the stream's own connection tells a stop once Zoom's webhook has and the run is forgotten", async () => {
    const folder = mkdtempSync(join(tmpdir(), 'rtms-forgotten-')); folders.push(folder);
    await worker.stop(); worker = make({ stateDir: folder }); await worker.start();
    await streaming();
    expect(await (await fromZoom(stoppedBody(8))).json()).toEqual({ matched: true, revokedRun: 'run-1' });
    await until(() => !existsSync(join(folder, 'run-1.json')));
    fake.terminate(8); // on the connection the worker still holds
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(readdirSync(folder)).toEqual(['receipts']);
    expect(stopsTaken()).toEqual([{ revoked: true }]);
  });

  it.each([
    [2, 'left', 'stopped_by_owner'],
    [3, 'left', 'ended'],
    [6, 'left', 'ended'],
    [13, 'crashed', 'stream_lost'],
  ] as const)('ends a run for stop reason %i as %s (%s), with no stop command', async (reason, event, word) => {
    await streaming();
    expect(await (await fromZoom(stoppedBody(reason))).json()).toEqual({ matched: true });
    await until(() => product.events().includes(event === 'left' ? 'done' : 'crashed'));
    expect(product.events()).toContain('zoom:meeting.rtms_stopped');
    expect(product.events()).not.toContain('stop_command');
    const report = product.reports().find((candidate) => candidate.event === event)!;
    expect(report.data).toMatchObject(event === 'left' ? { reason: word } : { message: word });
    expect(publishers[0].closed).toBe(true);
  });

  it('closes the stream over its own connection on a leave, and reports the reason it was given', async () => {
    await streaming();
    // a reason the meeting channel does not name is refused before anything is closed
    expect((await call('POST', '/runs/run-1/command', { name: 'leave', reason: 'went_home' })).status).toBe(400);
    expect(publishers[0].closed).toBe(false);
    clock.t += 30_000;
    expect(await (await call('POST', '/runs/run-1/command', { name: 'leave', reason: 'stopped_by_owner' })).json()).toMatchObject({ closed: true, supplierUsage: { streamSeconds: 30, captureSeconds: 0, final: true } });
    expect(fake.signalingReceived.at(-1)).toEqual({ msg_type: 21, rtms_stream_id: 's-1' });
    await until(() => product.events().includes('done'));
    expect(product.reports().find((report) => report.event === 'left')).toMatchObject({ data: { reason: 'stopped_by_owner', seconds: 30 } });
    expect((await call('POST', '/runs/run-1/command', { name: 'leave' })).status).toBe(404);
  });

  it('says it closed nothing on a leave before the stream arrived, and closes at once the stream that arrives later', async () => {
    await call('POST', '/runs', startBody());
    expect(await (await call('POST', '/runs/run-1/command', { name: 'leave', reason: 'stopped_by_owner' })).json()).toMatchObject({ closed: false });
    expect(product.events()).not.toContain('done');
    await call('POST', '/runs/run-1/command', { name: 'confirmClosed' });
    await until(() => product.events().includes('done'));
    expect(product.reports().find((report) => report.event === 'left')).toMatchObject({ data: { reason: 'stopped_by_owner', seconds: 0 } });
    expect(await (await fromZoom(startedBody())).json()).toEqual({ matched: false });
    await until(() => fake.signalingReceived.some((message) => message.msg_type === 21));
    expect(fake.mediaConnections).toBe(0);
  });

  it("takes back a run whose start failed after it was accepted: closes what it opened, reports nothing of the run's end, and holds it no more", async () => {
    const folder = mkdtempSync(join(tmpdir(), 'rtms-withdraw-')); folders.push(folder);
    await worker.stop(); worker = make({ stateDir: folder }); await worker.start();
    expect((await call('POST', '/runs', startBody())).status).toBe(201);
    // no stream reached the run, so the provider proves the closure through Zoom's API and says so
    expect(await (await call('POST', '/runs/run-1/command', { name: 'withdraw' })).json()).toMatchObject({ closed: false });
    expect(publishers[0].closed).toBe(true);
    expect(await (await call('POST', '/runs/run-1/command', { name: 'confirmClosed' })).json()).toMatchObject({ closed: true });
    await until(() => !existsSync(join(folder, 'run-1.json')));
    expect(await (await call('GET', '/capacity')).json()).toEqual({ workerId: 'w1', slots: 2, busy: 0 });
    // the host settles a failed dispatch itself: no end and no final usage of the attempt reach it
    expect(product.events().filter((event) => event !== 'usage')).toEqual([]);
    expect(product.reports().filter((report) => report.data?.supplierUsage?.final === true)).toEqual([]);
  });

  it('closes the stream of a run taken back after Zoom started it, drops the reports still waiting, and posts nothing more of the run', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'rtms-withdraw-')); folders.push(folder);
    await worker.stop(); worker = make({ stateDir: folder }); await worker.start();
    await streaming();
    product.status = 503; // what the run reports from here waits at the worker
    await until(() => product.posts.some((post) => post.status === 503));
    expect(await (await call('POST', '/runs/run-1/command', { name: 'withdraw' })).json()).toMatchObject({ closed: true });
    expect(fake.signalingReceived.at(-1)).toEqual({ msg_type: 21, rtms_stream_id: 's-1' });
    // the run goes while the host still answers 503: nothing of it waits any more
    await until(() => !existsSync(join(folder, 'run-1.json')));
    product.status = 200;
    const posted = product.posts.length;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(product.posts.length).toBe(posted);
    expect(product.events().filter((event) => event === 'left' || event === 'done' || event === 'crashed')).toEqual([]);
    expect(publishers[0].closed).toBe(true);
    // nor is the run named to the provider when Zoom revokes that attempt's stream: it may be on its next attempt by then
    expect(await (await fromZoom(stoppedBody(8))).json()).toEqual({ matched: false });
  });

  it('retains closure recovery material after a refused close until REST confirmation arrives', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'rtms-close-')); folders.push(folder);
    await worker.stop(); worker = make({ stateDir: folder }); await worker.start();
    await streaming();
    fake.closeStatus = 5;
    expect(await (await call('POST', '/runs/run-1/command', { name: 'leave' })).json()).toMatchObject({ closed: false });
    expect(publishers[0].publishing).toBe(false);
    expect(existsSync(join(folder, 'run-1.json'))).toBe(true);
    expect(product.events()).not.toContain('done');
    expect(await (await call('POST', '/runs/run-1/command', { name: 'confirmClosed' })).json()).toMatchObject({ closed: true });
    await until(() => product.events().includes('done'));
    await until(() => !existsSync(join(folder, 'run-1.json')));
  });

  it('tries again less and less often a closure only the provider can confirm, with one line when it begins to wait and one when it is confirmed', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'zoom-media-')); folders.push(folder);
    await worker.stop();
    // a run found in the state folder whose stream Zoom will not close for this worker: each attempt is a new connection
    writeFileSync(join(folder, 'run-9.json'), JSON.stringify({ start: startBody('run-9'), acceptedAt: 5, stream: { meetingUuid: 'm-uuid', streamId: 's-1', serverUrls: fake.serverUrls } }));
    fake.closeStatus = 5;
    const lines: Array<Record<string, unknown>> = [];
    worker = make({ stateDir: folder, logger: logInto(lines) });
    await worker.start();
    await until(() => fake.signalingConnections >= 3, 10_000);
    // sixty more ticks of five milliseconds: an attempt at each would open about sixty connections, a pause that doubles a handful
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(fake.signalingConnections).toBeLessThanOrEqual(10);
    expect(lines.filter((line) => line.state === 'closure_pending')).toEqual([{ level: 'warn', event: 'zoom_media', state: 'closure_pending', run: 'run-9' }]);
    // the provider proves the closure through Zoom's API
    expect(await (await call('POST', '/runs/run-9/command', { name: 'confirmClosed' })).json()).toMatchObject({ closed: true });
    await until(() => product.events().includes('crashed'));
    expect(lines.filter((line) => line.state === 'closure_confirmed')).toEqual([{ level: 'info', event: 'zoom_media', state: 'closure_confirmed', run: 'run-9' }]);
  }, 20_000);

  it("writes one line when a run's reports begin to wait for the host and one when they are delivered, not one a try", async () => {
    const lines: Array<Record<string, unknown>> = [];
    await worker.stop(); worker = make({ logger: logInto(lines) }); await worker.start();
    await streaming();
    product.status = 503;
    await until(() => product.posts.filter((post) => post.status === 503).length > 3, 10_000);
    product.status = 200;
    await until(() => lines.some((line) => line.state === 'reports_delivered'), 10_000);
    expect(lines.filter((line) => line.state === 'report_pending' || line.state === 'reports_delivered')).toEqual([
      { level: 'warn', event: 'zoom_media', state: 'report_pending', run: 'run-1' },
      { level: 'info', event: 'zoom_media', state: 'reports_delivered', run: 'run-1' },
    ]);
  }, 20_000);

  it('closes at once a stream no run asked for, and tells no host of it', async () => {
    await call('POST', '/runs', startBody());
    expect(await (await fromZoom(startedBody({ operator_id: 'u-other' }))).json()).toEqual({ matched: false });
    await until(() => fake.signalingReceived.some((message) => message.msg_type === 21));
    expect(fake.signalingReceived.map((message) => message.msg_type)).toEqual([1, 21]);
    expect(product.events().filter((event) => event !== 'usage')).toEqual([]);
    expect(await (await call('GET', '/runs')).json()).toMatchObject([{ runId: 'run-1', state: 'waiting' }]);
  });

  it('ends a run whose stream never arrives only after stop recovery confirms closure', async () => {
    await call('POST', '/runs', startBody());
    await until(() => publishers[0].closed);
    expect(product.events()).not.toContain('done');
    await call('POST', '/runs/run-1/command', { name: 'confirmClosed' });
    await until(() => product.events().includes('done'));
    expect(product.reports().find((report) => report.event === 'left')).toMatchObject({ data: { reason: 'permission_denied', message: 'host_did_not_allow', seconds: 0 } });
    expect(await (await call('GET', '/runs')).json()).toEqual([]);
    expect(publishers[0].closed).toBe(true);
  });

  it.each(['signaling', 'media'] as const)('keeps a run whose stream Zoom has named while its %s handshake is still out past the start wait', async (which) => {
    // The start wait is for Zoom's started event. Once that event has matched the run, the handshakes that follow answer
    // to their own bounds, however slow Zoom or the runner is: a wait that ran out inside the fake's handshake ended the
    // run as not allowed and closed the stream, so the suite's waits for the stream had nothing left to wait for (CI run
    // 40244692083 on 25 October 2026, the first attempt of release run 40271806128 on 26 October).
    const lines: Array<Record<string, unknown>> = [];
    await worker.stop();
    worker = make({ logger: logInto(lines) });
    await worker.start();
    fake.handshakeDelayMs[which] = 400; // past the start wait of 300 milliseconds
    expect((await call('POST', '/runs', startBody())).status).toBe(201);
    expect(await (await fromZoom(startedBody())).json()).toEqual({ matched: true });
    await until(() => product.events().includes('monitor_heartbeat') || product.events().includes('left') || lines.some((line) => line.state === 'closure_pending'));
    expect(lines.map((line) => line.state)).not.toContain('closure_pending');
    expect(product.events()).not.toContain('left');
    expect(product.events()).toContain('monitor_heartbeat');
    expect(fake.signalingReceived.map((message) => message.msg_type)).toContain(7);
    expect(await (await call('GET', '/runs')).json()).toMatchObject([{ runId: 'run-1', state: 'streaming' }]);
  });

  it('reports stream and capture seconds separately, including capture that never opened', async () => {
    await call('POST', '/runs', startBody());
    await until(() => product.events().includes('usage'));
    expect(product.reports().find((report) => report.event === 'usage')).toMatchObject({ data: { seconds: 0 } });
    expect(await (await fromZoom(startedBody())).json()).toEqual({ matched: true });
    await until(() => product.events().includes('monitor_heartbeat'));
    clock.t += 61_000;
    await until(() => product.reports().some((report) => report.event === 'usage' && report.data.supplierUsage?.streamSeconds === 61));
    const usage = product.reports().find((report) => report.event === 'usage' && report.data?.supplierUsage?.streamSeconds === 61);
    expect(usage?.data).toMatchObject({ seconds: 61, supplierUsage: { streamSeconds: 61, captureSeconds: 0, final: false } });
  });

  it('refuses a webhook whose signature does not verify, and one it cannot read', async () => {
    await call('POST', '/runs', startBody());
    expect((await fromZoom(startedBody(), false)).status).toBe(401);
    const broken = '{"event":"meeting.rtms_started","event_ts":1,"payload":{}}';
    expect((await fromZoom(broken)).status).toBe(400);
    expect(fake.signalingConnections).toBe(0);
  });

  it('re-makes the connections when Zoom sends the started event again for the stream it holds, and when Zoom says it was interrupted', async () => {
    await streaming();
    clock.t += 1;
    expect(await (await fromZoom(startedBody())).json()).toEqual({ matched: true });
    await fake.ready(2);
    const interrupted = JSON.stringify({ event: 'meeting.rtms_interrupted', event_ts: clock.t, payload: { meeting_uuid: 'm-uuid', rtms_stream_id: 's-1' } });
    expect(await (await fromZoom(interrupted)).json()).toEqual({ matched: true });
    await fake.ready(3);
    expect(product.events().filter((event) => event === 'in_call').length).toBe(1);
    expect(product.events().filter((event) => event === 'zoom:meeting.rtms_started').length).toBe(1);
  });

  it("opens the stream when Zoom's started event is handed over again after the run's first write that names the stream failed, and forwards the event once", async () => {
    // A write of a run's state can fail (a full disk, a refused rename): the delivery is answered 500 and the provider
    // hands it over again. That handing over finds the run by the stream it took, so it is where the stream opens; and the
    // host's copy of the started event, from which the host's run is joining, goes once, the first handing over's.
    const folder = mkdtempSync(join(tmpdir(), 'zoom-media-')); folders.push(folder);
    await worker.stop();
    worker = make({ stateDir: folder });
    await worker.start();
    const write = RunStateFiles.prototype.write;
    let failed = false;
    const spy = vi.spyOn(RunStateFiles.prototype, 'write').mockImplementation(function (this: RunStateFiles, run: PersistedRun) {
      if (!failed && run.stream !== undefined) {
        failed = true;
        throw new Error('no space left on device');
      }
      write.call(this, run);
    });
    try {
      expect((await call('POST', '/runs', startBody())).status).toBe(201);
      expect((await fromZoom(startedBody())).status).toBe(500);
      expect(failed).toBe(true);
      expect(await (await fromZoom(startedBody())).json()).toEqual({ matched: true });
      await fake.ready();
      await until(() => product.events().includes('monitor_heartbeat'));
    } finally {
      spy.mockRestore();
    }
    // a usage report may fall anywhere among them: the order asserted is of the others
    expect(product.events().filter((event) => event !== 'usage').slice(0, 4)).toEqual(['zoom:meeting.rtms_started', 'in_call', 'notice_posted', 'monitor_heartbeat']);
    expect(product.events().filter((event) => event === 'zoom:meeting.rtms_started')).toHaveLength(1);
    expect(await (await call('GET', '/runs')).json()).toMatchObject([{ runId: 'run-1', state: 'streaming' }]);
  });

  it("opens the stream when Zoom's started event is handed over again after its receipt failed to write, and forwards the event once", async () => {
    // The receipt is written after the host's copy of the started event was queued and before the stream opens: the
    // handing over that follows a failed receipt opens the stream, and the host is not told a second time.
    const folder = mkdtempSync(join(tmpdir(), 'zoom-media-')); folders.push(folder);
    await worker.stop();
    worker = make({ stateDir: folder });
    await worker.start();
    const acknowledge = RunStateFiles.prototype.acknowledgeDelivery;
    let failed = false;
    const spy = vi.spyOn(RunStateFiles.prototype, 'acknowledgeDelivery').mockImplementation(function (this: RunStateFiles, id: string) {
      if (!failed) {
        failed = true;
        throw new Error('no space left on device');
      }
      acknowledge.call(this, id);
    });
    try {
      expect((await call('POST', '/runs', startBody())).status).toBe(201);
      expect((await fromZoom(startedBody())).status).toBe(500);
      expect(failed).toBe(true);
      expect(await (await fromZoom(startedBody())).json()).toEqual({ matched: true });
      await fake.ready();
      await until(() => product.events().includes('monitor_heartbeat'));
    } finally {
      spy.mockRestore();
    }
    // a usage report may fall anywhere among them: the order asserted is of the others
    expect(product.events().filter((event) => event !== 'usage').slice(0, 4)).toEqual(['zoom:meeting.rtms_started', 'in_call', 'notice_posted', 'monitor_heartbeat']);
    expect(product.events().filter((event) => event === 'zoom:meeting.rtms_started')).toHaveLength(1);
    expect(await (await call('GET', '/runs')).json()).toMatchObject([{ runId: 'run-1', state: 'streaming' }]);
  });

  it('ends a run whose handshake Zoom refuses as crashed, with the word for it', async () => {
    fake.refuseSignalingWith = 3;
    await call('POST', '/runs', startBody());
    await fromZoom(startedBody());
    await until(() => publishers[0].closed);
    expect(product.events()).not.toContain('crashed');
    await call('POST', '/runs/run-1/command', { name: 'confirmClosed' });
    await until(() => product.events().includes('crashed'));
    expect(product.reports().find((report) => report.event === 'crashed')).toMatchObject({ data: { message: 'handshake_refused' } });
  });

  describe('one line for a stream that fails', () => {
    const logged = async (over: Partial<ZoomMediaWorkerOptions> = {}): Promise<Array<Record<string, unknown>>> => {
      const lines: Array<Record<string, unknown>> = [];
      await worker.stop();
      worker = make({ logger: logInto(lines), ...over });
      await worker.start();
      return lines;
    };
    const failures = (lines: Array<Record<string, unknown>>) => lines.filter((line) => line.state === 'stream_failed');

    it('a refused handshake: the stage, the status and the counts, never a token, a secret or the meeting', async () => {
      const lines = await logged();
      fake.refuseSignalingWith = 3;
      await call('POST', '/runs', startBody());
      await fromZoom(startedBody());
      await until(() => failures(lines).length === 1);
      await until(() => lines.some((line) => line.state === 'closure_pending'));
      expect(failures(lines)).toHaveLength(1);
      expect(failures(lines)[0]).toMatchObject({
        level: 'warn', event: 'zoom_media', state: 'stream_failed', run: 'run-1', code: 'signaling_refused:3', ready: false,
        stage: 'signaling_handshake', cause: 'refused', status: 3, host: 'fake-rtms.test',
        signalingAttempts: 1, mediaAttempts: 0, interruptions: 0,
      });
      const states = lines.map((line) => line.state);
      expect(states.indexOf('stream_failed')).toBeLessThan(states.indexOf('closure_pending'));
      const text = JSON.stringify(failures(lines)[0]);
      for (const kept of [FAKE_IDS.clientSecret, 'tok-tok-tok-tok-tok', 'client-credential', 'm-uuid', '81234567890', String(fake.signalingReceived[0]?.signature)]) {
        expect(text).not.toContain(kept);
      }
    });

    it('a media handshake Zoom never answers: the media stage, timed out, once the reconnect window runs out', async () => {
      // handshakeMs bounds the signaling connect and handshake the fake answers as well as the media handshake it
      // withholds, so it has to outlast a loaded runner's signaling: at 25 ms, release run 41956119392 timed signaling out
      // first (firstStage signaling_connect, two signaling attempts), and the fake's handshake has taken over three
      // seconds under load before (test/fake-zoom.ts names the run). The 100 ms media window opens at the first media timeout
      // and runs out before a second one; the keep-alive silence bound sits past both, so the media handshake is the only
      // stage that can time out.
      const lines = await logged({ stream: { connect: fake.connect, handshakeMs: 5_000, keepAliveSilenceMs: 30_000, reconnect: { baseMs: 5, maxMs: 10, signalingWindowMs: 100, mediaWindowMs: 100 } } });
      fake.withholdMediaHandshake = true;
      await call('POST', '/runs', startBody());
      await fromZoom(startedBody());
      await until(() => failures(lines).length === 1, 20_000);
      expect(failures(lines)[0]).toMatchObject({
        level: 'warn', state: 'stream_failed', run: 'run-1', code: 'reconnect_window_ran_out', ready: false,
        stage: 'media_handshake', cause: 'timeout', firstStage: 'media_handshake', firstCause: 'timeout', signalingAttempts: 1,
      });
      expect(failures(lines)[0].mediaAttempts).toEqual(expect.any(Number));
      expect(lines.map((line) => line.state)).not.toContain('streaming');
    });

    it('a stream Zoom ends with its reason writes none', async () => {
      const lines = await logged();
      await streaming();
      fake.terminate(1);
      await until(() => product.events().includes('done') || product.events().includes('crashed'));
      expect(failures(lines)).toEqual([]);
    });

    it('a stream lost while its run is already ending writes none', async () => {
      const lines = await logged();
      await streaming();
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      const publisher = publishers[0];
      const close = publisher.close.bind(publisher);
      publisher.close = async () => { await held; await close(); };
      const leaving = call('POST', '/runs/run-1/command', { name: 'leave', reason: 'stopped_by_owner' });
      fake.refuseConnections = true;
      fake.dropSignaling();
      fake.dropMedia();
      // the worker's stream windows are 400 ms: let them run out while the run waits on its publisher
      await new Promise((resolve) => setTimeout(resolve, 900));
      release();
      await leaving;
      expect(failures(lines)).toEqual([]);
    });

    it('a stream Zoom ends without a reason says so, not that the reconnect window ran out', async () => {
      const lines = await logged();
      await streaming();
      fake.sendSignaling({ msg_type: 8, state: 4, timestamp: Date.now() });
      await until(() => failures(lines).length === 1);
      expect(failures(lines)[0]).toMatchObject({ level: 'warn', state: 'stream_failed', run: 'run-1', code: 'ended_without_reason', ready: true });
    });
  });

  it('keeps a state file while it holds a run and removes it at its end', async () => {
    await worker.stop();
    const folder = mkdtempSync(join(tmpdir(), 'zoom-media-'));
    folders.push(folder);
    worker = make({ stateDir: folder });
    await worker.start();
    await streaming();
    expect(readdirSync(folder).sort()).toEqual(['receipts', 'run-1.json']);
    await call('POST', '/runs/run-1/command', { name: 'leave', reason: 'stopped_by_owner' });
    await until(() => !existsSync(join(folder, 'run-1.json')));
  });

  it('drops its receipts a day after it wrote them, but never the binding of a stream a run here holds, nor one of a run it forgot less than a day ago', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'zoom-media-')); folders.push(folder);
    await worker.stop();
    // a receipt an earlier version wrote holds no time: its file's time is its time
    mkdirSync(join(folder, 'receipts'));
    writeFileSync(join(folder, 'receipts', 'event-0123456789abcdef.json'), JSON.stringify({ id: '0123456789abcdef' }));
    utimesSync(join(folder, 'receipts', 'event-0123456789abcdef.json'), 0, 0);
    const lines: Array<Record<string, unknown>> = [];
    worker = make({ stateDir: folder, logger: logInto(lines) });
    await worker.start();
    await streaming(); // the started delivery's receipt, and the binding of its stream to run-1
    const kinds = () => readdirSync(join(folder, 'receipts')).map((name) => name.split('-')[0]).sort();
    expect(kinds()).toEqual(['event', 'event', 'stream']);
    clock.t += 24 * 60 * 60_000 + 1;
    // a day on, both deliveries' receipts go; the binding stays while run-1 holds the stream
    await until(() => kinds().length === 1);
    expect(kinds()).toEqual(['stream']);
    await call('POST', '/runs/run-1/command', { name: 'leave', reason: 'stopped_by_owner' });
    await until(() => !existsSync(join(folder, 'run-1.json')));
    // the next trim, an hour on: no run holds the stream, but Zoom may say only now that it revoked it
    clock.t += 60 * 60_000;
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await (await fromZoom(stoppedBody(8))).json()).toEqual({ matched: false, revokedRun: 'run-1' });
    // a day after the run was forgotten its binding goes too
    clock.t += 24 * 60 * 60_000;
    await until(() => kinds().length === 0);
    expect(lines.filter((line) => line.state === 'receipts_trimmed')).toEqual([
      { level: 'info', event: 'zoom_media', state: 'receipts_trimmed', count: 2 },
      { level: 'info', event: 'zoom_media', state: 'receipts_trimmed', count: 1 },
    ]);
  });

  it('sets aside a receipt file it cannot read, with a line, and starts', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'zoom-media-')); folders.push(folder);
    await worker.stop();
    mkdirSync(join(folder, 'receipts'));
    writeFileSync(join(folder, 'receipts', 'event-cut-short.json'), '{"id":');
    writeFileSync(join(folder, 'receipts', 'stream-not-one.json'), JSON.stringify({ generation: 7 }));
    const lines: Array<Record<string, unknown>> = [];
    worker = make({ stateDir: folder, logger: logInto(lines) });
    await worker.start();
    expect(readdirSync(join(folder, 'receipts')).sort()).toEqual(['event-cut-short.json.corrupt', 'stream-not-one.json.corrupt']);
    expect(lines.filter((line) => line.state === 'receipt_quarantined').sort((a, b) => String(a.file).localeCompare(String(b.file)))).toEqual([
      { level: 'warn', event: 'zoom_media', state: 'receipt_quarantined', file: 'event-cut-short.json.corrupt' },
      { level: 'warn', event: 'zoom_media', state: 'receipt_quarantined', file: 'stream-not-one.json.corrupt' },
    ]);
    await streaming(); // it takes runs
    // a later start reads the receipts it wrote and leaves the files set aside alone
    await worker.stop();
    lines.length = 0;
    worker = make({ stateDir: folder, logger: logInto(lines) });
    await worker.start();
    expect(lines.filter((line) => line.state === 'receipt_quarantined')).toEqual([]);
    expect(readdirSync(join(folder, 'receipts')).filter((name) => name.endsWith('.corrupt'))).toHaveLength(2);
  });

  it('after a restart, closes the stream of a run it finds in its state folder and reports the run crashed', async () => {
    await worker.stop();
    const folder = mkdtempSync(join(tmpdir(), 'zoom-media-'));
    folders.push(folder);
    writeFileSync(join(folder, 'run-9.json'), JSON.stringify({ start: startBody('run-9'), acceptedAt: 5, stream: { meetingUuid: 'm-uuid', streamId: 's-1', serverUrls: fake.serverUrls } }));
    writeFileSync(join(folder, 'not-a-run.txt'), 'x');
    worker = make({ stateDir: folder });
    await worker.start();
    await until(() => product.events().includes('crashed'), 10_000);
    expect(product.posts[0].path).toBe('/events/zoom-rtms/run-9');
    expect(product.reports().find((post) => post.event === 'crashed')).toMatchObject({ runId: 'run-9', event: 'crashed', data: { message: 'worker_restarted' } });
    expect(fake.signalingReceived.map((message) => message.msg_type)).toEqual([1, 21]);
    // the host keeps a post before it answers it, so the worker removes the file once it has read that answer
    await until(() => !existsSync(join(folder, 'run-9.json')), 10_000);
    expect(await (await call('GET', '/runs')).json()).toEqual([]);
  }, 20_000);

  // the run's own connection went with the worker that stopped: its stream is closed over one made for that alone, and
  // Zoom's reason may come there, before the close response that lets the worker forget the run
  it.each<[number, string[], unknown[]]>([
    [8, ['stop_command', 'usage', 'crashed'], [{ revoked: true }]],
    [6, ['usage', 'crashed'], []],
  ])('after a restart, says that Zoom revoked the stream, and that alone, when Zoom gives stop reason %i as the stream of a run it finds is closed', async (reason, events, stops) => {
    const folder = mkdtempSync(join(tmpdir(), 'rtms-revoked-')); folders.push(folder);
    await worker.stop();
    writeFileSync(join(folder, 'run-9.json'), JSON.stringify({ start: startBody('run-9'), acceptedAt: 5, stream: { meetingUuid: 'm-uuid', streamId: 's-1', serverUrls: fake.serverUrls } }));
    fake.closeAnsweredWithStop = reason;
    fake.closeResponseAfterStop = true;
    worker = make({ stateDir: folder });
    await worker.start();
    await until(() => !existsSync(join(folder, 'run-9.json')), 10_000);
    expect(stopsTaken()).toEqual(stops);
    expect(product.events()).toEqual(events);
  }, 20_000);

  it('keeps a closure the provider confirms while an attempt of its own is still out, and ends the run', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'zoom-media-')); folders.push(folder);
    await worker.stop();
    writeFileSync(join(folder, 'run-9.json'), JSON.stringify({ start: startBody('run-9'), acceptedAt: 5, stream: { meetingUuid: 'm-uuid', streamId: 's-1', serverUrls: fake.serverUrls } }));
    // Zoom never answers the handshake: each of the worker's own attempts waits five seconds, then fails
    fake.withholdSignalingHandshake = true;
    worker = make({ stateDir: folder });
    await worker.start(); // after its first attempt failed
    await until(() => fake.signalingConnections >= 2, 10_000); // the next one is out
    expect(await (await call('POST', '/runs/run-9/command', { name: 'confirmClosed' })).json()).toMatchObject({ closed: true });
    await until(() => product.events().includes('crashed'), 10_000);
    await until(() => !existsSync(join(folder, 'run-9.json')), 10_000);
  }, 30_000);

  it('on a stop of the worker itself, closes the streams it holds and reports their runs crashed', async () => {
    await streaming();
    await worker.stop();
    await until(() => product.events().includes('crashed'));
    expect(product.reports().find((report) => report.event === 'crashed')).toMatchObject({ data: { message: 'worker_stopped' } });
    expect(fake.signalingReceived.some((message) => message.msg_type === 21)).toBe(true);
  });

  it('posts its reports to the address inside its own network when it is given one, on the path the host named', async () => {
    await worker.stop();
    const inside = new FakeProduct();
    await inside.start();
    worker = make({ reportVia: inside.url });
    await worker.start();
    await call('POST', '/runs', startBody());
    await until(() => inside.events().includes('usage'));
    expect(inside.posts[0].path).toBe('/events/zoom-rtms/run-1');
    expect(product.posts).toEqual([]);
    await worker.stop();
    await inside.stop();
  });
});

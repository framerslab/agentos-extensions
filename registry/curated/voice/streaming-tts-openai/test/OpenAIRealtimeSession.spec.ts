// @ts-nocheck
/**
 * @file OpenAIRealtimeSession.spec.ts
 * @description The provider's two paths, through {@link OpenAIStreamingTTS}: a Realtime session when no model is
 * named, and the speech endpoint for a model OpenAI removes on 6 January 2027, read against an injected clock.
 *
 * Nothing of AgentOS is mocked. The provider hands `OpenAIRealtimeTTS` a scripted socket through its `socketFactory`
 * option, and the script answers as OpenAI's Realtime API does: `session.created`, `session.updated`, then for each
 * `response.create` a `response.created`, the `response.output_audio.delta` frames, the transcript and
 * `response.done`. Global `fetch` is a stub in every test, so a request to the speech endpoint is seen and never
 * leaves the test, and every provider is made with a scripted socket, so none opens a real one.
 */

import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OpenAIStreamingTTS } from '../src/OpenAIStreamingTTS.js';
import { OpenAITTSSession } from '../src/OpenAITTSSession.js';
import { createExtensionPack } from '../src/index.js';

// ---------------------------------------------------------------------------
// The scripted Realtime server
// ---------------------------------------------------------------------------

/** What the scripted server answers one `response.create` with. */
interface Reply {
  /** PCM frames, sent in this order. */
  audio?: Buffer[];
  /** The model's transcript of its audio: the text asked for when not given, none when `null`. */
  transcript?: string | null;
  /** The status of the reply's `response.done`. */
  status?: string;
  /** The error message of a status that is not `completed`. */
  message?: string;
  /** Refuse the request with an `error` frame that names it, and send no response. */
  refuse?: string;
}

/** Ten milliseconds of 24 kHz 16-bit mono PCM, every byte `marker`. */
const pcm = (marker: number): Buffer => Buffer.alloc(480, marker);

/** The socket a provider is handed: the server's side of it is the script. */
class ScriptedSocket extends EventEmitter {
  /** `WebSocket.OPEN`, until the socket ends. */
  readyState = 1;
  /** Every frame the client sent, parsed. */
  readonly sent: Array<Record<string, any>> = [];
  /** Whether the client closed or terminated the socket. */
  ended = false;
  private replies = 0;

  constructor(
    readonly url: string,
    private readonly script: (text: string, index: number) => Reply,
    refuseSession: string | undefined,
  ) {
    super();
    setImmediate(() =>
      this.serve(refuseSession ? { type: 'error', error: { message: refuseSession } } : { type: 'session.created' }),
    );
  }

  send(data: string): void {
    const frame = JSON.parse(data);
    this.sent.push(frame);
    if (frame.type === 'session.update') setImmediate(() => this.serve({ type: 'session.updated' }));
    if (frame.type === 'response.create') setImmediate(() => this.answer(frame));
  }

  close(): void {
    if (this.ended) return;
    this.ended = true;
    this.readyState = 3;
    setImmediate(() => this.emit('close'));
  }

  terminate(): void {
    this.close();
  }

  /** Sends one server frame, unless the socket has ended. */
  serve(frame: Record<string, unknown>): void {
    if (!this.ended) this.emit('message', JSON.stringify(frame));
  }

  /** Answers a `response.create` by the script, with the text read out of its instructions. */
  private answer(frame: Record<string, any>): void {
    const tag = frame.response.metadata.tag;
    const text = /<text>\n([\s\S]*)\n<\/text>/.exec(frame.response.instructions)![1];
    const reply = this.script(text, this.replies++);
    if (reply.refuse) {
      this.serve({ type: 'error', error: { message: reply.refuse, event_id: frame.event_id } });
      return;
    }
    const id = `resp_${tag}`;
    this.serve({ type: 'response.created', response: { id, metadata: { tag } } });
    for (const frameAudio of reply.audio ?? []) {
      this.serve({ type: 'response.output_audio.delta', response_id: id, delta: frameAudio.toString('base64') });
    }
    const transcript = reply.transcript === undefined ? text : reply.transcript;
    if (transcript !== null) {
      this.serve({ type: 'response.output_audio_transcript.done', response_id: id, item_id: 'item_1', content_index: 0, transcript });
    }
    this.serve({
      type: 'response.done',
      response: {
        id,
        status: reply.status ?? 'completed',
        metadata: { tag },
        ...(reply.message ? { status_details: { error: { message: reply.message } } } : {}),
      },
    });
  }
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** The last millisecond before OpenAI's shutdown day, and its first. */
const DAY_BEFORE = Date.parse('2027-01-05T23:59:59.999Z');
const SHUTDOWN_DAY = Date.parse('2027-01-06T00:00:00.000Z');

/** The models OpenAI's notice names for 6 January 2027. */
const ENDING_MODELS = ['tts-1', 'tts-1-hd', 'gpt-4o-mini-tts', 'gpt-4o-mini-tts-2025-03-20', 'gpt-4o-mini-tts-2025-12-15'];

/** Every socket a provider of this test opened. */
let sockets: ScriptedSocket[] = [];

/** A provider on a scripted socket and a clock set to the day before the shutdown. */
function provider(
  config: Record<string, unknown> = {},
  script: (text: string, index: number) => Reply = () => ({ audio: [pcm(1)] }),
  refuseSession?: string,
): OpenAIStreamingTTS {
  return new OpenAIStreamingTTS({
    apiKey: 'fixture',
    now: () => DAY_BEFORE,
    socketFactory: (url: string) => {
      const socket = new ScriptedSocket(url, script, refuseSession);
      sockets.push(socket);
      return socket;
    },
    ...config,
  });
}

/** The `fetch` stub of the test that runs: it answers every request with two bytes of audio. */
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn(async () => new Response(new Uint8Array([7, 0]), { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
});

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

afterEach(() => {
  for (const socket of sockets) socket.close();
  sockets = [];
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// The default path
// ---------------------------------------------------------------------------

describe('with no model named: a Realtime session', () => {
  it('opens one session on gpt-realtime-2.1-mini, speaks each sentence as one out-of-band reply, and never posts to the speech endpoint', async () => {
    const tts = provider();

    const session = await tts.startSession();
    session.on('error', () => {});
    session.pushTokens('First sentence. Second sentence. ');
    await session.flush();

    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.url).toBe('wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1-mini');
    const [setup, first, second] = sockets[0]!.sent;
    expect(setup).toMatchObject({
      type: 'session.update',
      session: { output_modalities: ['audio'], audio: { output: { voice: 'marin', format: { type: 'audio/pcm', rate: 24000 } } } },
    });
    expect(sockets[0]!.sent.map((frame) => frame.type)).toEqual(['session.update', 'response.create', 'response.create']);
    for (const [frame, sentence] of [[first, 'First sentence.'], [second, 'Second sentence.']] as const) {
      expect(frame.response).toMatchObject({ conversation: 'none', input: [], output_modalities: ['audio'] });
      expect(frame.response.instructions).toContain(`<text>\n${sentence}\n</text>`);
    }
    expect(fetchMock).not.toHaveBeenCalled();
    expect(session.settings).toEqual({ model: 'gpt-realtime-2.1-mini', voice: 'marin', format: 'pcm', sampleRate: 24000, notSent: [] });

    session.close();
    expect(sockets[0]!.ended).toBe(true);
  });

  it('emits the PCM frames in the order they arrived, on both audio events, between the events of their sentence', async () => {
    const tts = provider({}, (_text, index) => ({ audio: index === 0 ? [pcm(1), pcm(2)] : [pcm(3)] }));
    const session = await tts.startSession();
    const order: string[] = [];
    const core: any[] = [];
    const legacy: any[] = [];
    session.on('utterance_start', ({ text }) => order.push(`start:${text}`));
    session.on('audio', (chunk) => {
      core.push(chunk);
      order.push(`audio:${chunk.audio[0]}`);
    });
    session.on('audio_chunk', (chunk) => legacy.push(chunk));
    session.on('utterance_complete', ({ text, durationMs }) => order.push(`complete:${text}:${durationMs}`));
    session.on('flush_complete', () => order.push('flush'));

    session.pushTokens('First sentence. Second sentence. ');
    await session.flush();

    expect(order).toEqual([
      'start:First sentence.',
      'audio:1',
      'audio:2',
      'complete:First sentence.:20',
      'start:Second sentence.',
      'audio:3',
      'complete:Second sentence.:10',
      'flush',
    ]);
    expect(core.map((chunk) => chunk.audio)).toEqual([pcm(1), pcm(2), pcm(3)]);
    expect(legacy.map((chunk) => chunk.audio)).toEqual([pcm(1), pcm(2), pcm(3)]);
    expect(core[0]).toMatchObject({ format: 'pcm', container: 'raw', channels: 1, sampleRate: 24000, durationMs: 10, text: 'First sentence.' });
    expect(legacy[2]).toEqual({ audio: pcm(3), format: 'pcm', sampleRate: 24000, durationMs: 10, text: 'Second sentence.' });
    session.close();
  });

  it("measures a sentence by its PCM bytes, not by its frames' rounded lengths", async () => {
    // Two frames of 320 bytes: 6.67 ms each, which a frame's own durationMs rounds to 7.
    const tts = provider({}, () => ({ audio: [Buffer.alloc(320, 1), Buffer.alloc(320, 2)] }));
    const session = await tts.startSession();
    const durations: number[] = [];
    session.on('utterance_complete', ({ durationMs }) => durations.push(durationMs));

    session.pushTokens('One sentence. ');
    await session.flush();

    expect(durations).toHaveLength(1);
    expect(durations[0]).toBeCloseTo((640 / 48000) * 1000, 6);
    session.close();
  });

  it('opens a named Realtime model at the Realtime address of the base URL', async () => {
    // Every trailing slash of the base is left out, not the last alone.
    const tts = provider({ model: 'gpt-realtime-2.1', baseUrl: 'http://127.0.0.1:8787//' });
    const session = await tts.startSession();

    expect(sockets[0]!.url).toBe('ws://127.0.0.1:8787/v1/realtime?model=gpt-realtime-2.1');
    expect(session.settings.model).toBe('gpt-realtime-2.1');
    session.close();
  });

  it.each([
    ['nova', 'marin', ['voice']],
    ['onyx', 'cedar', ['voice']],
    ['fable', 'ballad', ['voice']],
    ['voice_custom1', 'marin', ['voice']],
    // A name every object inherits is no stand-in.
    ['constructor', 'marin', ['voice']],
    ['Coral', 'coral', []],
    ['cedar', 'cedar', []],
  ])('speaks the voice %s as %s', async (asked, spoken, notSent) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const session = await provider({ voice: asked }).startSession();

    expect(sockets[0]!.sent[0]!.session.audio.output.voice).toBe(spoken);
    expect(session.settings).toMatchObject({ voice: spoken, notSent });
    session.close();
  });

  it("emits each reply's transcript and whether it matches the text", async () => {
    const tts = provider({}, (_text, index) => ({ audio: [pcm(1)], ...(index === 1 ? { transcript: 'Something else entirely.' } : {}) }));
    const session = await tts.startSession();
    const replies: any[] = [];
    session.on('reply_transcript', (reply) => replies.push(reply));

    session.pushTokens('First sentence. Second sentence. ');
    await session.flush();

    expect(replies).toEqual([
      { text: 'First sentence.', transcript: 'First sentence.', verdict: { match: true, ratio: 1 } },
      { text: 'Second sentence.', transcript: 'Something else entirely.', verdict: { match: false, ratio: 0 } },
    ]);
    session.close();
  });

  it('says once what the Realtime API does not take, and labels every chunk with what it is', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const tts = provider({ voice: 'nova', format: 'opus' });

    const session = await tts.startSession();
    const again = await tts.startSession();
    const chunks: any[] = [];
    session.on('audio', (chunk) => chunks.push(chunk));
    session.pushTokens('One sentence. ');
    await session.flush();

    expect(session.settings).toEqual({ model: 'gpt-realtime-2.1-mini', voice: 'marin', format: 'pcm', sampleRate: 24000, notSent: ['voice', 'format'] });
    expect(chunks.map((chunk) => chunk.format)).toEqual(['pcm']);
    const lines = warn.mock.calls.map(([line]) => String(line));
    expect(lines).toHaveLength(2);
    expect(lines.find((line) => line.includes('nova'))).toContain('marin');
    expect(lines.find((line) => line.includes('opus'))).toContain('PCM');
    session.close();
    again.close();
  });

  it('reports a failed reply as an error, completes no flush for its batch, and speaks the next sentence', async () => {
    const tts = provider({}, (_text, index) => (index === 0 ? { status: 'failed', message: 'the model is overloaded' } : { audio: [pcm(2)] }));
    const session = await tts.startSession();
    const errors: Error[] = [];
    const spoken: string[] = [];
    const done = vi.fn();
    session.on('error', (error) => errors.push(error));
    session.on('utterance_complete', ({ text }) => spoken.push(text));
    session.on('flush_complete', done);

    session.pushTokens('First sentence. Second sentence. ');
    await session.flush();

    expect(errors.map((error) => error.message)).toEqual(['the model is overloaded']);
    expect(spoken).toEqual(['Second sentence.']);
    expect(done).not.toHaveBeenCalled();

    session.pushTokens('Third sentence. ');
    await session.flush();
    expect(done).toHaveBeenCalledOnce();
    session.close();
  });

  it('reports a request the server refuses, and a reply that ends with no audio', async () => {
    const tts = provider({}, (_text, index) => (index === 0 ? { refuse: 'rate limit reached' } : { audio: [] }));
    const session = await tts.startSession();
    const errors: Error[] = [];
    const done = vi.fn();
    session.on('error', (error) => errors.push(error));
    session.on('flush_complete', done);

    session.pushTokens('First sentence. Second sentence. ');
    await session.flush();

    expect(errors.map((error) => error.message)).toEqual(['rate limit reached', 'OpenAI Realtime reply ended with no audio']);
    expect(done).not.toHaveBeenCalled();
    session.close();
  });

  it('rejects the next flush with an error nothing listened for, and speaks on', async () => {
    const tts = provider({}, (_text, index) => (index === 0 ? { status: 'failed', message: 'the model is overloaded' } : { audio: [pcm(2)] }));
    const session = await tts.startSession();
    const audio = vi.fn();
    session.on('audio', audio);

    session.pushTokens('First sentence. ');
    await expect(session.flush()).rejects.toThrow('the model is overloaded');
    session.pushTokens('Second sentence. ');
    await session.flush();

    expect(audio).toHaveBeenCalledOnce();
    session.close();
  });

  it('completes no flush of a batch one of whose listeners threw, however many flushes wait on it', async () => {
    const tts = provider();
    const session = await tts.startSession();
    const done = vi.fn();
    session.on('audio', () => {
      throw new Error('the player is gone');
    });
    session.on('flush_complete', done);

    session.pushTokens('One sentence. ');
    const outcomes = await Promise.allSettled([session.flush(), session.flush()]);

    expect(outcomes.map((outcome) => outcome.status)).toEqual(['rejected', 'fulfilled']);
    expect((outcomes[0] as PromiseRejectedResult).reason.message).toBe('the player is gone');
    expect(done).not.toHaveBeenCalled();
    session.close();
  });

  it('rejects startSession and ends the socket when the server refuses the session', async () => {
    const tts = provider({}, undefined, 'The model `gpt-realtime-2.1-mini` does not exist or you do not have access to it.');

    await expect(tts.startSession()).rejects.toThrow('does not exist or you do not have access');

    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.ended).toBe(true);
    expect(tts.isStreaming).toBe(false);
  });

  it('ends the socket on cancel() and reports the text not yet spoken; close() ends it too', async () => {
    const tts = provider();
    const cancelled = await tts.startSession();
    const remaining: string[] = [];
    cancelled.on('cancelled', (event) => remaining.push(event.remaining));
    cancelled.pushTokens('No sentence end here');
    expect(tts.isStreaming).toBe(true);

    cancelled.cancel();

    expect(remaining).toEqual(['No sentence end here']);
    expect(sockets[0]!.ended).toBe(true);
    expect(sockets[0]!.sent.map((frame) => frame.type)).toEqual(['session.update']);
    expect(tts.isStreaming).toBe(false);

    const closed = await tts.startSession();
    const closeEvents = vi.fn();
    closed.on('close', closeEvents);
    closed.close();
    closed.close();
    await tick();
    expect(sockets[1]!.ended).toBe(true);
    expect(closeEvents).toHaveBeenCalledOnce();
    expect(tts.isStreaming).toBe(false);
  });

  it('reports a socket the server drops mid-reply as an error, then closes', async () => {
    // The server takes the request and goes away before it answers.
    const tts = provider({}, () => {
      sockets[0]!.close();
      return { audio: [pcm(1)] };
    });
    const session = await tts.startSession();
    const events: string[] = [];
    session.on('error', (error) => events.push(`error:${error.message}`));
    session.on('audio', () => events.push('audio'));
    session.on('close', () => events.push('close'));
    session.on('flush_complete', () => events.push('flush'));

    session.pushTokens('First sentence. ');
    await session.flush();

    expect(events).toEqual(['error:OpenAI Realtime socket closed before the reply ended', 'close']);
    expect(tts.isStreaming).toBe(false);
  });

  it('rejects the first flush after the socket was lost with the error nothing listened for', async () => {
    // The sentence's reply starts when its end is pushed, with no flush waiting, and the server goes away.
    const tts = provider({}, () => {
      sockets[0]!.close();
      return { audio: [pcm(1)] };
    });
    const session = await tts.startSession();
    const closed = new Promise<void>((resolve) => session.on('close', () => resolve()));

    session.pushTokens('First sentence. ');
    await closed;

    await expect(session.flush()).rejects.toThrow('OpenAI Realtime socket closed before the reply ended');
    await expect(session.flush()).resolves.toBeUndefined();
    expect(tts.isStreaming).toBe(false);
  });

  it('is what the pack registers: the same descriptor, on the Realtime path', async () => {
    const pack = createExtensionPack({
      getSecret: () => 'fixture',
      options: {
        socketFactory: (url: string) => {
          const socket = new ScriptedSocket(url, () => ({ audio: [pcm(1)] }), undefined);
          sockets.push(socket);
          return socket;
        },
      },
    });

    expect(pack.id).toBe('streaming-tts-openai');
    expect(pack.descriptors).toHaveLength(1);
    expect(pack.descriptors[0]).toMatchObject({ id: 'openai-streaming-tts', kind: 'streaming-tts-provider', enableByDefault: true });
    const session = await pack.descriptors[0]!.payload.startSession();
    expect(sockets[0]!.url).toBe('wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1-mini');
    expect(fetchMock).not.toHaveBeenCalled();
    session.close();
  });
});

// ---------------------------------------------------------------------------
// A model OpenAI removes
// ---------------------------------------------------------------------------

describe('a model OpenAI removes from the speech endpoint on 6 January 2027', () => {
  it.each(ENDING_MODELS)('posts %s to the speech endpoint the day before, and opens no socket', async (model) => {
    const tts = provider({ model, now: () => DAY_BEFORE });

    const session = await tts.startSession();
    session.on('error', () => {});
    session.pushTokens('One sentence. ');
    await session.flush();

    expect(sockets).toHaveLength(0);
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('https://api.openai.com/v1/audio/speech');
    expect(JSON.parse(init.body)).toMatchObject({ model, voice: 'nova', input: 'One sentence.', response_format: 'opus' });
    session.close();
  });

  it.each(ENDING_MODELS)('refuses %s from the shutdown day, naming the day, its source and the replacement, and sends nothing', async (model) => {
    const tts = provider({ model, now: () => SHUTDOWN_DAY });

    const error = await tts.startSession().then(
      () => undefined,
      (reason: Error) => reason,
    );

    expect(error).toBeInstanceOf(Error);
    expect(error!.message).toContain(`OpenAI removed ${model} from /v1/audio/speech on 6 January 2027`);
    expect(error!.message).toContain('https://developers.openai.com/api/docs/deprecations');
    expect(error!.message).toContain('gpt-realtime-2.1-mini');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(sockets).toHaveLength(0);
    expect(tts.isStreaming).toBe(false);
  });

  it('reads the day again before each request: a sentence asked for after midnight is refused, and nothing is posted for it', async () => {
    let now = DAY_BEFORE;
    const tts = provider({ model: 'tts-1', now: () => now });
    const session = await tts.startSession();
    const errors: Error[] = [];
    const done = vi.fn();
    session.on('error', (error) => errors.push(error));
    session.on('flush_complete', done);

    session.pushTokens('Before midnight. ');
    await session.flush();
    now = SHUTDOWN_DAY;
    session.pushTokens('After midnight. ');
    await session.flush();

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body).input).toBe('Before midnight.');
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toContain('OpenAI removed tts-1 from /v1/audio/speech on 6 January 2027');
    expect(done).toHaveBeenCalledOnce();
    session.close();
  });

  it("reads a model named in a session's providerOptions the same way", async () => {
    const tts = provider({ now: () => SHUTDOWN_DAY });

    await expect(tts.startSession({ providerOptions: { model: 'tts-1-hd' } })).rejects.toThrow('OpenAI removed tts-1-hd');
    const realtime = await tts.startSession({ providerOptions: { model: 'gpt-realtime-2.1' } });

    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.url).toBe('wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1');
    expect(fetchMock).not.toHaveBeenCalled();
    realtime.close();
  });

  it('keeps another named model on the speech endpoint, such as the model of a compatible server', async () => {
    const tts = provider({ model: 'kokoro', baseUrl: 'http://127.0.0.1:8880', now: () => SHUTDOWN_DAY });

    const session = await tts.startSession();
    session.on('error', () => {});
    session.pushTokens('One sentence. ');
    await session.flush();

    expect(sockets).toHaveLength(0);
    expect(fetchMock.mock.calls[0]![0]).toBe('http://127.0.0.1:8880/v1/audio/speech');
    session.close();
  });

  it("asks a compatible server for tts-1 on any day: OpenAI's shutdown is not its own", async () => {
    const tts = provider({ model: 'tts-1', baseUrl: 'http://127.0.0.1:8880', now: () => SHUTDOWN_DAY });

    const session = await tts.startSession();
    session.on('error', () => {});
    session.pushTokens('One sentence. ');
    await session.flush();

    expect(sockets).toHaveLength(0);
    expect(fetchMock.mock.calls[0]![0]).toBe('http://127.0.0.1:8880/v1/audio/speech');
    session.close();
  });

  it("refuses tts-1 from that day on OpenAI's regional hosts too", () => {
    expect(
      () => new OpenAITTSSession({ apiKey: 'fixture', model: 'tts-1', baseUrl: 'https://eu.api.openai.com', now: () => SHUTDOWN_DAY }, {}),
    ).toThrow('OpenAI removed tts-1');
  });

  it('gives the speech-endpoint session no model of its own', () => {
    expect(() => new OpenAITTSSession({ apiKey: 'fixture' }, {})).toThrow('needs its model named');
    expect(() => new OpenAITTSSession({ apiKey: 'fixture', model: 'tts-1', now: () => SHUTDOWN_DAY }, {})).toThrow('OpenAI removed tts-1');
  });
});

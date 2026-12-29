// @ts-nocheck
/**
 * @fileoverview text_to_speech through OpenAI's Realtime API, end to end
 * through the pack's factory: the tool opens one session of AgentOS's
 * `OpenAIRealtimeTTS`, which is not mocked, on a scripted socket the pack
 * hands it through its `openaiRealtimeSocket` option. The script answers as
 * OpenAI's Realtime API does: `session.created`, `session.updated`, then for
 * the `response.create` a `response.created`, the
 * `response.output_audio.delta` frames, the transcript and `response.done`.
 * The audio the tool saves is read back from disk.
 *
 * The clock is the pack's `now` option, so the day OpenAI removes the models
 * of its speech endpoint, 6 January 2027, is a value of the test. Global
 * `fetch` is a stub in every test: a request to the speech endpoint is seen
 * and never leaves the test.
 */
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createExtensionPack } from '../src/index.js';

/** What the scripted server answers the `response.create` with. */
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
  /** Name the response and send nothing more. */
  stall?: boolean;
  /** Close the socket in place of an answer. */
  drop?: boolean;
}

/** What the scripted server answers the opening of a session with, in place of `session.created` at once. */
interface Opening {
  /** Refuse the session with this error. */
  error?: Record<string, unknown>;
  /** How long the answer takes, in milliseconds. */
  afterMs?: number;
  /** Answer nothing. */
  silent?: boolean;
}

/** Ten milliseconds of 24 kHz 16-bit mono PCM, every byte `marker`. */
const pcm = (marker: number): Buffer => Buffer.alloc(480, marker);

/** The socket the tool is handed: the server's side of it is the script. */
class ScriptedSocket extends EventEmitter {
  /** `WebSocket.OPEN`, until the socket ends. */
  readyState = 1;
  /** Every frame the client sent, parsed. */
  readonly sent: Array<Record<string, any>> = [];
  /** Whether the socket was closed or terminated, by either side. */
  ended = false;

  constructor(
    readonly url: string,
    private readonly script: (text: string) => Reply,
    /** A session's opening, or the message of an error that refuses it. */
    opening: string | Opening | undefined,
  ) {
    super();
    const { error, afterMs, silent }: Opening = typeof opening === 'string' ? { error: { message: opening } } : (opening ?? {});
    if (silent) return;
    const answer = (): void => this.serve(error ? { type: 'error', error } : { type: 'session.created' });
    if (afterMs) setTimeout(answer, afterMs);
    else setImmediate(answer);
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

  /** Answers the `response.create` by the script, with the text read out of its instructions. */
  private answer(frame: Record<string, any>): void {
    const tag = frame.response.metadata.tag;
    const text = /<text>\n([\s\S]*)\n<\/text>/.exec(frame.response.instructions)![1];
    const reply = this.script(text);
    if (reply.drop) {
      this.close();
      return;
    }
    if (reply.refuse) {
      this.serve({ type: 'error', error: { message: reply.refuse, event_id: frame.event_id } });
      return;
    }
    const id = `resp_${tag}`;
    this.serve({ type: 'response.created', response: { id, metadata: { tag } } });
    if (reply.stall) return;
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

/** The last millisecond before OpenAI's shutdown day, and its first. */
const DAY_BEFORE = Date.parse('2027-01-05T23:59:59.999Z');
const SHUTDOWN_DAY = Date.parse('2027-01-06T00:00:00.000Z');

/** The models OpenAI's notice names for 6 January 2027. */
const ENDING_MODELS = ['tts-1', 'tts-1-hd', 'gpt-4o-mini-tts', 'gpt-4o-mini-tts-2025-03-20', 'gpt-4o-mini-tts-2025-12-15'];

/** Bytes that start as an MP3 file does: an empty ID3v2 tag, then a layer III frame. */
const MP3 = Buffer.concat([Buffer.from([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 0]), Buffer.from([0xff, 0xfb, 0x90, 0x64]), Buffer.alloc(50, 3)]);

const ENV = ['OPENAI_API_KEY', 'ELEVENLABS_API_KEY', 'DEEPGRAM_API_KEY', 'OPENAI_BASE_URL', 'DEEPGRAM_BASE_URL', 'OLLAMA_BASE_URL', 'TTS_PROVIDER', 'AGENTOS_AUDIO_DIR'];
const savedEnv: Record<string, string | undefined> = {};

/** The audio directory of this test file. */
const AUDIO = mkdtempSync(join(tmpdir(), 'voice-tts-realtime-'));
afterAll(() => rmSync(AUDIO, { recursive: true, force: true }));

/** Every socket a tool of the running test opened, and its `fetch` stub. */
let sockets: ScriptedSocket[] = [];
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  sockets = [];
  fetchMock = vi.fn(async () => new Response(MP3, { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
  for (const name of ENV) {
    savedEnv[name] = process.env[name];
    delete process.env[name];
  }
});

afterEach(() => {
  for (const socket of sockets) socket.close();
  vi.unstubAllGlobals();
  for (const name of ENV) {
    if (savedEnv[name] === undefined) delete process.env[name];
    else process.env[name] = savedEnv[name];
  }
});

/** Three frames, and the text itself as the transcript. */
const spoken = (): Reply => ({ audio: [pcm(1), pcm(2), pcm(3)] });

/**
 * The pack's text_to_speech tool with an OpenAI key alone, a scripted
 * Realtime socket and the clock on the day before the shutdown.
 */
function tts(options: Record<string, unknown> = {}, script: (text: string) => Reply = spoken, opening?: string | Opening) {
  const pack = createExtensionPack({
    options: {
      audioDir: AUDIO,
      now: () => DAY_BEFORE,
      openaiRealtimeSocket: (url: string) => {
        const socket = new ScriptedSocket(url, script, opening);
        sockets.push(socket);
        return socket;
      },
      ...options,
    },
    getSecret: (id: string) => ({ 'openai.apiKey': 'sk-openai-secret' })[id],
  });
  return pack.descriptors.find((descriptor) => descriptor.id === 'text_to_speech').payload;
}

/** A call's context for a user, as AgentOS passes one. */
const as = (userId: string) => ({ gmiId: 'gmi', personaId: 'persona', userContext: { userId } });

/** The audio files saved anywhere under a directory. */
function saved(dir: string): string[] {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return [];
  return readdirSync(dir, { recursive: true })
    .map(String)
    .filter((name) => /agentos-audio-/.test(name));
}

describe('OpenAI with no model named: one Realtime session', () => {
  it('speaks on gpt-realtime-2.1-mini, saves the frames in order as a WAV file, closes the session, and never posts to the speech endpoint', async () => {
    const result = await tts().execute({ text: 'Hello there, world.' }, as('user-1'));

    expect(sockets).toHaveLength(1);
    const [socket] = sockets;
    expect(socket.url).toBe('wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1-mini');
    expect(socket.sent.map((frame) => frame.type)).toEqual(['session.update', 'response.create']);
    expect(socket.sent[0].session.audio.output).toEqual({ voice: 'marin', format: { type: 'audio/pcm', rate: 24000 } });
    expect(socket.sent[1].response).toMatchObject({ conversation: 'none', input: [], output_modalities: ['audio'] });
    expect(socket.sent[1].response.instructions).toContain('<text>\nHello there, world.\n</text>');
    expect(socket.ended).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();

    expect(result.success).toBe(true);
    const file = fileURLToPath(result.output.audioUrl);
    expect(basename(file)).toMatch(/^agentos-audio-[0-9a-f]{32}\.wav$/);
    const bytes = readFileSync(file);
    const samples = Buffer.concat([pcm(1), pcm(2), pcm(3)]);
    // A 44-byte RIFF header of 24 kHz mono 16-bit PCM, then the frames in the order they arrived.
    expect(bytes).toHaveLength(44 + samples.length);
    expect(bytes.toString('latin1', 0, 4)).toBe('RIFF');
    expect(bytes.readUInt32LE(4)).toBe(36 + samples.length);
    expect(bytes.toString('latin1', 8, 16)).toBe('WAVEfmt ');
    expect([bytes.readUInt32LE(16), bytes.readUInt16LE(20), bytes.readUInt16LE(22)]).toEqual([16, 1, 1]);
    expect([bytes.readUInt32LE(24), bytes.readUInt32LE(28), bytes.readUInt16LE(32), bytes.readUInt16LE(34)]).toEqual([24000, 48000, 2, 16]);
    expect(bytes.toString('latin1', 36, 40)).toBe('data');
    expect(bytes.readUInt32LE(40)).toBe(samples.length);
    expect(bytes.subarray(44)).toEqual(samples);

    expect(result.output).toEqual({
      audioUrl: result.output.audioUrl,
      bytes: 44 + samples.length,
      contentType: 'audio/wav',
      format: 'wav',
      provider: 'openai',
      model: 'gpt-realtime-2.1-mini',
      voice: 'marin',
      characters: 19,
      durationEstimateMs: 30,
      transcript: 'Hello there, world.',
      verdict: { match: true, ratio: 1 },
    });
  });

  it('opens a named Realtime model at the Realtime address of the API base', async () => {
    const result = await tts({ openaiBaseUrl: 'http://127.0.0.1:8787/v1/' }).execute({ text: 'Hi', provider: 'openai', model: 'gpt-realtime-2.1' }, {});

    expect(sockets[0].url).toBe('ws://127.0.0.1:8787/v1/realtime?model=gpt-realtime-2.1');
    expect(result.output).toMatchObject({ provider: 'openai', model: 'gpt-realtime-2.1', format: 'wav' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ['nova', 'marin', ['voice']],
    ['onyx', 'cedar', ['voice']],
    ['Fable', 'ballad', ['voice']],
    ['voice_custom1', 'marin', ['voice']],
    // A name every object inherits is no stand-in.
    ['constructor', 'marin', ['voice']],
    ['Coral', 'coral', undefined],
    ['cedar', 'cedar', undefined],
  ])('speaks the voice %s as %s, and says so', async (asked, voice, notSent) => {
    const result = await tts().execute({ text: 'Hi', provider: 'openai', voice: asked }, {});

    expect(sockets[0].sent[0].session.audio.output.voice).toBe(voice);
    expect(result.output.voice).toBe(voice);
    expect(result.output.notSent).toEqual(notSent);
  });

  it('names every setting the Realtime API does not take, and the format it made', async () => {
    const result = await tts().execute({ text: 'Hi', voice: 'nova', format: 'mp3', speed: 1.2, stability: 0.4, instructions: 'calm' }, {});

    expect(result.output).toMatchObject({ format: 'wav', contentType: 'audio/wav', notSent: ['voice', 'format', 'speed', 'stability', 'instructions'] });
    expect(JSON.stringify(sockets[0].sent)).not.toContain('calm');

    const wav = await tts().execute({ text: 'Hi', provider: 'openai', format: 'wav' }, {});
    expect(wav.output).not.toHaveProperty('notSent');
  });
});

describe("what the model's transcript decides", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'voice-tts-realtime-case-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const TEXT = 'one two three four five six';

  it.each([
    ['all of the words but one', 'one two three four five', 5 / 6],
    ['half of the words', 'one two three', 0.5],
  ])('returns and flags a transcript with %s', async (_name, transcript, ratio) => {
    const result = await tts({ audioDir: dir }, () => ({ audio: [pcm(1)], transcript })).execute({ text: TEXT, provider: 'openai' }, {});

    expect(result.success).toBe(true);
    expect(result.output).toMatchObject({ transcript, verdict: { match: false, ratio }, partialMatch: true, format: 'wav' });
    expect(saved(dir)).toHaveLength(1);
    expect(sockets[0].ended).toBe(true);
  });

  it('returns a transcript that matches without the flag, whatever its case and punctuation', async () => {
    const result = await tts({ audioDir: dir }, () => ({ audio: [pcm(1)], transcript: 'One, two, three, four, five, six.' })).execute({ text: TEXT, provider: 'openai' }, {});

    expect(result.output.verdict).toEqual({ match: true, ratio: 1 });
    expect(result.output).not.toHaveProperty('partialMatch');
    expect(saved(dir)).toHaveLength(1);
  });

  it('returns and flags a long reply whose share of words the comparison did not count in full', async () => {
    // 1,001 one-letter words, read with the first and the last one wrong. Over a million pairs of words lie between
    // the shared start and end of the two, so the comparison counts that start and end alone, none here, and marks
    // the ratio as the least the two share (`ratioIsFloor`): it is no ground to refuse the reply.
    const text = Array(1001).fill('a').join(' ');
    const transcript = ['x', ...Array(999).fill('a'), 'y'].join(' ');
    const result = await tts({ audioDir: dir }, () => ({ audio: [pcm(1)], transcript })).execute({ text, provider: 'openai' }, {});

    expect(result.success).toBe(true);
    expect(result.output).toMatchObject({ transcript, verdict: { match: false, ratio: 0, ratioIsFloor: true }, partialMatch: true, format: 'wav' });
    expect(saved(dir)).toHaveLength(1);
    expect(sockets[0].ended).toBe(true);
  });

  it.each([
    ['a transcript with under half of the words', { audio: [pcm(1)], transcript: 'one two nine nine nine nine' }, "openai's reply did not read the text, so it was not saved: its transcript shares 33% of the text's words in order, under half."],
    ['no transcript', { audio: [pcm(1)], transcript: null }, "openai's reply came with no transcript of what it said, so it was not saved."],
    ['no audio', { audio: [] }, 'openai answered with no audio.'],
    ['a failed reply', { audio: [pcm(1)], status: 'failed', message: 'the model is overloaded' }, "openai's reply failed: the model is overloaded"],
    ['a request OpenAI refuses', { refuse: 'rate limit reached' }, "openai's reply failed: rate limit reached"],
    ['a socket OpenAI drops before the reply ends', { drop: true }, 'openai closed the Realtime session before the reply ended.'],
  ])('fails on %s, saves nothing, and closes the session', async (_name, reply, message) => {
    const result = await tts({ audioDir: dir }, () => reply).execute({ text: TEXT, provider: 'openai' }, {});

    expect(result).toEqual({ success: false, error: message });
    expect(saved(dir)).toEqual([]);
    expect(sockets).toHaveLength(1);
    expect(sockets[0].ended).toBe(true);
  });

  it('fails when the session is refused, with the key taken out of the error', async () => {
    const result = await tts({ audioDir: dir }, spoken, 'Incorrect API key provided: sk-openai-secret.').execute({ text: TEXT, provider: 'openai' }, {});

    expect(result).toEqual({ success: false, error: "openai's Realtime session did not open: Incorrect API key provided: [redacted]." });
    expect(saved(dir)).toEqual([]);
    expect(sockets[0].ended).toBe(true);
  });

  it('says the share of words a refused reply read and never its transcript, so a key the model read out is not in the error', async () => {
    // The key starts at the 291st character of the transcript.
    const transcript = `${'nine '.repeat(58)}sk-openai-secret nine`;
    const result = await tts({ audioDir: dir }, () => ({ audio: [pcm(1)], transcript })).execute({ text: TEXT, provider: 'openai' }, {});

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/^openai's reply did not read the text, so it was not saved: its transcript shares \d+% of the text's words in order, under half\.$/);
    expect(result.error).not.toContain('sk-openai');
    expect(saved(dir)).toEqual([]);
  });

  it('takes each key of a comma-separated list out of an error that names one of them', async () => {
    const tool = tts({ audioDir: dir, openaiApiKey: 'sk-first-of-two, sk-second-of-two' }, spoken, 'Incorrect API key provided: sk-second-of-two.');
    const result = await tool.execute({ text: TEXT, provider: 'openai' }, {});

    expect(result).toEqual({ success: false, error: "openai's Realtime session did not open: Incorrect API key provided: [redacted]." });
    expect(sockets).toHaveLength(1);
  });

  it('gives the opening of the session and its reply one deadline, however many keys of a list are tried', async () => {
    // OpenAI refuses the first key after 120 ms and never answers the second: the call has 200 ms, not 200 ms a key.
    const openings: Opening[] = [{ error: { message: 'Incorrect API key provided.', code: 'invalid_api_key' }, afterMs: 120 }, { silent: true }];
    const tool = tts({
      audioDir: dir,
      requestTimeoutMs: 200,
      openaiApiKey: 'sk-refused-of-two,sk-silent-of-two',
      openaiRealtimeSocket: (url: string) => {
        const socket = new ScriptedSocket(url, spoken, openings[sockets.length]);
        sockets.push(socket);
        return socket;
      },
    });
    const result = await tool.execute({ text: TEXT, provider: 'openai' }, {});

    expect(result).toEqual({ success: false, error: 'openai took longer than 200 ms (requestTimeoutMs), so the request was stopped.' });
    expect(sockets).toHaveLength(2);
    // The attempt in progress at the deadline ends at its own connect timeout, and its socket with it.
    await vi.waitFor(() => expect(sockets.map((socket) => socket.ended)).toEqual([true, true]));
    expect(saved(dir)).toEqual([]);
  });

  it('cuts a long error at 800 characters, and takes a key that crosses the cut out whole', async () => {
    const opening = "openai's Realtime session did not open: ";
    // The key starts 10 characters before the cut.
    const refusal = `${'y'.repeat(790 - opening.length)}sk-openai-secret and much more ${'z'.repeat(5000)}`;
    const result = await tts({ audioDir: dir }, spoken, refusal).execute({ text: TEXT, provider: 'openai' }, {});

    expect(result).toEqual({ success: false, error: `${opening}${'y'.repeat(790 - opening.length)}[redacted]` });
  });

  it('fails on audio past maxAudioBytes, and on a reply that outlasts requestTimeoutMs', async () => {
    // 1,440 bytes of PCM and a 44-byte header, against 1,024.
    const large = await tts({ audioDir: dir, maxAudioBytes: 1024 }).execute({ text: TEXT, provider: 'openai' }, {});
    expect(large).toEqual({ success: false, error: "openai's answer is larger than 1024 bytes (maxAudioBytes), so it was not saved." });

    const slow = await tts({ audioDir: dir, requestTimeoutMs: 200 }, () => ({ stall: true })).execute({ text: TEXT, provider: 'openai' }, {});
    expect(slow).toEqual({ success: false, error: 'openai took longer than 200 ms (requestTimeoutMs), so the request was stopped.' });

    expect(saved(dir)).toEqual([]);
    expect(sockets.map((socket) => socket.ended)).toEqual([true, true]);
  });
});

describe('a model OpenAI removes from the speech endpoint on 6 January 2027', () => {
  it.each(ENDING_MODELS)('posts %s to the speech endpoint the day before, and opens no session', async (model) => {
    const result = await tts({ now: () => DAY_BEFORE }).execute({ text: 'Hi', provider: 'openai', model, voice: 'nova' }, {});

    expect(sockets).toHaveLength(0);
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.openai.com/v1/audio/speech');
    expect(JSON.parse(init.body)).toEqual({ model, voice: 'nova', input: 'Hi', response_format: 'mp3' });
    expect(result.output).toMatchObject({ provider: 'openai', model, voice: 'nova', format: 'mp3' });
    expect(result.output).not.toHaveProperty('transcript');
  });

  it.each(ENDING_MODELS)('refuses %s from the shutdown day, naming the day, its source and the replacement, and sends nothing', async (model) => {
    const result = await tts({ now: () => SHUTDOWN_DAY }).execute({ text: 'Hi', provider: 'openai', model }, {});

    expect(result).toEqual({
      success: false,
      error:
        `OpenAI removed ${model} from /v1/audio/speech on 6 January 2027 (https://developers.openai.com/api/docs/deprecations). ` +
        'Its replacement, gpt-realtime-2.1-mini, speaks through the Realtime API: leave the model unset, or name a Realtime model.',
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(sockets).toHaveLength(0);
  });

  it('speaks through the Realtime API on that day when no model is named', async () => {
    const result = await tts({ now: () => SHUTDOWN_DAY }).execute({ text: 'Hi' }, {});

    expect(result.output).toMatchObject({ provider: 'openai', model: 'gpt-realtime-2.1-mini', format: 'wav' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("asks a server of the host's own for tts-1 on any day, when it is set as OpenAI's base URL", async () => {
    const tool = tts({ now: () => SHUTDOWN_DAY, openaiBaseUrl: 'http://127.0.0.1:8880/v1' });
    const result = await tool.execute({ text: 'Hi', provider: 'openai', model: 'tts-1' }, {});

    expect(fetchMock.mock.calls[0][0]).toBe('http://127.0.0.1:8880/v1/audio/speech');
    expect(result.output).toMatchObject({ provider: 'openai', model: 'tts-1' });
    expect(sockets).toHaveLength(0);
  });

  it("leaves a compatible server its own model name: the request goes to that server on any day, and no session opens", async () => {
    const tool = tts({ now: () => SHUTDOWN_DAY, compatibleBaseUrl: 'http://127.0.0.1:8880/v1' });
    const result = await tool.execute({ text: 'Hi', provider: 'openai-compatible' }, {});

    expect(fetchMock.mock.calls[0][0]).toBe('http://127.0.0.1:8880/v1/audio/speech');
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ model: 'tts-1', voice: 'alloy', input: 'Hi', response_format: 'mp3' });
    expect(result.output).toMatchObject({ provider: 'openai-compatible', model: 'tts-1' });
    expect(sockets).toHaveLength(0);
  });
});

// @ts-nocheck
/**
 * One clip of speech from OpenAI's Realtime API: one session of AgentOS's
 * `OpenAIRealtimeTTS`, one reply, every audio frame gathered in order until
 * the reply ends, and the session always closed.
 *
 * AgentOS's own one-shot provider on the Realtime API, `OpenAIRealtimeBatchTTS`
 * (https://github.com/framerslab/agentos/issues/1153), replaces this module
 * when the pack's peer range reaches the release that has it.
 *
 * The Realtime API has no mode that speaks text as given: the model reads it
 * because the reply's instructions say so, and OpenAI promises no
 * word-for-word reading. The session is opened with `outputTranscript`, so
 * the reply ends with the model's own transcript of its audio and a verdict
 * on whether it matches the text, and a clip is judged by them.
 */

import { OpenAIRealtimeTTS } from '@framers/agentos/io/voice-pipeline/providers/OpenAIRealtimeTTS';

/** The sample rate of a Realtime session's audio: mono 16-bit PCM. */
export const REALTIME_SAMPLE_RATE = 24000;

/** The length of the RIFF header {@link wavFromPcm} writes. */
export const WAV_HEADER_BYTES = 44;

/** The least share of the text's words, in order, a reply's transcript must hold for its audio to be returned. */
export const LEAST_SPOKEN_RATIO = 0.5;

/** A clip the model spoke, with what it says it said. */
export interface RealtimeClip {
  /** The reply's audio: 24 kHz mono 16-bit PCM, its frames in the order they arrived. */
  pcm: Buffer;
  /** The model's own transcript of that audio. */
  transcript: string;
  /**
   * Whether the transcript's words equal the text's (`match`), and the share of words the two hold in common, in
   * order (`ratio`, 0 to 1). `ratioIsFloor` is set when the comparison counted the shared start and end of two long
   * word sequences alone: the ratio is then the least the two share.
   */
  verdict: { match: boolean; ratio: number; ratioIsFloor?: true };
}

/** What {@link speakOnce} needs. */
export interface RealtimeSpeechRequest {
  apiKey: string;
  /** A Realtime model. */
  model: string;
  /** A voice of the Realtime API. */
  voice: string;
  /** The text to speak. */
  text: string;
  /** The Realtime WebSocket address, without a query. */
  url: string;
  /** The deadline of the whole call, the opening of the session included, in milliseconds. */
  timeoutMs: number;
  /** The most bytes of PCM gathered. */
  maxBytes: number;
  /** The setting that names that limit, for its error. */
  maxBytesName: string;
  /** A connecting socket in place of the one `OpenAIRealtimeTTS` opens with the key; it carries its own authentication. */
  socketFactory?: (url: string) => unknown;
}

/** A failure's message, whatever was thrown. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Speaks a text once and returns the clip.
 *
 * Three outcomes. The call fails, with nothing returned, when the session
 * does not open, the reply fails or is refused, the socket is lost, the
 * deadline or the byte limit is passed, no audio came, no transcript came,
 * or the transcript shares under half of the text's words in order. A
 * transcript that shares at least half of them but not all is returned with
 * `verdict.match` false, for the caller to flag, and so is one whose share
 * was not counted in full (`verdict.ratioIsFloor`). A transcript that matches
 * is returned with `verdict.match` true.
 *
 * @throws Error with a message meant for the caller, for every failure above.
 */
export async function speakOnce(request: RealtimeSpeechRequest): Promise<RealtimeClip> {
  const { text, timeoutMs, maxBytes } = request;
  const started = Date.now();
  const tookTooLong = (): Error => new Error(`openai took longer than ${timeoutMs} ms (requestTimeoutMs), so the request was stopped.`);
  const provider = new OpenAIRealtimeTTS({
    apiKey: request.apiKey,
    model: request.model,
    baseUrl: request.url,
    outputTranscript: true,
    connectTimeoutMs: Math.min(10_000, timeoutMs),
    ...(request.socketFactory ? { socketFactory: request.socketFactory } : {}),
  });

  // The call has one deadline, the opening included. `OpenAIRealtimeTTS` gives each key of a list it tries the whole
  // `connectTimeoutMs` and cannot be told to stop opening, so the opening is raced against the deadline: the call
  // ends there, the attempt in progress ends at its own connect timeout, and a session that opens later is closed.
  let session;
  let expired = false;
  let openingTimer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    openingTimer = setTimeout(() => {
      expired = true;
      reject(tookTooLong());
    }, timeoutMs);
  });
  const opening = provider.startSession({ voice: request.voice });
  try {
    session = await Promise.race([opening, deadline]);
  } catch (error) {
    if (!expired) throw new Error(`openai's Realtime session did not open: ${messageOf(error)}`);
    opening.then(
      (late) => late.close(),
      () => {},
    );
    throw error;
  } finally {
    clearTimeout(openingTimer);
  }

  const frames: Buffer[] = [];
  let bytes = 0;
  let reply: { transcript: string; verdict: { match: boolean; ratio: number; ratioIsFloor?: boolean } } | undefined;
  let failure: Error | undefined;
  let endedEarly = false;
  let closedHere = false;
  let dropped = false;
  const close = (): void => {
    closedHere = true;
    session.close();
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    session.on('audio', (chunk: { audio: Buffer }) => {
      if (failure) return;
      bytes += chunk.audio.length;
      if (bytes > maxBytes) {
        failure = new Error(`openai's answer is larger than ${maxBytes + WAV_HEADER_BYTES} bytes (${request.maxBytesName}), so it was not saved.`);
        close();
        return;
      }
      frames.push(chunk.audio);
    });
    session.on('reply_transcript', (ended: { transcript: string; verdict: { match: boolean; ratio: number; ratioIsFloor?: boolean } }) => {
      reply = ended;
    });
    session.on('error', (error: Error) => {
      failure ??= new Error(`openai's reply failed: ${messageOf(error)}`);
    });
    // OpenAI ended the reply before all of its text was spoken: the transcript says how much was.
    session.on('warning', () => {
      endedEarly = true;
    });
    session.on('close', () => {
      if (!closedHere) dropped = true;
    });
    timer = setTimeout(() => {
      failure ??= tookTooLong();
      close();
    }, Math.max(0, timeoutMs - (Date.now() - started)));

    session.pushTokens(text);
    // Settles when the reply has ended, spoken or failed, and when the session is closed.
    await session.flush();
  } finally {
    clearTimeout(timer);
    close();
  }

  if (failure) throw failure;
  if (dropped && !reply) throw new Error('openai closed the Realtime session before the reply ended.');
  if (bytes === 0) throw new Error('openai answered with no audio.');
  const transcript = reply?.transcript.trim() ?? '';
  if (!reply || !transcript) {
    throw new Error("openai's reply came with no transcript of what it said, so it was not saved.");
  }
  // Past a million pairs of words between their shared start and end, `spokenMatch` counts that start and end alone,
  // and from `@framers/agentos` 0.27.0 marks the ratio as the least the two share (`ratioIsFloor`). Such a ratio
  // says nothing of the words between, so it refuses no reply: the clip is returned, flagged, as the core's own
  // one-shot provider returns it. An earlier core sets no mark, and its ratio is read as it stands.
  const ratioIsFloor = reply.verdict.ratioIsFloor === true;
  if (!ratioIsFloor && reply.verdict.ratio < LEAST_SPOKEN_RATIO) {
    // The share alone, never the transcript: an error is passed on and cut to a length, and a transcript can hold anything.
    throw new Error(
      `openai's reply did not read the text, so it was not saved: its transcript shares ${Math.round(reply.verdict.ratio * 100)}% of the text's words in order, under half` +
        `${endedEarly ? ', and OpenAI ended the reply before all of its text was spoken' : ''}.`,
    );
  }
  return {
    pcm: Buffer.concat(frames, bytes),
    transcript,
    verdict: { match: reply.verdict.match, ratio: reply.verdict.ratio, ...(ratioIsFloor ? { ratioIsFloor: true as const } : {}) },
  };
}

/**
 * A WAV file of mono 16-bit PCM: a 44-byte RIFF header and the samples. A
 * trailing byte that is half a sample is left out.
 *
 * @param pcm - The samples, little-endian.
 * @param sampleRate - Samples per second.
 * @returns The file's bytes.
 */
export function wavFromPcm(pcm: Buffer, sampleRate = REALTIME_SAMPLE_RATE): Buffer {
  const samples = pcm.length % 2 ? pcm.subarray(0, pcm.length - 1) : pcm;
  const header = Buffer.alloc(WAV_HEADER_BYTES);
  header.write('RIFF', 0, 'latin1');
  header.writeUInt32LE(WAV_HEADER_BYTES - 8 + samples.length, 4);
  header.write('WAVE', 8, 'latin1');
  header.write('fmt ', 12, 'latin1');
  header.writeUInt32LE(16, 16); // the size of the fmt chunk
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // one channel
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28); // bytes a second
  header.writeUInt16LE(2, 32); // bytes a sample
  header.writeUInt16LE(16, 34); // bits a sample
  header.write('data', 36, 'latin1');
  header.writeUInt32LE(samples.length, 40);
  return Buffer.concat([header, samples]);
}

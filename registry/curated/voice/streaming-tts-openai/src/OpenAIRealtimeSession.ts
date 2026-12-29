// @ts-nocheck
/**
 * @file OpenAIRealtimeSession.ts
 * @description The provider's session on OpenAI's Realtime API: the pack's sentence chunking and events over a
 * session of AgentOS's `OpenAIRealtimeTTS`, which owns the socket and the protocol.
 *
 * {@link OpenAIRealtimeSession} emits the events of {@link OpenAITTSSession}, and one more:
 *
 * | Event                 | Payload                           | Description                                              |
 * |-----------------------|-----------------------------------|----------------------------------------------------------|
 * | `'utterance_start'`   | `{ text: string }`                | A sentence's reply is asked of the model                 |
 * | `'audio'`             | `EncodedAudioChunk`               | Core audio event: one frame of raw 24 kHz 16-bit mono PCM |
 * | `'audio_chunk'`       | `EncodedAudioChunk`               | The same frame, for legacy subscribers                   |
 * | `'reply_transcript'`  | `RealtimeReplyTranscript`         | The model's transcript of a reply, and whether it matches |
 * | `'warning'`           | `Error`                           | A reply OpenAI ended before all of its text was spoken   |
 * | `'utterance_complete'`| `{ text, durationMs }`            | A sentence's reply ended with audio and no error         |
 * | `'flush_complete'`    | (none)                            | Flushed batch spoken without an error                    |
 * | `'cancelled'`         | `{ remaining: string }`           | Session cancelled; remaining text not spoken             |
 * | `'error'`             | `Error`                           | A reply failed, or the socket was lost                   |
 * | `'close'`             | —                                 | Session fully terminated                                 |
 *
 * ### One reply a sentence
 * Each sentence is one reply of the Realtime session, asked for after its predecessor ended, so frames reach the
 * listeners in the order of the text. A frame is emitted when it arrives: a sentence has as many `audio` events as
 * the model sent frames.
 *
 * ### The reading is the model's
 * The Realtime API has no mode that speaks text as given: the model reads it because the reply's instructions say
 * so, and OpenAI promises no word-for-word reading. `'reply_transcript'` carries what the model says it said.
 *
 * @module streaming-tts-openai/OpenAIRealtimeSession
 */

import { EventEmitter } from 'node:events';
import { AdaptiveSentenceChunker } from './AdaptiveSentenceChunker.js';
import type { EncodedAudioChunk, RealtimeReplyTranscript, RealtimeSessionSettings } from './types.js';

/** The session of `OpenAIRealtimeTTS` this one speaks through: the part of the core's `StreamingTTSSession` it calls. */
interface RealtimeSpeechSession {
  on(event: string, listener: (...args: any[]) => void): unknown;
  pushTokens(tokens: string): void;
  flush(): Promise<void>;
  close(): void;
}

/** The bytes of one second of a Realtime session's audio: 24 kHz mono 16-bit PCM. */
const PCM_BYTES_A_SECOND = 24000 * 2;

/** The sentence whose reply is in progress. */
interface ReplyInProgress {
  /** Bytes of PCM received for it. A frame's own `durationMs` is rounded to a millisecond, so frames are not summed by it. */
  bytes: number;
  /** Frames of audio received for it. */
  frames: number;
  /** Whether an error was reported while it ran. */
  failed: boolean;
}

/**
 * Active streaming TTS session on OpenAI's Realtime API.
 *
 * Construct via {@link OpenAIStreamingTTS.startSession} rather than directly: it opens the Realtime session this one
 * is given.
 */
export class OpenAIRealtimeSession extends EventEmitter {
  /** What the session did with the settings it was given: the model and voice that speak, and what was not sent. */
  readonly settings: RealtimeSessionSettings;

  /** Sentence boundary detector fed by {@link pushTokens}. */
  private readonly chunker: AdaptiveSentenceChunker;

  /** Ordered promise chain: each sentence's reply is asked for when its predecessor's has ended. */
  private chain: Promise<void> = Promise.resolve();

  /** The sentence whose reply is in progress, if any. */
  private current: ReplyInProgress | undefined;

  private failures = 0;
  private reportedFailures = 0;
  /** The chain tail the last flush drained and whether its batch failed, shared by every flush already waiting on that tail. */
  private drained: { tail: Promise<void>; failed: boolean } | undefined;
  /** An exception thrown while delivering an event (no `error` listener, or a listener that throws); the next flush rethrows it. */
  private deliveryFailure: { error: unknown } | undefined;

  /** `true` after {@link close} or {@link cancel} is called, or the socket is lost. */
  private closed = false;

  /**
   * @param realtime - An open session of AgentOS's `OpenAIRealtimeTTS`, started with `outputTranscript`.
   * @param settings - The model and voice that session speaks with, and the settings that were not sent.
   * @param maxBufferMs - The sentence flush timer, in milliseconds.
   */
  constructor(
    private readonly realtime: RealtimeSpeechSession,
    settings: RealtimeSessionSettings,
    maxBufferMs = 2000,
  ) {
    super();
    this.settings = settings;
    this.chunker = new AdaptiveSentenceChunker(maxBufferMs);
    this.chunker.on('sentence', (sentence: string) => this.enqueue(sentence));

    realtime.on('audio', (chunk: EncodedAudioChunk) => this.onAudio(chunk));
    realtime.on('reply_transcript', (reply: RealtimeReplyTranscript) => {
      if (!this.closed) this.deliver('reply_transcript', reply);
    });
    realtime.on('error', (error: Error) => this.onError(error));
    // Such as a reply OpenAI ended before all of its text was spoken; its transcript says what was said. With nothing
    // listening, one console line, as the Realtime session itself writes.
    realtime.on('warning', (warning: Error) => {
      if (this.closed) return;
      if (this.listenerCount('warning') > 0) this.deliver('warning', warning);
      else console.warn(`[openai-streaming-tts] ${warning.message}`);
    });
    realtime.on('close', () => this.onSocketClosed());
  }

  // -------------------------------------------------------------------------
  // StreamingTTSSession interface
  // -------------------------------------------------------------------------

  /**
   * Push LLM output token(s) into the sentence chunker.
   *
   * @param text - One or more LLM token characters to append.
   */
  pushTokens(text: string): void {
    if (this.closed) return;
    this.chunker.pushTokens(text);
  }

  /**
   * Drain this text batch; completion is emitted only if every reply was spoken without an error and every event
   * of the batch was delivered without an exception.
   *
   * @throws The first exception thrown while delivering an event since the previous flush, on a closed session too.
   */
  async flush(): Promise<void> {
    if (this.closed) {
      // Nothing is left to drain, but an exception kept while the session ended, such as a lost socket's error
      // with nothing listening, is this flush's to rethrow.
      this.rethrowDeliveryFailure();
      return;
    }
    this.chunker.flush();
    const tail = this.chain;
    // A flush that starts after its tail was drained has an empty batch of its own.
    const drainedBefore = this.drained?.tail === tail;
    await tail;
    // Flushes that awaited the same tail share one outcome, so a failed batch never completes. An exception kept from
    // an event's delivery fails the batch too: one flush rethrows it, and no other flush of the batch completes.
    if (drainedBefore || this.drained?.tail !== tail) {
      this.drained = { tail, failed: this.failures !== this.reportedFailures || this.deliveryFailure !== undefined };
      this.reportedFailures = this.failures;
    }
    this.rethrowDeliveryFailure();
    if (!this.closed && !this.drained.failed) this.emit('flush_complete');
  }

  /**
   * Stop speaking, end the Realtime session and emit `'cancelled'` with the text left in the chunker.
   *
   * No further events are emitted after `cancel()`.
   */
  cancel(): void {
    if (this.closed) return;
    this.closed = true;
    const remaining = this.chunker.cancel();
    this.realtime.close();
    this.emit('cancelled', { remaining });
  }

  /**
   * End the session and its socket, and emit `'close'`. Idempotent.
   */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.chunker.cancel();
    this.realtime.close();
    this.emit('close');
  }

  // -------------------------------------------------------------------------
  // Internal
  // -------------------------------------------------------------------------

  /** Throws the exception kept from an event's delivery, if any: each is thrown once. */
  private rethrowDeliveryFailure(): void {
    const thrown = this.deliveryFailure;
    this.deliveryFailure = undefined;
    if (thrown) throw thrown.error;
  }

  /**
   * Append a sentence to the chain. The tail always settles: a sentence whose event delivery throws fails only
   * itself, later sentences run, and the next flush rethrows the exception.
   *
   * @param sentence - The sentence to speak.
   */
  private enqueue(sentence: string): void {
    if (this.closed || !sentence.trim()) return;
    this.chain = this.chain
      .then(async () => { if (!this.closed) await this.speak(sentence); })
      .catch((error: unknown) => { this.deliveryFailure ??= { error }; });
  }

  /**
   * Speak one sentence as one reply, and wait for the reply to end. A reply that ends with no audio and no error is
   * reported as an error: nothing was said.
   *
   * @param sentence - The sentence to speak.
   */
  private async speak(sentence: string): Promise<void> {
    this.emit('utterance_start', { text: sentence });
    if (this.closed) return;
    const reply: ReplyInProgress = { bytes: 0, frames: 0, failed: false };
    this.current = reply;
    try {
      this.realtime.pushTokens(sentence);
      // Settles when the reply has ended, spoken or failed, and when the Realtime session is cut or closed.
      await this.realtime.flush();
    } finally {
      if (this.current === reply) this.current = undefined;
    }
    if (this.closed || reply.failed) return;
    if (reply.frames === 0) {
      this.failures += 1;
      this.reportError(new Error('OpenAI Realtime reply ended with no audio'));
      return;
    }
    this.emit('utterance_complete', { text: sentence, durationMs: (reply.bytes * 1000) / PCM_BYTES_A_SECOND });
  }

  /** Emits one frame on the core and the legacy audio events, as raw PCM. */
  private onAudio(chunk: EncodedAudioChunk): void {
    if (this.closed) return;
    if (this.current) {
      this.current.bytes += chunk.audio.byteLength;
      this.current.frames += 1;
    }
    const legacy: EncodedAudioChunk = {
      audio: chunk.audio,
      format: 'pcm',
      sampleRate: chunk.sampleRate,
      durationMs: chunk.durationMs,
      text: chunk.text,
    };
    this.deliver('audio', { ...legacy, container: 'raw', channels: 1 });
    if (!this.closed) this.deliver('audio_chunk', legacy);
  }

  /** Counts an error against the batch, once for a reply in progress, and reports it. */
  private onError(error: Error): void {
    if (this.closed) return;
    if (!this.current?.failed) this.failures += 1;
    if (this.current) this.current.failed = true;
    this.reportError(error);
  }

  /** The socket closed without `close()` or `cancel()`: a reply in progress is reported lost, then the session ends. */
  private onSocketClosed(): void {
    if (this.closed) return;
    this.closed = true;
    this.chunker.cancel();
    if (this.current) {
      this.current.failed = true;
      this.reportError(new Error('OpenAI Realtime socket closed before the reply ended'));
    }
    this.emit('close');
  }

  /** Emits `error`; an exception from its delivery, such as no listener, is kept for the next flush. */
  private reportError(error: Error): void {
    this.deliver('error', error);
  }

  /**
   * Emits an event from inside the Realtime session's own dispatch, where an exception would reach the socket's
   * listener: it is kept, and the next flush rethrows it.
   */
  private deliver(event: string, payload: unknown): void {
    try {
      this.emit(event, payload);
    } catch (error) {
      this.deliveryFailure ??= { error };
    }
  }
}

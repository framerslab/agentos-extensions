// @ts-nocheck
/**
 * @file types.ts
 * @description OpenAI-specific configuration types for the streaming TTS extension pack.
 *
 * These types define provider configuration for OpenAI speech and the
 * shared audio chunk shape emitted by the sessions.
 *
 * @module streaming-tts-openai/types
 */

/**
 * OpenAI-specific configuration for the streaming TTS provider.
 *
 * All fields except `apiKey` are optional — sensible defaults are applied
 * when omitted.  The `apiKey` field is required and must be a valid
 * OpenAI API key.
 */
export interface OpenAIStreamingTTSConfig {
  /**
   * OpenAI API key.  Must be set to a non-empty string; the pack reads this
   * from the `OPENAI_API_KEY` secret when constructed via {@link createExtensionPack}.
   */
  apiKey: string;

  /**
   * Root of the OpenAI API.
   *
   * The Realtime session opens at `{baseUrl}/v1/realtime` with the scheme as
   * `ws` or `wss`; a speech-endpoint model posts to `{baseUrl}/v1/audio/speech`.
   * Override to point at a proxy. A server that serves the speech endpoint
   * alone needs its `model` named, since no model means the Realtime API.
   * @defaultValue 'https://api.openai.com'
   */
  baseUrl?: string;

  /**
   * The model that speaks, which also picks the transport.
   *
   * - Not set, or a Realtime model such as `gpt-realtime-2.1`: OpenAI's
   *   Realtime API.
   * - Any other id: the speech endpoint, `/v1/audio/speech`. OpenAI removes
   *   `tts-1`, `tts-1-hd`, `gpt-4o-mini-tts` and its dated snapshots from it on
   *   6 January 2027; from that day a session that names one is refused with
   *   an error.
   * @defaultValue 'gpt-realtime-2.1-mini'
   * @see {@link https://developers.openai.com/api/docs/deprecations}
   */
  model?: string;

  /**
   * Voice preset.
   *
   * The Realtime API has `alloy`, `ash`, `ballad`, `coral`, `echo`, `sage`,
   * `shimmer`, `verse`, `marin` and `cedar`. It lacks three voices of the
   * speech endpoint, which read as their stand-ins: `nova` as `marin`, `onyx`
   * as `cedar`, `fable` as `ballad`. Any other id reads as `marin`. A
   * session's `settings` name the voice that speaks.
   * @defaultValue 'marin' on the Realtime API, 'nova' on the speech endpoint
   */
  voice?: string;

  /**
   * Audio output format.
   *
   * The Realtime API makes raw 24 kHz 16-bit mono PCM alone: any other format
   * named here is not sent, every chunk says `'pcm'`, and the session's
   * `settings.notSent` names `format`. The speech endpoint takes `'opus'`,
   * `'mp3'`, `'aac'`, `'flac'`, `'wav'` and `'pcm'`.
   * @defaultValue 'pcm' on the Realtime API, 'opus' on the speech endpoint
   */
  format?: string;

  /**
   * Maximum time in milliseconds to buffer LLM tokens before forcing a
   * flush to a synthesis request, even without a sentence-boundary punctuation mark.
   *
   * Lower values reduce latency at the cost of more, shorter replies.
   * @defaultValue 2000
   */
  maxBufferMs?: number;

  /**
   * The clock the shutdown day of a speech-endpoint model is read against,
   * in milliseconds since the epoch.
   * @defaultValue Date.now
   */
  now?: () => number;

  /**
   * A connecting socket for the Realtime API, handed to AgentOS's
   * `OpenAIRealtimeTTS` in place of the one it opens with the API key. The
   * factory supplies the authentication of its own upgrade: a host that
   * reaches OpenAI through a broker passes one, and so does a test.
   */
  socketFactory?: (url: string) => unknown;
}

/**
 * Generic streaming TTS session config forwarded from the voice pipeline.
 *
 * This is the provider-agnostic shape the AgentOS voice pipeline passes to
 * {@link OpenAIStreamingTTS.startSession}.
 */
export interface StreamingTTSConfig {
  /**
   * Language of the text, a BCP-47 tag (e.g. `'en-US'`). On the Realtime API
   * the transcript check reads it, so numbers written in that language's
   * words compare with digits. The speech endpoint is not sent it.
   */
  language?: string;
  /** Provider-specific options forwarded verbatim to the adapter. */
  providerOptions?: Record<string, unknown>;
}

/**
 * What a Realtime session did with the settings it was given, on
 * {@link OpenAIRealtimeSession.settings}.
 */
export interface RealtimeSessionSettings {
  /** The Realtime model that speaks. */
  model: string;
  /** The voice that speaks: the one asked for, or its stand-in when the Realtime API lacks it. */
  voice: string;
  /** The audio of every chunk: raw 16-bit mono PCM. */
  format: 'pcm';
  /** Samples per second of that audio. */
  sampleRate: 24000;
  /**
   * Settings given that the Realtime API does not take, and that were not
   * sent: `'voice'` when a stand-in speaks, `'format'` when a format other
   * than `'pcm'` was named.
   */
  notSent: string[];
}

/**
 * The payload of a Realtime session's `'reply_transcript'`, emitted when a
 * sentence's reply ends, after its last audio. It is the payload AgentOS's
 * `OpenAIRealtimeTTS` emits.
 */
export interface RealtimeReplyTranscript {
  /** The sentence the reply was asked to read. */
  text: string;
  /** The model's own transcript of the reply's audio; the empty string when none came. */
  transcript: string;
  /** Whether the transcript's words equal the text's, and the share of words the two hold in common, in order (0 to 1). */
  verdict: { match: boolean; ratio: number };
}

/**
 * A single chunk of synthesized audio emitted by a session.
 *
 * The `audio` field holds the raw bytes returned by OpenAI.
 * The `format` field identifies the codec so the caller can feed it to the
 * correct decoder.
 */
export interface EncodedAudioChunk {
  /** Raw audio bytes in the codec identified by {@link format}. */
  audio: Buffer;

  /**
   * Codec / container format: `'pcm'` for every chunk of a Realtime session,
   * and on the speech endpoint the `response_format` sent to the API
   * (e.g. `'opus'`, `'mp3'`, `'pcm'`).
   */
  format: string;

  /**
   * Nominal sample rate of the audio, in Hz.
   *
   * OpenAI speech is 24 kHz output regardless of format.
   */
  sampleRate: number;

  /**
   * Playback duration in milliseconds.
   *
   * Measured from the sample bytes for PCM. For a compressed format of the
   * speech endpoint it is computed heuristically from word count (~150 WPM),
   * so callers should treat that as a hint rather than a precise value.
   */
  durationMs: number;

  /**
   * The input text sentence that produced this audio chunk.
   *
   * Useful for alignment, subtitle generation, or logging.
   */
  text: string;
}

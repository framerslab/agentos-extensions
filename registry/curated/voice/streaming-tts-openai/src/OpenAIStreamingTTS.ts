// @ts-nocheck
/**
 * @file OpenAIStreamingTTS.ts
 * @description {@link IStreamingTTS}-compatible factory for OpenAI TTS sessions.
 *
 * {@link OpenAIStreamingTTS} creates a session on demand, on the transport the
 * model speaks on: an {@link OpenAIRealtimeSession} over AgentOS's
 * `OpenAIRealtimeTTS` when no model or a Realtime model is named, and an
 * {@link OpenAITTSSession} on the speech endpoint for any other model. It
 * holds an active-session count used to implement {@link isStreaming}, and
 * one Realtime provider a model.
 *
 * @module streaming-tts-openai/OpenAIStreamingTTS
 */

import { OpenAIRealtimeTTS } from '@framers/agentos/io/voice-pipeline/providers/OpenAIRealtimeTTS';

import { OpenAIRealtimeSession } from './OpenAIRealtimeSession.js';
import { OpenAITTSSession } from './OpenAITTSSession.js';
import { DEFAULT_REALTIME_MODEL, realtimeUrl, realtimeVoice, speechTransport } from './openaiSpeech.js';
import type { OpenAIStreamingTTSConfig, StreamingTTSConfig } from './types.js';

/** A setting given as a string that is not blank, trimmed; else `undefined`. */
function named(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

// ---------------------------------------------------------------------------
// Main class
// ---------------------------------------------------------------------------

/**
 * Factory for OpenAI-backed streaming TTS sessions.
 *
 * Instantiate once per agent and reuse across voice turns.  Each call to
 * {@link startSession} creates an independent session that owns its own
 * connection: a Realtime socket, or the HTTP requests of the speech endpoint.
 *
 * @example
 * ```ts
 * const tts = new OpenAIStreamingTTS({ apiKey: process.env.OPENAI_API_KEY! });
 * const session = await tts.startSession();
 *
 * session.on('audio', (chunk) => audioPlayer.enqueue(chunk.audio));
 * session.on('reply_transcript', ({ text, transcript, verdict }) => {
 *   if (!verdict.match) console.warn(`asked for "${text}", heard "${transcript}"`);
 * });
 *
 * llm.on('token', (tok) => session.pushTokens(tok));
 * llm.on('end',   ()    => session.flush());
 * ```
 */
export class OpenAIStreamingTTS {
  /**
   * Stable provider identifier used by the voice pipeline to select between
   * registered TTS implementations.
   */
  readonly providerId = 'openai-streaming-tts';

  /** `true` while at least one session is open and not yet closed. */
  get isStreaming(): boolean {
    return this._activeSessions > 0;
  }

  /** Count of sessions opened but not yet closed or cancelled. */
  private _activeSessions = 0;

  /** AgentOS's Realtime provider for each model spoken, so a list of keys rotates across sessions. */
  private readonly realtime = new Map<string, OpenAIRealtimeTTS>();

  /** The notices already written about settings the Realtime API does not take: each is written once. */
  private readonly said = new Set<string>();

  /**
   * @param config - OpenAI provider configuration.  `apiKey` is required;
   *   all other fields have sensible defaults.
   */
  constructor(private readonly config: OpenAIStreamingTTSConfig) {}

  /**
   * Open a new streaming TTS session.
   *
   * Provider-specific options can be forwarded via `config.providerOptions`
   * under the following keys:
   * - `model`        — The model, which picks the transport (default `'gpt-realtime-2.1-mini'`, on the Realtime API).
   * - `voice`        — Voice preset (default `'marin'` on the Realtime API).
   * - `format`       — Output format (the Realtime API makes `'pcm'` alone).
   * - `maxBufferMs`  — Flush timer duration ms (default `2000`).
   *
   * @param config - Generic session config merged with provider defaults.
   * @returns A ready-to-use session: an {@link OpenAIRealtimeSession}, or an
   *   {@link OpenAITTSSession} when the model is one of the speech endpoint.
   * @throws When the Realtime session cannot be opened, and from 6 January
   *   2027 when the model is one OpenAI removed from the speech endpoint.
   */
  async startSession(config?: StreamingTTSConfig): Promise<OpenAIRealtimeSession | OpenAITTSSession> {
    const provOpts = (config?.providerOptions ?? {}) as Partial<OpenAIStreamingTTSConfig>;

    // Session-level overrides take precedence over factory-level config.
    const model       = named(provOpts.model)  ?? named(this.config.model);
    const voice       = named(provOpts.voice)  ?? named(this.config.voice);
    const format      = named(provOpts.format) ?? named(this.config.format);
    const maxBufferMs = provOpts.maxBufferMs   ?? this.config.maxBufferMs;

    const session =
      speechTransport(model) === 'realtime'
        ? await this.startRealtimeSession({ model: model ?? DEFAULT_REALTIME_MODEL, voice, format, maxBufferMs }, config ?? {})
        // The session refuses a model OpenAI has removed, by the provider's clock.
        : new OpenAITTSSession({ ...this.config, model, voice, format, maxBufferMs }, config ?? {});

    this._activeSessions++;

    // Decrement the counter when the session terminates for any reason.
    const onDone = (): void => {
      this._activeSessions = Math.max(0, this._activeSessions - 1);
    };
    session.once('close',     onDone);
    session.once('cancelled', onDone);

    return session;
  }

  /**
   * Open a session on the Realtime API through AgentOS's `OpenAIRealtimeTTS`,
   * which asks for each reply's own transcript.
   *
   * The Realtime API takes a voice of its own list and makes PCM alone: a
   * voice it lacks reads as its stand-in, a format it does not make is not
   * sent, and the session's `settings` and one console line say so.
   */
  private async startRealtimeSession(
    asked: { model: string; voice?: string; format?: string; maxBufferMs?: number },
    config: StreamingTTSConfig,
  ): Promise<OpenAIRealtimeSession> {
    const { voice, standIn } = realtimeVoice(asked.voice);
    const formatNotMade = asked.format !== undefined && asked.format.toLowerCase() !== 'pcm';
    if (standIn) this.say(`OpenAI's Realtime API has no voice "${asked.voice}": "${voice}" speaks in its place.`);
    if (formatNotMade) {
      this.say(`OpenAI's Realtime API makes raw 24 kHz 16-bit mono PCM alone: the format "${asked.format}" was not sent, and every chunk says pcm.`);
    }

    const realtime = await this.realtimeProvider(asked.model).startSession({
      voice,
      ...(named(config.language) ? { language: named(config.language) } : {}),
    });
    return new OpenAIRealtimeSession(
      realtime,
      {
        model: asked.model,
        voice,
        format: 'pcm',
        sampleRate: 24000,
        notSent: [...(standIn ? ['voice'] : []), ...(formatNotMade ? ['format'] : [])],
      },
      asked.maxBufferMs,
    );
  }

  /** AgentOS's Realtime provider for a model, made on its first session. */
  private realtimeProvider(model: string): OpenAIRealtimeTTS {
    let provider = this.realtime.get(model);
    if (!provider) {
      provider = new OpenAIRealtimeTTS({
        apiKey: this.config.apiKey,
        model,
        baseUrl: realtimeUrl(named(this.config.baseUrl)),
        outputTranscript: true,
        ...(this.config.socketFactory ? { socketFactory: this.config.socketFactory } : {}),
      });
      this.realtime.set(model, provider);
    }
    return provider;
  }

  /** Writes a notice to the console the first time this provider has it to say. */
  private say(notice: string): void {
    if (this.said.has(notice)) return;
    this.said.add(notice);
    console.warn(`[openai-streaming-tts] ${notice}`);
  }
}

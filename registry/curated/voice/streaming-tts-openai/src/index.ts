// @ts-nocheck
/**
 * @file index.ts
 * @description Pack factory for the OpenAI Streaming TTS extension pack.
 *
 * Exports the main {@link createOpenAIStreamingTTS} factory function and the
 * {@link createExtensionPack} bridge function conforming to the AgentOS
 * manifest factory convention.
 *
 * With no model named the provider speaks through OpenAI's Realtime API, on
 * `gpt-realtime-2.1-mini`, over AgentOS's `OpenAIRealtimeTTS`.
 *
 * ### Usage (direct)
 * ```ts
 * import { createOpenAIStreamingTTS } from '@framers/agentos-ext-streaming-tts-openai';
 *
 * const tts = createOpenAIStreamingTTS(process.env.OPENAI_API_KEY!);
 * const session = await tts.startSession();
 *
 * session.on('audio', (chunk) => audioPlayer.enqueue(chunk.audio));
 * llm.on('token', (tok) => session.pushTokens(tok));
 * llm.on('end',   ()    => session.flush());
 * ```
 *
 * ### Usage (manifest-driven)
 * ```json
 * { "packs": [{ "module": "@framers/agentos-ext-streaming-tts-openai" }] }
 * ```
 *
 * @module streaming-tts-openai
 */

import { OpenAIStreamingTTS } from './OpenAIStreamingTTS.js';
import type { OpenAIStreamingTTSConfig } from './types.js';

// ---------------------------------------------------------------------------
// Local interface mirrors of the extension types. The Realtime provider itself
// is AgentOS's, imported by OpenAIStreamingTTS from the peer.
// ---------------------------------------------------------------------------

/** Subset of ExtensionDescriptor required by this pack. */
interface ExtensionDescriptor {
  id: string;
  kind: string;
  payload: unknown;
  enableByDefault?: boolean;
  metadata?: Record<string, unknown>;
}

/** Subset of ExtensionPack required by this pack. */
interface ExtensionPack {
  id: string;
  descriptors: ExtensionDescriptor[];
}

/** Subset of ExtensionPackContext required by this pack. */
interface ExtensionPackContext {
  getSecret?: (id: string) => string | undefined;
  options?: Record<string, unknown>;
}

/** Kind constant matching packages/agentos/src/extensions/types.ts. */
const EXTENSION_KIND_STREAMING_TTS = 'streaming-tts-provider';

/** The provider settings a caller may give beside the API key. */
type ProviderOptions = Omit<OpenAIStreamingTTSConfig, 'apiKey'>;

// ---------------------------------------------------------------------------
// Factories
// ---------------------------------------------------------------------------

/**
 * Create a standalone {@link OpenAIStreamingTTS} instance.
 *
 * Use this when composing the provider programmatically outside of the
 * AgentOS extension system.
 *
 * @param apiKey - OpenAI API key.
 * @param options - Optional provider configuration overrides.
 * @returns Configured {@link OpenAIStreamingTTS}.
 */
export function createOpenAIStreamingTTS(apiKey: string, options?: ProviderOptions): OpenAIStreamingTTS {
  return new OpenAIStreamingTTS({ apiKey, ...options });
}

/**
 * AgentOS manifest factory function.
 *
 * Reads the `OPENAI_API_KEY` secret from the context and returns an
 * {@link ExtensionPack} containing a single `streaming-tts-provider`
 * descriptor backed by {@link OpenAIStreamingTTS}.
 *
 * Provider-level defaults can be overridden via `context.options`:
 * - `model`         — The model, which picks the transport (default `'gpt-realtime-2.1-mini'`, on the Realtime API).
 * - `voice`         — Voice preset (default `'marin'` on the Realtime API).
 * - `format`        — Output format (the Realtime API makes `'pcm'` alone).
 * - `baseUrl`       — Root of the OpenAI API (default `'https://api.openai.com'`).
 * - `maxBufferMs`   — Sentence flush timer ms (default `2000`).
 * - `now`           — The clock a speech-endpoint model's shutdown day is read against (default `Date.now`).
 * - `socketFactory` — A connecting socket for the Realtime API, with its own authentication.
 *
 * @param context - Pack context supplied by the extension manager.
 * @returns A fully configured {@link ExtensionPack}.
 */
export function createExtensionPack(context: ExtensionPackContext): ExtensionPack {
  const apiKey  = context.getSecret?.('OPENAI_API_KEY') ?? '';
  const opts    = (context.options ?? {}) as ProviderOptions;

  const tts = new OpenAIStreamingTTS({ apiKey, ...opts });

  return {
    id: 'streaming-tts-openai',
    descriptors: [
      {
        id:              'openai-streaming-tts',
        kind:            EXTENSION_KIND_STREAMING_TTS,
        payload:         tts,
        enableByDefault: true,
        metadata:        { providerId: 'openai-streaming-tts' },
      },
    ],
  };
}

// ---------------------------------------------------------------------------
// Re-exports
// ---------------------------------------------------------------------------

export * from './types.js';
export * from './openaiSpeech.js';
export { OpenAIStreamingTTS }          from './OpenAIStreamingTTS.js';
export { OpenAIRealtimeSession }       from './OpenAIRealtimeSession.js';
export { OpenAITTSSession }            from './OpenAITTSSession.js';
export { AdaptiveSentenceChunker }     from './AdaptiveSentenceChunker.js';

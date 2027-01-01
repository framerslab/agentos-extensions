/**
 * @file DiarizationEngine.ts
 * @description Factory that creates {@link DiarizationSession} instances,
 * selecting the appropriate backend based on the supplied configuration.
 *
 * When a provider backend is requested (`config.backend === 'provider'`), the
 * engine creates a {@link ProviderDiarizationBackend} and wraps it in a
 * session.  Otherwise it constructs the full local pipeline:
 * {@link SlidingWindowExtractor} → {@link LocalDiarizationBackend} →
 * {@link SpeakerEmbeddingCache}, optionally wired with
 * {@link OnnxSpeakerEmbedder} (or a custom {@link SpeakerEmbedder}) and live
 * {@link ClusteringStrategy} centroid merging.
 *
 * @module diarization/DiarizationEngine
 */

import type { IDiarizationEngine, IDiarizationSession, DiarizationConfig } from './types.js';
import { DiarizationSession } from './DiarizationSession.js';
import { SpeakerEmbeddingCache } from './SpeakerEmbeddingCache.js';
import { SlidingWindowExtractor } from './SlidingWindowExtractor.js';
import { LocalDiarizationBackend } from './LocalDiarizationBackend.js';
import { ProviderDiarizationBackend } from './ProviderDiarizationBackend.js';
import { ClusteringStrategy } from './ClusteringStrategy.js';
import { OnnxSpeakerEmbedder } from './OnnxSpeakerEmbedder.js';

// ---------------------------------------------------------------------------
// Default values
// ---------------------------------------------------------------------------

const DEFAULT_SIMILARITY_THRESHOLD = 0.7;
const DEFAULT_MERGE_THRESHOLD = 0.85;
const DEFAULT_CHUNK_SIZE_MS = 1500;
const DEFAULT_OVERLAP_MS = 500;
const DEFAULT_SAMPLE_RATE = 16_000;

// ---------------------------------------------------------------------------
// Main class
// ---------------------------------------------------------------------------

/**
 * Factory for diarization sessions.
 *
 * @example
 * ```ts
 * const engine = new DiarizationEngine();
 *
 * // Local mode with live clustering capped at 2 speakers
 * const session = engine.startSession({ expectedSpeakers: 2 });
 * session.on('speaker_identified', ({ speakerId }) => console.log(speakerId));
 *
 * // Provider mode with multi-speaker / overlap separation
 * const providerSession = engine.startSession({ backend: 'provider' });
 * sttSession.on('transcript', (e) => providerSession.labelTranscriptSegments(e));
 * ```
 */
export class DiarizationEngine implements IDiarizationEngine {
  // -------------------------------------------------------------------------
  // IDiarizationEngine implementation
  // -------------------------------------------------------------------------

  /**
   * Create and return a new {@link IDiarizationSession}.
   *
   * The backend is selected based on `config.backend`:
   * - `'provider'` — use {@link ProviderDiarizationBackend}
   * - `'local'` (default) — use {@link LocalDiarizationBackend} with a fresh
   *   {@link SpeakerEmbeddingCache} and {@link SlidingWindowExtractor}
   *
   * @param config - Optional session configuration.
   * @returns A ready-to-use {@link DiarizationSession}.
   */
  startSession(config: DiarizationConfig = {}): IDiarizationSession {
    if (
      config.expectedSpeakers !== undefined &&
      (!Number.isInteger(config.expectedSpeakers) || config.expectedSpeakers < 1)
    ) {
      throw new RangeError(
        `expectedSpeakers must be a positive integer; got ${String(config.expectedSpeakers)}.`,
      );
    }
    if (
      config.mergeThreshold !== undefined &&
      (!Number.isFinite(config.mergeThreshold) ||
        config.mergeThreshold < -1 ||
        config.mergeThreshold > 1)
    ) {
      throw new RangeError(
        `mergeThreshold must be a finite number in [-1, 1]; got ${String(config.mergeThreshold)}.`,
      );
    }

    const backend = config.backend ?? 'local';

    if (backend === 'provider') {
      return new DiarizationSession({
        kind: 'provider',
        backend: new ProviderDiarizationBackend(),
      });
    }

    // Local mode — wire up the full pipeline.
    const threshold = config.similarityThreshold ?? DEFAULT_SIMILARITY_THRESHOLD;
    const mergeThreshold = config.mergeThreshold ?? DEFAULT_MERGE_THRESHOLD;
    const chunkSizeMs = config.chunkSizeMs ?? DEFAULT_CHUNK_SIZE_MS;
    const overlapMs = config.overlapMs ?? DEFAULT_OVERLAP_MS;
    const sampleRate = config.sampleRate ?? DEFAULT_SAMPLE_RATE;

    const shouldAutoMerge =
      config.enableAutoMerge ??
      (config.expectedSpeakers !== undefined || config.mergeThreshold !== undefined);
    const clustering = shouldAutoMerge ? new ClusteringStrategy(mergeThreshold) : undefined;

    const embedder =
      config.embedder ??
      (config.onnxModelPath
        ? new OnnxSpeakerEmbedder({
            modelPath: config.onnxModelPath,
            inputName: config.onnxInputName,
            outputName: config.onnxOutputName,
            inputShape: config.onnxInputShape,
          })
        : undefined);

    const cache = new SpeakerEmbeddingCache(threshold);
    const extractor = new SlidingWindowExtractor(chunkSizeMs, overlapMs, sampleRate);
    const localBackend = new LocalDiarizationBackend(cache, extractor, {
      sampleRate,
      embedder,
      clustering,
      mergeThreshold,
      expectedSpeakers: config.expectedSpeakers,
    });

    return new DiarizationSession({
      kind: 'local',
      backend: localBackend,
      cache,
      extractor,
    });
  }
}

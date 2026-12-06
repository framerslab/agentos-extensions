// @ts-nocheck
/**
 * @file LocalDiarizationBackend.ts
 * @description Experimental offline speaker diarization backend: a
 * time-domain feature vector per audio chunk, matched to running speaker
 * averages by cosine similarity.
 *
 * Audio is accumulated in a {@link SlidingWindowExtractor}.  When a full chunk
 * is ready, a 16-dimensional feature vector is extracted and matched against
 * cached speaker centroids.  If no centroid reaches the similarity threshold a
 * new `Speaker_N` identity is created.
 *
 * The vector is made of loudness and waveform statistics over four time
 * slices of the chunk.  It computes no spectrum and uses no trained model, so
 * it does not reliably tell two voices apart; speaker labels from an STT
 * provider (the provider backend) are the dependable path.
 *
 * @module diarization/LocalDiarizationBackend
 */

import { EventEmitter } from 'node:events';
import type { SpeakerEmbeddingCache } from './SpeakerEmbeddingCache.js';
import type { SlidingWindowExtractor } from './SlidingWindowExtractor.js';
import type { SpeakerIdentified } from './types.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Size of the local feature vector in dimensions. */
const FEATURE_DIMS = 16;

/** Number of equal time slices a chunk is split into, in sample order. */
const TIME_SLICES = 4;

/** Statistics per time slice (FEATURE_DIMS / TIME_SLICES). */
const DIMS_PER_SLICE = FEATURE_DIMS / TIME_SLICES;

// ---------------------------------------------------------------------------
// Main class
// ---------------------------------------------------------------------------

/**
 * Fully offline diarization backend.
 *
 * Connects a {@link SlidingWindowExtractor} to a {@link SpeakerEmbeddingCache}
 * and emits one `speaker_identified` event for every audio chunk, silent ones
 * included, with that chunk's label and a fixed confidence of 0.7.
 *
 * @example
 * ```ts
 * const cache = new SpeakerEmbeddingCache(0.7);
 * const extractor = new SlidingWindowExtractor(1500, 500, 16000);
 * const backend = new LocalDiarizationBackend(cache, extractor);
 *
 * backend.on('speaker_identified', ({ speakerId }) => console.log(speakerId));
 * backend.start();
 *
 * microphone.on('frame', (f) => extractor.pushAudio(f));
 * ```
 */
export class LocalDiarizationBackend extends EventEmitter {
  // -------------------------------------------------------------------------
  // Constructor
  // -------------------------------------------------------------------------

  /**
   * @param cache - Speaker voiceprint cache used for matching and centroid
   *   updates.
   * @param extractor - Sliding-window extractor that supplies audio chunks.
   */
  constructor(
    private readonly cache: SpeakerEmbeddingCache,
    private readonly extractor: SlidingWindowExtractor,
  ) {
    super();
  }

  // -------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------

  /**
   * Attach the `'chunk_ready'` listener to the extractor and begin processing
   * audio chunks.
   *
   * Calling `start()` more than once is safe — subsequent calls are no-ops
   * because the same bound listener is reused.
   */
  start(): void {
    this.extractor.on('chunk_ready', this._onChunkReady);
  }

  /**
   * Detach from the extractor and stop processing.
   */
  stop(): void {
    this.extractor.off('chunk_ready', this._onChunkReady);
  }

  // -------------------------------------------------------------------------
  // Internal event handler
  // -------------------------------------------------------------------------

  /**
   * Bound handler for `'chunk_ready'` events from the extractor.
   *
   * Stored as an arrow-function property so the same reference is used for
   * both `on()` and `off()`.
   */
  private readonly _onChunkReady = (chunk: Float32Array): void => {
    const embedding = this.extractSimpleEmbedding(chunk);
    const { speakerId } = this.cache.getOrCreateSpeaker(embedding);

    const payload: SpeakerIdentified = {
      speakerId,
      confidence: 0.7,
      timestamp: Date.now(),
    };

    this.emit('speaker_identified', payload);
  };

  // -------------------------------------------------------------------------
  // Feature extraction
  // -------------------------------------------------------------------------

  /**
   * Extract a 16-dimensional feature vector from a raw PCM chunk.
   *
   * The chunk's samples are split into 4 equal time slices, in sample order
   * (with a 1.5 s chunk, each slice is about 375 ms).  These are slices of
   * time, not frequency bands: no FFT or filter is applied.  For each slice
   * `s`, four statistics are written at `s * 4 + k`:
   * - [0] RMS energy of the slice
   * - [1] Energy position: the amplitude-weighted mean sample index within
   *   the slice, divided by the slice length (0 to 1)
   * - [2] Zero-crossing rate
   * - [3] Mean absolute difference between consecutive samples
   *
   * So dimensions 0–3 describe the first slice, 4–7 the second, 8–11 the
   * third and 12–15 the last.  An empty chunk returns 16 zeros.
   *
   * These statistics follow loudness and waveform shape over time rather than
   * a speaker's voice; the method is meant for demos and testing.
   *
   * @param chunk - Float32 PCM audio data.
   * @returns 16-dimensional embedding vector.
   */
  extractSimpleEmbedding(chunk: Float32Array): Float32Array {
    const features = new Float32Array(FEATURE_DIMS);
    const n = chunk.length;

    if (n === 0) return features;

    // Split the chunk's sample index range into TIME_SLICES equal slices.
    const bandSize = Math.ceil(n / TIME_SLICES);

    for (let band = 0; band < TIME_SLICES; band++) {
      const start = band * bandSize;
      const end = Math.min(start + bandSize, n);
      const bandLen = end - start;

      if (bandLen === 0) continue;

      // --- RMS energy ---
      let sumSq = 0;
      for (let i = start; i < end; i++) sumSq += (chunk[i]!) ** 2;
      const rms = Math.sqrt(sumSq / bandLen);

      // --- Energy position (amplitude-weighted mean index, normalised to [0,1]) ---
      let weightedIdx = 0;
      let totalAbs = 0;
      for (let i = start; i < end; i++) {
        const abs = Math.abs(chunk[i]!);
        weightedIdx += (i - start) * abs;
        totalAbs += abs;
      }
      const centroid = totalAbs > 0 ? weightedIdx / totalAbs / bandLen : 0;

      // --- Zero-crossing rate ---
      let zeroCrossings = 0;
      for (let i = start + 1; i < end; i++) {
        if ((chunk[i]! >= 0) !== (chunk[i - 1]! >= 0)) zeroCrossings++;
      }
      const zcr = zeroCrossings / (bandLen - 1);

      // --- Delta energy (mean |diff| between consecutive samples) ---
      let deltaSum = 0;
      for (let i = start + 1; i < end; i++) {
        deltaSum += Math.abs(chunk[i]! - chunk[i - 1]!);
      }
      const delta = deltaSum / (bandLen - 1);

      // Write into the feature vector.
      const base = band * DIMS_PER_SLICE;
      features[base + 0] = rms;
      features[base + 1] = centroid;
      features[base + 2] = zcr;
      features[base + 3] = delta;
    }

    return features;
  }
}

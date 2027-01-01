/**
 * @file DiarizationSession.ts
 * @description Live diarization session that wraps either a
 * {@link ProviderDiarizationBackend} or a {@link LocalDiarizationBackend}.
 *
 * The session implements {@link IDiarizationSession} and bridges raw audio and
 * transcript inputs to the selected backend, forwarding `speaker_identified`,
 * `segment_ready`, `speakers_merged`, `error`, and `close` events to callers.
 * In local mode it owns the {@link SpeakerEmbeddingCache} that holds every
 * speaker vector of the session, and {@link DiarizationSession.close} empties
 * it and disposes any configured embedder.
 *
 * @module diarization/DiarizationSession
 */

import { EventEmitter } from 'node:events';
import type {
  IDiarizationSession,
  AudioFrame,
  TranscriptEvent,
  DiarizedSegment,
  SpeakerIdentified,
  SpeakersMerged,
} from './types.js';
import type { ProviderDiarizationBackend } from './ProviderDiarizationBackend.js';
import type { LocalDiarizationBackend } from './LocalDiarizationBackend.js';
import type { SpeakerEmbeddingCache } from './SpeakerEmbeddingCache.js';
import type { SlidingWindowExtractor } from './SlidingWindowExtractor.js';

// ---------------------------------------------------------------------------
// Discriminated union for the backend
// ---------------------------------------------------------------------------

/** Provider-delegated backend descriptor. */
export interface ProviderBackendDescriptor {
  kind: 'provider';
  backend: ProviderDiarizationBackend;
}

/** Local-clustering backend descriptor. */
export interface LocalBackendDescriptor {
  kind: 'local';
  backend: LocalDiarizationBackend;
  cache: SpeakerEmbeddingCache;
  extractor: SlidingWindowExtractor;
}

export type BackendDescriptor = ProviderBackendDescriptor | LocalBackendDescriptor;

// ---------------------------------------------------------------------------
// Main class
// ---------------------------------------------------------------------------

/**
 * A live diarization session.
 *
 * Create instances via {@link DiarizationEngine.startSession} rather than
 * constructing directly.
 *
 * ### Events
 * - `speaker_identified` — payload: {@link SpeakerIdentified}.  Local mode
 *   only: one per audio chunk, with that chunk's label and match confidence.
 * - `segment_ready`      — payload: {@link DiarizedSegment}.  Emitted
 *   synchronously by {@link labelTranscript} and {@link labelTranscriptSegments}.
 * - `speakers_merged`    — payload: {@link SpeakersMerged}.  Emitted in local
 *   mode when live or explicit clustering collapses drifted speaker centroids.
 * - `error`              — payload: `Error`.  Emitted when local embedding
 *   extraction (built-in, ONNX, or custom) or backend processing fails.
 * - `close`              — no payload.  Emitted once by {@link close}, after
 *   the speaker cache is cleared.
 */
export class DiarizationSession extends EventEmitter implements IDiarizationSession {
  // -------------------------------------------------------------------------
  // Private state
  // -------------------------------------------------------------------------

  private closed = false;

  /** Most recently identified speaker (used for transcript labelling in local mode). */
  private lastSpeakerId: string | null = null;

  // -------------------------------------------------------------------------
  // Constructor
  // -------------------------------------------------------------------------

  /**
   * @param descriptor - Resolved backend descriptor.
   */
  constructor(private readonly descriptor: BackendDescriptor) {
    super();

    if (descriptor.kind === 'local') {
      descriptor.backend.on('speaker_identified', (payload: SpeakerIdentified) => {
        if (this.closed) return;
        this.lastSpeakerId = payload.speakerId;
        this.emit('speaker_identified', payload);
      });

      descriptor.backend.on('speakers_merged', (payload: SpeakersMerged) => {
        if (this.closed) return;
        if (this.lastSpeakerId !== null && Object.prototype.hasOwnProperty.call(payload.merges, this.lastSpeakerId)) {
          this.lastSpeakerId = payload.merges[this.lastSpeakerId] ?? this.lastSpeakerId;
        }
        this.emit('speakers_merged', payload);
      });

      descriptor.backend.on('error', (error: Error) => {
        if (this.closed) return;
        if (this.listenerCount('error') > 0) {
          this.emit('error', error);
        }
      });

      descriptor.backend.start();
    }
  }

  // -------------------------------------------------------------------------
  // IDiarizationSession implementation
  // -------------------------------------------------------------------------

  /**
   * Push a raw audio frame into the pipeline.
   *
   * In local mode the frame is forwarded to the sliding-window extractor.
   * In provider mode this is a no-op.
   *
   * @param frame - Audio frame to process.
   */
  pushAudio(frame: AudioFrame): void {
    if (this.closed) return;

    if (this.descriptor.kind === 'local') {
      try {
        this.descriptor.extractor.pushAudio(frame);
      } catch (error) {
        this.emit('error', error instanceof Error ? error : new Error(String(error)));
      }
    }
    // Provider mode: audio processing happens on the provider side.
  }

  /**
   * Attach speaker labels to a transcript event and emit a single segment.
   *
   * In provider mode, the majority word-level speaker label is selected.  To
   * separate multi-speaker or overlapping utterances into per-speaker segments,
   * use {@link labelTranscriptSegments}.  In local mode, the most recently
   * identified speaker is used.
   *
   * @param event - Transcript event from the STT provider.
   * @returns The labelled {@link DiarizedSegment}, or `null` if no speaker
   *   information is available yet.
   */
  labelTranscript(event: TranscriptEvent): DiarizedSegment | null {
    if (this.closed) return null;

    let segment: DiarizedSegment | null = null;

    try {
      if (this.descriptor.kind === 'provider') {
        segment = this.descriptor.backend.pushTranscriptEvent(event);
      } else if (this.lastSpeakerId !== null) {
        segment = {
          speakerId: this.lastSpeakerId,
          text: event.text,
          startMs: event.timestamp,
          endMs: event.timestamp + event.text.length * 50,
          confidence: 0.7,
        };
      }
    } catch (error) {
      this.emit('error', error instanceof Error ? error : new Error(String(error)));
      return null;
    }

    if (segment) {
      this.emit('segment_ready', segment);
    }

    return segment;
  }

  /**
   * Separate a transcript event into one or more per-speaker
   * {@link DiarizedSegment} entries, emitting `segment_ready` for each.
   *
   * In provider mode, word-level speaker labels are split across turn switches
   * and overlapping speech (`overlapping: true`).  In local mode, delegates to
   * {@link labelTranscript} and wraps any segment in an array.
   *
   * @param event - Transcript event from the STT provider.
   * @returns Chronologically ordered list of labelled segments.
   */
  labelTranscriptSegments(event: TranscriptEvent): DiarizedSegment[] {
    if (this.closed) return [];

    if (this.descriptor.kind === 'local') {
      const single = this.labelTranscript(event);
      return single ? [single] : [];
    }

    let segments: DiarizedSegment[];
    try {
      segments = this.descriptor.backend.pushTranscriptSegments(event);
    } catch (error) {
      this.emit('error', error instanceof Error ? error : new Error(String(error)));
      return [];
    }

    for (const segment of segments) {
      this.emit('segment_ready', segment);
    }

    return segments;
  }

  /**
   * Pre-register a known speaker voiceprint.  Synchronous; returns nothing.
   *
   * Only has effect in local mode, where it overwrites any centroid stored
   * under `id`.  The voiceprint must come from the same feature space as the
   * configured local embedder (16 dimensions for the built-in spectral
   * extractor, or the ONNX model's output dimension).  In provider mode, and
   * after {@link close}, this call is a no-op.
   *
   * @param id - Human-readable speaker name.
   * @param voiceprint - Reference embedding for this speaker.
   */
  enrollSpeaker(id: string, voiceprint: Float32Array): void {
    if (this.closed) return;

    if (this.descriptor.kind === 'local') {
      this.descriptor.cache.enrollSpeaker(id, voiceprint);
    }
  }

  /**
   * Snapshot of the session's current speaker centroids (`id → vector`).
   * Returns an empty map in provider mode or after {@link close}.
   */
  get centroids(): Map<string, Float32Array> {
    if (this.closed || this.descriptor.kind !== 'local') {
      return new Map();
    }
    return this.descriptor.cache.centroids;
  }

  /**
   * Run agglomerative clustering immediately on the session's centroids in
   * local mode, applying merges to the cache and emitting `speakers_merged`
   * when any centroids collapse.
   */
  mergeClusters(expectedSpeakers?: number): Map<string, string> {
    if (this.closed || this.descriptor.kind !== 'local') {
      return new Map();
    }
    return this.descriptor.backend.mergeClusters(expectedSpeakers);
  }

  /**
   * Terminate the session and release all resources.
   *
   * In local mode this stops chunk processing, discards any buffered audio,
   * clears the speaker cache (every centroid and every enrolled vector is
   * removed so `centroids` returns an empty map), and disposes any configured
   * ONNX/custom embedder.  It then emits `close` and removes all listeners.
   * A second call does nothing.
   */
  close(): void {
    if (this.closed) return;
    this.closed = true;

    if (this.descriptor.kind === 'local') {
      // Stop first, so the flushed remainder reaches no listener and builds no centroid.
      this.descriptor.backend.stop();
      this.descriptor.extractor.flush();
      this.descriptor.cache.clear();
      this.descriptor.backend.dispose();
    }

    this.lastSpeakerId = null;

    this.emit('close');
    this.removeAllListeners();
  }
}

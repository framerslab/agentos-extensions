/**
 * @file types.ts
 * @description Core types for the diarization extension pack.
 *
 * These types define the public contract shared between the engine, session
 * implementations, and calling code.  They intentionally avoid importing from
 * `@framers/agentos` so the pack can boot in environments where the core
 * package is not yet available.
 *
 * @module diarization/types
 */

import type { EventEmitter } from 'node:events';

// ---------------------------------------------------------------------------
// Audio primitive
// ---------------------------------------------------------------------------

/**
 * Minimal audio frame type used by the diarization pipeline.
 *
 * Matches the `AudioFrame` shape from `@framers/agentos` voice types so that
 * frames can be forwarded without conversion.
 */
export interface AudioFrame {
  /** Raw 32-bit float PCM samples, normalised to the range `[-1, 1]`. */
  samples: Float32Array;
  /** Sample rate in Hz (e.g. 16000). */
  sampleRate: number;
  /** Wall-clock timestamp in milliseconds when the frame was captured. */
  timestamp: number;
}

// ---------------------------------------------------------------------------
// Transcript primitive
// ---------------------------------------------------------------------------

/**
 * A single word or token produced by an STT provider, optionally annotated
 * with a speaker label.
 */
export interface TranscriptWord {
  /** The recognised word text. */
  word: string;
  /** Start time of the word in seconds (relative to session start). */
  start: number;
  /** End time of the word in seconds (relative to session start). */
  end: number;
  /** Provider-assigned speaker label, e.g. `'0'` or `'Speaker_1'`. */
  speaker?: string;
  /** Per-word confidence in the range `[0, 1]`. */
  confidence?: number;
}

/**
 * A transcript event as emitted by an STT provider session.
 *
 * Diarization operates on these events when running in provider-delegated
 * mode; the `words` array carries word-level speaker annotations.
 */
export interface TranscriptEvent {
  /** Full transcript text for this event. */
  text: string;
  /** Whether this is a finalised (stable) transcript hypothesis. */
  isFinal: boolean;
  /** Word-level tokens with optional speaker labels. */
  words?: TranscriptWord[];
  /** Session-relative timestamp in milliseconds. */
  timestamp: number;
}

// ---------------------------------------------------------------------------
// Diarized segment
// ---------------------------------------------------------------------------

/**
 * A contiguous audio or text segment attributed to a single speaker.
 */
export interface DiarizedSegment {
  /** Resolved speaker identifier (e.g. `'Alice'` or `'Speaker_0'`). */
  speakerId: string;
  /** Transcript text for this segment, if available. */
  text?: string;
  /** Segment start time in milliseconds (wall clock or session relative). */
  startMs: number;
  /** Segment end time in milliseconds (wall clock or session relative). */
  endMs: number;
  /** Confidence score for the speaker attribution in the range `[0, 1]`. */
  confidence: number;
  /**
   * True when this segment's time interval overlaps another speaker's segment
   * inside the same transcript event.
   */
  overlapping?: boolean;
}

// ---------------------------------------------------------------------------
// Session events
// ---------------------------------------------------------------------------

/**
 * Payload for the `speaker_identified` event emitted by a
 * {@link IDiarizationSession}.
 */
export interface SpeakerIdentified {
  /** Resolved speaker identifier. */
  speakerId: string;
  /** Confidence in the range `[0, 1]`. */
  confidence: number;
  /** Wall-clock timestamp in milliseconds when this identification was made. */
  timestamp: number;
}

/**
 * Payload for the `speakers_merged` event emitted when live agglomerative
 * clustering collapses drifted speaker centroids into canonical IDs.
 */
export interface SpeakersMerged {
  /** Mapping from each subsumed speaker ID to the canonical ID it merged into. */
  merges: Record<string, string>;
  /** Wall-clock timestamp in milliseconds when the merge occurred. */
  timestamp: number;
}

// ---------------------------------------------------------------------------
// Pluggable speaker embedder
// ---------------------------------------------------------------------------

/**
 * Extracts a fixed-dimension voiceprint embedding from a PCM audio chunk.
 *
 * Implementations may run synchronously (built-in spectral extractor) or
 * asynchronously (e.g. {@link OnnxSpeakerEmbedder}).
 */
export interface SpeakerEmbedder {
  /** Compute an embedding vector for `chunk` sampled at `sampleRate` Hz. */
  extract(chunk: Float32Array, sampleRate: number): Float32Array | Promise<Float32Array>;
  /** Optional resource cleanup hook invoked when the session closes. */
  dispose?(): void | Promise<void>;
}

// ---------------------------------------------------------------------------
// Session configuration
// ---------------------------------------------------------------------------

/**
 * Configuration object for {@link IDiarizationEngine.startSession}.
 */
export interface DiarizationConfig {
  /**
   * Backend to use.
   * - `'provider'` — extract speaker labels from STT provider word results.
   * - `'local'` — use the built-in offline spectral extractor (or a configured
   *   ONNX/custom {@link SpeakerEmbedder}) with cosine-similarity matching and
   *   optional live agglomerative clustering.
   * @defaultValue 'local'
   */
  backend?: 'provider' | 'local';

  /**
   * Cosine similarity threshold for speaker matching.
   * Embeddings with similarity at or above this value are attributed to the
   * same speaker.
   * @defaultValue 0.7
   */
  similarityThreshold?: number;

  /**
   * Optional upper bound on distinct speakers expected in this session.
   *
   * When set in local mode (or when `enableAutoMerge` / `mergeThreshold` is
   * configured), {@link ClusteringStrategy} runs during the session to merge
   * drifted centroids and keep the speaker count within `expectedSpeakers`.
   */
  expectedSpeakers?: number;

  /**
   * Cosine similarity threshold for live centroid merging via
   * {@link ClusteringStrategy}. Setting this enables live auto-merging unless
   * `enableAutoMerge` is explicitly `false`.
   * @defaultValue 0.85
   */
  mergeThreshold?: number;

  /**
   * Whether to run {@link ClusteringStrategy} automatically after each local
   * chunk. Defaults to `true` when `expectedSpeakers` or `mergeThreshold` is
   * provided, otherwise `false`.
   */
  enableAutoMerge?: boolean;

  /**
   * Chunk duration in milliseconds for the sliding-window extractor.
   * @defaultValue 1500
   */
  chunkSizeMs?: number;

  /**
   * Overlap between consecutive chunks in milliseconds.
   * @defaultValue 500
   */
  overlapMs?: number;

  /**
   * Audio sample rate in Hz.
   * @defaultValue 16000
   */
  sampleRate?: number;

  /**
   * Path to a local ONNX speaker-embedding model (e.g. ECAPA-TDNN, Wespeaker,
   * or x-vector). Loaded lazily through optional peer dependency
   * `onnxruntime-node` when provided.
   */
  onnxModelPath?: string;

  /** Optional ONNX input tensor name override (defaults to the model's first input). */
  onnxInputName?: string;

  /** Optional ONNX output tensor name override (defaults to the model's first output). */
  onnxOutputName?: string;

  /** Optional ONNX input tensor shape (`'2d'` = `[1, samples]`, `'1d'` = `[samples]`). @defaultValue '2d' */
  onnxInputShape?: '2d' | '1d';

  /**
   * Optional custom {@link SpeakerEmbedder} instance (takes precedence over
   * `onnxModelPath` and the built-in spectral extractor).
   */
  embedder?: SpeakerEmbedder;
}

// ---------------------------------------------------------------------------
// Session interface
// ---------------------------------------------------------------------------

/**
 * A live diarization session.
 *
 * Extends `EventEmitter` so callers can subscribe to `speaker_identified`,
 * `segment_ready`, `speakers_merged`, `error` and `close` events.
 */
export interface IDiarizationSession extends EventEmitter {
  /**
   * Push a raw audio frame into the diarization pipeline.
   *
   * In local mode, frames are accumulated in a sliding window and processed
   * when a full chunk is ready.  In provider mode, this is a no-op (speaker
   * labels come from {@link labelTranscript} / {@link labelTranscriptSegments}).
   */
  pushAudio(frame: AudioFrame): void;

  /**
   * Attach speaker labels to a transcript event and return a single
   * {@link DiarizedSegment} (if speaker information is present).
   *
   * In provider mode this selects the majority speaker across labelled words.
   * For multi-speaker or overlapping utterances, use
   * {@link labelTranscriptSegments} to separate each speaker's segment.
   * In local mode, this attaches the most recently identified speaker.
   */
  labelTranscript(event: TranscriptEvent): DiarizedSegment | null;

  /**
   * Separate a transcript event into one or more per-speaker
   * {@link DiarizedSegment} entries, preserving turn switches and flagging
   * overlapping cross-talk (`overlapping: true`).
   *
   * Emits `segment_ready` for each returned segment.  In local mode, returns a
   * single-element array when a speaker has been identified, or `[]`.
   */
  labelTranscriptSegments(event: TranscriptEvent): DiarizedSegment[];

  /**
   * Pre-register a known speaker voiceprint so the engine can label them by
   * name rather than an auto-generated `Speaker_N` identifier.
   *
   * @param id - Human-readable speaker name or identifier.
   * @param voiceprint - 32-bit float embedding vector representing the
   *   speaker's vocal characteristics.
   */
  enrollSpeaker(id: string, voiceprint: Float32Array): void;

  /**
   * Snapshot of the session's current speaker centroids (`id → vector`).
   * Returns an empty map in provider mode or after {@link close}.
   */
  readonly centroids: Map<string, Float32Array>;

  /**
   * Run agglomerative clustering immediately on the session's current centroids
   * (local mode), applying any merges to the cache and returning the rename map.
   */
  mergeClusters(expectedSpeakers?: number): Map<string, string>;

  /**
   * Terminate the session and release all resources.
   *
   * In local mode this clears every speaker vector the session holds,
   * enrolled ones included, and disposes any ONNX/custom embedder.  After
   * `close()` is called, no further events are emitted.
   */
  close(): void;
}

// ---------------------------------------------------------------------------
// Engine interface
// ---------------------------------------------------------------------------

/**
 * Factory interface for creating diarization sessions.
 */
export interface IDiarizationEngine {
  /**
   * Create and start a new {@link IDiarizationSession}.
   *
   * @param config - Optional session configuration.
   * @returns A ready-to-use diarization session.
   */
  startSession(config?: DiarizationConfig): IDiarizationSession;
}

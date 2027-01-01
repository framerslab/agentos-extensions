/**
 * @file DiarizationFeatures.spec.ts
 * @description Tests for spectral feature extraction, optional ONNX speaker
 * embeddings, live agglomerative clustering (`expectedSpeakers` /
 * `mergeThreshold`), `error` event reporting, and multi-speaker / overlapping
 * transcript separation.
 */

import { describe, it, expect, vi } from 'vitest';
import {
  DiarizationEngine,
  LocalDiarizationBackend,
  OnnxSpeakerEmbedder,
  ProviderDiarizationBackend,
  SlidingWindowExtractor,
  SpeakerEmbeddingCache,
  cosineSimilarity,
  type AudioFrame,
  type DiarizedSegment,
  type OnnxRuntimeLike,
  type SpeakerEmbedder,
  type SpeakerIdentified,
  type SpeakersMerged,
  type TranscriptEvent,
} from '../src/index.js';

const SAMPLE_RATE = 16_000;

/** Synthesise a multi-harmonic voice-like signal with given fundamental and formants at fixed RMS. */
function makeVoiceFrame(
  harmonicsHz: number[],
  durationMs = 150,
  amplitude = 0.4,
  phaseOffset = 0,
): AudioFrame {
  const n = Math.round((durationMs / 1000) * SAMPLE_RATE);
  const samples = new Float32Array(n);
  const weights = harmonicsHz.map((_, idx) => 1 / (idx + 1));
  const weightSum = weights.reduce((a, b) => a + b, 0);

  for (let i = 0; i < n; i++) {
    let val = 0;
    for (let h = 0; h < harmonicsHz.length; h++) {
      val +=
        (weights[h]! / weightSum) *
        Math.sin((2 * Math.PI * harmonicsHz[h]! * i) / SAMPLE_RATE + phaseOffset);
    }
    samples[i] = val * amplitude;
  }
  return { samples, sampleRate: SAMPLE_RATE, timestamp: 0 };
}

// ---------------------------------------------------------------------------
// 1. Spectral FFT & vocal feature extraction
// ---------------------------------------------------------------------------

describe('LocalDiarizationBackend spectral feature extraction', () => {
  it('separates low-pitched and high-pitched speakers at the exact same volume envelope', () => {
    const cache = new SpeakerEmbeddingCache(0.75);
    const extractor = new SlidingWindowExtractor(100, 20, SAMPLE_RATE);
    const backend = new LocalDiarizationBackend(cache, extractor, { sampleRate: SAMPLE_RATE });

    // Low bass voice (120 Hz + 240 Hz + 480 Hz) vs bright treble voice (310 Hz + 1850 Hz + 3200 Hz)
    const lowA = backend.extractSimpleEmbedding(makeVoiceFrame([120, 240, 480], 120, 0.4, 0).samples);
    const lowB = backend.extractSimpleEmbedding(makeVoiceFrame([122, 244, 488], 120, 0.4, 1.3).samples);
    const highA = backend.extractSimpleEmbedding(makeVoiceFrame([310, 1850, 3200], 120, 0.4, 0).samples);

    expect(lowA.length).toBe(16);
    expect(Array.from(lowA).every(Number.isFinite)).toBe(true);
    expect(Array.from(highA).every(Number.isFinite)).toBe(true);

    // Same voice across phase/slight pitch shift stays highly similar; different voices diverge sharply.
    expect(cosineSimilarity(lowA, lowB)).toBeGreaterThan(0.95);
    expect(cosineSimilarity(lowA, highA)).toBeLessThan(0.6);

    // Spectral centroid (dim 8) and pitch proxy (dim 12) reflect the frequency difference.
    expect(highA[8]!).toBeGreaterThan(lowA[8]!);
    expect(highA[12]!).toBeGreaterThan(lowA[12]!);
  });

  it('returns finite zero vectors for empty, silent, and very short chunks', () => {
    const backend = new LocalDiarizationBackend(
      new SpeakerEmbeddingCache(),
      new SlidingWindowExtractor(100, 20, SAMPLE_RATE),
    );

    expect(Array.from(backend.extractSimpleEmbedding(new Float32Array(0)))).toEqual(new Array(16).fill(0));
    expect(Array.from(backend.extractSimpleEmbedding(new Float32Array(1600)))).toEqual(new Array(16).fill(0));

    const shortChunk = makeVoiceFrame([220, 440], 2).samples; // 32 samples (< 512 FFT size)
    const shortEmb = backend.extractSimpleEmbedding(shortChunk);
    expect(shortEmb.length).toBe(16);
    expect(Array.from(shortEmb).every(Number.isFinite)).toBe(true);

    // Pure DC offset and NaN-contaminated audio must not fabricate pitch or NaN features.
    const dcChunk = new Float32Array(1600).fill(0.5);
    expect(Array.from(backend.extractSimpleEmbedding(dcChunk))).toEqual(new Array(16).fill(0));

    const nanChunk = makeVoiceFrame([220], 100).samples;
    nanChunk[10] = Number.NaN;
    nanChunk[20] = Number.POSITIVE_INFINITY;
    const nanEmb = backend.extractSimpleEmbedding(nanChunk);
    expect(Array.from(nanEmb).every(Number.isFinite)).toBe(true);

    // 8 kHz telephony audio must zero out bands above Nyquist (4000–8000 Hz: dims 6 and 7).
    const tel8k = backend.extractSimpleEmbedding(makeVoiceFrame([300, 1200], 100).samples, 8000);
    expect(tel8k[6]).toBe(0);
    expect(tel8k[7]).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 2. Optional ONNX speaker embedder & session integration
// ---------------------------------------------------------------------------

describe('OnnxSpeakerEmbedder', () => {
  function makeMockRuntime(outputVector: number[], releaseSpy = vi.fn()): {
    runtime: OnnxRuntimeLike;
    createSpy: ReturnType<typeof vi.fn>;
    runSpy: ReturnType<typeof vi.fn>;
    tensorSpy: ReturnType<typeof vi.fn>;
    releaseSpy: ReturnType<typeof vi.fn>;
  } {
    const runSpy = vi.fn(async () => ({
      embedding: { data: new Float32Array(outputVector) },
    }));
    const createSpy = vi.fn(async () => ({
      inputNames: ['waveform'],
      outputNames: ['embedding'],
      run: runSpy,
      release: releaseSpy,
    }));
    const tensorSpy = vi.fn();
    class FakeTensor {
      constructor(
        public readonly type: 'float32',
        public readonly data: Float32Array,
        public readonly dims: readonly number[],
      ) {
        tensorSpy(type, data, dims);
      }
    }
    const runtime: OnnxRuntimeLike = {
      Tensor: FakeTensor,
      InferenceSession: { create: createSpy },
    };
    return { runtime, createSpy, runSpy, tensorSpy, releaseSpy };
  }

  it('initialises lazily once across concurrent calls, L2-normalises output, and releases on dispose', async () => {
    const { runtime, createSpy, runSpy, tensorSpy, releaseSpy } = makeMockRuntime([3, 4, 0, 0]);
    const embedder = new OnnxSpeakerEmbedder({
      modelPath: '/models/ecapa.onnx',
      runtimeLoader: async () => runtime,
    });

    const chunk = makeVoiceFrame([200], 100).samples;
    const [a, b] = await Promise.all([
      embedder.extract(chunk, SAMPLE_RATE),
      embedder.extract(chunk, SAMPLE_RATE),
    ]);

    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(createSpy).toHaveBeenCalledWith('/models/ecapa.onnx');
    expect(runSpy).toHaveBeenCalledTimes(2);
    expect(tensorSpy).toHaveBeenCalledWith('float32', chunk, [1, chunk.length]);

    // [3, 4, 0, 0] L2-normalised → [0.6, 0.8, 0, 0]
    expect(a[0]).toBeCloseTo(0.6, 5);
    expect(a[1]).toBeCloseTo(0.8, 5);
    expect(b[0]).toBeCloseTo(0.6, 5);

    await embedder.dispose();
    await embedder.dispose();
    expect(releaseSpy).toHaveBeenCalledTimes(1);
  });

  it('integrates with DiarizationEngine, matches enrolled voiceprints, and disposes on close', async () => {
    const releaseSpy = vi.fn();
    const { runtime } = makeMockRuntime([0, 1, 0, 0], releaseSpy);
    const embedder = new OnnxSpeakerEmbedder({
      modelPath: '/models/wespeaker.onnx',
      inputShape: '1d',
      runtimeLoader: async () => runtime,
    });

    const engine = new DiarizationEngine();
    const session = engine.startSession({
      backend: 'local',
      chunkSizeMs: 100,
      overlapMs: 20,
      sampleRate: SAMPLE_RATE,
      embedder,
    });

    session.enrollSpeaker('Alice', new Float32Array([0, 1, 0, 0]));

    const identified = await new Promise<SpeakerIdentified>((resolve) => {
      session.once('speaker_identified', resolve);
      session.pushAudio(makeVoiceFrame([200], 120));
    });

    expect(identified.speakerId).toBe('Alice');
    expect(identified.confidence).toBeCloseTo(1, 3);
    expect(session.centroids.has('Alice')).toBe(true);

    session.close();
    await Promise.resolve();

    expect(session.centroids.size).toBe(0);
    expect(releaseSpy).toHaveBeenCalledTimes(1);
  });

  it('rejects cleanly with a descriptive error when runtimeLoader fails', async () => {
    const embedder = new OnnxSpeakerEmbedder({
      modelPath: '/models/missing.onnx',
      runtimeLoader: async () => {
        throw new Error('Cannot find module onnxruntime-node');
      },
    });

    await expect(embedder.extract(makeVoiceFrame([200], 50).samples, SAMPLE_RATE)).rejects.toThrow(
      /onnxruntime-node/,
    );
  });

  it('waits for an in-flight inference run to settle before releasing the ONNX session', async () => {
    let resolveRun!: (value: Record<string, { data: Float32Array }>) => void;
    const events: string[] = [];
    const runtime: OnnxRuntimeLike = {
      Tensor: class {
        constructor(
          public readonly type: 'float32',
          public readonly data: Float32Array,
          public readonly dims: readonly number[],
        ) {}
      },
      InferenceSession: {
        create: async () => ({
          inputNames: ['in'],
          outputNames: ['out'],
          run: () =>
            new Promise((resolve) => {
              events.push('run_start');
              resolveRun = (v) => {
                events.push('run_end');
                resolve(v);
              };
            }),
          release: async () => {
            events.push('release');
          },
        }),
      },
    };

    const embedder = new OnnxSpeakerEmbedder({
      modelPath: '/models/slow.onnx',
      runtimeLoader: async () => runtime,
    });

    const extractPromise = embedder.extract(makeVoiceFrame([200], 100).samples, SAMPLE_RATE);
    await new Promise((r) => setTimeout(r, 10));
    expect(events).toEqual(['run_start']);

    const disposeA = embedder.dispose();
    const disposeB = embedder.dispose();
    await new Promise((r) => setTimeout(r, 10));
    // Release must not have executed while run() is still active.
    expect(events).toEqual(['run_start']);

    resolveRun({ out: { data: new Float32Array([1, 0, 0, 0]) } });
    await expect(extractPromise).rejects.toThrow(/disposed/i);
    await Promise.all([disposeA, disposeB]);
    expect(events).toEqual(['run_start', 'run_end', 'release']);
  });
});

// ---------------------------------------------------------------------------
// 3. Live agglomerative clustering & expectedSpeakers
// ---------------------------------------------------------------------------

describe('Live centroid clustering in DiarizationSession', () => {
  it('enforces expectedSpeakers live, emits speakers_merged, and remaps labels', () => {
    const vectors = [
      new Float32Array([1, 0, 0, 0]),
      new Float32Array([0, 1, 0, 0]),
      new Float32Array([0.65, 0.76, 0, 0]), // below similarityThreshold=0.95 -> creates 3rd centroid, then merges into Speaker_1 (sim ≈ 0.76 > 0.65)
    ];
    let idx = 0;
    const customEmbedder: SpeakerEmbedder = {
      extract: () => vectors[idx++] ?? vectors[vectors.length - 1]!,
    };

    const engine = new DiarizationEngine();
    const session = engine.startSession({
      backend: 'local',
      chunkSizeMs: 100,
      overlapMs: 20,
      sampleRate: SAMPLE_RATE,
      similarityThreshold: 0.95,
      expectedSpeakers: 2,
      mergeThreshold: 0.99,
      embedder: customEmbedder,
    });

    const identified: SpeakerIdentified[] = [];
    const merged: SpeakersMerged[] = [];
    session.on('speaker_identified', (p: SpeakerIdentified) => identified.push(p));
    session.on('speakers_merged', (p: SpeakersMerged) => merged.push(p));

    session.pushAudio(makeVoiceFrame([150], 110));
    session.pushAudio(makeVoiceFrame([300], 100));
    session.pushAudio(makeVoiceFrame([250], 100));

    expect(identified).toHaveLength(3);
    expect(merged).toHaveLength(1);
    expect(session.centroids.size).toBe(2);
    // Third chunk's newly created Speaker_2 was merged into Speaker_1 and reported under canonical label.
    expect(merged[0]!.merges['Speaker_2']).toBe('Speaker_1');
    expect(identified[2]!.speakerId).toBe('Speaker_1');

    // Transcript labelling uses the canonical post-merge speaker ID.
    const seg = session.labelTranscript({ text: 'merged turn', isFinal: true, timestamp: 1000 });
    expect(seg?.speakerId).toBe('Speaker_1');

    session.close();
    expect(session.centroids.size).toBe(0);
  });

  it('supports explicit session.mergeClusters() even when auto-merge was not configured', () => {
    const engine = new DiarizationEngine();
    const session = engine.startSession({ backend: 'local', chunkSizeMs: 100, overlapMs: 20 });

    session.enrollSpeaker('Speaker_0', new Float32Array([1, 0.01, 0, 0]));
    session.enrollSpeaker('Speaker_1', new Float32Array([1, 0.02, 0, 0]));
    session.enrollSpeaker('Speaker_2', new Float32Array([0, 1, 0, 0]));

    const merges = session.mergeClusters();
    expect(merges.get('Speaker_1')).toBe('Speaker_0');
    expect(session.centroids.size).toBe(2);
    expect(session.centroids.has('Speaker_1')).toBe(false);

    session.close();
  });

  it('preserves enrolled speaker names over Speaker_N, skips silence under expectedSpeakers, and honors mergeThreshold', () => {
    const vec16 = (a: number, b: number): Float32Array => {
      const v = new Float32Array(16);
      v[0] = a;
      v[1] = b;
      return v;
    };

    const engine = new DiarizationEngine();
    const session = engine.startSession({
      backend: 'local',
      chunkSizeMs: 100,
      overlapMs: 20,
      expectedSpeakers: 2,
      mergeThreshold: 0.9,
      enableAutoMerge: false,
    });

    // Speaker_0 exists first, Alice is enrolled later with a nearly identical vector -> Alice wins.
    session.enrollSpeaker('Speaker_0', vec16(1, 0.01));
    session.enrollSpeaker('Alice', vec16(1, 0.02));
    session.enrollSpeaker('Bob', vec16(0, 1));

    const merges = session.mergeClusters();
    expect(merges.get('Speaker_0')).toBe('Alice');
    expect(session.centroids.has('Alice')).toBe(true);
    expect(session.centroids.has('Bob')).toBe(true);
    expect(session.centroids.size).toBe(2);
    expect(() => session.mergeClusters(0)).toThrow(RangeError);
    session.close();

    // With auto-merge enabled and matching 16-dim enrolled speakers, silence must neither
    // emit an error nor create/merge centroids.
    const autoSession = engine.startSession({
      backend: 'local',
      chunkSizeMs: 100,
      overlapMs: 20,
      expectedSpeakers: 2,
      mergeThreshold: 0.9,
      enableAutoMerge: true,
    });
    autoSession.enrollSpeaker('Alice', vec16(1, 0));
    autoSession.enrollSpeaker('Bob', vec16(0, 1));

    const onIdentified = vi.fn();
    const onError = vi.fn();
    autoSession.on('speaker_identified', onIdentified);
    autoSession.on('error', onError);
    autoSession.pushAudio({ samples: new Float32Array(2000), sampleRate: SAMPLE_RATE, timestamp: 0 });
    expect(onError).not.toHaveBeenCalled();
    expect(onIdentified).not.toHaveBeenCalled();
    expect(autoSession.centroids.size).toBe(2);
    expect(autoSession.centroids.has('Alice')).toBe(true);
    expect(autoSession.centroids.has('Bob')).toBe(true);

    autoSession.close();
  });

  it('rejects non-positive expectedSpeakers and out-of-range mergeThreshold in any mode', () => {
    const engine = new DiarizationEngine();
    expect(() => engine.startSession({ expectedSpeakers: 0 })).toThrow(RangeError);
    expect(() => engine.startSession({ backend: 'provider', expectedSpeakers: -2 })).toThrow(RangeError);
    expect(() => engine.startSession({ mergeThreshold: 1.5 })).toThrow(RangeError);
  });

  it('emits error on embedding dimension mismatch instead of corrupting centroids', () => {
    const badEmbedder: SpeakerEmbedder = {
      extract: () => new Float32Array([1, 0, 0]), // 3-dim vs 4-dim enrolled Alice
    };
    const engine = new DiarizationEngine();
    const session = engine.startSession({
      chunkSizeMs: 100,
      overlapMs: 20,
      embedder: badEmbedder,
    });
    session.enrollSpeaker('Alice', new Float32Array([1, 0, 0, 0]));

    const onError = vi.fn();
    session.on('error', onError);
    session.pushAudio(makeVoiceFrame([200], 120));

    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0]![0] as Error).message).toMatch(/dimension mismatch/i);
    expect(session.centroids.get('Alice')?.length).toBe(4);
    session.close();
  });

  it('skips silent input PCM before invoking custom/ONNX embedders so silence never merges enrolled speakers', () => {
    const extractSpy = vi.fn(() => new Float32Array([0, 0, 1]));
    const engine = new DiarizationEngine();
    const session = engine.startSession({
      chunkSizeMs: 100,
      overlapMs: 20,
      sampleRate: SAMPLE_RATE,
      expectedSpeakers: 2,
      mergeThreshold: 0.99999,
      embedder: { extract: extractSpy },
    });

    session.enrollSpeaker('Alice', new Float32Array([1, 0, 0]));
    session.enrollSpeaker('Bob', new Float32Array([0.99, 0.1, 0]));

    const onIdentified = vi.fn();
    session.on('speaker_identified', onIdentified);
    session.pushAudio({ samples: new Float32Array(2000), sampleRate: SAMPLE_RATE, timestamp: 0 });

    expect(extractSpy).not.toHaveBeenCalled();
    expect(onIdentified).not.toHaveBeenCalled();
    expect(session.centroids.size).toBe(2);
    expect(session.centroids.has('Alice')).toBe(true);
    expect(session.centroids.has('Bob')).toBe(true);
    session.close();
  });

  it('emits error when a custom embedder returns an empty embedding instead of silently skipping', () => {
    const engine = new DiarizationEngine();
    const session = engine.startSession({
      chunkSizeMs: 100,
      overlapMs: 20,
      embedder: { extract: () => new Float32Array(0) },
    });

    const onError = vi.fn();
    session.on('error', onError);
    session.pushAudio(makeVoiceFrame([220], 120));

    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0]![0] as Error).message).toMatch(/must not be empty/i);
    session.close();
  });

  it('emits error for non-finite embeddings like [NaN, 0] instead of treating them as silence', () => {
    const engine = new DiarizationEngine();
    const session = engine.startSession({
      chunkSizeMs: 100,
      overlapMs: 20,
      embedder: { extract: () => new Float32Array([Number.NaN, 0]) },
    });

    const onError = vi.fn();
    session.on('error', onError);
    session.pushAudio(makeVoiceFrame([220], 120));

    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0]![0] as Error).message).toMatch(/finite/i);
    session.close();
  });

  it('keeps queued sync chunks strictly ordered when a new sync chunk arrives right after an async chunk', async () => {
    let resolveFirst!: (v: Float32Array) => void;
    let call = 0;
    const mixedEmbedder: SpeakerEmbedder = {
      extract: () => {
        call++;
        if (call === 1) {
          return new Promise<Float32Array>((resolve) => {
            resolveFirst = resolve;
          });
        }
        if (call === 2) return new Float32Array([0, 1, 0, 0]); // Bob (queued sync)
        return new Float32Array([0, 0, 1, 0]); // Carol (arrives right after async finishes)
      },
    };

    const engine = new DiarizationEngine();
    const session = engine.startSession({
      chunkSizeMs: 100,
      overlapMs: 20,
      embedder: mixedEmbedder,
    });
    session.enrollSpeaker('Alice', new Float32Array([1, 0, 0, 0]));
    session.enrollSpeaker('Bob', new Float32Array([0, 1, 0, 0]));
    session.enrollSpeaker('Carol', new Float32Array([0, 0, 1, 0]));

    const order: string[] = [];
    session.on('speaker_identified', (p: SpeakerIdentified) => {
      order.push(p.speakerId);
      if (p.speakerId === 'Alice') {
        // Push chunk 3 in a microtask after Alice's handler finishes (when async count would hit 0
        // if queued sync chunks were not tracked) while Bob is still queued on pendingChain.
        queueMicrotask(() => {
          session.pushAudio(makeVoiceFrame([320], 100));
        });
      }
    });

    session.pushAudio(makeVoiceFrame([220], 110)); // chunk 1 (async -> Alice)
    session.pushAudio(makeVoiceFrame([260], 100)); // chunk 2 (sync -> queued Bob)
    resolveFirst(new Float32Array([1, 0, 0, 0]));

    await new Promise((r) => setTimeout(r, 25));
    expect(order).toEqual(['Alice', 'Bob', 'Carol']);
    session.close();
  });
});

// ---------------------------------------------------------------------------
// 4. Error event reporting & closed-session async safety
// ---------------------------------------------------------------------------

describe('DiarizationSession error events', () => {
  it('emits error when a synchronous embedder throws', () => {
    const failing: SpeakerEmbedder = {
      extract: () => {
        throw new Error('sync extractor failure');
      },
    };

    const engine = new DiarizationEngine();
    const session = engine.startSession({
      chunkSizeMs: 100,
      overlapMs: 20,
      embedder: failing,
    });

    const onError = vi.fn();
    session.on('error', onError);

    session.pushAudio(makeVoiceFrame([220], 120));

    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0]![0] as Error).message).toBe('sync extractor failure');
    session.close();
  });

  it('emits error when an async embedder rejects, and discards late completions after close', async () => {
    let resolveLate!: (v: Float32Array) => void;
    let call = 0;
    const asyncEmbedder: SpeakerEmbedder = {
      extract: () => {
        call++;
        if (call === 1) {
          return Promise.reject(new Error('onnx inference failed'));
        }
        return new Promise<Float32Array>((resolve) => {
          resolveLate = resolve;
        });
      },
    };

    const engine = new DiarizationEngine();
    const session = engine.startSession({
      chunkSizeMs: 100,
      overlapMs: 20,
      embedder: asyncEmbedder,
    });

    const errors: Error[] = [];
    const identified: SpeakerIdentified[] = [];
    session.on('error', (err: Error) => errors.push(err));
    session.on('speaker_identified', (p: SpeakerIdentified) => identified.push(p));

    session.pushAudio(makeVoiceFrame([220], 110));
    await new Promise((r) => setTimeout(r, 15));
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toBe('onnx inference failed');

    // Trigger second async chunk, then close before it resolves.
    session.pushAudio(makeVoiceFrame([220], 100));
    session.close();
    resolveLate(new Float32Array([1, 0, 0, 0]));
    await new Promise((r) => setTimeout(r, 15));

    // Closed session must not emit or repopulate centroids from the late promise.
    expect(identified).toHaveLength(0);
    expect(session.centroids.size).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 5. Multi-speaker & overlapping transcript separation (Provider backend)
// ---------------------------------------------------------------------------

describe('ProviderDiarizationBackend multi-speaker & overlap separation', () => {
  it('separates sequential speaker turns into distinct ordered segments', () => {
    const backend = new ProviderDiarizationBackend();
    const event: TranscriptEvent = {
      text: 'Hello there Hi back Thanks',
      isFinal: true,
      timestamp: 0,
      words: [
        { word: 'Hello', start: 0.0, end: 0.4, speaker: '0', confidence: 0.9 },
        { word: 'there', start: 0.4, end: 0.8, speaker: '0', confidence: 0.9 },
        { word: 'Hi', start: 0.9, end: 1.2, speaker: '1', confidence: 0.8 },
        { word: 'back', start: 1.2, end: 1.5, speaker: '1', confidence: 0.8 },
        { word: 'Thanks', start: 1.6, end: 2.0, speaker: '0', confidence: 0.95 },
      ],
    };

    const segments = backend.pushTranscriptSegments(event);
    expect(segments).toHaveLength(3);
    expect(segments[0]).toMatchObject({ speakerId: '0', text: 'Hello there', startMs: 0, endMs: 800 });
    expect(segments[1]).toMatchObject({ speakerId: '1', text: 'Hi back', startMs: 900, endMs: 1500 });
    expect(segments[2]).toMatchObject({ speakerId: '0', text: 'Thanks', startMs: 1600, endMs: 2000 });
    expect(segments.every((s) => s.overlapping === undefined)).toBe(true);
  });

  it('separates overlapping cross-talk while keeping each speaker coherent and flagging overlapping', () => {
    const engine = new DiarizationEngine();
    const session = engine.startSession({ backend: 'provider' });
    const emitted: DiarizedSegment[] = [];
    session.on('segment_ready', (seg: DiarizedSegment) => emitted.push(seg));

    const event: TranscriptEvent = {
      text: 'I Wait think no',
      isFinal: true,
      timestamp: 0,
      words: [
        { word: 'I', start: 0.0, end: 0.3, speaker: 'Alice', confidence: 0.9 },
        { word: 'Wait', start: 0.2, end: 0.6, speaker: 'Bob', confidence: 0.85 },
        { word: 'think', start: 0.35, end: 0.7, speaker: 'Alice', confidence: 0.9 },
        { word: 'no', start: 0.65, end: 0.9, speaker: 'Bob', confidence: 0.85 },
      ],
    };

    const segments = session.labelTranscriptSegments(event);
    expect(segments).toHaveLength(2);
    expect(emitted).toHaveLength(2);

    expect(segments[0]).toMatchObject({
      speakerId: 'Alice',
      text: 'I think',
      startMs: 0,
      endMs: 700,
      overlapping: true,
    });
    expect(segments[1]).toMatchObject({
      speakerId: 'Bob',
      text: 'Wait no',
      startMs: 200,
      endMs: 900,
      overlapping: true,
    });

    session.close();
  });

  it('does not bridge unrelated turns after an overlap ends, and keeps leading unlabelled words', () => {
    const backend = new ProviderDiarizationBackend();

    const afterOverlap = backend.pushTranscriptSegments({
      text: 'Wait sorry bye',
      isFinal: true,
      timestamp: 0,
      words: [
        { word: 'Wait', start: 0.0, end: 1.0, speaker: 'Alice', confidence: 0.9 },
        { word: 'sorry', start: 0.5, end: 2.0, speaker: 'Bob', confidence: 0.9 },
        { word: 'bye', start: 5.0, end: 6.0, speaker: 'Alice', confidence: 0.9 },
      ],
    });
    expect(afterOverlap).toHaveLength(3);
    expect(afterOverlap[0]).toMatchObject({ speakerId: 'Alice', text: 'Wait', startMs: 0, endMs: 1000, overlapping: true });
    expect(afterOverlap[1]).toMatchObject({ speakerId: 'Bob', text: 'sorry', startMs: 500, endMs: 2000, overlapping: true });
    expect(afterOverlap[2]).toMatchObject({ speakerId: 'Alice', text: 'bye', startMs: 5000, endMs: 6000 });
    expect(afterOverlap[2]!.overlapping).toBeUndefined();

    // Leading + middle unlabelled words inherit the speaker and preserve punctuation when one speaker owns the event.
    const singleWithUnlabelled = backend.pushTranscriptSegments({
      text: 'Um, hello world!',
      isFinal: true,
      timestamp: 0,
      words: [
        { word: 'Um', start: 0.0, end: 0.2 },
        { word: 'hello', start: 0.2, end: 0.5, speaker: '0', confidence: 0.9 },
        { word: 'world', start: 0.5, end: 0.8 },
      ],
    });
    expect(singleWithUnlabelled).toHaveLength(1);
    expect(singleWithUnlabelled[0]).toMatchObject({
      speakerId: '0',
      text: 'Um, hello world!',
      startMs: 0,
      endMs: 800,
    });
  });

  it('preserves full punctuated event.text for a single-speaker transcript and returns [] when unlabelled', () => {
    const backend = new ProviderDiarizationBackend();

    const single = backend.pushTranscriptSegments({
      text: 'Hello, world!',
      isFinal: true,
      timestamp: 0,
      words: [
        { word: 'Hello', start: 0, end: 0.5, speaker: '0', confidence: 0.95 },
        { word: 'world', start: 0.5, end: 1.0, speaker: '0', confidence: 0.95 },
      ],
    });
    expect(single).toHaveLength(1);
    expect(single[0]!.text).toBe('Hello, world!');

    const unlabelled = backend.pushTranscriptSegments({
      text: 'no labels',
      isFinal: true,
      timestamp: 0,
      words: [{ word: 'no', start: 0, end: 0.3 }],
    });
    expect(unlabelled).toEqual([]);
  });

  it('does not leak overlap flag onto a later turn after the same speaker spoke mid-overlap', () => {
    const backend = new ProviderDiarizationBackend();

    const segs = backend.pushTranscriptSegments({
      text: 'A1 B A2 A3',
      isFinal: true,
      timestamp: 0,
      words: [
        { word: 'A1', start: 0.0, end: 1.0, speaker: 'Alice', confidence: 0.9 },
        { word: 'B', start: 0.5, end: 2.0, speaker: 'Bob', confidence: 0.9 },
        { word: 'A2', start: 1.5, end: 1.6, speaker: 'Alice', confidence: 0.9 },
        { word: 'A3', start: 5.0, end: 6.0, speaker: 'Alice', confidence: 0.9 },
      ],
    });

    expect(segs).toHaveLength(3);
    expect(segs[0]).toMatchObject({ speakerId: 'Alice', text: 'A1 A2', startMs: 0, endMs: 1600, overlapping: true });
    expect(segs[1]).toMatchObject({ speakerId: 'Bob', text: 'B', startMs: 500, endMs: 2000, overlapping: true });
    expect(segs[2]).toMatchObject({ speakerId: 'Alice', text: 'A3', startMs: 5000, endMs: 6000 });
    expect(segs[2]!.overlapping).toBeUndefined();
  });
});

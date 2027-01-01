/**
 * @file LocalDiarizationBackend.ts
 * @description Offline speaker diarization backend combining a built-in
 * frequency-domain (FFT) spectral/vocal feature extractor, optional pluggable
 * ONNX speaker-embedding inference, cosine-similarity centroid matching, live
 * agglomerative clustering, and error reporting.
 *
 * Audio is accumulated in a {@link SlidingWindowExtractor}.  When a full chunk
 * is ready, a speaker embedding is extracted (either via a configured
 * {@link SpeakerEmbedder} such as {@link OnnxSpeakerEmbedder}, or via the
 * built-in 16-dimensional spectral feature extractor) and matched against
 * cached speaker centroids.  Silent chunks (zero energy) are skipped so they
 * never create bogus speakers or distort live clustering.  When live clustering
 * is enabled (`expectedSpeakers` or `mergeThreshold`),
 * {@link ClusteringStrategy} merges drifted centroids and emits
 * `speakers_merged`.
 *
 * @module diarization/LocalDiarizationBackend
 */

import { EventEmitter } from 'node:events';
import { cosineSimilarity, type SpeakerEmbeddingCache } from './SpeakerEmbeddingCache.js';
import type { SlidingWindowExtractor } from './SlidingWindowExtractor.js';
import { ClusteringStrategy } from './ClusteringStrategy.js';
import type { SpeakerEmbedder, SpeakerIdentified, SpeakersMerged } from './types.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Size of the built-in spectral feature vector in dimensions. */
const FEATURE_DIMS = 16;

/** Default sample rate in Hz when none is supplied. */
const DEFAULT_SAMPLE_RATE = 16_000;

/** Default cosine merge threshold for explicit clustering when unset. */
const DEFAULT_MERGE_THRESHOLD = 0.85;

/** Preferred FFT analysis frame size (32 ms at 16 kHz). */
const PREFERRED_FFT_SIZE = 512;

/** Minimum FFT size for very short chunks. */
const MIN_FFT_SIZE = 64;

/**
 * Eight log-spaced frequency bands (Hz) spanning fundamental vocal pitch
 * (80–320 Hz), vocal-tract formants F1–F3 (320–4000 Hz) and sibilance
 * (4000–8000 Hz).
 */
const FREQUENCY_BANDS_HZ: ReadonlyArray<readonly [number, number]> = [
  [80, 160],
  [160, 320],
  [320, 640],
  [640, 1280],
  [1280, 2560],
  [2560, 4000],
  [4000, 6000],
  [6000, 8000],
];

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

/** Optional runtime settings for {@link LocalDiarizationBackend}. */
export interface LocalDiarizationBackendOptions {
  /** Sample rate in Hz of chunks emitted by the extractor. @defaultValue 16000 */
  sampleRate?: number;
  /** Optional pluggable speaker embedder (e.g. {@link OnnxSpeakerEmbedder}). */
  embedder?: SpeakerEmbedder;
  /** Optional live clustering strategy run automatically after each chunk. */
  clustering?: ClusteringStrategy;
  /** Cosine merge threshold used by explicit {@link LocalDiarizationBackend.mergeClusters} calls. */
  mergeThreshold?: number;
  /** Optional speaker-count cap forwarded to `clustering.mergeClusters`. */
  expectedSpeakers?: number;
}

type SettledEmbedding =
  | { ok: true; value: Float32Array }
  | { ok: false; error: unknown };

// ---------------------------------------------------------------------------
// Pure-TS radix-2 Cooley-Tukey FFT
// ---------------------------------------------------------------------------

const nextPowerOfTwo = (n: number): number => {
  let p = 1;
  while (p < n) p <<= 1;
  return p;
};

/** In-place iterative radix-2 Cooley-Tukey FFT (`re.length` must be a power of 2). */
const fftInPlace = (re: Float64Array, im: Float64Array): void => {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    while (j & bit) {
      j ^= bit;
      bit >>= 1;
    }
    j ^= bit;
    if (i < j) {
      const tr = re[i]!;
      re[i] = re[j]!;
      re[j] = tr;
      const ti = im[i]!;
      im[i] = im[j]!;
      im[j] = ti;
    }
  }

  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1;
    const angle = (-2 * Math.PI) / len;
    const wLenRe = Math.cos(angle);
    const wLenIm = Math.sin(angle);

    for (let i = 0; i < n; i += len) {
      let wRe = 1;
      let wIm = 0;
      for (let k = 0; k < half; k++) {
        const idxA = i + k;
        const idxB = idxA + half;
        const uRe = re[idxA]!;
        const uIm = im[idxA]!;
        const bRe = re[idxB]!;
        const bIm = im[idxB]!;
        const vRe = bRe * wRe - bIm * wIm;
        const vIm = bRe * wIm + bIm * wRe;

        re[idxA] = uRe + vRe;
        im[idxA] = uIm + vIm;
        re[idxB] = uRe - vRe;
        im[idxB] = uIm - vIm;

        const nextWRe = wRe * wLenRe - wIm * wLenIm;
        wIm = wRe * wLenIm + wIm * wLenRe;
        wRe = nextWRe;
      }
    }
  }
};

/**
 * Estimate vocal fundamental frequency in `[70, 400]` Hz via first-strong-peak
 * normalised autocorrelation on a DC-removed frame, mapped to `[0, 1]`.
 *
 * Choosing the first local peak within 90% of the global maximum avoids
 * octave-halving / subharmonic lag errors on periodic harmonic speech.
 */
const estimatePitchProxy = (frame: Float32Array, sampleRate: number): number => {
  const n = frame.length;
  const minLag = Math.max(2, Math.floor(sampleRate / 400));
  const maxLag = Math.min(n - 2, Math.ceil(sampleRate / 70));
  if (minLag >= maxLag) return 0;

  let energy0 = 0;
  for (let i = 0; i < n; i++) {
    const v = frame[i]!;
    energy0 += v * v;
  }
  if (energy0 <= 1e-10) return 0;

  const span = maxLag - minLag + 1;
  const corrs = new Float64Array(span);
  let maxCorr = -Infinity;

  for (let lag = minLag; lag <= maxLag; lag++) {
    let dot = 0;
    let e1 = 0;
    let e2 = 0;
    const limit = n - lag;
    for (let i = 0; i < limit; i++) {
      const a = frame[i]!;
      const b = frame[i + lag]!;
      dot += a * b;
      e1 += a * a;
      e2 += b * b;
    }
    const denom = Math.sqrt(e1 * e2);
    const corr = denom > 1e-10 ? dot / denom : 0;
    corrs[lag - minLag] = corr;
    if (corr > maxCorr) maxCorr = corr;
  }

  // Require clear periodicity so unvoiced noise does not fabricate a pitch.
  if (maxCorr < 0.3) return 0;

  const peakFloor = maxCorr * 0.9;
  let chosenLag = 0;
  for (let idx = 0; idx < span; idx++) {
    const val = corrs[idx]!;
    if (val < peakFloor) continue;
    const left = idx > 0 ? corrs[idx - 1]! : -Infinity;
    const right = idx + 1 < span ? corrs[idx + 1]! : -Infinity;
    if (val >= left && val >= right) {
      chosenLag = minLag + idx;
      break;
    }
  }
  if (chosenLag === 0) return 0;

  const freqHz = sampleRate / chosenLag;
  return Math.max(0, Math.min(1, (freqHz - 70) / (400 - 70)));
};

const isPromiseLike = <T>(value: unknown): value is PromiseLike<T> =>
  typeof value === 'object' &&
  value !== null &&
  typeof (value as { then?: unknown }).then === 'function';

const isZeroVector = (vector: Float32Array): boolean => {
  if (vector.length === 0) return false;
  for (let i = 0; i < vector.length; i++) {
    const value = vector[i]!;
    if (!Number.isFinite(value) || Math.abs(value) > 1e-12) return false;
  }
  return true;
};

/** True when `chunk` has no finite acoustic variation above the silence floor (after DC removal). */
const isSilentChunk = (chunk: Float32Array): boolean => {
  const n = chunk.length;
  if (n === 0) return true;
  let sum = 0;
  let finiteCount = 0;
  for (let i = 0; i < n; i++) {
    const v = chunk[i]!;
    if (Number.isFinite(v)) {
      sum += v;
      finiteCount++;
    }
  }
  if (finiteCount === 0) return true;
  const mean = sum / finiteCount;
  let sumSq = 0;
  for (let i = 0; i < n; i++) {
    const v = chunk[i]!;
    if (Number.isFinite(v)) {
      const d = v - mean;
      sumSq += d * d;
    }
  }
  const rms = Math.sqrt(sumSq / finiteCount);
  return !Number.isFinite(rms) || rms <= 1e-6;
};

// ---------------------------------------------------------------------------
// Main class
// ---------------------------------------------------------------------------

/**
 * Offline diarization backend.
 *
 * Connects a {@link SlidingWindowExtractor} to a {@link SpeakerEmbeddingCache},
 * extracts spectral or ONNX speaker embeddings per chunk, optionally runs live
 * agglomerative clustering via {@link ClusteringStrategy}, and emits:
 * - `speaker_identified` ({@link SpeakerIdentified}) for each non-silent chunk
 * - `speakers_merged` ({@link SpeakersMerged}) whenever live or explicit clustering merges centroids
 * - `error` (`Error`) when embedding extraction or clustering fails
 */
export class LocalDiarizationBackend extends EventEmitter {
  private readonly sampleRate: number;
  private readonly embedder?: SpeakerEmbedder;
  private readonly clustering?: ClusteringStrategy;
  private readonly mergeThreshold: number;
  private readonly expectedSpeakers?: number;

  private started = false;
  private stopped = false;
  private disposed = false;
  private runGeneration = 0;
  private inFlightAsync = 0;
  private pendingChain: Promise<void> = Promise.resolve();

  /**
   * @param cache - Speaker voiceprint cache used for matching and centroid updates.
   * @param extractor - Sliding-window extractor that supplies audio chunks.
   * @param options - Optional sample rate, ONNX/custom embedder, and live clustering settings.
   */
  constructor(
    private readonly cache: SpeakerEmbeddingCache,
    private readonly extractor: SlidingWindowExtractor,
    options: LocalDiarizationBackendOptions = {},
  ) {
    super();
    this.sampleRate = options.sampleRate ?? DEFAULT_SAMPLE_RATE;
    this.embedder = options.embedder;
    this.clustering = options.clustering;
    this.mergeThreshold = options.mergeThreshold ?? DEFAULT_MERGE_THRESHOLD;
    this.expectedSpeakers = options.expectedSpeakers;
  }

  // -------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------

  /**
   * Attach the `'chunk_ready'` listener to the extractor and begin processing
   * audio chunks.  Calling `start()` more than once is a no-op.
   */
  start(): void {
    if (this.disposed || this.started) return;
    this.started = true;
    this.stopped = false;
    this.extractor.on('chunk_ready', this._onChunkReady);
  }

  /**
   * Detach from the extractor and stop processing (any in-flight async
   * extraction result from before this stop is discarded, even if the backend
   * is later restarted).
   */
  stop(): void {
    this.stopped = true;
    this.runGeneration++;
    if (!this.started) return;
    this.started = false;
    this.extractor.off('chunk_ready', this._onChunkReady);
  }

  /**
   * Stop processing permanently and initiate disposal of any configured
   * {@link SpeakerEmbedder}.
   */
  dispose(): void {
    this.disposed = true;
    this.stop();
    if (this.embedder && typeof this.embedder.dispose === 'function') {
      try {
        const result = this.embedder.dispose();
        if (isPromiseLike(result)) {
          void Promise.resolve(result).catch(() => undefined);
        }
      } catch {
        // Best-effort cleanup on close.
      }
    }
  }

  /**
   * Run agglomerative clustering immediately on the cache, apply any merges,
   * emit `speakers_merged` when merges occur, and return the rename map.
   */
  mergeClusters(expectedSpeakers?: number): Map<string, string> {
    if (
      expectedSpeakers !== undefined &&
      (!Number.isInteger(expectedSpeakers) || expectedSpeakers < 1)
    ) {
      throw new RangeError(
        `expectedSpeakers must be a positive integer; got ${String(expectedSpeakers)}.`,
      );
    }
    const strategy = this.clustering ?? new ClusteringStrategy(this.mergeThreshold);
    const cap = expectedSpeakers ?? this.expectedSpeakers;
    const merges = strategy.mergeClusters(this.cache.centroids, cap);
    if (merges.size > 0) {
      this.cache.applyMergeMap(merges);
      const payload: SpeakersMerged = {
        merges: Object.fromEntries(merges),
        timestamp: Date.now(),
      };
      this.emit('speakers_merged', payload);
    }
    return merges;
  }

  // -------------------------------------------------------------------------
  // Internal event handler
  // -------------------------------------------------------------------------

  private readonly _onChunkReady = (chunk: Float32Array): void => {
    if (this.stopped) return;
    // Detect silent/pure-DC input PCM before invoking any embedder so even a
    // custom/ONNX model that emits a non-zero silence vector cannot create a
    // bogus centroid or trigger expectedSpeakers merges.
    if (isSilentChunk(chunk)) return;

    const generation = this.runGeneration;
    let extracted: Float32Array | Promise<Float32Array>;
    try {
      extracted = this.embedder
        ? this.embedder.extract(chunk, this.sampleRate)
        : this.extractSimpleEmbedding(chunk, this.sampleRate);
    } catch (error) {
      this.emitError(error, false);
      return;
    }

    if (isPromiseLike<Float32Array>(extracted)) {
      // Attach rejection handler immediately so a fast-failing chunk never
      // triggers UnhandledPromiseRejection while waiting behind earlier chunks.
      const settled: Promise<SettledEmbedding> = Promise.resolve(extracted).then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      );
      this.inFlightAsync++;
      this.pendingChain = this.pendingChain.then(async () => {
        try {
          const outcome = await settled;
          if (this.stopped || generation !== this.runGeneration) return;
          if (!outcome.ok) {
            this.emitError(outcome.error, true);
            return;
          }
          try {
            this.processEmbedding(outcome.value);
          } catch (error) {
            if (!this.stopped && generation === this.runGeneration) this.emitError(error, true);
          }
        } finally {
          this.inFlightAsync--;
        }
      });
      return;
    }

    // Preserve strict arrival order while any earlier chunk is still queued.
    if (this.inFlightAsync > 0) {
      const syncEmbedding = extracted;
      this.inFlightAsync++;
      this.pendingChain = this.pendingChain.then(() => {
        try {
          if (this.stopped || generation !== this.runGeneration) return;
          this.processEmbedding(syncEmbedding);
        } catch (error) {
          if (!this.stopped && generation === this.runGeneration) this.emitError(error, true);
        } finally {
          this.inFlightAsync--;
        }
      });
      return;
    }

    try {
      this.processEmbedding(extracted);
    } catch (error) {
      this.emitError(error, false);
    }
  };

  private processEmbedding(embedding: Float32Array): void {
    const firstCentroid = this.cache.centroids.values().next().value as Float32Array | undefined;
    const matchesDimension = !firstCentroid || firstCentroid.length === embedding.length;
    // Only skip valid all-zero vectors from the built-in extractor; malformed empty,
    // non-finite, or mismatched-dimension embeddings must fail validation.
    if (!this.embedder && matchesDimension && isZeroVector(embedding)) return;

    const { speakerId: rawId, isNew, similarity } = this.cache.getOrCreateSpeaker(embedding);
    let speakerId = rawId;
    let mergedFromNew = false;

    if (this.clustering) {
      const merges = this.clustering.mergeClusters(this.cache.centroids, this.expectedSpeakers);
      if (merges.size > 0) {
        this.cache.applyMergeMap(merges);
        const mapped = merges.get(rawId);
        if (mapped && mapped !== rawId) {
          speakerId = mapped;
          mergedFromNew = isNew;
        }
        const mergePayload: SpeakersMerged = {
          merges: Object.fromEntries(merges),
          timestamp: Date.now(),
        };
        this.emit('speakers_merged', mergePayload);
      }
    }

    let confidence: number;
    if (mergedFromNew) {
      const canonical = this.cache.centroids.get(speakerId);
      const sim = canonical ? cosineSimilarity(embedding, canonical) : similarity;
      confidence = Math.max(0, Math.min(1, sim));
    } else {
      confidence = isNew ? 0.7 : Math.max(0, Math.min(1, similarity));
    }

    const payload: SpeakerIdentified = {
      speakerId,
      confidence,
      timestamp: Date.now(),
    };

    this.emit('speaker_identified', payload);
  }

  private emitError(error: unknown, insideAsyncChain: boolean): void {
    const normalized = error instanceof Error ? error : new Error(String(error));
    if (insideAsyncChain) {
      // Never let a missing listener or throwing listener wedge pendingChain.
      if (this.listenerCount('error') === 0) return;
      try {
        this.emit('error', normalized);
      } catch {
        // Listener threw; keep the async queue healthy for subsequent chunks.
      }
      return;
    }
    this.emit('error', normalized);
  }

  // -------------------------------------------------------------------------
  // Frequency-domain spectral & vocal feature extraction
  // -------------------------------------------------------------------------

  /**
   * Extract a 16-dimensional spectral and vocal feature vector from a raw PCM
   * chunk using DC-removed, Hann-windowed radix-2 FFT frames and first-peak
   * autocorrelation pitch estimation:
   * - `[0..7]`: 8 log-spaced frequency-band energies (80 Hz–8 kHz, L2-normalised per frame)
   * - `[8]`: normalised spectral centroid (`0..1` of Nyquist)
   * - `[9]`: normalised 85% spectral rolloff (`0..1` of Nyquist)
   * - `[10]`: normalised spectral bandwidth (`0..1` of Nyquist)
   * - `[11]`: spectral flatness (geometric / arithmetic mean of power spectrum)
   * - `[12]`: vocal pitch proxy (`70–400 Hz` autocorrelation peak, mapped to `0..1`)
   * - `[13]`: mean zero-crossing rate (`0..1`)
   * - `[14]`: mean RMS energy (`0..1` clamped)
   * - `[15]`: mean frame-to-frame spectral flux (`0..1` clamped)
   *
   * An empty, completely silent, or pure-DC chunk returns 16 zeros.
   *
   * @param chunk - Float32 PCM audio data.
   * @param sampleRate - Sample rate in Hz (defaults to the backend's configured sample rate).
   * @returns 16-dimensional embedding vector.
   */
  extractSimpleEmbedding(chunk: Float32Array, sampleRate: number = this.sampleRate): Float32Array {
    const features = new Float32Array(FEATURE_DIMS);
    const n = chunk.length;
    if (n === 0 || !Number.isFinite(sampleRate) || sampleRate <= 0) return features;

    const fftSize =
      n >= PREFERRED_FFT_SIZE
        ? PREFERRED_FFT_SIZE
        : Math.max(MIN_FFT_SIZE, nextPowerOfTwo(n));
    const hopSize = Math.max(1, fftSize >> 1);
    const halfBins = fftSize >> 1;
    const nyquist = sampleRate / 2;
    const binHz = sampleRate / fftSize;

    // Non-overlapping half-open bin ranges [startBin, endBin) strictly within (0, Nyquist].
    const bandRanges: Array<[number, number] | null> = FREQUENCY_BANDS_HZ.map(([lo, hi]) => {
      if (lo >= nyquist) return null;
      const clampedHi = Math.min(hi, nyquist);
      const startBin = Math.max(1, Math.min(halfBins, Math.ceil(lo / binHz)));
      const endBin = Math.max(startBin, Math.min(halfBins + 1, Math.ceil(clampedHi / binHz)));
      return endBin > startBin ? [startBin, endBin] : [startBin, Math.min(halfBins + 1, startBin + 1)];
    });

    const re = new Float64Array(fftSize);
    const im = new Float64Array(fftSize);
    const mag = new Float64Array(halfBins + 1);
    const power = new Float64Array(halfBins + 1);
    const prevMag = new Float64Array(halfBins + 1);
    const bandVals = new Float64Array(FREQUENCY_BANDS_HZ.length);
    let hasPrevMag = false;

    const accum = new Float64Array(FEATURE_DIMS);
    let frameCount = 0;
    let fluxFrames = 0;

    const frameOffsets: number[] = [];
    if (n <= fftSize) {
      frameOffsets.push(0);
    } else {
      for (let offset = 0; offset <= n - fftSize; offset += hopSize) {
        frameOffsets.push(offset);
      }
      const lastStart = n - fftSize;
      if (frameOffsets[frameOffsets.length - 1] !== lastStart) {
        frameOffsets.push(lastStart);
      }
    }
    const frameBuf = new Float32Array(fftSize);

    for (const offset of frameOffsets) {
      const copyLen = Math.min(fftSize, n - offset);
      frameBuf.fill(0);

      // Copy finite samples and compute frame mean for DC offset removal.
      let sum = 0;
      for (let i = 0; i < copyLen; i++) {
        const raw = chunk[offset + i]!;
        const s = Number.isFinite(raw) ? raw : 0;
        frameBuf[i] = s;
        sum += s;
      }
      const mean = sum / copyLen;

      // Remove DC offset and compute frame RMS & ZCR.
      let sumSq = 0;
      let zeroCrossings = 0;
      for (let i = 0; i < copyLen; i++) {
        const centered = frameBuf[i]! - mean;
        frameBuf[i] = centered;
        sumSq += centered * centered;
        if (i > 0 && (centered >= 0) !== (frameBuf[i - 1]! >= 0)) {
          zeroCrossings++;
        }
      }
      const rms = Math.sqrt(sumSq / copyLen);
      const zcr = copyLen > 1 ? zeroCrossings / (copyLen - 1) : 0;

      // Skip silent or pure-DC frames.
      if (!Number.isFinite(rms) || rms <= 1e-6) continue;

      // Apply symmetric Hann window over copyLen (not fftSize) so short chunks taper evenly.
      re.fill(0);
      im.fill(0);
      const denom = copyLen > 1 ? copyLen - 1 : 1;
      for (let i = 0; i < copyLen; i++) {
        const w = 0.5 * (1 - Math.cos((2 * Math.PI * i) / denom));
        re[i] = frameBuf[i]! * w;
      }
      fftInPlace(re, im);

      // Magnitude & power spectrum (bins 1..halfBins).
      let totalMag = 0;
      let totalPower = 0;
      let weightedFreq = 0;
      let logPowerSum = 0;

      for (let b = 1; b <= halfBins; b++) {
        const r = re[b]!;
        const m = im[b]!;
        const p = r * r + m * m;
        const a = Math.sqrt(p);
        mag[b] = a;
        power[b] = p;
        totalMag += a;
        totalPower += p;
        weightedFreq += b * binHz * a;
        logPowerSum += Math.log(p + 1e-12);
      }

      if (!Number.isFinite(totalMag) || totalMag <= 1e-12) continue;

      // 8 frequency-band RMS energies, L2-normalised across the 8 bands.
      bandVals.fill(0);
      let bandNormSq = 0;
      for (let bi = 0; bi < bandRanges.length; bi++) {
        const range = bandRanges[bi];
        if (!range) continue;
        const [startBin, endBin] = range;
        let bandEnergy = 0;
        for (let b = startBin; b < endBin; b++) {
          bandEnergy += power[b]!;
        }
        const val = Math.sqrt(bandEnergy);
        bandVals[bi] = val;
        bandNormSq += val * val;
      }
      const bandNorm = Math.sqrt(bandNormSq);
      if (bandNorm > 1e-12) {
        for (let bi = 0; bi < bandVals.length; bi++) {
          accum[bi] = accum[bi]! + bandVals[bi]! / bandNorm;
        }
      }

      // Spectral centroid, bandwidth, rolloff (85%), flatness.
      const centroidHz = weightedFreq / totalMag;
      const normCentroid = Math.max(0, Math.min(1, centroidHz / nyquist));

      let varNum = 0;
      let cumPower = 0;
      const rolloffTarget = 0.85 * totalPower;
      let rolloffHz = nyquist;
      let foundRolloff = false;
      for (let b = 1; b <= halfBins; b++) {
        const freq = b * binHz;
        const diff = freq - centroidHz;
        varNum += diff * diff * mag[b]!;
        if (!foundRolloff) {
          cumPower += power[b]!;
          if (cumPower >= rolloffTarget) {
            rolloffHz = freq;
            foundRolloff = true;
          }
        }
      }
      const normBandwidth = Math.max(0, Math.min(1, Math.sqrt(varNum / totalMag) / nyquist));
      const normRolloff = Math.max(0, Math.min(1, rolloffHz / nyquist));
      const geomMean = Math.exp(logPowerSum / halfBins);
      const arithMean = totalPower / halfBins;
      const flatness =
        Number.isFinite(geomMean) && Number.isFinite(arithMean) && arithMean > 1e-12
          ? Math.max(0, Math.min(1, geomMean / arithMean))
          : 0;

      // Pitch proxy on the DC-removed frame.
      const pitch = estimatePitchProxy(frameBuf.subarray(0, copyLen), sampleRate);

      // Normalised spectral flux against previous active frame.
      if (hasPrevMag) {
        let fluxSq = 0;
        let curNormSq = 0;
        for (let b = 1; b <= halfBins; b++) {
          const cur = mag[b]! / totalMag;
          const prev = prevMag[b]!;
          const d = cur - prev;
          fluxSq += d * d;
          curNormSq += cur * cur;
          prevMag[b] = cur;
        }
        const flux = curNormSq > 1e-12 ? Math.min(1, Math.sqrt(fluxSq)) : 0;
        accum[15] = accum[15]! + flux;
        fluxFrames++;
      } else {
        for (let b = 1; b <= halfBins; b++) {
          prevMag[b] = mag[b]! / totalMag;
        }
        hasPrevMag = true;
      }

      accum[8] = accum[8]! + normCentroid;
      accum[9] = accum[9]! + normRolloff;
      accum[10] = accum[10]! + normBandwidth;
      accum[11] = accum[11]! + flatness;
      accum[12] = accum[12]! + pitch;
      accum[13] = accum[13]! + zcr;
      accum[14] = accum[14]! + Math.min(1, rms);
      frameCount++;
    }

    if (frameCount === 0) return features;

    for (let i = 0; i < 15; i++) {
      const v = accum[i]! / frameCount;
      features[i] = Number.isFinite(v) ? v : 0;
    }
    const fluxMean = fluxFrames > 0 ? accum[15]! / fluxFrames : 0;
    features[15] = Number.isFinite(fluxMean) ? fluxMean : 0;
    return features;
  }
}

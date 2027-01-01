/**
 * @file OnnxSpeakerEmbedder.ts
 * @description Optional ONNX Runtime speaker-embedding extractor (x-vector /
 * ECAPA-TDNN / Wespeaker) powered by optional peer dependency
 * `onnxruntime-node`.
 *
 * The runtime is loaded lazily on first {@link extract} call so environments
 * without `onnxruntime-node` can use the pack without error unless an ONNX
 * model is explicitly requested.
 *
 * @module diarization/OnnxSpeakerEmbedder
 */

import type { SpeakerEmbedder } from './types.js';

// ---------------------------------------------------------------------------
// Minimal runtime interfaces (avoid hard compile-time dependency on ort)
// ---------------------------------------------------------------------------

/** Minimal tensor shape compatible with `onnxruntime-node`'s `Tensor`. */
export interface OnnxTensorLike {
  readonly data: Float32Array | ArrayLike<number>;
  readonly dims?: readonly number[];
}

/** Minimal session contract compatible with `onnxruntime-node`'s `InferenceSession`. */
export interface OnnxInferenceSessionLike {
  readonly inputNames: readonly string[];
  readonly outputNames: readonly string[];
  run(feeds: Record<string, unknown>): Promise<Record<string, OnnxTensorLike>>;
  release?(): Promise<void> | void;
}

/** Minimal module surface compatible with `onnxruntime-node`. */
export interface OnnxRuntimeLike {
  Tensor: new (type: 'float32', data: Float32Array, dims: readonly number[]) => unknown;
  InferenceSession: {
    create(modelPath: string): Promise<OnnxInferenceSessionLike>;
  };
}

/** Configuration for {@link OnnxSpeakerEmbedder}. */
export interface OnnxSpeakerEmbedderOptions {
  /** Filesystem path to an `.onnx` speaker-embedding model. */
  modelPath: string;
  /** Optional input tensor name (defaults to `session.inputNames[0]`). */
  inputName?: string;
  /** Optional output tensor name (defaults to `session.outputNames[0]`). */
  outputName?: string;
  /**
   * Shape of the PCM input tensor:
   * - `'2d'` — `[1, samples]` (default, standard for Wespeaker / ECAPA / x-vector models)
   * - `'1d'` — `[samples]`
   * @defaultValue '2d'
   */
  inputShape?: '2d' | '1d';
  /** Whether to L2-normalise the returned embedding vector. @defaultValue true */
  normalize?: boolean;
  /**
   * Optional loader returning an `onnxruntime-node`-compatible module.
   * Defaults to dynamic `import('onnxruntime-node')`.
   */
  runtimeLoader?: () => Promise<OnnxRuntimeLike>;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const ORT_MODULE_NAME = 'onnxruntime-node';

const defaultRuntimeLoader = async (): Promise<OnnxRuntimeLike> => {
  try {
    // Dynamic specifier variable prevents TS2307 in consumers that inspect src/ without onnxruntime-node installed.
    const mod = (await import(ORT_MODULE_NAME)) as unknown as {
      default?: OnnxRuntimeLike;
    } & Partial<OnnxRuntimeLike>;
    const ort = mod.InferenceSession && mod.Tensor ? (mod as OnnxRuntimeLike) : mod.default;
    if (!ort?.InferenceSession || !ort?.Tensor) {
      throw new Error('onnxruntime-node did not export InferenceSession and Tensor.');
    }
    return ort;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `OnnxSpeakerEmbedder requires optional peer dependency "onnxruntime-node": ${detail}`,
      { cause: error },
    );
  }
};

const l2Normalize = (vector: Float32Array): Float32Array => {
  let sumSq = 0;
  for (let i = 0; i < vector.length; i++) {
    const v = vector[i] ?? 0;
    sumSq += v * v;
  }
  const norm = Math.sqrt(sumSq);
  if (norm <= 1e-12) return vector;
  const out = new Float32Array(vector.length);
  for (let i = 0; i < vector.length; i++) {
    out[i] = (vector[i] ?? 0) / norm;
  }
  return out;
};

// ---------------------------------------------------------------------------
// Main class
// ---------------------------------------------------------------------------

/**
 * Speaker-embedding extractor backed by an ONNX model via `onnxruntime-node`.
 *
 * The ONNX session is initialised lazily on the first {@link extract} call
 * (with single-flight deduplication across concurrent calls).  {@link dispose}
 * waits for any in-flight initialisation and inference runs to finish before
 * releasing the native session.
 */
export class OnnxSpeakerEmbedder implements SpeakerEmbedder {
  private readonly modelPath: string;
  private readonly inputName?: string;
  private readonly outputName?: string;
  private readonly inputShape: '2d' | '1d';
  private readonly normalize: boolean;
  private readonly runtimeLoader: () => Promise<OnnxRuntimeLike>;

  private runtime: OnnxRuntimeLike | null = null;
  private session: OnnxInferenceSessionLike | null = null;
  private initPromise: Promise<OnnxInferenceSessionLike> | null = null;
  private disposePromise: Promise<void> | null = null;
  private activeRuns = 0;
  private drainResolvers: Array<() => void> = [];
  private disposed = false;

  constructor(options: OnnxSpeakerEmbedderOptions) {
    if (!options.modelPath || typeof options.modelPath !== 'string') {
      throw new RangeError('OnnxSpeakerEmbedder requires a non-empty modelPath.');
    }
    this.modelPath = options.modelPath;
    this.inputName = options.inputName;
    this.outputName = options.outputName;
    this.inputShape = options.inputShape ?? '2d';
    this.normalize = options.normalize ?? true;
    this.runtimeLoader = options.runtimeLoader ?? defaultRuntimeLoader;
  }

  /**
   * Run the ONNX model on `chunk` and return the speaker embedding vector.
   *
   * @param chunk - Mono Float32 PCM audio chunk in `[-1, 1]`.
   * @param _sampleRate - Sample rate in Hz (for {@link SpeakerEmbedder} compatibility).
   */
  async extract(chunk: Float32Array, _sampleRate: number): Promise<Float32Array> {
    if (this.disposed) {
      throw new Error('OnnxSpeakerEmbedder has been disposed.');
    }
    if (chunk.length === 0) {
      throw new RangeError('Cannot extract an ONNX speaker embedding from an empty audio chunk.');
    }

    const session = await this.ensureSession();
    if (this.disposed || !this.runtime) {
      throw new Error('OnnxSpeakerEmbedder has been disposed.');
    }

    const inputName = this.inputName ?? session.inputNames[0];
    if (!inputName) {
      throw new Error(`ONNX model "${this.modelPath}" exposes no input tensors.`);
    }

    const dims = this.inputShape === '1d' ? [chunk.length] : [1, chunk.length];
    const tensor = new this.runtime.Tensor('float32', chunk, dims);

    this.activeRuns++;
    let outputs: Record<string, OnnxTensorLike>;
    try {
      outputs = await session.run({ [inputName]: tensor });
    } finally {
      this.activeRuns--;
      if (this.activeRuns === 0 && this.drainResolvers.length > 0) {
        const resolvers = this.drainResolvers.splice(0);
        for (const resolve of resolvers) resolve();
      }
    }

    if (this.disposed) {
      throw new Error('OnnxSpeakerEmbedder was disposed during inference.');
    }

    const outputName = this.outputName ?? session.outputNames[0] ?? Object.keys(outputs)[0];
    const outputTensor = outputName ? outputs[outputName] : undefined;
    if (!outputTensor) {
      throw new Error(
        `ONNX model "${this.modelPath}" did not return output tensor "${outputName ?? '(none)'}".`,
      );
    }

    const raw =
      outputTensor.data instanceof Float32Array
        ? outputTensor.data.slice()
        : Float32Array.from(outputTensor.data);

    if (raw.length === 0) {
      throw new Error(`ONNX model "${this.modelPath}" returned an empty embedding.`);
    }
    for (let i = 0; i < raw.length; i++) {
      if (!Number.isFinite(raw[i])) {
        throw new Error(`ONNX model "${this.modelPath}" returned a non-finite embedding value.`);
      }
    }

    return this.normalize ? l2Normalize(raw) : raw;
  }

  /**
   * Drain any in-flight initialisation and inference runs, then release the
   * underlying ONNX inference session.  Safe to call concurrently or multiple
   * times; every caller awaits the same release promise.
   */
  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.disposed = true;

    this.disposePromise = (async () => {
      const pending = this.initPromise;
      this.initPromise = null;

      let active = this.session;
      if (!active && pending) {
        active = await pending.catch(() => null);
      }

      if (this.activeRuns > 0) {
        await new Promise<void>((resolve) => {
          this.drainResolvers.push(resolve);
        });
      }

      this.session = null;
      this.runtime = null;

      if (active && typeof active.release === 'function') {
        await active.release();
      }
    })();

    return this.disposePromise;
  }

  private async ensureSession(): Promise<OnnxInferenceSessionLike> {
    if (this.session) return this.session;
    if (this.initPromise) return this.initPromise;

    this.initPromise = (async () => {
      const runtime = await this.runtimeLoader();
      const session = await runtime.InferenceSession.create(this.modelPath);
      if (this.disposed) {
        if (typeof session.release === 'function') {
          await session.release();
        }
        throw new Error('OnnxSpeakerEmbedder was disposed during initialisation.');
      }
      this.runtime = runtime;
      this.session = session;
      return session;
    })();

    try {
      return await this.initPromise;
    } catch (error) {
      this.initPromise = null;
      throw error;
    }
  }
}

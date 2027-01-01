# Diarization

This pack registers a speaker diarization engine for the AgentOS voice pipeline. It consumes speaker labels from speech-to-text transcript events (with sequential turn and overlapping-speech separation), or runs an offline local backend combining FFT spectral/vocal feature extraction, optional ONNX speaker-embedding inference, cosine-similarity matching, and live agglomerative centroid clustering.

## Installation

```bash
npm install @framers/agentos-ext-diarization
```

Peer dependencies: `@framers/agentos` (`>=0.10.40`) and optional `onnxruntime-node` (`^1.18.0`, loaded lazily only when `onnxModelPath` or `OnnxSpeakerEmbedder` is used).

## Usage

```ts
import { AgentOS } from '@framers/agentos';

const agentos = await AgentOS.create({
  extensionManifest: {
    packs: [{ package: '@framers/agentos-ext-diarization' }],
  },
});
```

## Configuration

The pack factory ignores its context. These settings belong to the engine's `startSession` method. It reads no secrets or environment variables.

| Option | Secret id | Environment variable | Required | Default |
| --- | --- | --- | --- | --- |
| `backend` | None | None | No | `local` |
| `similarityThreshold` | None | None | No | `0.7` |
| `expectedSpeakers` | None | None | No | Unset; when set (positive integer), enables live `ClusteringStrategy` merging capped at this count unless `enableAutoMerge` is `false` |
| `mergeThreshold` | None | None | No | `0.85` (in `[-1, 1]`; enables live merging when explicitly provided unless `enableAutoMerge` is `false`) |
| `enableAutoMerge` | None | None | No | `true` when `expectedSpeakers` or `mergeThreshold` is set, else `false` |
| `chunkSizeMs` | None | None | No | `1500` milliseconds |
| `overlapMs` | None | None | No | `500` milliseconds |
| `sampleRate` | None | None | No | `16000` Hz |
| `onnxModelPath` | None | None | No | Unset; path to a local `.onnx` speaker-embedding model |
| `onnxInputName` | None | None | No | Model's first input tensor |
| `onnxOutputName` | None | None | No | Model's first output tensor |
| `embedder` | None | None | No | Built-in 16-dim FFT spectral/vocal extractor |

## Notes

Local sessions accept PCM samples in `Float32Array` frames through `pushAudio`, emit `speaker_identified` once per non-silent audio chunk with that chunk's label and confidence (`0.7` for a newly created speaker, cosine similarity clamped to `[0, 1]` for a matched or force-merged speaker), emit `speakers_merged` when live or explicit clustering collapses drifted centroids (preserving enrolled names over `Speaker_N`), and emit `error` to attached listeners if embedding extraction, dimension checks, or backend processing fail. `enrollSpeaker` is synchronous; it registers a reference voiceprint and overwrites an existing voiceprint with the same identifier. `session.centroids` returns a defensive snapshot of current centroids, and `session.mergeClusters(expectedSpeakers?)` runs agglomerative merging on demand.

The built-in local extractor computes Hann-windowed radix-2 FFT spectra across 8 log-spaced speech bands (80 Hz–8 kHz), spectral centroid, 85% rolloff, bandwidth, flatness, autocorrelation pitch proxy (70–400 Hz), zero-crossing rate, RMS energy, and spectral flux. For production accuracy in noisy rooms, pass `onnxModelPath` (loaded lazily via `OnnxSpeakerEmbedder` and optional `onnxruntime-node`) or a custom `SpeakerEmbedder`. Local transcript end times are estimated from text length.

Provider sessions ignore audio and enrollment calls. `labelTranscript` selects the most frequent word-level speaker label and returns a single `DiarizedSegment | null`. `labelTranscriptSegments` splits sequential speaker turns into ordered segments and separates overlapping cross-talk into coherent per-speaker segments flagged with `overlapping: true`, emitting `segment_ready` for each segment and returning `[]` when no word carries a speaker label.

The overlap must produce fewer samples than the chunk size, `expectedSpeakers` (when set) must be a positive integer, and `mergeThreshold` (when set) must be in `[-1, 1]`, or session creation throws a `RangeError`. The extractor uses the configured sample rate without resampling incoming frames. `close` stops local processing, discards buffered audio and late in-flight async extractions, clears every speaker centroid and enrolled voiceprint, initiates disposal of any ONNX/custom embedder (draining in-flight ONNX runs before native release), emits `close`, clears listeners, and causes subsequent audio, transcript and enrollment inputs to be ignored. Speaker vectors exist only in process memory and are never written or sent anywhere.

## License

Apache-2.0

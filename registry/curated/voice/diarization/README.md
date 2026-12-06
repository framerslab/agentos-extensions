# Diarization

This pack registers a speaker diarization engine for the AgentOS voice pipeline. It consumes speaker labels from speech-to-text transcript events, or runs an experimental local backend that matches time-domain audio statistics by cosine similarity.

## Installation

```bash
npm install @framers/agentos-ext-diarization
```

Peer dependencies: `@framers/agentos` (`>=0.10.40`) and optional `onnxruntime-node` (`^1.18.0`). No code in the pack loads `onnxruntime-node`.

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
| `chunkSizeMs` | None | None | No | `1500` milliseconds |
| `overlapMs` | None | None | No | `500` milliseconds |
| `sampleRate` | None | None | No | `16000` Hz |
| `expectedSpeakers` | None | None | No | Unset; declared but not read by `startSession` |

The exported `ClusteringStrategy` accepts `mergeThreshold`, defaulting to `0.85`, and its `mergeClusters` method accepts optional `expectedSpeakers`. Sessions do not invoke this strategy.

## Notes

Local sessions accept PCM samples in `Float32Array` frames through `pushAudio`, emit `speaker_identified` once per audio chunk with that chunk's label, and label transcripts with the most recently identified speaker. `enrollSpeaker` is synchronous; it registers a reference voiceprint and overwrites an existing voiceprint with the same identifier. Local feature extraction splits each chunk into four equal time slices and computes RMS energy, energy position, zero-crossing rate and mean sample difference for each; it computes no spectrum and uses no ONNX model, so it does not reliably tell two voices apart. It is for demos and testing. Local transcript end times are estimated from text length, and confidence is fixed.

Provider sessions ignore audio and enrollment calls. `labelTranscript` selects the most frequent word-level speaker label and gives the whole transcript event to it, so overlapping speech is not separated; it returns `null` when labels are absent. Both backends emit `segment_ready` for a labelled transcript. Sessions emit no `error` event.

The overlap must produce fewer samples than the chunk size, or session creation throws a `RangeError`. The extractor uses the configured sample rate without resampling incoming frames. `close` stops local processing, discards buffered audio, clears every speaker centroid and enrolled voiceprint, emits `close`, clears listeners, and causes subsequent audio, transcript and enrollment inputs to be ignored. Speaker vectors exist only in process memory and are never written or sent anywhere.

## License

Apache-2.0

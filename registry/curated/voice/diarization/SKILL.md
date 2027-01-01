---
name: diarization
description: Speaker diarization — labels who is speaking in a voice session, from STT provider labels (with turn/overlap separation) or an offline local spectral/ONNX backend with live clustering
category: voice
---

# Diarization Extension Pack

Speaker diarization for the AgentOS voice pipeline.  Two backends:

1. **Provider** — reads the word-level speaker labels an STT provider returns (e.g. Deepgram with `diarize: true`).  Supports both majority attribution (`labelTranscript()`) and full multi-speaker / overlapping-speech separation (`labelTranscriptSegments()`).  The pack processes no audio in this mode.
2. **Local** — extracts a 16-dimensional frequency-domain spectral and vocal-pitch feature vector per audio chunk (or runs a pluggable ONNX speaker-embedding model via optional peer `onnxruntime-node`), matches speakers by cosine similarity, supports live agglomerative centroid merging via `expectedSpeakers` / `mergeThreshold`, and emits `error` events on extraction failures.

## Setup

No API key required for local mode.  To plug in a trained ONNX speaker-embedding model (e.g. ECAPA-TDNN, Wespeaker, or x-vector), install `onnxruntime-node` and pass `onnxModelPath` (or a custom `SpeakerEmbedder`).  For provider mode, enable diarization on your STT provider (e.g. `providerOptions.diarize: true` on the Deepgram STT pack).

## Configuration

```json
{
  "voice": {
    "diarization": "local"
  }
}
```

To use provider-delegated diarization:

```json
{
  "voice": {
    "diarization": "provider",
    "stt": "deepgram",
    "providerOptions": { "diarize": true }
  }
}
```

Direct use:

```ts
const session = engine.startSession({
  backend: 'local',          // or 'provider'
  similarityThreshold: 0.7,  // local: minimum cosine similarity to reuse a speaker
  expectedSpeakers: 2,       // local: cap speaker count via live agglomerative merging
  mergeThreshold: 0.85,      // local: cosine similarity threshold for live centroid merges
  chunkSizeMs: 1500,         // local: analysis window
  overlapMs: 500,            // local: overlap between windows
  sampleRate: 16000,         // local: frames are not resampled
  onnxModelPath: '/path/to/ecapa-tdnn.onnx', // optional: ONNX speaker-embedding model
});
```

An overlap that is not shorter than the chunk, or a non-positive `expectedSpeakers`, makes `startSession` throw a `RangeError`.

### Speaker enrollment (optional, local mode)

Pre-register known speakers so the engine can label them by name instead of `Speaker_N`.  The call is synchronous and returns nothing:

```ts
session.enrollSpeaker('Alice', aliceVoiceprint);
session.enrollSpeaker('Bob', bobVoiceprint);
```

A voiceprint is a `Float32Array` in the active local embedder's feature space (16 numbers from `LocalDiarizationBackend.extractSimpleEmbedding()`, or the embedding output of the configured ONNX model).  Enrolling overwrites any centroid with the same name; the next chunk that matches it is averaged into it.  Provider mode, and a closed session, ignore the call.

## Events

| Event                 | Payload              | When                                                                                         |
|-----------------------|----------------------|----------------------------------------------------------------------------------------------|
| `speaker_identified`  | `SpeakerIdentified`  | Local mode only: once per non-silent audio chunk, with that chunk's label and match confidence (`0.7` for a new speaker, cosine similarity clamped to `[0, 1]` for a matched or force-merged speaker). |
| `segment_ready`       | `DiarizedSegment`    | Synchronously, once from `labelTranscript()` or once per separated turn from `labelTranscriptSegments()`. |
| `speakers_merged`     | `SpeakersMerged`     | Local mode only: when live clustering or `session.mergeClusters()` collapses drifted centroids into canonical IDs (`merges: Record<oldId, canonicalId>`). |
| `error`               | `Error`              | When local embedding extraction (built-in, ONNX, or custom), dimension checks, or backend processing fail (emitted to attached `error` listeners without crashing the async queue). |
| `close`               | —                    | Once, from `close()`, after the speaker cache is cleared and embedder disposal is initiated. |

With the default 1.5 s chunk and 0.5 s overlap, a local session analyses its first chunk after 1.5 s of audio and a new chunk every second after that.

## Local backend feature extraction & ONNX models

By default, `LocalDiarizationBackend.extractSimpleEmbedding()` runs DC-removed, Hann-windowed radix-2 FFT frames (512 samples with 50% hop, or `max(64, nextPowerOfTwo(n))` for chunks shorter than 512 samples) plus first-peak autocorrelation pitch estimation to produce a 16-dimensional vector:

- Dimensions `0–7`: 8 log-spaced frequency-band energies (80 Hz–8 kHz, L2-normalised per frame) covering vocal pitch, formants F1–F3, and sibilance
- Dimension `8`: normalised spectral centroid
- Dimension `9`: normalised 85% spectral rolloff
- Dimension `10`: normalised spectral bandwidth
- Dimension `11`: spectral flatness
- Dimension `12`: vocal pitch proxy (70–400 Hz autocorrelation peak, normalised to `[0, 1]`)
- Dimension `13`: mean zero-crossing rate
- Dimension `14`: mean RMS energy
- Dimension `15`: mean frame-to-frame spectral flux

For production multi-speaker accuracy in noisy environments, pass `onnxModelPath` (loaded lazily via `OnnxSpeakerEmbedder` and optional peer `onnxruntime-node`) or a custom `SpeakerEmbedder`.  Silent or pure-DC chunks produce no `speaker_identified` event and never create or merge centroids.  Async embedders process chunks in arrival order and discard late completions if `close()` is called mid-flight.  `OnnxSpeakerEmbedder.dispose()` drains active inference before releasing the native session; callers that need to await native cleanup can `await embedder.dispose()`.

## Provider backend & overlapping speech

- `labelTranscript(event)` selects the majority word-level speaker label and returns a single `DiarizedSegment | null`.
- `labelTranscriptSegments(event)` separates sequential speaker turns into distinct chronological segments and separates overlapping cross-talk into coherent per-speaker segments flagged with `overlapping: true`.  Word times are read in seconds.  Returns `[]` when no word carries a speaker label.

## Live clustering

Setting `expectedSpeakers` or `mergeThreshold` (or `enableAutoMerge: true`) runs `ClusteringStrategy` automatically after each local chunk, applying weighted centroid merges to the cache, updating the active speaker label, and emitting `speakers_merged`.  Hosts can also invoke `session.mergeClusters(expectedSpeakers?)` on demand or inspect a snapshot via `session.centroids`.

## Speaker vectors and `close()`

Speaker vectors exist only in process memory, in the session's speaker cache; the pack writes them nowhere and sends them nowhere.  `close()` stops processing, discards buffered audio, clears every centroid and every enrolled vector, disposes any ONNX/custom embedder, emits `close`, and removes all listeners.  A second `close()` does nothing.

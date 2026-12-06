---
name: diarization
description: Speaker diarization — labels who is speaking in a voice session, from STT provider labels or an experimental local backend
category: voice
---

# Diarization Extension Pack

Speaker diarization for the AgentOS voice pipeline.  Two backends:

1. **Provider** — reads the word-level speaker labels an STT provider returns (e.g. Deepgram with `diarize: true`) and gives each transcript event the label most of its words carry.  The pack processes no audio in this mode.  Use it for real conversations.
2. **Local (experimental)** — computes a 16-number vector per audio chunk from time-domain statistics and matches it to running per-speaker averages by cosine similarity, fully offline.  The vector follows loudness and waveform shape over time rather than voice, so it does not reliably tell two people apart.

## Setup

No API key required for local mode.  For provider mode, enable diarization on your STT provider (e.g. `providerOptions.diarize: true` on the Deepgram STT pack).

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
  chunkSizeMs: 1500,         // local: analysis window
  overlapMs: 500,            // local: overlap between windows
  sampleRate: 16000,         // local: frames are not resampled
});
```

`expectedSpeakers` is accepted by the config type but `startSession` does not read it.  An overlap that is not shorter than the chunk makes `startSession` throw a `RangeError`.

### Speaker enrollment (optional, local mode)

Pre-register known speakers so the engine can label them by name instead of `Speaker_N`.  The call is synchronous and returns nothing:

```ts
session.enrollSpeaker('Alice', aliceVoiceprint);
session.enrollSpeaker('Bob', bobVoiceprint);
```

A voiceprint is a `Float32Array` of 16 numbers in the local backend's feature space, such as `LocalDiarizationBackend.extractSimpleEmbedding()` returns for a recording of that speaker.  Enrolling overwrites any centroid with the same name; the next chunk that matches it is averaged into it.  Provider mode, and a closed session, ignore the call.

## Events

| Event                 | Payload              | When                                                                                         |
|-----------------------|----------------------|----------------------------------------------------------------------------------------------|
| `speaker_identified`  | `SpeakerIdentified`  | Local mode only: once per audio chunk, silent chunks included, with that chunk's label, whether or not it changed.  Confidence is a fixed 0.7. |
| `segment_ready`       | `DiarizedSegment`    | Synchronously, each time `labelTranscript()` returns a segment                               |
| `close`               | —                    | Once, from `close()`, after the speaker cache is cleared                                     |

The session emits no `error` event.

With the default 1.5 s chunk and 0.5 s overlap, a local session analyses its first chunk after 1.5 s of audio and a new chunk every second after that.

## Local backend feature extraction

`LocalDiarizationBackend.extractSimpleEmbedding()` splits each chunk's samples into four equal time slices, in sample order (about 375 ms each for a 1.5 s chunk).  These are slices of time, not frequency bands: no FFT or filter is applied.  For each slice it writes four numbers, so dimensions 0–3 describe the first slice, 4–7 the second, 8–11 the third and 12–15 the last:

- RMS energy of the slice
- Energy position: the amplitude-weighted mean sample index within the slice, divided by the slice length (0 to 1)
- Zero-crossing rate
- Mean absolute difference between consecutive samples

Each chunk goes to the closest stored speaker whose cosine similarity reaches `similarityThreshold`, and that speaker's running average is updated; otherwise a new `Speaker_N` is created.  The number of speakers has no upper bound.  In local mode, `labelTranscript()` stamps the most recently identified speaker on the text.

## Provider backend

`labelTranscript()` counts the labelled words of a transcript event and gives the whole event to the label with the most words.  When several people speak inside one event, every word goes to that one label: overlapping speech is not separated.  Word times are read in seconds.  It returns `null` when no word carries a label.

## Speaker vectors and `close()`

Speaker vectors exist only in process memory, in the session's speaker cache; the pack writes them nowhere and sends them nowhere.  `close()` stops processing, discards buffered audio, clears every centroid and every enrolled vector, emits `close` and removes all listeners.  A second `close()` does nothing.

## Clustering

`ClusteringStrategy` is exported for hosts to call themselves; no session invokes it.  `mergeClusters(centroids, expectedSpeakers?)` repeatedly merges the closest pair of centroids while their cosine similarity is at least `mergeThreshold` (default 0.85), or while the count exceeds `expectedSpeakers`, and returns a map from each merged label to the label it was merged into.

## Not built

- A trained speaker-embedding model (x-vector or similar).  `onnxruntime-node` is listed as an optional peer dependency, but no code in the pack loads it.
- Centroid merging during a session.
- An `error` event.
- Separation of overlapping speech.

---
name: streaming-tts-openai
description: Streaming text-to-speech via OpenAI's Realtime API with adaptive sentence chunking
category: voice
---

# OpenAI Streaming TTS

Low-latency streaming text-to-speech through OpenAI's Realtime API, on `gpt-realtime-2.1-mini`. Buffers
incoming LLM tokens into natural sentence chunks and speaks each as one reply, enabling audio playback to
begin within the first sentence rather than waiting for full LLM output.

## Setup

Set `OPENAI_API_KEY` in your environment or agent secrets store.

## Features

- Adaptive sentence chunking: emits audio after each `.`, `?`, `!`, or `;` boundary
- Fallback flush timer (default 2 000 ms) for fragments without punctuation
- Sequential synthesis: each sentence is spoken after its predecessor finishes, so audio stays in input order
- Audio as raw 24 kHz 16-bit mono PCM frames, emitted as they arrive
- Each reply's own transcript and a verdict on whether it matches the text (`reply_transcript`): the Realtime
  API promises no word-for-word reading
- Realtime voices: alloy, ash, ballad, coral, echo, sage, shimmer, verse, marin (default), cedar. The
  speech-endpoint voices nova, onyx and fable read as marin, cedar and ballad; any other id reads as marin
- `cancel` and `close` end the session's socket

## The models OpenAI removes

OpenAI removes `tts-1`, `tts-1-hd`, `gpt-4o-mini-tts` and its dated snapshots from `/v1/audio/speech` on
6 January 2027 (https://developers.openai.com/api/docs/deprecations). A provider that names one of them keeps
that endpoint, with its formats (opus, mp3, aac, flac, wav, pcm), until that day; from that day `startSession`
fails with an error that names the replacement, and a session opened earlier emits that `error` for each
sentence in place of a request. With no model named, nothing needs to change.

OpenAI prices Realtime speech by audio token: https://developers.openai.com/api/docs/pricing

## Configuration

In `agent.config.json`:

```json
{
  "voice": {
    "tts": "openai"
  }
}
```

Provider-specific options via `providerOptions`:

```json
{
  "voice": {
    "tts": "openai",
    "providerOptions": {
      "voice": "marin",
      "maxBufferMs": 2000
    }
  }
}
```

A `format` other than `pcm` is not sent on the Realtime API: the session's `settings.notSent` names it, and
every chunk says `pcm`.

## Events

| Event                | Payload                         | Description                                           |
|----------------------|---------------------------------|-------------------------------------------------------|
| `utterance_start`    | `{ text: string }`              | Sentence chunk dispatched for synthesis               |
| `audio`              | `EncodedAudioChunk`             | Core audio event; one frame of raw PCM                |
| `audio_chunk`        | `EncodedAudioChunk`             | The same frame, for legacy subscribers                |
| `reply_transcript`   | `{ text, transcript, verdict }` | The model's transcript of a sentence, and its match   |
| `utterance_complete` | `{ text, durationMs }`          | Synthesis complete for a sentence chunk               |
| `flush_complete`     | (none)                          | Flushed batch synthesized without an error            |
| `cancelled`          | `{ remaining: string }`         | Session was cancelled; remaining text not rendered    |
| `warning`            | `Error`                         | A reply ended before all of its text was spoken       |
| `error`              | `Error`                         | A reply failed, or the socket was lost                |
| `close`              | —                               | Session fully terminated                              |

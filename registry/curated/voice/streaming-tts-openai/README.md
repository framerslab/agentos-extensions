# OpenAI streaming speech synthesis

This pack gives an agent a speech synthesis provider that splits text tokens into sentence chunks and speaks each through OpenAI's Realtime API, over the `OpenAIRealtimeTTS` provider of `@framers/agentos`.

## Installation

```bash
npm install @framers/agentos-ext-streaming-tts-openai
```

Peer dependency: `@framers/agentos` (`>=0.23.1`), the first release whose `OpenAIRealtimeTTS` has the reply transcript and the socket factory this pack uses.

## Usage

```ts
import { AgentOS } from '@framers/agentos';

const agentos = await AgentOS.create({
  extensionManifest: {
    packs: [
      {
        package: '@framers/agentos-ext-streaming-tts-openai',
        options: { voice: 'marin' },
      },
    ],
  },
  extensionSecrets: {
    OPENAI_API_KEY: process.env.OPENAI_API_KEY!,
  },
});
```

## Which model speaks, and where

The model picks the transport.

| `model` | Transport | Served until |
| --- | --- | --- |
| Not set | Realtime API, on `gpt-realtime-2.1-mini` | |
| A Realtime model, such as `gpt-realtime-2.1` | Realtime API | |
| `tts-1`, `tts-1-hd`, `gpt-4o-mini-tts`, `gpt-4o-mini-tts-2025-03-20`, `gpt-4o-mini-tts-2025-12-15` | Speech endpoint, `/v1/audio/speech` | 6 January 2027 |
| Any other id, such as the model of a compatible server | Speech endpoint, `/v1/audio/speech` | |

OpenAI removes `tts-1`, `tts-1-hd`, `gpt-4o-mini-tts` and its two dated snapshots on 6 January 2027 ([OpenAI's deprecations page](https://developers.openai.com/api/docs/deprecations)). The replacement it names, `gpt-realtime-2.1-mini`, is not served on `/v1/audio/speech`: it speaks through the Realtime API alone. So with no model named this pack speaks there. A provider that names one of the five models keeps the speech endpoint until that day. From 00:00 UTC on 6 January 2027, `startSession()` rejects with an error that names the model, the day, OpenAI's notice and the replacement, and sends nothing. The day is read again before each request, so a session opened earlier emits that `error` for every sentence it is asked for from that hour on, and posts nothing for it. To move before then, remove the `model` setting. The day is OpenAI's: with `baseUrl` set to a server of your own, any host but `api.openai.com` and its regional hosts, the session posts there on any day.

OpenAI prices Realtime speech by audio token, not by character: see [OpenAI's pricing page](https://developers.openai.com/api/docs/pricing).

## What the Realtime API takes

| Setting | On the Realtime API |
| --- | --- |
| `voice` | `alloy`, `ash`, `ballad`, `coral`, `echo`, `sage`, `shimmer`, `verse`, `marin` (default) or `cedar` ([OpenAI's voice list](https://developers.openai.com/api/docs/guides/realtime-conversations#voice-options)). The Realtime API lacks three voices of the speech endpoint, which read as stand-ins: `nova` as `marin`, `onyx` as `cedar`, `fable` as `ballad`. Any other id reads as `marin`. |
| `format` | Raw 24 kHz 16-bit mono PCM, and nothing else. Any other format is not sent, and every chunk says `format: 'pcm'`. |
| `maxBufferMs` | The sentence timer, as on the speech endpoint. |
| `baseUrl` | The session opens at `{baseUrl}/v1/realtime`, with `ws` or `wss` for the scheme. |
| Session `language` | Read by the transcript check, so numbers written in words compare with digits. |

A session says what it did: `session.settings` holds `{ model, voice, format: 'pcm', sampleRate: 24000, notSent }`, where `voice` is the voice that speaks and `notSent` names `voice` when a stand-in speaks and `format` when a format other than `pcm` was named. The provider also writes one console line for each, once.

## The reading is the model's

The Realtime API has no mode that speaks text exactly as given. The model reads a sentence because the reply's instructions tell it to, and OpenAI's notice says the generated speech may not match the text word for word. Each sentence's reply ends with a `reply_transcript` event:

```ts
session.on('reply_transcript', ({ text, transcript, verdict }) => {
  // text: the sentence asked for. transcript: the model's own transcript of its audio.
  // verdict.match: the two have the same words. verdict.ratio: the share of words they hold in common, in order, 0 to 1.
  if (!verdict.match) console.warn(`asked for "${text}", heard "${transcript}"`);
});
```

The transcript comes after the reply's audio, so it reports a reading and does not stop one, however few words the two share: the sentence has been played by then, and "5:30" read as "five thirty" shares none of its words. A host that must not play a wrong sentence holds each sentence's audio until its `reply_transcript`. A sentence whose `utterance_complete` comes with no `reply_transcript` before it could not be checked.

## Configuration

Session `providerOptions` override `model`, `voice`, `format` and `maxBufferMs`. The base URL remains a provider setting.

| Option | Secret id | Environment variable | Required | Default |
| --- | --- | --- | --- | --- |
| `apiKey` (provider config; options spread also accepts it at runtime) | `OPENAI_API_KEY` | None | Yes, provider interface | Empty string in pack factory |
| `baseUrl` | None | None | No | `https://api.openai.com` |
| `model` | None | None | No | `'gpt-realtime-2.1-mini'`, on the Realtime API |
| `voice` | None | None | No | `'marin'` on the Realtime API, `'nova'` on the speech endpoint |
| `format` | None | None | No | `'pcm'` on the Realtime API, `'opus'` on the speech endpoint |
| `maxBufferMs` | None | None | No | `2000` milliseconds |
| `now` | None | None | No | `Date.now`: the clock the shutdown day is read against |
| `socketFactory` | None | None | No | None: a function that returns the connecting socket for the Realtime API and carries its own authentication |

## Notes

The pack registers an enabled `streaming-tts-provider` with provider id `openai-streaming-tts`. `createOpenAIStreamingTTS` also creates a standalone provider from an API key and optional settings.

Sentence boundaries require punctuation followed by whitespace. The inactivity timer resets on each token push and emits text up to the last space, retaining the final word. `flush` emits remaining text and waits for pending synthesis. Flushes that wait on the same sentences share one outcome, so none of them reports completion for a failed batch.

The factory uses an empty key when the secret is absent, unless the runtime options spread overrides `apiKey`. It does not validate credentials or read environment variables.

### On the Realtime API

`startSession()` opens one WebSocket and resolves when OpenAI has taken the session. It rejects when the upgrade or the session is refused, when the socket closes first, and after ten seconds without an answer.

Each sentence is one reply, asked for when its predecessor has ended, with `conversation: 'none'` and no input, so a reply adds nothing to a conversation and the next has no context to answer from. Audio frames are emitted as they arrive, in order: a sentence has as many `audio` events as OpenAI sent frames. `utterance_complete` carries the sentence's length in milliseconds, measured from its samples.

A reply that fails, a request OpenAI refuses, a reply that ends with no audio and a reply with no frame for thirty seconds each emit `error`; later sentences are spoken, and the batch reports no `flush_complete`. A reply OpenAI ends before all of its text was spoken emits `warning`, or one console line with nothing listening, and its `reply_transcript` says what was said. A socket lost during a reply emits `error`, then `close`.

`cancel` ends the session and its socket and reports the buffered text. `close` ends both and emits `close`.

### On the speech endpoint

Each sentence starts an HTTP POST to `/v1/audio/speech` after its predecessor finishes. The response is read completely before the core and legacy audio events emit. Requests and audio remain in input order.

Raw PCM duration comes from sample bytes; compressed duration remains a word-count estimate.

`cancel` aborts requests and reports buffered text. `close` cancels the timer, aborts requests and emits `close`. Request errors emit `error`, as does a WAV response that is not a well-formed PCM16 mono container; abort errors are suppressed. No HTTP timeout is set, and the generic session `language` is not forwarded.

## Core event compatibility

Core consumers receive `audio` in sentence order and `flush_complete` after a synthesis batch drained without an error. The legacy `audio_chunk`, `utterance_start` and `utterance_complete` events remain available. Subscribe to either audio name, not both. Sentences are synthesized one at a time, so a faster second sentence cannot overtake the first. Cancellation stops admitted work and drops queued sentences.

When delivering an event throws, because no `error` listener is attached or a listener throws, later sentences are synthesized and the next `flush` rejects with that exception. On the Realtime API no other flush waiting on that batch reports `flush_complete`, and a flush on a session whose socket was lost rejects with the exception kept from it.

Core audio accepts PCM, MP3 and Opus. A Realtime session emits raw PCM. On the speech endpoint, WAV is explicitly declared as PCM in a WAV container, and AAC and FLAC remain available to legacy subscribers and are refused before synthesis when a core audio listener is present. Completion reports synthesis, not audible playback. This event-only adapter has no awaited playback sink and does not claim hosted conformance.

## License

Apache-2.0

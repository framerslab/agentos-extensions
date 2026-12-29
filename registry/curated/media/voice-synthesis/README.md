# Voice Synthesis Extension for AgentOS

Voice input and output tools for AgentOS:

- `text_to_speech` through Deepgram, OpenAI's Realtime API, ElevenLabs, or a server that speaks OpenAI's speech API
- `speech_to_text` through OpenAI Whisper, Deepgram, or a Whisper-compatible local server

## Installation

```bash
npm install @framers/agentos-ext-voice-synthesis
```

Peer dependency: `@framers/agentos` (`>=0.23.1`), the first release whose `OpenAIRealtimeTTS` has the reply transcript and the socket factory `text_to_speech` uses.

## Configuration

Set environment variables, or pass the options to the pack.

| Environment variable | Pack option | What it sets |
|---|---|---|
| `DEEPGRAM_API_KEY` | `deepgramApiKey` (secret `deepgram.apiKey`) | Deepgram, for both tools |
| `OPENAI_API_KEY` | `openaiApiKey` (secret `openai.apiKey`) | OpenAI, for both tools |
| `ELEVENLABS_API_KEY` | `elevenLabsApiKey` (secret `elevenlabs.apiKey`) | ElevenLabs speech |
| `DEEPGRAM_BASE_URL`, `OPENAI_BASE_URL` | `deepgramBaseUrl`, `openaiBaseUrl`, `elevenLabsBaseUrl` | An API base, such as a proxy. Defaults: `https://api.deepgram.com/v1`, `https://api.openai.com/v1`, `https://api.elevenlabs.io/v1`. OpenAI's Realtime session opens at `{openaiBaseUrl}/realtime`, with `ws` or `wss` for the scheme |
| | `compatibleBaseUrl`, `compatibleApiKey` | The API base of an OpenAI-compatible speech server, such as `http://localhost:8880/v1`, and its key if it wants one |
| `OLLAMA_BASE_URL` | `ollamaBaseUrl` | The old option for that server, a server root such as `http://localhost:11434`: requests go to `/v1/audio/speech` under it |
| `TTS_PROVIDER` | `defaultProvider` | `auto`, `deepgram`, `openai`, `elevenlabs` or `openai-compatible` (`ollama` is its old name) |
| `AGENTOS_AUDIO_DIR` | `audioDir` | Where speech is saved |
| | `saveAudio` | The host's own saver |
| | `maxAudioBytes`, `requestTimeoutMs` | The limits of one speech request: 128 MiB and five minutes |
| | `openaiRealtimeSocket` | A function that returns the connecting socket for OpenAI's Realtime API and carries its own authentication, in place of the socket opened with the key |
| | `now` | The clock the shutdown day of an OpenAI speech-endpoint model is read against. Default `Date.now` |
| `WHISPER_LOCAL_BASE_URL` | `whisperLocalBaseUrl` | A local OpenAI-compatible transcription server |
| `STT_PROVIDER` | `defaultSttProvider` | `auto`, `openai`, `deepgram` or `whisper-local` |

## Tool: text_to_speech

Makes an audio file of the text and returns its URL. The audio itself is never in the output: AgentOS gives a tool's output to the model as text, and base64 audio there is hundreds of kilobytes in the next request.

**Input:**
- `text` (string, required): the text to speak. Text longer than the provider takes is refused, not cut: OpenAI 4,096 characters, Deepgram 2,000, ElevenLabs 5,000 (`eleven_v3`), 10,000 (`eleven_multilingual_v2`), 30,000 (`eleven_flash_v2`) or 40,000 (`eleven_flash_v2_5`).
- `provider` (string): `auto` (default), `deepgram`, `openai`, `elevenlabs` or `openai-compatible`.
- `voice` (string): OpenAI: `alloy`, `ash`, `ballad`, `coral`, `echo`, `sage`, `shimmer`, `verse`, `marin` (default) or `cedar`; `nova`, `onyx` and `fable` read as `marin`, `cedar` and `ballad`, and any other id as `marin` (see [OpenAI speaks through its Realtime API](#openai-speaks-through-its-realtime-api)). ElevenLabs: `rachel` (default), `domi`, `bella`, `antoni`, `josh`, `arnold`, `adam`, `sam`, or a voice id. Deepgram: an Aura model id such as `aura-2-thalia-en` (default), or a voice name such as `thalia`, which becomes `aura-2-thalia-en`.
- `model` (string): Deepgram: an Aura model. OpenAI: `gpt-realtime-2.1-mini` (default) or another Realtime model; `tts-1`, `tts-1-hd` and `gpt-4o-mini-tts` only until OpenAI removes them on 6 January 2027. ElevenLabs: `eleven_multilingual_v2` (default), `eleven_v3`, `eleven_flash_v2_5`, `eleven_flash_v2`. `eleven_v4` and `eleven_v4_turbo` are refused: ElevenLabs serves them through its Text to Dialogue API.
- `format` (string): `mp3` (default), `opus`, `aac`, `flac` or `wav`. ElevenLabs makes no `aac` or `flac`. OpenAI through its Realtime API makes `wav` alone.
- `speed` (number): OpenAI 0.25 to 4, Deepgram 0.7 to 1.5, ElevenLabs 0.7 to 1.2. OpenAI's Realtime API has no speed: there the value is checked against the range and not sent.
- `stability`, `similarity_boost` (numbers, 0 to 1): ElevenLabs only.
- `instructions` (string): how to speak, for a speech-endpoint model that takes it: OpenAI's `gpt-4o-mini-tts`, or a compatible server. Not sent on OpenAI's Realtime API.

A setting the provider used does not take is not sent, and the output names it in `notSent`. For Deepgram the voice is the model, so a `model` given beside another `voice` is the one that speaks, and `voice` is named there. On OpenAI's Realtime API, `voice` is named there when a stand-in speaks, `format` when a format other than `wav` was asked, and `speed` and `instructions` whenever they are given.

**Output:** `audioUrl`, `bytes`, `contentType`, `format`, `provider`, `model`, `voice`, `characters` (the length of the text), `durationEstimateMs` (at 150 words a minute; on OpenAI's Realtime API the clip's own length), and `notSent` when a setting was not sent. On OpenAI's Realtime API also `transcript`, `verdict` and, for a partial match, `partialMatch` (below).

### OpenAI speaks through its Realtime API

With no model named, OpenAI speaks on `gpt-realtime-2.1-mini` through its Realtime API: one session of the `OpenAIRealtimeTTS` provider of `@framers/agentos` a call, one reply, every audio frame gathered in order, and the session closed whatever the outcome.

- **Why.** OpenAI removes `tts-1`, `tts-1-hd`, `gpt-4o-mini-tts` and its two dated snapshots on 6 January 2027 ([OpenAI's deprecations page](https://developers.openai.com/api/docs/deprecations)). The replacement it names, `gpt-realtime-2.1-mini`, is not served on `/v1/audio/speech`: it speaks through the Realtime API alone.
- **A model of the speech endpoint, named.** A call that names one of those five models posts to `/v1/audio/speech` as before, until that day. From 00:00 UTC on 6 January 2027 the call fails with an error that names the model, the day, OpenAI's notice and the replacement, and nothing is sent. The day is OpenAI's: with `openaiBaseUrl` (or `OPENAI_BASE_URL`) set to a server of your own, any host but `api.openai.com` and its regional hosts, the call goes to that server on any day.
- **The format is WAV.** A Realtime session makes 24 kHz mono 16-bit PCM. The tool saves it as a WAV file, a 44-byte RIFF header and the samples, and the output says `format: 'wav'` and `contentType: 'audio/wav'`, whatever `format` asked for.
- **The voices.** `alloy`, `ash`, `ballad`, `coral`, `echo`, `sage`, `shimmer`, `verse`, `marin` (default) and `cedar` ([OpenAI's voice list](https://developers.openai.com/api/docs/guides/realtime-conversations#voice-options)). The Realtime API lacks three voices of the speech endpoint, which read as stand-ins: `nova` as `marin`, `onyx` as `cedar`, `fable` as `ballad`. Any other id reads as `marin`. The output's `voice` is the voice that spoke.
- **The reading is the model's.** The Realtime API has no mode that speaks text exactly as given: the model reads it because the reply's instructions say so, and OpenAI's notice says the generated speech may not match the text word for word. So the output carries `transcript`, the model's own transcript of its audio, and `verdict`: `match`, whether its words equal the text's, and `ratio`, the share of words the two hold in common, in order, from 0 to 1. Case and punctuation do not count. The comparison is given no language, so a number the text writes in digits and the transcript writes in words counts as a difference.
  - A transcript that matches: the audio is returned.
  - A transcript that holds at least half of the text's words but not all: the audio is returned, with `partialMatch: true`.
  - A text and a transcript of more than a thousand words each that differ near both ends: the comparison counts their shared start and end alone. With `@framers/agentos` 0.27.0 or later the verdict then carries `ratioIsFloor: true`, its `ratio` is the least the two share, and the audio is returned with `partialMatch: true`. An earlier `@framers/agentos` sets no mark, and a ratio under half fails the call.
  - A transcript that holds under half, no transcript, no audio or a failed reply: the call fails, says which, and saves nothing. The error of a reply that read under half gives the share of words it read, and never the transcript.
- **The price.** OpenAI prices Realtime speech by audio token, not by character: see [OpenAI's pricing page](https://developers.openai.com/api/docs/pricing).

The `openai-compatible` provider is a server the host runs. Its requests never reach OpenAI, so it keeps its speech endpoint and its own model name, `tts-1` unless another is given.

### Which provider runs

A provider that is named runs, or the call fails and says which key it needs: no other provider is tried in its place. With `auto`:

1. a voice that belongs to one provider picks it: an OpenAI voice name, an ElevenLabs name above, a Deepgram model id (`aura-...`);
2. otherwise the first with a key: Deepgram, OpenAI, ElevenLabs.

`openai-compatible` runs only when it is named, or set as `defaultProvider`. Ollama serves no speech endpoint; the option that carries its name stays for servers set up through it.

### Where the audio goes

By default the audio is saved as a new file, and `audioUrl` is its `file:` URL. The directory is `audioDir`, else `AGENTOS_AUDIO_DIR`, else `agentos-audio-<uid>` in the temp directory (on Windows, `AppData\Local\Temp\agentos-audio` in the user's profile). Each caller (`userContext.userId`) has a subdirectory of its own. The pack deletes nothing: the host clears the directory, and the operating system clears the default one.

- The directory, and each caller's directory in it, must belong to the service's user with no one else able to write it. Every directory above it must belong to that user or to root and be writable by no one else, unless it is sticky, as `/tmp` is: a user who could rename an entry in one of them could swap the tree between a check and the write, and receive another caller's speech. All of this is made and checked before the provider is called, so a directory that is refused costs no synthesis; the error names the directory, its owner and its mode.
- In Kubernetes, a disk-backed `emptyDir` is 0777 without the sticky bit, and a volume under a pod `fsGroup` is group-writable, so an audio directory anywhere inside one is refused. Make the mount sticky (`chmod 1777` in an init container, or `emptyDir.mode: 01777` on a cluster with the alpha `EmptyDirVolumeMode` feature gate, Kubernetes 1.37 and later), give it to the service's user, or pass `saveAudio`.
- On Windows, Node reads no ACLs: only the directories' kind is checked, and an `audioDir` you set must be private by its ACL.
- A `file:` URL names a file on the machine that ran the tool. A host whose clients are elsewhere passes `saveAudio`: a function that gets `{ bytes, contentType, tool, context }`, stores the audio, and returns the http(s) URL its clients load, at most 2,048 characters. With it, nothing is written to disk.

### Limits and errors

One request has five minutes (`requestTimeoutMs`) and may answer with at most 128 MiB (`maxAudioBytes`); both must be positive whole numbers. An OpenAI Realtime session has the same five minutes for its opening and its reply together, however many keys of a list it tries, and the same limit on the file it makes. An answer that does not start as the format asked for, such as an error page sent with status 200, is refused and not saved. A provider's error comes back with its status and the first 300 characters of its body, with any configured key replaced by `[redacted]`. The error of an OpenAI Realtime session comes back in at most 800 characters, with keys replaced the same way; when `openaiApiKey` holds several keys separated by commas, which a Realtime session tries in turn, each of them is replaced.

The saved file is for the host to play or serve, and `speech_to_text` takes its `file:` URL as `audioUrl` for the caller it was saved for (below).

## Tool: speech_to_text

**Providers:**
- `openai` — hosted Whisper via `OPENAI_API_KEY`
- `deepgram` — hosted Deepgram STT via `DEEPGRAM_API_KEY`
- `whisper-local` — local OpenAI-compatible transcription endpoint via `WHISPER_LOCAL_BASE_URL`
- `auto` — prefers OpenAI, then Deepgram, then explicitly configured local STT

**Input:**
- `audioBase64` (string) — Base64 audio payload, optionally as a `data:` URL
- `audioUrl` (string) — The http(s) URL of audio on a public host, at most 25 MiB. It is read through AgentOS's `guardedFetch` (in `@framers/agentos` from 0.13.44, which the pack's peer range is above): every address the host resolves to must be public, each redirect is checked the same way, only ports 80 and 443 are read, and the read stops at 30 seconds. Addresses on this machine or a private network are refused, with one message whether the host is refused or does not resolve. The server must answer with an audio or video type the tool lists (among them `audio/mpeg`, `audio/mp4`, `audio/wav`, `audio/webm`, `audio/ogg`, `application/ogg`, `audio/flac`, `audio/aac`, `audio/x-aac`, `audio/aiff`, `video/mp4`, `video/mpeg`, `video/webm`, `video/quicktime`) or with `application/octet-stream`; whether the provider reads the format is the provider's answer. With an AgentOS that has no `guardedFetch` an http(s) `audioUrl` is refused; `audioBase64` still works.
  `audioUrl` may also be the `file:` URL of audio `text_to_speech` saved, for the caller it was saved for (`userContext.userId`), read from the same `audioDir`. The file must have the saver's name and sit in that caller's subdirectory, private to the service's user, under directories no other user can change. It must be a regular file with one link, at most 25 MiB, whose bytes are still the format its name says. It is opened once, without following a link. Any other `file:` URL is refused with one message, which does not say which files exist; other local files are never read. These are the image packs' rules for their saved images.
- `provider` (string, optional) — `auto`, `openai`, `deepgram`, or `whisper-local`
- `mimeType` (string, optional) — For example `audio/wav`
- `fileName` (string, optional) — File name sent to the provider
- `format` (string, optional) — Audio format hint such as `wav`, `mp3`, `m4a`, `webm`
- `language` (string, optional) — ISO language hint
- `prompt` (string, optional) — Context prompt to bias transcription
- `model` (string, optional) — Provider model override such as `whisper-1`, `nova-2`, or `base`
- `temperature` (number, optional) — Whisper temperature override
- `responseFormat` (string, optional) — `json`, `text`, `srt`, `verbose_json`, or `vtt`
- `diarize` (boolean, optional) — Enable speaker diarization where supported
- `utterances` (boolean, optional) — Request utterance segmentation where supported
- `smartFormat` (boolean, optional) — Enable provider-side formatting where supported
- `detectLanguage` (boolean, optional) — Enable provider-side language detection where supported

**Output:** Transcribed text, provider/model metadata, language, optional confidence, duration, and optional segments.

`whisper-local` targets OpenAI-compatible local transcription servers. That
keeps the tool contract stable even when you swap between hosted Whisper,
Deepgram, and local runtimes behind the same API shape.

## License

Apache-2.0 - Frame.dev

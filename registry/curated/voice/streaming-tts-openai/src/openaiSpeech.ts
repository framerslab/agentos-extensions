// @ts-nocheck
/**
 * @file openaiSpeech.ts
 * @description Which of OpenAI's two speech transports a model speaks on, the day OpenAI removes the models of its
 * speech endpoint, and the voices of the Realtime API.
 *
 * OpenAI's replacement for the speech-endpoint models, `gpt-realtime-2.1-mini`, is not served on `/v1/audio/speech`:
 * it speaks through the Realtime API alone. So the provider speaks there unless a model of the endpoint is named.
 *
 * @module streaming-tts-openai/openaiSpeech
 */

/** The model that speaks when none is named. */
export const DEFAULT_REALTIME_MODEL = 'gpt-realtime-2.1-mini';

/**
 * OpenAI's shutdown of the models `/v1/audio/speech` serves, as its deprecations page lists it (read on 24 December
 * 2026). The page gives a day and no hour, so the start of that day in UTC is the cutoff.
 */
export const SPEECH_ENDPOINT_SHUTDOWN = Object.freeze({
  /** The model ids the notice names. */
  models: Object.freeze(['tts-1', 'tts-1-hd', 'gpt-4o-mini-tts', 'gpt-4o-mini-tts-2025-03-20', 'gpt-4o-mini-tts-2025-12-15']),
  /** The first instant the endpoint refuses them. */
  at: '2027-01-06T00:00:00Z',
  /** That day, as an error names it. */
  day: '6 January 2027',
  /** The replacement the notice names, a Realtime model. */
  replacement: DEFAULT_REALTIME_MODEL,
  /** The notice. */
  source: 'https://developers.openai.com/api/docs/deprecations',
});

/**
 * Whether a model is one OpenAI removes from the speech endpoint on the shutdown day.
 *
 * @param model - A model id.
 * @returns True for an id the notice names.
 */
export function isEndingSpeechModel(model: string): boolean {
  return SPEECH_ENDPOINT_SHUTDOWN.models.includes(model);
}

/**
 * The transport a model speaks on: the Realtime API when none is named or the id names a Realtime model, the speech
 * endpoint for any other id (a model OpenAI removes, until the shutdown day, or the model of a compatible server).
 *
 * @param model - The model named, if any.
 * @returns `'realtime'` or `'speech-endpoint'`.
 */
export function speechTransport(model: string | undefined): 'realtime' | 'speech-endpoint' {
  return !model || /realtime/i.test(model) ? 'realtime' : 'speech-endpoint';
}

/**
 * Whether an API root is OpenAI's own: `api.openai.com`, or a regional host of it such as `eu.api.openai.com`. Any
 * other root is a server of the host's own that speaks OpenAI's API, and OpenAI's shutdown does not touch it.
 *
 * @param baseUrl - The API root; OpenAI's when not given.
 * @returns False for another host, and for a root that is no URL.
 */
export function isOpenAIRoot(baseUrl: string | undefined): boolean {
  if (baseUrl === undefined) return true;
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return host === 'api.openai.com' || host.endsWith('.api.openai.com');
  } catch {
    return false;
  }
}

/**
 * Refuses a model OpenAI has removed from the speech endpoint, from the shutdown day on. A server of the host's own
 * is asked on any day.
 *
 * @param model - The model a request to the speech endpoint would name.
 * @param now - The time, in milliseconds since the epoch.
 * @param baseUrl - The API root the request goes to; OpenAI's when not given.
 * @throws Error naming the model, the day, the notice and the replacement.
 */
export function assertSpeechEndpointServes(model: string, now: number, baseUrl?: string): void {
  if (!isOpenAIRoot(baseUrl)) return;
  if (!isEndingSpeechModel(model) || now < Date.parse(SPEECH_ENDPOINT_SHUTDOWN.at)) return;
  throw new Error(
    `OpenAI removed ${model} from /v1/audio/speech on ${SPEECH_ENDPOINT_SHUTDOWN.day} (${SPEECH_ENDPOINT_SHUTDOWN.source}). ` +
      `Its replacement, ${SPEECH_ENDPOINT_SHUTDOWN.replacement}, speaks through the Realtime API: leave the model unset, or name a Realtime model.`,
  );
}

/**
 * The voices of OpenAI's Realtime API on 24 December 2026
 * (https://developers.openai.com/api/docs/guides/realtime-conversations#voice-options).
 */
export const REALTIME_VOICES = Object.freeze(['alloy', 'ash', 'ballad', 'coral', 'echo', 'sage', 'shimmer', 'verse', 'marin', 'cedar']);

/** The Realtime voice that speaks for each speech-endpoint voice the Realtime API lacks. */
const STAND_INS: Record<string, string> = { nova: 'marin', onyx: 'cedar', fable: 'ballad' };

/** The Realtime voice that speaks when none is named, and for an id that is no voice of either API. */
export const DEFAULT_REALTIME_VOICE = 'marin';

/**
 * The Realtime voice that speaks for a voice asked for: the voice itself when the Realtime API has it, the stand-in
 * of `nova`, `onyx` or `fable`, and `marin` for none and for any other id.
 *
 * @param voice - The voice asked for, if any, in any case.
 * @returns The voice that speaks, and whether it stands in for another that was asked for.
 */
export function realtimeVoice(voice: string | undefined): { voice: string; standIn: boolean } {
  const asked = voice?.trim().toLowerCase();
  if (!asked) return { voice: DEFAULT_REALTIME_VOICE, standIn: false };
  if (REALTIME_VOICES.includes(asked)) return { voice: asked, standIn: false };
  return { voice: Object.hasOwn(STAND_INS, asked) ? STAND_INS[asked] : DEFAULT_REALTIME_VOICE, standIn: true };
}

/**
 * The Realtime WebSocket address under an API root.
 *
 * The root's trailing slashes are counted from its end, with no pattern: one anchored at the end is tried again from
 * every slash of a long run that does not reach it, which takes time that grows with the run's square.
 *
 * @param baseUrl - The API root, such as `https://api.openai.com`; OpenAI's when not given.
 * @returns The address, without a query: `wss://api.openai.com/v1/realtime` for OpenAI's root.
 */
export function realtimeUrl(baseUrl: string | undefined): string {
  const given = baseUrl ?? 'https://api.openai.com';
  let end = given.length;
  while (end > 0 && given[end - 1] === '/') end -= 1;
  return `${given.slice(0, end).replace(/^http/i, 'ws')}/v1/realtime`;
}

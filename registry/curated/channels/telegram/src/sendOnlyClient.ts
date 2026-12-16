import { hasSubscribers } from 'node:diagnostics_channel';
import { STATUS_CODES } from 'node:http';
import { Readable } from 'node:stream';
import { debuglog } from 'node:util';
import type { ApiClientOptions } from 'grammy';

// Node debug sections whose output can include a request path or its connection options.
// Undici's websocket section also logs every HTTP request it sends.
const DEBUG_SECTIONS = ['http', 'https', 'http2', 'net', 'tls', 'fetch', 'undici', 'websocket'];
const DEBUG_PATTERN = /http|net|tls|fetch|undici|websocket|\*/i;
// Undici publishes the request, path included, on these channels.
const REQUEST_CHANNELS = [
  'undici:request:create',
  'undici:request:bodySent',
  'undici:request:bodyChunkSent',
  'undici:request:headers',
  'undici:request:bodyChunkReceived',
  'undici:request:trailers',
  'undici:request:error',
  'undici:client:sendHeaders',
];

/** Raised before any connection when diagnostics could record the request path. */
export class TransportDiagnosticsError extends Error {
  constructor() {
    super('Telegram requests require Node HTTP diagnostics to be off.');
    this.name = 'TransportDiagnosticsError';
  }
}

/** Whether Node could write a request path, and so the bot token, to a log or a subscriber. */
export function transportDiagnosticsEnabled(): boolean {
  return DEBUG_PATTERN.test(process.env.NODE_DEBUG ?? '')
    || DEBUG_SECTIONS.some((section) => debuglog(section).enabled)
    || REQUEST_CHANNELS.some((name) => hasSubscribers(name));
}

async function request(url: string, options: RequestInit): Promise<Response> {
  if (transportDiagnosticsEnabled()) throw new TransportDiagnosticsError();

  // grammY supplies a polyfilled signal. Bridge it to a native AbortSignal.
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (options.signal?.aborted) abort();
  options.signal?.addEventListener('abort', abort, { once: true });
  try {
    // A single-use body also prevents fetch from replaying a POST on HTTP 421.
    const body = typeof options.body === 'string' ? Readable.from([Buffer.from(options.body)]) : options.body;
    const response = await fetch(url, {
      method: options.method, headers: options.headers, body, duplex: 'half',
      signal: controller.signal, redirect: 'error',
    });
    const status = response.status;
    if (status === 408 || status >= 500) {
      // grammY reads the JSON alone. A proxy status takes precedence over a stale body.
      await response.body?.cancel();
      return Response.json({ ok: false, error_code: status, description: STATUS_CODES[status] });
    }
    return Response.json(await response.json());
  } catch {
    // Never let a transport exception or a JSON parser diagnostic carry the request URL.
    throw new Error('Telegram request failed.');
  } finally {
    options.signal?.removeEventListener('abort', abort);
  }
}

// grammY 1.31.1 is the first release whose API client calls this option
// (grammY commit 21ac2ed, "add customizable fetch function to ApiClientOptions").
// Earlier releases send through node-fetch, whose errors carry the request URL.
// https://github.com/grammyjs/grammY/blob/v1.31.1/src/core/client.ts
// The hook is typed as node-fetch. grammY passes a URL and POST options and reads response.json().
// Only the clients that checkChannel and sendChannelPost create use it.
export const perCallClient: ApiClientOptions = {
  fetch: request as unknown as ApiClientOptions['fetch'],
};

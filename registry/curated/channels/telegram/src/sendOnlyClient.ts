import { STATUS_CODES } from 'node:http';
import { Readable } from 'node:stream';
import { debuglog } from 'node:util';
import type { ApiClientOptions } from 'grammy';

// Node's native fetch keeps the bot path out of the HTTPS agent's connection options.
// Its own wire diagnostics print paths, so fail before dispatch when those are enabled.
const fetchDebug = debuglog('fetch');
const undiciDebug = debuglog('undici');

async function request(url: string, options: RequestInit): Promise<Response> {
  if (fetchDebug.enabled || undiciDebug.enabled) {
    throw new Error('Telegram requests require fetch and undici diagnostics to be off.');
  }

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

// Older grammY releases use node-fetch without consulting the fetch hook. Keep
// redirects off there too and stop before its agent can print connection options.
const baseFetchConfig = {
  redirect: 'error' as const,
  ...(debuglog('https').enabled || debuglog('http').enabled ? {
    agent: () => { throw new Error('Telegram requests require HTTP diagnostics to be off.'); },
  } : {}),
};

// The hook is typed as node-fetch. grammY passes a URL and POST options and reads response.json().
export const sendOnlyClient: ApiClientOptions = {
  baseFetchConfig,
  fetch: request as unknown as ApiClientOptions['fetch'],
};

// @ts-nocheck
/**
 * A stand-in Telegram Bot API server on a local port, for tests that run the
 * pack's real grammY client over HTTP (the pack's `apiRoot` option points at it).
 *
 * It answers `getMe`, `deleteWebhook`, `sendMessage` and the rest the way the
 * Bot API does, holds each long poll (`getUpdates` with a `timeout`) open until a
 * test ends it, and answers every call with Telegram's 401 once the token is
 * revoked. It records each call's method and payload, never the token in the URL.
 */

import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface FakeTelegramCall {
  method: string;
  botId?: number;
  payload: Record<string, unknown>;
}

export interface FakeTelegram {
  /** The value for the pack's `apiRoot` option. */
  apiRoot: string;
  /** Every call the server received, in order. */
  calls: FakeTelegramCall[];
  /** Echo the request path in a rejection, as a proxy might. */
  rejectWithPath(method: string): void;
  failVerification(code: number, description: string): void;
  /** Fail a send or redirect it to the message endpoint. */
  failSend(code: number, description: string, parameters?: Record<string, unknown>): void;
  /** Accept a channel post, then answer HTTP 200 with the body built from its receipt. */
  malformReceipt(body: (receipt: Record<string, unknown>) => unknown): void;
  /** Accept a channel post, then close the socket before returning its id. */
  loseReceipt(proxyStatus?: number): void;
  /** Run a callback when a call arrives, after it is recorded and before it is answered. */
  onRequest(hook: (method: string) => void): void;
  /** Number of accepted channel posts, including ones with a lost response. */
  accepted(): number;
  /** How many long polls (getUpdates with a timeout) the server received. */
  polls(): number;
  /** How many long polls are open now, waiting for updates. */
  openPolls(): number;
  /**
   * Telegram stops accepting the token: every call from now on gets a 401. With
   * `answerOpenPolls` (the default), an open long poll gets the 401 too.
   */
  revoke(options?: { answerOpenPolls?: boolean }): void;
  /** Ends the open long polls with a server error (500) or a dropped connection. */
  failOpenPolls(kind: 'server_error' | 'network'): void;
  close(): Promise<void>;
}

const BOT_INFO = {
  id: 7,
  is_bot: true,
  first_name: 'Test',
  username: 'test_bot',
  can_join_groups: true,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
};

function answer(res: ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function unauthorized(res: ServerResponse): void {
  answer(res, 401, { ok: false, error_code: 401, description: 'Unauthorized' });
}

/** Start a loopback Bot API, optionally with a distinct channel for each bot. */
export async function startFakeTelegram(options?: {
  bots: Record<string, number>;
  channels: Array<{ id: number; username?: string; author: number; admins?: number[] }>;
}): Promise<FakeTelegram> {
  const calls: FakeTelegramCall[] = [];
  const open = new Set<ServerResponse>();
  let tokenAccepted = true;
  let rejectMethod: string | undefined;
  let verificationFailure: { code: number; description: string } | undefined;
  let sendFailure: { code: number; description: string; parameters?: Record<string, unknown> } | undefined;
  let malformed: ((receipt: Record<string, unknown>) => unknown) | undefined;
  let loseReceipt = false;
  let proxyStatus: number | undefined;
  let accepted = 0;
  let requestHook: ((method: string) => void) | undefined;

  const server = createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      // grammY calls `${apiRoot}/bot<token>/<method>`.
      const [, token, method] = /^\/bot([^/]+)\/(\w+)$/.exec(req.url ?? '') ?? [];
      let payload: Record<string, unknown> = {};
      try {
        payload = body ? JSON.parse(body) : {};
      } catch {
        payload = {};
      }
      const botId = options?.bots[token];
      calls.push({ method, payload, botId });
      requestHook?.(method);

      if (!tokenAccepted) return unauthorized(res);
      if (method === 'getMe' && verificationFailure) {
        const { code, description } = verificationFailure;
        return answer(res, code, { ok: false, error_code: code, description });
      }
      if (method === rejectMethod) {
        return answer(res, 401, {
          ok: false, error_code: 401,
          description: `Unauthorized: ${req.url} /bot${encodeURIComponent(token)}/${method}`,
        });
      }
      if (options) {
        if (!botId) return unauthorized(res);
        const user = { ...BOT_INFO, id: botId, username: `fixture_${botId}_bot` };
        if (method === 'getMe') return answer(res, 200, { ok: true, result: user });
        const channel = options.channels.find((item) => item.id === payload.chat_id
          || (item.username && `@${item.username}` === payload.chat_id));
        if (!channel) return answer(res, 400, { ok: false, error_code: 400, description: 'Bad Request: chat not found' });
        const chat = { type: 'channel', id: channel.id, username: channel.username };
        if (method === 'getChat') return answer(res, 200, { ok: true, result: chat });
        if (method === 'getChatMember' && payload.user_id === botId) {
          return answer(res, 200, {
            ok: true, result: { status: 'administrator', user, can_post_messages: botId === channel.author || (channel.admins ?? []).includes(botId) },
          });
        }
        if (method === 'sendMessage' || method === 'sendPhoto') {
          if (sendFailure) {
            const { code, description, parameters } = sendFailure;
            if (code === 307) res.setHeader('location', './sendMessage');
            return answer(res, code, { ok: false, error_code: code, description, ...(parameters ? { parameters } : {}) });
          }
          accepted++;
          if (proxyStatus) {
            return answer(res, proxyStatus, {
              ok: false, error_code: proxyStatus, description: proxyStatus === 408 ? 'Request Timeout' : 'Bad Gateway',
            });
          }
          if (loseReceipt) return res.socket?.destroy();
          const receipt = { chat, message_id: 17, date: 1 };
          if (malformed) return answer(res, 200, malformed(receipt));
          return answer(res, 200, { ok: true, result: receipt });
        }
        return answer(res, 400, { ok: false, error_code: 400, description: 'Bad Request' });
      }
      if (method === 'getMe') return answer(res, 200, { ok: true, result: BOT_INFO });
      if (method === 'getUpdates') {
        // The call grammY makes on stop() to confirm the offset carries no timeout.
        if (payload.timeout === undefined) return answer(res, 200, { ok: true, result: [] });
        open.add(res);
        res.on('close', () => open.delete(res));
        return undefined;
      }
      if (method === 'sendMessage') {
        return answer(res, 200, {
          ok: true,
          result: {
            message_id: 1,
            date: 1,
            chat: { id: Number(payload.chat_id), type: 'private', first_name: 'Ada' },
            text: payload.text,
          },
        });
      }
      return answer(res, 200, { ok: true, result: true });
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  return {
    apiRoot: `http://127.0.0.1:${port}`,
    calls,
    rejectWithPath(method) { rejectMethod = method; },
    failVerification(code, description) { verificationFailure = { code, description }; },
    failSend(code, description, parameters) { sendFailure = { code, description, parameters }; },
    malformReceipt(body) { malformed = body; },
    loseReceipt(status) { loseReceipt = true; proxyStatus = status; },
    onRequest(hook) { requestHook = hook; },
    accepted: () => accepted,
    polls: () => calls.filter((c) => c.method === 'getUpdates' && c.payload.timeout !== undefined).length,
    openPolls: () => open.size,
    revoke({ answerOpenPolls = true } = {}) {
      tokenAccepted = false;
      if (answerOpenPolls) for (const res of [...open]) unauthorized(res);
    },
    failOpenPolls(kind) {
      for (const res of [...open]) {
        if (kind === 'network') res.socket?.destroy();
        else answer(res, 500, { ok: false, error_code: 500, description: 'Internal Server Error' });
      }
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

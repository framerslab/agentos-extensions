# Telegram Channel Extension

Bidirectional Telegram messaging for AgentOS via `grammY`.

## What It Provides

- `telegramChannelSendMessage`
- `telegramChannelSendMedia`
- `telegramChannel`

## Runtime Status

- This is a curated channel pack.
- Channels stay opt-in because they can connect, poll, or receive webhooks.
- Enable it through `createCuratedManifest({ channels: ['telegram'] })` or a custom extension manifest.

## Required Secret

- `telegram.botToken`

## Post to one channel

Use `TelegramService` directly from server code. Supply the bot token on each call, along with a negative channel ID or a public `@username`. Both methods ignore any token configured on the service or in the environment. Each call uses its own send-only client and closes it afterwards. No polling, webhook or tool invocation is needed.

```ts
import { TelegramService } from '@framers/agentos-ext-channel-telegram';

const telegram = new TelegramService();

async function publishPhoto(botToken: string) {
  const check = await telegram.checkChannel({ botToken, channel: '@example_news' });
  if (check.status === 'refused') return check;

  return telegram.sendChannelPost({
    botToken,
    channel: check.channelId,
    photo: 'https://example.com/photo.jpg',
    caption: 'The tide at sunset',
  });
}
```

`checkChannel(target: TelegramChannelTarget): Promise<TelegramChannelCheck>` checks the bot identity, channel type and the bot's own administrator permission to post. A confirmed check returns `botId`, `botUsername`, `channelId` and, for a public channel, `channelUsername`. It sends nothing. Use the numeric ID to keep targeting that channel if its username changes.

`sendChannelPost(post: TelegramChannelPost): Promise<TelegramChannelPostResult>` performs the same checks even if you skip the separate check. For a text post, supply `text` instead of `photo` and `caption`. A photo URL or Telegram file ID and its optional caption go in one request. Text is literal, including markup. The method refuses oversized inputs without truncating them. The exported limits are `TELEGRAM_MESSAGE_LIMIT` (4,096 Unicode code points) and `TELEGRAM_CAPTION_LIMIT` (1,024).

Use the result's `status` to decide what to do next.

- `confirmed` includes the verified channel details and a positive `messageId`. Its `channelUsername` is the one in Telegram's receipt, so a channel renamed while the post waited reports its new name. For a public channel the address is `https://t.me/<channelUsername>/<messageId>`.
- `refused` means a check failed before sending or Telegram declined the post. Inspect `code` and `description`. The client returns known Telegram explanations and uses a standard error message for unrecognized text so a server cannot echo credentials.
- `unknown` means the post may exist. Check the channel before sending again. A timeout (including HTTP 408), connection reset, HTTP 5xx, a reply without Telegram's Boolean `ok` envelope or an inconsistent receipt after sending never triggers an automatic retry.

Reuse the same service to share its rate limit across calls. The service's `rateLimit` sets the count and window for each bot and channel pair, so two bots posting to one channel do not wait for each other. These windows are separate from the per-chat windows of the configured bot's `sendMessage`, `sendPhoto` and `sendDocument`. Active usernames for the same channel share the limit with its numeric ID. A `maxRequests` that is not a positive finite number, or a `windowMs` that is not a positive number up to 2,147,483,647 ms (the longest delay a [Node timer](https://nodejs.org/api/timers.html) takes), falls back to its default for these methods: 30 posts, or a 1,000 ms window. A post takes its place in the window only when it is sent, so a post refused for diagnostics uses no slot. After a rate limit wait the client checks the bot's posting permission again, then sends at once or waits for the next window.

The per-call clients use Node's built-in fetch. Node diagnostics can log the bot token in the request path, so both methods return `refused` with the code `diagnostics_enabled` when `NODE_DEBUG` names `http`, `https`, `http2`, `net`, `tls`, `fetch`, `undici`, `websocket` or `*` (in any case), or when a `diagnostics_channel` subscriber listens to an undici request channel. They check before the first request, before each request and again just before the send, and a refusal at any of these points sends nothing further. HTTP instrumentation that wraps fetch, such as an APM agent, records request paths and therefore the bot token, so a host excludes the Bot API host from that instrumentation or does not load it in the process that calls these methods.

A service you configure with `sendOnly: true` keeps grammY's own transport and its usual errors. Telegram's error description reaches the caller in full unless it contains part of the service's own token, in which case the standard text for the status code replaces it. A network error whose cause contains part of the token is replaced by an `HttpError` with the same message and a generic cause.

## Telegram Business updates

A Telegram Business account can connect a bot to its private chats, and Telegram then sends that bot `business_connection`, `business_message`, `edited_business_message` and `deleted_business_messages` updates. To keep a bot out of those chats, turn business updates off:

```ts
createExtensionPack({ options: { botToken, dropBusinessUpdates: true } });
```

or set `TELEGRAM_BUSINESS_UPDATES=off` in the environment, which makes `dropBusinessUpdates` default to `true` (an explicit `dropBusinessUpdates: false` wins over it).

With business updates off:

- Long polling sends `getUpdates` an `allowed_updates` list of grammY's default update kinds (`API_CONSTANTS.DEFAULT_UPDATE_TYPES`) less the four business kinds, and a webhook is registered with the same list, so Telegram stops delivering them. `chat_member`, `message_reaction` and `message_reaction_count` stay off, as they are by default.
- A business update that still arrives, one Telegram queued before the list changed, is dropped before any handler runs. The pack writes one warning a minute at most, with the count and the kinds and nothing from the update itself.

The list is exported as `TELEGRAM_BUSINESS_UPDATE_TYPES`, and `allowedUpdatesWithoutBusiness()` returns the `allowed_updates` list the pack sends. The list is read from grammY's `API_CONSTANTS`, which grammY exports from 1.21.1 on, so the pack depends on `grammy` `^1.21.1`.

## A rejected bot token

When Telegram rejects the bot token (a 401 on any Bot API call), the adapter emits one `error` event per start of the service, and the service stops polling:

```ts
adapter.on((event) => {
  if (event.data?.code === 'auth_failed') {
    // event.data is { code: 'auth_failed', channel: 'telegram' }: ask for a new token.
  }
}, ['error']);
```

- At start, grammY's first call (`getMe`), or `setWebhook` for a webhook bot, answers 401: the start rejects with that error.
- While polling, `getUpdates` answers 401: grammY ends its polling loop.
- While the channel runs, any other call answers 401 (a send, an edit, a lookup): the service stops and ends the polling loop.

The event names the channel and carries no token and no message text. A token rejected while the pack activates is rejected before a host can subscribe, so a handler that subscribes for `error` events afterwards gets the event once, right after it subscribes. The service writes one warning, which names no token. `TelegramService` exposes `tokenRejected` and `onTokenRejected(handler)`, and the pack exports `CHANNEL_AUTH_FAILED_CODE` and `isTelegramTokenRejected(err)`.

A server error (500 and up) or a dropped connection is not a rejected token: grammY waits 3 s and polls again, and the channel keeps running.

## Bot API server

The pack calls `https://api.telegram.org` unless told otherwise. To use a [local Bot API server](https://core.telegram.org/bots/api#using-a-local-bot-api-server), or a test server, pass its address without a trailing slash:

```ts
createExtensionPack({ options: { botToken, apiRoot: 'http://127.0.0.1:8081' } });
```

or set `TELEGRAM_API_ROOT` in the environment. The option wins over the variable. The bot token is part of every request's path, so point it only at a server you run.

## Source of Truth

- `manifest.json` defines the exported tools and messaging-channel descriptor.
- `src/` contains the adapter and tool implementations.

## Releases

New versions are published from [framerslab/agentos-extensions](https://github.com/framerslab/agentos-extensions) by GitHub Actions through npm trusted publishing, with a provenance statement.

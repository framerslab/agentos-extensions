# Bluesky channel

This pack gives an agent posting, engagement, search, feed and analytics tools for Bluesky using the AT Protocol through `@atproto/api`.

## Installation

```bash
npm install @framers/agentos-ext-channel-bluesky
```

Peer dependency: `@framers/agentos` `>=0.10.40`. The pack depends on `@atproto/api` 0.13.4 or later, the first version whose `Agent` accepts a session identity ([changelog](https://github.com/bluesky-social/atproto/blob/main/packages/api/CHANGELOG.md#0134)).

## Usage

```ts
import { AgentOS } from '@framers/agentos';

const agentos = await AgentOS.create({
  extensionManifest: {
    packs: [
      {
        package: '@framers/agentos-ext-channel-bluesky',
        options: {
          handle: process.env.BLUESKY_HANDLE ?? process.env.BSKY_HANDLE,
          appPassword: process.env.BLUESKY_APP_PASSWORD ?? process.env.BSKY_APP_PASSWORD,
          service: process.env.BLUESKY_SERVICE ?? process.env.BSKY_SERVICE,
        },
      },
    ],
  },
});
```

## Sign in or publish with per-call credentials

Use the static methods directly from server code. Each call uses its own session and closes it before returning. Neither method reads the pack configuration or environment. Supply a handle and app password from your credential store. The optional `service` selects a trusted Bluesky server.

```ts
import { readFile } from 'node:fs/promises';
import {
  BlueskyService,
  type BlueskyConfig,
  type BlueskyPostInput,
} from '@framers/agentos-ext-channel-bluesky';

const link = 'https://example.com/skies';

async function publish(appPassword: string, post: BlueskyPostInput) {
  const credentials: BlueskyConfig = { handle: 'alice.example', appPassword };
  const result = await BlueskyService.createPostWithCredentials(credentials, post);
  switch (result.status) {
    case 'confirmed':
      return result.url;
    case 'refused':
      throw new Error(result.message);
    case 'unknown':
      // Store the outcome and check the feed before considering another send.
      return result;
  }
}

const card: BlueskyPostInput = {
  text: `🌌 A guide to the night sky ${link}`,
  external: {
    uri: link,
    title: 'Night skies',
    description: 'Find the planets this month.',
    thumb: { data: await readFile('sky.png'), mimeType: 'image/png' },
  },
};

const gallery: BlueskyPostInput = {
  text: 'An AI-generated map of the night sky',
  images: [{
    data: await readFile('map.png'),
    mimeType: 'image/png',
    alt: 'AI-generated map showing the planets above the western horizon',
    aspectRatio: { width: 1200, height: 900 },
  }],
};
```

Call `publish(appPassword, card)` or `publish(appPassword, gallery)` once for the selected post. A card can omit its thumbnail. A gallery accepts up to four images. Combining a card with pictures fails before upload. Include any required disclosure in the text and applicable image descriptions before approval. The service counts the final text, detects its link offsets in UTF-8 bytes and sends it unchanged.

To verify the identity without posting, call `await BlueskyService.checkSignIn(credentials)`. A confirmed sign-in returns the authenticated `handle` and `did`. A confirmed post also returns `uri`, `cid` and `url`. Failures include a local `message`, a `code` and, when available, `httpStatus`. The code identifies a known XRPC error or a local failure. Server messages are discarded. A few recognised explanations, such as an upload over the size limit or a rate limit, map to fixed wording in `message`.

| Status | What to do |
| --- | --- |
| `confirmed` | Keep the returned identifiers and URL. |
| `refused` | The server rejected the post or the service never submitted it. Correct the input or sign-in problem before trying again. This includes a complete create answer that names a rejection, such as HTTP 400 `InvalidRecord`, a sign-in to another account (`IdentityMismatch`), blank session tokens, a token error on an upload and a failed refresh before the first upload. |
| `unknown` | Check delivery before trying again. This covers a create answered with HTTP 5xx, 408 or 421, or with `ExpiredToken`. It also covers a lost, cut-off or unreadable answer, a redirect, any 2xx answer other than HTTP 200 with a well-formed body, and a post identifier that is not a TID record key in the signed-in repository with a dag-cbor record CID (`Unconfirmed`). |

Existing callers can use `service.createPost(text, options)` after initialization. Its options also accept `external` or `images` as shown above. It returns `PostResult` on success. On failure it throws a `BlueskyPostError`, which is the SDK's `XRPCError`. Its `status`, `error` and `headers` keep the SDK's meaning, so a handler such as `if (e.status === 429) backOff(e.headers['ratelimit-reset'])` keeps working. Headers that carry a credential are removed. The delivery state is in `outcome` (`refused` or `unknown`), with `code`, the server's `httpStatus` and, on HTTP 429, `rateLimitReset` in UNIX seconds. `toFailure()` returns the same fields as a per-call result. `initialize()` and `reply()` throw the same error.

The configured `handle` can be a handle, a DID or the account's email address. `initialize()` refuses a sign-in whose handle and DID do not match it. With an email address, it refuses one whose returned email differs, and binds to the DID the sign-in returns when the server sends no email. Every post checks the session against that DID before any upload.

Both methods copy media and metadata at call time. An expiring session is refreshed only before the first upload or write, and the identity is checked again after it. Facet lookups, uploads and the create then use that one token. A token error after that point ends the call: refused before the create, unknown after it. Each call sends at most one create request and never replays it. A confirmed post reports the handle of the session that wrote it. Its `url` uses that handle, or the DID when the server reports the handle as `handle.invalid`.

Every request the service sends, the read and engagement methods included, refuses a redirect and ends after 30 seconds. A post whose uploads or create take longer fails: refused before the create is sent, unknown after it.

`checkSignIn`, `createPostWithCredentials`, `createPost` and `reply` refuse, with code `DiagnosticsEnabled`, while Node network diagnostics could print or record request targets, headers or bodies: `NODE_DEBUG` naming http, https, http2, net, tls, fetch, undici or websocket in any case, or a subscriber on any undici diagnostics channel. A subscriber counts even when it only records, so a process with OpenTelemetry's undici instrumentation loaded cannot post through this package. `initialize()` refuses only while `undici:request:bodyChunkSent` or `undici:request:bodyChunkReceived` has a subscriber, because those receive the app password and the session tokens. While any diagnostics are on, a session that ends is dropped without a revocation request, which would show the refresh token to them. The read and engagement methods do not check diagnostics.

Plain HTTP is accepted only for a server on this machine: `localhost`, `[::1]` or an address in `127.0.0.0/8`, such as `127.0.0.1`. Every other server must use HTTPS. The sign-in and post methods refuse, with code `UnsafeServer`, a server address that breaks this rule, that carries a user name or password, or whose host name carries the app password or a session token, in full or as any run of eight of its letters and digits. A run that also occurs in the configured `handle` is public and does not count. The read and engagement methods refuse the same addresses and throw the same `BlueskyPostError` with that code. The sign-in and post methods never include the app password or any token a session held, in full or as such a run, in their results, errors or URLs.

### For existing users of the initialized service

- Errors from `initialize()`, `createPost()` and `reply()` remain the SDK's `XRPCError` with `status`, `error` and `headers`. Headers that carry a credential are removed, and server messages are replaced by fixed wording.
- `createPost` and `reply` refuse while request diagnostics are active, including OpenTelemetry's undici instrumentation. `initialize()` refuses while a body diagnostics channel has a subscriber.
- A plain HTTP `service` must be `localhost`, `[::1]` or a `127.0.0.0/8` address.
- A sign-in refusal from `initialize()` is a `BlueskyPostError`, not one of the SDK's generated `ComAtprotoServerCreateSession` classes such as `AccountTakedownError` or `AuthFactorTokenRequiredError`. Check `e.error`, for example `e.error === 'AccountTakedown'`, in place of `instanceof`.
- `initialize()` refuses a sign-in that returns another account, a handle or DID that carries a run of eight letters and digits of the app password (other than one that also occurs in the configured `handle`), and a server whose host name does the same.
- An `initialize()` followed in the same turn by `shutdown()` or another `initialize()` rejects with code `Superseded` instead of installing its session.
- `createPost` refuses, before any upload, more than four pictures, a card combined with pictures or a quote, pictures combined with a quote, an image with empty data or a MIME type outside `image/*`, and text over 300 graphemes or 3000 bytes.
- The `blueskyPost` tool refuses more than four pictures; earlier it posted the first four. Its input schema accepts no extra properties.
- A refusal with an error name the package does not know carries the general name for its HTTP status, not the server's name.
- Every request refuses a redirect and ends after 30 seconds, as described above. This applies to the read and engagement methods too.
- The post `url` uses the handle of the signed-in session, or its DID when the server reports `handle.invalid`, in place of the configured `handle`.

## Configuration

Options take precedence over secrets, then environment variables. `options.secrets` takes precedence over `context.secrets`.

| Option | Secret id | Environment variable | Required | Default |
| --- | --- | --- | --- | --- |
| `handle` | `bluesky.handle` | `BLUESKY_HANDLE`, `BSKY_HANDLE` | Yes | `''` |
| `appPassword` | `bluesky.appPassword` | `BLUESKY_APP_PASSWORD`, `BSKY_APP_PASSWORD` | Yes | `''` |
| `service` | `bluesky.service` | `BLUESKY_SERVICE`, `BSKY_SERVICE` | No | `https://bsky.social`. Plain HTTP only on `localhost`, `[::1]` or `127.0.0.0/8`. |
| `secrets` | None | None | No | `context.secrets`, then `{}` |

## Tools

| Tool | What it does |
| --- | --- |
| `blueskyAnalytics` | Retrieves likes, reposts and replies for a post. |
| `blueskyFeed` | Retrieves the authenticated user's timeline or an author's feed. |
| `blueskyFollow` | Follows or unfollows a Bluesky user. |
| `blueskyLike` | Likes or unlikes a Bluesky post. |
| `blueskyPost` | Creates a Bluesky post with text, a link card or pictures, and language tags. |
| `blueskyReply` | Replies to a post with parent and root thread references. |
| `blueskyRepost` | Reposts a post or removes a repost. |
| `blueskySearch` | Searches Bluesky posts or people. |

### `blueskyAnalytics`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `uri` | string | Yes | AT URI of the post to analyze |

### `blueskyFeed`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `type` | string: `timeline`, `author` | No | Feed type (default: `timeline`) |
| `handle` | string | No | Author handle (required when `type` is `author`) |
| `limit` | number | No | Max posts to return (default 50, max 100) |

### `blueskyFollow`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `handle` | string | Yes | Bluesky handle to follow (e.g. "alice.bsky.social") |
| `unfollow` | boolean | No | Set to true to unfollow (`handle` should then be the follow record URI) |

### `blueskyLike`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `uri` | string | Yes | AT URI of the post to like |
| `cid` | string | Yes | CID of the post to like |
| `unlike` | boolean | No | Set to true to unlike (`uri` should then be the like record URI) |

### `blueskyPost`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `text` | string | Yes | Post text (max 300 graphemes). Mentions (@handle), links, and #hashtags are auto-detected. |
| `imagePaths` | array of string | No | Up to four image file paths without metadata |
| `images` | array of objects | No | Up to four pictures with `path`, `alt` and optional `aspectRatio` containing positive integer `width` and `height` |
| `external` | object | No | A link card with `uri`, `title`, `description` and optional local `thumbPath` |
| `langs` | array of string | No | Language tags (e.g. ["en", "ja"]) |

Choose at most one of `external`, `images` and `imagePaths`. The tool uses the initialized service. Keep credentials out of tool arguments.

Read `status` on the tool result. A `confirmed` result has `success: true` and a post in `data`. Both `refused` and `unknown` have `success: false`, a safe `error` and a `code`. For example, a rejected upload is `refused`. A lost reply after submission is `unknown`.

### `blueskyReply`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `parentUri` | string | Yes | AT URI of the post to reply to |
| `parentCid` | string | Yes | CID of the post to reply to |
| `rootUri` | string | No | AT URI of the thread root (defaults to parent) |
| `rootCid` | string | No | CID of the thread root (defaults to parent) |
| `text` | string | Yes | Reply text |

### `blueskyRepost`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `uri` | string | Yes | AT URI of the post to repost |
| `cid` | string | Yes | CID of the post to repost |
| `undo` | boolean | No | Set to true to undo repost (`uri` should then be the repost record URI) |

### `blueskySearch`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `query` | string | Yes | Search query |
| `type` | string: `posts`, `people` | No | Search type (default: `posts`) |
| `limit` | number | No | Max results to return (default 25, max 100) |

## Channel adapter

The adapter registers platform `bluesky` and logs in through `BskyAgent`. Sending creates a post from the first text block and image blocks containing `data`. Replies use `replyToMessageId` and `platformOptions.cid`. Reactions fetch the post CID and create a like. The adapter stores event handlers but does not fetch or dispatch inbound events. Typing indicators do nothing.

## Notes

Posting, replying, liking, reposting and following change remote records. Undo operations delete the corresponding like, repost or follow record. For undo operations, pass the record URI returned by the original operation.

The app password is generated through Settings > App Passwords. Activation attempts to load missing credentials through `FileTokenStore` from `@framers/agentos/auth`, then throws if the handle or app password remains missing. The service detects mentions, links and hashtags through `RichText` and uploads attached images as blobs.

## License

Apache-2.0

# Twitter channel

This pack gives an agent tweet posting, replies, quotes, threads, engagement, search, trends, direct messages and analytics. Server code can also send one standalone post with credentials supplied for that call.

## Installation

```bash
npm install @framers/agentos-ext-channel-twitter
```

Peer dependency: `@framers/agentos` `>=0.10.40`.

## Send one post

`TwitterService.sendPost(credentials: TwitterPostCredentials, post: TwitterPost): Promise<TwitterPostOutcome>` is a static server API. It needs no pack or initialization. Each call uses only its own credentials. Keep them in the calling application's credential store and out of tool arguments.

```ts
import {
  TwitterService, weightedTweetLength, type TwitterPostCredentials,
} from '@framers/agentos-ext-channel-twitter';

async function publish(userToken: string, versionKey: string) {
  const credentials: TwitterPostCredentials = { kind: 'oauth2', accessToken: userToken };
  const text = 'A new illustration https://example.com/gallery';
  const length = weightedTweetLength(text);
  const result = await TwitterService.sendPost(credentials, {
    text,
    idempotencyKey: versionKey,
    madeWithAI: true,
    paidPartnership: false,
    media: [{ filePath: './illustration.png' }],
  });
  return { length, result };
}
```

Use an OAuth 2.0 user access token with permission to post and upload any attached media. For apps with OAuth 1.0a enabled, pass `{ kind: 'oauth1', apiKey, apiSecret, accessToken, accessSecret }`. The two optional booleans map to `made_with_ai` and `paid_partnership`. Omitting a flag leaves it out of the request.

`weightedTweetLength(text: string): number` uses `twitter-text` for [X's character weights](https://docs.x.com/fundamentals/counting-characters). It normalizes accents, counts recognized links as 23 and counts an emoji sequence as two. The send method refuses text over 280 weighted characters before making any request.

Each `TwitterPostMedia` accepts a local `filePath` with an optional `mimeType`, or `bytes: Uint8Array` with a required `mimeType`. Use trusted paths. The method [uploads each attachment in v2 chunks](https://docs.x.com/x-api/media/quickstart/media-upload-chunked), waits for processing and attaches the IDs in order. A failed upload prevents creation. The initialized service's `uploadMedia(filePath, mimeType?)` also uses this flow.

Generate and store one `idempotencyKey` per version, using 1 to 255 printable ASCII characters without spaces. The method sends it as `Idempotency-Key` on the single create request. [X may replay the stored response](https://docs.x.com/x-api/posts/create-posts) for an identical request within 24 hours when the app has this feature enabled. X ignores the key under zero data retention and for payloads over 1 MiB. Uploading media again can change the IDs and therefore the request. The method never retries.

| `result.outcome` | Meaning |
| --- | --- |
| `confirmed` | X returned HTTP 201 and a valid `data.id`. Use `result.id` and `result.url`. |
| `refused` | Validation or media preparation failed, or X rejected the request. Inspect `result.code` and `result.title`. Unrecognized provider errors use the HTTP status and a fixed title. |
| `unknown` | The post may exist. Check before taking further action. Never retry automatically. |

The per-call API refuses to send while HTTP, HTTPS, fetch or Undici debugging or request diagnostics could expose credentials. The initialized service and tools retain their own credential resolution and error handling.

## Pack usage

```ts
import { AgentOS } from '@framers/agentos';

const agentos = await AgentOS.create({
  extensionManifest: {
    packs: [
      {
        package: '@framers/agentos-ext-channel-twitter',
        options: {
          bearerToken: process.env.TWITTER_BEARER_TOKEN,
          apiKey: process.env.TWITTER_API_KEY,
          apiSecret: process.env.TWITTER_API_SECRET,
          accessToken: process.env.TWITTER_ACCESS_TOKEN,
          accessSecret: process.env.TWITTER_ACCESS_SECRET,
        },
      },
    ],
  },
});
```

## Configuration

| Option | Secret id | Environment variable | Required | Default |
| --- | --- | --- | --- | --- |
| `bearerToken` | `twitter.bearerToken` | `TWITTER_BEARER_TOKEN`, `X_BEARER_TOKEN` | Yes, by manifest | None |
| `apiKey` | `twitter.apiKey` | `TWITTER_API_KEY`, `X_API_KEY`, `X_CONSUMER_KEY`, `TWITTER_CONSUMER_KEY` | No | None |
| `apiSecret` | `twitter.apiSecret` | `TWITTER_API_SECRET`, `X_API_SECRET`, `X_CONSUMER_SECRET`, `X_CONSUMER_SECRET_KEY`, `TWITTER_CONSUMER_SECRET` | No | None |
| `accessToken` | `twitter.accessToken` | `TWITTER_ACCESS_TOKEN`, `X_ACCESS_TOKEN` | No | None |
| `accessSecret` | `twitter.accessSecret` | `TWITTER_ACCESS_SECRET`, `X_ACCESS_SECRET`, `X_ACCESS_TOKEN_SECRET`, `TWITTER_ACCESS_TOKEN_SECRET` | No | None |
| `secrets` | All credential secret ids above | None | No | `context.secrets`, then `{}` |

Credentials resolve from options, then secrets, then the listed environment variables in order. `options.secrets` takes precedence over `context.secrets`. Resolution uses nullish fallback, so an empty string blocks later values.

## Tools

| Tool | What it does |
| --- | --- |
| `twitterPost` | Post a tweet with optional media and a poll. |
| `twitterReply` | Reply to an existing tweet. |
| `twitterQuote` | Quote an existing tweet with a comment. |
| `twitterLike` | Like or unlike a tweet. |
| `twitterRetweet` | Retweet or undo a retweet. |
| `twitterSearch` | Search tweets with filters and sorting. |
| `twitterTrending` | Get trending topics for a location, defaulting to worldwide. |
| `twitterTimeline` | Get the authenticated user's home timeline. |
| `twitterDm` | Send or list direct messages. |
| `twitterAnalytics` | Get likes, retweets, replies and impressions for a tweet. |
| `twitterSchedule` | Deprecated. Always returns a refusal. |
| `twitterThread` | Post tweet texts as sequential replies. |

### `twitterPost`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `text` | string | Yes | Tweet text (max `280` characters) |
| `mediaPath` | string | No | Path to media file to attach |
| `pollOptions` | string[] | No | Poll options (`2` to `4` choices) |
| `pollDurationMinutes` | number | No | Poll duration in minutes (default `1440`, a day) |

### `twitterReply`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `tweetId` | string | Yes | ID of the tweet to reply to |
| `text` | string | Yes | Reply text |

### `twitterQuote`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `tweetId` | string | Yes | ID of the tweet to quote |
| `text` | string | Yes | Your quote comment |

### `twitterLike`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `tweetId` | string | Yes | ID of the tweet |
| `unlike` | boolean | No | Set to `true` to unlike; default `false` |

### `twitterRetweet`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `tweetId` | string | Yes | ID of the tweet to retweet |
| `undo` | boolean | No | Set to `true` to unretweet; default `false` |

### `twitterSearch`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `query` | string | Yes | Search query (supports Twitter search operators) |
| `maxResults` | number | No | Max tweets to return (default `10`, max `100`) |
| `sortOrder` | string: `recency`, `relevancy` | No | Sort order |

### `twitterTrending`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `woeid` | number | No | Yahoo WOEID for location (`1` = worldwide, `23424977` = US); default `1` |

### `twitterTimeline`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `maxResults` | number | No | Max tweets to return (default `20`, max `100`) |

### `twitterDm`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `action` | string: `send`, `list` | Yes | Action to perform |
| `recipientId` | string | No | User ID to send DM to (required for send) |
| `text` | string | No | Message text (required for send) |
| `maxResults` | number | No | Max DM events to return (for list); default `20` |

### `twitterAnalytics`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `tweetId` | string | Yes | ID of the tweet to analyze |

### `twitterSchedule`

The export and descriptor remain available for compatibility. The tool returns `success: false` for every timestamp, including past times. It never starts a timer or posts immediately. Use a durable scheduler to invoke the send method when due.

### `twitterThread`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `tweets` | string[]; minimum `2` items | Yes | Array of tweet texts (each max `280` characters). Posted as a sequential thread. |

## Channel adapter

The adapter registers platform `twitter`. Sending posts the first text block, uploads image and video blocks through v2, attaches poll options and converts poll duration from hours to minutes. It reads `replyToMessageId` for replies and ignores `conversationId`. Failed media uploads are skipped. Reactions call the like operation regardless of the supplied reaction.

Activation initializes API clients. Connection status follows the service's running state, with initialization errors exposed in connection information. The adapter stores handlers but emits no inbound events. Typing indicators do nothing.

## Notes

For the initialized service, a bearer token supplies the read client. Posting, engagement, media uploads, home timeline and direct messages require `apiKey`, `apiSecret`, `accessToken` and `accessSecret` together. The service also uses that write client for reads when no bearer token is set, although the manifest declares `twitter.bearerToken` required.

If neither `bearerToken` nor `apiKey` is set, activation attempts to load a stored Twitter access token through `FileTokenStore` from `@framers/agentos/auth`. Initialization throws if no read or write client can be created.

Write tools publish tweets, send messages or change likes and retweets. Threads post sequentially without rollback. `recipientId` is passed directly to the SDK's `sendDmInConversation` method. Timeline and direct-message listing requests are capped at `100` results; search forwards `maxResults` without a local cap and defaults to `relevancy` sorting.

## License

Apache-2.0

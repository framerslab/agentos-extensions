# Mastodon channel

This pack gives an agent status posting, replies, boosts, favourites, search, trending content, follows and engagement metrics through the Mastodon API using `masto`.

## Installation

```bash
npm install @framers/agentos-ext-channel-mastodon
```

Peer dependency: `@framers/agentos` `>=0.10.40`.

## Usage

```ts
import { AgentOS } from '@framers/agentos';

const agentos = await AgentOS.create({
  extensionManifest: {
    packs: [
      {
        package: '@framers/agentos-ext-channel-mastodon',
        options: {
          accessToken: process.env.MASTODON_ACCESS_TOKEN,
          instanceUrl: process.env.MASTODON_INSTANCE_URL,
        },
      },
    ],
  },
});
```

## Check an instance and post with per-call credentials

Use these methods from trusted application code. Each call takes an HTTPS instance origin and access token. Plain HTTP is accepted only for `localhost`, `127.0.0.1` and `[::1]`. It works without activating the pack or calling `initialize()`. A missing value fails even if the service, environment or token store has a default. Keep credentials out of tool arguments.

```ts
import { MastodonService, countMastodonCharacters, type MastodonInstanceLimits } from '@framers/agentos-ext-channel-mastodon';

const service = new MastodonService();

async function publish(accessToken: string, photo: File) {
  const credentials = { instanceUrl: 'https://social.example.com', accessToken };
  const preview = await service.verifyAccount(credentials);
  if (preview.outcome === 'refused') return preview;

  const limits: MastodonInstanceLimits = preview.limits;
  const text = 'Sunrise over the lake https://example.com/lake';
  const length = countMastodonCharacters(text, limits);
  console.log(preview.username, length, limits.maxCharacters);

  return service.sendStatus(credentials, {
    text,
    pictures: [{ file: photo, altText: 'A pink sky reflected in calm water' }],
  });
}
```

`verifyAccount` reads the authenticated profile and the instance configuration. A confirmed result includes the instance URL, account ID, username and `limits`. This read makes no post and cannot prove that the token has write permission.

Use `countMastodonCharacters(text, limits, spoilerText?)` to preview the length. The exported `MastodonInstanceLimits` contains `maxCharacters`, `charactersReservedPerUrl`, `maxMediaAttachments`, `supportedMimeTypes` and `imageSizeLimit` in bytes. Servers may also provide `videoSizeLimit` in bytes, `imageMatrixLimit` in pixels and `descriptionLimit` for alt text. Each picture needs a `File` with its image MIME type and an `altText` string.

`sendStatus` verifies again and reads fresh limits. It counts grapheme clusters as Mastodon's Ruby does (Unicode 15.0), so a consonant joined to the next through a virama, as in Hindi, counts separately. Wherever its count could differ from Mastodon's (the runtime's newer Unicode version, a domain that IDNA 2003 and UTS 46 judge differently), it counts both ways and uses the larger, so it may refuse a borderline status but never sends one Mastodon would refuse. Like Mastodon, it first strips spaces, tabs, line breaks and NUL from both ends of the status and the content warning, and a content warning on a blank status counts as the status. `spoilerText` otherwise counts literally. In the status, only the local part of a remote mention counts. Links count at the instance's URL allowance when Mastodon itself would find them: they start with `http`, `https`, `dat`, `dweb`, `ipfs`, `ipns`, `ssb`, `gopher` or `gemini` followed by `://`, end in a known top-level domain or punycode name, and are at most 4,096 characters. A domain with a character Unicode 3.2 did not assign, such as an emoji, is not a link, so it counts as text. A link with any other character outside ASCII in its domain counts at the larger of its length and the URL allowance, counted apart from the characters beside it, since they can join its first or last character in one reading and not in the other. A link stops before trailing characters such as `.`, `,`, `!`, `*`, `~`, `=` or `;`, which count as text. A status that is blank after this, with no picture, is refused as `empty_status`.

Pictures must be smaller than `imageSizeLimit`. Alt text counts Unicode code points against `descriptionLimit`. The service reads each picture's format from its bytes and refuses a picture whose bytes do not match its declared type (`type_mismatch`). It checks every picture before uploading any and preserves alt text. After an upload it waits while the instance answers 202 or 206, for at most 60 seconds by a monotonic clock, and treats an attachment as ready only on HTTP 200 with the uploaded ID and a non-blank https address, or, for a loopback instance on plain HTTP, an http address on that same origin. It sends the text and content warning unchanged. The method supports `public`, `unlisted` and `private` visibility, plus `sensitive` and `language`.

| Outcome | Meaning |
| --- | --- |
| `confirmed` | HTTP 200 returned a status by the verified account, with a string `id` and a plain `url` on the chosen origin that ends in that ID, and no failure or scheduling field, and one read of that status by its ID with the same token (`GET /api/v1/statuses/:id`, redirects refused) returned the same status. |
| `refused` | No status was created. Verification, validation or media processing stopped the send, or the instance answered the create with HTTP 401 (with or without a body), or with HTTP 422 and an error Mastodon raises before it saves a status (`Validation failed: ...`, `Record invalid`, or one of its English media attachment errors). Check `code`, `message` and any `httpStatus`. If limits are unavailable, wait and verify again. |
| `unknown` | Creation was attempted without a valid receipt. This includes HTTP 202, pending results, lost responses and other HTTP errors, among them any other 422 such as `Duplicate record`, which Mastodon can send after the status is saved. It also covers a receipt the read-back does not match: a 404 (Mastodon's spam filter can answer a create with 200 and a status it never saved), a different status, account or address, or no answer. Check the instance before trying again. The method makes no automatic retry. |

Results carry only values that passed a shape check: IDs of word characters and hyphens, and a receipt URL on the chosen origin with a plain path. No text the server wrote reaches a result, an error or a tool answer. Each `message` is the package's own wording, chosen from the HTTP status and an exact match of a few known Mastodon answers, and `code` names that reason: `bad_request`, `unauthorized`, `insufficient_scope`, `account_disabled`, `account_unconfirmed`, `account_pending`, `forbidden`, `not_found`, `too_large`, `rate_limited`, `server_unavailable`, `validation_failed`, `duplicate_record`, `media_not_ready` or `rejected`, or the step that stopped when the status names none. An `unknown` create carries `unconfirmed`, `duplicate_record`, `invalid_receipt`, `not_read_back`, or `insufficient_scope` when the token cannot read statuses.

The read-back is a read, never a second create, so a send makes exactly one create request. Mastodon allows it only to a token with the `read` or `read:statuses` scope ([statuses_controller.rb](https://github.com/mastodon/mastodon/blob/v4.5.0/app/controllers/api/v1/statuses_controller.rb#L8)); verification needs `profile`, `read` or `read:accounts` ([credentials_controller.rb](https://github.com/mastodon/mastodon/blob/v4.5.0/app/controllers/api/v1/accounts/credentials_controller.rb#L4)), and posting needs `write`, or `write:statuses` and, with pictures, `write:media` ([statuses_controller.rb](https://github.com/mastodon/mastodon/blob/v4.5.0/app/controllers/api/v1/statuses_controller.rb#L9), [media_controller.rb](https://github.com/mastodon/mastodon/blob/v4.5.0/app/controllers/api/v1/media_controller.rb#L4)).

## Configuration for the adapter and tools

| Option | Secret id | Environment variable | Required | Default |
| --- | --- | --- | --- | --- |
| `accessToken` | `mastodon.accessToken` | `MASTODON_ACCESS_TOKEN` | Yes | Empty string |
| `instanceUrl` | `mastodon.instanceUrl` | `MASTODON_INSTANCE_URL` | No | `https://mastodon.social` |
| `secrets` | | | No | Context `secrets`, then `{}` |

Options take precedence over secrets, then environment variables. Option `secrets` takes precedence over context `secrets`. Activation tries `FileTokenStore` for `mastodon` when the access token is empty. Stored metadata can override `instanceUrl` when a stored token is loaded.

## Tools

| Tool | What it does |
| --- | --- |
| `mastodonPost` | Posts one status with optional content warning, visibility and a picture, within the instance's current limits. |
| `mastodonReply` | Replies to an existing status. |
| `mastodonBoost` | Boosts or unboosts a status. |
| `mastodonFavourite` | Favourites or unfavourites a status. |
| `mastodonSearch` | Searches accounts, hashtags or statuses. |
| `mastodonTrending` | Gets trending tags, statuses or links on the instance. |
| `mastodonFollow` | Follows or unfollows an account. |
| `mastodonAnalytics` | Gets boosts, favourites and replies for a status. |

### `mastodonPost`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `text` | string | Yes | Status text |
| `spoilerText` | string | No | Content warning / spoiler text |
| `visibility` | string, enum: `public`, `unlisted`, `private` | No | Post visibility. Without it, the account's default visibility applies. |
| `mediaPath` | string | No | Path to a picture to attach, in a format the instance accepts |
| `altText` | string | With a picture | Accessibility description for the picture |
| `sensitive` | boolean | No | Mark media as sensitive |
| `language` | string | No | Language code (e.g. `en`) |

The tool sends through `sendStatus` with the configured account, so it rereads the limits, makes one create request and returns only checked fields: `data` holds `outcome` and, when confirmed, `id` and `url`; otherwise `code` and any `httpStatus`, with the reason in `error`.

Changes for callers of earlier releases: the tool refuses `direct` visibility, video files and a picture sent without `altText`, and it posts nothing when the instance's limits cannot be read from `/api/v2/instance` (Mastodon before 4.0 and some other servers), `data` carries no `content`, and the configured instance must use HTTPS or a loopback address (`localhost`, `127.0.0.1` or `[::1]`). `uploadMedia` has the same address rule, so the channel adapter posts without an attachment it could not upload. `postStatus` and `replyToStatus` return the text sent as `content`, not the HTML the server rendered, and a `url` only when it is a plain address on the configured origin ending in the status ID, otherwise `null`. Errors from the service, the tools and the adapter carry the package's wording, never the server's text. The tool reports a status as posted only after reading it back by its ID, so the token needs the `read` or `read:statuses` scope; without it the result is `unknown` with `code: 'insufficient_scope'`, and the status can exist. The configured account is the one passed when `initialize()` ran; later changes to that object have no effect.

### `mastodonReply`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `statusId` | string | Yes | ID of the status to reply to |
| `text` | string | Yes | Reply text |
| `spoilerText` | string | No | Content warning / spoiler text |

### `mastodonBoost`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `statusId` | string | Yes | ID of the status to boost |
| `undo` | boolean | No | Set to true to unboost; default: `false`. |

### `mastodonFavourite`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `statusId` | string | Yes | ID of the status |
| `undo` | boolean | No | Set to true to unfavourite; default: `false`. |

### `mastodonSearch`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `query` | string | Yes | Search query |
| `type` | string, enum: `accounts`, `hashtags`, `statuses` | No | Filter results by type |
| `limit` | number | No | Max results to return |

### `mastodonTrending`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `type` | string, enum: `tags`, `statuses`, `links` | No | Type of trending content (default: `tags`) |
| `limit` | number | No | Max results to return |

### `mastodonFollow`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `accountId` | string | Yes | ID of the account to follow |
| `undo` | boolean | No | Set to true to unfollow; default: `false`. |

### `mastodonAnalytics`

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `statusId` | string | Yes | ID of the status to analyze |

## Channel adapter

The adapter registers platform `mastodon` and initializes the REST client with an instance URL and access token. It posts text with image or video attachments, spoiler text, `replyToMessageId` and `platformOptions.visibility`. It ignores `conversationId` when posting. Reactions become favourites and typing indicators do nothing. It stores handlers but has no inbound event delivery code.

## Notes

Posts, replies, boosts, favourites and follows change the configured Mastodon account. Media uploads read local files; the adapter treats media block `url` values as file paths and skips failed uploads. The post tool returns an error when its picture is unreadable or its upload fails.

Initialization throws if no access token is available after the token-store fallback. The configured client requires initialization. The per-call methods above work independently. Search and trending limits are passed to the SDK; schema descriptions mention defaults and a search maximum, but the service does not supply those numeric defaults or enforce that maximum. Visibility is passed through to the SDK rather than defaulted locally.

The exported `MastodonService` also supports deleting statuses, reading timelines and server-side scheduled posting through `scheduledAt`; these are not registered tools.

## Releases

New versions are published from [framerslab/agentos-extensions](https://github.com/framerslab/agentos-extensions) by GitHub Actions through npm trusted publishing, with a provenance statement.

## License

Apache-2.0

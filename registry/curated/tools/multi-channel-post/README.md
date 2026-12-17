# Multi-channel post

This pack gives an agent a tool that adapts content and delegates posting to platform tools for social services including Twitter, Instagram, Reddit, YouTube, TikTok, Pinterest, LinkedIn, Facebook, Threads, Bluesky and Mastodon. It uses a tool executor callback. It fits each platform's text to that platform's limit, counted in the platform's own unit, and exports the count and fit functions it uses.

## Installation

```bash
npm install @framers/agentos-ext-tool-multi-channel-post
```

Peer dependency: `@framers/agentos` with range `>=0.10.40`.

## Usage

```ts
import { AgentOS } from '@framers/agentos';

const agentos = await AgentOS.create({
  extensionManifest: {
    packs: [{ package: '@framers/agentos-ext-tool-multi-channel-post' }],
  },
});
```

## Tools

| Tool | What it does |
| --- | --- |
| `multiChannelPost` | Publishes content to social media platforms with platform-specific content adaptation. |

### `multiChannelPost` parameters

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `content` | `string` | Yes | Base content text to publish across platforms |
| `platforms` | `array<string>` | Yes | Target platforms: `twitter`, `instagram`, `reddit`, `youtube`, `tiktok`, `pinterest`, `linkedin`, `facebook`, `threads`, `bluesky`, `mastodon`, `farcaster`, `lemmy`. A `lemmy` post needs `platformConfigs.lemmy.communityId`. |
| `adaptations` | `object<string, string>` | No | Optional per-platform versions (platform name -> text), each sent as written and never shortened. A version over the platform limit is reported as an error for that platform. |
| `mediaUrls` | `array<string>` | No | Media URLs or file paths to attach |
| `platformConfigs` | `object<string, object>` | No | Optional per-platform tool argument overrides (e.g. `subreddit`, `boardId`, `videoUrl`, `communityId`). |
| `hashtags` | `array<string>` | No | Hashtags to include (adapted per platform conventions) |
| `dryRun` | `boolean` | No | If true, return adapted content without posting |

## Notes

The factory does not attach a tool executor. The host attaches one through `MultiChannelPostTool.setToolExecutor` on the tool payload and provides the platform tools. Without an executor, posting returns a failure for each platform. `dryRun` returns adapted content without invoking the executor.

Posting runs sequentially and can publish content through the delegated tools. Results include per-platform success, adapted content, its `count`, the platform's `limit` and the `unit` they are in, anything the fit left out (`omitted`), errors and any returned post ID or URL. The overall result succeeds when any platform succeeds.

Automatic adaptation appends hashtags according to platform conventions, then fits the text to the platform's limit with `fitText`: whole words from the start of the content, then the hashtags while they fit, with `...` after the last word when words are left out (after a space when that word holds a web address, so the address stays as it was). No word, emoji, accented letter, web address, hashtag or mention is cut; Chinese, Japanese, Thai, Lao, Khmer and Burmese text, written without spaces, is cut between its words. When not even the first word fits, that platform's result is an error, and when the first word fits only without the `...`, the error says so. A Mastodon content warning that is over the limit by itself, with no word of the content, is an error too. A Reddit, YouTube or Pinterest title and a Lemmy post name that `platformConfigs` does not set are taken from the start of the content and then its hashtags (or of the supplied version), whole words up to the title limit, without `...`; when not even the first word fits, the error names the setting to supply. A Lemmy post name taken this way has its line breaks turned into spaces, and one under 3 code points once trimmed is an error that names `platformConfigs.lemmy.name`, as Lemmy refuses both ([validation.rs](https://github.com/LemmyNet/lemmy/blob/0.19.22/crates/utils/src/utils/validation.rs#L150-L152)). The name is trimmed as Lemmy trims it, of the Unicode White_Space characters ([str::trim](https://doc.rust-lang.org/std/primitive.str.html#method.trim)), U+0085 included. These titles are worked out in a dry run too, so a dry run reports the same title errors as a real run.

A version in `adaptations` is sent exactly as written. It is counted for its platform, and one over the limit is reported as an error for that platform naming its count and the limit, while the other platforms go on.

When a platform posts a body other than the adapted text, the adapted text's limit blocks nothing: a Reddit post with `platformConfigs.reddit.content`, or an image or link post, whose body is the media address; YouTube and Pinterest with `description`; TikTok with `caption`; Lemmy with `body`. A title taken from the text is fitted and checked all the same.

Twitter (X) and Mastodon are counted by functions the host supplies through `MultiChannelPostTool.setSuppliedCounts` (see [Supplied counts](#supplied-counts-for-x-and-mastodon)). Without them, a `twitter` or `mastodon` post is reported as an error and the other platforms go on.

Instagram requires image URLs. YouTube and TikTok require a video URL. Pinterest requires `boardId` and a media URL. Lemmy requires `communityId`. Missing required platform arguments produce a per-platform error before the executor runs.

## Counting and fitting

The package exports two pure functions, with no network call and no clock. Counting is separate from sending: neither posts anything.

```ts
import { countText, fitText } from '@framers/agentos-ext-tool-multi-channel-post';

countText('Hello 👋', { network: 'bluesky' });
// { count: 7, limit: 300, unit: 'graphemes' }

const fit = fitText(
  {
    required: 'Launch day:',
    optional: 'Our new release adds offline mode, faster sync and a redesigned editor for every plan.',
    links: ['https://example.com/launch?utm_source=feed#signup'],
    tags: [{ text: '#launch', required: false }],
    disclosures: [{ text: 'Paid partnership with Acme', required: true }],
    omission: '...',
  },
  { network: 'bluesky' },
);
// fit.text, fit.count, fit.limit, fit.unit, fit.fits, fit.omitted and, when the required parts alone are over the limit,
// fit.overflow and fit.overflows
```

`countText(text, destination, supplied?)` counts a finished text, tags and disclosures included, and returns `{ count, limit, unit }`. The text fits when `count` is at most `limit`.

`fitText(parts, destination, supplied?)` assembles the parts in this order: the required text; the optional text; each web address after a space; the tags after a space (`tagPlacement: 'inline'`, the default) or a blank line (`'footer'`); the disclosures after a blank line. It reserves the required text, every web address (with its query and fragment) and the tags and disclosures marked `required: true` first. It then adds whole words of the optional text from its start, followed by `omission` when words are left out (after a space when the last kept word holds a web address, so a link detector reads the same address), and, when every word fits, the optional disclosures and then the optional tags in order until one does not fit. Words are runs of graphemes between whitespace, so a joined emoji, an accent written as two code points and a web address are never split. A run in a script written without spaces (Chinese, Japanese, Thai, Lao, Khmer, Burmese) is split further at the word boundaries `Intl.Segmenter` finds, each word keeping the punctuation after it, and a hashtag or mention mark (`#`, `＃`, `@`, `＠`) staying with the word after it. Such a run is never split after the start of a hashtag that starts the run or follows a character other than a letter, a mark or a digit, of a mention with a domain (`@user@domain`) placed the same way, of a web address with a scheme, or of a host without a scheme that Bluesky links: ASCII letters and digits in labels between dots, at the run's start or after `(` or a no-break space, ending in a top-level domain. From there the run is kept whole, as Bluesky reads a hashtag and a link to the next whitespace ([rich-text util.ts](https://unpkg.com/@atproto/api@0.13.35/src/rich-text/util.ts)), Mastodon reads an address with a scheme to it ([twitter_regex.rb](https://github.com/mastodon/mastodon/blob/v4.3.2/config/initializers/twitter_regex.rb#L11)) and the domain of a mention into any script ([account.rb](https://github.com/mastodon/mastodon/blob/v4.3.2/app/models/account.rb#L71-L72)). A `#` after a letter, as in `C#`, a mention without a domain, and a name with a dot that ends in no top-level domain, such as `Node.js`, are kept whole and the run is split around them. A text that fits whole comes back exactly as assembled, its spacing included; one over the limit only by the whitespace after its last word keeps every word, and optional text that is only whitespace is left out. The result carries the exact final `text`, its `count`, the `limit`, the `unit`, `fits`, and in `omitted` the optional text from the first word left out and the optional tags and disclosures left out. When the required parts alone are over the limit, the result holds them unshortened, with `fits: false`, the amount over in `overflow` (in the unit reported), and in `overflows` each measure they are over with its own `count`, `limit`, `unit` and `overflow`: a Bluesky text can be over both its graphemes and its bytes.

A `destination` names the `network` by the tool's platform name (`x` is read as `twitter`), and the `field` the text fills: `text` (the default), `title` for Reddit, YouTube and Pinterest titles and Lemmy post names, or `caption` for a Telegram photo caption. Mastodon also takes the `spoilerText` sent with the status. A field the network does not have throws.

| Network | Field | Limit | Unit | Source |
| --- | --- | --- | --- | --- |
| `bluesky` | text | 300 and 3,000 | graphemes, and UTF-8 bytes | [app.bsky.feed.post](https://github.com/bluesky-social/atproto/blob/941254a16eff3521541b00235d0fce711bdf7b22/packages/api/lexicons/app/bsky/feed/post.json#L13-L18), [Lexicon](https://atproto.com/specs/lexicon) |
| `twitter` | text | supplied | supplied | the host's count function and limit |
| `mastodon` | text | the instance's `maxCharacters` | Mastodon's count, each web address at the instance's `charactersReservedPerUrl` | `countMastodonCharacters` and the instance's limits, supplied by the host |
| `telegram` | text, caption | 4,096 for a message, 1,024 for a photo caption | UTF-16 code units | [Bot API](https://core.telegram.org/bots/api#sendmessage) |
| `discord` | text | 2,000 | UTF-16 code units | [Create Message](https://docs.discord.com/developers/resources/message) |
| `threads` | text | 500 | UTF-16 code units, each emoji as its UTF-8 bytes | [Threads posts](https://developers.facebook.com/docs/threads/posts) |
| `farcaster` | text | 320 | UTF-8 bytes | [Farcaster protocol](https://github.com/farcasterxyz/protocol/blob/5a84018711f6684b3428d76080baa37cfb28d23d/docs/SPECIFICATION.md#L314-L315) |
| `instagram` | text | 2,200 | UTF-16 code units | [IG User Media](https://developers.facebook.com/docs/instagram-platform/instagram-graph-api/reference/ig-user/media) |
| `tiktok` | text | 2,200 | UTF-16 code units | [Direct Post reference](https://developers.tiktok.com/doc/content-posting-api-reference-direct-post) |
| `pinterest` | text, title | 800, title 100 | code points | [Pinterest API](https://github.com/pinterest/api-description/blob/5c6c1fc9a6dbdee1df537f3f805f09262c496917/v5/openapi.yaml#L53128-L53160) |
| `linkedin` | text | 3,000 | UTF-16 code units | the tool's earlier number; the [Posts API](https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/posts-api) names none |
| `facebook` | text | 63,206 | UTF-16 code units | the tool's earlier number; the [Page feed reference](https://developers.facebook.com/docs/graph-api/reference/page/feed) names none |
| `reddit` | text, title | 40,000, title 300 | UTF-16 code units | the tool's earlier numbers, not confirmed from Reddit's documentation |
| `youtube` | text, title | 5,000, title 100 | UTF-16 code units | [Videos resource](https://developers.google.com/youtube/v3/docs/videos) |
| `lemmy` | text, title | 50,000, name 200 | UTF-16 code units, name in code points | [Lemmy 0.19.22](https://github.com/LemmyNet/lemmy/blob/0.19.22/crates/utils/src/utils/validation.rs#L150-L168) |
| `devto`, `medium` | text | 100,000 | UTF-16 code units | the tool's earlier number; neither API names a limit |
| any other | text | 5,000 | UTF-16 code units | the tool's earlier number |

Where a platform's page says "characters" without naming a unit, the text is counted in UTF-16 code units, which no other reading of "characters" exceeds, so a text that fits here fits the platform's own count. Where Bluesky's two limits differ, the result reports the one closer to its limit.

### Supplied counts for X and Mastodon

The package holds no count of its own for X or Mastodon. Pass them as the third argument to `countText` and `fitText`, and to the tool through `setSuppliedCounts`. Counting or fitting for either without its count throws an error that says so.

```ts
import { countMastodonCharacters, MastodonService } from '@framers/agentos-ext-channel-mastodon';
import { countText, MultiChannelPostTool } from '@framers/agentos-ext-tool-multi-channel-post';

const preview = await new MastodonService().verifyAccount(credentials);
if (preview.outcome === 'refused') throw new Error(preview.message);

const counts = {
  // X: your weighted count function and the account's limit.
  twitter: { count: weightedLength, limit: 280 },
  // Mastodon: the Mastodon package's own count and the instance's limits, as they are.
  mastodon: { count: countMastodonCharacters, limits: preview.limits },
};

countText('Read https://example.com/launch', { network: 'mastodon', spoilerText: 'Spoilers' }, counts);

const tool = new MultiChannelPostTool();
tool.setSuppliedCounts(counts);
```

`twitter` takes `{ count: (text) => number, limit }`. `mastodon` takes `{ count, limits }`, where `count` is called as `count(text, limits, spoilerText)` and `limits.maxCharacters` is the limit, so the Mastodon package's `countMastodonCharacters` and `MastodonInstanceLimits` fit it unchanged and a preview counts as the send check does. This package does not import the Mastodon package, which would make it and its dependencies required.

### Changes for callers of earlier releases

- A `twitter` or `mastodon` post needs the counts from `setSuppliedCounts`; without them, that platform's result is an error, in a dry run too.
- A version in `adaptations` over its platform's limit is an error for that platform, where earlier releases sent it.
- A cut ends after a whole word, followed by `...` (after a space when that word holds a web address); a single word longer than the limit is never cut, so that platform's result is an error. Text written without spaces, such as Japanese or Thai, is cut between its words.
- Limits follow each platform's page and unit: Pinterest's description holds 800 code points, Telegram 4,096 (1,024 for a photo caption), Discord 2,000, Lemmy's body 50,000, Threads counts each emoji as its UTF-8 bytes and other text in UTF-16 code units, Farcaster counts UTF-8 bytes and Bluesky graphemes.
- A title taken from the content ends after a whole word; when not even its first word fits, the error names the setting to supply, in a dry run too.
- A Lemmy post name taken from the content is on one line, and one under 3 code points is an error, where earlier releases sent it.

## License

Apache-2.0

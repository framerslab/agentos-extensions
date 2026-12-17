# Stock Media Extension for AgentOS

Two tools that find licensed stock photos and video clips through a stock media API. Every result carries its files, the credit to show, its licence, and schema.org fields for the page that shows it.

You name the API. The pack comes with no address and no key, and it sends requests to `STOCK_API_URL` alone: it never calls a photo library itself.

## Install

```bash
npm install @framers/agentos-ext-stock-media
```

## Configure

```bash
export STOCK_API_URL=https://stock.example.com/v1
export STOCK_API_KEY=your-key
```

| Setting | Secret | Option | Notes |
|---|---|---|---|
| `STOCK_API_URL` | `stock.apiUrl` | `apiUrl` | The API's base address. It has no default. It is `https`, or `http` on this machine, with no name, password, query or fragment in it, not even an empty `?` or `#` |
| `STOCK_API_KEY` | `stock.apiKey` | `apiKey` | Sent in the `X-API-Key` header, from the server alone. Never put it in a browser |

An option wins over a secret, and a secret over the environment. Options go in the pack's manifest entry, and secrets in the manager's `secrets`. Without both settings the tools are there and answer that they are not configured, naming the one that is missing.

```typescript
import { ExtensionManager } from '@framers/agentos';

const extensions = new ExtensionManager({
  manifest: { packs: [{ package: '@framers/agentos-ext-stock-media' }] },
});
await extensions.loadManifest();
```

## `stock_search`

Finds photos or clips by words. The table lists its arguments, and the block under it shows the `output` of a successful call, `{ success: true, output }`.

| Argument | Values |
|---|---|
| `query` | 1 to 100 characters. Required |
| `kind` | `photo` (the default) or `video` |
| `orientation` | `landscape`, `portrait` or `square` |
| `size` | The shorter side of the largest file: `small` is 720 pixels or more, `medium` 1080, `large` 2160 |
| `minSeconds`, `maxSeconds` | The length of a clip |
| `sources` | The sources to search, by the API's names, such as `pexels`. All of them when left out |
| `perSource` | 5 (the default), 10, 20 or 40 items of each source |
| `page` | From 1 |

```jsonc
{
  "query": "rain",
  "kind": "photo",
  "page": 1,
  "nextPage": 2,          // there once a source has more
  "complete": true,       // every source answered, and every row could be read
  "items": [ /* below */ ],
  "notices": [{ "source": "pexels", "text": "Photos and videos provided by Pexels", "url": "https://www.pexels.com" }],
  "sources": [{ "id": "pexels", "state": "fresh" }]
}
```

A `note` says in words what to know of a page that is empty, partial or shorter than the API's answer.

## `stock_item`

Reads one item again by the `source`, `kind` and `id` a search gave. The output is `{ item, notices, state }`, where `state` is `fresh`, or `stale` for an older answer.

## An item

```jsonc
{
  "id": "101",
  "source": "pexels",
  "kind": "photo",
  "title": "Rain on a city street",
  "page": "https://www.pexels.com/photo/rain-101/",
  "maker": { "name": "Ana Example", "url": "https://www.pexels.com/@ana-example" },
  "width": 4000,
  "height": 2252,
  "sizes": [{ "url": "https://images.pexels.com/photos/101/full.jpeg", "width": 4000, "height": 2252, "mime": "image/jpeg" }],
  "credit": { "text": "Photo by Ana Example on Pexels", "url": "https://www.pexels.com/photo/rain-101/" },
  "licence": { "id": "pexels-license", "name": "Pexels License", "url": "https://www.pexels.com/license/" },
  "seo": {
    "alt": "Rain on a city street",
    "jsonLd": {
      "@context": "https://schema.org",
      "@type": "ImageObject",
      "name": "Rain on a city street",
      "contentUrl": "https://images.pexels.com/photos/101/full.jpeg",
      "license": "https://www.pexels.com/license/",
      "acquireLicensePage": "https://www.pexels.com/photo/rain-101/",
      "creditText": "Photo by Ana Example on Pexels",
      "creator": { "@type": "Person", "name": "Ana Example", "url": "https://www.pexels.com/@ana-example" }
    }
  }
}
```

`sizes` runs from the smallest file to the largest and holds at least one. A file's `width` and `height` are there when the API knows them. A clip also has `seconds`, and its `jsonLd` is a `VideoObject`. `preview`, `use` and `addressesExpireAt` are there when the API gives them. `use` says whether the licence asks for the credit, where it goes, and whether the file may only be shown from its own address.

### Showing an item

- Show `credit.text`, linked to `credit.url`, where the item's `use.creditWhere` puts it: beside the item for `beside`, and in the credits of the programme that uses it for `programme`. With neither, show it beside the item, or inside a video in the written credits. Never put a credit on the picture of a video, and skip an item whose credit cannot go where it asks.
- Show a file whose `use.hotlinkOnly` is true from its `url`, and never from a copy.
- Show the `notices` beside the results, and beside an item `stock_item` read.
- Show whatever else `credit` holds, such as disclaimers or the credits of works the item is made from.
- Write `seo.alt` as the picture's alternative text and `seo.jsonLd` as a JSON-LD script, on a page search engines can read. The fields are those of [Google's image licence metadata](https://developers.google.com/search/docs/appearance/structured-data/image-license-metadata), which covers pictures. A clip has the same schema.org fields, and Google's page says nothing of them.

Both `seo` fields hold plain values, and a title can hold any characters. Let the page's template escape `alt`, and write the script so that no `<` can end it:

```typescript
const jsonLd = { ...item.seo.jsonLd, contentUrl: shown.url }; // the address of the file the page shows
const script = JSON.stringify(jsonLd).replace(/</g, '\\u003c');
// <script type="application/ld+json">${script}</script>
```

### What is left out

- An item the API marks `mustSave`, which may only be shown from a saved copy. The pack saves none, and the `note` counts them.
- A row with no readable file, credit, licence or page, with terms of use that cannot be read, or whose addresses or rights have run out. The page then has `complete: false`.

## When a search fails

A failure is `{ success: false, error, details }`, and never an empty list. `details` has a `code`, a `retryAt` when the API or the pack gives a time, and the `sources` with how each one answered. Only an unexpected error comes without `details`.

| `code` | Meaning | What waits |
|---|---|---|
| `NOT_CONFIGURED` | A setting is missing, or the address is not one to send a key to | Nothing is sent |
| `INCOMPLETE` | The page is partial and has no item to give: a source gave no answer and the others had nothing, or no row the API gave could be read. The error names each source that failed with its reason, such as `limited`, `budget` or `timeout`, and counts the rows that could not be read | That question, until `retryAt`, when every source that failed gave a time. Else nothing, unless another read's wait holds the question, whose time `retryAt` then names |
| `SOURCES_UNAVAILABLE` | No source answered | That question, until `retryAt` |
| `TOO_MANY_REQUESTS` | The key has asked too often | Every read, until `retryAt`: the time the answer names, else its `Retry-After`, else a minute. A `Retry-After` of 0 holds nothing when the answer names no time |
| `KEY_REQUIRED` | The API refused the key | Every read, until `retryAt`, which is found as for `TOO_MANY_REQUESTS` |
| `NO_ANSWER` | No connection, no answer in ten seconds, or an answer that is not the API's | Every read, until its `Retry-After`, else for a minute |
| `INVALID_REQUEST` | The API refused an argument. The error names it | Nothing |
| `ITEM_NOT_FOUND`, `NEEDS_SAVED_COPY`, `BAD_ANSWER` | No such item; one that needs a saved copy; another item, or one that cannot be read | Nothing |

A read that waits is answered with the same failure and sends nothing. When a question and the key both wait, its failure is that of the wait that ends last, whichever answer came last, so its `retryAt` is the time the question can be asked again. The pack remembers the waits of up to 1,000 questions. All packs in a process with the same address and key share the wait. The pack never goes round a limit: it asks no photo library directly, whatever the API answers.

## The API it calls

The pack works with any server that answers these two routes under its base address, with the key in `X-API-Key`:

| Route | Answer's `data` |
|---|---|
| `GET /search?q&kind&orientation&size&minSeconds&maxSeconds&sources&perSource&page` | `{ kind, page, complete, sources, notices, items }` |
| `GET /items/:source/:kind/:id` | `{ state, item, notices }` |

An answer is `{ "success": true, "data": … }` or `{ "success": false, "error": { "code", "field", "retryAt", "sources" } }`, with `Retry-After` on a 429 or 503.

- A source in `sources` is `{ id, state, reason, retryAt, nextPage }`. Its `state` is `fresh`, `stale`, `failed` or `off`.
- A notice is `{ source, text, url }`.
- An item has the fields shown above except `seo`, which the pack writes. Its `sizes` run from the smallest file to the largest. It also has `mustSave`, which is `false` when the item may be shown as it is. `addressesExpireAt`, `rightsExpireAt`, `origin` (`{ id, name, type }`, the catalogue an item comes from) and `credit.copyright` are read when present. A file with `role: "preview"` is a sample and is not given.
- Every address is `https`.

## From code

The client is exported, for a host or another pack that searches without an agent:

```typescript
import { stockClient, StockError } from '@framers/agentos-ext-stock-media';

const stock = stockClient({ url: process.env.STOCK_API_URL, key: process.env.STOCK_API_KEY });
try {
  const { items, note } = await stock.search({ query: 'rain', kind: 'video', maxSeconds: 20 });
} catch (error) {
  if (error instanceof StockError) console.error(error.code, error.message, error.retryAt);
}
```

A caller that shows every item with its credit beside it passes `besideOnly: true`: items whose credit goes in the credits of a programme are then left out and counted in the `note`, and a partial page left with nothing fails as `INCOMPLETE`. The wait that failure starts holds only the searches that pass `besideOnly`, since one that keeps those items has something to show. `@framers/agentos-ext-image-search` uses the client this way for its `stock` provider.

## License

Apache-2.0

# Image Search Extension for AgentOS

Stock photo search through a stock media API, or across Pexels, Unsplash, and Pixabay with your own keys.

## Installation

```bash
npm install @framers/agentos-ext-image-search
```

## Configuration

Set one or more of your own keys:

```bash
export PEXELS_API_KEY=your-key
export UNSPLASH_ACCESS_KEY=your-key
export PIXABAY_API_KEY=your-key
```

Or set a stock media API, which takes both of these. The address has no default:

```bash
export STOCK_API_URL=https://stock.example.com/v1
export STOCK_API_KEY=your-key
```

The options are `pexelsApiKey`, `unsplashApiKey`, `pixabayApiKey`, `stockApiUrl` and `stockApiKey`; the secrets are `pexels.apiKey`, `unsplash.apiKey`, `pixabay.apiKey`, `stock.apiUrl` and `stock.apiKey`. [`@framers/agentos-ext-stock-media`](https://github.com/framerslab/agentos-extensions/tree/master/registry/curated/media/stock-media#the-api-it-calls) describes the API and is the client used here.

## Tool: image_search

**Input:**
- `query` (string, required) -- Search query
- `provider` (string: pexels/unsplash/pixabay/auto, default: auto) -- Image provider. `stock` is offered too once both stock settings are set.
- `limit` (number, 1-10, default: 3) -- Number of results
- `orientation` (string: landscape/portrait/square) -- Image orientation

**Output:** Array of images with `url`, `thumbnailUrl`, `photographer`, `attribution`. Show the attribution with every image.

Auto mode takes the first provider that is set, in this order: the stock API, Pexels, Unsplash, Pixabay. It asks that one alone and does not go on to the next when it fails.

## With the stock API

Once both `STOCK_API_URL` and `STOCK_API_KEY` are set, every search goes through that API:

- A direct provider's name picks that source of the API. `provider: "pexels"` searches the API's `pexels` source and sends nothing to Pexels.
- No photo library is asked directly, also when the API answers that a source is at its limit or its budget is spent, refuses the key, or gives no answer. The call then fails with the reason and, in `details.retryAt`, the time to ask again. A failed search is never an empty list.
- To search with your own keys again, unset either setting.

Each image then also has `page`, `credit` (text and the address to link it to), `licence`, `seo` (alternative text and schema.org `ImageObject` fields with the licence) and, when the API names them, its terms of `use`: whether the licence asks for the credit, where it goes, and whether the file may only be shown from its `url`. The output has `complete`, `notices` to show beside the results (the tool tells the agent to show them: a source can ask for its name and a link wherever its results are shown), and a `note` for a list that is empty or partial. `url` is the smallest file at least 1200 pixels wide, or the largest there is. `width` and `height` are that file's, and one is missing when the API does not know it. Photos that may only be shown from a saved copy are left out, and so are photos whose `use.creditWhere` puts the credit in the credits of a programme rather than beside the image. The `note` counts both. [How to show an item](https://github.com/framerslab/agentos-extensions/tree/master/registry/curated/media/stock-media#showing-an-item) covers the credit and the markup.

## License

Apache-2.0 - Frame.dev

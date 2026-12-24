---
name: 9router-web-tool
description: Unified web search and URL fetch via 9Router. Dispatches web search to 9router-web-search and URL extraction or page reading to 9router-web-fetch.
---

# 9router-web-tool

Entry point for web operations via 9Router (`POST $NINEROUTER_URL`).

## Routing

- **Search queries** (find pages, discover articles, search public posts): dispatch to `9router-web-search`.
- **Fetch URLs** (extract content, convert URL to markdown, scrape article text): dispatch to `9router-web-fetch`.

## Provider selection

1. Send `Authorization: Bearer $NINEROUTER_KEY` with 9Router requests.
2. Get providers from `GET $NINEROUTER_URL/v1/models/web`: choose kind `webSearch` for search or `webFetch` for fetch.
3. Send the bare provider name as `model`, stripping `/search` or `/fetch` from its listed ID (for example, `tavily` for search or `jina-reader` for fetch).
4. On an "Unknown provider" error or empty results, try the next listed provider of the same kind.

For search-then-fetch, search first, pick a relevant result URL, then fetch it.

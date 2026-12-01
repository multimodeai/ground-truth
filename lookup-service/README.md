# Ground Truth hadith lookup service

A small Cloudflare Worker that answers one question for the Ground Truth browser extension, command-line checker and MCP server: **does this Sunnah.com hadith reference exist, and what is its text?** It exists so that no copy of Ground Truth has to carry a Sunnah.com API key, which Sunnah.com does not allow ("Please don't bundle this API key with your app").

## What it does

- **One endpoint:** `GET /v1/refs?refs=bukhari:1,muslim:809%20a`. The answer has the same shape as Sunnah.com's own `/v1/hadiths/refs`: `{ count, missing, unavailable, data }`, where `data` holds each found hadith's numbers, English and Arabic text, chapter title and grades (with their graders).
- **At most 20 references per request**, each `collection:number` in a collection Ground Truth checks (`bukhari`, `muslim`, `abudawud`, `tirmidhi`, `nasai`, `ibnmajah`, `adab`, `riyadussalihin`, `bulugh`). Anything else is refused with HTTP 400.
- **No browse, list or search endpoint.** It answers only for the references asked, so it cannot be used to page through a collection ("Do not mass scrape or reproduce entire books or collections").
- **Its own copy, refreshed every 30 days**, in Cloudflare KV, as Sunnah.com recommends ("make your own cache or database to serve your app", refreshed at least monthly). A "missing" answer is re-asked after 7 days, since a correction can add a number. Entries nobody asks for again drop out after 60 days. Only references nobody has asked for recently reach Sunnah.com.
- **If Sunnah.com cannot be reached**, a cached copy is served even if older than 30 days (each record carries its `fetchedAt` date), and uncached references come back under `unavailable`, never under `missing`.
- **Rate-limited per address:** 30 requests a minute (Cloudflare's rate-limiting binding).
- **No request logs.** Nothing in `src/index.js` logs a reference or an address, and Workers observability is off in `wrangler.toml`. Do not add a Logpush job.
- **Open CORS**, so the extension's background script can call it without a new site permission.

## Tests

```bash
node --test test/worker.test.js
```

Offline: Sunnah.com is replaced by responses recorded on 2026-12-01 (`../test/fixtures/sunnah-refs.json`), and any unplanned network call fails the test.

## Deploying (needs the owner's go-ahead; not done yet)

You need the Cloudflare account that will run it and the Sunnah.com API key.

1. **Check the address.** The extension and the npm package expect `https://hadith-lookup.multimodeai.com` (`LOOKUP_SERVICE_URL` in `extension/background.js`, `DEFAULT_LOOKUP_URL` in `mcp-server/lookup.js`, `routes` in `wrangler.toml`). That needs the `multimodeai.com` zone on this Cloudflare account. If it runs somewhere else (for example a `workers.dev` address), change all three before releasing the extension or the package.
2. **Log in:** `npx wrangler@4 login`
3. **Create the cache** and paste the printed id into `wrangler.toml` (`REPLACE_WITH_KV_NAMESPACE_ID`):
   `npx wrangler@4 kv namespace create HADITH_CACHE`
4. **Set the key as a secret** (it is prompted for, never typed on the command line or saved in a file):
   `npx wrangler@4 secret put SUNNAH_API_KEY`
5. **Deploy:** `npx wrangler@4 deploy` (from this folder)
6. **Smoke test, a handful of requests:**
   `curl 'https://hadith-lookup.multimodeai.com/v1/refs?refs=bukhari:1,muslim:809%20a,muslim:5027'`
   should list `bukhari:1` and `muslim:809 a` under `data` and `muslim:5027` under `missing`. Then `node ../mcp-server/cli.js check "Sahih Muslim 5027"` from the repo should say "Sahih Muslim has no hadith numbered 5027 on Sunnah.com".

## Costs and limits

- Cloudflare's free plan: 100,000 Worker requests a day; KV 100,000 reads and **1,000 writes a day**. Every newly cached reference is one write, so on the free plan at most about 1,000 new references a day get cached; past that, answers still work (straight from Sunnah.com) but are not saved. The $5-a-month Workers paid plan removes that ceiling in practice.
- Sunnah.com's key allows 5 requests a second and 5,000 a day. Each request to this service makes at most one request to Sunnah.com, and only for references not already cached. If Sunnah.com refuses (rate limit), affected references come back `unavailable` and the checkers say "reference check unavailable".

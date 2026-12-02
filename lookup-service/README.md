# Ground Truth hadith lookup service

A small Cloudflare Worker that answers one question for the Ground Truth browser extension, command-line checker and MCP server: **does this Sunnah.com hadith reference exist, and what is its text?** It exists so that no copy of Ground Truth has to carry a Sunnah.com API key, which Sunnah.com does not allow ("Please don't bundle this API key with your app").

## What it does

- **One endpoint:** `GET /v1/refs?refs=bukhari:1,muslim:809%20a`. The answer has the same shape as Sunnah.com's own `/v1/hadiths/refs`: `{ count, missing, unavailable, data }`, where `data` holds each found hadith's numbers, English and Arabic text, chapter title and grades (with their graders).
- **At most 20 references per request**, each `collection:number` in one of the six books Ground Truth checks (`bukhari`, `muslim`, `abudawud`, `tirmidhi`, `nasai`, `ibnmajah`). Anything else is refused with HTTP 400.
- **No browse, list or search endpoint.** It answers only for the references asked, one hadith per reference, with the same text Sunnah.com publishes on its own site and in its own public download.
- **What the limits do and do not stop:** one address can still fetch about 200 hadiths a minute (10 requests of 20 references). That is enough for a person checking pages many times over, but a determined person who already knows the numbers could copy a collection over some hours: about 3 hours for all six books (roughly 34,000 hadiths, see below), from one address, with no key.
- **Its own copy of the six books, in Cloudflare D1** (`schema.sql`), as Sunnah.com recommends ("make your own cache or database to serve your app", refreshed at least monthly). An ordinary check reads the copy and does not call the Sunnah.com API. Once a collection has had a complete pass, a number the copy does not hold is answered `missing`.
- **Filled and refreshed on a schedule** (the cron in `wrangler.toml`, every 2 minutes). Each run fetches at most one page of 100 hadiths from Sunnah.com's list endpoint (`/v1/hadiths?collection=...&limit=100&page=...`), so at most 720 requests a day, far under the key's 5 a second and 5,000 a day. A full pass of the six books takes about 12 hours. Each collection is fetched again 30 days after its last complete pass, and hadiths Sunnah.com no longer lists are dropped at the end of the pass. Each record carries its `fetchedAt` date.
- **Before the first pass is complete**, a reference in a collection not yet copied is asked from Sunnah.com directly, behind a backstop: the `UPSTREAM_BUDGET` rate limit, 3 calls a minute with one key for every caller. Cloudflare counts that limit per location, so it limits each location, not the worldwide total; what keeps the key's daily budget safe is the copy. Past the limit, or if Sunnah.com cannot be reached, such references come back under `unavailable` (never `missing`) and the checkers show "reference check unavailable" with an "Open on Sunnah.com" link. Without the binding, checks never call Sunnah.com.
- **Rate-limited per address:** 10 requests a minute (Cloudflare's rate-limiting binding).
- **Nothing is cached by browsers:** every answer is sent with `Cache-Control: no-store`, so an "unavailable" answer never sticks in a browser, and the extension keeps nothing beyond the open page.
- **No request logs.** Nothing in `src/index.js` logs a reference or an address, and Workers observability is off in `wrangler.toml`. Do not add a Logpush job.
- **Open CORS**, so the extension's background script can call it without a new site permission.

## Tests

```bash
node --test test/worker.test.js
```

Needs Node 22.13 or later: the copy is tested on a real SQLite database (Node's built-in `node:sqlite`, the engine D1 runs on) with `schema.sql` applied. Offline: Sunnah.com is replaced by recorded responses (`../test/fixtures/sunnah-refs.json`, which notes when each was recorded), and any unplanned network call fails the test.

## Deploying (needs the owner's go-ahead; not done yet)

You need the Cloudflare account that will run it and the Sunnah.com API key. Before deploying, confirm the per-address limit (10 requests a minute, `RATE_LIMITER` in `wrangler.toml`) against Sunnah.com's reply to the owner's email.

1. **Check the address.** The extension and the npm package expect `https://hadith-lookup.multimodeai.com` (`LOOKUP_SERVICE_URL` in `extension/background.js`, `DEFAULT_LOOKUP_URL` in `mcp-server/lookup.js`, `routes` in `wrangler.toml`). That needs the `multimodeai.com` zone on this Cloudflare account. If it runs somewhere else (for example a `workers.dev` address), change all three before releasing the extension or the package.
2. **Log in:** `npx wrangler@4 login`
3. **Create the database** and paste the printed id into `wrangler.toml` (`REPLACE_WITH_D1_DATABASE_ID`):
   `npx wrangler@4 d1 create ground-truth-hadith`
4. **Create its tables:** `npx wrangler@4 d1 execute HADITH_DB --remote --file=schema.sql`
5. **Set the key as a secret** (it is prompted for, never typed on the command line or saved in a file):
   `npx wrangler@4 secret put SUNNAH_API_KEY`
6. **Deploy:** `npx wrangler@4 deploy` (from this folder). The scheduled fill starts on its own.
7. **Watch the fill:** `npx wrangler@4 d1 execute HADITH_DB --remote --command "SELECT * FROM fill"` shows each collection's progress; all six have a `completed_at` after about 12 hours.
8. **Smoke test, a handful of requests:**
   `curl 'https://hadith-lookup.multimodeai.com/v1/refs?refs=bukhari:1,muslim:809%20a,muslim:5027'`
   should list `bukhari:1` and `muslim:809 a` under `data` and `muslim:5027` under `missing`. Then `node ../mcp-server/cli.js check "Sahih Muslim 5027"` from the repo should say "Sahih Muslim has no hadith numbered 5027 on Sunnah.com".

## Costs and limits (Cloudflare free plan)

- **Worker:** 100,000 requests a day; the schedule adds 720.
- **D1 storage:** 500 MB per database. Estimated copy: about 66 MB (see below).
- **D1 writes:** 100,000 rows a day. A pass writes one row per hadith, at most about 72,000 a day while it runs; checks write nothing.
- **D1 reads:** 5 million rows a day. A check reads at most 20 hadith rows plus 6 progress rows.
- **Sunnah.com key:** 5 requests a second and 5,000 a day. The fill uses at most 720 a day; direct calls from checks happen only before the first pass is complete, behind the backstop above.

## How the copy is filled (decided 1 Dec 2026)

The copy is filled by paging Sunnah.com's API with the owner's key, not from Sunnah.com's SQL download (`https://sunnah.com/HadithTable.sql.gz`). On 1 Dec 2026 the download answered a script with HTTP 403 and a Cloudflare browser check (`cf-mitigated: challenge`). A monthly refresh cannot pass that unattended, and getting around the check is not something this service should do.

The list endpoint and its 100-a-page maximum come from Sunnah.com's public API code (`main.py` in `github.com/sunnah-com/api`). The records it returns have the same shape as `/v1/hadiths/refs`.

Sizes, measured on the nine hadiths recorded on 2026-12-01 and trimmed the way the service stores them: 1,948 bytes a hadith on average, 3,396 at most. The six books hold roughly 34,000 hadiths, so the copy is about 66 MB, and 115 MB even if every hadith were as long as the longest recorded one. Both fit D1's free 500 MB per database. A pass is about 345 pages, so it fits the key's daily limit many times over.

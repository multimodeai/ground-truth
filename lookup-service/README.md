# Ground Truth hadith lookup service

A small Cloudflare Worker that answers one question for the Ground Truth browser extension, command-line checker and MCP server: **does this Sunnah.com hadith reference exist, and what is its text?** It exists so that no copy of Ground Truth has to carry a Sunnah.com API key, which Sunnah.com does not allow ("Please don't bundle this API key with your app").

## What it does

- **One lookup endpoint:** `GET /v1/refs?refs=bukhari:1,muslim:809%20a`. The answer has the same shape as Sunnah.com's own `/v1/hadiths/refs`: `{ count, missing, unavailable, data }`, where `data` holds each found hadith's numbers, English and Arabic text, chapter title and grades (with their graders).
- **At most 20 references per request**, each `collection:number` in one of the six books Ground Truth checks (`bukhari`, `muslim`, `abudawud`, `tirmidhi`, `nasai`, `ibnmajah`). Anything else is refused with HTTP 400.
- **No browse, list or search endpoint.** It answers only for the references asked, one hadith per reference, with the same text Sunnah.com publishes on its own site and in its own public download.
- **One progress endpoint:** `GET /v1/status` shows, for each of the six books, whether its copy is complete, how far the current pass has got (books done, hadiths written), the hadith numbers it answers `unavailable` because Sunnah.com could not serve one of them (see below), and how Sunnah.com last answered the fill: the HTTP status, a short reason when it failed (`http 403`, `timeout`, ...) and how many requests have failed since the fill last got data (`failuresInARow`; a check answered in between, see below, does not reset it). It holds no hadith text, no reference anyone asked for and no address. If `failuresInARow` keeps growing, the fill is stuck and the reason says why. It is rate-limited like `/v1/refs`.
- **What the limits do and do not stop:** one address can still fetch about 200 hadiths a minute (10 requests of 20 references). That is enough for a person checking pages many times over, but a determined person who already knows the numbers could copy a collection over some hours: about 3 hours for all six books (roughly 34,000 hadiths, see below), from one address, with no key.
- **Its own copy of the six books, in Cloudflare D1** (`schema.sql`), as Sunnah.com recommends ("make your own cache or database to serve your app", refreshed at least monthly). An ordinary check reads the copy and does not call the Sunnah.com API. Once a collection has had a complete pass, a number the copy does not hold is answered `missing` (except in a book where Sunnah.com could not serve a hadith, see below).
- **Filled and refreshed on a schedule** (the cron in `wrangler.toml`, every minute). Each run makes at most one request to Sunnah.com, through the two routes its API has for this: a collection's list of books (`/v1/collections/{collection}/books?limit=100&page=...`), then each book's hadiths, 100 at a time (`/v1/collections/{collection}/books/{bookNumber}/hadiths?limit=100&page=...`). A full pass of the six books is about 540 requests and takes about 9 hours (numbers below); after that nothing is fetched until a collection is due again. Each collection is fetched again 30 days after its last complete pass, and hadiths Sunnah.com no longer lists are dropped at the end of the pass. Each record carries its `fetchedAt` date.
- **Hadiths Sunnah.com cannot serve are skipped, never guessed at.** On 6 Dec 2026 Sunnah.com answered Bukhari 6940 with an internal error (HTTP 200 with an `error` body and no data), on its own and in any page holding it. Sunnah.com gives the same answer when it is overloaded, so the rule is: **an error only counts against a page when it comes right after Sunnah.com answered correctly.** After any failed request for hadiths, the fill asks for the collection's list of books as a check, and asks for the hadiths again only once that check is answered; after an error that counted, it first waits 5 minutes, and waits 5 minutes between checks that fail. While Sunnah.com fails every request, the checks fail too, so nothing counts and nothing moves. A page with two errors that count is asked for again in pages of 10, then one hadith at a time, and a single hadith with two (at least 5 minutes apart, each right after a correct answer) is skipped. There is no cap on skips, so a collection with many broken hadiths still finishes and the next collection is not held up. The skipped hadith's book is remembered: a number in that book's range that the copy lacks is answered `unavailable`, never `missing`, and a refresh keeps the copy it already had of that book. Any other failure (no answer, a timeout, HTTP 429 or 5xx) never counts and is only retried.
- **The limit of that rule: a partial outage can skip a few real hadiths.** An outage where Sunnah.com fails every request skips nothing. In a partial outage, where Sunnah.com fails only some requests (say half of them for half an hour), an error can land twice on the same hadith right after a check that got through, and that hadith is skipped. On a first fill it then answers `unavailable`, never `missing` (the checkers show "reference check unavailable" with an "Open on Sunnah.com" link), until the next pass of that collection 30 days later fetches it again; on a refresh, the copy keeps the version it already had. `/v1/status` shows how many hadiths the current pass has skipped (`skippedThisPass`) while it runs, and once the pass is complete, the books where it skipped one, with their hadith number ranges (`unavailableRanges`).
- **Before the first pass is complete** (about 9 hours after a deploy, or if the copy is lost), a reference the copy does not hold yet comes back under `unavailable` (never `missing`), and the checkers show "reference check unavailable" with an "Open on Sunnah.com" link. A check never calls Sunnah.com itself.
- **Rate-limited per address:** 10 requests a minute (Cloudflare's rate-limiting binding).
- **Nothing is cached by browsers:** every answer is sent with `Cache-Control: no-store`, so an "unavailable" answer never sticks in a browser, and the extension keeps nothing beyond the open page.
- **No request logs.** Nothing in `src/index.js` logs a reference or an address, and Workers observability is off in `wrangler.toml`. Do not add a Logpush job.
- **Open CORS**, so the extension's background script can call it without a new site permission.

## Tests

```bash
node --test test/worker.test.js
```

Needs Node 22.13 or later: the copy is tested on a real SQLite database (Node's built-in `node:sqlite`, the engine D1 runs on) with `schema.sql` applied. Offline: Sunnah.com is replaced by real recorded responses, and any unplanned network call fails the test. `test/fixtures/sunnah-books.json` holds the two per-book routes the fill uses (recorded on 6 Dec 2026 by `scripts/record-fixtures.mjs`, which one test replays exactly) and Sunnah.com's answers for a hadith it cannot serve and for a route it does not have; `../test/fixtures/sunnah-refs.json` adds single hadiths, so the fill can be walked across all six books.

**Live check (manual, needs the key):** from this folder, `security find-generic-password -s sunnah-com-api -a hud -w | node scripts/live-check.mjs` runs the fill's own code against the real Sunnah.com API into a throwaway copy: 2 requests (Bukhari's list of books, then book 1's hadiths), and it fails unless real hadiths come back and can be looked up. `--all` runs a whole pass of the six books (about 630 requests, 16 minutes; each step stands for one minute of the schedule, so the fill's waits after an error cost no real time). The key is read from standard input, so it is never on a command line, in a file or in the output.

## Deploying (deployed 6 Dec 2026; these are the steps to redo it)

You need the Cloudflare account that will run it and the Sunnah.com API key. The per-address limit is 10 requests a minute (`RATE_LIMITER` in `wrangler.toml`), deployed as it is by the owner's decision of 6 Dec 2026 without waiting for Sunnah.com's reply; lower it when they reply if they ask.

1. **Check the address.** The extension and the npm package expect `https://ground-truth-hadith-lookup.hudwahab.workers.dev` (`LOOKUP_SERVICE_URL` in `extension/background.js` and `DEFAULT_LOOKUP_URL` in `mcp-server/lookup.js`). It is the `workers.dev` address of the owner's Cloudflare account; no custom-domain route is used, so `wrangler.toml` has no `routes` block. If it runs under a different account or name, change both before releasing the extension or the package.
2. **Log in:** `npx wrangler@4 login`
3. **Create the database** (skip if redeploying on the same account: its id is already in `wrangler.toml`; on a new account, paste the printed id into `database_id` there):
   `npx wrangler@4 d1 create ground-truth-hadith`
4. **Create its tables:** `npx wrangler@4 d1 execute HADITH_DB --remote --file=schema.sql`
5. **Set the key as a secret** (it is prompted for, never typed on the command line or saved in a file):
   `npx wrangler@4 secret put SUNNAH_API_KEY`
6. **Deploy:** `npx wrangler@4 deploy` (from this folder). The scheduled fill starts on its own.
7. **Watch the fill:** `GET /v1/status` on the service (or `npx wrangler@4 d1 execute HADITH_DB --remote --command "SELECT * FROM fill_pass"`) shows each collection's progress and Sunnah.com's last answer; all six are `complete` after about 9 hours.
8. **Smoke test, a handful of requests:**
   `curl 'https://ground-truth-hadith-lookup.hudwahab.workers.dev/v1/refs?refs=bukhari:1,muslim:809%20a,muslim:5027'`
   should list `bukhari:1` and `muslim:809 a` under `data` and `muslim:5027` under `missing`. Then `node ../mcp-server/cli.js check "Sahih Muslim 5027"` from the repo should say "Sahih Muslim has no hadith numbered 5027 on Sunnah.com".

## Updating a running copy

Every statement in `schema.sql` is safe to run again, so after a change to it, apply the whole file again and then deploy:
`npx wrangler@4 d1 execute HADITH_DB --remote --file=schema.sql`, then `npx wrangler@4 deploy`. The change to a book-by-book fill (6 Dec 2026) adds the `fill_pass` table this way. Progress left by the first version of the fill needs no reset: a `fill` row with no matching `fill_pass` row starts a fresh pass from the book list. To start every collection's copy again from the beginning anyway (lookups go on answering from what the copy holds, as `unavailable` where it holds nothing):
`npx wrangler@4 d1 execute HADITH_DB --remote --command "DELETE FROM fill; DELETE FROM fill_pass"`.

## Costs and limits (Cloudflare free plan)

- **Worker:** 100,000 requests a day; the schedule adds 1,440. CPU: 10 ms a run; reading and trimming a page of 100 hadiths took about 2 ms on a laptop (Muslim book 1 page 1, 520 KB, the largest page measured).
- **D1 storage:** 500 MB per database. Estimated copy: about 66 MB (see below).
- **D1 writes:** 100,000 rows a day. A pass writes one row per hadith plus two progress rows per request, about 35,000 in all, so even a whole pass in one day stays well under the limit; checks write nothing.
- **D1 reads:** 5 million rows a day. A check reads at most 20 hadith rows plus 12 progress rows; a scheduled run reads 12 progress rows. The end of each collection's pass reads the whole copy once to drop withdrawn hadiths, about 200,000 rows a pass.
- **Sunnah.com key:** 5 requests a second and 5,000 a day. The fill makes at most one request a minute (1,440 a day), about 540 for a whole pass; checks never call Sunnah.com. (On 6 Dec 2026 a burst at about 3 a second from a laptop was answered HTTP 429 for about two minutes.)

## How the copy is filled (decided 1 Dec 2026)

The copy is filled by paging Sunnah.com's API with the owner's key, not from Sunnah.com's SQL download (`https://sunnah.com/HadithTable.sql.gz`). On 1 Dec 2026 the download answered a script with HTTP 403 and a Cloudflare browser check (`cf-mitigated: challenge`). A monthly refresh cannot pass that unattended, and getting around the check is not something this service should do.

The first version paged `/v1/hadiths?collection=...`, read from Sunnah.com's public API code (`main.py` in `github.com/sunnah-com/api`), but the live API has no such route: it answers HTTP 403 `{"message":"Missing Authentication Token"}`, as its gateway does for any unknown route, and the first deploy on 6 Dec 2026 copied nothing. The fill now uses the per-book routes, checked against the live API on 6 Dec 2026: lists of books come up to 100 a page (the largest, Bukhari, has 97 books), and a page of hadiths holds at most 100 (a larger `limit` is answered with 100). The records have the same shape as `/v1/hadiths/refs`.

Sizes, measured on the nine hadiths recorded on 2026-12-01 and trimmed the way the service stores them: 1,948 bytes a hadith on average, 3,396 at most. The six books hold roughly 34,000 hadiths, so the copy is about 66 MB, and 115 MB even if every hadith were as long as the longest recorded one. Both fit D1's free 500 MB per database.

Requests, from Sunnah.com's own lists of books on 6 Dec 2026: 336 books and 34,178 hadiths (Bukhari 7,277 in 97 books, Muslim 7,459 in 57, Abu Dawud 5,276 in 43, Tirmidhi 4,053 in 49, An-Nasa'i 5,768 in 52, Ibn Majah 4,345 in 38). A pass is 6 lists of books and 532 pages of hadiths, 538 requests, plus about 25 requests and 40 minutes for each hadith Sunnah.com cannot serve (fewer when several sit together). At one request a minute that is about 9 hours, and about a tenth of the key's daily limit.

A whole pass run from a laptop against the live API on 6 Dec 2026 (`scripts/live-check.mjs --all`, through the same code) completed all six collections in 601 requests and copied 34,105 hadiths. It skipped 7 hadiths: Bukhari 6940, the first 5 hadiths of Bukhari book 96, and one in Tirmidhi book 25. That run used an earlier skip rule that counted every error, even one during an overload. So only Bukhari 6940 is known to be broken (it failed on its own as well); the other six may have been skipped because of an overload. The copy also holds one hadith per reference, and Sunnah.com lists a few numbers twice (3 in An-Nasa'i, 8 in Ibn Majah and about 50 in Tirmidhi, mostly in the same book), so for those the copy keeps the one listed last.

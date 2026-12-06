# Privacy policy

Ground Truth does not collect, store, or track anything about you. One check, the hadith reference check, sends a hadith reference (for example `bukhari:1`) to a lookup service run for Ground Truth. Read exactly what and why below, rather than take a blanket claim on faith.

## Quran checking: fully local, no network call

On the sites it's permitted to run on (ChatGPT, Claude, Gemini, Grok, Google AI Mode, Perplexity, Meta AI), the extension reads the visible text of the page, entirely in your own browser, to find citations. Quran citations are checked against the Tanzil Project's Uthmani Quran text, which is bundled inside the extension (`extension/quran-data.js`). No network request is involved in checking a Quran citation.

The same is true for the right-click "Check with Ground Truth" feature and the toolbar popup.

## Hadith checking: the reference only, on by default, can be switched off

To check whether a hadith citation such as "Sahih Muslim 5027" exists, and to compare quoted words with that hadith, Ground Truth needs Sunnah.com's data. Sunnah.com does not allow its API key to be shipped inside an app, so the extension asks a small lookup service run for Ground Truth (`ground-truth-hadith-lookup.hudwahab.workers.dev`, code in `lookup-service/`), which holds the key and its own copy of the answers.

**Exactly what is sent:** the Sunnah.com reference for each hadith citation found, in the form `collection:number`, for example `bukhari:1` or `muslim:809 a`. At most 20 references per request, sent from the extension's background script.

**What is never sent:** the page's text, the quoted words, your question, the AI's answer, the page address, cookies, or any identifier. The quoted words are compared with the hadith text in your browser, after the lookup returns.

**What the service sees anyway:** like any web request, it arrives from your IP address. The service uses the address only for its per-address rate limit (which slows down anyone sending many requests from one address) and keeps no request logs: no references, no addresses.

**What comes back:** for each reference, whether it exists on Sunnah.com and, if it does, that hadith's Arabic and English text, book number and any grades it lists. Nothing is stored by the extension beyond the open page.

**Switching it off:** the toolbar popup has a switch, "Check hadith references on Sunnah.com", on by default. Switched off, nothing is sent; hadith citations get a "not checked" marker with a Sunnah.com link to check by hand. The switch's state is saved with `chrome.storage.local` on your device, which is the only thing Ground Truth stores.

**If the service is down:** hadith citations get a "reference check unavailable" marker with an "Open on Sunnah.com" link. Nothing else changes.

## The command-line checker and the MCP server

The npm package (`mcp-server/`: the `ground-truth` command and the MCP server) runs on your own machine, with your own AI tooling. Quran checks are fully local. For hadith citations it sends the same thing the extension does, the references only, to the same lookup service. Alternatives:

- set `SUNNAH_API_KEY` to your own Sunnah.com API key, and it calls `api.sunnah.com` directly instead (answers are cached on your disk for up to 30 days);
- use `--offline` (or `GROUND_TRUTH_LOOKUP=off`), and nothing is sent at all.

When quoted words do not match the cited hadith, the command line and MCP server may also send **that quoted phrase** to `hadeethenc.com`'s public search API, to suggest where the words come from. Switch that off with `--no-hadeethenc` (or `GROUND_TRUTH_HADEETHENC=off`). The browser extension never does this.

## What Ground Truth does NOT do

- No analytics, no telemetry, no tracking pixels, no third-party scripts loaded onto any page.
- No account, no login, no user identifier of any kind.
- No browsing history is read, stored, or transmitted.
- No remote code execution (disallowed by Manifest V3 itself, but worth stating plainly).

## Permissions, explained

- `activeTab`, `scripting` - needed to read the current page's text and insert the small inline check marks.
- `contextMenus` - needed for the right-click "Check with Ground Truth" option.
- `storage` - saves the on/off switch for the online hadith check, on your device.
- Host permissions (the specific AI sites listed above) - needed so the extension can automatically scan those pages. Not granted access to any other site. The lookup service is reached without a site permission: it answers with open cross-origin (CORS) headers.

## Changes

If what is sent ever changes, this file is updated first, and the change is named plainly, not buried.

## Contact

Questions about this policy, or anything else: support@multimodeai.com.

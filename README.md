# Ground Truth

Checks whether an AI actually got your Quran or hadith citation right: does the reference exist, and does any quoted text match the real source. The name is a wink at the machine-learning term for the verified-correct answer - the discipline underneath it is tabayyun (Quran 49:6): verify the claim, especially the confident one.

![Ground Truth graphical abstract: an AI response's citations are checked against the source texts, producing an inline verdict](docs/graphical-abstract.png)

**Status:** early working prototype (check `extension/manifest.json` for the current version - status notes here go stale fast, the manifest doesn't). Live on the Chrome Web Store - see Usage below.

## Usage

**Browser extension - live on the Chrome Web Store:** [chromewebstore.google.com/detail/ground-truth/dfbjdoiolknmobgaklkhcnbimipdjlof](https://chromewebstore.google.com/detail/ground-truth/dfbjdoiolknmobgaklkhcnbimipdjlof). Prefer to run from source instead? Load it unpacked (takes under a minute, no build step): clone this repo, go to `chrome://extensions`, toggle Developer mode on, click "Load unpacked," select this repo's `extension/` folder. Full instructions and the current file list are in `extension/README.md`.

**Command line - the recommended route for AI agents and scripts.** One command, plain results, no MCP setup and no tool schemas sitting in the agent's context:

```bash
npx -y @hududed/ground-truth-mcp check "The Prophet said, \"Cleanliness is half of faith.\" (Sahih al-Bukhari 1)"
echo "$ANSWER" | npx -y @hududed/ground-truth-mcp check --json
```

Exit code 1 means at least one citation has a problem, so an agent or a script can act on it directly. Installed globally (`npm i -g @hududed/ground-truth-mcp`), the command is `ground-truth check "..."`. All options: `mcp-server/README.md`.

**MCP server** - the same checks as MCP tools, for clients that prefer them: `npx -y @hududed/ground-truth-mcp`, or add it to Claude Desktop/Claude Code per `mcp-server/README.md`. It is a thin wrapper over the same engine as the command line.

## What it does

- **Quran reference validity** - catches citations that don't exist (e.g. "Quran 2:290" when Al-Baqarah only has 286 ayat). Fully on your device.
- **Quran Arabic exact-match** - if Arabic text is quoted alongside a Quran citation, diffs it (diacritic-insensitive) against the real Tanzil Uthmani text. Fully on your device.
- **Hadith reference check, on Sunnah.com** - does "Sahih Muslim 5027" exist? Checked against Sunnah.com's numbering for the six books (Bukhari, Muslim, Abu Dawud, Tirmidhi, An-Nasa'i, Ibn Majah). Handles Sunnah.com's lettered numbers ("Muslim 809a" is their "809 a"). Every hadith result links to Sunnah.com.
- **Hadith wording check, against the cited hadith** - if the hadith's words are quoted nearby, they are compared with the text Sunnah.com holds for *that* hadith: Arabic word by word (showing the changed word), English as one translation among several ("worded differently, compare" is never treated as an error).
- **Grades, only with their source named** - where Sunnah.com lists a grade by a named scholar (for example Darussalam or al-Albani), it is shown in their words: "Grade (Darussalam): Chain is Da'if Jaddan (very weak)". For Bukhari and Muslim, which Sunnah.com lists as "Sahih" with no grader, the collection is named as the source: "Grade: Sahih (al-Bukhari's own collection)". Any other grade with no named grader is not shown, and no verdict depends on a grade.
- **HadeethEnc hint (command line and MCP only)** - when quoted words do not match the cited hadith, HadeethEnc's public encyclopedia can suggest where they come from. Labelled as a hint, never as confirmation.
- **What gets sent:** Quran checks send nothing. A hadith check sends only the reference (for example `bukhari:1`) to Ground Truth's lookup service, never the page text or the quote; see `PRIVACY.md`. If the service cannot be reached, the result says so and gives an "Open on Sunnah.com" link.
- **Does not** judge tafsir or fiqh, does not grade hadith itself, does not auto-score an English paraphrase as correct (no single translation is canonical, so that would be a fabricated judgment).

## Known limitations

These apply to the hadith wording check in the extension, the command line and the MCP server alike.

**What works:** quote first, then its source, the way people usually write it. The words are checked against that source whether it is in brackets or not, on the same line or the next line, with or without a dash, alone or in a list of several quote-then-source items: `"..." (Sahih al-Bukhari 1)`, `"..." Sahih al-Bukhari 1`, `"..." - Sahih al-Bukhari 1`, `"..." - (Sahih al-Bukhari 1)`, `"..." - [Sahih al-Bukhari 1](https://sunnah.com/bukhari:1)`, or the source on the line below the quote, when that line holds only the source, with or without a dash directly in front of it (a `*` or `+` bullet there, a bold or italic credit line, or a label before the source are limited, see below). Markdown bold or italic marks directly around the quote or around its source on the same line (`*"..."*`, `"..." *(Sahih al-Bukhari 1)*`, `"..." *- Sahih al-Bukhari 1*`), and a `>` quote marker, make no difference.

**Also works:** the source right before its quote on the same line, followed directly by "says" (with or without a colon), a colon or a dash, and then the quote, even with several in a row: `Sahih al-Bukhari 1 says: "..." Sahih Muslim 223 says: "..."`, or a list of `- Sahih al-Bukhari 1: "..."` lines (with the colon; without it, see the limits below). In bold or italic, the colon goes outside the marks: `- **Sahih al-Bukhari 1**: "..."` works, `- **Sahih al-Bukhari 1:** "..."` is limited (see below).

**What is limited:** these layouts.

- **A short word or phrase in plain double quotes earlier in the text.** A quoted word under 15 characters, for example `"purity"` or `"sahih"` (`This hadith is graded "sahih" and is well known: "..." (Sahih al-Bukhari 1)`), can throw off which words are read as the quote: the text between the short phrase and the real quote is read as the quote instead. A correct quote with its source after it can then get a wrong "!", and the real quote is not compared. Curly quotation marks do not do this. It affects every place the checker runs: the extension's badges, the right-click panel, the toolbar popup, the command line and the MCP server.
- **A bold or italic credit line, or a label, between a quote and its source on the next line.** For example the quote, then `*- Sahih al-Bukhari 1*` or `**- Sahih al-Bukhari 1**` on the line below, or a label before the source: `Source: Sahih al-Bukhari 1`, `**Source:** Sahih al-Bukhari 1`, `- Narrated by Umar, Sahih al-Bukhari 1`. The source is not paired with the quote, so the words are not compared and a made-up quote gets only a reference check (a tick). A source written as `_Sahih al-Bukhari 1_` (underscores) is not even found. This affects every place the checker runs: a line break or a block quote's footer on a chat page counts as the line below, so the extension's badges are affected too, as are the right-click panel, the toolbar popup, the command line and the MCP server. Putting the source in brackets right after the quote, or on the same line without a label, avoids it.
- **A label or narrator before the source, on the same line as a quote, after an earlier source in the sentence**: `In Sahih Muslim 223 the Prophet said: "..." - Source: Sahih al-Bukhari 1`, or the same with `- Narrated by Umar, Sahih al-Bukhari 1`. The quote is compared with the earlier source (a correct quote gets a wrong "!") and the later source gets only its reference check; a made-up quote there gets a tick. Without the label (`- Sahih al-Bukhari 1`, or the source in brackets) it works. This affects the extension's badges, the right-click panel, the toolbar popup, the command line and the MCP server.
- **A source on its own line above its quote, when another source follows the quote.** For example each source written as a heading on the line above its quote, or in brackets on the line above (`(Sahih al-Bukhari 1)`, then the quote on the next line). The next source is read as the source of the quote before it, so a quote can be compared with the wrong hadith and shown with "!", and the first source's words are not compared. Writing each source after its quote, or before it on the same line followed by a colon (as in "Also works" above), avoids this.
- **A quote, then a `*` or `+` bullet before its source on the next line** (`"..."` and below it `* Sahih al-Bukhari 1`). The source is not paired with the quote, so the words are not compared and a made-up quote gets only a reference check (a tick). A `-` bullet, or no bullet, works. This affects raw markdown: the command line, the MCP server and text pasted into the extension's toolbar popup.
- **Lines that each start with a source and then its quote, with no colon, using `-` bullets or none**: `- Sahih al-Bukhari 1 "..."`, `- **Sahih al-Bukhari 1** "..."`, or plain lines `Sahih al-Bukhari 1 "..."`. Each quote can be judged by the source on the line above, so a correct quote gets a wrong "!" and the first source's words are not compared. `*` bullets and numbered lists are not affected, and a colon after each source (`- Sahih al-Bukhari 1: "..."`) avoids it. This happens on the command line, in the MCP server, with text pasted into the extension's toolbar popup, and in the right-click panel when the selection covers several list items or lines. The badges on a chat page are affected only when the lines are separated by line breaks inside one paragraph, not when they are separate list items.
- **A line where a source says a quote, followed by a line that starts with another source, using `-` bullets or none**: `- Sahih al-Bukhari 1 says: "..."` and below it `- Sahih Muslim 223 is about cleanliness.` The second source can be judged by the first quote, so it gets a wrong "!", and the first source's words are not compared. `*` bullets and numbered lists are not affected. The places affected are the same as in the entry above.
- **A bracketed source at the start of each line, before its quote.** For example `(Sahih al-Bukhari 1) "..."` and on the next line `(Sahih Muslim 223) "..."`. The second line's source can be read as the source of the quote on the line above, with the same wrong "!" as above. A colon after the bracket does not help. This happens on the command line, in the MCP server, with text pasted into the extension's toolbar popup, and in the right-click panel when the selection covers several list items. The extension's badges on a chat page keep separate list items apart, and a markdown bullet before each line (`- (Sahih al-Bukhari 1) "..."`, or with `*` or `+` as the bullet) is also fine. Writing the source after the quote avoids it.
- **A bold or italic source label with its colon inside the marks**, in a list such as `- **Sahih al-Bukhari 1:** "..."` and on the next line `- **Sahih Muslim 223:** "..."`. The next line's label can be read as the source of the quote before it, so a quote can be compared with the wrong hadith and shown with "!". This affects raw markdown: the command line, the MCP server, and markdown pasted into the extension's toolbar popup (for example a reply copied with a chat site's copy button). Only the badges on a chat page and the right-click panel read the page after the marks are gone. Writing the label as `**Sahih al-Bukhari 1**: "..."` (colon outside the bold), or the source after the quote, avoids it.
- **A source followed by more words before the quote**, such as `Sahih al-Bukhari 1 says that "..."` or `Sahih al-Bukhari 1 reports that the Prophet said: "..."`, with another source after the quote. The next source can be read as the source of the quote before it, with the same wrong "!". Writing `Sahih al-Bukhari 1 says: "..."`, or the source after the quote, avoids it.
- **A source that starts the next sentence right after a quote** (`Some people repeat "..." Sahih al-Bukhari 1, by contrast, teaches that deeds depend on intentions.`) is read as the source of that quote, so the quote is compared with Sahih al-Bukhari 1 and can be shown with "!" even though the text never says the quote comes from there.
- **"Source says quote" with another source in brackets after the quote** (`Sahih Muslim 223 says: "..." (see also Sahih al-Bukhari 1)`): the words are compared with the bracketed source only; the source that "says" gets only its reference check.
- **A bracketed source right before "says"** (`another narration (Sahih Muslim 223) says: "..."`): the words can be compared with an earlier source in the same sentence instead, which can put a wrong "!" on it, and the bracketed source gets only its reference check.
- **A quote and its source must sit in the same paragraph, list item or table row.** The next line is fine; the next paragraph is not paired, so a source written as its own paragraph below the quote gets only its reference check. This is deliberate: on a chat page it stops a quote from being checked against a source in a different paragraph or message.

## Roadmap

Working today: Quran reference and Arabic checks (on device), and hadith reference and wording checks against Sunnah.com through a small lookup service Ground Truth runs, so no user needs a Sunnah.com key.

Next: more collections (each needs its Sunnah.com numbering tested first: Al-Adab al-Mufrad, Riyad as-Salihin and Bulugh al-Maram are possible next additions; Muwatta Malik and An-Nawawi's 40 do not match plain numbers), and a numbers-only list of valid references shipped in the extension so the existence check can run on the device, if Sunnah.com agrees to that.

Past that, everything sits in v2+, and it's gated behind something no amount of engineering can substitute for: Ground Truth's own judgment on hadith authenticity, fiqh rulings, tafsir or interpretation, isnad/rijal chain authentication, and fatwa-humility scoring all require a named, qualified scholar to review and sign off on the specific items before any of it ships. That's not caution for its own sake. A citation checker that quietly starts grading hadith authenticity or weighing in on fiqh stops being a citation checker - it becomes an accidental claim to religious authority, without anyone deciding that on purpose. Quoting a named scholar's published grade, attributed to them, is reporting what the source says; issuing one would be something else entirely.

Scholars and engineers: see Contribute below.

## Structure

- `extension/` - the actual product: a Chromium browser extension (Manifest V3), with a Firefox build (`tools/build-firefox.js`, see `BUILD_FIREFOX.md`). Auto-scans ChatGPT, Claude, Gemini, Grok, Google AI Mode, Perplexity, and Meta AI, inserting a small inline `✓`/`?`/`!` marker directly next to each citation. Also works via right-click "Check with Ground Truth" on any selected text, on any page. See `extension/README.md` to load it.
- `extension/checker.js` (Quran) and `extension/hadith-checker.js` (hadith) - the one checking engine. The extension, the command line and the MCP server all run these same files.
- `mcp-server/` - the npm package `@hududed/ground-truth-mcp`: the command-line checker (`cli.js`) and the MCP server (`server.js`), both thin layers over `engine.js`, which loads the extension's engine files. See `mcp-server/README.md`.
- `lookup-service/` - the small Cloudflare Worker that answers hadith reference lookups. It holds the Sunnah.com API key as a secret, keeps its own copy of the six books in Cloudflare D1 refreshed every 30 days (so ordinary checks never call the Sunnah.com API), answers at most 20 references per request, rate-limits each address and keeps no request logs. See `lookup-service/README.md`.
- `test/` - `checker.test.js` / `hadith-checker.test.js` are the primary, deterministic regression suites, fully offline (hadith tests use recorded Sunnah.com and HadeethEnc responses in `test/fixtures/`). `background.test.js` simulates both Chrome's and Firefox's extension APIs. `e2e.js` is a real-Chromium suite (via Puppeteer, dev-only) that drives the actual popup and content-script logic against a real unpacked build.
- `SECURITY.md` - the security posture, including a real finding from self-auditing (an XSS gap, found and fixed) rather than just a list of asserted good properties.
- `CONTRIBUTING.md` + `.github/ISSUE_TEMPLATE/edge-case.yml` - how anyone (no coding required) reports a real AI-citation failure, what an automated pass can safely do on its own, and the one governance line that never moves (no fix merges without a human, and hadith/fiqh/tafsir reports get escalated to a scholar, never auto-fixed).
- `data/` - the raw, verified Tanzil Uthmani source text and the processed/compact JSON derived from it, kept for provenance and reproducibility.

## The hard boundary

No hadith grading of Ground Truth's own, no fiqh ruling, no tafsir, and no fatwa-humility scoring gets built or shipped without a named, qualified scholar reviewing and signing off on the specific items in writing, first, every time. This project generates zero new religious ground truth on its own; it only checks against sources that are already public and already authoritative (Tanzil for Quran text; Sunnah.com for hadith numbering, text and the grades its named scholars gave; HadeethEnc's public encyclopedia as a wording hint).

## Contribute

Two kinds of outside help are genuinely invited here, not just tolerated:

- **A qualified scholar**, willing to spend even an hour sanity-checking a small, narrow batch of items (does this exist, is this grading accurate - not a fatwa). This is the single most useful thing anyone could hand this project right now - it's the actual gate between v1 and any real v2 work (see The hard boundary above).
- **An engineer**, to test and map more collections' numbering on Sunnah.com, extend citation-format coverage, or work through the edge-case queue.

Found a real case where an AI got a citation wrong (or right, in a way this tool got wrong)? See `CONTRIBUTING.md` - it's a GitHub issue, no coding required. Not on GitHub, or you'd rather just email a real person: **support@multimodeai.com**.

## License

This project's own code is licensed under FSL-1.1-MIT (see `LICENSE`) - free to use, modify, and redistribute for any purpose other than launching a directly competing commercial product or service, converting automatically to plain MIT two years after each version is released.

`extension/quran-data.js` and `data/tanzil-uthmani-raw.txt` are the Tanzil Project's Uthmani Quran text, Creative Commons Attribution 3.0, unrelated to the above - redistributed here per Tanzil's own terms: verbatim, unaltered, with attribution.

Hadith text and grades shown at check time come from [Sunnah.com](https://sunnah.com) (English translations belong to their publishers) and are fetched one hadith at a time, with a link back; none of it is bundled in the extension or the npm package. `test/fixtures/` holds a handful of recorded responses from Sunnah.com and HadeethEnc for offline tests only.

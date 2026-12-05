# Ground Truth (browser extension)

## What it actually does

- **Auto-scan** on ChatGPT, Claude, Gemini, Grok, Google AI Mode, Perplexity, and Meta AI: watches the page for Quran and hadith citations and inserts a small inline `✓`/`?`/`!` marker directly next to each one, right in the response text. Hover or click it to see the verdict, the source text, a word-level diff if something doesn't match, and (for hadith) a Sunnah.com link.
- **Right-click any selected text on any page** → "Check with Ground Truth" → works universally, not just on the sites above.
- **Toolbar popup**: paste any text manually, same check. The popup also holds the switch for the online hadith check.

## What it checks (and, just as important, what it doesn't)

- **Reference validity**: does the cited surah:ayah actually exist. Catches things like "Quran 2:290" (Al-Baqarah only has 286 ayat).
- **Arabic exact-match**: if Arabic text is quoted alongside a citation, diffs it (diacritic-insensitive) against the real Tanzil Uthmani text.
- **Name/number mismatch**: catches a stated surah name and a stated number silently disagreeing with each other (e.g. "Al-Fatihah 2:5" - ayah 5 is real, but Al-Fatihah is surah 1, not 2).
- **Hadith reference**: does the cited hadith number exist on Sunnah.com ("Sahih Muslim 5027" does not; "Muslim 809a" is Sunnah.com's "809 a"). `!` when it does not, `✓` when it does.
- **Hadith wording**: if the hadith's words are quoted nearby (in quotation marks), they are compared in the browser with that hadith's text from Sunnah.com. Arabic word by word (`!` with the changed word shown); English as one translation among several (`?` "worded differently, compare" with Sunnah.com's English; `!` only when almost none of the words are in that hadith).
- **Grades**: shown only with their source named: a named grader, in the grader's words ("Grade (Darussalam): Chain is Da'if Jaddan (very weak)"), or for Bukhari and Muslim the collection itself ("Grade: Sahih (al-Bukhari's own collection)"). They never change the marker.
- **What is sent**: only the hadith reference (for example `bukhari:1`), via the background script, to Ground Truth's lookup service. Never page text or quotes. On by default; switch it off in the popup. If the service is unreachable, or the switch is off, the marker is `?` with an "Open on Sunnah.com" link. See `PRIVACY.md`.
- **Does NOT** judge tafsir or fiqh, does NOT grade hadith itself, does NOT auto-score an English paraphrase as accurate (no single translation is canonical, so that would be a fabricated judgment, not a check).

## Honest design note on the auto-scan

The scan walks the whole page's visible text, not a specific chat bubble. This is deliberate: precisely targeting "just the assistant's message" would require reverse-engineering each site's current DOM structure, which changes often and would need to be verified live, not guessed at. The page-wide scan is more robust and honestly disclosed as such, at the cost of also picking up any citation in your own pasted question. Harmless, since it just checks that one too.

## How to load it (Chrome / Edge / Brave, any Chromium browser)

1. Clone this repo.
2. Go to `chrome://extensions`
3. Toggle **Developer mode** on (top right)
4. Click **Load unpacked**
5. Select this repo's `extension/` folder
6. Visit any of the supported sites and ask it to quote a Quran verse - the inline marker should appear next to the citation within a second or two of the response finishing
7. Or: select any text anywhere, right-click, "Check with Ground Truth"

## Files

- `manifest.json` - MV3 manifest
- `quran-data.js` - bundled Tanzil Uthmani text (CC BY 3.0, 6236 verses), loaded as `window.QURAN_DATA`
- `checker.js` - Quran checking engine (citation extraction, reference validation, Arabic diff), reused by content script, selection-check, popup, and the npm package
- `hadith-data.js` - hadith collection names and their Sunnah.com ids (no hadith text)
- `hadith-checker.js` - hadith checking engine (detection, Sunnah.com references and links, quote comparison, result wording), shared with the npm package
- `hadith-view.js` - how hadith results look in the tooltip, panel and popup, and the message that asks the background script for a lookup
- `content.js` - auto-scan, inserts inline badges on the known chat sites
- `inject-selection.js` - renders the result panel for the right-click "check selection" path
- `background.js` - service worker: sets up the context menu, and is the one place that contacts the lookup service (references only)
- `popup.html` / `popup.js` - toolbar popup, manual paste
- `icons/` - toolbar and store icons (16/32/48/128px)

## Known rough edges (be honest about these)

- Citation extraction is a heuristic (regex-based), not exhaustive. It handles several real-world phrasings (name+colon, parenthetical, "verse N", bare "N:N" near a keyword, ranges) but will miss unusual ones.
- Live on the Chrome Web Store: [chromewebstore.google.com/detail/ground-truth/dfbjdoiolknmobgaklkhcnbimipdjlof](https://chromewebstore.google.com/detail/ground-truth/dfbjdoiolknmobgaklkhcnbimipdjlof). Loading unpacked (below) still works if you'd rather run from source.

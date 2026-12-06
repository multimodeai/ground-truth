# Store listing and privacy-form text (for the 0.10.0 release)

Paste-ready text for the Chrome Web Store and addons.mozilla.org. It says exactly what the extension sends, matching `PRIVACY.md`. Update both together.

## Short description (Chrome, 132 characters max; same as the manifest)

Checks an AI's Quran and hadith citations: does the reference exist, do quoted words match? Hadith via Sunnah.com.

## Full description

Ground Truth checks the Quran and hadith citations in AI answers, right where you read them: ChatGPT, Claude, Gemini, Grok, Google AI Mode, Perplexity and Meta AI. A small marker appears next to each citation: ✓ checks out, ! something is wrong, ? could not be checked or worth comparing. Hover or click it for the details and the source.

Quran: does the cited surah and ayah exist, does quoted Arabic match the Tanzil Uthmani text (diacritics ignored), and do a stated surah name and number agree. Checked entirely on your device.

Hadith: does the cited number exist in that collection on Sunnah.com (Bukhari, Muslim, Abu Dawud, Tirmidhi, An-Nasa'i, Ibn Majah), and are quoted words in that hadith. Every result links to Sunnah.com. Where Sunnah.com lists a grade by a named scholar, it is shown with their name; for Bukhari and Muslim the collection itself is named as the source ("Grade: Sahih (al-Bukhari's own collection)"). Ground Truth never grades a hadith itself.

What is sent: for hadith only, the reference (for example "bukhari:1") goes to Ground Truth's lookup service, which holds Sunnah.com access. Never the page text or the quote. Like any web request, it arrives from your IP address, which is used only for a rate limit and is not logged. On by default; switch it off in the popup. Quran checks send nothing.

Also works on any page: select text, right-click, "Check with Ground Truth". Open source: https://github.com/multimodeai/ground-truth

## Chrome Web Store: privacy practices tab

- **Single purpose:** Checks Quran and hadith citations in AI-generated text against the source texts (Tanzil for Quran, Sunnah.com for hadith).
- **Permission justifications:**
  - `activeTab`, `scripting`: read the current page's text and insert the inline markers; run the right-click check on the selected text.
  - `contextMenus`: the right-click "Check with Ground Truth" item.
  - `storage`: remember the on/off switch for the online hadith check.
  - Host permissions (the listed AI sites): scan those pages automatically for citations.
- **Remote code:** No, the extension does not use remote code.
- **Data usage:** tick **Website content** only. The extension sends hadith references (for example "bukhari:1") found on the page to Ground Truth's lookup service, to check them on Sunnah.com. Nothing else is collected. Certify: not sold to third parties; not used or transferred for purposes unrelated to the single purpose; not used to determine creditworthiness or for lending.
- **Privacy policy URL:** https://github.com/multimodeai/ground-truth/blob/main/PRIVACY.md

## addons.mozilla.org

- The manifest built by `tools/build-firefox.js` declares `data_collection_permissions: { required: ["websiteContent"] }`, shown to users at install.
- Use the same full description and privacy policy link as above. Upload the source archive with `BUILD_FIREFOX.md` for reviewers.

# Changelog: browser extension

## 0.10.0 (unreleased)

- Hadith citations are now checked on Sunnah.com: does the cited number exist in that collection, and are quoted words (English or Arabic) in that hadith. Inline `✓`/`?`/`!` markers, the right-click panel and the popup all show the result with a Sunnah.com link; grades appear only with the grader named (or, for Bukhari and Muslim, the collection itself as the source). Sends only the hadith reference (for example `bukhari:1`) to Ground Truth's lookup service, on by default, with a switch in the popup; falls back to an "Open on Sunnah.com" link when the service is unreachable. Adds the `storage` permission (for that switch) and, on Firefox, declares `websiteContent` data collection.

## 0.9.3

- Firefox build (`tools/build-firefox.js`), cross-browser fix for the right-click check, badge de-duplication fix, new icons.

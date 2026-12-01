# Building the Firefox package from source

This document reproduces exactly the `.xpi`/zip submitted to AMO for Ground
Truth. There is no bundler, transpiler, or minifier anywhere in this build -
`tools/build-firefox.js` only rewrites `manifest.json` (to satisfy Firefox's
MV3 differences from Chrome) and copies the remaining source files byte for
byte. Every other shipped file is identical to what is in this source
archive.

## Requirements

- **Node.js**: built and verified with v22.23.2. The script uses only `fs`
  and `path` from the standard library with no version-specific syntax, so
  older LTS releases should work too, but only v22.23.2 has actually been
  tested.
- **npm** (ships with Node; only used here to fetch `web-ext` for linting,
  not required to produce the package itself)
- **Operating system**: none - pure Node.js file I/O, no OS-specific
  tooling. Built and verified on macOS; Linux/Windows work identically.
- No other dependencies. `tools/build-firefox.js` has zero npm packages of
  its own.

## Build steps

1. Unpack this source archive; the top level should contain `extension/`
   and `tools/`.
2. From the archive's root directory, run:
   ```
   node tools/build-firefox.js
   ```
3. The Firefox package is written to `dist/firefox/`. Zip that directory's
   *contents* (so `manifest.json` sits at the zip root, not inside a
   `firefox/` folder) to reproduce the submitted package:
   ```
   cd dist/firefox && zip -r ../../ground-truth-firefox.zip . -x ".*"
   ```

## What the script actually does

`tools/build-firefox.js` reads `extension/manifest.json` and:

- Deletes `background.service_worker` (Chrome MV3's background model) and
  adds `background.scripts: ["background.js"]` in its place (the only
  background model Firefox MV3 supports).
- Adds a `browser_specific_settings.gecko` block: a stable extension id,
  `strict_min_version: "140.0"`, and `data_collection_permissions:
  {"required": ["websiteContent"]}`. Quran checks make no network request
  (the full Quran text ships inside `quran-data.js`), but the hadith
  reference check, on by default, sends each hadith citation's reference
  (for example `bukhari:1`), taken from the page, to Ground Truth's lookup
  service. Nothing else leaves the browser; see `PRIVACY.md`.
- Copies the following files unchanged, byte for byte, from `extension/`
  into `dist/firefox/`: `background.js`, `checker.js`, `content.js`,
  `hadith-checker.js`, `hadith-data.js`, `hadith-view.js`,
  `inject-selection.js`, `popup.html`, `popup.js`, `quran-data.js`, and the
  four PNG icons referenced by the manifest.

No other transformation happens. Every JavaScript file in the shipped package is identical to the same file
in this archive's `extension/` directory - diff them directly to confirm.

## Optional: linting the output

Not required to reproduce the build, but this is how the package was
validated before submission:
```
npx web-ext lint --source-dir dist/firefox
```

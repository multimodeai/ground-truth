// Produces a Firefox/AMO-ready build in dist/firefox/ from the SAME source
// files the Chrome build ships. Run: node tools/build-firefox.js
//
// Deliberately a transform of extension/manifest.json rather than a second
// hand-maintained manifest checked in beside it. Two hand-edited manifests
// drift - someone bumps the version or adds a host permission in one and
// forgets the other, and the divergence only surfaces as a store rejection
// or a silently dead content script weeks later. Every field except the two
// that genuinely cannot be shared is copied straight through, so there is
// exactly one place to edit.
//
// The extension's own JS needs no per-browser variants: the content-side
// scripts use only chrome.runtime.sendMessage and chrome.storage.local in
// their callback form, and background.js is written against the callback
// convention both browsers implement (see the long comment on callApi()
// there).
const fs = require('fs');
const path = require('path');

const SRC = path.join(__dirname, '..', 'extension');
const DEST = path.join(__dirname, '..', 'dist', 'firefox');

// Firefox needs a stable, explicit extension ID to accept an upload and to
// tie later versions to the same AMO listing. Chrome derives its ID from the
// signing key instead, which is why this key exists only on this side.
const GECKO_ID = 'ground-truth@multimodeai.com';

// Manifest V3 itself landed back in Firefox 109, so the floor is set by a
// later constraint: data_collection_permissions below needs 140. That is not
// a painful trade - 140 is the current ESR, so this still covers the whole
// supported population (ESR 140 plus every rapid release above it), and
// Firefox auto-updates. Dropping to a lower floor would buy only the legacy
// 115 ESR while making the data-collection declaration unshippable.
const STRICT_MIN_VERSION = '140.0';

const manifest = JSON.parse(fs.readFileSync(path.join(SRC, 'manifest.json'), 'utf8'));

// The one genuinely incompatible key. Chrome MV3 runs the background script
// as a service worker; Firefox MV3 implements background as an event page and
// supports ONLY the "scripts" form. A manifest carrying just "service_worker"
// leaves Firefox with no background script at all - meaning no context menu,
// with no error to explain why.
delete manifest.background.service_worker;
manifest.background.scripts = ['background.js'];

manifest.browser_specific_settings = {
  gecko: {
    id: GECKO_ID,
    strict_min_version: STRICT_MIN_VERSION,
    // AMO requires every extension to state its data collection up front.
    // Quran checks run entirely in the browser (quran-data.js ships the full
    // text), but the hadith reference check sends the citation's reference
    // (for example "bukhari:1"), taken from the page, to Ground Truth's
    // lookup service. That is website content in Mozilla's categories, and
    // it is on by default, so it is declared as required. Users can still
    // switch the online check off in the popup; nothing else is collected.
    // If the hadith check ever stops leaving the device, this goes back to
    // ['none'].
    data_collection_permissions: { required: ['websiteContent'] },
  },
  // Deliberately no "gecko_android" key. AMO's signing endpoint treats its
  // PRESENCE, not any strict_max_version trick, as the sole opt-in to Android
  // compatibility - omitting it entirely is what keeps the AMO listing
  // desktop-only. That is the right call today: content.js's whole UI is
  // hover-to-reveal (mouseleave to dismiss, a pinned state) with no touch
  // equivalent, and the context-menu "selection" flow has never been tried on
  // Android. Add this key back only alongside an actual touch-UI pass and a
  // real device test, not as a version-floor formality.
};

// Start from a clean directory so a file deleted from extension/ cannot
// survive in a stale build and get shipped.
fs.rmSync(DEST, { recursive: true, force: true });
fs.mkdirSync(DEST, { recursive: true });

// Everything the browser actually loads. Listed explicitly rather than
// copying the whole directory: extension/ also holds README.md, and an AMO
// reviewer should not be handed files the extension does not use.
const FILES = [
  'background.js',
  'checker.js',
  'content.js',
  'hadith-checker.js',
  'hadith-data.js',
  'hadith-view.js',
  'inject-selection.js',
  'popup.html',
  'popup.js',
  'quran-data.js',
];

for (const name of FILES) {
  fs.copyFileSync(path.join(SRC, name), path.join(DEST, name));
}

fs.mkdirSync(path.join(DEST, 'icons'), { recursive: true });
for (const icon of Object.values(manifest.icons)) {
  fs.copyFileSync(path.join(SRC, icon), path.join(DEST, icon));
}

fs.writeFileSync(
  path.join(DEST, 'manifest.json'),
  JSON.stringify(manifest, null, 2) + '\n',
);

console.log(`built Firefox v${manifest.version} -> ${path.relative(process.cwd(), DEST)}`);
console.log(`  ${FILES.length + Object.keys(manifest.icons).length + 1} files, gecko id ${GECKO_ID}, min Firefox ${STRICT_MIN_VERSION}`);
console.log('  lint: npx web-ext lint --source-dir dist/firefox');
console.log('  run:  npx web-ext run --source-dir dist/firefox');

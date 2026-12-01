// Unconditional, always-fires-first: proves the service worker executed at
// all, independent of whether contextMenus registration works. If this line
// never shows up in the service worker console, nothing below it matters -
// the script isn't running in this profile/window at all (wrong Chrome
// profile, Incognito without "Allow in Incognito", or the extension isn't
// actually the one loaded here). On Firefox this is an event page rather
// than a service worker (see tools/build-firefox.js for why), so look in
// about:debugging -> Inspect instead of the service worker console.
console.log('[GROUND TRUTH] background.js executing', {
  time: new Date().toISOString(),
  runtimeId: chrome.runtime.id,
  version: chrome.runtime.getManifest().version,
});

// Cross-browser calling convention. Chrome and Firefox both expose these
// APIs, but disagree on how a result comes back: Chrome's `chrome.*` takes a
// trailing callback and reports failure out-of-band via
// chrome.runtime.lastError, while Firefox's `browser.*` returns a Promise and
// rejects. Firefox ALSO ships the `chrome.*` callback flavor for
// compatibility, so callbacks are the one convention both browsers implement
// - which is why everything below stays on `chrome.*` + callbacks rather than
// awaiting the API call directly.
//
// This is not a style preference. `await chrome.scripting.executeScript(...)`
// returns a real Promise on Chrome but `undefined` on Firefox's compat alias,
// and `await undefined` resolves IMMEDIATELY - so on Firefox the second
// injection below would fire before the first one had defined the function it
// calls. That failure is intermittent and load-dependent, the worst kind to
// find in the wild.
function callApi(invoke) {
  return new Promise((resolve, reject) => {
    invoke((result) => {
      const lastError = chrome.runtime.lastError;
      if (lastError) reject(new Error(lastError.message));
      else resolve(result);
    });
  });
}

try {
  async function registerMenu() {
    // onInstalled fires on every reload during development, not just the
    // first install. Creating a menu item with a fixed id a second time
    // throws ("item already exists") - removeAll first guarantees a clean
    // slate regardless of what state a prior load left behind.
    try {
      await callApi((cb) => chrome.contextMenus.removeAll(cb));
      await callApi((cb) => chrome.contextMenus.create({
        id: 'ground-truth-selection',
        title: 'Check with Ground Truth',
        contexts: ['selection'],
      }, cb));
      console.log('[GROUND TRUTH] context menu created OK: ground-truth-selection');
    } catch (e) {
      console.error('[GROUND TRUTH] context menu registration FAILED:', e && e.message ? e.message : e);
    }
  }

  chrome.runtime.onInstalled.addListener(registerMenu);
  // onInstalled does NOT fire on a plain browser restart (only install/update/
  // chrome_update/shared_module_update) - onStartup catches that case so a
  // "loaded fine at startup, something later broke it" scenario is
  // distinguishable from "never registered this session at all."
  chrome.runtime.onStartup.addListener(registerMenu);
} catch (e) {
  console.error('[GROUND TRUTH] top-level crash before menu registration:', e && e.stack ? e.stack : e);
}

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== 'ground-truth-selection' || !tab?.id) return;

  try {
    await callApi((cb) => chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: ['quran-data.js', 'checker.js', 'inject-selection.js'],
    }, cb));
    await callApi((cb) => chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: (text) => window.__groundTruthShowSelectionResult(text),
      args: [info.selectionText || ''],
    }, cb));
  } catch (e) {
    // Injection can fail on restricted pages (chrome://, about:, the Web
    // Store / addons.mozilla.org, etc). Nothing to recover here - those pages
    // are out of scope by design.
    console.warn('Ground Truth: could not run on this page.', e);
  }
});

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
      files: ['quran-data.js', 'checker.js', 'hadith-data.js', 'hadith-checker.js', 'hadith-view.js', 'inject-selection.js'],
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

// ---------------------------------------------------------------------------
// Hadith reference lookups
//
// The content script, the right-click panel and the popup send a list of
// Sunnah.com references here ({type: 'ground-truth-hadith-lookup', refs:
// ['bukhari:1', 'muslim:809 a']}); this asks Ground Truth's lookup service
// and hands back what it says. Only references are accepted and sent: the
// strict pattern below rejects anything else, so page text cannot be passed
// through by mistake. The service answers with open CORS headers, so no
// extra host permission is needed for it.
//
// Must match DEFAULT_LOOKUP_URL in mcp-server/lookup.js: test/background.test.js
// checks the address this script actually fetches against it.
// ---------------------------------------------------------------------------
const LOOKUP_SERVICE_URL = 'https://ground-truth-hadith-lookup.hudwahab.workers.dev';
const LOOKUP_REF_RE = /^[a-z]{2,20}:\d{1,5}( [a-z])?$/;
const LOOKUP_MAX_REFS = 20;
const LOOKUP_TIMEOUT_MS = 8000;

function readOnlineSetting() {
  return new Promise((resolve) => {
    try {
      chrome.storage.local.get({ hadithOnlineCheck: true }, (items) => {
        resolve(chrome.runtime.lastError ? true : items.hadithOnlineCheck !== false);
      });
    } catch (e) { resolve(true); }
  });
}

async function lookupHadithRefs(refs) {
  if (!Array.isArray(refs) || !refs.length || refs.length > LOOKUP_MAX_REFS || !refs.every((r) => typeof r === 'string' && LOOKUP_REF_RE.test(r))) {
    throw new Error('not a list of hadith references.');
  }
  if (!(await readOnlineSetting())) throw new Error('the online hadith reference check is switched off.');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LOOKUP_TIMEOUT_MS);
  let res;
  try {
    res = await fetch(LOOKUP_SERVICE_URL + '/v1/refs?refs=' + refs.map(encodeURIComponent).join(','), {
      method: 'GET',
      credentials: 'omit',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
  } catch (e) {
    throw new Error('the lookup service could not be reached.');
  } finally {
    clearTimeout(timer);
  }
  if (res.status === 429) throw new Error('the lookup service is busy; try again in a minute.');
  if (!res.ok) throw new Error('the lookup service returned an error (HTTP ' + res.status + ').');
  const body = await res.json();
  if (!body || !Array.isArray(body.data) || !Array.isArray(body.missing)) throw new Error('the lookup service sent an unexpected answer.');
  return { data: body.data, missing: body.missing };
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || message.type !== 'ground-truth-hadith-lookup') return false;
  lookupHadithRefs(message.refs).then(sendResponse, (e) => sendResponse({ error: e && e.message ? e.message : 'the lookup failed.' }));
  return true; // the answer comes asynchronously
});

// Reference lookups for the command-line checker and the MCP server. Each
// lookup is an async function the shared engine calls with a list of
// Sunnah.com references ("bukhari:1", "muslim:809 a") and that returns
// { data: [Sunnah.com hadith records], missing: [refs] } or throws.
//
// Two ways to look a reference up:
//
//   1. Ground Truth's lookup service (the default). It holds the Sunnah.com
//      API key itself and keeps its own monthly-refreshed copy, so users need
//      no key. Only the references are sent.
//
//   2. The user's own Sunnah.com API key (SUNNAH_API_KEY). Calls
//      api.sunnah.com directly, caches each answer on disk for 30 days (the
//      refresh interval Sunnah.com asks for), and stays under 2 requests a
//      second. The key is read from the environment only and is never
//      written anywhere.
//
// Never: shipping an API key in this package.

const fs = require('fs');
const os = require('os');
const path = require('path');

// Where Ground Truth's lookup service answers. Must match LOOKUP_SERVICE_URL
// in extension/background.js (test/background.test.js checks the address
// the extension fetches against this one). Override with
// GROUND_TRUTH_LOOKUP_URL, for example to point at a local copy of
// lookup-service/ during development.
const DEFAULT_LOOKUP_URL = 'https://ground-truth-hadith-lookup.hudwahab.workers.dev';

const SUNNAH_API = 'https://api.sunnah.com/v1/hadiths/refs';
const CACHE_DAYS_FOUND = 30;
const CACHE_DAYS_MISSING = 7; // a missing number can appear after a correction, so ask again sooner
const MIN_INTERVAL_MS = 500; // at most 2 requests a second to Sunnah.com
const TIMEOUT_MS = 8000;

// The only reference shape ever sent anywhere or used in a file name.
const REF_RE = /^[a-z0-9]{2,20}:\d{1,5}( [a-z])?$/;

function userAgent(version) {
  return 'ground-truth/' + version + ' (+https://github.com/multimodeai/ground-truth)';
}

async function fetchJson(doFetch, url, headers) {
  const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), TIMEOUT_MS) : null;
  try {
    const res = await doFetch(url, { headers, signal: ctrl ? ctrl.signal : undefined });
    if (res.status === 429) throw new Error('the lookup is rate-limited right now; try again in a minute');
    if (!res.ok) throw new Error('the lookup returned HTTP ' + res.status);
    return await res.json();
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function checkRefs(refs) {
  for (const r of refs) if (!REF_RE.test(r)) throw new Error('not a hadith reference: ' + JSON.stringify(r));
}

// 1. Ground Truth's lookup service.
function serviceLookup(baseUrl, options) {
  const opts = options || {};
  const doFetch = opts.fetch || fetch;
  const base = String(baseUrl || DEFAULT_LOOKUP_URL).replace(/\/+$/, '');
  return async function lookup(refs) {
    checkRefs(refs);
    const url = base + '/v1/refs?refs=' + refs.map(encodeURIComponent).join(',');
    let body;
    try {
      body = await fetchJson(doFetch, url, { 'User-Agent': userAgent(opts.version || 'dev'), Accept: 'application/json' });
    } catch (e) {
      const why = e && e.name === 'AbortError' ? 'the lookup service did not answer in time' : (e && /lookup/.test(e.message) ? e.message : 'could not reach the lookup service');
      throw new Error(why);
    }
    if (!body || !Array.isArray(body.data) || !Array.isArray(body.missing)) throw new Error('the lookup service sent an unexpected answer');
    return { data: body.data, missing: body.missing };
  };
}

function defaultCacheDir() {
  if (process.env.GROUND_TRUTH_CACHE_DIR) return process.env.GROUND_TRUTH_CACHE_DIR;
  const base = process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache');
  return path.join(base, 'ground-truth', 'sunnah');
}

function cacheFile(dir, ref) {
  return path.join(dir, ref.replace(':', '_').replace(' ', '_') + '.json');
}

// 2. The user's own Sunnah.com API key.
function sunnahKeyLookup(apiKey, options) {
  const opts = options || {};
  const doFetch = opts.fetch || fetch;
  const dir = opts.cacheDir || defaultCacheDir();
  const now = opts.now || (() => Date.now());
  let lastCall = 0;

  function readCache(ref) {
    try {
      const entry = JSON.parse(fs.readFileSync(cacheFile(dir, ref), 'utf8'));
      const ageDays = (now() - Date.parse(entry.fetchedAt)) / 86400000;
      const limit = entry.missing ? CACHE_DAYS_MISSING : CACHE_DAYS_FOUND;
      return ageDays >= 0 && ageDays < limit ? entry : null;
    } catch (e) {
      return null;
    }
  }

  function writeCache(ref, entry) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(cacheFile(dir, ref), JSON.stringify(entry));
    } catch (e) { /* a cache that cannot be written only costs a repeat request */ }
  }

  return async function lookup(refs) {
    checkRefs(refs);
    const data = [], missing = [], toFetch = [];
    for (const ref of refs) {
      const hit = readCache(ref);
      if (!hit) toFetch.push(ref);
      else if (hit.missing) missing.push(ref);
      else data.push(hit.record);
    }
    if (toFetch.length) {
      const wait = lastCall + MIN_INTERVAL_MS - now();
      if (wait > 0) await new Promise(r => setTimeout(r, wait));
      lastCall = now();
      let body;
      try {
        body = await fetchJson(doFetch, SUNNAH_API + '?refs=' + toFetch.map(encodeURIComponent).join(','), {
          'X-API-Key': apiKey,
          'User-Agent': userAgent(opts.version || 'dev'),
          Accept: 'application/json',
        });
      } catch (e) {
        throw new Error(e && e.name === 'AbortError' ? 'Sunnah.com did not answer in time' : (e && /lookup/.test(e.message) ? e.message.replace('the lookup', 'Sunnah.com') : 'could not reach Sunnah.com'));
      }
      const fetchedAt = new Date(now()).toISOString();
      const got = new Set();
      for (const rec of (body && body.data) || []) {
        const ref = rec.collection + ':' + rec.hadithNumber;
        const record = { ...rec, fetchedAt };
        got.add(ref);
        data.push(record);
        if (REF_RE.test(ref)) writeCache(ref, { fetchedAt, record });
      }
      for (const ref of (body && body.missing) || []) {
        if (!toFetch.includes(ref)) continue;
        missing.push(ref);
        writeCache(ref, { fetchedAt, missing: true });
      }
      // A reference Sunnah.com neither returned nor listed as missing is
      // left out of both, so the engine reports it as unchecked.
    }
    return { data, missing };
  };
}

// Picks the lookup from flags and environment. Precedence: an explicit
// "off", then the user's own key, then the lookup service.
function resolveLookup(config) {
  const cfg = config || {};
  const env = cfg.env || process.env;
  if (cfg.offline || (env.GROUND_TRUTH_LOOKUP || '').toLowerCase() === 'off') {
    return { mode: 'off', lookup: null, offReason: 'online reference checks are switched off.' };
  }
  if (env.SUNNAH_API_KEY) {
    return { mode: 'sunnah-key', lookup: sunnahKeyLookup(env.SUNNAH_API_KEY, { fetch: cfg.fetch, version: cfg.version }) };
  }
  const url = env.GROUND_TRUTH_LOOKUP_URL || DEFAULT_LOOKUP_URL;
  return { mode: 'service', url, lookup: serviceLookup(url, { fetch: cfg.fetch, version: cfg.version }) };
}

module.exports = { DEFAULT_LOOKUP_URL, serviceLookup, sunnahKeyLookup, resolveLookup, REF_RE };

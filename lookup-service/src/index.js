// Ground Truth's hadith lookup service: a Cloudflare Worker that answers
// "does this Sunnah.com reference exist, and what is its text" for the
// browser extension, the command-line checker and the MCP server, so none of
// them has to carry a Sunnah.com API key.
//
// What it does, and deliberately does not do:
//   - One endpoint: GET /v1/refs?refs=bukhari:1,muslim:809%20a
//     At most 20 references per request, each "collection:number" in one of
//     the six collections Ground Truth checks. It answers only for the
//     references asked; there is no browse, list or search endpoint. What it
//     returns is the text Sunnah.com itself publishes, one hadith per
//     reference.
//   - Keeps its own copy of each answer (Cloudflare KV) and refreshes it
//     from Sunnah.com after 30 days, as Sunnah.com asks ("make your own
//     cache or database to serve your app", refreshed at least monthly).
//     Only references not in that copy, or due for a refresh, reach Sunnah.com.
//   - Caps calls to Sunnah.com with one shared budget (the UPSTREAM_BUDGET
//     binding, 3 calls a minute: at most 4,320 a day per Cloudflare location,
//     under the key's 5,000 a day). Past it, a reference not in the copy comes
//     back "unavailable", and the checkers offer an "Open on Sunnah.com" link.
//   - Holds the Sunnah.com API key as a Cloudflare secret (SUNNAH_API_KEY).
//     The key never appears in a response, a log or this repository.
//   - Rate-limits each client address (Cloudflare's rate-limiting binding).
//     That slows one address down; it does not stop anyone patient from
//     asking for many references over days.
//   - Keeps no request logs: nothing here logs a reference or an address,
//     and observability is switched off in wrangler.toml.
//   - Open CORS, so the extension can call it from its background script
//     without asking users for a new site permission.

export const MAX_REFS = 20;
export const COLLECTIONS = new Set(['bukhari', 'muslim', 'abudawud', 'tirmidhi', 'nasai', 'ibnmajah']);
const REF_RE = /^([a-z]+):(\d{1,5})( [a-z])?$/;
const DAY = 86400000;
export const FRESH_DAYS_FOUND = 30;
export const FRESH_DAYS_MISSING = 7;
const KEEP_SECONDS_FOUND = 60 * 86400; // an unrequested entry drops out of KV after 60 days
const KEEP_SECONDS_MISSING = 14 * 86400;
const UPSTREAM = 'https://api.sunnah.com/v1/hadiths/refs';
const UPSTREAM_TIMEOUT_MS = 8000;
const UPSTREAM_BUDGET_KEY = 'sunnah-api';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Accept, Content-Type',
  'Access-Control-Max-Age': '86400',
};

function json(status, body, extra) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...CORS, ...(extra || {}) },
  });
}

export function parseRefs(raw) {
  if (raw == null || raw === '') return { error: 'Pass refs, for example ?refs=bukhari:1,muslim:809%20a' };
  if (raw.length > 600) return { error: 'Too many references (at most ' + MAX_REFS + ').' };
  const refs = [...new Set(raw.split(',').map(s => s.trim().replace(/\s+/g, ' ').toLowerCase()).filter(Boolean))];
  if (!refs.length) return { error: 'Pass refs, for example ?refs=bukhari:1' };
  if (refs.length > MAX_REFS) return { error: 'Too many references (at most ' + MAX_REFS + ' per request).' };
  const bad = refs.filter(r => {
    const m = REF_RE.exec(r);
    return !m || !COLLECTIONS.has(m[1]);
  });
  if (bad.length) return { error: 'Not a reference this service answers: ' + bad.slice(0, 5).join(', ') };
  return { refs };
}

// Only what Ground Truth uses: the numbers, the English and Arabic text,
// the chapter title and the grades (with their graders).
export function trimRecord(rec, fetchedAt) {
  return {
    collection: rec.collection,
    bookNumber: rec.bookNumber,
    chapterId: rec.chapterId,
    hadithNumber: rec.hadithNumber,
    fetchedAt,
    hadith: (rec.hadith || [])
      .filter(h => h.lang === 'en' || h.lang === 'ar')
      .map(h => ({ lang: h.lang, chapterNumber: h.chapterNumber, chapterTitle: h.chapterTitle, body: h.body, grades: h.grades })),
  };
}

async function fetchUpstream(refs, env, doFetch) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), UPSTREAM_TIMEOUT_MS);
  try {
    const res = await doFetch(UPSTREAM + '?refs=' + refs.map(encodeURIComponent).join(','), {
      headers: {
        'X-API-Key': env.SUNNAH_API_KEY,
        Accept: 'application/json',
        'User-Agent': 'ground-truth-lookup/1.0 (+https://github.com/multimodeai/ground-truth)',
      },
      signal: ctrl.signal,
    });
    if (!res.ok) return null;
    const body = await res.json();
    return body && Array.isArray(body.data) ? body : null;
  } catch (e) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// Every call to Sunnah.com, whoever asked, counts against one shared key on
// the UPSTREAM_BUDGET binding. No binding, or a binding that fails, means no
// call, so the API key's daily quota is never spent unmetered.
async function upstreamAllowed(env) {
  if (!env.UPSTREAM_BUDGET) return false;
  try { return (await env.UPSTREAM_BUDGET.limit({ key: UPSTREAM_BUDGET_KEY })).success === true; } catch (e) { return false; }
}

function isFresh(entry, now) {
  if (!entry || !entry.fetchedAt) return false;
  const age = now - Date.parse(entry.fetchedAt);
  return age >= 0 && age < (entry.missing ? FRESH_DAYS_MISSING : FRESH_DAYS_FOUND) * DAY;
}

export async function handleRefs(refs, env, ctx, options) {
  const opts = options || {};
  const now = opts.now ? opts.now() : Date.now();
  const doFetch = opts.fetch || fetch;
  const kv = env.HADITH_CACHE;

  const entries = new Map();
  await Promise.all(refs.map(async ref => {
    try { entries.set(ref, kv ? await kv.get('ref:' + ref, 'json') : null); } catch (e) { entries.set(ref, null); }
  }));

  const toFetch = refs.filter(r => !isFresh(entries.get(r), now));
  const fresh = new Map();
  if (toFetch.length && env.SUNNAH_API_KEY && await upstreamAllowed(env)) {
    const body = await fetchUpstream(toFetch, env, doFetch);
    if (body) {
      const fetchedAt = new Date(now).toISOString();
      const asked = new Set(toFetch);
      const writes = [];
      for (const rec of body.data) {
        const ref = rec.collection + ':' + rec.hadithNumber;
        if (!asked.has(ref)) continue;
        const entry = { fetchedAt, record: trimRecord(rec, fetchedAt) };
        fresh.set(ref, entry);
        if (kv) writes.push(kv.put('ref:' + ref, JSON.stringify(entry), { expirationTtl: KEEP_SECONDS_FOUND }));
      }
      for (const ref of body.missing || []) {
        if (!asked.has(ref)) continue;
        const entry = { fetchedAt, missing: true };
        fresh.set(ref, entry);
        if (kv) writes.push(kv.put('ref:' + ref, JSON.stringify(entry), { expirationTtl: KEEP_SECONDS_MISSING }));
      }
      // Cache writes finish after the response; a failed write (for example
      // the free plan's daily write limit) only means asking again later.
      const settle = Promise.allSettled(writes);
      if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(settle);
    }
  }

  const data = [], missing = [], unavailable = [];
  for (const ref of refs) {
    // Freshly fetched beats cached; a stale cached copy is still served if
    // Sunnah.com could not be reached or the budget is spent, marked with
    // its fetch date.
    const entry = fresh.get(ref) || entries.get(ref);
    if (!entry) unavailable.push(ref);
    else if (entry.missing) missing.push(ref);
    else data.push(entry.record);
  }
  return { count: data.length, missing, unavailable, data };
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    if (url.pathname !== '/v1/refs') return json(404, { error: 'Not found. The only endpoint is GET /v1/refs?refs=collection:number,...' });
    if (request.method !== 'GET') return json(405, { error: 'Use GET.' }, { Allow: 'GET, OPTIONS' });

    if (env.RATE_LIMITER) {
      const key = request.headers.get('CF-Connecting-IP') || 'unknown';
      let allowed = true;
      try { allowed = (await env.RATE_LIMITER.limit({ key })).success; } catch (e) { allowed = true; }
      if (!allowed) return json(429, { error: 'Too many requests from this address. Try again in a minute.' }, { 'Retry-After': '60' });
    }

    const parsed = parseRefs(url.searchParams.get('refs'));
    if (parsed.error) return json(400, { error: parsed.error });

    const result = await handleRefs(parsed.refs, env, ctx);
    return json(200, {
      ...result,
      source: 'Sunnah.com',
      note: 'Hadith text and grades from Sunnah.com (https://sunnah.com); English translations belong to their publishers. Link back to https://sunnah.com/{collection}:{hadithNumber} when showing a hadith.',
    });
  },
};

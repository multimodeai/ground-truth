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
//   - Keeps its own copy of the six books in Cloudflare D1 (schema.sql), as
//     Sunnah.com recommends ("make your own cache or database to serve your
//     app", refreshed at least monthly). An ordinary check reads the copy and
//     does not call the Sunnah.com API.
//   - Fills and refreshes the copy itself on a schedule (the cron in
//     wrangler.toml, every 2 minutes): each run fetches at most one page of
//     100 hadiths from Sunnah.com's list endpoint, so at most 720 requests a
//     day, far under the key's 5 a second and 5,000 a day. A collection is
//     fetched again 30 days after its last complete pass, and hadiths
//     Sunnah.com no longer lists are dropped at the end of each pass.
//   - Until a collection's first pass is complete, a reference in it that the
//     copy does not hold yet is asked from Sunnah.com directly, behind a
//     backstop: the UPSTREAM_BUDGET rate limit, 3 calls a minute with one key
//     for every caller. Cloudflare counts that limit per location, so it
//     limits each location, not the worldwide total; what keeps the key's
//     daily budget safe is the copy. Past the limit, such a reference comes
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
export const REFRESH_DAYS = 30;
export const PAGE_SIZE = 100; // the largest page Sunnah.com's list endpoint serves
const REF_RE = /^([a-z]+):(\d{1,5})( [a-z])?$/;
const DAY = 86400000;
const API = 'https://api.sunnah.com/v1/hadiths';
const UPSTREAM_TIMEOUT_MS = 8000;
const UPSTREAM_BUDGET_KEY = 'sunnah-api';
const ROWS_PER_INSERT = 20; // 4 values a row, under D1's 100 bound values per query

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

function refOf(rec) { return rec.collection + ':' + rec.hadithNumber; }

async function fetchSunnah(url, env, doFetch) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), UPSTREAM_TIMEOUT_MS);
  try {
    const res = await doFetch(url, {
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

// Every direct call to Sunnah.com from a check, whoever asked, counts against
// one shared key on the UPSTREAM_BUDGET binding. No binding, or a binding
// that fails, means no call.
async function upstreamAllowed(env) {
  if (!env.UPSTREAM_BUDGET) return false;
  try { return (await env.UPSTREAM_BUDGET.limit({ key: UPSTREAM_BUDGET_KEY })).success === true; } catch (e) { return false; }
}

// What the copy holds for these references, and which collections have had
// a complete pass (so a number missing from the copy is not on Sunnah.com).
// A copy that cannot be read counts as empty.
async function readCopy(refs, db) {
  const records = new Map(), complete = new Set();
  if (!db) return { records, complete };
  try {
    const [rows, fills] = await db.batch([
      db.prepare('SELECT ref, record FROM hadith WHERE ref IN (' + refs.map(() => '?').join(', ') + ')').bind(...refs),
      db.prepare('SELECT collection FROM fill WHERE completed_at IS NOT NULL'),
    ]);
    for (const r of rows.results) records.set(r.ref, JSON.parse(r.record));
    for (const f of fills.results) complete.add(f.collection);
  } catch (e) {
    records.clear();
    complete.clear();
  }
  return { records, complete };
}

export async function handleRefs(refs, env, options) {
  const opts = options || {};
  const now = opts.now ? opts.now() : Date.now();
  const doFetch = opts.fetch || fetch;

  const { records, complete } = await readCopy(refs, env.HADITH_DB);
  const missing = new Set(refs.filter(r => !records.has(r) && complete.has(r.split(':')[0])));
  const toFetch = refs.filter(r => !records.has(r) && !missing.has(r));
  if (toFetch.length && env.SUNNAH_API_KEY && await upstreamAllowed(env)) {
    const body = await fetchSunnah(API + '/refs?refs=' + toFetch.map(encodeURIComponent).join(','), env, doFetch);
    if (body) {
      const asked = new Set(toFetch);
      const fetchedAt = new Date(now).toISOString();
      for (const rec of body.data) if (asked.has(refOf(rec))) records.set(refOf(rec), trimRecord(rec, fetchedAt));
      for (const ref of body.missing || []) if (asked.has(ref)) missing.add(ref);
    }
  }

  const data = [], unavailable = [];
  for (const ref of refs) {
    if (records.has(ref)) data.push(records.get(ref));
    else if (!missing.has(ref)) unavailable.push(ref);
  }
  return { count: data.length, missing: refs.filter(r => missing.has(r)), unavailable, data };
}

// One scheduled step of filling or refreshing the copy: at most one request
// to Sunnah.com, for one page of PAGE_SIZE hadiths. Collections are taken in
// order; one is due again REFRESH_DAYS after its last complete pass. Returns
// what it did, or null when there was nothing to do.
export async function refreshStep(env, options) {
  const opts = options || {};
  const now = opts.now ? opts.now() : Date.now();
  const doFetch = opts.fetch || fetch;
  const db = env.HADITH_DB;
  if (!db || !env.SUNNAH_API_KEY) return null;

  const { results } = await db.prepare('SELECT collection, next_page, started_at, completed_at FROM fill').all();
  const fills = new Map(results.map(f => [f.collection, f]));
  const stamp = new Date(now).toISOString();
  for (const collection of COLLECTIONS) {
    const f = fills.get(collection);
    const inPass = !!f && (!f.completed_at || f.started_at > f.completed_at);
    if (f && !inPass && now - Date.parse(f.completed_at) < REFRESH_DAYS * DAY) continue;
    const page = inPass ? f.next_page : 1;
    const startedAt = inPass ? f.started_at : stamp;

    const body = await fetchSunnah(API + '?collection=' + collection + '&limit=' + PAGE_SIZE + '&page=' + page, env, doFetch);
    if (!body) return { collection, page, fetched: false };
    const done = !body.next || !body.data.length;

    const statements = [];
    for (let i = 0; i < body.data.length; i += ROWS_PER_INSERT) {
      const rows = body.data.slice(i, i + ROWS_PER_INSERT);
      statements.push(db.prepare(
        'INSERT INTO hadith (ref, collection, record, fetched_at) VALUES ' + rows.map(() => '(?, ?, ?, ?)').join(', ') +
        ' ON CONFLICT (ref) DO UPDATE SET record = excluded.record, fetched_at = excluded.fetched_at'
      ).bind(...rows.flatMap(rec => [refOf(rec), collection, JSON.stringify(trimRecord(rec, stamp)), stamp])));
    }
    statements.push(db.prepare(
      'INSERT INTO fill (collection, next_page, started_at, completed_at) VALUES (?, ?, ?, ?)' +
      ' ON CONFLICT (collection) DO UPDATE SET next_page = excluded.next_page, started_at = excluded.started_at, completed_at = excluded.completed_at'
    ).bind(collection, page + 1, startedAt, done ? stamp : (f ? f.completed_at : null)));
    if (done) statements.push(db.prepare('DELETE FROM hadith WHERE collection = ? AND fetched_at < ?').bind(collection, startedAt));
    await db.batch(statements);
    return { collection, page, fetched: true, done };
  }
  return null;
}

export default {
  async fetch(request, env) {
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

    const result = await handleRefs(parsed.refs, env);
    return json(200, {
      ...result,
      source: 'Sunnah.com',
      note: 'Hadith text and grades from Sunnah.com (https://sunnah.com); English translations belong to their publishers. Link back to https://sunnah.com/{collection}:{hadithNumber} when showing a hadith.',
    });
  },

  async scheduled(controller, env, ctx) {
    ctx.waitUntil(refreshStep(env));
  },
};

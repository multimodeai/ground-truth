// Ground Truth's hadith lookup service: a Cloudflare Worker that answers
// "does this Sunnah.com reference exist, and what is its text" for the
// browser extension, the command-line checker and the MCP server, so none of
// them has to carry a Sunnah.com API key.
//
// What it does, and deliberately does not do:
//   - One lookup endpoint: GET /v1/refs?refs=bukhari:1,muslim:809%20a
//     At most 20 references per request, each "collection:number" in one of
//     the six collections Ground Truth checks. It answers only for the
//     references asked; there is no browse, list or search endpoint. What it
//     returns is the text Sunnah.com itself publishes, one hadith per
//     reference.
//   - One progress endpoint: GET /v1/status says, per collection, how far the
//     copy has got and how Sunnah.com last answered the fill (an HTTP status
//     and a count of failures in a row). No hadith text, no references asked,
//     no addresses.
//   - Keeps its own copy of the six books in Cloudflare D1 (schema.sql), as
//     Sunnah.com recommends ("make your own cache or database to serve your
//     app", refreshed at least monthly). An ordinary check reads the copy and
//     does not call the Sunnah.com API.
//   - Fills and refreshes the copy itself on a schedule (the cron in
//     wrangler.toml, every minute). Each run makes at most one request to
//     Sunnah.com: first a collection's list of books, then each book's
//     hadiths, 100 at a time. A full pass of the six books is about 540
//     requests (about 9 hours); a collection is fetched again 30 days after
//     its last complete pass, and hadiths Sunnah.com no longer lists are
//     dropped at the end of each pass. A hadith a pass skipped is asked for
//     again from an hour after the pass completes, until Sunnah.com answers
//     it or answers with an error (which it also does when overloaded).
//   - Until a collection's first pass is complete, a reference the copy does
//     not hold yet comes back "unavailable", and the checkers offer an
//     "Open on Sunnah.com" link.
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
export const SKIPPED_RETRY_DELAY_MS = 60 * 60000;
export const PAGE_SIZE = 100; // the largest page Sunnah.com serves; it caps any larger limit at 100
const REF_RE = /^([a-z]+):(\d{1,5})( [a-z])?$/;
const DAY = 86400000;
export const API = 'https://api.sunnah.com/v1/collections/';
const UPSTREAM_TIMEOUT_MS = 8000;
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
  const refs = [...new Set(raw.split(',').map(normalizeRef).filter(Boolean))];
  if (!refs.length) return { error: 'Pass refs, for example ?refs=bukhari:1' };
  if (refs.length > MAX_REFS) return { error: 'Too many references (at most ' + MAX_REFS + ' per request).' };
  const bad = refs.filter(r => {
    const m = REF_RE.exec(r);
    return !m || !COLLECTIONS.has(m[1]);
  });
  if (bad.length) return { error: 'Not a reference this service answers: ' + bad.slice(0, 5).join(', ') };
  return { refs };
}

function normalizeRef(s) { return s.trim().replace(/\s+/g, ' ').toLowerCase(); }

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

// The key a record is stored under, in the same form parseRefs gives a
// reference that is asked for ("muslim:809 a").
export function refOf(rec) { return normalizeRef(rec.collection + ':' + rec.hadithNumber); }

// The two Sunnah.com routes the fill uses, both paged ({ data, total, limit,
// previous, next }, next is null on the last page).
export function booksUrl(collection, page) {
  return API + collection + '/books?limit=' + PAGE_SIZE + '&page=' + page;
}
export function bookHadithsUrl(collection, book, page, limit) {
  return API + collection + '/books/' + encodeURIComponent(book) + '/hadiths?limit=' + (limit || PAGE_SIZE) + '&page=' + page;
}

// One request to Sunnah.com. Returns { body } on success, otherwise
// { status, error }: the HTTP status (0 when there was none) and a short
// reason. Neither carries anything from the request.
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
    if (!res.ok) return { status: res.status, error: 'http ' + res.status };
    let body;
    try { body = await res.json(); } catch (e) { return { status: res.status, error: 'not json' }; }
    if (!body || !Array.isArray(body.data)) return { status: res.status, error: 'no data list' };
    return { status: res.status, body };
  } catch (e) {
    return { status: 0, error: ctrl.signal.aborted ? 'timeout' : 'network' };
  } finally {
    clearTimeout(timer);
  }
}

// What the copy holds for these references, and which collections have had
// a complete pass (so a number missing from the copy is not on Sunnah.com),
// each with the gaps that pass left (hadiths Sunnah.com could not serve).
// A copy that cannot be read counts as empty.
async function readCopy(refs, db) {
  const records = new Map(), complete = new Map();
  if (!db) return { records, complete };
  try {
    const [rows, fills] = await db.batch([
      db.prepare('SELECT ref, record FROM hadith WHERE ref IN (' + refs.map(() => '?').join(', ') + ')').bind(...refs),
      db.prepare('SELECT fill.collection, fill_pass.done_gaps FROM fill LEFT JOIN fill_pass ON fill_pass.collection = fill.collection WHERE fill.completed_at IS NOT NULL'),
    ]);
    for (const r of rows.results) records.set(r.ref, JSON.parse(r.record));
    for (const f of fills.results) complete.set(f.collection, JSON.parse(f.done_gaps || '[]'));
  } catch (e) {
    records.clear();
    complete.clear();
  }
  return { records, complete };
}

export async function handleRefs(refs, env) {
  const { records, complete } = await readCopy(refs, env.HADITH_DB);
  const missing = new Set(refs.filter(r => {
    const gaps = complete.get(r.split(':')[0]);
    return !records.has(r) && gaps && !inGap(r, gaps);
  }));

  const data = [], unavailable = [];
  for (const ref of refs) {
    if (records.has(ref)) data.push(records.get(ref));
    else if (!missing.has(ref)) unavailable.push(ref);
  }
  return { count: data.length, missing: refs.filter(r => missing.has(r)), unavailable, data };
}

const PASS_COLUMNS = 'collection, started_at, books, books_listed, book_index, page_size, tries, stored, skipped, gaps, done_gaps, last_status, last_error, last_at, failures';

async function readProgress(db) {
  const [fills, passes] = await db.batch([
    db.prepare('SELECT collection, next_page, started_at, completed_at FROM fill'),
    db.prepare('SELECT ' + PASS_COLUMNS + ' FROM fill_pass'),
  ]);
  return {
    fills: new Map(fills.results.map(f => [f.collection, f])),
    passes: new Map(passes.results.map(p => [p.collection, p])),
  };
}

// A pass is under way when the fill row says so (completed_at empty or
// earlier than started_at) and fill_pass holds the book list for that pass.
function inPass(f, p) {
  return !!f && !!p && p.started_at != null && p.started_at === f.started_at && (!f.completed_at || f.started_at > f.completed_at);
}

const UPSERT_FILL =
  'INSERT INTO fill (collection, next_page, started_at, completed_at) VALUES (?, ?, ?, ?)' +
  ' ON CONFLICT (collection) DO UPDATE SET next_page = excluded.next_page, started_at = excluded.started_at, completed_at = excluded.completed_at';

// Writes these fill_pass columns for a collection (the names are this file's
// own, never input).
function savePass(db, collection, fields) {
  const cols = Object.keys(fields);
  return db.prepare(
    'INSERT INTO fill_pass (collection, ' + cols.join(', ') + ') VALUES (?' + ', ?'.repeat(cols.length) + ')' +
    ' ON CONFLICT (collection) DO UPDATE SET ' + cols.map(c => c + ' = excluded.' + c).join(', ')
  ).bind(collection, ...cols.map(c => fields[c]));
}

// A failed request leaves the pass where it was and only notes the failure
// (adding 1 to tries when the error counts against the request), so the same
// request is made again later.
const NOTE_FAILURE =
  'INSERT INTO fill_pass (collection, last_status, last_error, last_at, tries, failures) VALUES (?, ?, ?, ?, ?, 1)' +
  ' ON CONFLICT (collection) DO UPDATE SET last_status = excluded.last_status, last_error = excluded.last_error,' +
  ' last_at = excluded.last_at, tries = fill_pass.tries + excluded.tries, failures = fill_pass.failures + 1';

// Some hadiths cannot be fetched at all: Sunnah.com answers HTTP 200 with an
// internal error in place of the data, for the hadith on its own and for any
// page that holds it (Bukhari 6940 did on 6 Dec 2026). It gives the same
// answer when it is overloaded, so an error only counts against a request
// when it comes right after Sunnah.com answered correctly. After any failed
// request for hadiths, the fill asks for the collection's list of books as a
// check (waiting WAIT_MS first when the error counted, and again between
// checks that fail), and asks for the hadiths again only once the check is
// answered. While Sunnah.com is overloaded or down the checks fail, so
// nothing counts. A page with RETRIES errors that count is asked for again in
// smaller pages (100, then 10, then 1 hadith), and a single hadith with
// RETRIES of them, at least WAIT_MS apart, is skipped. A skipped hadith's book
// is remembered as a gap: a number in that book's range that the copy lacks
// is answered "unavailable", never "missing". A pass's skipped hadiths are
// asked for again after the pass completes (retrySkipped), so a partial
// outage, which can skip a few real hadiths, costs hours rather than the
// month to the next pass when it is over by the time of the retry. Any
// other failure (no answer, a timeout, HTTP 429 or 5xx) never counts.
const RETRIES = 2;
const WAIT_MS = 5 * 60000;

function sizes(base) {
  const ladder = [base];
  if (base > 10 && base % 10 === 0) ladder.push(10);
  if (base > 1) ladder.push(1);
  return ladder;
}

function hadithNumber(ref) { return parseInt(ref.split(':')[1], 10); }
function inGap(ref, gaps) {
  const n = hadithNumber(ref);
  return gaps.some(g => n >= g.from && n <= g.to);
}
function bookEntry(b) {
  const n = v => (Number.isInteger(v) ? v : null);
  return [String(b.bookNumber), n(b.hadithStartNumber), n(b.hadithEndNumber)];
}

function hadithInserts(db, collection, rows, stamp) {
  const statements = [];
  for (let i = 0; i < rows.length; i += ROWS_PER_INSERT) {
    const chunk = rows.slice(i, i + ROWS_PER_INSERT);
    statements.push(db.prepare(
      'INSERT INTO hadith (ref, collection, record, fetched_at) VALUES ' + chunk.map(() => '(?, ?, ?, ?)').join(', ') +
      ' ON CONFLICT (ref) DO UPDATE SET record = excluded.record, fetched_at = excluded.fetched_at'
    ).bind(...chunk.flatMap(rec => [refOf(rec), collection, JSON.stringify(trimRecord(rec, stamp)), stamp])));
  }
  return statements;
}

// One scheduled step of filling or refreshing the copy: at most one request
// to Sunnah.com. Collections are taken in order; one is due again
// REFRESH_DAYS after its last complete pass. A pass first lists the
// collection's books (one request per page of 100 books; every one of the six
// fits in one page), then fetches each book's hadiths a page of PAGE_SIZE at
// a time. Returns what it did, or null when there was nothing to do.
// options.fetch and options.now stand in for the network and the clock;
// options.pageSize asks for smaller pages of hadiths (the recorded tests).
export async function refreshStep(env, options) {
  const opts = options || {};
  const now = opts.now ? opts.now() : Date.now();
  const doFetch = opts.fetch || fetch;
  const db = env.HADITH_DB;
  if (!db || !env.SUNNAH_API_KEY) return null;

  const { fills, passes } = await readProgress(db);
  const stamp = new Date(now).toISOString();
  for (const collection of COLLECTIONS) {
    const f = fills.get(collection), p = passes.get(collection);
    const going = inPass(f, p);
    if (!going && f && f.completed_at && now - Date.parse(f.completed_at) < REFRESH_DAYS * DAY) {
      if (now - Date.parse(f.completed_at) >= SKIPPED_RETRY_DELAY_MS) {
        const retried = await retrySkipped(db, collection, p, stamp, env, doFetch);
        if (retried) return retried;
      }
      continue;
    }
    const completedAt = f ? f.completed_at : null;
    const ok = { last_status: 200, last_error: null, last_at: stamp, tries: 0, failures: 0 };

    // Start a pass, or carry on listing its books.
    if (!going || !p.books_listed) {
      const page = going ? f.next_page : 1;
      const startedAt = going ? f.started_at : stamp;
      const got = await fetchSunnah(booksUrl(collection, page), env, doFetch);
      if (!got.body) return failed(db, collection, { kind: 'books', page }, got, stamp);
      const books = (going ? JSON.parse(p.books) : []).concat(got.body.data.map(bookEntry));
      const listed = !got.body.next || !got.body.data.length;
      if (listed && !books.length) return failed(db, collection, { kind: 'books', page }, { status: got.status, error: 'no books' }, stamp);
      const statements = [
        db.prepare(UPSERT_FILL).bind(collection, listed ? 1 : page + 1, startedAt, completedAt),
        savePass(db, collection, {
          started_at: startedAt, books: JSON.stringify(books), books_listed: listed ? 1 : 0, book_index: 0, page_size: null,
          stored: 0, skipped: 0, gaps: '[]', ...ok, last_status: got.status,
        }),
      ];
      if (!going) statements.push(db.prepare('DELETE FROM fill_retry WHERE collection = ?').bind(collection));
      await db.batch(statements);
      return { collection, kind: 'books', page, fetched: true, books: books.length, listed };
    }

    // After a failed request, check that Sunnah.com is answering before the
    // hadiths are asked for again (see RETRIES).
    if (p.last_error != null) {
      if (p.tries > 0 && now - Date.parse(p.last_at) < WAIT_MS) return { collection, kind: 'wait', fetched: false };
      const got = await fetchSunnah(booksUrl(collection, 1), env, doFetch);
      if (!got.body) return failed(db, collection, { kind: 'check' }, got, stamp);
      await db.batch([savePass(db, collection, { last_status: got.status, last_error: null, last_at: stamp })]);
      return { collection, kind: 'check', fetched: true };
    }

    // Fetch the next page of the current book's hadiths.
    const books = JSON.parse(p.books);
    const [book, from, to] = books[p.book_index];
    const ladder = sizes(opts.pageSize || PAGE_SIZE);
    const size = ladder.includes(p.page_size) ? p.page_size : ladder[0];
    const page = f.next_page, offset = (page - 1) * size;
    const step = { kind: 'hadiths', book, page, size };
    const got = await fetchSunnah(bookHadithsUrl(collection, book, page, size), env, doFetch);
    let rows = [], bookDone = false, gaps = JSON.parse(p.gaps || '[]'), skipped = p.skipped, retryRow = null;
    if (got.body) {
      rows = got.body.data;
      bookDone = !got.body.next || !rows.length;
    } else {
      // Sunnah.com answered with an error where the hadiths should be.
      const counts = got.status === 200;
      if (p.tries + counts < RETRIES) return failed(db, collection, step, got, stamp, { counts });
      const note = { last_status: got.status, last_error: got.error, last_at: stamp, tries: 0, failures: p.failures + 1 };
      if (size > 1) {
        const smaller = ladder[ladder.indexOf(size) + 1];
        await db.batch([
          db.prepare(UPSERT_FILL).bind(collection, offset / smaller + 1, f.started_at, completedAt),
          savePass(db, collection, { page_size: smaller, ...note }),
        ]);
        return { collection, ...step, fetched: false, status: got.status, error: got.error, narrowedTo: smaller };
      }
      skipped += 1;
      if (!gaps.some(g => g.book === book)) gaps.push({ book, from: from == null ? 0 : from, to: to == null ? 99999 : to });
      Object.assign(ok, note);
      // The skipped single hadith is asked for again once this pass has
      // completed (retrySkipped below); the row keeps the request that failed.
      retryRow = db.prepare(
        'INSERT INTO fill_retry (collection, book, page) VALUES (?, ?, ?) ON CONFLICT (collection, book, page) DO NOTHING'
      ).bind(collection, book, page);
    }

    // Where the next request goes: the next page at this size, back up to a
    // larger size once a larger page's worth has been fetched, or the next
    // book.
    let bookIndex = p.book_index, nextPage = 1, nextSize = null;
    if (bookDone) bookIndex += 1;
    else {
      const next = offset + size;
      let s = size;
      while (s !== ladder[0] && next % ladder[ladder.indexOf(s) - 1] === 0) s = ladder[ladder.indexOf(s) - 1];
      nextPage = next / s + 1;
      nextSize = s === ladder[0] ? null : s;
    }
    const stored = p.stored + rows.length;
    const passDone = bookIndex >= books.length;

    // A pass that ends having stored nothing is not trusted: it would mark
    // the collection complete and drop the whole copy. It is noted as a
    // failure and the next run starts the pass again.
    if (passDone && !stored) {
      return failed(db, collection, step, { status: got.status, error: 'empty pass' }, stamp, { restart: true });
    }

    const statements = hadithInserts(db, collection, rows, stamp);
    if (retryRow) statements.push(retryRow);
    statements.push(db.prepare(UPSERT_FILL).bind(collection, nextPage, f.started_at, passDone ? stamp : completedAt));
    statements.push(savePass(db, collection, {
      book_index: bookIndex, page_size: nextSize, stored, skipped, gaps: JSON.stringify(gaps), ...ok,
      ...(passDone ? { done_gaps: JSON.stringify(gaps) } : {}),
    }));
    // At the end of a pass, hadiths Sunnah.com no longer lists are dropped,
    // except in books where a hadith was skipped: those keep what they had.
    if (passDone) {
      const keep = gaps.map(g => g.book);
      statements.push(db.prepare(
        'DELETE FROM hadith WHERE collection = ? AND fetched_at < ?' +
        (keep.length ? ' AND json_extract(record, \'$.bookNumber\') NOT IN (' + keep.map(() => '?').join(', ') + ')' : '')
      ).bind(collection, f.started_at, ...keep));
    }
    await db.batch(statements);
    return got.body
      ? { collection, ...step, fetched: true, rows: rows.length, bookDone, done: passDone }
      : { collection, ...step, fetched: false, status: got.status, error: got.error, skipped: true, done: passDone };
  }
  return null;
}

// The follow-up to a completed pass: each hadith it skipped is asked for
// once more, one request a run, once SKIPPED_RETRY_DELAY_MS has passed since
// the pass completed. The retry is the same single-hadith request the pass
// made (the book and the page, at size 1), so the copy never guesses a
// hadith number Sunnah.com did not return. A retry that is answered stores
// what comes back and, once nothing else from that book is waiting, forgets
// the skip's gap, so the book's numbers are answered normally again. A
// retry answered with HTTP 200 and an error in place of the data is not
// tried again, with no check first as the pass makes (see RETRIES): an
// overloaded Sunnah.com gives the same answer, so a partial outage still
// going on at the retry can leave the hadith skipped until the collection's
// next pass. Any other failure (no answer, a timeout, HTTP 429 or 5xx)
// never counts, and the next run asks again. Every row a
// collection holds belongs to its latest pass: starting a pass deletes them.
async function retrySkipped(db, collection, p, stamp, env, doFetch) {
  const [pending] = await db.batch([
    db.prepare('SELECT book, page FROM fill_retry WHERE collection = ? AND attempted = 0 ORDER BY book, page LIMIT 1').bind(collection),
  ]);
  const row = pending.results[0];
  if (!row) return null;
  const step = { collection, kind: 'retry', book: row.book, page: row.page, size: 1 };
  const got = await fetchSunnah(bookHadithsUrl(collection, row.book, row.page, 1), env, doFetch);
  if (!got.body) {
    if (got.status === 200) {
      await db.batch([db.prepare('UPDATE fill_retry SET attempted = 1 WHERE collection = ? AND book = ? AND page = ?').bind(collection, row.book, row.page)]);
    }
    return { ...step, fetched: false, status: got.status, error: got.error };
  }
  const [left] = await db.batch([
    db.prepare('SELECT COUNT(*) AS n FROM fill_retry WHERE collection = ? AND book = ? AND page != ?').bind(collection, row.book, row.page),
  ]);
  const statements = hadithInserts(db, collection, got.body.data, stamp);
  statements.push(db.prepare('DELETE FROM fill_retry WHERE collection = ? AND book = ? AND page = ?').bind(collection, row.book, row.page));
  if (p && !left.results[0].n) {
    const gaps = JSON.parse(p.done_gaps || '[]').filter(g => g.book !== row.book);
    statements.push(savePass(db, collection, { done_gaps: JSON.stringify(gaps) }));
  }
  await db.batch(statements);
  return { ...step, fetched: true, rows: got.body.data.length };
}

async function failed(db, collection, step, got, stamp, { counts = false, restart = false } = {}) {
  const statements = [db.prepare(NOTE_FAILURE).bind(collection, got.status, got.error, stamp, counts ? 1 : 0)];
  if (restart) statements.push(db.prepare('UPDATE fill_pass SET started_at = NULL WHERE collection = ?').bind(collection));
  await db.batch(statements);
  return { collection, ...step, fetched: false, status: got.status, error: got.error };
}

// GET /v1/status: how far the copy has got, per collection, and how
// Sunnah.com last answered the fill. Reads at most 12 small rows.
export async function fillStatus(env) {
  const db = env.HADITH_DB;
  if (!db) return { collections: [], error: 'no database' };
  let progress;
  try { progress = await readProgress(db); } catch (e) { return { collections: [], error: 'database unavailable' }; }
  const collections = [];
  for (const collection of COLLECTIONS) {
    const f = progress.fills.get(collection), p = progress.passes.get(collection);
    const going = inPass(f, p);
    const books = going && p.books ? JSON.parse(p.books).length : null;
    collections.push({
      collection,
      state: going ? (f.completed_at ? 'refreshing' : 'filling') : (f && f.completed_at ? 'complete' : 'not started'),
      completedAt: (f && f.completed_at) || null,
      passStartedAt: going ? f.started_at : null,
      booksDone: going && p.books_listed ? p.book_index : null,
      books: going && p.books_listed ? books : null,
      hadithsThisPass: going ? p.stored : null,
      skippedThisPass: going ? p.skipped : null,
      unavailableRanges: p && p.done_gaps ? JSON.parse(p.done_gaps).map(g => ({ book: g.book, from: g.from, to: g.to })) : [],
      lastUpstreamStatus: p ? p.last_status : null,
      lastUpstreamError: p ? p.last_error : null,
      lastUpstreamAt: p ? p.last_at : null,
      failuresInARow: p ? p.failures : 0,
    });
  }
  return { collections };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    if (url.pathname !== '/v1/refs' && url.pathname !== '/v1/status') {
      return json(404, { error: 'Not found. The endpoints are GET /v1/refs?refs=collection:number,... and GET /v1/status' });
    }
    if (request.method !== 'GET') return json(405, { error: 'Use GET.' }, { Allow: 'GET, OPTIONS' });

    if (env.RATE_LIMITER) {
      const key = request.headers.get('CF-Connecting-IP') || 'unknown';
      let allowed = true;
      try { allowed = (await env.RATE_LIMITER.limit({ key })).success; } catch (e) { allowed = true; }
      if (!allowed) return json(429, { error: 'Too many requests from this address. Try again in a minute.' }, { 'Retry-After': '60' });
    }

    if (url.pathname === '/v1/status') return json(200, await fillStatus(env));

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

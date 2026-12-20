// Tests for the lookup service. No live calls (scripts/live-check.mjs is the
// manual live check). Sunnah.com is replaced by real recorded responses:
//   - fixtures/sunnah-books.json: the per-book routes the fill uses (a list of
//     books and pages of hadiths), recorded on 2026-12-06, plus what
//     Sunnah.com answers for a route it does not have. recorded() replays
//     these exactly and fails on any request that was not recorded.
//   - ../../test/fixtures/sunnah-refs.json: single hadiths recorded on
//     2026-12-01. sunnah() serves these and the per-book records from the
//     same two routes, with the same envelope as the recordings (a test
//     checks that), so the fill can be walked across all six books.
// The D1 copy is a real in-memory SQLite database with ../schema.sql applied
// (test/d1.js). Run: node --test test/worker.test.js (or npm test here).
// Needs Node 22.13 or later for node:sqlite.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import worker, { handleRefs, refreshStep, fillStatus, parseRefs, refOf, trimRecord, MAX_REFS } from '../src/index.js';
import { d1 } from './d1.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const REFS_FIXTURE = JSON.parse(readFileSync(path.join(here, '../../test/fixtures/sunnah-refs.json'), 'utf8'));
const BOOKS_FIXTURE = JSON.parse(readFileSync(path.join(here, 'fixtures/sunnah-books.json'), 'utf8'));
const RECORDED = new Map(BOOKS_FIXTURE.responses.map(r => [r.request, r]));
const KEY = 'test-key-not-real';
const SIX = ['abudawud', 'bukhari', 'ibnmajah', 'muslim', 'nasai', 'tirmidhi'];
const OLD_ROUTE = '/v1/hadiths?collection=bukhari&limit=100&page=1';
const BOOKS_RE = /^\/v1\/collections\/([a-z]+)\/books$/;
const BROKEN = '/v1/collections/bukhari/books/89/hadiths?limit=1&page=1'; // Bukhari 6940, which Sunnah.com cannot serve
const HADITHS_RE = /^\/v1\/collections\/([a-z]+)\/books\/([^/]+)\/hadiths$/;
const PAGES = BOOKS_FIXTURE.responses.filter(r => HADITHS_RE.test(r.request.split('?')[0]) && Array.isArray(r.body.data));

// Every real hadith record the fixtures hold, in the six books, once each.
const RECORDS = (() => {
  const seen = new Map();
  const recorded = PAGES.flatMap(r => r.body.data);
  for (const h of [...REFS_FIXTURE.data, ...recorded]) if (SIX.includes(h.collection) && !seen.has(refOf(h))) seen.set(refOf(h), h);
  return [...seen.values()];
})();
const BUKHARI = RECORDS.filter(h => h.collection === 'bukhari').map(refOf);

function env(overrides) {
  return { SUNNAH_API_KEY: KEY, HADITH_DB: d1(), ...overrides };
}

function ctx() {
  const waits = [];
  return { waits, waitUntil(p) { waits.push(p); } };
}

function call(fn, url, init) {
  const u = new URL(url);
  fn.calls.push({ url: u, request: u.pathname + u.search, headers: init && init.headers });
  return u;
}

function reply(r) { return Response.json(r.body, { status: r.status }); }

// Sunnah.com replayed exactly from fixtures/sunnah-books.json. A request that
// was not recorded fails the test. `all` answers every request with that one
// recording instead.
function recorded({ all } = {}) {
  const fn = async (url, init) => {
    const u = call(fn, url, init);
    const r = all ? RECORDED.get(all) : RECORDED.get(u.pathname + u.search);
    if (!r) throw new Error('no recording for ' + u.pathname + u.search);
    return reply(r);
  };
  fn.calls = [];
  return fn;
}

// Sunnah.com serving the recorded hadiths from its two per-book routes, paged
// the way the recordings show ({ data, total, limit, previous, next }, next is
// null on the last page, a larger limit is capped at 100). Any other route
// gets the gateway's recorded answer for a route that does not exist.
// booksPerPage stands in for a collection with more books than one page.
// `drop` leaves recorded hadiths out, as if Sunnah.com had withdrawn them;
// `broken` makes any page holding those hadiths answer HTTP 200 with an
// internal error in place of the data, as Sunnah.com does for Bukhari 6940;
// `overloadAt` gives that same recorded answer ("Either the server is
// overloaded or there is an error in the application") to those calls,
// whatever they ask for (counting from 1); `failAt` fails those calls; `fail`
// fails them all; `tooMany` answers every call with HTTP 429.
function sunnah({ booksPerPage = 100, drop = [], broken = [], overloadAt = [], failAt = [], fail = false, tooMany = false, records = RECORDS } = {}) {
  const fn = async (url, init) => {
    const u = call(fn, url, init);
    if (fail || failAt.includes(fn.calls.length)) throw new Error('network down');
    if (tooMany) return Response.json({ message: 'Too Many Requests' }, { status: 429 });
    if (overloadAt.includes(fn.calls.length)) return reply(RECORDED.get(BROKEN));
    const kept = records.filter(h => !drop.includes(refOf(h)));
    const page = (all, size) => {
      const limit = Math.min(Number(u.searchParams.get('limit')), 100, size);
      const n = Number(u.searchParams.get('page'));
      const data = all.slice((n - 1) * limit, n * limit);
      if (data.some(h => h.hadithNumber && broken.includes(refOf(h)))) return reply(RECORDED.get(BROKEN));
      return Response.json({ data, total: all.length, limit, previous: n > 1 ? n - 1 : null, next: n * limit < all.length ? n + 1 : null });
    };
    let m = BOOKS_RE.exec(u.pathname);
    if (m) {
      const books = [...new Set(records.filter(h => h.collection === m[1]).map(h => h.bookNumber))];
      return page(books.map(b => {
        const numbers = records.filter(h => h.collection === m[1] && h.bookNumber === b).map(h => parseInt(h.hadithNumber, 10));
        return { bookNumber: b, book: [], hadithStartNumber: Math.min(...numbers), hadithEndNumber: Math.max(...numbers), numberOfHadith: numbers.length };
      }), booksPerPage);
    }
    m = HADITHS_RE.exec(u.pathname);
    if (m) return page(kept.filter(h => h.collection === m[1] && h.bookNumber === decodeURIComponent(m[2])), 100);
    return reply(RECORDED.get(OLD_ROUTE));
  };
  fn.calls = [];
  return fn;
}

// Runs scheduled steps until there is nothing left to do. Steps run back to
// back at `now`, except that a step that only waits lets a minute pass, as
// the next run of the schedule would. Each step comes back with its time, at.
async function fillAll(e, up, now, opts) {
  const steps = [];
  let t = now;
  for (let i = 0; i < 2000; i++) {
    const step = await refreshStep(e, { fetch: up, now: () => t, ...opts });
    if (!step) return steps;
    steps.push({ ...step, at: t });
    if (step.kind === 'wait') t += 60000;
  }
  throw new Error('the fill did not finish');
}

async function withGlobalFetch(fn, body) {
  const saved = globalThis.fetch;
  globalThis.fetch = fn;
  try { return await body(); } finally { globalThis.fetch = saved; }
}

const status = async (e, collection) => (await fillStatus(e)).collections.find(c => c.collection === collection);

// worker.fetch() and worker.scheduled() use the global fetch for Sunnah.com.
// Any call a test did not set up fails loudly instead of reaching the real API.
globalThis.fetch = async (url) => { throw new Error('live network call attempted in a test: ' + url); };

const DAY = 86400000;
const T0 = Date.parse('2026-12-01T12:00:00Z');

test('replayed from real recordings: the fill lists Bukhari\'s books, then pages book 1, one request per run', async () => {
  const e = env();
  const up = recorded();
  const steps = [];
  for (let i = 0; i < 5; i++) steps.push(await refreshStep(e, { fetch: up, now: () => T0, pageSize: 2 }));
  assert.deepEqual(up.calls.map(c => c.request), [
    '/v1/collections/bukhari/books?limit=100&page=1',
    '/v1/collections/bukhari/books/1/hadiths?limit=2&page=1',
    '/v1/collections/bukhari/books/1/hadiths?limit=2&page=2',
    '/v1/collections/bukhari/books/1/hadiths?limit=2&page=3',
    '/v1/collections/bukhari/books/1/hadiths?limit=2&page=4',
  ]);
  assert.deepEqual(steps[0], { collection: 'bukhari', kind: 'books', page: 1, fetched: true, books: 97, listed: true });
  assert.deepEqual(steps.slice(1).map(s => [s.book, s.page, s.rows, s.bookDone]), [['1', 1, 2, false], ['1', 2, 2, false], ['1', 3, 2, false], ['1', 4, 1, true]]);
  assert.ok(up.calls.every(c => c.headers['X-API-Key'] === KEY && !c.url.href.includes(KEY)), 'the key goes in the header only');

  const refs = ['bukhari:1', 'bukhari:2', 'bukhari:3', 'bukhari:4', 'bukhari:5', 'bukhari:6', 'bukhari:7'];
  const r = await handleRefs(refs, e);
  assert.deepEqual(r.data.map(refOf), refs);
  assert.ok(r.data.every(d => d.bookNumber === '1' && d.hadith.map(h => h.lang).sort().join() === 'ar,en'));
  assert.deepEqual(r.unavailable, [], 'nothing is "missing" or "unavailable" for what was copied');

  const s = await status(e, 'bukhari');
  assert.deepEqual([s.state, s.booksDone, s.books, s.hadithsThisPass, s.lastUpstreamStatus, s.failuresInARow], ['filling', 1, 97, 7, 200, 0]);
});

test('the route the first version used does not exist: Sunnah.com\'s recorded 403 is noted, nothing is written, and the pass never starts', async () => {
  assert.deepEqual([RECORDED.get(OLD_ROUTE).status, RECORDED.get(OLD_ROUTE).body], [403, { message: 'Missing Authentication Token' }]);
  const e = env();
  const up = recorded({ all: OLD_ROUTE });
  for (let i = 0; i < 3; i++) {
    const step = await refreshStep(e, { fetch: up, now: () => T0 + i * 60000 });
    assert.deepEqual([step.collection, step.kind, step.fetched, step.status, step.error], ['bukhari', 'books', false, 403, 'http 403']);
  }
  const s = await status(e, 'bukhari');
  assert.deepEqual([s.state, s.lastUpstreamStatus, s.lastUpstreamError, s.failuresInARow, s.lastUpstreamAt], ['not started', 403, 'http 403', 3, new Date(T0 + 120000).toISOString()]);
  assert.deepEqual(e.HADITH_DB.sql.prepare('SELECT COUNT(*) AS n FROM hadith').get().n, 0);
  assert.deepEqual(e.HADITH_DB.sql.prepare('SELECT COUNT(*) AS n FROM fill').get().n, 0);
});

test('recorded per-book records fit the lookup: their keys are references the service answers, and they trim to English and Arabic text', () => {
  const recordedRecords = PAGES.flatMap(r => r.body.data);
  assert.equal(recordedRecords.length, 19);
  for (const rec of recordedRecords) {
    assert.deepEqual(parseRefs(refOf(rec)).refs, [refOf(rec)], refOf(rec));
    const t = trimRecord(rec, 'now');
    assert.deepEqual(t.hadith.map(h => h.lang).sort(), ['ar', 'en']);
    assert.ok(t.hadith.every(h => h.body), refOf(rec));
  }
  assert.ok(recordedRecords.some(rec => refOf(rec) === 'muslim:8 a'), 'a lettered number is stored the way a check asks for it');
  assert.deepEqual(parseRefs('Muslim:8  A').refs, ['muslim:8 a']);
});

test('the stand-in for Sunnah.com answers with the same envelope as the real recordings', async () => {
  const up = sunnah();
  const keys = async url => Object.keys(await (await up('https://api.sunnah.com' + url)).json()).sort();
  const real = url => Object.keys(RECORDED.get(url).body).sort();
  assert.deepEqual(await keys('/v1/collections/bukhari/books?limit=100&page=1'), real('/v1/collections/bukhari/books?limit=100&page=1'));
  assert.deepEqual(await keys('/v1/collections/bukhari/books/1/hadiths?limit=2&page=1'), real('/v1/collections/bukhari/books/1/hadiths?limit=2&page=1'));
  const book = (await (await up('https://api.sunnah.com/v1/collections/bukhari/books?limit=100&page=1')).json()).data[0];
  assert.deepEqual(Object.keys(book).sort(), Object.keys(RECORDED.get('/v1/collections/bukhari/books?limit=100&page=1').body.data[0]).sort());
  assert.equal(RECORDED.get(BROKEN).status, 200);
  assert.equal(RECORDED.get(BROKEN).body.data, undefined, 'Sunnah.com\'s answer for a hadith it cannot serve: HTTP 200 with an error and no data');
  assert.equal(RECORDED.get(BROKEN).body.error.code, 500);
  const old = await up('https://api.sunnah.com' + OLD_ROUTE);
  assert.equal(old.status, 403, 'a route Sunnah.com does not have is refused, as it really is');
});

test('the scheduled fill walks each of the six books book by book, one Sunnah.com request per run, then stops', async () => {
  const e = env();
  const up = sunnah();
  const steps = await fillAll(e, up, T0, { pageSize: 2 });
  assert.equal(up.calls.length, steps.length, 'one request per scheduled run');
  assert.ok(up.calls.every(c => BOOKS_RE.test(c.url.pathname) || HADITHS_RE.test(c.url.pathname)), 'only the two per-book routes');
  assert.ok(up.calls.every(c => c.headers['X-API-Key'] === KEY && !c.url.href.includes(KEY)), 'the key goes in the header only');
  assert.deepEqual([...new Set(up.calls.map(c => c.url.pathname.split('/')[3]))].sort(), SIX);
  assert.deepEqual(up.calls.filter(c => c.url.pathname.startsWith('/v1/collections/bukhari/')).map(c => c.request), [
    '/v1/collections/bukhari/books?limit=100&page=1',
    '/v1/collections/bukhari/books/1/hadiths?limit=2&page=1',
    '/v1/collections/bukhari/books/1/hadiths?limit=2&page=2',
    '/v1/collections/bukhari/books/1/hadiths?limit=2&page=3',
    '/v1/collections/bukhari/books/1/hadiths?limit=2&page=4',
    '/v1/collections/bukhari/books/32/hadiths?limit=2&page=1',
    '/v1/collections/bukhari/books/65/hadiths?limit=2&page=1',
    '/v1/collections/bukhari/books/66/hadiths?limit=2&page=1',
    '/v1/collections/bukhari/books/2/hadiths?limit=2&page=1',
  ], 'the book list, then every book in order, each paged to its end');
  assert.ok(up.calls.some(c => c.url.pathname === '/v1/collections/muslim/books/introduction/hadiths'), 'a book named rather than numbered');
  assert.deepEqual((await fillStatus(e)).collections.map(c => c.state), Array(6).fill('complete'));
  assert.equal(await refreshStep(e, { fetch: up, now: () => T0 + DAY }), null);
  assert.equal(up.calls.length, steps.length, 'nothing more is fetched until a refresh is due');
});

test('without a test page size, hadiths are asked for 100 at a time, Sunnah.com\'s largest page', async () => {
  const up = sunnah();
  await fillAll(env(), up, T0);
  const pages = up.calls.filter(c => HADITHS_RE.test(c.url.pathname));
  assert.ok(pages.length && pages.every(c => c.url.searchParams.get('limit') === '100'));
});

test('a list of books longer than one page is paged before any book is fetched', async () => {
  const e = env();
  const up = sunnah({ booksPerPage: 2 });
  for (let i = 0; i < 4; i++) await refreshStep(e, { fetch: up, now: () => T0 });
  assert.deepEqual(up.calls.map(c => c.request), [
    '/v1/collections/bukhari/books?limit=100&page=1',
    '/v1/collections/bukhari/books?limit=100&page=2',
    '/v1/collections/bukhari/books?limit=100&page=3',
    '/v1/collections/bukhari/books/1/hadiths?limit=100&page=1',
  ]);
  await fillAll(e, up, T0);
  assert.deepEqual((await handleRefs(BUKHARI, e)).data.map(refOf), BUKHARI);
});

test('after the fill, checks are answered from the copy with no call to Sunnah.com', async () => {
  const e = env();
  await fillAll(e, sunnah(), T0, { pageSize: 2 });
  const up = sunnah();
  const r = await withGlobalFetch(up, () => handleRefs(['bukhari:1', 'muslim:809 a', 'bukhari:9999', 'tirmidhi:5'], e));
  assert.equal(up.calls.length, 0);
  assert.deepEqual(r.data.map(refOf), ['bukhari:1', 'muslim:809 a']);
  assert.deepEqual(r.missing, ['bukhari:9999', 'tirmidhi:5'], 'a number a fully copied collection lacks is not on Sunnah.com');
  assert.deepEqual(r.unavailable, []);
  assert.equal(r.data[0].fetchedAt, new Date(T0).toISOString());
});

test('before a collection\'s first pass is complete, a reference the copy lacks is "unavailable", never "missing", and Sunnah.com is not called', async () => {
  const up = sunnah();
  const r = await withGlobalFetch(up, () => handleRefs(['bukhari:1', 'muslim:809 a', 'bukhari:9999'], env()));
  assert.equal(up.calls.length, 0);
  assert.deepEqual(r.data, []);
  assert.deepEqual(r.unavailable, ['bukhari:1', 'muslim:809 a', 'bukhari:9999']);
  assert.deepEqual(r.missing, []);
});

test('a collection already copied is answered from the copy while the others are still being filled', async () => {
  const e = env();
  const up = sunnah();
  let step;
  do step = await refreshStep(e, { fetch: up, now: () => T0 }); while (!step.done);
  assert.equal(step.collection, 'bukhari');
  const r = await withGlobalFetch(sunnah(), () => handleRefs(['bukhari:9999', 'bukhari:1', 'muslim:809 a'], e));
  assert.deepEqual(r.data.map(refOf), ['bukhari:1']);
  assert.deepEqual(r.missing, ['bukhari:9999']);
  assert.deepEqual(r.unavailable, ['muslim:809 a'], 'a collection not yet copied is unavailable, not missing');
});

test('a request that fails is made again once Sunnah.com answers a check, so nothing is skipped, and the failure shows in /v1/status until it clears', async () => {
  const e = env();
  const up = sunnah({ failAt: [1, 3, 4] });
  const first = await refreshStep(e, { fetch: up, now: () => T0 });
  assert.deepEqual([first.collection, first.kind, first.fetched, first.status, first.error], ['bukhari', 'books', false, 0, 'network']);
  await refreshStep(e, { fetch: up, now: () => T0 });
  const third = await refreshStep(e, { fetch: up, now: () => T0 });
  assert.deepEqual([third.kind, third.book, third.page, third.fetched], ['hadiths', '1', 1, false]);
  const fourth = await refreshStep(e, { fetch: up, now: () => T0 });
  assert.deepEqual([fourth.kind, fourth.fetched], ['check', false]);
  const s = await status(e, 'bukhari');
  assert.deepEqual([s.state, s.lastUpstreamStatus, s.lastUpstreamError, s.failuresInARow], ['filling', 0, 'network', 2]);

  await fillAll(e, up, T0, { pageSize: 2 });
  assert.deepEqual(up.calls.filter(c => c.url.pathname.startsWith('/v1/collections/bukhari/')).slice(0, 7).map(c => c.request), [
    '/v1/collections/bukhari/books?limit=100&page=1',
    '/v1/collections/bukhari/books?limit=100&page=1',
    '/v1/collections/bukhari/books/1/hadiths?limit=100&page=1',
    '/v1/collections/bukhari/books?limit=100&page=1', // the check, which failed
    '/v1/collections/bukhari/books?limit=100&page=1', // the check again, answered
    '/v1/collections/bukhari/books/1/hadiths?limit=2&page=1',
    '/v1/collections/bukhari/books/1/hadiths?limit=2&page=2',
  ]);
  assert.deepEqual((await handleRefs(BUKHARI, e)).data.map(refOf), BUKHARI);
  const after = await status(e, 'bukhari');
  assert.deepEqual([after.state, after.lastUpstreamStatus, after.lastUpstreamError, after.failuresInARow], ['complete', 200, null, 0]);
});

test('30 days after a complete pass the copy is refreshed; it keeps answering meanwhile, and a hadith Sunnah.com no longer lists is dropped', async () => {
  const e = env();
  await fillAll(e, sunnah(), T0, { pageSize: 2 });
  assert.equal(await refreshStep(e, { fetch: sunnah(), now: () => T0 + 29 * DAY }), null, 'nothing is due within 30 days');

  const later = T0 + 31 * DAY;
  const up = sunnah({ drop: ['bukhari:2017'] });
  const step = await refreshStep(e, { fetch: up, now: () => later, pageSize: 2 });
  assert.deepEqual([step.collection, step.kind], ['bukhari', 'books']);
  await refreshStep(e, { fetch: up, now: () => later, pageSize: 2 });
  assert.equal((await status(e, 'bukhari')).state, 'refreshing');
  const during = await handleRefs(['bukhari:2017', 'bukhari:5027', 'bukhari:9999'], e);
  assert.deepEqual(during.data.map(d => d.hadithNumber), ['2017', '5027'], 'mid-pass, the copy still answers');
  assert.deepEqual(during.missing, ['bukhari:9999'], 'and a collection being refreshed still counts as complete');

  await fillAll(e, up, later, { pageSize: 2 });
  const after = await handleRefs(['bukhari:1', 'bukhari:2017'], e);
  assert.deepEqual(after.data.map(d => d.hadithNumber), ['1']);
  assert.equal(after.data[0].fetchedAt, new Date(later).toISOString());
  assert.deepEqual(after.missing, ['bukhari:2017']);
});

test('a refresh pass that comes back empty is not trusted: the copy is kept and the failure shows in /v1/status', async () => {
  const e = env();
  await fillAll(e, sunnah(), T0);
  const later = T0 + 31 * DAY;
  const empty = sunnah({ drop: BUKHARI });
  const steps = [];
  for (let i = 0; i < 6; i++) steps.push(await refreshStep(e, { fetch: empty, now: () => later }));
  assert.deepEqual(steps.map(s => s.collection), Array(6).fill('bukhari'));
  assert.deepEqual([steps[5].fetched, steps[5].error], [false, 'empty pass'], 'the book list, then five books with nothing in them');
  const s = await status(e, 'bukhari');
  assert.deepEqual([s.state, s.lastUpstreamError, s.failuresInARow, s.completedAt], ['complete', 'empty pass', 1, new Date(T0).toISOString()]);
  assert.deepEqual((await handleRefs(BUKHARI, e)).data.map(refOf), BUKHARI, 'the copy is kept');
  const next = await refreshStep(e, { fetch: empty, now: () => later });
  assert.deepEqual([next.collection, next.kind], ['bukhari', 'books'], 'Bukhari is tried again from its book list, not passed over as done');
});

test('a hadith Sunnah.com cannot serve is narrowed down to and skipped; the rest of its book is copied, and it answers "unavailable", never "missing"', async () => {
  const e = env();
  const up = sunnah({ broken: ['bukhari:5'] });
  const steps = await fillAll(e, up, T0);
  assert.deepEqual(up.calls.filter(c => c.url.pathname === '/v1/collections/bukhari/books/1/hadiths').map(c => c.url.search), [
    '?limit=100&page=1', '?limit=100&page=1', // the page holding it, tried twice
    '?limit=10&page=1', '?limit=10&page=1', // then in pages of 10
    '?limit=1&page=1', '?limit=1&page=2', '?limit=1&page=3', '?limit=1&page=4',
    '?limit=1&page=5', '?limit=1&page=5', // then one at a time, until it is skipped
    '?limit=1&page=6', '?limit=1&page=7', // the last one says there is no next page
  ]);
  const skip = steps.find(st => st.skipped);
  assert.deepEqual([skip.book, skip.page, skip.size, skip.status, skip.error], ['1', 5, 1, 200, 'no data list']);
  const own = steps.filter(st => st.kind === 'hadiths' && st.size === 1 && st.page === 5);
  assert.equal(own.length, 2);
  assert.ok(own[1].at - own[0].at >= 5 * 60000, 'its two errors are at least 5 minutes apart');
  assert.deepEqual(own.map(st => [steps[steps.indexOf(st) - 1].kind, steps[steps.indexOf(st) - 1].fetched]), [['hadiths', true], ['check', true]],
    'and each comes right after Sunnah.com answered correctly: the hadith before it, then a check');
  const others = BUKHARI.filter(r => r !== 'bukhari:5');
  assert.deepEqual((await handleRefs(others, e)).data.map(refOf), others);
  const r = await handleRefs(['bukhari:5', 'bukhari:9999', 'bukhari:2017'], e);
  assert.deepEqual([r.unavailable, r.missing, r.data.map(refOf)], [['bukhari:5'], ['bukhari:9999'], ['bukhari:2017']]);
  const s = await status(e, 'bukhari');
  assert.deepEqual([s.state, s.unavailableRanges, s.failuresInARow], ['complete', [{ book: '1', from: 1, to: 7 }], 0]);
  assert.deepEqual((await fillStatus(e)).collections.map(c => c.state), Array(6).fill('complete'), 'the fill finishes');
});

test('a hadith skipped during a partial outage is retried an hour after its pass and then answers from the copy', async () => {
  const e = env();
  const broken = ['bukhari:5'];
  const up = sunnah({ broken });
  await fillAll(e, up, T0);
  assert.deepEqual((await handleRefs(['bukhari:5'], e)).unavailable, ['bukhari:5']);

  const completedAt = Date.parse((await status(e, 'bukhari')).completedAt);
  const retryAt = completedAt + 60 * 60000;
  const before = up.calls.length;
  assert.equal(await refreshStep(e, { fetch: up, now: () => retryAt - 1 }), null, 'the retry waits until an hour after the pass');
  assert.equal(up.calls.length, before);

  broken.length = 0;
  const retry = await refreshStep(e, { fetch: up, now: () => retryAt });
  assert.deepEqual([retry.collection, retry.kind, retry.book, retry.page, retry.size, retry.fetched], ['bukhari', 'retry', '1', 5, 1, true]);
  assert.equal(up.calls.at(-1).request, '/v1/collections/bukhari/books/1/hadiths?limit=1&page=5');
  assert.deepEqual((await handleRefs(['bukhari:5'], e)).data.map(refOf), ['bukhari:5']);
  assert.deepEqual((await status(e, 'bukhari')).unavailableRanges, []);

  assert.equal(await refreshStep(e, { fetch: up, now: () => retryAt + 60000 }), null, 'a recovered hadith is not retried again');
  assert.equal(up.calls.length, before + 1);
});

test('a hadith whose later retry gets Sunnah.com\'s error again stays skipped and is not retried again until the normal refresh', async () => {
  const e = env();
  const up = sunnah({ broken: ['bukhari:5'] });
  await fillAll(e, up, T0);
  const completedAt = Date.parse((await status(e, 'bukhari')).completedAt);
  const retryAt = completedAt + 60 * 60000;
  const before = up.calls.length;

  const retry = await refreshStep(e, { fetch: up, now: () => retryAt });
  assert.deepEqual([retry.collection, retry.kind, retry.book, retry.page, retry.size, retry.fetched, retry.status], ['bukhari', 'retry', '1', 5, 1, false, 200]);
  assert.deepEqual((await handleRefs(['bukhari:5'], e)).unavailable, ['bukhari:5']);
  assert.deepEqual((await status(e, 'bukhari')).unavailableRanges, [{ book: '1', from: 1, to: 7 }]);

  assert.equal(await refreshStep(e, { fetch: up, now: () => retryAt + 60000 }), null, 'the failed retry is not tried a second time');
  assert.equal(up.calls.length, before + 1);
});

test('a retry that gets no answer it counts (HTTP 503, a timeout) is asked for again on the next run, and then answers from the copy', async () => {
  const e = env();
  const broken = ['bukhari:5'];
  const up = sunnah({ broken });
  await fillAll(e, up, T0);
  const retryAt = Date.parse((await status(e, 'bukhari')).completedAt) + 60 * 60000;
  broken.length = 0;

  const unavailable = async () => new Response('Service Unavailable', { status: 503 });
  const first = await refreshStep(e, { fetch: unavailable, now: () => retryAt });
  assert.deepEqual([first.kind, first.book, first.page, first.fetched, first.status], ['retry', '1', 5, false, 503]);
  const noAnswer = async () => { throw new Error('network down'); };
  const second = await refreshStep(e, { fetch: noAnswer, now: () => retryAt + 60000 });
  assert.deepEqual([second.kind, second.book, second.page, second.fetched, second.status], ['retry', '1', 5, false, 0]);
  assert.deepEqual((await handleRefs(['bukhari:5'], e)).unavailable, ['bukhari:5']);

  const third = await refreshStep(e, { fetch: up, now: () => retryAt + 2 * 60000 });
  assert.deepEqual([third.kind, third.book, third.page, third.fetched], ['retry', '1', 5, true]);
  assert.equal(up.calls.at(-1).request, '/v1/collections/bukhari/books/1/hadiths?limit=1&page=5');
  assert.deepEqual((await handleRefs(['bukhari:5'], e)).data.map(refOf), ['bukhari:5']);
  assert.deepEqual((await status(e, 'bukhari')).unavailableRanges, []);
});

test('hadiths skipped in one book are retried one a run, and the book answers normally again once all of them are back', async () => {
  const e = env();
  const broken = ['bukhari:5', 'bukhari:6'];
  const up = sunnah({ broken });
  await fillAll(e, up, T0);
  assert.deepEqual((await handleRefs(['bukhari:5', 'bukhari:6'], e)).unavailable, ['bukhari:5', 'bukhari:6']);

  const retryAt = Date.parse((await status(e, 'bukhari')).completedAt) + 60 * 60000;
  broken.length = 0;
  const first = await refreshStep(e, { fetch: up, now: () => retryAt });
  assert.deepEqual([first.kind, first.book, first.page, first.fetched], ['retry', '1', 5, true], 'the earlier skipped hadith is retried first');
  assert.deepEqual((await status(e, 'bukhari')).unavailableRanges, [{ book: '1', from: 1, to: 7 }], 'the book stays unavailable while one of them is still waiting');
  assert.deepEqual((await handleRefs(['bukhari:5', 'bukhari:6'], e)).data.map(refOf), ['bukhari:5']);

  const second = await refreshStep(e, { fetch: up, now: () => retryAt });
  assert.deepEqual([second.book, second.page, second.fetched], ['1', 6, true]);
  assert.deepEqual((await status(e, 'bukhari')).unavailableRanges, []);
  assert.deepEqual((await handleRefs(['bukhari:5', 'bukhari:6'], e)).data.map(refOf), ['bukhari:5', 'bukhari:6']);
  assert.equal(await refreshStep(e, { fetch: up, now: () => retryAt }), null, 'nothing is left to retry');
});

test('narrowing works at any page size: with pages of 2 it goes straight to single hadiths and back up', async () => {
  const e = env();
  const up = sunnah({ broken: ['bukhari:5'] });
  await fillAll(e, up, T0, { pageSize: 2 });
  assert.deepEqual(up.calls.filter(c => c.url.pathname === '/v1/collections/bukhari/books/1/hadiths').map(c => c.url.search), [
    '?limit=2&page=1', '?limit=2&page=2', '?limit=2&page=3', '?limit=2&page=3', '?limit=1&page=5', '?limit=1&page=5', '?limit=1&page=6', '?limit=2&page=4',
  ]);
  assert.deepEqual((await handleRefs(['bukhari:6', 'bukhari:7', 'bukhari:5'], e)).unavailable, ['bukhari:5']);
});

test('a refresh that cannot fetch a hadith keeps the copy it already had of that book', async () => {
  const e = env();
  await fillAll(e, sunnah(), T0);
  const later = T0 + 31 * DAY;
  await fillAll(e, sunnah({ broken: ['bukhari:5'], drop: ['bukhari:2017'] }), later);
  const r = await handleRefs(['bukhari:5', 'bukhari:6', 'bukhari:2017'], e);
  assert.deepEqual(r.data.map(d => d.hadithNumber), ['5', '6']);
  assert.equal(r.data[0].fetchedAt, new Date(T0).toISOString(), 'the hadith it could not fetch keeps the copy from the first pass');
  assert.ok(Date.parse(r.data[1].fetchedAt) >= later, 'the rest of its book is fetched again');
  assert.deepEqual(r.missing, ['bukhari:2017'], 'a withdrawn hadith in another book is still dropped');
});

test('an overload, Sunnah.com answering every request with its error for more than two hours, skips and narrows nothing', async () => {
  const e = env();
  const up = sunnah({ overloadAt: Array.from({ length: 30 }, (_, i) => i + 2) });
  const steps = await fillAll(e, up, T0);
  assert.deepEqual(steps.filter(st => st.skipped || st.narrowedTo), [], 'nothing skipped or narrowed');
  assert.deepEqual(up.calls.slice(1, 32).map(c => c.request), [
    '/v1/collections/bukhari/books/1/hadiths?limit=100&page=1', // the overload starts: this error counts once
    ...Array(30).fill('/v1/collections/bukhari/books?limit=100&page=1'), // then only checks, 5 minutes apart, until one is answered
  ]);
  assert.equal(up.calls[32].request, '/v1/collections/bukhari/books/1/hadiths?limit=100&page=1', 'and the same whole page is asked for again');
  assert.ok(steps.at(-1).at - T0 >= 30 * 5 * 60000);
  assert.deepEqual((await handleRefs(BUKHARI, e)).data.map(refOf), BUKHARI);
  const s = await status(e, 'bukhari');
  assert.deepEqual([s.state, s.unavailableRanges, s.failuresInARow], ['complete', [], 0]);
  assert.deepEqual((await fillStatus(e)).collections.map(c => c.state), Array(6).fill('complete'));
});

test('more than 25 hadiths Sunnah.com cannot serve in one collection are all skipped, and the collections after it are still filled', async () => {
  const one = RECORDS.find(h => refOf(h) === 'bukhari:1');
  const book = Array.from({ length: 30 }, (_, i) => ({ ...one, hadithNumber: String(i + 1) }));
  const broken = book.slice(0, 27).map(refOf);
  const e = env();
  const steps = await fillAll(e, sunnah({ broken, records: [...book, ...RECORDS.filter(h => h.collection !== 'bukhari')] }), T0);
  assert.equal(steps.filter(st => st.skipped).length, 27);
  const r = await handleRefs(['bukhari:5', 'bukhari:27', 'bukhari:28', 'bukhari:30', 'bukhari:31'], e);
  assert.deepEqual([r.data.map(refOf), r.unavailable, r.missing], [['bukhari:28', 'bukhari:30'], ['bukhari:5', 'bukhari:27'], ['bukhari:31']]);
  assert.deepEqual((await status(e, 'bukhari')).unavailableRanges, [{ book: '1', from: 1, to: 30 }]);
  assert.deepEqual((await fillStatus(e)).collections.map(c => c.state), Array(6).fill('complete'));
});

test('HTTP 429, 5xx, timeouts and network errors never count against a hadith: only checks are sent until Sunnah.com answers, then the page is asked for again', async () => {
  for (const up of [sunnah({ tooMany: true }), sunnah({ fail: true })]) {
    const e = env();
    await refreshStep(e, { fetch: sunnah(), now: () => T0 });
    for (let i = 0; i < 8; i++) await refreshStep(e, { fetch: up, now: () => T0 });
    assert.deepEqual(up.calls.map(c => c.request), [
      '/v1/collections/bukhari/books/1/hadiths?limit=100&page=1',
      ...Array(7).fill('/v1/collections/bukhari/books?limit=100&page=1'),
    ]);
    const s = await status(e, 'bukhari');
    assert.deepEqual([s.state, s.hadithsThisPass, s.skippedThisPass, s.failuresInARow], ['filling', 0, 0, 8]);
    await fillAll(e, sunnah(), T0);
    assert.deepEqual((await handleRefs(BUKHARI, e)).data.map(refOf), BUKHARI, 'nothing was skipped');
  }
  const e = env();
  for (let i = 0; i < 3; i++) await refreshStep(e, { fetch: sunnah({ tooMany: true }), now: () => T0 });
  const s = await status(e, 'bukhari');
  assert.deepEqual([s.lastUpstreamStatus, s.lastUpstreamError, s.failuresInARow], [429, 'http 429', 3]);

  const single = env();
  const opts = { now: () => T0, pageSize: 1 };
  await refreshStep(single, { fetch: sunnah(), ...opts });
  await refreshStep(single, { fetch: sunnah({ tooMany: true }), ...opts });
  const error = sunnah({ broken: ['bukhari:1'] });
  const next = [await refreshStep(single, { fetch: error, ...opts }), await refreshStep(single, { fetch: error, ...opts })];
  assert.deepEqual(next.map(st => [st.kind, st.fetched, st.skipped]), [['check', true, undefined], ['hadiths', false, undefined]],
    'a 429 and then one error is not enough to skip a single hadith');
  await fillAll(single, sunnah(), T0, { pageSize: 1 });
  assert.deepEqual((await handleRefs(['bukhari:1'], single)).data.map(refOf), ['bukhari:1']);
});

test('an empty list of books is a failure, not a finished collection', async () => {
  const e = env();
  const up = sunnah({ records: RECORDS.filter(h => h.collection !== 'bukhari') });
  const step = await refreshStep(e, { fetch: up, now: () => T0 });
  assert.deepEqual([step.collection, step.fetched, step.error], ['bukhari', false, 'no books']);
  assert.deepEqual((await handleRefs(['bukhari:1'], e)).unavailable, ['bukhari:1']);
});

test('a progress row left by the first version of the fill starts a fresh pass from the book list', async () => {
  const e = env();
  e.HADITH_DB.sql.prepare('INSERT INTO fill (collection, next_page, started_at, completed_at) VALUES (?, ?, ?, NULL)').run('bukhari', 7, new Date(T0 - DAY).toISOString());
  const up = sunnah();
  const step = await refreshStep(e, { fetch: up, now: () => T0 });
  assert.deepEqual([step.collection, step.kind, step.fetched], ['bukhari', 'books', true]);
  assert.equal(up.calls[0].request, '/v1/collections/bukhari/books?limit=100&page=1');
});

test('no API key or no database: a scheduled run does nothing', async () => {
  for (const e of [env({ SUNNAH_API_KEY: undefined }), env({ HADITH_DB: undefined })]) {
    const up = sunnah();
    assert.equal(await refreshStep(e, { fetch: up, now: () => T0 }), null);
    assert.equal(up.calls.length, 0);
  }
});

test('a copy that cannot be read, or none yet: a reference is "unavailable", never "missing"', async () => {
  for (const e of [env({ HADITH_DB: d1({ broken: true }) }), env({ HADITH_DB: undefined })]) {
    const r = await handleRefs(['bukhari:1'], e);
    assert.deepEqual(r.unavailable, ['bukhari:1']);
    assert.deepEqual(r.missing, []);
  }
});

test('records are trimmed to English and Arabic text, numbers and graded grades', async () => {
  const e = env();
  await fillAll(e, sunnah(), T0);
  const r = await handleRefs(['ibnmajah:224'], e);
  const rec = r.data[0];
  assert.deepEqual(Object.keys(rec).sort(), ['bookNumber', 'chapterId', 'collection', 'fetchedAt', 'hadith', 'hadithNumber']);
  assert.ok(rec.hadith.every(h => h.lang === 'en' || h.lang === 'ar'));
  assert.equal(rec.hadith.find(h => h.lang === 'en').grades[0].graded_by, 'Darussalam');
});

test('references are validated: at most 20, the six books only, "collection:number" shape', () => {
  assert.ok(parseRefs(Array.from({ length: MAX_REFS }, (_, i) => 'bukhari:' + (i + 1)).join(',')).refs);
  assert.match(parseRefs(Array.from({ length: MAX_REFS + 1 }, (_, i) => 'bukhari:' + (i + 1)).join(',')).error, /at most 20/);
  assert.match(parseRefs('ahmad:1').error, /Not a reference/);
  assert.match(parseRefs('riyadussalihin:1').error, /Not a reference/, 'only the six books are answered');
  assert.match(parseRefs('bukhari:1;drop').error, /Not a reference/);
  assert.match(parseRefs('bukhari').error, /Not a reference/);
  assert.match(parseRefs('').error, /Pass refs/);
  assert.deepEqual(parseRefs('Muslim:809  A,muslim:809 a').refs, ['muslim:809 a']);
});

test('HTTP: only GET /v1/refs and GET /v1/status exist; anything else is 404, with open CORS', async () => {
  for (const p of ['/', '/v1/collections', '/v1/refs/all', '/hadiths', '/v1/status/bukhari']) {
    const res = await worker.fetch(new Request('https://x' + p), env());
    assert.equal(res.status, 404, p);
  }
  const pre = await worker.fetch(new Request('https://x/v1/refs', { method: 'OPTIONS' }), env());
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get('Access-Control-Allow-Origin'), '*');
  for (const p of ['/v1/refs?refs=bukhari:1', '/v1/status']) {
    const post = await worker.fetch(new Request('https://x' + p, { method: 'POST' }), env());
    assert.equal(post.status, 405, p);
  }
});

test('HTTP: a bad request is 400 with a reason', async () => {
  const res = await worker.fetch(new Request('https://x/v1/refs?refs=nawawi40:1'), env());
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /Not a reference/);
});

test('HTTP: the per-address rate limiter is asked with the client address and a refusal is 429, for both endpoints', async () => {
  const keys = [];
  const RATE_LIMITER = { async limit({ key }) { keys.push(key); return { success: false }; } };
  for (const p of ['/v1/refs?refs=bukhari:1', '/v1/status']) {
    const res = await worker.fetch(new Request('https://x' + p, { headers: { 'CF-Connecting-IP': '203.0.113.9' } }), env({ RATE_LIMITER }));
    assert.equal(res.status, 429, p);
  }
  assert.deepEqual(keys, ['203.0.113.9', '203.0.113.9']);
});

test('HTTP: a check never calls Sunnah.com, and the API key is never in the response', async () => {
  const up = sunnah();
  const e = env();
  await fillAll(e, up, T0);
  const filled = up.calls.length;
  const text = await withGlobalFetch(up, async () => (await worker.fetch(new Request('https://x/v1/refs?refs=bukhari:1,bukhari:9999'), e)).text());
  assert.equal(up.calls.length, filled);
  assert.ok(!text.includes(KEY));
  assert.ok(text.includes('"hadithNumber":"1"'));
});

test('HTTP: an answer from the copy is served end to end with CORS, the Sunnah.com credit and no browser caching', async () => {
  const e = env();
  await fillAll(e, sunnah(), T0);
  const res = await worker.fetch(new Request('https://x/v1/refs?refs=bukhari:1'), e);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), '*');
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
  const body = await res.json();
  assert.equal(body.source, 'Sunnah.com');
  assert.equal(body.data[0].hadithNumber, '1');
});

test('HTTP: answers are never stored by browsers or proxies, so an "unavailable" answer is not replayed later', async () => {
  const res = await worker.fetch(new Request('https://x/v1/refs?refs=bukhari:1'), env());
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).unavailable, ['bukhari:1']);
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
});

test('HTTP: /v1/status shows each collection\'s progress and Sunnah.com\'s last answer, with no hadith text and no key', async () => {
  const e = env();
  const up = sunnah();
  await refreshStep(e, { fetch: up, now: () => T0 });
  await refreshStep(e, { fetch: up, now: () => T0 });
  const res = await worker.fetch(new Request('https://x/v1/status'), e);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), '*');
  const text = await res.text();
  assert.ok(!text.includes(KEY) && !text.includes('"body"') && !text.includes('hadithNumber'));
  const body = JSON.parse(text);
  assert.deepEqual(body.collections.map(c => c.collection).sort(), SIX);
  assert.deepEqual(body.collections[0], {
    collection: 'bukhari', state: 'filling', completedAt: null, passStartedAt: new Date(T0).toISOString(), booksDone: 1, books: 5,
    hadithsThisPass: 7, skippedThisPass: 0, unavailableRanges: [], lastUpstreamStatus: 200, lastUpstreamError: null, lastUpstreamAt: new Date(T0).toISOString(), failuresInARow: 0,
  });
  assert.equal(body.collections[1].state, 'not started');

  const broken = await (await worker.fetch(new Request('https://x/v1/status'), env({ HADITH_DB: d1({ broken: true }) }))).json();
  assert.deepEqual(broken, { collections: [], error: 'database unavailable' });
});

test('the scheduled handler runs one fill step', async () => {
  const up = sunnah();
  const e = env();
  const c = ctx();
  await withGlobalFetch(up, async () => {
    for (let i = 0; i < 2; i++) {
      await worker.scheduled({ cron: '* * * * *' }, e, c);
      await Promise.all(c.waits);
    }
  });
  assert.deepEqual(up.calls.map(x => x.request), ['/v1/collections/bukhari/books?limit=100&page=1', '/v1/collections/bukhari/books/1/hadiths?limit=100&page=1']);
  const r = await handleRefs(['bukhari:1'], e);
  assert.deepEqual(r.data.map(d => d.hadithNumber), ['1']);
});

test('the service writes no log lines (no request logs), even when Sunnah.com fails', async () => {
  const logged = [];
  const orig = { log: console.log, info: console.info, warn: console.warn, error: console.error };
  for (const k of Object.keys(orig)) console[k] = (...a) => logged.push(a);
  try {
    const e = env();
    await refreshStep(e, { fetch: sunnah({ fail: true }), now: () => T0 });
    await refreshStep(e, { fetch: recorded({ all: OLD_ROUTE }), now: () => T0 });
    await fillAll(e, sunnah(), T0);
    await handleRefs(['bukhari:1', 'bukhari:9999'], e);
    await handleRefs(['bukhari:1'], env());
    await worker.fetch(new Request('https://x/v1/refs?refs=bad'), env());
    await worker.fetch(new Request('https://x/v1/status'), e);
  } finally {
    Object.assign(console, orig);
  }
  assert.equal(logged.length, 0);
});

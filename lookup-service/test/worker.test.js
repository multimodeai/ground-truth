// Tests for the lookup service, against Sunnah.com responses recorded on
// 2026-12-01 (../../test/fixtures/sunnah-refs.json). No live calls: Sunnah.com
// is replaced by a stand-in that answers from the recording and records every
// request it was asked to make, and the D1 copy is a real in-memory SQLite
// database with ../schema.sql applied. Run: node --test test/worker.test.js
// (or npm test here). Needs Node 22.13 or later for node:sqlite.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import worker, { handleRefs, refreshStep, parseRefs, MAX_REFS } from '../src/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = JSON.parse(readFileSync(path.join(here, '../../test/fixtures/sunnah-refs.json'), 'utf8'));
const SCHEMA = readFileSync(path.join(here, '../schema.sql'), 'utf8');
const KEY = 'test-key-not-real';
const refOf = h => h.collection + ':' + h.hadithNumber;
const BUKHARI = FIXTURE.data.filter(h => h.collection === 'bukhari').map(refOf);

// A D1 binding over a real in-memory SQLite database (the engine D1 runs)
// with schema.sql applied, behind the part of D1's API the service uses:
// prepare().bind().all() and batch(), which runs as one transaction.
// `broken` makes every query fail, like an unreachable database.
function d1({ broken = false } = {}) {
  const sql = new DatabaseSync(':memory:');
  sql.exec(SCHEMA);
  const run = (query, values) => {
    if (broken) throw new Error('D1 unavailable');
    return { results: sql.prepare(query).all(...values) };
  };
  const statement = (query, values = []) => ({
    bind: (...v) => statement(query, v),
    all: async () => run(query, values),
    run: () => run(query, values),
  });
  return {
    prepare: query => statement(query),
    async batch(statements) {
      if (broken) throw new Error('D1 unavailable');
      sql.exec('BEGIN');
      try {
        const out = statements.map(s => s.run());
        sql.exec('COMMIT');
        return out;
      } catch (e) {
        sql.exec('ROLLBACK');
        throw e;
      }
    },
  };
}

// Sunnah.com, answering from the recording. /v1/hadiths/refs answers like the
// real endpoint ({ count, missing, data }). /v1/hadiths?collection=...&page=...
// pages a collection the way Sunnah.com's API does (paginate_results in its
// main.py: { data, total, limit, previous, next }, next is null on the last
// page). pageSize stands in for a collection larger than one page, since the
// recording holds only a few hadiths per collection. `drop` leaves recorded
// hadiths out, as if Sunnah.com had withdrawn them; `failFirst` fails that
// many requests first; `fail` fails them all.
function sunnah({ pageSize = 100, drop = [], failFirst = 0, fail = false } = {}) {
  const calls = [];
  const fn = async (url, init) => {
    const u = new URL(url);
    calls.push({ url: u, headers: init && init.headers });
    if (fail || calls.length <= failFirst) throw new Error('network down');
    const records = FIXTURE.data.filter(h => !drop.includes(refOf(h)));
    if (u.pathname === '/v1/hadiths/refs') {
      const byRef = new Map(records.map(h => [refOf(h), h]));
      const refs = u.searchParams.get('refs').split(',');
      const data = refs.filter(r => byRef.has(r)).map(r => byRef.get(r));
      return Response.json({ count: data.length, missing: refs.filter(r => !byRef.has(r)), data });
    }
    if (u.pathname === '/v1/hadiths') {
      const all = records.filter(h => h.collection === u.searchParams.get('collection'));
      const limit = Math.min(Number(u.searchParams.get('limit')), 100, pageSize);
      const page = Number(u.searchParams.get('page'));
      const data = all.slice((page - 1) * limit, page * limit);
      return Response.json({ data, total: all.length, limit, previous: page > 1 ? page - 1 : null, next: page * limit < all.length ? page + 1 : null });
    }
    return new Response('{}', { status: 404 });
  };
  fn.calls = calls;
  return fn;
}

// A stand-in for the UPSTREAM_BUDGET rate-limit binding: allows the first
// `allow` calls, refuses the rest, and records the key each call used.
function budget(allow = Infinity) {
  const keys = [];
  return { keys, async limit({ key }) { keys.push(key); return { success: keys.length <= allow }; } };
}

function env(overrides) {
  return { SUNNAH_API_KEY: KEY, HADITH_DB: d1(), UPSTREAM_BUDGET: budget(), ...overrides };
}

function ctx() {
  const waits = [];
  return { waits, waitUntil(p) { waits.push(p); } };
}

// Runs scheduled steps until there is nothing left to do.
async function fillAll(e, up, now) {
  const steps = [];
  for (let i = 0; i < 50; i++) {
    const step = await refreshStep(e, { fetch: up, now: () => now });
    if (!step) return steps;
    steps.push(step);
  }
  throw new Error('the fill did not finish');
}

async function withGlobalFetch(fn, body) {
  const saved = globalThis.fetch;
  globalThis.fetch = fn;
  try { return await body(); } finally { globalThis.fetch = saved; }
}

// worker.fetch() and worker.scheduled() use the global fetch for Sunnah.com.
// Any call a test did not set up fails loudly instead of reaching the real API.
globalThis.fetch = async (url) => { throw new Error('live network call attempted in a test: ' + url); };

const DAY = 86400000;
const T0 = Date.parse('2026-12-01T12:00:00Z');

test('the scheduled fill pages through each of the six books, one Sunnah.com request per run, then stops', async () => {
  const e = env();
  const up = sunnah({ pageSize: 2 });
  const steps = await fillAll(e, up, T0);
  assert.equal(up.calls.length, steps.length, 'one request per scheduled run');
  assert.ok(up.calls.every(c => c.url.pathname === '/v1/hadiths' && c.url.searchParams.get('limit') === '100'), 'pages of 100, Sunnah.com\'s largest');
  assert.ok(up.calls.every(c => c.headers['X-API-Key'] === KEY && !c.url.href.includes(KEY)), 'the key goes in the header only');
  assert.deepEqual([...new Set(up.calls.map(c => c.url.searchParams.get('collection')))].sort(), ['abudawud', 'bukhari', 'ibnmajah', 'muslim', 'nasai', 'tirmidhi']);
  assert.deepEqual(up.calls.filter(c => c.url.searchParams.get('collection') === 'bukhari').map(c => c.url.searchParams.get('page')), ['1', '2', '3'], 'five recorded Bukhari hadiths at two a page');
  assert.equal(await refreshStep(e, { fetch: up, now: () => T0 + DAY }), null);
  assert.equal(up.calls.length, steps.length, 'nothing more is fetched until a refresh is due');
});

test('after the fill, checks are answered from the copy with no call to Sunnah.com and no budget spent', async () => {
  const e = env();
  await fillAll(e, sunnah({ pageSize: 2 }), T0);
  const up = sunnah();
  const r = await handleRefs(['bukhari:1', 'muslim:809 a', 'bukhari:9999', 'tirmidhi:5'], e, { fetch: up, now: () => T0 + DAY });
  assert.equal(up.calls.length, 0);
  assert.equal(e.UPSTREAM_BUDGET.keys.length, 0);
  assert.deepEqual(r.data.map(refOf), ['bukhari:1', 'muslim:809 a']);
  assert.deepEqual(r.missing, ['bukhari:9999', 'tirmidhi:5'], 'a number a fully copied collection lacks is not on Sunnah.com');
  assert.deepEqual(r.unavailable, []);
  assert.equal(r.data[0].fetchedAt, new Date(T0).toISOString());
});

test('before a collection\'s first pass is complete, a reference the copy lacks is asked from Sunnah.com directly, in one request within the budget', async () => {
  const e = env();
  const up = sunnah();
  const r = await handleRefs(['bukhari:1', 'muslim:809 a', 'bukhari:9999'], e, { fetch: up, now: () => T0 });
  assert.equal(up.calls.length, 1);
  assert.equal(up.calls[0].url.pathname, '/v1/hadiths/refs');
  assert.equal(e.UPSTREAM_BUDGET.keys.length, 1);
  assert.deepEqual(r.data.map(refOf), ['bukhari:1', 'muslim:809 a']);
  assert.deepEqual(r.missing, ['bukhari:9999']);
});

test('a collection already copied is answered from the copy while the others are still being filled', async () => {
  const e = env();
  const step = await refreshStep(e, { fetch: sunnah(), now: () => T0 });
  assert.deepEqual([step.collection, step.done], ['bukhari', true]);
  const up = sunnah();
  const r = await handleRefs(['bukhari:9999', 'bukhari:1', 'muslim:809 a'], e, { fetch: up, now: () => T0 });
  assert.equal(up.calls.length, 1);
  assert.equal(up.calls[0].url.searchParams.get('refs'), 'muslim:809 a', 'only the collection not yet copied goes to Sunnah.com');
  assert.deepEqual(r.data.map(refOf), ['bukhari:1', 'muslim:809 a']);
  assert.deepEqual(r.missing, ['bukhari:9999']);
});

test('direct calls, from any address, spend one shared budget; over it, a reference is "unavailable" and Sunnah.com is not called', async () => {
  const up = sunnah();
  const e = env({ UPSTREAM_BUDGET: budget(1) });
  const [first, second] = await withGlobalFetch(up, async () => [
    await (await worker.fetch(new Request('https://x/v1/refs?refs=bukhari:1', { headers: { 'CF-Connecting-IP': '203.0.113.9' } }), e)).json(),
    await (await worker.fetch(new Request('https://x/v1/refs?refs=bukhari:2017', { headers: { 'CF-Connecting-IP': '198.51.100.7' } }), e)).json(),
  ]);
  assert.equal(up.calls.length, 1, 'the second address finds the budget spent, so Sunnah.com is not asked');
  assert.deepEqual(first.data.map(d => d.hadithNumber), ['1']);
  assert.deepEqual(second.unavailable, ['bukhari:2017']);
  assert.deepEqual(second.missing, [], 'an unchecked reference is never reported as missing');
  const [k1, k2] = e.UPSTREAM_BUDGET.keys;
  assert.equal(k1, k2, 'one key for every caller, so the budget is shared');
  assert.ok(!k1.includes('203.0.113.9') && !k2.includes('198.51.100.7'), 'the budget is not per address');
});

test('a page that fails is fetched again on the next run, so nothing is skipped', async () => {
  const e = env();
  const up = sunnah({ pageSize: 2, failFirst: 1 });
  const first = await refreshStep(e, { fetch: up, now: () => T0 });
  assert.deepEqual([first.collection, first.page, first.fetched], ['bukhari', 1, false]);
  await fillAll(e, up, T0);
  assert.deepEqual(up.calls.filter(c => c.url.searchParams.get('collection') === 'bukhari').map(c => c.url.searchParams.get('page')), ['1', '1', '2', '3']);
  const r = await handleRefs(BUKHARI, e, { fetch: sunnah({ fail: true }), now: () => T0 });
  assert.deepEqual(r.data.map(refOf), BUKHARI);
});

test('30 days after a complete pass the copy is refreshed; it keeps answering meanwhile, and a hadith Sunnah.com no longer lists is dropped', async () => {
  const e = env();
  await fillAll(e, sunnah({ pageSize: 2 }), T0);
  assert.equal(await refreshStep(e, { fetch: sunnah(), now: () => T0 + 29 * DAY }), null, 'nothing is due within 30 days');

  const later = T0 + 31 * DAY;
  const up = sunnah({ pageSize: 2, drop: ['bukhari:2017'] });
  const step = await refreshStep(e, { fetch: up, now: () => later });
  assert.deepEqual([step.collection, step.page], ['bukhari', 1]);
  const during = await handleRefs(['bukhari:2017', 'bukhari:5027'], e, { fetch: sunnah({ fail: true }), now: () => later });
  assert.deepEqual(during.data.map(d => d.hadithNumber), ['2017', '5027'], 'mid-pass, the copy still answers');

  await fillAll(e, up, later);
  const after = await handleRefs(['bukhari:1', 'bukhari:2017'], e, { fetch: sunnah({ fail: true }), now: () => later });
  assert.deepEqual(after.data.map(d => d.hadithNumber), ['1']);
  assert.equal(after.data[0].fetchedAt, new Date(later).toISOString());
  assert.deepEqual(after.missing, ['bukhari:2017']);
});

test('no API key or no database: a scheduled run does nothing', async () => {
  for (const e of [env({ SUNNAH_API_KEY: undefined }), env({ HADITH_DB: undefined })]) {
    const up = sunnah();
    assert.equal(await refreshStep(e, { fetch: up, now: () => T0 }), null);
    assert.equal(up.calls.length, 0);
  }
});

test('a copy that cannot be read: checks fall back to Sunnah.com behind the budget', async () => {
  const up = sunnah();
  const r = await handleRefs(['bukhari:1'], env({ HADITH_DB: d1({ broken: true }) }), { fetch: up, now: () => T0 });
  assert.equal(up.calls.length, 1);
  assert.deepEqual(r.data.map(d => d.hadithNumber), ['1']);
});

test('Sunnah.com unreachable before the copy is filled: a reference is "unavailable", never "missing"', async () => {
  const r = await handleRefs(['bukhari:2017'], env(), { fetch: sunnah({ fail: true }), now: () => T0 });
  assert.deepEqual(r.unavailable, ['bukhari:2017']);
  assert.deepEqual(r.missing, []);
});

test('no API key, no budget binding, or a binding that fails: checks never call Sunnah.com', async () => {
  const brokenBudget = { async limit() { throw new Error('binding error'); } };
  for (const e of [env({ SUNNAH_API_KEY: undefined }), env({ UPSTREAM_BUDGET: undefined }), env({ UPSTREAM_BUDGET: brokenBudget })]) {
    const up = sunnah();
    const r = await handleRefs(['bukhari:1'], e, { fetch: up, now: () => T0 });
    assert.equal(up.calls.length, 0);
    assert.deepEqual(r.unavailable, ['bukhari:1']);
  }
});

test('records are trimmed to English and Arabic text, numbers and graded grades', async () => {
  const e = env();
  await fillAll(e, sunnah(), T0);
  const r = await handleRefs(['ibnmajah:224'], e, { fetch: sunnah({ fail: true }), now: () => T0 });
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

test('HTTP: only GET /v1/refs exists; anything else is 404, with open CORS', async () => {
  for (const p of ['/', '/v1/collections', '/v1/refs/all', '/hadiths']) {
    const res = await worker.fetch(new Request('https://x' + p), env());
    assert.equal(res.status, 404, p);
  }
  const pre = await worker.fetch(new Request('https://x/v1/refs', { method: 'OPTIONS' }), env());
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get('Access-Control-Allow-Origin'), '*');
  const post = await worker.fetch(new Request('https://x/v1/refs?refs=bukhari:1', { method: 'POST' }), env());
  assert.equal(post.status, 405);
});

test('HTTP: a bad request is 400 with a reason', async () => {
  const res = await worker.fetch(new Request('https://x/v1/refs?refs=nawawi40:1'), env());
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /Not a reference/);
});

test('HTTP: the per-address rate limiter is asked with the client address and a refusal is 429', async () => {
  const keys = [];
  const RATE_LIMITER = { async limit({ key }) { keys.push(key); return { success: false }; } };
  const res = await worker.fetch(new Request('https://x/v1/refs?refs=bukhari:1', { headers: { 'CF-Connecting-IP': '203.0.113.9' } }), env({ RATE_LIMITER }));
  assert.equal(res.status, 429);
  assert.deepEqual(keys, ['203.0.113.9']);
});

test('HTTP: on a direct call the API key goes only in the request header, never in the response', async () => {
  const up = sunnah();
  const text = await withGlobalFetch(up, async () => (await worker.fetch(new Request('https://x/v1/refs?refs=bukhari:1,bukhari:9999'), env())).text());
  assert.equal(up.calls.length, 1);
  assert.equal(up.calls[0].headers['X-API-Key'], KEY);
  assert.ok(!up.calls[0].url.href.includes(KEY));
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
  const res = await withGlobalFetch(sunnah({ fail: true }), () => worker.fetch(new Request('https://x/v1/refs?refs=bukhari:1'), env()));
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).unavailable, ['bukhari:1']);
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
});

test('the scheduled handler runs one fill step', async () => {
  const up = sunnah();
  const e = env();
  const c = ctx();
  await withGlobalFetch(up, async () => {
    await worker.scheduled({ cron: '*/2 * * * *' }, e, c);
    await Promise.all(c.waits);
  });
  assert.equal(up.calls.length, 1);
  assert.equal(up.calls[0].url.searchParams.get('collection'), 'bukhari');
  const r = await handleRefs(['bukhari:1'], e, { fetch: sunnah({ fail: true }), now: () => T0 });
  assert.deepEqual(r.data.map(d => d.hadithNumber), ['1']);
});

test('the service writes no log lines (no request logs)', async () => {
  const logged = [];
  const orig = { log: console.log, info: console.info, warn: console.warn, error: console.error };
  for (const k of Object.keys(orig)) console[k] = (...a) => logged.push(a);
  try {
    const e = env();
    await fillAll(e, sunnah(), T0);
    await handleRefs(['bukhari:1', 'bukhari:9999'], e, { fetch: sunnah(), now: () => T0 });
    await handleRefs(['bukhari:1'], env(), { fetch: sunnah({ fail: true }), now: () => T0 });
    await worker.fetch(new Request('https://x/v1/refs?refs=bad'), env());
  } finally {
    Object.assign(console, orig);
  }
  assert.equal(logged.length, 0);
});

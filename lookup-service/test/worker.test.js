// Tests for the lookup service, against Sunnah.com responses recorded on
// 2026-12-01 (../../test/fixtures/sunnah-refs.json). No live calls: the
// upstream fetch is replaced by one that answers from the recording and
// records every request it was asked to make. Run: node --test test/worker.test.js (or npm test here)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import worker, { handleRefs, parseRefs, MAX_REFS } from '../src/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = JSON.parse(readFileSync(path.join(here, '../../test/fixtures/sunnah-refs.json'), 'utf8'));
const RECORDS = new Map(FIXTURE.data.map(h => [h.collection + ':' + h.hadithNumber, h]));
const KEY = 'test-key-not-real';

function fakeKV() {
  const store = new Map();
  return {
    store,
    puts: [],
    async get(k, type) { const v = store.get(k); return v == null ? null : type === 'json' ? JSON.parse(v) : v; },
    async put(k, v, opts) { this.puts.push({ k, opts }); store.set(k, v); },
  };
}

function recordedUpstream({ fail = false } = {}) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, headers: init && init.headers });
    if (fail) throw new Error('network down');
    const refs = decodeURIComponent(new URL(url).searchParams.get('refs')).split(',');
    const data = refs.filter(r => RECORDS.has(r)).map(r => RECORDS.get(r));
    const missing = refs.filter(r => !RECORDS.has(r));
    return new Response(JSON.stringify({ count: data.length, missing, data }), { status: 200 });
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
  return { SUNNAH_API_KEY: KEY, HADITH_CACHE: fakeKV(), UPSTREAM_BUDGET: budget(), ...overrides };
}

function ctx() {
  const waits = [];
  return { waits, waitUntil(p) { waits.push(p); } };
}

// worker.fetch() uses the global fetch for Sunnah.com. Any call a test did
// not set up fails loudly instead of reaching the real API.
globalThis.fetch = async (url) => { throw new Error('live network call attempted in a test: ' + url); };

const DAY = 86400000;
const T0 = Date.parse('2026-12-01T12:00:00Z');

test('answers found and missing references from Sunnah.com, in one upstream request', async () => {
  const up = recordedUpstream();
  const e = env();
  const r = await handleRefs(['bukhari:1', 'muslim:809 a', 'bukhari:9999'], e, ctx(), { fetch: up, now: () => T0 });
  assert.equal(up.calls.length, 1);
  assert.deepEqual(r.data.map(d => d.collection + ':' + d.hadithNumber), ['bukhari:1', 'muslim:809 a']);
  assert.deepEqual(r.missing, ['bukhari:9999']);
  assert.deepEqual(r.unavailable, []);
  assert.equal(r.data[0].fetchedAt, new Date(T0).toISOString());
});

test('the API key goes only in the upstream request header, never in the response', async () => {
  const up = recordedUpstream();
  const saved = globalThis.fetch;
  globalThis.fetch = up;
  let text;
  try {
    const res = await worker.fetch(new Request('https://x/v1/refs?refs=bukhari:1,bukhari:9999'), env(), ctx());
    text = await res.text();
  } finally {
    globalThis.fetch = saved;
  }
  assert.equal(up.calls.length, 1);
  assert.equal(up.calls[0].headers['X-API-Key'], KEY);
  assert.ok(!up.calls[0].url.includes(KEY));
  assert.ok(!text.includes(KEY));
  assert.ok(text.includes('"hadithNumber":"1"'));
});

test('a second request within 30 days is served from the cache without calling Sunnah.com or spending the budget', async () => {
  const e = env();
  const c = ctx();
  await handleRefs(['bukhari:1', 'bukhari:9999'], e, c, { fetch: recordedUpstream(), now: () => T0 });
  await Promise.all(c.waits);
  assert.equal(e.UPSTREAM_BUDGET.keys.length, 1);
  const up = recordedUpstream();
  const r = await handleRefs(['bukhari:1', 'bukhari:9999'], e, ctx(), { fetch: up, now: () => T0 + 6 * DAY });
  assert.equal(up.calls.length, 0);
  assert.equal(e.UPSTREAM_BUDGET.keys.length, 1, 'a fully cached answer does not count against the Sunnah.com budget');
  assert.equal(r.data.length, 1);
  assert.deepEqual(r.missing, ['bukhari:9999']);
  const r2 = await handleRefs(['bukhari:1'], e, ctx(), { fetch: up, now: () => T0 + 29 * DAY });
  assert.equal(up.calls.length, 0, 'a found hadith stays fresh for 30 days');
  assert.equal(r2.data.length, 1);
});

test('after 30 days the cached copy is refreshed from Sunnah.com', async () => {
  const e = env();
  const c = ctx();
  await handleRefs(['bukhari:1'], e, c, { fetch: recordedUpstream(), now: () => T0 });
  await Promise.all(c.waits);
  const up = recordedUpstream();
  const r = await handleRefs(['bukhari:1'], e, ctx(), { fetch: up, now: () => T0 + 31 * DAY });
  assert.equal(up.calls.length, 1);
  assert.equal(r.data[0].fetchedAt, new Date(T0 + 31 * DAY).toISOString());
});

test('a "missing" answer is asked again after 7 days (a correction can add a number)', async () => {
  const e = env();
  const c = ctx();
  await handleRefs(['bukhari:9999'], e, c, { fetch: recordedUpstream(), now: () => T0 });
  await Promise.all(c.waits);
  const up = recordedUpstream();
  await handleRefs(['bukhari:9999'], e, ctx(), { fetch: up, now: () => T0 + 8 * DAY });
  assert.equal(up.calls.length, 1);
});

test('Sunnah.com unreachable: a stale cached copy is still served; an uncached reference is "unavailable", never "missing"', async () => {
  const e = env();
  const c = ctx();
  await handleRefs(['bukhari:1'], e, c, { fetch: recordedUpstream(), now: () => T0 });
  await Promise.all(c.waits);
  const r = await handleRefs(['bukhari:1', 'bukhari:2017'], e, ctx(), { fetch: recordedUpstream({ fail: true }), now: () => T0 + 40 * DAY });
  assert.deepEqual(r.data.map(d => d.hadithNumber), ['1']);
  assert.deepEqual(r.unavailable, ['bukhari:2017']);
  assert.deepEqual(r.missing, []);
});

test('no API key configured: nothing is fetched and uncached references are "unavailable"', async () => {
  const up = recordedUpstream();
  const r = await handleRefs(['bukhari:1'], env({ SUNNAH_API_KEY: undefined }), ctx(), { fetch: up, now: () => T0 });
  assert.equal(up.calls.length, 0);
  assert.deepEqual(r.unavailable, ['bukhari:1']);
});

test('every call to Sunnah.com, from any address, spends one shared budget; over it, an uncached reference is "unavailable" and Sunnah.com is not called', async () => {
  const up = recordedUpstream();
  const e = env({ UPSTREAM_BUDGET: budget(1) });
  const saved = globalThis.fetch;
  globalThis.fetch = up;
  let first, second;
  try {
    first = await (await worker.fetch(new Request('https://x/v1/refs?refs=bukhari:1', { headers: { 'CF-Connecting-IP': '203.0.113.9' } }), e, ctx())).json();
    second = await (await worker.fetch(new Request('https://x/v1/refs?refs=bukhari:2017', { headers: { 'CF-Connecting-IP': '198.51.100.7' } }), e, ctx())).json();
  } finally {
    globalThis.fetch = saved;
  }
  assert.equal(up.calls.length, 1, 'the second address finds the budget spent, so Sunnah.com is not asked');
  assert.deepEqual(first.data.map(d => d.hadithNumber), ['1']);
  assert.deepEqual(second.unavailable, ['bukhari:2017']);
  assert.deepEqual(second.missing, [], 'an unchecked reference is never reported as missing');
  const [k1, k2] = e.UPSTREAM_BUDGET.keys;
  assert.equal(k1, k2, 'one key for every caller, so the budget is shared');
  assert.ok(!k1.includes('203.0.113.9') && !k2.includes('198.51.100.7'), 'the budget is not per address');
});

test('over budget, a cached copy is still served, even past 30 days', async () => {
  const e = env();
  const c = ctx();
  await handleRefs(['bukhari:1'], e, c, { fetch: recordedUpstream(), now: () => T0 });
  await Promise.all(c.waits);
  const up = recordedUpstream();
  const r = await handleRefs(['bukhari:1'], { ...e, UPSTREAM_BUDGET: budget(0) }, ctx(), { fetch: up, now: () => T0 + 40 * DAY });
  assert.equal(up.calls.length, 0);
  assert.deepEqual(r.data.map(d => d.hadithNumber), ['1']);
  assert.equal(r.data[0].fetchedAt, new Date(T0).toISOString());
});

test('no budget binding, or one that fails: Sunnah.com is never called and uncached references are "unavailable"', async () => {
  for (const UPSTREAM_BUDGET of [undefined, { async limit() { throw new Error('binding error'); } }]) {
    const up = recordedUpstream();
    const r = await handleRefs(['bukhari:1'], env({ UPSTREAM_BUDGET }), ctx(), { fetch: up, now: () => T0 });
    assert.equal(up.calls.length, 0);
    assert.deepEqual(r.unavailable, ['bukhari:1']);
  }
});

test('records are trimmed to English and Arabic text, numbers and graded grades', async () => {
  const r = await handleRefs(['ibnmajah:224'], env(), ctx(), { fetch: recordedUpstream(), now: () => T0 });
  const rec = r.data[0];
  assert.deepEqual(Object.keys(rec).sort(), ['bookNumber', 'chapterId', 'collection', 'fetchedAt', 'hadith', 'hadithNumber']);
  assert.ok(rec.hadith.every(h => h.lang === 'en' || h.lang === 'ar'));
  assert.equal(rec.hadith.find(h => h.lang === 'en').grades[0].graded_by, 'Darussalam');
});

test('cache entries are written with an expiry, so unrequested hadiths drop out', async () => {
  const e = env();
  const c = ctx();
  await handleRefs(['bukhari:1', 'bukhari:9999'], e, c, { fetch: recordedUpstream(), now: () => T0 });
  await Promise.all(c.waits);
  assert.equal(e.HADITH_CACHE.puts.length, 2);
  assert.ok(e.HADITH_CACHE.puts.every(p => p.opts && p.opts.expirationTtl > 0));
});

test('references are validated: at most 20, known collections only, "collection:number" shape', () => {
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
    const res = await worker.fetch(new Request('https://x' + p), env(), ctx());
    assert.equal(res.status, 404, p);
  }
  const pre = await worker.fetch(new Request('https://x/v1/refs', { method: 'OPTIONS' }), env(), ctx());
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get('Access-Control-Allow-Origin'), '*');
  const post = await worker.fetch(new Request('https://x/v1/refs?refs=bukhari:1', { method: 'POST' }), env(), ctx());
  assert.equal(post.status, 405);
});

test('HTTP: a bad request is 400 with a reason', async () => {
  const res = await worker.fetch(new Request('https://x/v1/refs?refs=nawawi40:1'), env(), ctx());
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /Not a reference/);
});

test('HTTP: the per-address rate limiter is asked with the client address and a refusal is 429', async () => {
  const keys = [];
  const RATE_LIMITER = { async limit({ key }) { keys.push(key); return { success: false }; } };
  const res = await worker.fetch(new Request('https://x/v1/refs?refs=bukhari:1', { headers: { 'CF-Connecting-IP': '203.0.113.9' } }), env({ RATE_LIMITER }), ctx());
  assert.equal(res.status, 429);
  assert.deepEqual(keys, ['203.0.113.9']);
});

test('HTTP: a cached answer is served end to end with CORS and the Sunnah.com credit', async () => {
  const e = env();
  const c = ctx();
  await handleRefs(['bukhari:1'], e, c, { fetch: recordedUpstream(), now: () => T0 });
  await Promise.all(c.waits);
  // Recent enough to be fresh whatever today's date is when this runs.
  const entry = JSON.parse(e.HADITH_CACHE.store.get('ref:bukhari:1'));
  entry.fetchedAt = new Date().toISOString();
  e.HADITH_CACHE.store.set('ref:bukhari:1', JSON.stringify(entry));
  const res = await worker.fetch(new Request('https://x/v1/refs?refs=bukhari:1'), e, ctx());
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), '*');
  const body = await res.json();
  assert.equal(body.source, 'Sunnah.com');
  assert.equal(body.data[0].hadithNumber, '1');
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
});

test('HTTP: answers are never stored by browsers or proxies, so an "unavailable" answer is not replayed after Sunnah.com recovers', async () => {
  const saved = globalThis.fetch;
  globalThis.fetch = recordedUpstream({ fail: true });
  let res;
  try {
    res = await worker.fetch(new Request('https://x/v1/refs?refs=bukhari:1'), env(), ctx());
  } finally {
    globalThis.fetch = saved;
  }
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).unavailable, ['bukhari:1']);
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
});

test('the service writes no log lines (no request logs)', async () => {
  const logged = [];
  const orig = { log: console.log, info: console.info, warn: console.warn, error: console.error };
  for (const k of Object.keys(orig)) console[k] = (...a) => logged.push(a);
  try {
    await handleRefs(['bukhari:1', 'bukhari:9999'], env(), ctx(), { fetch: recordedUpstream(), now: () => T0 });
    await handleRefs(['bukhari:1'], env(), ctx(), { fetch: recordedUpstream({ fail: true }), now: () => T0 });
    await worker.fetch(new Request('https://x/v1/refs?refs=bad'), env(), ctx());
  } finally {
    Object.assign(console, orig);
  }
  assert.equal(logged.length, 0);
});

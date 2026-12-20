// Manual live check of the scheduled fill against the real Sunnah.com API,
// through the same code the Worker runs (refreshStep), into a throwaway
// in-memory copy of the D1 database. By default it makes 2 requests: the
// list of Bukhari's books, then the first page of book 1's hadiths, and
// checks that real hadiths came back and can be looked up.
//
// The key is read from standard input, so it never appears on a command line,
// in a file or in the output. From this folder:
//   security find-generic-password -s sunnah-com-api -a hud -w | node scripts/live-check.mjs
//
// --steps N runs N scheduled steps instead of 2, one every --delay-ms
// milliseconds (default 1500; Sunnah.com answered HTTP 429 for a couple of
// minutes after a burst at about 3 a second on 6 Dec 2026). --all runs steps
// until a full pass of the six books is done (about 630 requests and 16
// minutes at the default delay; Sunnah.com allows 5,000 a day), then checks
// every collection is complete. Each step stands for one minute of the
// Worker's schedule, so the fill's waits after an error take no real time and
// send nothing.
// Needs Node 22.13 or later.

import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { refreshStep, handleRefs, fillStatus, COLLECTIONS } from '../src/index.js';
import { d1 } from '../test/d1.js';

const args = process.argv.slice(2);
const flag = name => { const i = args.indexOf(name); return i < 0 ? null : args[i + 1]; };
const all = args.includes('--all');
const steps = all ? Infinity : Number(flag('--steps') || 2);
const delay = Number(flag('--delay-ms') || 1500);

const key = readFileSync(0, 'utf8').trim();
if (!key) throw new Error('Pipe the Sunnah.com API key in on standard input.');
const env = { SUNNAH_API_KEY: key, HADITH_DB: d1() };

const log = [];
let slowest = 0, failures = 0, clock = Date.now();
for (let i = 0; i < steps; i++) {
  const t = Date.now();
  const step = await refreshStep(env, { now: () => clock });
  clock += 60000;
  slowest = Math.max(slowest, Date.now() - t);
  if (!step) break;
  if (step.kind === 'wait') continue;
  log.push(step);
  if (!step.fetched) {
    // A hadith Sunnah.com cannot serve is narrowed down to, skipped and, when
    // its later retry gets the same error, left skipped by the fill itself;
    // any other failure stops the check after a few retries.
    console.log('step ' + (i + 1) + ' failed: ' + JSON.stringify(step));
    failures = step.narrowedTo || step.skipped || (step.kind === 'retry' && step.status === 200) ? 0 : failures + 1;
    if (!all || failures >= 5) break;
    await new Promise(r => setTimeout(r, delay));
    continue;
  }
  if (step.kind !== 'check') failures = 0;
  if (!all || step.kind === 'books' || step.done || (i + 1) % 50 === 0) {
    console.log('step ' + (i + 1) + ': ' + JSON.stringify(step));
  }
  await new Promise(r => setTimeout(r, delay));
}

const first = log[0], second = log.find(st => st.kind === 'hadiths');
assert.ok(first && first.fetched && first.kind === 'books' && first.collection === 'bukhari' && first.books > 0, 'the list of Bukhari\'s books came back');
if (second) {
  assert.ok(second.fetched && second.kind === 'hadiths' && second.rows > 0, 'a page of real hadiths came back');
  const r = await handleRefs(['bukhari:1'], env);
  assert.equal(r.count, 1, 'bukhari:1 is in the copy');
  const langs = r.data[0].hadith.map(h => h.lang).sort();
  assert.deepEqual(langs, ['ar', 'en']);
  assert.ok(r.data[0].hadith.every(h => h.body && h.body.length > 20), 'with its English and Arabic text');
}
const status = await fillStatus(env);
assert.equal(status.collections.find(c => c.collection === 'bukhari').lastUpstreamStatus, 200);

const counts = env.HADITH_DB.sql.prepare('SELECT collection, COUNT(*) AS n FROM hadith GROUP BY collection').all();
console.log('hadiths in the copy: ' + JSON.stringify(Object.fromEntries(counts.map(c => [c.collection, c.n]))));
console.log('requests: ' + log.length + ', slowest step: ' + slowest + ' ms');
if (all) {
  assert.deepEqual(status.collections.filter(c => c.state !== 'complete').map(c => c.collection), [], 'every collection completed a pass');
  assert.equal(counts.length, COLLECTIONS.size);
  console.log(JSON.stringify(status.collections, null, 1));
}
console.log('live check passed');

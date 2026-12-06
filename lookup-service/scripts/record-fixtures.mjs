// Records the few real Sunnah.com responses the tests replay
// (test/fixtures/sunnah-books.json). Makes 13 requests, one a second.
// The key is read from standard input so it never appears on a command line,
// in a file or in the output:
//   security find-generic-password -s sunnah-com-api -a hud -w | node scripts/record-fixtures.mjs
// Kept to a handful of hadiths (2 a page), as Sunnah.com permits for
// selections: do not grow this into a copy of a collection.

import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { booksUrl, bookHadithsUrl } from '../src/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(here, '../test/fixtures/sunnah-books.json');
const key = readFileSync(0, 'utf8').trim();
if (!key) throw new Error('Pipe the Sunnah.com API key in on standard input.');

const urls = [
  booksUrl('bukhari', 1),
  ...[1, 2, 3, 4].map(p => bookHadithsUrl('bukhari', '1', p, 2)),
  bookHadithsUrl('muslim', 'introduction', 1, 2),
  bookHadithsUrl('muslim', '1', 1, 2),
  bookHadithsUrl('abudawud', '1', 1, 2),
  bookHadithsUrl('tirmidhi', '1', 1, 2),
  bookHadithsUrl('nasai', '1', 1, 2),
  bookHadithsUrl('ibnmajah', '1', 1, 2),
  // Bukhari 6940, which Sunnah.com cannot serve: it answers HTTP 200 with an
  // internal error in place of the data, alone or in any page holding it.
  bookHadithsUrl('bukhari', '89', 1, 1),
  // The route the first version of the fill used, which Sunnah.com does not
  // have: kept so a test shows what its gateway answers for a missing route.
  'https://api.sunnah.com/v1/hadiths?collection=bukhari&limit=100&page=1',
];

const responses = [];
for (const url of urls) {
  const res = await fetch(url, { headers: { 'X-API-Key': key, Accept: 'application/json' } });
  const u = new URL(url);
  responses.push({ request: u.pathname + u.search, status: res.status, body: await res.json() });
  process.stdout.write(res.status + ' ' + u.pathname + u.search + '\n');
  await new Promise(r => setTimeout(r, 1000));
}

writeFileSync(OUT, JSON.stringify({
  _about: 'Real responses from the Sunnah.com API, recorded on ' + new Date().toISOString().slice(0, 10) +
    ' by scripts/record-fixtures.mjs, for offline tests of the scheduled fill: one list of books and a few pages of hadiths at 2 a page, ' +
    'plus what Sunnah.com answers for a hadith it cannot serve (Bukhari 6940) and for a route it does not have. Hadith text and grades are Sunnah.com\'s (https://sunnah.com); English translations ' +
    'belong to their publishers. Kept to a handful of hadiths, as Sunnah.com permits for selections; do not grow this into a copy of a collection.',
  responses,
}, null, 1) + '\n');

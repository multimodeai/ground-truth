// Tests for the command-line checker (cli.js) and the lookup clients
// (lookup.js). Plain Node assertions, no live network: lookups are answered
// from Sunnah.com responses recorded for the tests. Run with: node cli.test.js

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, spawn } = require('child_process');
const { run } = require('./cli');
const engine = require('./engine');
const { sunnahKeyLookup, serviceLookup, resolveLookup } = require('./lookup');
const { startFakeLookupService, fakeLookupFetch } = require('./test-helpers');

let pass = 0, fail = 0;
const tests = [];
function check(label, fn) { tests.push({ label, fn }); }
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }

const NO_KEY_ENV = { GROUND_TRUTH_HADEETHENC: 'off' };

async function runCli(argv, extra) {
  const out = [], err = [];
  const code = await run(argv, { out: s => out.push(s), err: s => err.push(s), env: NO_KEY_ENV, fetch: fakeLookupFetch(), ...(extra || {}) });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

function spawnCli(script, args, input, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(__dirname, script), ...args], { env: { ...process.env, SUNNAH_API_KEY: '', GROUND_TRUTH_HADEETHENC: 'off', ...env } });
    let out = '', err = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    child.on('close', code => resolve({ code, out, err }));
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });
}

// ---------------------------------------------------------------------------
// The checker
// ---------------------------------------------------------------------------

check('a wrong-collection hadith citation is reported, and the exit code is 1', async () => {
  const r = await runCli(['check', 'The Prophet said, "The best among you are those who learn the Qur\'an and teach it." (Sahih Muslim 5027)']);
  assert(r.code === 1, 'exit ' + r.code);
  assert(/Sahih Muslim has no hadith numbered 5027 on Sunnah\.com/.test(r.out), r.out);
  assert(/Open Sahih Muslim on Sunnah\.com: https:\/\/sunnah\.com\/muslim/.test(r.out), r.out);
});

check('a correct citation with matching words exits 0 and links the hadith', async () => {
  const r = await runCli(['check', 'Allah\'s Messenger said, "Search for the Night of Qadr in the odd nights of the last ten days of Ramadan." (Sahih al-Bukhari 2017)']);
  assert(r.code === 0, 'exit ' + r.code + '\n' + r.out);
  assert(/WORDING MATCHES/.test(r.out) && /https:\/\/sunnah\.com\/bukhari:2017/.test(r.out), r.out);
});

check('Quran and hadith are both checked by default', async () => {
  const r = await runCli(['check', 'Quran 2:290 and Sahih al-Bukhari 1.']);
  assert(/Quran citations:/.test(r.out) && /INVALID/.test(r.out), r.out);
  assert(/Hadith citations:/.test(r.out) && /Found on Sunnah\.com/.test(r.out), r.out);
  assert(r.code === 1);
});

check('--json prints structured results with a verdict per citation', async () => {
  const r = await runCli(['check', '--json', 'Sahih al-Bukhari 9999 and Quran 1:1.']);
  const j = JSON.parse(r.out);
  assert(j.hadith[0].reference.status === 'not_found', r.out);
  assert(j.hadith[0].verdict === 'problem' && j.hadith[0].badge === '!');
  assert(j.quran[0].verdict === 'ok' && j.quran[0].surah.translit === 'Al-Fatihah');
  assert(!j.quran[0].surah.v, 'the whole surah text must not be dumped into JSON');
  assert(j.problemFound === true && r.code === 1);
  assert(j.lookup === 'service');
});

check('--offline: no lookup, a clear "not checked" result with the Sunnah.com link, exit 0', async () => {
  let called = 0;
  const r = await runCli(['check', '--offline', 'Sahih al-Bukhari 1.'], { fetch: async () => { called++; throw new Error('no'); } });
  assert(called === 0, 'no network in offline mode');
  assert(/Reference not checked/.test(r.out) && /https:\/\/sunnah\.com\/bukhari:1/.test(r.out), r.out);
  assert(r.code === 0);
});

check('--offline and GROUND_TRUTH_LOOKUP=off send nothing at all, not even a quote to HadeethEnc (PRIVACY.md: "nothing is sent at all")', async () => {
  // A quote that matches nothing is what triggers the HadeethEnc search when
  // the hint is on, so the hint is left at its default here.
  const text = 'The Prophet said, "Smile at your brother, for it is charity that opens doors." (Sahih al-Bukhari 1)';
  for (const [argv, env] of [[['check', '--offline', text], {}], [['check', text], { GROUND_TRUTH_LOOKUP: 'off' }]]) {
    const urls = [];
    const r = await runCli(argv, { env, fetch: async (url) => { urls.push(String(url)); throw new Error('no network expected'); } });
    assert(urls.length === 0, JSON.stringify(env) + ' sent: ' + urls.join(', '));
    assert(/Reference not checked/.test(r.out), r.out);
  }
  const urls = [];
  const results = await engine.checkHadith(text, { env: { GROUND_TRUTH_LOOKUP: 'off' }, fetch: async (url) => { urls.push(String(url)); throw new Error('no network expected'); } });
  assert(urls.length === 0, 'the MCP server\'s path sent: ' + urls.join(', '));
  assert(results[0].reference.status === 'off' && !results[0].hadeethEnc, JSON.stringify(results[0].hadeethEnc));
});

check('lookup service unreachable: "reference check unavailable", with the link, exit 0 (not a false alarm)', async () => {
  const r = await runCli(['check', 'Sahih al-Bukhari 1.'], { fetch: async () => { throw new TypeError('fetch failed'); } });
  assert(/REFERENCE CHECK UNAVAILABLE/.test(r.out) && /could not reach the lookup service/.test(r.out), r.out);
  assert(/Open on Sunnah\.com: https:\/\/sunnah\.com\/bukhari:1/.test(r.out), r.out);
  assert(r.code === 0);
});

check('Quran checks never contact anything (the help: "Quran checks never leave your machine")', async () => {
  let called = 0;
  const r = await runCli(['check', 'Quran 2:255.'], { fetch: async () => { called++; throw new Error('no'); } });
  assert(called === 0 && /Reference valid/.test(r.out) && /No hadith citation detected/.test(r.out), r.out);
  assert(r.code === 0);
});

check('usage errors exit 2 with help', async () => {
  const a = await runCli(['check', '--bogus', 'x']);
  assert(a.code === 2 && /unknown option/.test(a.err));
  const b = await runCli(['frobnicate']);
  assert(b.code === 2 && /unknown command/.test(b.err));
  for (const removed of ['--lookup-url', '--quran-only', '--hadith-only']) {
    const c = await runCli(['check', removed, 'Sahih al-Bukhari 1.']);
    assert(c.code === 2 && c.err.includes('unknown option ' + removed), removed + ': ' + c.err);
  }
});

check('--help and --version', async () => {
  const h = await runCli(['--help']);
  assert(h.code === 0 && /ground-truth check/.test(h.out));
  const v = await runCli(['--version']);
  assert(v.out.trim() === require('./package.json').version);
});

check('oversized input is refused with the limit named, exit 2', async () => {
  const r = await runCli(['check', 'x'.repeat(200001)]);
  assert(r.code === 2 && /200001/.test(r.err) && /200000/.test(r.err), r.err);
});

check('reads stdin, against a real local lookup service, as a subprocess', async () => {
  const fake = await startFakeLookupService();
  try {
    const r = await spawnCli('cli.js', ['check'], 'He said "Cleanliness is half of faith." (Sahih al-Bukhari 1)', { GROUND_TRUTH_LOOKUP_URL: fake.url });
    assert(r.code === 1, 'exit ' + r.code + ' ' + r.err);
    assert(/WORDS NOT IN THIS HADITH/.test(r.out), r.out);
    assert(fake.requests.join(',') === 'bukhari:1', 'only the reference is sent: ' + fake.requests.join(','));
  } finally {
    await fake.close();
  }
});

check('--file reads the text from a file', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-cli-'));
  const file = path.join(dir, 'answer.md');
  fs.writeFileSync(file, 'See Sahih Muslim 809a.');
  const r = await runCli(['check', '--file', file]);
  assert(/Sahih Muslim 809 a/.test(r.out), r.out);
});

check('the MCP package entry point runs the CLI for "check" (so `npx -y @hududed/ground-truth-mcp check ...` works)', async () => {
  const r = await spawnCli('server.js', ['check', '--offline', 'Quran 2:290'], undefined, {});
  assert(r.code === 1 && /INVALID/.test(r.out), r.out + r.err);
});

check('a lookup service error (HTTP 500) is reported as unavailable, not as "not found"', async () => {
  const fake = await startFakeLookupService({ status: 500 });
  try {
    const r = await spawnCli('cli.js', ['check', 'Sahih Muslim 5027.'], undefined, { GROUND_TRUTH_LOOKUP_URL: fake.url });
    assert(r.code === 0 && /REFERENCE CHECK UNAVAILABLE/.test(r.out) && /HTTP 500/.test(r.out), r.out);
  } finally {
    await fake.close();
  }
});

// ---------------------------------------------------------------------------
// Lookup clients
// ---------------------------------------------------------------------------

check('resolveLookup: SUNNAH_API_KEY selects the user\'s own key; GROUND_TRUTH_LOOKUP=off switches lookups off', () => {
  assert(resolveLookup({ env: {} }).mode === 'service');
  assert(resolveLookup({ env: { SUNNAH_API_KEY: 'k' } }).mode === 'sunnah-key');
  assert(resolveLookup({ env: { SUNNAH_API_KEY: 'k', GROUND_TRUTH_LOOKUP: 'off' } }).mode === 'off');
  assert(resolveLookup({ env: { GROUND_TRUTH_LOOKUP_URL: 'http://x' } }).url === 'http://x');
});

check('serviceLookup refuses to send anything that is not a hadith reference', async () => {
  const lookup = serviceLookup('http://127.0.0.1:1', { fetch: async () => { throw new Error('should not be called'); } });
  let threw = null;
  try { await lookup(['bukhari:1', 'see my page text here']); } catch (e) { threw = e; }
  assert(threw && /not a hadith reference/.test(threw.message));
});

function keyFetch(log) {
  const records = new Map(JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'test', 'fixtures', 'sunnah-refs.json'), 'utf8')).data.map(h => [h.collection + ':' + h.hadithNumber, h]));
  return async (url, init) => {
    log.push({ url, key: init.headers['X-API-Key'] });
    const refs = decodeURIComponent(new URL(url).searchParams.get('refs')).split(',');
    return { ok: true, status: 200, json: async () => ({ data: refs.filter(r => records.has(r)).map(r => records.get(r)), missing: refs.filter(r => !records.has(r)) }) };
  };
}

check('own Sunnah.com key: calls api.sunnah.com with the key in the header, then serves repeats from the disk cache for 30 days', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-cache-'));
  const log = [];
  let now = Date.parse('2026-12-01T00:00:00Z');
  const lookup = sunnahKeyLookup('my-key', { fetch: keyFetch(log), cacheDir: dir, now: () => now });
  const a = await lookup(['bukhari:1', 'bukhari:9999']);
  assert(log.length === 1 && log[0].key === 'my-key' && /^https:\/\/api\.sunnah\.com\/v1\/hadiths\/refs\?refs=/.test(log[0].url), JSON.stringify(log));
  assert(a.data.length === 1 && a.missing[0] === 'bukhari:9999');
  for (const f of fs.readdirSync(dir)) assert(!fs.readFileSync(path.join(dir, f), 'utf8').includes('my-key'), 'the key must never be written to the cache');
  now += 6 * 86400000;
  const b = await lookup(['bukhari:1', 'bukhari:9999']);
  assert(log.length === 1, 'served from cache');
  assert(b.data.length === 1 && b.missing.length === 1);
  now += 25 * 86400000; // day 31
  await lookup(['bukhari:1']);
  assert(log.length === 2, 'refreshed after 30 days');
});

check('own Sunnah.com key: requests are spaced at least 500 ms apart (2 a second)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-cache-'));
  const log = [];
  const stamps = [];
  const f = keyFetch(log);
  const lookup = sunnahKeyLookup('k', { fetch: async (u, i) => { stamps.push(Date.now()); return f(u, i); }, cacheDir: dir });
  await lookup(['bukhari:2017']);
  await lookup(['bukhari:4474']);
  assert(stamps.length === 2 && stamps[1] - stamps[0] >= 490, 'gap ' + (stamps[1] - stamps[0]));
});

(async () => {
  for (const t of tests) {
    try { await t.fn(); pass++; console.log('  PASS -', t.label); }
    catch (e) { fail++; console.log('  FAIL -', t.label, '\n      ', e.message); }
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();

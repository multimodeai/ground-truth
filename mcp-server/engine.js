// The Node side of Ground Truth's one checking engine. Loads the exact files
// the browser extension runs (extension/checker.js for Quran,
// extension/hadith-checker.js for hadith) and adds what only a Node caller
// needs: picking a reference lookup, and formatting results as plain text
// or JSON. Both the command-line checker (cli.js) and the MCP server
// (server.js) go through here, so they cannot drift apart.

const fs = require('fs');
const path = require('path');
const { resolveLookup } = require('./lookup');

const VERSION = require('./package.json').version;

// Local dev (inside the monorepo) reads straight from ../extension/, the
// real source of truth. A published npm package only contains its own
// folder, so it ships a vendored copy instead (see build-vendor.js, run via
// the prepack lifecycle hook) - falling back to it here means one code path
// works in both contexts without duplicating source in git.
function requireEngineFile(name) {
  const monorepoPath = path.join(__dirname, '..', 'extension', name);
  const vendoredPath = path.join(__dirname, 'vendor', name);
  require(fs.existsSync(monorepoPath) ? monorepoPath : vendoredPath);
}

// The engine files only assume a `window` global (no DOM APIs), which is
// why they run unchanged under plain Node.
if (typeof global.window === 'undefined') global.window = global;
requireEngineFile('quran-data.js');
requireEngineFile('checker.js');
requireEngineFile('hadith-data.js');
requireEngineFile('hadith-checker.js');
const quran = global.GroundTruthChecker;
const hadith = global.GroundTruthHadithChecker;

// Settings come from flags (CLI) or the environment (both):
//   offline        no network at all: no reference lookup, no HadeethEnc
//                  (GROUND_TRUTH_LOOKUP=off in the environment does the same)
//   lookupUrl      lookup service address (else GROUND_TRUTH_LOOKUP_URL)
//   hadeethEnc     false to skip the HadeethEnc hint (else
//                  GROUND_TRUTH_HADEETHENC=off)
//   SUNNAH_API_KEY in the environment: use the user's own Sunnah.com key
function settings(config) {
  const cfg = config || {};
  const env = cfg.env || process.env;
  const lookup = resolveLookup({ ...cfg, env, version: VERSION });
  const hadeethEnc = lookup.mode !== 'off' && cfg.hadeethEnc !== false && (env.GROUND_TRUTH_HADEETHENC || '').toLowerCase() !== 'off';
  return { lookup, hadeethEnc, fetch: cfg.fetch };
}

async function checkHadith(text, config) {
  const s = settings(config);
  return hadith.checkHadithText(text, {
    lookup: s.lookup.lookup || undefined,
    offReason: s.lookup.offReason,
    hadeethEnc: s.hadeethEnc,
    fetch: s.fetch,
  });
}

function checkQuran(text) {
  return quran.checkText(text);
}

// ---------------------------------------------------------------------------
// Plain text
// ---------------------------------------------------------------------------

function formatQuranResult(r) {
  const lines = [`"${r.raw}"`];
  if (!r.valid) {
    lines.push(`  INVALID - ${r.reason}`);
    return lines.join('\n');
  }
  if (r.nameNumberMismatch) {
    lines.push(`  NAME/NUMBER MISMATCH - ${r.nameNumberMismatch.detail}`);
  }
  lines.push(`  Reference valid: ${r.surah.translit}, ayah ${r.ayah} of ${r.surah.count} (source: ${r.source})`);
  lines.push(`  Canonical Arabic: ${r.canonicalText}`);
  if (r.arabicCheck) {
    lines.push(`  Arabic quoted nearby - verdict: ${r.arabicCheck.verdict.toUpperCase()} - ${r.arabicCheck.detail}`);
    if (r.arabicCheck.wordDiff) {
      const extra = r.arabicCheck.wordDiff.filter(d => d.type === 'extra').map(d => d.word);
      const missing = r.arabicCheck.wordDiff.filter(d => d.type === 'missing').map(d => d.word);
      if (extra.length) lines.push(`  Words in the quote NOT in the real ayah: ${extra.join(', ')}`);
      if (missing.length) lines.push(`  Words in the real ayah MISSING from the quote: ${missing.join(', ')}`);
    }
  } else {
    lines.push('  No Arabic quoted nearby - English paraphrase accuracy is not auto-checked (no single translation is canonical).');
  }
  return lines.join('\n');
}

function shorten(s, n) {
  return s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s;
}

function formatHadithResult(r) {
  const d = hadith.describeHadithResult(r);
  const lines = [`"${r.raw}"`];
  lines.push(`  Detected: ${r.collectionTitle}${r.book ? ', Book ' + r.book : ''}, Hadith ${r.number}${r.subLetter || ''}${r.narrator ? ' (narrated by ' + r.narrator + ')' : ''}`);
  lines.push(`  Verdict: ${d.badge} ${d.label}`);
  for (const l of d.lines) lines.push('  ' + l);
  if (r.quote && r.quote.sourceText && (r.quote.verdict === 'worded_differently' || r.quote.verdict === 'not_in_hadith')) {
    lines.push(`  Sunnah.com's ${r.quote.language === 'ar' ? 'Arabic' : 'English'} for comparison: "${shorten(r.quote.sourceText, 400)}"`);
  }
  if (r.hadeethEnc && r.hadeethEnc.status !== 'similar_wording_found' && r.hadeethEnc.status !== 'lookup_failed') {
    lines.push(`  HadeethEnc hint: ${r.hadeethEnc.reason}`);
  }
  lines.push(`  ${d.linkLabel}: ${d.link}`);
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// JSON: the same results, without internal bulk (the Quran engine attaches
// the whole surah object; only its name and size are useful here).
// ---------------------------------------------------------------------------

function quranJson(r) {
  const out = { ...r };
  if (r.surah) out.surah = { id: r.surah.id, name: r.surah.name, translit: r.surah.translit, count: r.surah.count };
  out.verdict = !r.valid ? 'problem' : r.nameNumberMismatch ? 'problem' : (r.arabicCheck && r.arabicCheck.verdict !== 'exact') ? 'problem' : 'ok';
  return out;
}

function hadithJson(r) {
  const d = hadith.describeHadithResult(r);
  return { ...r, badge: d.badge, label: d.label, summary: d.lines };
}

module.exports = {
  VERSION,
  quran,
  hadith,
  settings,
  checkQuran,
  checkHadith,
  formatQuranResult,
  formatHadithResult,
  quranJson,
  hadithJson,
};

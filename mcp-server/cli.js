#!/usr/bin/env node
// Command-line checker: the same engine as the browser extension and the
// MCP server, with no MCP client in between. Meant for AI agents and
// scripts as much as for people: one command in, plain results out (or
// JSON with --json), and an exit code that says whether anything was wrong.
//
//   ground-truth check "Sahih Muslim 5027 says ..."
//   echo "text" | ground-truth check
//   ground-truth check --file answer.md --json

const fs = require('fs');

const HELP = `Ground Truth: checks Quran and hadith citations in text.

Usage:
  ground-truth check "<text>"        check the given text
  ground-truth check                 read the text from stdin
  ground-truth check --file <path>   read the text from a file

Options:
  --json             print results as JSON instead of plain text
  --quran-only       check Quran citations only (fully offline)
  --hadith-only      check hadith citations only
  --offline          no network at all: hadith references are reported as
                     unchecked, with their Sunnah.com links
  --no-hadeethenc    do not search HadeethEnc for where quoted words come from
  --lookup-url <url> use this lookup service instead of the default
  -h, --help         show this help
  -v, --version      show the version

Hadith references are checked on Sunnah.com through Ground Truth's lookup
service, which receives the reference only (for example "bukhari:1"). To use
your own Sunnah.com API key instead, set SUNNAH_API_KEY in the environment.
Quran checks never leave your machine.

Exit codes: 0 nothing wrong found, 1 at least one citation has a problem,
2 usage error.`;

function parseArgs(argv) {
  const opts = { json: false, quran: true, hadith: true, offline: false, hadeethEnc: true, text: null, file: null, lookupUrl: null };
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') opts.json = true;
    else if (a === '--quran-only') opts.hadith = false;
    else if (a === '--hadith-only') opts.quran = false;
    else if (a === '--offline') opts.offline = true;
    else if (a === '--no-hadeethenc') opts.hadeethEnc = false;
    else if (a === '--file') { opts.file = argv[++i]; if (!opts.file) throw new UsageError('--file needs a path'); }
    else if (a === '--lookup-url') { opts.lookupUrl = argv[++i]; if (!opts.lookupUrl) throw new UsageError('--lookup-url needs a URL'); }
    else if (a === '-h' || a === '--help') opts.help = true;
    else if (a === '-v' || a === '--version') opts.version = true;
    else if (a === '-') rest.push(null); // explicit "read stdin"
    else if (a.startsWith('--')) throw new UsageError('unknown option ' + a);
    else rest.push(a);
  }
  if (!opts.quran && !opts.hadith) throw new UsageError('--quran-only and --hadith-only cannot be used together');
  return { opts, rest };
}

class UsageError extends Error {}

function readStdin() {
  return new Promise((resolve, reject) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => { data += chunk; });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', reject);
  });
}

async function run(argv, io) {
  const out = (io && io.out) || (s => process.stdout.write(s + '\n'));
  const err = (io && io.err) || (s => process.stderr.write(s + '\n'));
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (e) {
    if (e instanceof UsageError) { err('ground-truth: ' + e.message + '\n\n' + HELP); return 2; }
    throw e;
  }
  const { opts, rest } = parsed;
  const engine = require('./engine');
  if (opts.version) { out(engine.VERSION); return 0; }
  const command = rest.shift();
  if (opts.help || command === 'help' || command === undefined) { out(HELP); return 0; }
  if (command !== 'check') { err('ground-truth: unknown command ' + JSON.stringify(command) + '\n\n' + HELP); return 2; }

  let text;
  if (opts.file) text = fs.readFileSync(opts.file, 'utf8');
  else if (rest.length && rest[0] !== null) text = rest.join(' ');
  else if (io && typeof io.stdin === 'string') text = io.stdin;
  else if (!process.stdin.isTTY || rest[0] === null) text = await readStdin();
  else { err('ground-truth: no text given. Pass it as an argument, with --file, or on stdin.'); return 2; }

  const config = { offline: opts.offline, hadeethEnc: opts.hadeethEnc, lookupUrl: opts.lookupUrl, env: io && io.env, fetch: io && io.fetch };
  let quranResults = [], hadithResults = [];
  try {
    if (opts.quran) quranResults = engine.checkQuran(text);
    if (opts.hadith) hadithResults = await engine.checkHadith(text, config);
  } catch (e) {
    if (e instanceof engine.quran.TextTooLongError || e instanceof engine.hadith.HadithTextTooLongError) {
      err('ground-truth: the text is ' + e.length + ' characters, over the ' + engine.quran.MAX_TEXT_LENGTH + '-character limit. Check a shorter excerpt.');
      return 2;
    }
    throw e;
  }

  const quranJson = quranResults.map(engine.quranJson);
  const hadithJson = hadithResults.map(engine.hadithJson);
  const problem = quranJson.some(r => r.verdict === 'problem') || hadithJson.some(r => r.verdict === 'problem');

  if (opts.json) {
    const lookupMode = opts.hadith ? engine.settings(config).lookup.mode : undefined;
    out(JSON.stringify({ version: engine.VERSION, lookup: lookupMode, quran: opts.quran ? quranJson : undefined, hadith: opts.hadith ? hadithJson : undefined, problemFound: problem }, null, 2));
    return problem ? 1 : 0;
  }

  const blocks = [];
  if (opts.quran) {
    blocks.push(quranResults.length ? 'Quran citations:\n\n' + quranResults.map(engine.formatQuranResult).join('\n\n') : 'No Quran citation detected.');
  }
  if (opts.hadith) {
    blocks.push(hadithResults.length ? 'Hadith citations:\n\n' + hadithResults.map(engine.formatHadithResult).join('\n\n') : 'No hadith citation detected.');
  }
  out(blocks.join('\n\n'));
  return problem ? 1 : 0;
}

module.exports = { run, HELP };

if (require.main === module) {
  run(process.argv.slice(2)).then(code => { process.exitCode = code; }, e => {
    process.stderr.write('ground-truth: ' + (e && e.message ? e.message : e) + '\n');
    process.exitCode = 2;
  });
}

# Ground Truth for AI tools: command line and MCP server

The npm package [`@hududed/ground-truth-mcp`](https://www.npmjs.com/package/@hududed/ground-truth-mcp) gives AI agents and scripts the same citation checks as the Ground Truth browser extension, on the same engine (`extension/checker.js` for Quran, `extension/hadith-checker.js` for hadith, loaded directly, not reimplemented). Two ways in:

- **`ground-truth check` (recommended for agents).** A command-line checker. One command, plain results or JSON, and an exit code. Nothing sits in the agent's context until it is used, unlike MCP tool schemas.
- **The MCP server**, for clients that prefer MCP tools (Claude Desktop, Claude Code, Cursor, and others). A thin wrapper over the same engine.

**Why this exists, separately from the browser extension:** the extension warns a person reading a chat in a browser tab. This lets **an AI agent check its own citation before showing it to anyone**, catching the mistake at the source.

## Command line

No install needed:

```bash
npx -y @hududed/ground-truth-mcp check "The Prophet said, \"Cleanliness is half of faith.\" (Sahih al-Bukhari 1)"
```

Or install it once and use the short name:

```bash
npm install -g @hududed/ground-truth-mcp
ground-truth check "Quran 2:290 says ..."
echo "$ANSWER" | ground-truth check
ground-truth check --file answer.md --json
```

Example (`ground-truth check --hadith-only 'The Prophet said, "Cleanliness is half of faith." (Sahih al-Bukhari 1)'`), output as printed:

```
Hadith citations:

"Sahih al-Bukhari 1"
  Detected: Sahih al-Bukhari, Hadith 1
  Verdict: ! WORDS NOT IN THIS HADITH
  Found on Sunnah.com: Sahih al-Bukhari 1 (book 1).
  These words are not in Sahih al-Bukhari 1 on Sunnah.com (0 of 3 key words found). The quote may come from a different hadith.
  Grade: Sahih (al-Bukhari's own collection)
  Grades are quoted from Sunnah.com, with the grader or source named. Ground Truth does not grade hadith.
  Similar wording appears in HadeethEnc.com (Hadith Encyclopedia): "Purity is half of faith, al-hamdulillāh (praise be to Allah) fills the Scale, and subhānallāh wa al-hamdulillāh (glory…" (Narrated by Muslim). This is a hint about where the words may come from, not a check of the citation. HadeethEnc does not attribute it to Sahih al-Bukhari.
  Sunnah.com's English for comparison: "Narrated 'Umar bin Al-Khattab: I heard Allah's Messenger (ﷺ) saying, "The reward of deeds depends upon the intentions and every person will get the reward according to what he has intended. So whoever emigrated for worldly benefits or for a woman to marry, his emigration was for what he emigrated for.""
  View on Sunnah.com: https://sunnah.com/bukhari:1
```

The exit code is 1, because a citation has a problem.

Options:

| Option | What it does |
|---|---|
| `--json` | Results as JSON: every citation with its `verdict` (`ok`, `problem`, `unknown`), reference status, quote comparison, grades and link |
| `--quran-only` / `--hadith-only` | Check one kind only. `--quran-only` never uses the network |
| `--offline` | No network at all. Hadith references are reported as not checked, with their Sunnah.com links |
| `--no-hadeethenc` | Do not search HadeethEnc for where quoted words come from |
| `--lookup-url <url>` | Use a different lookup service (for example a local copy of `lookup-service/`) |
| `--file <path>` | Read the text from a file (otherwise the argument, or stdin) |

Exit codes: `0` nothing wrong found (including "could not check"), `1` at least one citation has a problem, `2` usage error.

## How hadith references are checked

Each hadith citation becomes a Sunnah.com reference (`bukhari:1`; `muslim:809 a` for "Muslim 809a"). By default the references, and only the references, go to **Ground Truth's lookup service**, which holds the Sunnah.com API key and its own monthly-refreshed copy, so you need no key. The quoted words are compared on your machine with the text that comes back.

- **Your own Sunnah.com key:** set `SUNNAH_API_KEY` and the package calls `api.sunnah.com` directly instead, at most 2 requests a second, caching each answer on disk for 30 days (`~/.cache/ground-truth/sunnah`, or `GROUND_TRUTH_CACHE_DIR`). The key is read from the environment only and never written anywhere. Request a key from Sunnah.com: https://github.com/sunnah-com/api.
- **No network:** `--offline`, or `GROUND_TRUTH_LOOKUP=off` in the environment (works for the MCP server too).
- **Service unreachable:** every hadith result says "reference check unavailable" and gives its Sunnah.com link. It is never reported as "not found".

Grades: shown only with their source named: a named grader, in the grader's words ("Grade (Darussalam): Chain is Da'if Jaddan (very weak)"), or for Bukhari and Muslim, which Sunnah.com lists as "Sahih" with no grader, the collection itself ("Grade: Sahih (al-Bukhari's own collection)"). Ground Truth never grades a hadith, and no verdict depends on a grade.

## MCP server

### Configure in Claude Desktop

Add to your Claude Desktop config (`~/Library/Application Support/Claude/claude_desktop_config.json` on macOS):

```json
{
  "mcpServers": {
    "ground-truth": {
      "command": "npx",
      "args": ["-y", "@hududed/ground-truth-mcp@latest"]
    }
  }
}
```

Restart Claude Desktop. Ask it to quote a Quran verse or a hadith, then ask it to check its own answer with Ground Truth. (`@latest` makes `npx` pick up new versions instead of a cached old copy.)

To use your own Sunnah.com key, add `"env": { "SUNNAH_API_KEY": "..." }` beside `"args"`.

### Configure in Claude Code

```bash
claude mcp add ground-truth -- npx -y @hududed/ground-truth-mcp@latest
```

### The tools

- `check_quran_citation(text, format?)` - per Quran citation: whether the reference exists, the canonical Arabic and its source, whether quoted Arabic matches exactly (with the differing words if not), and whether a stated surah name and number disagree.
- `check_hadith_citation(text, format?)` - per hadith citation: whether that number exists in that collection on Sunnah.com, whether quoted words are in that hadith, grades with their grader or source, the Sunnah.com link, and (when the words do not match) a HadeethEnc hint.

`format: "json"` returns the same structured results as the command line's `--json`.

Same hard boundary as everything else in this project: no fiqh, no tafsir, no hadith grading of its own, no scoring of English paraphrase accuracy. These tools answer "does this citation check out against the source," never "is this interpretation correct."

## Local development (inside this repo)

```bash
cd mcp-server
npm install
node test.js       # spawns the real MCP server and calls it over stdio
node cli.test.js   # the command line and the lookup clients
node cli.js check "Sahih Muslim 5027"   # run the checker from your checkout
```

Both test files are offline: they answer lookups from Sunnah.com responses recorded in `../test/fixtures/`. To point Claude Desktop/Code at your checkout instead of the published package, use `"command": "node", "args": ["/absolute/path/to/ground-truth/mcp-server/server.js"]`.

Publishing (`npm publish`) runs `build-vendor.js` first, which copies the engine files from `../extension/` into `vendor/`, so the package works on its own.

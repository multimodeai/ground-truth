# Changelog: @hududed/ground-truth-mcp

## 0.3.1 (unreleased)

- Dependency updates only, no behaviour change: the minimum `@modelcontextprotocol/sdk` version is now 1.32.2 (was 1.0.0), and the development lockfile has newer versions of its dependencies.

## 0.3.0 (2026-12-06)

- New command-line checker on the same engine: `ground-truth check "<text>"` (or `npx -y @hududed/ground-truth-mcp check ...`), reading stdin or `--file`, plain text by default and `--json` on request, exit code 1 when a citation has a problem. Hadith references are now checked on Sunnah.com through Ground Truth's lookup service (references only) or the user's own `SUNNAH_API_KEY`; quoted words are compared with the cited hadith, and HadeethEnc is reduced to a labelled hint that is never reported as "confirmed". The MCP server reports its real version.

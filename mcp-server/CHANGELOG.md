# Changelog: @hududed/ground-truth-mcp

## 0.3.0 (unreleased)

- New command-line checker on the same engine: `ground-truth check "<text>"` (or `npx -y @hududed/ground-truth-mcp check ...`), reading stdin or `--file`, plain text by default and `--json` on request, exit code 1 when a citation has a problem. Hadith references are now checked on Sunnah.com through Ground Truth's lookup service (references only) or the user's own `SUNNAH_API_KEY`; quoted words are compared with the cited hadith, and HadeethEnc is reduced to a labelled hint that is never reported as "confirmed". The MCP tools gain `format: "json"` and the server reports its real version.

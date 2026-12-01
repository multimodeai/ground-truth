#!/usr/bin/env node
// MCP server: a thin wrapper that exposes Ground Truth's checking engine
// (engine.js, which loads the exact files the browser extension runs) as two
// MCP tools. All checking and all wording of results lives in the engine;
// this file only registers the tools and returns what the engine produced.
//
// For agents, the command-line checker (cli.js, `ground-truth check`) does
// the same job with far fewer tokens: no tool schemas sit in the context.
// `npx -y @hududed/ground-truth-mcp check "<text>"` runs it from this same
// package.

const CLI_COMMANDS = new Set(['check', 'help', '--help', '-h', '--version', '-v']);
if (require.main === module && CLI_COMMANDS.has(process.argv[2])) {
  require('./cli').run(process.argv.slice(2)).then(code => { process.exitCode = code; }, e => {
    process.stderr.write('ground-truth: ' + (e && e.message ? e.message : e) + '\n');
    process.exitCode = 2;
  });
} else {
  startServer();
}

function startServer() {
  const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
  const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
  const { z } = require('zod');
  const engine = require('./engine');

  const server = new McpServer({ name: 'ground-truth', version: engine.VERSION });
  const formatArg = z.enum(['text', 'json']).optional().describe('"text" (default) or "json" for structured results.');

  function tooLong(e, limit) {
    return {
      content: [{
        type: 'text',
        text: 'Input is ' + e.length + ' characters, over the ' + limit + '-character limit this tool checks. ' +
          'Pass a shorter excerpt (the specific paragraph or answer containing the citation, not an entire document) rather than the full text.',
      }],
    };
  }

  server.registerTool(
    'check_quran_citation',
    {
      title: 'Check Quran citation',
      description:
        "Checks whether Quran citations in the text exist and whether quoted Arabic matches the canonical text (Tanzil Project's Uthmani text). Deterministic and offline. " +
        'Does not judge tafsir or fiqh or score English paraphrases. Use it on your own draft before showing a citation, or when asked to check, verify or fact-check a Quran reference.',
      inputSchema: {
        text: z.string().describe('The text to scan for Quran citations.'),
        format: formatArg,
      },
    },
    async ({ text, format }) => {
      let results;
      try {
        results = engine.checkQuran(text);
      } catch (e) {
        if (e instanceof engine.quran.TextTooLongError) return tooLong(e, engine.quran.MAX_TEXT_LENGTH);
        throw e;
      }
      if (format === 'json') return { content: [{ type: 'text', text: JSON.stringify(results.map(engine.quranJson)) }] };
      if (!results.length) return { content: [{ type: 'text', text: 'No Quran citation detected in the given text.' }] };
      return { content: [{ type: 'text', text: results.map(engine.formatQuranResult).join('\n\n') }] };
    }
  );

  server.registerTool(
    'check_hadith_citation',
    {
      title: 'Check hadith citation',
      description:
        'Checks hadith citations in the text against Sunnah.com: does the cited number exist in that collection, and are any quoted words (English or Arabic) in that hadith. ' +
        'Sends only the reference (for example "bukhari:1") to Ground Truth\'s lookup service, or uses SUNNAH_API_KEY if set; quoted words that do not match are also searched on hadeethenc.com for a hint unless GROUND_TRUTH_HADEETHENC=off. GROUND_TRUTH_LOOKUP=off sends nothing at all. Every result links to Sunnah.com. ' +
        'Grades are quoted only with the grader or source named; it never grades hadith itself. Use it on your own draft before showing a hadith citation, or when asked to check one.',
      inputSchema: {
        text: z.string().describe('The text to scan for hadith citations.'),
        format: formatArg,
      },
    },
    async ({ text, format }) => {
      let results;
      try {
        results = await engine.checkHadith(text);
      } catch (e) {
        if (e instanceof engine.hadith.HadithTextTooLongError) return tooLong(e, engine.hadith.MAX_TEXT_LENGTH);
        throw e;
      }
      if (format === 'json') return { content: [{ type: 'text', text: JSON.stringify(results.map(engine.hadithJson)) }] };
      if (!results.length) return { content: [{ type: 'text', text: 'No hadith citation detected in the given text.' }] };
      return { content: [{ type: 'text', text: results.map(engine.formatHadithResult).join('\n\n') }] };
    }
  );

  server.connect(new StdioServerTransport()).catch(e => {
    console.error('ground-truth MCP server failed to start:', e);
    process.exit(1);
  });
}

// Test helper: a local stand-in for Ground Truth's lookup service. It speaks
// the same GET /v1/refs?refs=... protocol as lookup-service/ and answers
// from Sunnah.com responses recorded for the tests, so the MCP and CLI tests
// make no live network calls. Not part of the published package.

const http = require('http');
const fs = require('fs');
const path = require('path');

function loadFixture() {
  const fx = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'test', 'fixtures', 'sunnah-refs.json'), 'utf8'));
  return new Map(fx.data.map(h => [h.collection + ':' + h.hadithNumber, h]));
}

function answer(records, refs) {
  return {
    count: refs.filter(r => records.has(r)).length,
    missing: refs.filter(r => !records.has(r)),
    unavailable: [],
    data: refs.filter(r => records.has(r)).map(r => records.get(r)),
  };
}

function startFakeLookupService(options) {
  const opts = options || {};
  const records = loadFixture();
  const requests = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname !== '/v1/refs') { res.writeHead(404); res.end(); return; }
    if (opts.status) { res.writeHead(opts.status); res.end('{}'); return; }
    const refs = (url.searchParams.get('refs') || '').split(',').filter(Boolean);
    requests.push(...refs);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(answer(records, refs)));
  });
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        url: 'http://127.0.0.1:' + server.address().port,
        requests,
        close: () => new Promise(r => server.close(r)),
      });
    });
  });
}

// The same answers as an in-process fetch, for tests that call the CLI's
// run() directly.
function fakeLookupFetch() {
  const records = loadFixture();
  const requests = [];
  const fn = async (url) => {
    const u = new URL(url);
    const refs = (u.searchParams.get('refs') || '').split(',').filter(Boolean);
    requests.push(...refs);
    return { ok: true, status: 200, json: async () => answer(records, refs) };
  };
  fn.requests = requests;
  return fn;
}

module.exports = { startFakeLookupService, fakeLookupFetch };

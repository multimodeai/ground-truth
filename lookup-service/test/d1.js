// A D1 binding over a real in-memory SQLite database (the engine D1 runs)
// with schema.sql applied, behind the part of D1's API the service uses:
// prepare().bind().all() and batch(), which runs as one transaction.
// `broken` makes every query fail, like an unreachable database. Used by the
// tests and by scripts/live-check.mjs. Needs Node 22.13 or later.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../schema.sql'), 'utf8');

export function d1({ broken = false } = {}) {
  const sql = new DatabaseSync(':memory:');
  sql.exec(SCHEMA);
  const run = (query, values) => {
    if (broken) throw new Error('D1 unavailable');
    return { results: sql.prepare(query).all(...values) };
  };
  const statement = (query, values = []) => ({
    bind: (...v) => statement(query, v),
    all: async () => run(query, values),
    run: () => run(query, values),
  });
  return {
    sql,
    prepare: query => statement(query),
    async batch(statements) {
      if (broken) throw new Error('D1 unavailable');
      sql.exec('BEGIN');
      try {
        const out = statements.map(s => s.run());
        sql.exec('COMMIT');
        return out;
      } catch (e) {
        sql.exec('ROLLBACK');
        throw e;
      }
    },
  };
}

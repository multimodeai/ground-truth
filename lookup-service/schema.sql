-- The lookup service's copy of the six books, in Cloudflare D1.
-- Apply once, from this folder:
--   npx wrangler@4 d1 execute HADITH_DB --remote --file=schema.sql

-- One row per hadith, keyed by its Sunnah.com reference ("bukhari:1",
-- "muslim:809 a"); record is the trimmed JSON the service returns. WITHOUT
-- ROWID makes the key the table itself rather than a second index, and there
-- is no other index: D1 counts every index write as one more row written,
-- against the free plan's 100,000 a day.
CREATE TABLE IF NOT EXISTS hadith (
  ref TEXT PRIMARY KEY,
  collection TEXT NOT NULL,
  record TEXT NOT NULL,
  fetched_at TEXT NOT NULL
) WITHOUT ROWID;

-- Fill and refresh progress, one row per collection. completed_at is set once
-- a collection has had a complete pass. A pass is under way while completed_at
-- is empty or earlier than started_at; next_page is the next page to fetch.
CREATE TABLE IF NOT EXISTS fill (
  collection TEXT PRIMARY KEY,
  next_page INTEGER NOT NULL,
  started_at TEXT NOT NULL,
  completed_at TEXT
) WITHOUT ROWID;

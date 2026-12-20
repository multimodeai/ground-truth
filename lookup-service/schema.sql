-- The lookup service's copy of the six books, in Cloudflare D1.
-- Apply from this folder, and again after any change to this file: every
-- statement is safe to run again, so applying the whole file brings a database
-- made from an older version up to date (README.md, "Updating a running copy"):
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
-- is empty or earlier than started_at and fill_pass holds its book list;
-- next_page is the next page to fetch (of the book list, then of the current
-- book's hadiths).
CREATE TABLE IF NOT EXISTS fill (
  collection TEXT PRIMARY KEY,
  next_page INTEGER NOT NULL,
  started_at TEXT NOT NULL,
  completed_at TEXT
) WITHOUT ROWID;

-- Where each collection's current pass has got, and how Sunnah.com last
-- answered the fill. Added 6 Dec 2026 for the book-by-book fill.
--   started_at    the pass the book list belongs to (equals fill.started_at)
--   books         JSON list of [book number, first hadith number, last hadith
--                 number], in Sunnah.com's order; books_listed is 1 once the
--                 whole list is in
--   book_index    position in books of the book being fetched; fill.next_page
--                 is the next page of its hadiths, page_size the size of that
--                 page when smaller than the usual 100 (NULL otherwise)
--   tries         errors Sunnah.com gave in place of the current page of
--                 hadiths right after answering correctly (the only failures
--                 that count towards skipping a hadith, see src/index.js)
--   stored        hadiths written in this pass; skipped, hadiths Sunnah.com
--                 could not serve and the pass skipped
--   gaps          JSON list of {book, from, to}: books where this pass skipped
--                 a hadith, with their hadith number range; done_gaps is the
--                 same for the last complete pass, less any book whose skipped
--                 hadiths have all come back on a retry (fill_retry), and a
--                 number in one of those ranges that the copy lacks is
--                 answered "unavailable"
--   last_status   HTTP status of the last request to Sunnah.com (0 when there
--                 was no answer); last_error a short reason when it failed
--                 ("http 403", "timeout", "no data list", ...), last_at when;
--                 failures, failed requests since the fill last got hadiths
--                 or its book list (a check answered in between does not
--                 reset it)
-- Nothing from a request itself is kept.
CREATE TABLE IF NOT EXISTS fill_pass (
  collection TEXT PRIMARY KEY,
  started_at TEXT,
  books TEXT,
  books_listed INTEGER NOT NULL DEFAULT 0,
  book_index INTEGER NOT NULL DEFAULT 0,
  page_size INTEGER,
  tries INTEGER NOT NULL DEFAULT 0,
  stored INTEGER NOT NULL DEFAULT 0,
  skipped INTEGER NOT NULL DEFAULT 0,
  gaps TEXT,
  done_gaps TEXT,
  last_status INTEGER,
  last_error TEXT,
  last_at TEXT,
  failures INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

-- Single-hadith requests skipped by the latest pass (starting a pass deletes
-- the collection's rows), retried from an hour after that pass completes.
-- The book and page identify the request without guessing a hadith number
-- Sunnah.com did not return. A successful retry deletes its row; a retry
-- answered with HTTP 200 and an error body sets attempted with no check
-- first (an overloaded Sunnah.com gives the same answer), so it is not asked
-- for again until the next pass; any other failure leaves the row to be
-- asked for again on the next run.
CREATE TABLE IF NOT EXISTS fill_retry (
  collection TEXT NOT NULL,
  book TEXT NOT NULL,
  page INTEGER NOT NULL,
  attempted INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (collection, book, page)
) WITHOUT ROWID;

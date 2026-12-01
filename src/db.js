import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Schema notes
 *
 * Provider data is kept SEPARATE, one row per (provider, match). Provider A's
 * sequence 42 and Provider B's sequence 42 are unrelated numbers, so they must
 * never land in the same row or be compared. The single client view is built at
 * READ time by applying the precedence rule. That also means a provider going
 * quiet never destroys the other provider's data.
 *
 * Only the NEWEST applied snapshot is kept per provider. A snapshot is the whole
 * scoreboard, not a delta, so older ones carry no information the newest lacks.
 * Commentary is the opposite: every ball matters, so it gets a row per ballId
 * holding the newest applied revision.
 */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS matches (
  id   TEXT PRIMARY KEY,
  name TEXT NOT NULL
);

-- provider's own match id  ->  the id clients see
CREATE TABLE IF NOT EXISTS provider_matches (
  provider          TEXT NOT NULL,
  provider_match_id TEXT NOT NULL,
  match_id          TEXT NOT NULL REFERENCES matches(id),
  PRIMARY KEY (provider, provider_match_id)
);
CREATE INDEX IF NOT EXISTS provider_matches_match ON provider_matches(match_id);
-- A provider identifies a given match by exactly ONE id. Without this, a
-- changed configuration would leave the old mapping behind and the poller
-- would keep polling a dead provider id forever.
CREATE UNIQUE INDEX IF NOT EXISTS provider_matches_one_id_per_provider
  ON provider_matches(provider, match_id);

-- Idempotency ledger for push deliveries. A row is written in the SAME
-- transaction as the state change it guards, so "we recorded this delivery" and
-- "we applied this delivery" can never disagree, even across a crash.
CREATE TABLE IF NOT EXISTS deliveries (
  provider    TEXT NOT NULL,
  delivery_id TEXT NOT NULL,
  match_id    TEXT NOT NULL,
  received_at TEXT NOT NULL,
  PRIMARY KEY (provider, delivery_id)
);

-- Newest applied snapshot per (provider, match).
CREATE TABLE IF NOT EXISTS provider_snapshots (
  provider      TEXT NOT NULL,
  match_id      TEXT NOT NULL REFERENCES matches(id),
  sequence      INTEGER NOT NULL,
  revision      INTEGER NOT NULL,
  status        TEXT NOT NULL,
  innings       INTEGER NOT NULL,
  runs          INTEGER NOT NULL,
  wickets       INTEGER NOT NULL,
  overs         TEXT NOT NULL,  -- opaque provider string, e.g. "12.4"
  provider_time TEXT,           -- occurredAt (push) / asOf (poll). Display only.
  updated_at    TEXT NOT NULL,  -- when WE applied it
  PRIMARY KEY (provider, match_id)
);

-- One row per logical ball per provider, holding the newest applied revision.
CREATE TABLE IF NOT EXISTS provider_commentary (
  provider      TEXT NOT NULL,
  match_id      TEXT NOT NULL REFERENCES matches(id),
  ball_id       TEXT NOT NULL,
  sequence      INTEGER NOT NULL,
  revision      INTEGER NOT NULL,
  innings       INTEGER NOT NULL,
  over          INTEGER NOT NULL,
  ball          INTEGER NOT NULL,
  text          TEXT NOT NULL,
  provider_time TEXT,
  updated_at    TEXT NOT NULL,
  PRIMARY KEY (provider, match_id, ball_id)
);
-- Covers the read path: "this match, this provider, in sequence order".
CREATE INDEX IF NOT EXISTS provider_commentary_order
  ON provider_commentary(match_id, provider, sequence, ball_id);

-- Poll health. Lets a provider outage be visible to operators without being
-- destructive to stored match data.
CREATE TABLE IF NOT EXISTS poll_status (
  provider             TEXT NOT NULL,
  match_id             TEXT NOT NULL,
  endpoint             TEXT NOT NULL,  -- 'score' | 'commentary'
  last_attempt_at      TEXT NOT NULL,
  last_success_at      TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  last_error           TEXT,
  PRIMARY KEY (provider, match_id, endpoint)
);
`;

/**
 * Opens (and migrates) the database.
 * @param {string} file path, or ':memory:' for tests
 */
export function openDb(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });

  const db = new DatabaseSync(file);

  // WAL: readers never block the writer, so the read API stays responsive while
  // ingest is writing.
  db.exec('PRAGMA journal_mode = WAL');
  // FULL: an acknowledged write is on disk before we answer. The webhook 200 is
  // a durability promise to the provider, so this is the honest setting even
  // though it costs an fsync per transaction.
  db.exec('PRAGMA synchronous = FULL');
  // If another connection holds the write lock, wait rather than fail.
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec('PRAGMA foreign_keys = ON');

  db.exec(SCHEMA);
  return db;
}

import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export type DB = Database.Database;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS entries (
  domain       TEXT NOT NULL,
  url_pattern  TEXT NOT NULL,
  data         TEXT NOT NULL,
  hit_count    INTEGER DEFAULT 0,
  version      INTEGER DEFAULT 1,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  PRIMARY KEY (domain, url_pattern)
);
CREATE INDEX IF NOT EXISTS idx_domain ON entries(domain);
CREATE INDEX IF NOT EXISTS idx_hit_count ON entries(hit_count DESC);
CREATE INDEX IF NOT EXISTS idx_updated_at ON entries(updated_at DESC);

CREATE TABLE IF NOT EXISTS content_hash_map (
  domain      TEXT NOT NULL,
  url_pattern TEXT NOT NULL,
  hash        TEXT NOT NULL,
  seen_at     TEXT NOT NULL,
  PRIMARY KEY (domain, url_pattern)
);
CREATE INDEX IF NOT EXISTS idx_ch_domain ON content_hash_map(domain);

CREATE TABLE IF NOT EXISTS request_log (
  timestamp TEXT NOT NULL,
  domain    TEXT NOT NULL,
  status    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_request_log_timestamp ON request_log(timestamp);
CREATE INDEX IF NOT EXISTS idx_request_log_domain ON request_log(domain);
`;

export function openDb(path: string): DB {
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.exec(SCHEMA);
  return db;
}

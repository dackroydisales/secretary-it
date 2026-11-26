CREATE TABLE IF NOT EXISTS kv (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS announced (
  slug TEXT NOT NULL,
  platform TEXT NOT NULL,
  uri TEXT NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (slug, platform)
);

CREATE TABLE IF NOT EXISTS seen_posts (
  slug TEXT PRIMARY KEY,
  first_seen_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  detail TEXT NOT NULL,
  at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS drafts (
  id TEXT PRIMARY KEY,
  title TEXT,
  body TEXT NOT NULL,
  queue TEXT,
  description TEXT,
  tags_json TEXT NOT NULL DEFAULT '[]',
  evergreen INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  status TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS drafts_status_idx ON drafts(status);

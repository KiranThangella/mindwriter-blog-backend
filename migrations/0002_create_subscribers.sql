-- migrations/0002_create_subscribers.sql
--
-- Newsletter subscribers. Reuses the same D1 database as comments
-- (mindwriter-comments) — no reason to provision a second database for
-- another small, simple table; D1 databases aren't per-feature, they're
-- per-project.

CREATE TABLE IF NOT EXISTS subscribers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'unsubscribed')),
  subscribed_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_subscribers_status ON subscribers(status);

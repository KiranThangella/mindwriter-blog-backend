-- migrations/0001_create_comments.sql
--
-- Comments table for D1. Design notes:
--
-- - `status` defaults to 'pending' — every comment is moderated before it's
--   publicly visible (see GET /api/comments/:slug, which only ever returns
--   status='approved' rows to the public). Prevents spam/abuse showing up
--   immediately on a live article.
-- - `parent_id` self-references this table for one-level-deep replies
--   (a reply to a reply still points at the original top-level comment,
--   keeping the thread flat — simpler moderation, simpler UI).
-- - `article_slug` is indexed since every public read is scoped to one
--   article.
-- - `author_ip_hash` (not the raw IP) is stored for basic rate-limiting /
--   spam-pattern detection without keeping a visitor's real IP at rest.

CREATE TABLE IF NOT EXISTS comments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  article_slug TEXT NOT NULL,
  parent_id INTEGER REFERENCES comments(id) ON DELETE CASCADE,
  author_name TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'spam', 'deleted')),
  author_ip_hash TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_comments_article_slug ON comments(article_slug);
CREATE INDEX IF NOT EXISTS idx_comments_status ON comments(status);
CREATE INDEX IF NOT EXISTS idx_comments_parent_id ON comments(parent_id);
CREATE INDEX IF NOT EXISTS idx_comments_created_at ON comments(created_at);

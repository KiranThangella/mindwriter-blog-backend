// src/routes/comments.ts
//
// Comments backed by D1 (see migrations/0001_create_comments.sql), not
// Sanity or KV — see the reasoning shared with the site owner: Sanity is
// built for editorial content and would require exposing a write token (or
// routing every comment through a backend anyway, at which point Sanity
// buys nothing) — and KV has no query capability (can't list "all pending
// comments across every article" for moderation) and is prone to
// read-modify-write races when two people comment on the same popular
// article at once. D1 is a proper relational store, already part of the
// same Cloudflare account/ecosystem, and both problems disappear.

import { Hono } from "hono";
import type { Env } from "../types";
import { adminAuth } from "../middleware/admin-auth";
import { rateLimit } from "../middleware/rate-limit";
import { getClientIp } from "../lib/rate-limit";

const comments = new Hono<{ Bindings: Env }>();

const MAX_BODY_LENGTH = 2000;
const MAX_NAME_LENGTH = 80;

async function hashIp(ip: string): Promise<string> {
  const enc = new TextEncoder().encode(ip);
  const digest = await crypto.subtle.digest("SHA-256", enc);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 16);
}

// ---------------------------------------------------------------------------
// GET /api/comments/:slug — public. Only ever returns approved comments,
// threaded (top-level + nested replies).
// ---------------------------------------------------------------------------
comments.get("/:slug", async (c) => {
  try {
    const slug = c.req.param("slug");
    const { results } = await c.env.COMMENTS_DB.prepare(
      `SELECT id, parent_id, author_name, body, created_at
       FROM comments
       WHERE article_slug = ? AND status = 'approved'
       ORDER BY created_at ASC`
    ).bind(slug).all();

    const rows = (results || []) as any[];
    const byId = new Map<number, any>();
    const topLevel: any[] = [];
    for (const row of rows) {
      byId.set(row.id, { ...row, replies: [] });
    }
    for (const row of rows) {
      const node = byId.get(row.id);
      if (row.parent_id && byId.has(row.parent_id)) {
        byId.get(row.parent_id).replies.push(node);
      } else {
        topLevel.push(node);
      }
    }

    return c.json({ success: true, comments: topLevel, total: rows.length });
  } catch (err: any) {
    console.error("[comments] GET failed:", err);
    return c.json({ success: false, error: "Failed to load comments" }, 500);
  }
});

// ---------------------------------------------------------------------------
// POST /api/comments — public, rate-limited. Always lands as 'pending' —
// never shown publicly until an admin approves it.
// ---------------------------------------------------------------------------
comments.post(
  "/",
  rateLimit("comments-post", { perIpLimit: 5, globalLimit: 500 }),
  async (c) => {
    try {
      const body = await c.req.json().catch(() => ({}));
      const articleSlug = String(body.articleSlug || "").trim();
      const authorName = String(body.authorName || "").trim().slice(0, MAX_NAME_LENGTH);
      const commentBody = String(body.body || "").trim().slice(0, MAX_BODY_LENGTH);
      const parentId = body.parentId ? Number(body.parentId) : null;
      // Honeypot: a real visitor never fills this hidden field; a bot
      // filling every field on the form will. Silently accept-but-drop
      // rather than telling the bot its submission was rejected.
      const honeypot = String(body.website || "").trim();

      if (!articleSlug || !authorName || !commentBody) {
        return c.json({ success: false, error: "Name and comment text are required." }, 400);
      }
      if (commentBody.length < 2) {
        return c.json({ success: false, error: "Comment is too short." }, 400);
      }

      if (honeypot) {
        console.warn("[comments] Honeypot triggered, silently dropping submission.");
        return c.json({ success: true, pending: true });
      }

      const ip = getClientIp(c.req.raw);
      const ipHash = await hashIp(ip);

      await c.env.COMMENTS_DB.prepare(
        `INSERT INTO comments (article_slug, parent_id, author_name, body, status, author_ip_hash)
         VALUES (?, ?, ?, ?, 'pending', ?)`
      ).bind(articleSlug, parentId, authorName, commentBody, ipHash).run();

      return c.json({ success: true, pending: true, message: "Comment submitted — it will appear once approved." });
    } catch (err: any) {
      console.error("[comments] POST failed:", err);
      return c.json({ success: false, error: "Failed to submit comment" }, 500);
    }
  }
);

// ---------------------------------------------------------------------------
// Admin moderation — all routes below require the admin session token.
// ---------------------------------------------------------------------------
comments.use("/admin/*", adminAuth);

// GET /api/comments/admin/pending — every pending comment, across all
// articles, newest first. The whole reason D1 over KV: this is a single
// query instead of an impossible-with-KV cross-key scan.
comments.get("/admin/pending", async (c) => {
  try {
    const { results } = await c.env.COMMENTS_DB.prepare(
      `SELECT id, article_slug, parent_id, author_name, body, created_at
       FROM comments WHERE status = 'pending' ORDER BY created_at DESC LIMIT 200`
    ).all();
    return c.json({ success: true, comments: results || [] });
  } catch (err: any) {
    console.error("[comments] admin/pending failed:", err);
    return c.json({ success: false, error: "Failed to load pending comments" }, 500);
  }
});

// POST /api/comments/admin/:id/approve
comments.post("/admin/:id/approve", async (c) => {
  try {
    const id = c.req.param("id");
    await c.env.COMMENTS_DB.prepare(
      `UPDATE comments SET status = 'approved', updated_at = datetime('now') WHERE id = ?`
    ).bind(id).run();
    return c.json({ success: true });
  } catch (err: any) {
    console.error("[comments] approve failed:", err);
    return c.json({ success: false, error: "Failed to approve comment" }, 500);
  }
});

// POST /api/comments/admin/:id/spam — marks as spam (kept for pattern
// analysis, permanently hidden) rather than deleting outright.
comments.post("/admin/:id/spam", async (c) => {
  try {
    const id = c.req.param("id");
    await c.env.COMMENTS_DB.prepare(
      `UPDATE comments SET status = 'spam', updated_at = datetime('now') WHERE id = ?`
    ).bind(id).run();
    return c.json({ success: true });
  } catch (err: any) {
    console.error("[comments] spam-mark failed:", err);
    return c.json({ success: false, error: "Failed to mark comment as spam" }, 500);
  }
});

// DELETE /api/comments/admin/:id — hard delete (also cascades to replies
// via the FK ON DELETE CASCADE in the schema).
comments.delete("/admin/:id", async (c) => {
  try {
    const id = c.req.param("id");
    await c.env.COMMENTS_DB.prepare(`DELETE FROM comments WHERE id = ?`).bind(id).run();
    return c.json({ success: true });
  } catch (err: any) {
    console.error("[comments] delete failed:", err);
    return c.json({ success: false, error: "Failed to delete comment" }, 500);
  }
});

export default comments;

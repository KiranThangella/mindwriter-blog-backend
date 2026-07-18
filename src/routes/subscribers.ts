// src/routes/subscribers.ts
//
// Newsletter signups from the homepage Footer. Stored in D1 (same database
// as comments — see migrations/0002_create_subscribers.sql), not KV/Sanity:
// this needs a UNIQUE constraint on email (D1/SQL handles "already
// subscribed" as a natural constraint violation) and, eventually, CSV
// export for whatever email-sending tool is used to actually send the
// newsletter — both are exactly what a relational table is for.

import { Hono } from "hono";
import type { Env } from "../types";
import { adminAuth } from "../middleware/admin-auth";
import { rateLimit } from "../middleware/rate-limit";

const subscribers = new Hono<{ Bindings: Env }>();

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// ---------------------------------------------------------------------------
// POST /api/subscribe — public, rate-limited.
// ---------------------------------------------------------------------------
subscribers.post(
  "/",
  rateLimit("subscribe", { perIpLimit: 5, globalLimit: 300 }),
  async (c) => {
    try {
      const body = await c.req.json().catch(() => ({}));
      const email = String(body.email || "").trim().toLowerCase();

      if (!email || !EMAIL_RE.test(email)) {
        return c.json({ success: false, error: "Please enter a valid email address." }, 400);
      }

      try {
        await c.env.COMMENTS_DB.prepare(
          `INSERT INTO subscribers (email, status) VALUES (?, 'active')`
        ).bind(email).run();
        return c.json({ success: true });
      } catch (err: any) {
        // UNIQUE constraint violation — already subscribed. Not an error
        // from the visitor's point of view; if they'd previously
        // unsubscribed, re-activate them instead of silently no-op'ing.
        if (String(err?.message || "").includes("UNIQUE")) {
          await c.env.COMMENTS_DB.prepare(
            `UPDATE subscribers SET status = 'active' WHERE email = ?`
          ).bind(email).run();
          return c.json({ success: true, alreadySubscribed: true });
        }
        throw err;
      }
    } catch (err: any) {
      console.error("[subscribers] POST failed:", err);
      return c.json({ success: false, error: "Failed to subscribe" }, 500);
    }
  }
);

// ---------------------------------------------------------------------------
// Admin — list + count. CSV export via ?format=csv, for pasting into
// whatever newsletter-sending tool gets used later (Mailchimp, Resend,
// etc. all accept a CSV import).
// ---------------------------------------------------------------------------
subscribers.get("/admin/list", adminAuth, async (c) => {
  try {
    const { results } = await c.env.COMMENTS_DB.prepare(
      `SELECT id, email, status, subscribed_at FROM subscribers WHERE status = 'active' ORDER BY subscribed_at DESC`
    ).all();
    const rows = (results || []) as any[];

    if (c.req.query("format") === "csv") {
      const csv = ["email,subscribed_at", ...rows.map((r) => `${r.email},${r.subscribed_at}`)].join("\n");
      return c.text(csv, 200, {
        "Content-Type": "text/csv",
        "Content-Disposition": "attachment; filename=subscribers.csv",
      });
    }

    return c.json({ success: true, subscribers: rows, total: rows.length });
  } catch (err: any) {
    console.error("[subscribers] admin/list failed:", err);
    return c.json({ success: false, error: "Failed to load subscribers" }, 500);
  }
});

export default subscribers;

// src/middleware/admin-auth.ts
//
// Protects admin-only routes (publish, AI generation, media management,
// key storage, draft access/deletion) with the signed token issued by
// POST /api/admin/verify-password. Previously these routes had zero
// server-side auth — the admin dashboard's password prompt was purely a
// frontend UI gate, so anyone who found the Worker's URL (trivially
// visible in browser devtools on the public site) could call them directly
// with no password at all.

import type { Context, Next } from "hono";
import type { Env } from "../types";
import { verifyAdminToken } from "../lib/admin-token";

export async function adminAuth(c: Context<{ Bindings: Env }>, next: Next) {
  if (!c.env.ADMIN_PASSWORD) {
    // Matches verify-password's own behavior: fail closed with a clear
    // server-misconfiguration message rather than silently allowing
    // through when the secret was never set.
    return c.json({ success: false, error: "Admin authentication is not configured on the server." }, 500);
  }

  const authHeader = c.req.header("Authorization") || "";
  const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";

  const isValid = await verifyAdminToken(token, c.env.ADMIN_PASSWORD);
  if (!isValid) {
    return c.json({ success: false, error: "Unauthorized. Please log in to the admin dashboard again." }, 401);
  }

  await next();
}

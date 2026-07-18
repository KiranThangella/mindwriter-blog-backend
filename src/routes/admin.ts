// src/routes/admin.ts
//
// Port of POST /api/admin/save-keys and GET /api/admin/get-keys from
// server.ts. The original stored these in a module-level `memoryApiKeys`
// object that lived only as long as the Node process; here they persist in
// KV (config:api_keys) via saveRuntimeApiKeys/getRuntimeApiKeys, so the
// values survive across requests/deployments — actually an improvement,
// since the original lost these on every Cloud Run cold start.
//
// Also adds save-sanity-config / get-sanity-config (new, not in the
// original server.ts): the frontend previously stored Sanity project ID,
// dataset, and write token in browser localStorage, which meant every new
// browser/device required re-entering them, and the write token sat
// client-side. These routes let the admin set Sanity config once, server-side
// (KV-backed via lib/kv-store's getSanityConfig/saveSanityConfig), so any
// device hitting the admin dashboard picks up the same config automatically.
//
// Also adds verify-password (new): the admin dashboard previously checked
// the unlock passcode against a hardcoded literal string ("1234" / "admin")
// directly in the frontend bundle — visible to anyone who opened browser
// devtools or viewed the built JS. This route moves that check server-side
// against a real secret (wrangler secret put ADMIN_PASSWORD), with
// per-IP rate limiting to slow down brute-force guessing.

import { Hono } from "hono";
import type { Env } from "../types";
import { getRuntimeApiKeys, saveRuntimeApiKeys, getSanityConfig, saveSanityConfig, getHeroImages, saveHeroImages } from "../lib/kv-store";
import { checkRateLimit, getClientIp } from "../lib/rate-limit";
import { createAdminToken } from "../lib/admin-token";
import { adminAuth } from "../middleware/admin-auth";

const admin = new Hono<{ Bindings: Env }>();

admin.post("/save-keys", adminAuth, async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));

    const gemini = body.gemini || body.gemini_key;
    const openai = body.openai || body.openai_key;
    const xai = body.xai || body.xai_key;
    const deepseek = body.deepseek || body.deepseek_key;
    const nvidia = body.nvidia || body.nvidia_key;

    await saveRuntimeApiKeys(c.env, {
      gemini: gemini || "",
      openai: openai || "",
      xai: xai || "",
      deepseek: deepseek || "",
      nvidia: nvidia || "",
    });

    return c.json({ success: true, message: "API keys updated successfully." });
  } catch (error: any) {
    console.error("Error saving API keys:", error);
    return c.json({ error: error.message || "Failed to save keys" }, 500);
  }
});

admin.get("/get-keys", adminAuth, async (c) => {
  try {
    const keys = await getRuntimeApiKeys(c.env);
    return c.json({
      success: true,
      keys: {
        gemini_key: keys.gemini || "",
        openai_key: keys.openai || "",
        xai_key: keys.xai || "",
        deepseek_key: keys.deepseek || "",
        nvidia_key: keys.nvidia || "",
      },
    });
  } catch (error) {
    return c.json({ error: "Failed to fetch keys" }, 500);
  }
});

// ---------------------------------------------------------------------------
// POST /api/admin/save-sanity-config
// Persists Sanity projectId/dataset/token in KV. Call this once from the
// admin dashboard's settings UI; every device/browser hitting the dashboard
// afterward will use this same config automatically (see get-sanity-config
// and resolveSanityContext, which all publish/upload/list/delete routes
// already use).
// ---------------------------------------------------------------------------
admin.post("/save-sanity-config", adminAuth, async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const { projectId, dataset, token } = body || {};

    if (!projectId && !token) {
      return c.json({ error: "Provide at least a projectId or token to save." }, 400);
    }

    // Merge with existing config so e.g. saving just a new token doesn't
    // wipe out an already-configured projectId.
    const existing = await getSanityConfig(c.env);
    await saveSanityConfig(c.env, {
      projectId: projectId || existing.projectId,
      dataset: dataset || existing.dataset,
      token: token || existing.token,
    });

    return c.json({ success: true, message: "Sanity configuration saved. All devices will now use this config." });
  } catch (error: any) {
    console.error("Error saving Sanity config:", error);
    return c.json({ error: error.message || "Failed to save Sanity config" }, 500);
  }
});

// ---------------------------------------------------------------------------
// GET /api/admin/get-sanity-config
// Returns the currently stored projectId/dataset. The write token is
// intentionally NOT returned in full — only whether one is configured —
// since this is a GET endpoint with no auth, and the token should not be
// readable back out to the browser once set.
// ---------------------------------------------------------------------------
admin.get("/get-sanity-config", async (c) => {
  try {
    const config = await getSanityConfig(c.env);
    return c.json({
      success: true,
      config: {
        projectId: config.projectId || "",
        dataset: config.dataset || "production",
        hasToken: !!config.token,
      },
    });
  } catch (error) {
    return c.json({ error: "Failed to fetch Sanity config" }, 500);
  }
});

// ---------------------------------------------------------------------------
// GET /api/admin/hero-images — public (the homepage Hero needs this for
// every visitor, not just logged-in admins).
// POST /api/admin/hero-images — admin-only, replaces the full list.
//
// Backs the homepage Hero carousel (src/components/Hero.tsx). Previously
// that image was a single hardcoded URL pointing at an unrelated
// third-party domain, with no way to change it without editing code. This
// makes it a small (up to 5) admin-managed, rotating set of images
// instead — each { url, alt } pair, url expected to already be a hosted
// asset (e.g. from POST /api/articles/upload-asset).
// ---------------------------------------------------------------------------
admin.get("/hero-images", async (c) => {
  try {
    const images = await getHeroImages(c.env);
    return c.json({ success: true, images });
  } catch (error) {
    return c.json({ success: false, images: [], error: "Failed to fetch hero images" }, 500);
  }
});

admin.post("/hero-images", adminAuth, async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const images = Array.isArray(body.images) ? body.images : [];
    const clean = images
      .filter((img: any) => img && typeof img.url === "string" && img.url.trim())
      .map((img: any) => ({ url: String(img.url).trim(), alt: String(img.alt || "").trim().slice(0, 200) }));
    await saveHeroImages(c.env, clean);
    return c.json({ success: true, images: clean });
  } catch (error) {
    return c.json({ success: false, error: "Failed to save hero images" }, 500);
  }
});

// ---------------------------------------------------------------------------
// POST /api/admin/verify-password
// Checks the admin dashboard unlock passcode against ADMIN_PASSWORD
// (wrangler secret put ADMIN_PASSWORD) instead of a hardcoded literal in the
// frontend bundle. Rate-limited per-IP to slow brute-force guessing — 5
// attempts per minute, well above what a legitimate user needs but far
// below what a script could exploit quickly.
//
// Note: this intentionally returns only a boolean, never the password
// itself or any detail about why a check failed, so the response can't be
// used to narrow down the correct value.
// ---------------------------------------------------------------------------
admin.post("/verify-password", async (c) => {
  try {
    const clientIp = getClientIp(c.req.raw);
    const rateLimitResult = await checkRateLimit(c.env, "verify-password", clientIp, {
      perIpLimit: 5,
      perIpWindowSeconds: 60,
      globalLimit: 100,
      globalWindowSeconds: 3600,
    });

    if (!rateLimitResult.allowed) {
      return c.json(
        { success: false, error: "Too many attempts. Please wait a moment and try again." },
        429
      );
    }

    if (!c.env.ADMIN_PASSWORD) {
      console.error("[Admin Auth] ADMIN_PASSWORD secret is not configured on the server.");
      return c.json(
        { success: false, error: "Admin authentication is not configured on the server." },
        500
      );
    }

    const body = await c.req.json().catch(() => ({}));
    const passcode = typeof body.passcode === "string" ? body.passcode : "";

    const isValid = passcode.length > 0 && passcode === c.env.ADMIN_PASSWORD;

    if (!isValid) {
      return c.json({ success: false });
    }

    // 2 hours, matching the frontend's ADMIN_SESSION_TTL_MS in
    // SecretAdminDashboard.tsx — keep these in sync if either changes.
    const { token, expiresAt } = await createAdminToken(c.env.ADMIN_PASSWORD, 2 * 60 * 60 * 1000);
    return c.json({ success: true, token, expiresAt });
  } catch (error: any) {
    console.error("Error verifying admin password:", error);
    return c.json({ success: false, error: "Verification failed." }, 500);
  }
});

export default admin;


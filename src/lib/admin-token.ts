// src/lib/admin-token.ts
//
// Stateless, signed admin session tokens.
//
// WHY THIS EXISTS:
// POST /api/admin/verify-password already checks the dashboard unlock
// passcode against the real ADMIN_PASSWORD secret server-side — but it only
// ever returned `{ success: boolean }`. The frontend used that boolean to
// set a local sessionStorage flag and nothing else, which meant every other
// API route (publish-sanity, generate-news-batch, delete, save-keys, ...)
// had no way to tell an authenticated admin request apart from anyone who
// just found the Worker's URL. This module lets verify-password hand back
// a real credential the frontend can present on every subsequent call.
//
// Token = `${expiryTimestampMs}.${hmacSignatureBase64Url}`, signed with
// ADMIN_PASSWORD as the HMAC key via Web Crypto (available in Workers,
// no extra dependency). Stateless on purpose — verifying it is just
// recomputing the signature and checking expiry, no KV/DB round-trip, so it
// doesn't add latency to every admin action. Losing the token just means
// logging in again; there's no server-side session to invalidate, which is
// an acceptable trade-off for an admin-only dashboard (not a multi-user
// auth system).

const encoder = new TextEncoder();

async function hmacSign(payload: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sigBuffer = await crypto.subtle.sign("HMAC", key, encoder.encode(payload));
  const bytes = new Uint8Array(sigBuffer);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// Constant-time-ish string compare — avoids a trivial timing side-channel
// on the signature check. Not cryptographically rigorous, but meaningfully
// better than `===` for this purpose.
function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function createAdminToken(secret: string, ttlMs: number): Promise<{ token: string; expiresAt: number }> {
  const expiresAt = Date.now() + ttlMs;
  const payload = String(expiresAt);
  const signature = await hmacSign(payload, secret);
  return { token: `${payload}.${signature}`, expiresAt };
}

export async function verifyAdminToken(token: string | null | undefined, secret: string): Promise<boolean> {
  if (!token || !secret) return false;
  const parts = token.split(".");
  if (parts.length !== 2) return false;
  const [payload, signature] = parts;
  const expiresAt = parseInt(payload, 10);
  if (!Number.isFinite(expiresAt) || Date.now() > expiresAt) return false;
  const expectedSignature = await hmacSign(payload, secret);
  return timingSafeEqual(signature, expectedSignature);
}

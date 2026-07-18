// src/lib/rate-limit.ts
//
// New module (not present in the original server.ts): protects free-tier
// AI provider quotas from two failure modes:
//   1. A single abusive IP/bot hammering a generation route and burning
//      through the per-minute quota (Gemini free tier: ~15 RPM).
//   2. Aggregate traffic (even spread across many IPs) exhausting the
//      provider's daily free-tier quota, which would also starve the
//      news-engine cron cycle since it shares the same keys.
//
// Both checks are KV-backed counters with native TTL expiry, so there's no
// manual cleanup needed — old buckets simply vanish when their window ends.
//
// This is deliberately conservative/approximate, not exact: KV read-then-
// increment under concurrent requests can race (KV doesn't have atomic
// increment), so under heavy concurrent load a few extra requests might
// slip through a window. For a single-content-creator-scale site hitting
// free-tier APIs, this approximation is more than adequate — the goal is
// "stop runaway abuse", not perfectly exact accounting.

import type { Env } from "../types";

export interface RateLimitConfig {
  /** Max requests allowed per IP within the per-IP window. */
  perIpLimit: number;
  /** Per-IP window size in seconds (default 60s = per-minute). */
  perIpWindowSeconds?: number;
  /** Max requests allowed worker-wide within the global window. */
  globalLimit: number;
  /** Global window size in seconds (default 86400s = per-day). */
  globalWindowSeconds?: number;
}

export interface RateLimitResult {
  allowed: boolean;
  reason?: "ip" | "global";
  retryAfterSeconds?: number;
}

const DEFAULT_PER_IP_WINDOW = 60; // 1 minute
const DEFAULT_GLOBAL_WINDOW = 86400; // 1 day

/**
 * Checks and increments both the per-IP and global counters for a given
 * route. Returns `allowed: false` with a `reason` if either limit is hit.
 *
 * Call this at the top of any route that makes an AI provider call
 * (generate, generate-image, enhance, analyze, summarize, internal-link).
 */
export async function checkRateLimit(
  env: Env,
  routeName: string,
  clientIp: string,
  config: RateLimitConfig
): Promise<RateLimitResult> {
  const perIpWindow = config.perIpWindowSeconds ?? DEFAULT_PER_IP_WINDOW;
  const globalWindow = config.globalWindowSeconds ?? DEFAULT_GLOBAL_WINDOW;

  const now = Date.now();
  const ipBucket = Math.floor(now / (perIpWindow * 1000));
  const globalBucket = Math.floor(now / (globalWindow * 1000));

  const ipKey = `ratelimit:ip:${routeName}:${clientIp}:${ipBucket}`;
  const globalKey = `ratelimit:global:${routeName}:${globalBucket}`;

  // --- Global check first: if the whole worker is out of daily budget,
  //     there's no point doing a second KV read for the per-IP check. ---
  const globalCountRaw = await env.MINDWRITER_CACHE.get(globalKey);
  const globalCount = globalCountRaw ? parseInt(globalCountRaw, 10) : 0;

  if (globalCount >= config.globalLimit) {
    return {
      allowed: false,
      reason: "global",
      retryAfterSeconds: globalWindow - Math.floor((now / 1000) % globalWindow),
    };
  }

  // --- Per-IP check ---
  const ipCountRaw = await env.MINDWRITER_CACHE.get(ipKey);
  const ipCount = ipCountRaw ? parseInt(ipCountRaw, 10) : 0;

  if (ipCount >= config.perIpLimit) {
    return {
      allowed: false,
      reason: "ip",
      retryAfterSeconds: perIpWindow - Math.floor((now / 1000) % perIpWindow),
    };
  }

  // Both checks passed — increment both counters. (Not atomic; see module
  // docstring on why this is an acceptable approximation here.)
  await Promise.all([
    env.MINDWRITER_CACHE.put(ipKey, String(ipCount + 1), { expirationTtl: perIpWindow + 5 }),
    env.MINDWRITER_CACHE.put(globalKey, String(globalCount + 1), { expirationTtl: globalWindow + 5 }),
  ]);

  return { allowed: true };
}

/**
 * Extracts the client IP from Cloudflare's standard header. Falls back to
 * "unknown" if absent (e.g. in local dev without --ip flag), which still
 * provides global-cap protection even when per-IP granularity is unavailable.
 */
export function getClientIp(req: Request): string {
  return req.headers.get("CF-Connecting-IP") || req.headers.get("X-Forwarded-For") || "unknown";
}

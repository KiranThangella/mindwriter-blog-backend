// src/middleware/rate-limit.ts
//
// Hono middleware wrapper around lib/rate-limit.ts, so AI-calling routes can
// apply rate limiting with a single `.use()` line instead of manually
// calling checkRateLimit() inside every handler.

import type { Context, Next } from "hono";
import type { Env } from "../types";
import { checkRateLimit, getClientIp, type RateLimitConfig } from "../lib/rate-limit";

/**
 * Creates Hono middleware enforcing both per-IP and global rate limits for
 * a named route. Returns HTTP 429 with a Retry-After header when blocked.
 *
 * Usage:
 *   articlesAi.post("/generate", rateLimit("generate", { perIpLimit: 5, globalLimit: 150 }), async (c) => { ... });
 */
export function rateLimit(routeName: string, config: RateLimitConfig) {
  return async (c: Context<{ Bindings: Env }>, next: Next) => {
    const clientIp = getClientIp(c.req.raw);
    const result = await checkRateLimit(c.env, routeName, clientIp, config);

    if (!result.allowed) {
      const message =
        result.reason === "global"
          ? "Daily AI usage limit reached for this service. Please try again later."
          : "Too many requests from this IP. Please slow down and try again shortly.";

      console.warn(`[RateLimit] Blocked request to "${routeName}" (reason: ${result.reason}, ip: ${clientIp})`);

      return c.json(
        { success: false, error: message, retryAfterSeconds: result.retryAfterSeconds },
        429,
        result.retryAfterSeconds ? { "Retry-After": String(result.retryAfterSeconds) } : undefined
      );
    }

    await next();
  };
}

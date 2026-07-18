// src/routes/health.ts
//
// Port of GET /api/health from server.ts. The original checked
// `!!geminiKey` etc. against module-level consts read once at startup;
// here we resolve the same booleans per-request from secrets + KV runtime
// overrides via getAIKeys/getSanityConfig, since Workers have no persistent
// startup phase to cache that in.

import { Hono } from "hono";
import type { Env } from "../types";
import { getAIKeys, getSanityConfig } from "../lib/kv-store";

const health = new Hono<{ Bindings: Env }>();

health.get("/", async (c) => {
  const keys = await getAIKeys(c.env);
  const sanityCtx = await getSanityConfig(c.env);

  return c.json({
    status: "ok",
    providers: {
      gemini: !!keys.gemini,
      openai: !!keys.openai,
      xai: !!keys.xai,
      deepseek: !!keys.deepseek,
      nvidia: !!keys.nvidia,
      sanityToken: !!sanityCtx.token,
    },
  });
});

export default health;

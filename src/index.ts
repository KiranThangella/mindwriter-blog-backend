// src/index.ts
//
// Worker entry point. Replaces server.ts's Express app + startServer() +
// setInterval/setTimeout news-cycle scheduling.
//
// Key differences from the original:
//   - No app.listen() — Workers are invoked per-request by the runtime.
//   - No Vite middleware / static file serving — the React frontend is
//     served separately by Cloudflare Pages, so this Worker is API-only.
//   - News-cycle scheduling moves from setInterval/setTimeout to the
//     exported `scheduled()` handler, driven by the cron trigger
//     ("0 * * * *") configured in wrangler.jsonc. There is no equivalent to
//     the original's 12-second warm-start setTimeout; trigger an immediate
//     cycle manually via POST /api/articles/generate-news-batch if needed
//     right after a deploy.
//   - CORS and the catch-all 404 / global error handler are ported as Hono
//     middleware, mirroring the original Express middleware behavior.

import { Hono } from "hono";
import { cors } from "hono/cors";
import type { Env } from "./types";

import health from "./routes/health";
import admin from "./routes/admin";
import articles from "./routes/articles";
import articlesAi from "./routes/articles-ai";
import assets from "./routes/assets";
import image from "./routes/image";
import publish from "./routes/publish";
import sitemap from "./routes/sitemap";
import newsSitemap from "./routes/news-sitemap";
import llms from "./routes/llms";
import posts from "./routes/posts";
import ogBot from "./routes/og-bot";
import tools from "./routes/tools";
import comments from "./routes/comments";
import subscribers from "./routes/subscribers";

import { runNewsEngineCycle } from "./services/news-engine";
import { runAutomationCycle } from "./lib/automation-pipeline";
import { deleteEmptyBodyPosts } from "./lib/cleanup-empty-posts";

const app = new Hono<{ Bindings: Env }>();

// --- CORS, ported from the original Express middleware ---
app.use(
  "*",
  cors({
    origin: "*",
    allowMethods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    allowHeaders: ["Content-Type", "Authorization"],
  })
);

// --- Route mounting ---
app.route("/api/health", health);
app.route("/api/admin", admin);
app.route("/api/tools", tools);
app.route("/api/comments", comments);
app.route("/api/subscribe", subscribers);

// Both articles route modules share the /api/articles prefix.
app.route("/api/posts", posts);
app.route("/api/articles", articles);
app.route("/api/articles", articlesAi);
app.route("/api/articles", assets);
app.route("/api/articles", publish);

// generate-image lives under /api/articles too; proxy-image is bare /api,
// matching the original server.ts paths exactly.
app.route("/api/articles", image);
app.route("/api", image);

// sitemap.xml is mounted at the bare root, not under /api — it's reverse-
// proxied to mindwriter.in/sitemap.xml via the Pages _redirects file, so
// crawlers see it at the standard root-domain location.
app.route("/", sitemap);

// news-sitemap.xml: same reverse-proxy pattern, dedicated Google News
// sitemap format (see routes/news-sitemap.ts for why this needs to be
// separate from the general sitemap.xml above).
app.route("/", newsSitemap);

// llms.txt: static Markdown guide for AI agents/LLM crawlers, reverse-
// proxied the same way as sitemap.xml above.
app.route("/", llms);

// Catch-all for article-slug paths (e.g. mindwriter.in/some-article),
// reverse-proxied from Pages via _redirects. Serves OG-tagged HTML to
// known link-preview bots, and a transparent SPA passthrough to everyone
// else. Mounted last among root-level routes so it only ever sees requests
// that didn't match anything more specific above.
app.route("/", ogBot);

// --- 404 handler for unmatched /api/* routes, ported from the original
//     app.use('/api/*', ...) catch-all ---
app.notFound((c) => {
  console.log(`[API Debug] Unmatched request: ${c.req.method} ${c.req.url}`);
  return c.json(
    {
      error: `Endpoint not found or method ${c.req.method} not allowed at this path.`,
      method: c.req.method,
      path: c.req.url,
    },
    404
  );
});

// --- Global error handler, ported from the original Express error middleware ---
app.onError((err, c) => {
  console.error("Global Server Error:", err);
  return c.json(
    {
      success: false,
      error: "Internal Server Error",
      message: err.message || String(err),
    },
    500
  );
});

export default {
  fetch: app.fetch,

  /**
   * Cron-triggered handler, replacing the original's setInterval(ONE_HOUR_MS)
   * news-cycle polling. Configured via wrangler.jsonc `triggers.crons`.
   *
   * Three things run every hour, in sequence (not parallel — the automation
   * pipeline picks the oldest *pending* draft, and running it before news
   * fetch means it's working off last hour's queue rather than possibly
   * racing a draft that was created moments earlier in this same tick):
   *   1. runAutomationCycle    — processes ONE oldest pending draft through
   *                              the full AI Lab pipeline and publishes it
   *   2. runNewsEngineCycle    — fetches news, generates new draft articles
   *   3. deleteEmptyBodyPosts  — permanently deletes any already-published
   *                              Sanity posts with no real body content
   */
  async scheduled(_event: ScheduledEvent, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(
      (async () => {
        try {
          await runAutomationCycle(env);
        } catch (err) {
          console.error("Scheduled Automation Pipeline error:", err);
        }
        try {
          await runNewsEngineCycle(env);
        } catch (err) {
          console.error("Scheduled News Engine error:", err);
        }
        try {
          const cleanup = await deleteEmptyBodyPosts(env);
          if (cleanup.deleted > 0) {
            console.log(`Scheduled cleanup: deleted ${cleanup.deleted} empty-body post(s):`, cleanup.deletedTitles);
          }
        } catch (err) {
          console.error("Scheduled Empty-Body Cleanup error:", err);
        }
      })()
    );
  },
};

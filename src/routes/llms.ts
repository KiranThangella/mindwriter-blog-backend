// src/routes/llms.ts
//
// New route: serves /llms.txt, a small Markdown file that tells AI agents
// and LLM crawlers how to understand and navigate the site (see
// https://llmstxt.org). PageSpeed Insights' "Agentic Browsing" category
// flagged the site's previous /llms.txt as invalid because nothing served
// it explicitly — the SPA's catch-all route returned index.html instead,
// which has no H1 heading and no links, failing both requirements.
//
// Reverse-proxied to mindwriter.in/llms.txt via the Pages _redirects file,
// same pattern as sitemap.xml.

import { Hono } from "hono";
import type { Env } from "../types";

const llms = new Hono<{ Bindings: Env }>();

const SITE_ORIGIN = "https://mindwriter.in";

llms.get("/llms.txt", (c) => {
  const body = `# MindWriter AI

> Telugu-first digital publication covering AI news, tools, and psychology/wellness insights, published by MindWriter AI.

MindWriter publishes articles primarily in Telugu (with clinical/technical English terms preserved where relevant) across AI news, AI tools, and mental-health/psychology topics. Content is generated and curated under the MindWriter AI brand.

## Site

- [Home](${SITE_ORIGIN}/): Latest articles, featured stories, and category navigation.
- [Sitemap](${SITE_ORIGIN}/sitemap.xml): Full list of published article URLs.
- [News Sitemap](${SITE_ORIGIN}/news-sitemap.xml): Recently published articles (Google News format).

## Usage notes

- Article pages are served as a client-rendered single-page app; known link-preview bots receive pre-rendered Open Graph tags, and all other crawlers/agents should follow the sitemap links above to discover individual article URLs.
- All published content is authored/attributed to "MindWriter AI".
`;

  return c.text(body, 200, {
    "Content-Type": "text/markdown; charset=utf-8",
    "Cache-Control": "public, max-age=3600",
  });
});

export default llms;

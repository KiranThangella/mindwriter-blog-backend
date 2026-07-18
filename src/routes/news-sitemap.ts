// src/routes/news-sitemap.ts
//
// New route: generates a Google News-specific sitemap (the news:news
// namespace format described at
// https://support.google.com/news/publisher-center/answer/9606710),
// separate from the general sitemap.xml in sitemap.ts.
//
// This matters for MindWriter specifically because it's a news/AI-content
// site — Google News only discovers/indexes articles through this
// dedicated sitemap format (or by crawling Publisher Center-registered
// sources), not the plain sitemap.xml, and it only wants a rolling window
// of the most recent content:
//   - Google's own guidance is to include only articles published in the
//     last 2 days. Anything older provides no benefit (Google News stops
//     considering an article "news" after that window) and just adds
//     noise/parse time for the crawler, so this route filters by
//     publishedAt on every request rather than caching the full history.
//   - <news:publication> requires a fixed publication <name> and
//     <language> per Google's spec.
//
// Mounted at the bare root (like sitemap.xml) and reverse-proxied to
// mindwriter.in/news-sitemap.xml via the Pages _redirects file, so it lives
// at the conventional root-domain path Google News expects.

import { Hono } from "hono";
import type { Env } from "../types";
import { resolveSanityContext } from "../lib/kv-store";
import { getSanityReadClient } from "../services/sanity";
import { HAS_BODY_FILTER } from "../lib/groq-filters";

const newsSitemap = new Hono<{ Bindings: Env }>();

const SITE_ORIGIN = "https://mindwriter.in";
const PUBLICATION_NAME = "MindWriter";
// Google News requires a single ISO 639-1 language code. This site
// publishes primarily in Telugu; update if/when that changes.
const PUBLICATION_LANGUAGE = "te";

// Google News' own recommendation: only list articles from the last 48
// hours in this sitemap.
const NEWS_SITEMAP_WINDOW_MS = 2 * 24 * 60 * 60 * 1000;

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function buildNewsUrlEntry(opts: { loc: string; title: string; publishedAt: string; keywords?: string }): string {
  const keywordsTag = opts.keywords
    ? `\n      <news:keywords>${escapeXml(opts.keywords)}</news:keywords>`
    : "";
  return `  <url>
    <loc>${escapeXml(opts.loc)}</loc>
    <news:news>
      <news:publication>
        <news:name>${escapeXml(PUBLICATION_NAME)}</news:name>
        <news:language>${PUBLICATION_LANGUAGE}</news:language>
      </news:publication>
      <news:publication_date>${escapeXml(opts.publishedAt)}</news:publication_date>
      <news:title>${escapeXml(opts.title)}</news:title>${keywordsTag}
    </news:news>
  </url>`;
}

newsSitemap.get("/news-sitemap.xml", async (c) => {
  try {
    const sanityCtx = await resolveSanityContext(c.env, {});
    const entries: string[] = [];

    if (sanityCtx.projectId) {
      try {
        const readClient = getSanityReadClient(sanityCtx.projectId, sanityCtx.dataset);
        // Only published, non-draft posts, same rule as sitemap.xml. We
        // still filter further by the 48h window in code below (rather
        // than in GROQ) since publishedAt comparisons against "now" are
        // simplest to express and log here in JS.
        const query = `*[_type == "post" && !(_id in path("drafts.**")) && approved != false && defined(publishedAt) && ${HAS_BODY_FILTER}] | order(publishedAt desc) [0...200] {
          "slug": slug.current,
          title,
          publishedAt,
          "category": coalesce(categories[0]->title, category->title, category, "")
        }`;
        const posts: { slug: string; title: string; publishedAt: string; category?: string }[] = await readClient.fetch(query);

        const now = Date.now();
        for (const post of posts) {
          if (!post.slug || !post.title || !post.publishedAt) continue;
          const publishedMs = new Date(post.publishedAt).getTime();
          if (Number.isNaN(publishedMs)) continue;
          // Posts are ordered newest-first, so once we're past the window
          // every remaining post will be too — stop early instead of
          // scanning the full 200-post page every time.
          if (now - publishedMs > NEWS_SITEMAP_WINDOW_MS) break;

          entries.push(
            buildNewsUrlEntry({
              loc: `${SITE_ORIGIN}/${post.slug}`,
              title: post.title,
              publishedAt: post.publishedAt,
              keywords: post.category || undefined,
            })
          );
        }
      } catch (sanityErr: any) {
        console.error("[NewsSitemap] Failed to fetch posts from Sanity, serving empty news sitemap:", sanityErr.message || sanityErr);
        // Fall through and serve whatever entries we have (possibly none)
        // — an empty-but-valid news sitemap beats a 500 for crawling.
      }
    }

    const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:news="http://www.google.com/schemas/sitemap-news/0.9">\n${entries.join("\n")}\n</urlset>`;

    return c.text(xml, 200, {
      "Content-Type": "application/xml; charset=utf-8",
      // Shorter cache than the general sitemap — news content and its
      // 48h eligibility window both move fast, so this needs to stay
      // fresher for a rolling deadline to actually be respected.
      "Cache-Control": "public, max-age=600",
    });
  } catch (error: any) {
    console.error("[NewsSitemap] Fatal error generating news sitemap:", error.message || error);
    const fallbackXml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:news="http://www.google.com/schemas/sitemap-news/0.9">\n</urlset>`;
    return c.text(fallbackXml, 200, { "Content-Type": "application/xml; charset=utf-8" });
  }
});

export default newsSitemap;

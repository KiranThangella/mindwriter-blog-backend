// src/routes/og-bot.ts
//
// New route (not present in the original server.ts). The frontend is a
// client-side rendered SPA — index.html ships with one static <title> and
// the actual per-article title/description/image only get set after React
// mounts and runs (see frontend src/lib/seo-meta.ts). That's fine for
// Google's crawler, which executes JavaScript, but social-media
// link-preview bots (WhatsApp, Facebook, Twitter/X, LinkedIn, Slack,
// Telegram, Discord) do NOT run JS — they only read the raw HTML of the
// first response. Without this route, every shared link shows a generic
// "MindWriter" preview regardless of which article was actually shared.
//
// This route is reverse-proxied from mindwriter.in/:slug via the frontend's
// functions/[slug].ts (a Cloudflare Pages Function — the original attempt
// used a public/_redirects proxy rule, but Pages' _redirects doesn't
// support proxying to an external domain like this Worker, so it never
// actually worked). Real browser requests fall through to the normal SPA
// (Pages serves index.html, and React's client-side routing + seo-meta.ts
// handles the rest) — this route never touches normal user traffic.
//
// This pattern is sometimes called "dynamic rendering" and is an
// officially-documented approach for SPAs that can't fully server-render.

import { Hono } from "hono";
import type { Env } from "../types";
import { resolveSanityContext, getAutoArticles, getCachedSlugArticle, setCachedSlugArticle } from "../lib/kv-store";
import { getSanityReadClient, resolveImageForPost } from "../services/sanity";
import { HAS_BODY_FILTER } from "../lib/groq-filters";

const ogBot = new Hono<{ Bindings: Env }>();

const SITE_ORIGIN = "https://mindwriter.in";
const DEFAULT_IMAGE = `${SITE_ORIGIN}/logo.png`;

// Known social-media / link-preview bot user-agent substrings. Search
// engine crawlers (Googlebot, Bingbot) are deliberately NOT included here —
// they execute JS and get full client-side rendering already, and serving
// them a different (simplified) HTML response than what users see risks
// looking like cloaking to those crawlers' quality systems. This route is
// only for bots that have no other way to see the content.
const BOT_USER_AGENT_PATTERNS = [
  "whatsapp",
  "facebookexternalhit",
  "facebot",
  "twitterbot",
  "linkedinbot",
  "slackbot",
  "telegrambot",
  "discordbot",
  "skypeuripreview",
  "vkshare",
  "pinterest",
  "redditbot",
];

function isKnownBot(userAgent: string): boolean {
  const ua = userAgent.toLowerCase();
  return BOT_USER_AGENT_PATTERNS.some((pattern) => ua.includes(pattern));
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function toPlainDescription(text: string, maxLen = 160): string {
  const plain = (text || "").replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
  return plain.length > maxLen ? `${plain.slice(0, maxLen - 1).trim()}…` : plain;
}

// Post `tags` can arrive as a real array (['ai', 'gadgets']), a comma string
// ("ai, gadgets"), or objects ({ name/title: 'ai' }) depending on how the
// article was created/migrated — mirrors the same tolerant handling the
// frontend's own tag-normalizing helper uses. Kept defensive here since a
// non-array value passed straight into a .map() below would throw and take
// down the whole OG response for that article.
function normalizeTags(raw: any): string[] {
  if (Array.isArray(raw)) {
    return raw
      .map((t) => (typeof t === "string" ? t.trim() : (t?.name || t?.title || "").trim()))
      .filter(Boolean)
      .slice(0, 10);
  }
  if (typeof raw === "string" && raw.trim()) {
    return raw.split(",").map((t) => t.trim()).filter(Boolean).slice(0, 10);
  }
  return [];
}

// Mirrors the frontend's getArticleTags() precedence (src/App.tsx): tags
// generated/saved via the admin editor's Tags section are stored in
// secondaryKeywords, so that field is checked first — falling back to a
// plain `tags` field only if secondaryKeywords is empty. Getting this
// precedence wrong was why tags were silently missing from shared links
// even on articles that did have tags saved in the editor.
function extractTags(post: any): string[] {
  const fromSecondary = normalizeTags(post?.secondaryKeywords);
  if (fromSecondary.length) return fromSecondary;
  return normalizeTags(post?.tags);
}

function renderOgHtml(opts: { title: string; description: string; image: string; url: string; publishedAt?: string; imageAlt?: string; tags?: string[] }): string {
  const title = escapeHtml(opts.title);
  const description = escapeHtml(opts.description);
  const image = escapeHtml(opts.image);
  const url = escapeHtml(opts.url);
  const imageAlt = escapeHtml(opts.imageAlt || opts.title);
  const imageType = opts.image.toLowerCase().endsWith(".png") ? "image/png" : "image/jpeg";
  const tags = opts.tags || [];

  const jsonLd: Record<string, unknown> = {
    "@context": "https://schema.org",
    "@type": "NewsArticle",
    headline: opts.title,
    description: opts.description,
    image: [opts.image],
    mainEntityOfPage: { "@type": "WebPage", "@id": opts.url },
    publisher: {
      "@type": "Organization",
      name: "MindWriter",
      logo: { "@type": "ImageObject", url: DEFAULT_IMAGE },
    },
  };
  if (opts.publishedAt) {
    jsonLd.datePublished = opts.publishedAt;
    jsonLd.dateModified = opts.publishedAt;
  }
  if (tags.length) {
    jsonLd.keywords = tags.join(", ");
  }
  // JSON.stringify output is embedded directly inside a <script> tag, so
  // any literal "</script>" sequence in the data must be broken up —
  // otherwise it would prematurely close the script tag. None of our
  // current fields can realistically contain that, but this guards against
  // it defensively since the data ultimately originates from AI-generated
  // and user-edited content.
  const jsonLdString = JSON.stringify(jsonLd).replace(/<\/script/gi, "<\\/script");

  return `<!doctype html>
<html lang="te">
<head>
<meta charset="UTF-8" />
<title>${title}</title>
<meta name="description" content="${description}" />
<link rel="canonical" href="${url}" />
<meta property="og:title" content="${title}" />
<meta property="og:description" content="${description}" />
<meta property="og:image" content="${image}" />
<meta property="og:image:width" content="1200" />
<meta property="og:image:height" content="630" />
<meta property="og:image:alt" content="${imageAlt}" />
<meta property="og:image:type" content="${imageType}" />
<meta property="og:url" content="${url}" />
<meta property="og:type" content="article" />
<meta property="og:site_name" content="MindWriter" />
<meta property="og:locale" content="te_IN" />
${opts.publishedAt ? `<meta property="article:published_time" content="${escapeHtml(opts.publishedAt)}" />\n` : ""}${tags.length ? `<meta name="keywords" content="${escapeHtml(tags.join(", "))}" />\n${tags.map((t) => `<meta property="article:tag" content="${escapeHtml(t)}" />`).join("\n")}\n` : ""}<meta name="twitter:card" content="summary_large_image" />
<meta name="twitter:site" content="@MindWriterBlog" />
<meta name="twitter:creator" content="@MindWriterBlog" />
<meta name="twitter:title" content="${title}" />
<meta name="twitter:description" content="${description}" />
<meta name="twitter:image" content="${image}" />
<meta name="twitter:image:alt" content="${imageAlt}" />
<script type="application/ld+json">${jsonLdString}</script>
</head>
<body>
<h1>${title}</h1>
<p>${description}</p>
</body>
</html>`;
}

/**
 * Looks up an article by slug across the same sources by-slug.ts uses (local
 * KV auto-articles cache, KV slug-cache, then live Sanity query), returning
 * a minimal shape with just what's needed for OG tags. Duplicating a slice
 * of by-slug.ts's lookup logic here rather than importing its handler,
 * since that route returns a full JSON API response shape, not the
 * title/excerpt/image trio this route needs.
 */
async function findArticleForOg(env: Env, slug: string): Promise<{ title: string; excerpt: string; image: string; imageAlt?: string; publishedAt?: string; tags?: string[] } | null> {
  // Live Sanity data is checked FIRST and is authoritative whenever it's
  // available — the local KV drafts-queue match below has no expiration
  // and can go stale indefinitely (e.g. if an article was auto-published
  // but its queue entry wasn't cleaned up, or its image was fixed later
  // in the editor), so it must never take priority over the actual
  // published state. It's kept only as a fallback for the narrow window
  // right after publish before this read hits a fresh Sanity read, or if
  // the Sanity query itself fails.
  const sanityCtx = await resolveSanityContext(env, {});
  if (sanityCtx.projectId) {
    try {
      const readClient = getSanityReadClient(sanityCtx.projectId, sanityCtx.dataset);
      const query = `*[_type == "post" && (slug.current == $slug || _id == $slug) && !(_id in path("drafts.**")) && approved != false && ${HAS_BODY_FILTER}][0] {
        ...,
        "slug": slug.current,
        "query_mainImage": mainImage.asset->url,
        "query_image": image.asset->url
      }`;
      const post = await readClient.fetch(query, { slug });
      if (post) {
        const image = resolveImageForPost(post, sanityCtx.projectId, sanityCtx.dataset) || DEFAULT_IMAGE;
        const result = { title: post.title, excerpt: post.excerpt || "", image, imageAlt: post.imageAlt, publishedAt: post.publishedAt, tags: extractTags(post) };
        // Cache this lookup the same way by-slug.ts does, so repeated bot hits
        // (WhatsApp re-fetches previews surprisingly often) don't re-query Sanity.
        await setCachedSlugArticle(env, slug, { ...post, image });
        return result;
      }
    } catch (err: any) {
      console.error("[OG Bot] Live Sanity lookup failed, falling back to local/cache:", err.message || err);
    }
  }

  const autoArticles = await getAutoArticles(env);
  const localMatch = autoArticles.find((a) => {
    const pSlug = (a.slug as any)?.current || a.slug;
    const pId = a._id || a.id;
    return pSlug === slug || pId === slug;
  });
  if (localMatch) {
    return {
      title: localMatch.title,
      excerpt: localMatch.excerpt || "",
      image: localMatch.image || DEFAULT_IMAGE,
      imageAlt: (localMatch as any).imageAlt,
      publishedAt: localMatch.publishedAt,
      tags: extractTags(localMatch),
    };
  }

  const cached = await getCachedSlugArticle(env, slug);
  if (cached) {
    return {
      title: cached.title,
      excerpt: cached.excerpt || "",
      image: cached.image || DEFAULT_IMAGE,
      imageAlt: (cached as any).imageAlt,
      publishedAt: cached.publishedAt,
      tags: extractTags(cached),
    };
  }

  return null;
}

// Catch-all GET route, mounted at the bare root in index.ts. Since Pages'
// _redirects file can only route by path (not by User-Agent), ALL traffic
// to article-slug-shaped paths — both bots and real browsers — passes
// through this Worker. The Worker decides what to serve:
//   - Known link-preview bots get pre-rendered OG-tagged HTML (this is the
//     entire point of this route).
//   - Everyone else (real browsers) gets the SPA's index.html, fetched
//     from Pages and passed through transparently, so the normal
//     client-side app loads exactly as it would have without this route
//     in the path at all.
// If the slug doesn't match any article, this also falls through to the
// Pages index.html — a real article-not-found state is something the SPA
// itself should handle (it already has logic for showing fallback
// content when a slug doesn't match), not something this routing layer
// should special-case.
const PAGES_ORIGIN = "https://mindwriter.in";

ogBot.get("*", async (c, next) => {
  const userAgent = c.req.header("User-Agent") || "";
  const path = c.req.path;

  // Static assets and known API/sitemap paths never need bot-handling or
  // SPA passthrough here — they're served directly by Pages already via
  // its own static-asset handling, or by the more specific routes mounted
  // earlier in this Worker. Skip this handler entirely for those.
  if (path === "/" || path.includes(".") || path.startsWith("/api/") || path === "/sitemap.xml" || path === "/news-sitemap.xml") {
    return next();
  }

  const slug = path.replace(/^\//, "");
  if (!slug) {
    return next();
  }

  if (isKnownBot(userAgent)) {
    const article = await findArticleForOg(c.env, slug);
    if (article) {
      const html = renderOgHtml({
        title: article.title || "MindWriter",
        description: toPlainDescription(article.excerpt),
        image: article.image || DEFAULT_IMAGE,
        imageAlt: article.imageAlt,
        url: `${SITE_ORIGIN}/${slug}`,
        publishedAt: article.publishedAt,
        tags: article.tags,
      });
      return c.html(html);
    }
    // Bot hit a slug with no matching article — fall through to the
    // normal SPA passthrough below rather than serving nothing.
  }

  // Regular browser (or a bot with no article match): pass the SPA's
  // index.html through unchanged. This keeps the address bar showing
  // mindwriter.in/<slug> while still serving the real app.
  try {
    const pagesResponse = await fetch(`${PAGES_ORIGIN}/index.html`, {
      headers: { "User-Agent": userAgent },
    });
    if (!pagesResponse.ok) {
      return next();
    }
    const html = await pagesResponse.text();
    return c.html(html);
  } catch (err: any) {
    console.error(`[OG Bot] Failed to fetch SPA index.html for passthrough on slug "${slug}":`, err.message || err);
    return next();
  }
});

export default ogBot;

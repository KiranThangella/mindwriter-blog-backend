// src/routes/posts.ts
//
// GET /api/posts/list and /api/posts/categories
//
// WHY THIS ROUTE EXISTS:
// The frontend used to call Sanity's CDN directly from the visitor's
// browser (@sanity/client in src/sanity/client.ts), running a `...`
// (all-fields) GROQ query plus ~20 duplicate image-dereference
// projections, on every single page load. PageSpeed's network trace
// showed this chaining into 5 sequential requests taking up to 19s
// (the SDK's internal retry/backoff firing before any client-side
// timeout could stop it) — during which the UI fell back to the
// hardcoded placeholder content in src/data.ts (Unsplash stock photos),
// which is what PageSpeed was actually scoring.
//
// Fix: move the Sanity query server-side, trim it to only the fields the
// listing UI needs (no full body, one coalesced image field instead of
// 20), and cache the result in KV with stale-while-revalidate — the
// worker always has *something* to serve instantly, and only refetches
// from Sanity in the background when the cache is stale.
//
// The frontend now does a plain `fetch()` to this route (see
// fetchLivePosts()/fetchLiveCategories() in the frontend's
// src/sanity/client.ts) instead of using @sanity/client in the browser.

import { Hono } from "hono";
import type { Env } from "../types";
import { getSanityReadClient } from "../services/sanity";
import { HAS_BODY_FILTER } from "../lib/groq-filters";
import {
  getCachedPostsList,
  setCachedPostsList,
  getCachedCategoriesList,
  setCachedCategoriesList,
  getCachedPostCount,
  setCachedPostCount,
} from "../lib/kv-store";

const posts = new Hono<{ Bindings: Env }>();

// How long a cached list is considered "fresh enough" to serve without
// even trying Sanity again. Below this age we skip the network entirely.
// 20 minutes, not 3 — every time this window expires, /list does a live
// Sanity fetch + reshapes every post (image-field resolution, tags, etc)
// synchronously in one request. On Cloudflare Workers' Free plan (10ms CPU
// time per request, not adjustable), that reshape work was intermittently
// tripping "Exceeded CPU Time Limits" and surfacing as a 503 with no
// CORS headers (since Cloudflare's own runtime returns that, bypassing our
// app entirely — see the 145 CPU-limit errors in Workers Metrics that led
// here). A longer window means far fewer cold-refresh spikes; the tradeoff
// is admin/reader-facing lists can be up to ~20 min stale after a publish,
// which is an acceptable trade for not 503-ing intermittently. The real
// fix is upgrading to the Workers Paid plan (30s CPU limit) — this just
// reduces how often the free tier's tight limit gets tested in the meantime.
const FRESH_MS = 20 * 60 * 1000;

// Hard cap on how long we'll ever wait on Sanity before giving up and
// serving stale/empty instead of hanging the request. Uses a real
// AbortController (not just a Promise.race) so the underlying fetch is
// actually cancelled instead of continuing to retry in the background.
// This only ever blocks a request when the cache is stale/missing (the
// common case is an instant cache hit, see FRESH_MS above) — if this
// timeout fires, the existing stale-while-revalidate fallback just serves
// whatever's cached and quietly retries on the next request, so a slightly
// higher value here trades a little worst-case latency for a much better
// chance of the (now up to 300-document) query actually completing.
const SANITY_FETCH_TIMEOUT_MS = 8000;

function withTimeout<T>(fn: (signal: AbortSignal) => Promise<T>, ms: number): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  return fn(controller.signal).finally(() => clearTimeout(timer));
}

// Full-fidelity query: back to `...` (all fields) plus the pre-resolved
// `query_*` dereferences. This is heavier than the previous trimmed
// version, but that's now fine — it only runs when the KV cache is stale
// (every few minutes, in the background), never in a visitor's request
// path. The site's content was migrated from WordPress into Sanity with
// wildly inconsistent field names for the "feature image" of a post
// (mainImage, featured_media, wp_featured_media, cover_image, hero,
// banner, ... ~20 variants), so a narrow coalesce() silently drops the
// image for most posts. shapePost() below ports the same tiered
// resolution the frontend used to do in the browser.
const POSTS_QUERY = `*[_type == "post" && !(_id in path("drafts.**")) && ${HAS_BODY_FILTER}] | order(publishedAt desc, _createdAt desc) [0...300] {
  ...,
  "slug": slug.current,
  "readTime": coalesce(readTime, "5 min read"),
  "category": coalesce(categories[0]->title, category->title, category, "AI News"),
  "query_mainImage": mainImage.asset->url,
  "query_image": image.asset->url,
  "query_featuredImage": featuredImage.asset->url,
  "query_featured_image": featured_image.asset->url,
  "query_featured_media": featured_media.asset->url,
  "query_featured_media_fallback": featured_media->url,
  "query_wp_featured_media": wp_featured_media.asset->url,
  "query_wp_custom_image": wp_custom_image.asset->url,
  "query_postImage": postImage.asset->url,
  "query_photo": photo.asset->url,
  "query_picture": picture.asset->url,
  "query_media": media.asset->url,
  "query_thumbnailImage": thumbnailImage.asset->url,
  "query_thumbnail_image": thumbnail_image.asset->url,
  "query_main_image": main_image.asset->url,
  "query_featureImage": featureImage.asset->url,
  "query_feature_image": feature_image.asset->url,
  "query_coverImage": coverImage.asset->url,
  "query_cover_image": cover_image.asset->url,
  "query_cover": cover.asset->url,
  "query_thumbnail": thumbnail.asset->url,
  "query_banner": banner.asset->url,
  "query_hero": hero.asset->url
}`;

// NOTE on "count": originally `count(*[_type == "post" && references(^._id)])`,
// which only counts posts where `category` is stored as an actual Sanity
// reference to this category document. In practice POSTS_QUERY above (see
// its "category" field) has to coalesce across THREE different shapes the
// data actually exists in — a `categories[]` reference array, a single
// `category->` reference, or a plain string — because posts were migrated/
// authored inconsistently over time. Most posts turned out to be the plain-
// string form, so `references()` matched almost nothing and every category
// card showed "0 Articles" on the homepage despite clicking into the
// category correctly showing its (string-matched) articles client-side.
// Counting by resolved title instead mirrors that same coalesce logic, so
// the badge and the actual filtered list always agree.
// NOTE on casing: post.category comes from several different sources with
// inconsistent case — auto-generated articles store the literal string
// "AI NEWS" (see news-engine.ts), shapePost() uppercases category again
// for display elsewhere, and posts authored through the admin editor may
// have whatever case was typed at the time — while a category document's
// `title` in Sanity Studio is usually typed in natural Title Case (e.g.
// "AI News"). An exact `==` comparison between those silently counted 0
// for nearly every category even though the underlying coalesce-by-title
// logic was otherwise correct, which is why every card showed "0
// Articles" despite clicking into the category correctly showing posts.
// Comparing lower(...) on both sides makes the count immune to case.
const CATEGORIES_QUERY = `*[_type == "category"] {
  _id,
  title,
  "slug": slug.current,
  description,
  icon,
  "count": count(*[_type == "post" && !(_id in path("drafts.**")) && ${HAS_BODY_FILTER} && approved != false && lower(coalesce(categories[0]->title, category->title, category, "AI News")) == lower(^.title)])
}`;

function parseAssetRef(ref: string, projectId: string, dataset: string): string {
  try {
    const parts = ref.split("-");
    if (parts.length >= 3) {
      const extension = parts[parts.length - 1];
      const dimensions = parts[parts.length - 2];
      const startIndex = parts[0] === "image" ? 1 : 0;
      const id = parts.slice(startIndex, parts.length - 2).join("-");
      if (id && dimensions && extension) {
        return `https://cdn.sanity.io/images/${projectId}/${dataset}/${id}-${dimensions}.${extension}`;
      }
    }
  } catch {
    // ignore malformed refs
  }
  return "";
}

function looksLikeImageUrl(val: string): boolean {
  return (
    val.startsWith("http://") ||
    val.startsWith("https://") ||
    val.startsWith("/") ||
    val.startsWith("wp-content") ||
    val.startsWith("uploads") ||
    val.startsWith("data:image")
  );
}

function getCleanCaption(val: any): string {
  if (!val) return "";
  if (typeof val === "string") return val.trim();
  if (Array.isArray(val)) {
    return val
      .map((item: any) => {
        if (!item) return "";
        if (typeof item === "string") return item;
        if (item.children && Array.isArray(item.children)) {
          return item.children.map((child: any) => child?.text || "").join("");
        }
        if (typeof item.text === "string") return item.text;
        return "";
      })
      .join(" ")
      .trim();
  }
  if (typeof val === "object") {
    if (val.children && Array.isArray(val.children)) {
      return val.children.map((child: any) => child?.text || "").join("").trim();
    }
    const possibleKeys = ["text", "caption", "alt", "title", "description", "attribution", "credit"];
    for (const key of possibleKeys) {
      if (typeof val[key] === "string" && val[key].trim()) return val[key].trim();
    }
  }
  return "";
}

// Same fields the browser used to try, in the same priority order — a post
// might store its feature image under any one of these depending on when/
// how it was migrated from WordPress.
const SERVER_RESOLVED_KEYS = [
  "query_mainImage", "query_image", "query_featuredImage", "query_featured_image",
  "query_featured_media", "query_featured_media_fallback", "query_wp_featured_media",
  "query_wp_custom_image", "query_postImage", "query_photo", "query_picture", "query_media",
  "query_thumbnailImage", "query_thumbnail_image", "query_main_image", "query_featureImage",
  "query_feature_image", "query_coverImage", "query_cover_image", "query_cover",
  "query_thumbnail", "query_banner", "query_hero",
];

const PRIORITIZED_IMAGE_KEYS = [
  "mainImage", "image", "featuredImage", "featured_image", "featured_media", "wp_featured_media",
  "featureImage", "feature_image", "featured", "coverImage", "cover_image", "cover", "thumbnail",
  "thumbnailImage", "thumbnail_image", "banner", "bannerImage", "banner_image", "heroImage",
  "hero_image", "hero", "ogImage", "og_image", "metaImage", "postImage", "photo", "picture",
  "illustration", "media",
];

const CAPTION_KEYS = ["caption", "imageCaption", "featuredImageCaption", "coverImageCaption", "credit", "attribution", "alt"];

function resolveImage(post: any, projectId: string, dataset: string): string {
  const tryResolve = (val: any): string => {
    if (!val) return "";
    if (typeof val === "string") {
      const trimmed = val.trim();
      if (looksLikeImageUrl(trimmed)) return trimmed;
      if (trimmed.includes("-")) {
        const parsed = parseAssetRef(trimmed, projectId, dataset);
        if (parsed) return parsed;
      }
      return "";
    }
    if (typeof val === "object") {
      if (typeof val.url === "string" && looksLikeImageUrl(val.url.trim())) return val.url.trim();
      if (val.asset) {
        if (typeof val.asset.url === "string" && looksLikeImageUrl(val.asset.url.trim())) return val.asset.url.trim();
        const assetRef = val.asset._ref || val.asset._id || val.asset;
        if (typeof assetRef === "string") {
          const parsed = parseAssetRef(assetRef, projectId, dataset);
          if (parsed) return parsed;
        }
      }
      const directRef = val._ref || val._id;
      if (typeof directRef === "string") {
        const parsed = parseAssetRef(directRef, projectId, dataset);
        if (parsed) return parsed;
      }
    }
    return "";
  };

  // TIER 0: pre-resolved `query_*` dereferences from GROQ
  for (const key of SERVER_RESOLVED_KEYS) {
    const val = post[key];
    if (typeof val === "string" && val.trim() && looksLikeImageUrl(val.trim())) return val.trim();
  }

  // TIER 1: known field names, raw value
  for (const key of PRIORITIZED_IMAGE_KEYS) {
    if (post[key]) {
      const res = tryResolve(post[key]);
      if (res) return res;
    }
  }

  // TIER 2/3 (combined into one pass): any field whose *name* looks
  // image-related, or failing that, any string field whose *value* looks
  // like an image URL. Single Object.keys() pass instead of two separate
  // ones — this runs only for the handful of posts that don't match a
  // known field name above, and only on the (now capped-to-300) query
  // result, to stay well under the Workers CPU-time budget.
  const keys = Object.keys(post);
  const nameMatchTokens = ["image", "img", "photo", "pic", "cover", "thumb", "banner", "hero", "media"];
  const valueMatchTokens = [".png", ".jpg", ".jpeg", ".webp", ".avif", ".gif", "wp-content", "uploads", "sanity"];
  let valueFallback = "";
  for (const key of keys) {
    const lower = key.toLowerCase();
    if (nameMatchTokens.some((t) => lower.includes(t))) {
      const res = tryResolve(post[key]);
      if (res) return res;
    }
    if (!valueFallback) {
      const val = post[key];
      if (typeof val === "string" && val.trim() && looksLikeImageUrl(val.trim())) {
        const lowerVal = val.trim().toLowerCase();
        if (valueMatchTokens.some((t) => lowerVal.includes(t))) valueFallback = val.trim();
      }
    }
  }
  if (valueFallback) return valueFallback;

  return "";
}

function resolveCaption(post: any): string {
  for (const key of CAPTION_KEYS) {
    if (post[key]) {
      const resolved = getCleanCaption(post[key]);
      if (resolved) return resolved;
    }
  }
  const imageObjects = [
    post.mainImage, post.image, post.featuredImage, post.featured_image, post.featured_media,
    post.wp_featured_media, post.wp_custom_image, post.featureImage, post.feature_image,
    post.main_image, post.coverImage, post.cover, post.thumbnail,
  ];
  for (const imgObj of imageObjects) {
    if (imgObj) {
      const resolved = getCleanCaption(imgObj);
      if (resolved) return resolved;
    }
  }
  return "";
}

function shapePost(post: any, projectId: string, dataset: string) {
  const resolved = resolveImage(post, projectId, dataset);
  const image = resolved || "https://images.unsplash.com/photo-1620712943543-bcc4688e7485?auto=format&fit=crop&q=80&w=800";

  // The GROQ query pulls in a batch of query_* temp fields purely to feed
  // resolveImage()'s tiered fallback matching (see the big comment above
  // POSTS_QUERY) — they're not meant to leave this function. Strip them so
  // the ...post spread below doesn't leak ~20 unused fields into every
  // post in the response.
  const { ...rest } = post;
  for (const key of Object.keys(rest)) {
    if (key.startsWith("query_")) delete rest[key];
  }

  return {
    // Spread every real field Sanity returned FIRST — keyword, metaTitle,
    // metaDescription, metaTags, secondaryKeywords, imageAlt, authorName,
    // authorBio, approved, localOnly, and anything else on the document
    // all pass through automatically now, including any future field
    // added later with no code change needed here. Only the fields below
    // that genuinely need computing/reshaping override the raw value.
    ...rest,
    id: post._id,
    _id: post._id,
    title: post.title,
    slug: post.slug,
    excerpt: post.excerpt || (Array.isArray(post.body || post.content) ? "Open this article to read full details from your Sanity publication." : ""),
    category: typeof post.category === "string" ? post.category.toUpperCase() : "AI NEWS",
    date: post.publishedAt
      ? new Date(post.publishedAt).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })
      : "Recent",
    publishedAt: post.publishedAt,
    readTime: post.readTime,
    // Sanity-hosted images get a right-sized, modern-format request;
    // anything else (Unsplash fallback, WP-hosted URL, etc.) is passed
    // through as-is.
    image: image.includes("cdn.sanity.io") ? `${image}?w=800&auto=format` : image,
    caption: resolveCaption(post),
    body: post.body || post.content || null,
  };
}

async function fetchPostsFromSanity(env: Env, signal: AbortSignal) {
  const projectId = env.VITE_SANITY_PROJECT_ID;
  const dataset = env.VITE_SANITY_DATASET || "production";
  const client = getSanityReadClient(projectId, dataset);
  const raw = await client.fetch(POSTS_QUERY, {}, { signal } as any);
  return (raw || []).map((post: any) => shapePost(post, projectId, dataset));
}

async function fetchCategoriesFromSanity(env: Env, signal: AbortSignal) {
  const client = getSanityReadClient(env.VITE_SANITY_PROJECT_ID, env.VITE_SANITY_DATASET);
  const raw = await client.fetch(CATEGORIES_QUERY, {}, { signal } as any);
  return (raw || []).map((cat: any) => ({
    name: cat.title,
    count: cat.count || 0,
    icon: cat.icon || "Brain",
  }));
}

// Max items returned in a single /list response, regardless of what a
// caller requests via ?pageSize= — keeps individual responses small and
// fast even as POSTS_QUERY's underlying cap grows over time.
const MAX_PAGE_SIZE = 40;
const DEFAULT_PAGE_SIZE = 40;

/**
 * Slices a full posts array down to one page, and reports whether more
 * pages exist. Pagination happens here — in-memory, after the KV read —
 * not in the Sanity query itself, so a single query/cache-refresh still
 * covers the whole list (up to POSTS_QUERY's cap) and paging through it is
 * just cheap array slicing, no extra Sanity calls.
 *
 * approvedParam ("true"/"false"/undefined) filters by the post's approved
 * status BEFORE slicing — backs the admin Library's Edited/Not-Edited tabs.
 * Filtering before pagination (not after) matters: otherwise "hasMore"
 * and page boundaries would be computed against the wrong (unfiltered) set.
 */
function paginate(items: any[], pageParam: string | undefined, pageSizeParam: string | undefined, approvedParam?: string) {
  // Default (no approvedParam) behaves the same as "true" — this is what
  // keeps auto-published-but-not-yet-reviewed articles (approved:false)
  // off the public homepage/category pages, which never pass this param
  // explicitly. Only an explicit "false" (the admin Library's "Not
  // Edited" tab) reveals them. Legacy articles from before this field
  // existed have approved === undefined, which correctly still counts as
  // visible/approved here — nothing already-published silently vanishes.
  let filtered = items;
  if (approvedParam === "false") {
    filtered = items.filter((p: any) => p.approved === false);
  } else {
    filtered = items.filter((p: any) => p.approved !== false);
  }
  const page = Math.max(1, parseInt(pageParam || "1", 10) || 1);
  const pageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, parseInt(pageSizeParam || "", 10) || DEFAULT_PAGE_SIZE));
  const start = (page - 1) * pageSize;
  const pageItems = filtered.slice(start, start + pageSize);
  return {
    pageItems,
    page,
    pageSize,
    total: filtered.length,
    hasMore: start + pageItems.length < filtered.length,
  };
}

posts.get("/list", async (c) => {
  try {
    const pageParam = c.req.query("page");
    const pageSizeParam = c.req.query("pageSize");
    const approvedParam = c.req.query("approved");
    const cached = await getCachedPostsList(c.env);
    const isFresh = !!cached && Date.now() - cached.savedAt < FRESH_MS;

    if (isFresh) {
      const { pageItems, page, pageSize, total, hasMore } = paginate(cached!.items, pageParam, pageSizeParam, approvedParam);
      return c.json({ success: true, posts: pageItems, page, pageSize, total, hasMore, stale: false }, 200, {
        "Cache-Control": "no-store",
      });
    }

    // Stale or missing: try a live fetch, bounded by a real AbortController
    // timeout so a slow/unreachable Sanity CDN can never hang this request.
    try {
      const fresh = await withTimeout((signal) => fetchPostsFromSanity(c.env, signal), SANITY_FETCH_TIMEOUT_MS);
      if (fresh.length > 0) {
        c.executionCtx.waitUntil(setCachedPostsList(c.env, fresh).catch((e) => console.error("posts/list: KV write failed:", e)));
        const { pageItems, page, pageSize, total, hasMore } = paginate(fresh, pageParam, pageSizeParam, approvedParam);
        return c.json({ success: true, posts: pageItems, page, pageSize, total, hasMore, stale: false }, 200, {
          "Cache-Control": "no-store",
        });
      }
    } catch (err) {
      console.error("posts/list: live Sanity fetch failed, falling back to cache:", err);
    }

    // Live fetch failed or returned empty — serve whatever we have cached
    // (even if stale) rather than an empty list. Only a genuinely empty KV
    // (first ever request, nothing published yet) returns [].
    if (cached) {
      const { pageItems, page, pageSize, total, hasMore } = paginate(cached.items, pageParam, pageSizeParam, approvedParam);
      return c.json({ success: true, posts: pageItems, page, pageSize, total, hasMore, stale: true }, 200, {
        "Cache-Control": "no-store",
      });
    }
    return c.json({ success: true, posts: [], page: 1, pageSize: DEFAULT_PAGE_SIZE, total: 0, hasMore: false, stale: true }, 200, { "Cache-Control": "no-store" });
  } catch (err) {
    // Absolute last resort: something unexpected blew up above (a KV outage,
    // a bug in shapePost, etc). Whatever it is, still return valid JSON
    // through Hono's normal response path so the global CORS middleware
    // gets to attach its headers — letting this throw un-caught would skip
    // that middleware entirely and produce exactly the "No
    // Access-Control-Allow-Origin header" error seen in the browser.
    console.error("posts/list: unhandled error, returning empty list:", err);
    return c.json({ success: true, posts: [], page: 1, pageSize: DEFAULT_PAGE_SIZE, total: 0, hasMore: false, stale: true }, 200, { "Cache-Control": "no-store" });
  }
});

const POST_COUNT_QUERY = `count(*[_type == "post" && !(_id in path("drafts.**")) && ${HAS_BODY_FILTER}])`;
const COUNT_FRESH_MS = 20 * 60 * 1000; // matches FRESH_MS

posts.get("/count", async (c) => {
  try {
    const cached = await getCachedPostCount(c.env);
    if (cached && Date.now() - cached.savedAt < COUNT_FRESH_MS) {
      return c.json({ success: true, total: cached.total }, 200, { "Cache-Control": "no-store" });
    }
    try {
      const projectId = c.env.VITE_SANITY_PROJECT_ID;
      const dataset = c.env.VITE_SANITY_DATASET || "production";
      const client = getSanityReadClient(projectId, dataset);
      const total = await withTimeout((signal) => client.fetch(POST_COUNT_QUERY, {}, { signal } as any), SANITY_FETCH_TIMEOUT_MS);
      if (typeof total === "number") {
        c.executionCtx.waitUntil(setCachedPostCount(c.env, total).catch((e) => console.error("posts/count: KV write failed:", e)));
        return c.json({ success: true, total }, 200, { "Cache-Control": "no-store" });
      }
    } catch (err) {
      console.error("posts/count: live Sanity count failed, falling back to cache:", err);
    }
    if (cached) {
      return c.json({ success: true, total: cached.total }, 200, { "Cache-Control": "no-store" });
    }
    return c.json({ success: true, total: 0 }, 200, { "Cache-Control": "no-store" });
  } catch (err) {
    console.error("posts/count: unhandled error:", err);
    return c.json({ success: true, total: 0 }, 200, { "Cache-Control": "no-store" });
  }
});

posts.get("/categories", async (c) => {
  try {
    const cached = await getCachedCategoriesList(c.env);
    const isFresh = !!cached && Date.now() - cached.savedAt < FRESH_MS;

    if (isFresh) {
      return c.json({ success: true, categories: cached!.items }, 200, {
        "Cache-Control": "no-store",
      });
    }

    try {
      const fresh = await withTimeout((signal) => fetchCategoriesFromSanity(c.env, signal), SANITY_FETCH_TIMEOUT_MS);
      if (fresh.length > 0) {
        c.executionCtx.waitUntil(setCachedCategoriesList(c.env, fresh).catch((e) => console.error("posts/categories: KV write failed:", e)));
        return c.json({ success: true, categories: fresh }, 200, {
          "Cache-Control": "no-store",
        });
      }
    } catch (err) {
      console.error("posts/categories: live Sanity fetch failed, falling back to cache:", err);
    }

    if (cached) {
      return c.json({ success: true, categories: cached.items }, 200, {
        "Cache-Control": "no-store",
      });
    }
    return c.json({ success: true, categories: [] }, 200, { "Cache-Control": "no-store" });
  } catch (err) {
    console.error("posts/categories: unhandled error, returning empty list:", err);
    return c.json({ success: true, categories: [] }, 200, { "Cache-Control": "no-store" });
  }
});

export default posts;

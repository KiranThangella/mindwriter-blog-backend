// src/routes/articles.ts
//
// Part 1 of the /api/articles route group: read-oriented and CRUD routes.
//   - GET  /auto              (cached auto-news articles)
//   - GET  /by-slug/:slug     (local cache -> KV slug-cache -> live Sanity query)
//   - POST /delete            (blacklist + purge from KV cache + Sanity)
//
// AI-generation routes (analyze, summarize, enhance, internal-link,
// generate, generate-news-batch) live in articles-ai.ts to keep this file
// focused and reviewable.

import { Hono } from "hono";
import type { Env } from "../types";
import {
  getAutoArticles,
  saveAutoArticles,
  removeAutoArticle,
  addDeletedPosts,
  getCachedSlugArticle,
  setCachedSlugArticle,
  resolveSanityContext,
} from "../lib/kv-store";
import { getSanityReadClient, getSanityClient, resolveImageForPost, getCleanCaptionServer } from "../services/sanity";
import { safeInjectTocAnchors } from "../lib/toc";
import { adminAuth } from "../middleware/admin-auth";
import { HAS_BODY_FILTER } from "../lib/groq-filters";

const articles = new Hono<{ Bindings: Env }>();

// ---------------------------------------------------------------------------
// GET /api/articles/auto
// ---------------------------------------------------------------------------
articles.get("/auto", adminAuth, async (c) => {
  try {
    const cached = await getAutoArticles(c.env);
    return c.json({ success: true, articles: cached });
  } catch (err: any) {
    console.error("Critical error in [GET] /api/articles/auto route handler:", err);
    return c.json(
      {
        success: false,
        error: "Internal server error occurred",
        message: err.message || String(err),
      },
      500
    );
  }
});

// ---------------------------------------------------------------------------
// DELETE /api/articles/auto/:slug
//
// Removes one draft from the KV auto-articles cache. Called by the admin
// Drafts tab right after a draft is successfully published to Sanity, so it
// stops appearing as "pending" (it now lives in Sanity as the real post).
// ---------------------------------------------------------------------------
articles.delete("/auto/:slug", adminAuth, async (c) => {
  try {
    const slug = c.req.param("slug") || "";
    await removeAutoArticle(c.env, slug);
    return c.json({ success: true });
  } catch (err: any) {
    console.error("Error removing auto-article draft:", err);
    return c.json({ success: false, error: err.message || String(err) }, 500);
  }
});

// ---------------------------------------------------------------------------
// GET /api/articles/by-slug/:slug
// ---------------------------------------------------------------------------
articles.get("/by-slug/:slug", async (c) => {
  const slug = c.req.param("slug");

  // 1. Try local auto-news cache first.
  const autoArticles = await getAutoArticles(c.env);
  const localArticle = autoArticles.find((a) => {
    const pSlug = (a.slug as any)?.current || a.slug;
    const pId = a._id || a.id;
    return pSlug === slug || pId === slug;
  });

  if (localArticle) {
    console.log(`[by-slug] Found article "${slug}" in local auto-articles cache.`);
    return c.json({ success: true, article: localArticle });
  }

  // 2. Try KV slug-cache (replaces the in-memory Map + manual TTL check;
  //    KV's expirationTtl already enforces the 5-minute window).
  const cachedEntry = await getCachedSlugArticle(c.env, slug);
  if (cachedEntry) {
    console.log(`[by-slug] Serving Sanity article "${slug}" from KV cache.`);
    return c.json({ success: true, article: cachedEntry });
  }

  // 3. Fallback to querying Sanity directly.
  const sanityCtx = await resolveSanityContext(c.env, {});
  if (!sanityCtx.projectId) {
    return c.json({ success: false, error: "Article not found (Sanity not configured)" }, 404);
  }

  try {
    console.log(`[by-slug] Querying Sanity directly for slug: "${slug}"...`);
    const readClient = getSanityReadClient(sanityCtx.projectId, sanityCtx.dataset);

    const query = `*[_type == "post" && (slug.current == $slug || _id == $slug) && !(_id in path("drafts.**")) && approved != false && ${HAS_BODY_FILTER}][0] {
      ...,
      "slug": slug.current,
      "readTime": coalesce(readTime, "5 min read"),
      "category": coalesce(categories[0]->title, category->title, category, "AI News"),
      "query_mainImage": mainImage.asset->url,
      "query_image": image.asset->url,
      "query_featuredImage": featuredImage.asset->url,
      "query_featured_image": featured_image.asset->url,
      "query_featured_media": featured_media.asset->url,
      "query_wp_featured_media": wp_featured_media.asset->url,
      "query_postImage": postImage.asset->url,
      "query_photo": photo.asset->url
    }`;

    const post = await readClient.fetch(query, { slug });
    if (!post) {
      console.log(`[by-slug] Article with slug "${slug}" not found in Sanity.`);
      return c.json({ success: false, error: "Article not found" }, 404);
    }

    let mainImageCaption = "";
    const captionKeys = ["caption", "imageCaption", "featuredImageCaption", "alt"];
    for (const cKey of captionKeys) {
      if (post[cKey]) {
        mainImageCaption = getCleanCaptionServer(post[cKey]);
        if (mainImageCaption) break;
      }
    }

    const rawBody = post.body || post.content;
    let bodyWithToc = rawBody;
    let toc: { id: string; text: string; level: 2 | 3 }[] = [];
    // TOC injection only applies to raw HTML strings. Sanity Portable Text
    // (an array of block objects) is rendered by the frontend's own
    // block-renderer, so we leave it untouched here and let the frontend
    // build its own TOC from block types if needed.
    if (typeof rawBody === "string") {
      const result = safeInjectTocAnchors(rawBody);
      bodyWithToc = result.html;
      toc = result.toc;
    }

    const formatted: any = {
      ...post,
      id: post._id,
      title: post.title,
      slug: post.slug,
      excerpt: post.excerpt || (Array.isArray(post.body || post.content) ? "Open this article to read full details." : ""),
      category: typeof post.category === "string" ? post.category.toUpperCase() : "AI NEWS",
      date: post.publishedAt
        ? new Date(post.publishedAt).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })
        : "Recent",
      readTime: post.readTime,
      image:
        resolveImageForPost(post, sanityCtx.projectId, sanityCtx.dataset) ||
        "https://images.unsplash.com/photo-1620712943543-bcc4688e7485?auto=format&fit=crop&q=60&w=600",
      caption: mainImageCaption,
      body: bodyWithToc,
      toc,
    };

    await setCachedSlugArticle(c.env, slug, formatted);

    console.log(`[by-slug] Sanity article resolved and cached successfully for slug "${slug}".`);
    return c.json({ success: true, article: formatted });
  } catch (sanityErr: any) {
    console.error(`❌ [by-slug] Dynamic fetch error for slug "${slug}":`, sanityErr.message);
    return c.json({ success: false, error: "Internal server error querying database" }, 500);
  }
});

// ---------------------------------------------------------------------------
// POST /api/articles/delete
// ---------------------------------------------------------------------------
articles.post("/delete", adminAuth, async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const { postIds } = body || {};

    if (!postIds || !Array.isArray(postIds) || postIds.length === 0) {
      return c.json({ error: "Missing or invalid postIds array." }, 400);
    }

    console.log("[Delete Article API] Deleting posts:", postIds);

    // 1. Remove from KV auto-articles cache and add to blacklist.
    const existing = await getAutoArticles(c.env);
    const filtered = existing.filter((art) => {
      const id = String(art._id || art.id || "").trim();
      const slug = String((art.slug as any)?.current || art.slug || "").trim();
      const isMatch = postIds.includes(id) || postIds.includes(slug);
      return !isMatch;
    });
    await saveAutoArticles(c.env, filtered);
    await addDeletedPosts(c.env, postIds.map((id: any) => String(id).trim()).filter(Boolean));

    // 2. Clear from Sanity Cloud if configured.
    const sanityResults: any[] = [];
    const sanityCtx = await resolveSanityContext(c.env, body);

    if (sanityCtx.projectId && sanityCtx.token) {
      try {
        const writeClient = getSanityClient(sanityCtx, false);

        for (const id of postIds) {
          try {
            await writeClient.delete(id);

            const slugId = String(id).replace(/[^a-zA-Z0-9_-]/g, "-").toLowerCase();
            if (slugId !== id) {
              await writeClient.delete(slugId);
            }

            const query = `*[_type == "post" && (_id == $id || slug.current == $id)]`;
            const docs = await writeClient.fetch(query, { id });
            for (const doc of docs) {
              await writeClient.delete(doc._id);
            }

            console.log(`✅ [Delete Article API] Deleted ID "${id}" from Sanity.`);
            sanityResults.push({ id, status: "success" });
          } catch (sanityErr: any) {
            console.error(`❌ [Delete Article API] Failed to delete matching ID "${id}" from Sanity:`, sanityErr.message);
            sanityResults.push({ id, status: "failed", error: sanityErr.message });
          }
        }
      } catch (clientErr: any) {
        console.error("❌ [Delete Article API] Failed to establish Sanity client:", clientErr.message);
      }
    }

    return c.json({
      success: true,
      message: "Articles permanently deleted from server cache, blacklisted from future auto cycles, and purged from Sanity Cloud.",
      sanityResults,
    });
  } catch (error: any) {
    console.error("General delete article error:", error);
    return c.json({ error: error.message || String(error) }, 500);
  }
});

export default articles;

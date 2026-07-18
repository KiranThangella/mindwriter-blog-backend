// src/routes/publish.ts
//
// Port of POST /api/articles/publish-sanity from server.ts.

import { Hono } from "hono";
import type { Env, SanityContext } from "../types";
import { resolveSanityContext, invalidatePostsListCache } from "../lib/kv-store";
import { getSanityClient, htmlToBlocks } from "../services/sanity";
import { safeInjectTocAnchors } from "../lib/toc";
import { adminAuth } from "../middleware/admin-auth";
import { pingIndexNow } from "../lib/indexnow";

const publish = new Hono<{ Bindings: Env }>();
publish.use("*", adminAuth);

/**
 * Core Sanity publish/update logic, extracted out of the HTTP route so the
 * automation pipeline (src/lib/automation-pipeline.ts) can publish a draft
 * directly from the hourly cron — which has no request/adminAuth context to
 * go through the HTTP route with. Returns the created/updated Sanity
 * document. Throws on failure (callers decide how to log/report it).
 */
export async function publishPostToSanity(
  env: Env,
  sanityCtx: SanityContext,
  post: any,
  executionCtx?: { waitUntil: (promise: Promise<any>) => void }
) {
  if (!sanityCtx.projectId || !sanityCtx.token || !post) {
    throw new Error("Missing Sanity project configurations (ID or Write Token) or post data.");
  }

  const writeClient = getSanityClient(sanityCtx, false);

  console.log(`Publishing/Updating article titled "${post.title}" (ID: ${post._id || "new"}) to Sanity Project ${sanityCtx.projectId}...`);

  const rawBodyHtml = typeof post.bodyText === "string" ? post.bodyText : typeof post.body === "string" ? post.body : "";
  let finalBodyHtml = rawBodyHtml;
  let toc: { id: string; text: string; level: 2 | 3 }[] = [];
  if (rawBodyHtml) {
    const result = safeInjectTocAnchors(rawBodyHtml);
    finalBodyHtml = result.html;
    toc = result.toc;
  }

  const fallbackSlug = String(post.title || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  const resolvedSlug = (post.slug && String(post.slug).trim()) || fallbackSlug;
  if (!resolvedSlug) {
    throw new Error("A valid URL slug is required (title alone wasn't enough to derive one — it may be non-ASCII).");
  }

  const document: any = {
    _type: "post",
    title: post.title,
    slug: {
      _type: "slug",
      current: resolvedSlug,
    },
    excerpt: post.excerpt,
    publishedAt: post.publishedAt || new Date().toISOString(),
    body: post.portableTextBlocks || htmlToBlocks(finalBodyHtml || post.body || ""),
    toc,
    image: post.image || undefined,
    wp_custom_image: post.image || undefined,
    imageAlt: post.imageAlt || undefined,
    imageCaption: post.imageCaption || undefined,
    authorName: post.authorName || undefined,
    authorBio: post.authorBio || undefined,
    category: post.category || "AI NEWS",
    keyword: post.keyword || undefined,
    metaTitle: post.metaTitle || undefined,
    metaDescription: post.metaDescription || undefined,
    metaTags: post.metaTags || undefined,
    secondaryKeywords: post.secondaryKeywords || undefined,
    // Set by automation-pipeline.ts's catch-block fallback publish when a
    // pipeline run fails partway through but still has enough to save —
    // lets the Content Library show a distinct FAILED badge instead of
    // just a plain "Not Edited" for these, so they're easy to find and fix.
    generationFailed: post.generationFailed === true ? true : undefined,
    generationFailedReason: post.generationFailedReason || undefined,
    // Defaults to true because this function's only callers are: (1) the
    // HTTP route below, which sits behind adminAuth — reaching it at all
    // means a human is logged into the dashboard and hit Publish, so it's
    // a reviewed/edited article; and (2) automation-pipeline.ts, which
    // explicitly overrides this to false since it publishes with zero
    // human involvement. Editing an existing auto-published article
    // through the dashboard and hitting Publish again correctly flips it
    // to true here, same as any other manual publish.
    approved: typeof post.approved === "boolean" ? post.approved : true,
  };

  document._id = post._id || document.slug.current;

  let result: any;
  if (document._id) {
    result = await writeClient.createOrReplace(document);
  } else {
    result = await writeClient.create(document);
  }
  console.log("Document published/updated in Sanity successfully, Doc ID:", result._id);

  const invalidate = invalidatePostsListCache(env).catch((e) => console.error("Failed to invalidate posts list cache:", e));
  const publishedSlug = result?.slug?.current;
  const notifyIndexNow = publishedSlug ? pingIndexNow([`https://mindwriter.in/${publishedSlug}`]) : Promise.resolve();

  if (executionCtx) {
    executionCtx.waitUntil(invalidate);
    executionCtx.waitUntil(notifyIndexNow);
  } else {
    // No executionCtx available (e.g. called from the cron scheduled()
    // handler, which passes its own ctx separately) — await inline instead
    // of firing-and-forgetting, so these don't get silently dropped.
    await invalidate;
    await notifyIndexNow;
  }

  return result;
}

publish.post("/publish-sanity", async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const sanityCtx = await resolveSanityContext(c.env, body);
    const { post } = body || {};

    const result = await publishPostToSanity(c.env, sanityCtx, post, c.executionCtx);

    return c.json({
      success: true,
      documentId: result._id,
      post: result,
      message: post?._id
        ? "Article successfully updated in your Sanity.io Studio!"
        : "Article successfully published directly into your Sanity.io Studio!",
    });
  } catch (error: any) {
    console.error("Sanity publishing error:", error);
    return c.json({ error: `Sanity cloud publishing rejected: ${error.message || error}` }, 500);
  }
});

export default publish;

// src/lib/automation-pipeline.ts
//
// Hourly automation: picks the single OLDEST unprocessed draft out of the
// KV auto-articles queue (see src/lib/kv-store.ts) and runs it through the
// full AI Lab pipeline, one step at a time, then publishes it to Sanity and
// (if credentials are configured) posts it to Twitter/X and Facebook.
//
// Order (as specified): focus keyword -> tags -> Rewrite Pro -> Expand ->
// Comparison Table -> FAQ -> Summarize -> Humanize -> Internal Links ->
// images (feature, +3 body images if >600 words, one at a time) -> publish
// -> social share.
//
// Wired into the existing hourly cron in src/index.ts (scheduled()) right
// after the news-fetch cycle — see that file for the trigger schedule.
// This never throws out to the caller; every step is defensive so a
// failure partway through marks the draft "failed" (for later inspection)
// instead of silently corrupting it or crashing the whole cron tick.

import type { Env, AutoArticle } from "../types";
import { getAutoArticles, saveAutoArticles, removeAutoArticle, resolveSanityContext, getCachedPostsList, updateAutomationStatus } from "./kv-store";
import { suggestKeyword, suggestTags, suggestViralTitle, suggestMetaTags } from "./seo-suggestions";
import { runEnhanceAction } from "./enhance-actions";
import { addInternalLinks } from "./internal-linking";
import { generateImagePrompts } from "../routes/assets";
import { generateArticleImage } from "../routes/image";
import { publishPostToSanity } from "../routes/publish";
import { postToTwitter, postToFacebook, postToLinkedIn } from "./social-post";

function plainWordCount(html: string): number {
  const plain = String(html || "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  return plain ? plain.split(" ").length : 0;
}

/** Splices an <img> block in right after the paragraph at the given
 * fraction (0-1) through the body, mirroring the same paragraph-boundary
 * splice technique used for internal links — deterministic, never touches
 * the surrounding text. */
function insertImageAt(body: string, fraction: number, imageUrl: string, altText: string): string {
  const imgHtml = `<p><img src="${imageUrl}" alt="${(altText || "").replace(/"/g, "'")}" loading="lazy" /></p>`;
  const parts = body.split(/(<\/p>)/i);
  const paragraphBoundaries = Math.floor(parts.length / 2);
  if (paragraphBoundaries < 2) return `${body}\n${imgHtml}`;
  const insertAfter = Math.max(1, Math.min(paragraphBoundaries - 1, Math.round(paragraphBoundaries * fraction)));
  const insertIndex = insertAfter * 2;
  return parts.slice(0, insertIndex).join("") + "\n" + imgHtml + "\n" + parts.slice(insertIndex).join("");
}

async function markDraft(env: Env, draft: AutoArticle, status: "processing" | "done" | "failed") {
  const all = await getAutoArticles(env);
  const updated = all.map((a) => {
    const id = a._id || a.id;
    if (id === (draft._id || draft.id)) {
      return { ...a, automationStatus: status, automationUpdatedAt: new Date().toISOString() };
    }
    return a;
  });
  await saveAutoArticles(env, updated);
}

export async function runAutomationCycle(env: Env): Promise<void> {
  const drafts = await getAutoArticles(env);
  const queue = drafts
    .filter((a) => a.automationStatus !== "done" && a.automationStatus !== "processing")
    // Newest fetched/scraped draft first — descending by publishedAt (was
    // ascending/oldest-first). A news site wants the freshest story
    // published soonest; the oldest draft in the queue is more likely to
    // already be stale/no-longer-newsworthy by the time its turn comes up.
    .sort((a, b) => new Date(b.publishedAt || 0).getTime() - new Date(a.publishedAt || 0).getTime());

  const draft = queue[0];
  if (!draft) {
    console.log("[Automation] No pending drafts in queue — nothing to do this hour.");
    return;
  }

  console.log(`[Automation] Starting pipeline for draft: "${draft.title}"`);
  await markDraft(env, draft, "processing");

  const draftSlugStr = (draft.slug as any)?.current || draft.slug || "";

  // Hoisted out of the try block below (previously declared with `let`
  // inside try, so they were inaccessible from catch) — the catch block
  // now uses whatever was last successfully computed to attempt a
  // best-effort "publish it anyway, marked as failed for review" instead
  // of the article's work-in-progress only ever existing in the ephemeral
  // KV drafts queue when something goes wrong.
  let title = draft.title;
  let keyword = title;
  let slug: string | undefined = draftSlugStr;
  let tags: string[] = [];
  let metaTitle = "";
  let metaDescription = "";
  let body = draft.bodyText || draft.content || "";
  let featureImage: { imageUrl: string; caption: string; altText: string } | null = null;

  try {
    // 1. Viral title — rewrite the fetched/scraped title into something
    //    distinct and click-worthy for MindWriter's own Telugu audience,
    //    rather than publishing the source site's title verbatim (poor for
    //    both CTR and title-uniqueness/SEO).
    try {
      title = await suggestViralTitle(env, {
        title: draft.title,
        originalTitle: draft.title,
        excerpt: draft.excerpt,
        content: draft.bodyText || draft.content,
        category: draft.category,
      });
    } catch (e: any) {
      console.warn("[Automation] Viral title step skipped, keeping original title:", e.message || e);
    }

    // 2. Focus keyword + slug — best-effort. A Gemini blip here used to
    //    throw and fail the WHOLE hourly run (article body, images, and
    //    all the enhance steps already done included) over what's really
    //    just a minor SEO nicety. Fall back to a keyword derived from the
    //    title and the draft's own already-sanitized slug instead.
    keyword = title;
    try {
      const result = await suggestKeyword(env, {
        title,
        excerpt: draft.excerpt,
        content: draft.bodyText || draft.content,
        category: draft.category,
      });
      keyword = result.keyword;
      slug = result.slug || draftSlugStr;
    } catch (e: any) {
      console.warn("[Automation] Keyword/slug suggestion step skipped, using title/draft-slug fallback:", e.message || e);
    }

    // 3. Tags — best-effort, empty list is a fine fallback.
    try {
      tags = await suggestTags(env, {
        title,
        excerpt: draft.excerpt,
        content: draft.bodyText || draft.content,
        category: draft.category,
        keyword,
      });
    } catch (e: any) {
      console.warn("[Automation] Tags suggestion step skipped:", e.message || e);
    }

    // 3b. SEO meta title/description — see suggestMetaTags' comment for
    // why this step exists (previously auto-published articles had no
    // dedicated SEO meta at all).
    try {
      const meta = await suggestMetaTags(env, {
        title,
        excerpt: draft.excerpt,
        content: draft.bodyText || draft.content,
        category: draft.category,
        keyword,
      });
      metaTitle = meta.metaTitle;
      metaDescription = meta.metaDescription;
    } catch (e: any) {
      console.warn("[Automation] Meta title/description step skipped, falling back to article title/excerpt:", e.message || e);
    }

    // 3. AI Lab enhance chain, in the specified order. REWRITE/EXPAND/
    //    HUMANIZE replace the whole body (matching how these act with no
    //    text selected in the manual editor); COMPARISON/FAQ/SHORTEN
    //    append their section instead (also matching the manual editor).
    body = await runEnhanceAction(env, "REWRITE", body).catch((e) => {
      console.warn("[Automation] Rewrite step skipped, keeping original body:", e.message || e);
      return body;
    });
    body = await runEnhanceAction(env, "EXPAND", body).catch((e) => {
      console.warn("[Automation] Expand step skipped:", e.message || e);
      return body;
    });

    const comparisonHtml = await runEnhanceAction(env, "COMPARISON", body).catch((e) => {
      console.warn("[Automation] Comparison table step skipped:", e.message || e);
      return "";
    });
    if (comparisonHtml) body = `${body}\n${comparisonHtml}`;

    const faqHtml = await runEnhanceAction(env, "FAQ", body).catch((e) => {
      console.warn("[Automation] FAQ step skipped:", e.message || e);
      return "";
    });
    if (faqHtml) body = `${body}\n<div id="mw-faq-section"><h2>Frequently Asked Questions</h2>${faqHtml}</div>`;

    const summaryHtml = await runEnhanceAction(env, "SHORTEN", body).catch((e) => {
      console.warn("[Automation] Summarize step skipped:", e.message || e);
      return "";
    });
    if (summaryHtml) body = `${body}\n${summaryHtml}`;

    body = await runEnhanceAction(env, "HUMANIZE", body).catch((e) => {
      console.warn("[Automation] Humanize step skipped:", e.message || e);
      return body;
    });

    // 4. Internal links against currently-published posts (from the fast
    //    KV cache — deliberately not a live Sanity fetch, to avoid adding
    //    more CPU-heavy work to this already long-running cron tick).
    const cachedList = await getCachedPostsList(env);
    body = await addInternalLinks(env, title, body, cachedList?.items || []).catch((e: any) => {
      console.warn("[Automation] Internal linking step skipped:", e.message || e);
      return body;
    });

    // 5. Images — one at a time ("1 by 1"), feature image always generated
    //    for every article. Body image COUNT scales with article length —
    //    a short article doesn't need (and looks padded-out with) as many
    //    inline images as a long one:
    //      < 400 words  -> 1 body image
    //      400-599 words -> 2 body images
    //      >= 600 words -> 3 body images
    const wordCount = plainWordCount(body);
    const bodyImageCount = wordCount < 400 ? 1 : wordCount < 600 ? 2 : 3;
    console.log(`[Automation] Article is ~${wordCount} words — generating feature + ${bodyImageCount} body image${bodyImageCount === 1 ? "" : "s"}.`);

    let prompts: any = null;
    try {
      prompts = await generateImagePrompts(env, title, body);
    } catch (e: any) {
      console.warn("[Automation] Image prompt generation failed, will use a generic fallback prompt:", e.message || e);
    }

    const featurePrompt = prompts?.featured?.prompt || `${title} — professional photorealistic editorial photo, 8k, cinematic lighting`;
    try {
      featureImage = await generateArticleImage(env, { prompt: featurePrompt, isFeatured: true });
    } catch (e: any) {
      // Image generation is the single most likely real-world failure
      // point in this pipeline (external providers rate-limiting or
      // timing out) — without this fallback, an otherwise fully-written,
      // fully-enhanced, ready-to-publish article was being thrown away
      // entirely just because a thumbnail couldn't be generated.
      console.warn("[Automation] Feature image generation failed, publishing with the default fallback image instead:", e.message || e);
      featureImage = {
        imageUrl: "https://images.unsplash.com/photo-1620712943543-bcc4688e7485?auto=format&fit=crop&q=60&w=600",
        caption: title,
        altText: title,
      };
    }

    {
      // Fraction (how far through the body, 0-1) each image is inserted at.
      // Spaced evenly across whatever count this tier calls for, so a
      // 1-image article gets it roughly in the middle rather than
      // reusing the 3-image tier's first (0.3) position.
      const bodyPromptKeys: Array<{ key: "content1" | "content2" | "content3"; fraction: number }> =
        bodyImageCount === 1
          ? [{ key: "content1", fraction: 0.5 }]
          : bodyImageCount === 2
          ? [
              { key: "content1", fraction: 0.35 },
              { key: "content2", fraction: 0.7 },
            ]
          : [
              { key: "content1", fraction: 0.3 },
              { key: "content2", fraction: 0.55 },
              { key: "content3", fraction: 0.8 },
            ];
      for (const { key, fraction } of bodyPromptKeys) {
        const p = prompts?.[key]?.prompt;
        if (!p) continue;
        try {
          // Sequential on purpose (1 by 1) — generating all 4 images
          // concurrently would spike memory/CPU in one request and risks
          // the same "Exceeded CPU Time Limits" issue seen on /list.
          const img = await generateArticleImage(env, { prompt: p });
          body = insertImageAt(body, fraction, img.imageUrl, img.altText);
        } catch (e: any) {
          console.warn(`[Automation] Body image (${key}) skipped due to error:`, e.message || e);
        }
      }
    }

    // 6. Publish to Sanity
    const sanityCtx = await resolveSanityContext(env, {});
    const post = {
      title,
      excerpt: draft.excerpt,
      bodyText: body,
      slug: slug || draftSlugStr,
      keyword,
      secondaryKeywords: tags,
      metaTitle: metaTitle || undefined,
      metaDescription: metaDescription || undefined,
      category: draft.category,
      image: featureImage.imageUrl,
      imageAlt: featureImage.altText,
      imageCaption: featureImage.caption,
      publishedAt: new Date().toISOString(),
      // This is a fully-automated publish with zero human review — belongs
      // in the "Not Edited" bucket of the admin Content Library so it's
      // easy to find articles that still need a human pass, distinct from
      // ones an admin actually opened and published through the editor
      // (see publish.ts's HTTP route, which marks those approved:true).
      approved: false,
    };

    const result = await publishPostToSanity(env, sanityCtx, post);
    const publishedSlug = result?.slug?.current || slug;
    const publishedUrl = publishedSlug ? `https://mindwriter.in/${publishedSlug}` : undefined;
    console.log(`[Automation] Published "${title}" -> ${publishedUrl}`);

    await updateAutomationStatus(env, {
      lastRunAt: new Date().toISOString(),
      lastRunStatus: "success",
      lastRunTitle: title,
      lastRunPublishedUrl: publishedUrl,
      lastRunError: undefined,
    });

    // Draft is now live in Sanity — drop it from the KV drafts queue so it
    // doesn't show up as "pending" anymore (same cleanup the manual
    // publish flow does).
    await removeAutoArticle(env, draftSlugStr || draft.id || draft._id);

    // 7. Social share (best-effort; only runs if credentials are set —
    //    see src/lib/social-post.ts for setup). Pinterest and Reddit are
    //    intentionally NOT here — both are manual-only, triggered from the
    //    admin dashboard's "Manual Share" panel (POST /api/articles/social-
    //    share): Reddit because of ban risk from automated posting, and
    //    Pinterest because it needs a vertical (2:3) crop of the feature
    //    image that's generated on-demand at share time rather than during
    //    every automation run.
    if (publishedUrl) {
      const socialText = await runEnhanceAction(env, "SUMMARY", body).catch(() => title);
      const [twitterResult, facebookResult, linkedinResult] = await Promise.all([
        postToTwitter(env, `${socialText}\n\n${publishedUrl}`, featureImage.imageUrl),
        postToFacebook(env, socialText, publishedUrl, featureImage.imageUrl),
        postToLinkedIn(env, socialText, publishedUrl, featureImage.imageUrl),
      ]);
      console.log("[Automation] Social post results:", {
        twitter: twitterResult,
        facebook: facebookResult,
        linkedin: linkedinResult,
      });
    }
  } catch (err: any) {
    console.error(`[Automation] Pipeline failed for draft "${draft.title}":`, err.message || err);

    // Best-effort: publish whatever was successfully computed up to the
    // point of failure, marked approved:false + generationFailed:true, so
    // it's visible and fixable in the admin Content Library's "Not
    // Edited" tab with a clear FAILED badge — instead of the work only
    // ever existing in the ephemeral KV drafts queue where it's easy to
    // lose track of. If this ALSO fails (e.g. the original failure was
    // the Sanity publish step itself — same underlying cause), we fall
    // through to the existing KV-only failure marking below unchanged.
    let fallbackPublishedUrl: string | undefined;
    try {
      const sanityCtx = await resolveSanityContext(env, {});
      const fallbackPost = {
        title: title || draft.title,
        excerpt: draft.excerpt,
        bodyText: body || draft.bodyText || draft.content || "<p>Content generation did not complete.</p>",
        slug: slug || draftSlugStr,
        keyword,
        secondaryKeywords: tags,
        metaTitle: metaTitle || undefined,
        metaDescription: metaDescription || undefined,
        category: draft.category,
        image: featureImage?.imageUrl,
        imageAlt: featureImage?.altText,
        imageCaption: featureImage?.caption,
        publishedAt: new Date().toISOString(),
        approved: false,
        generationFailed: true,
        generationFailedReason: (err.message || String(err)).slice(0, 500),
      };
      const fallbackResult = await publishPostToSanity(env, sanityCtx, fallbackPost);
      const fallbackSlug = fallbackResult?.slug?.current || fallbackPost.slug;
      fallbackPublishedUrl = fallbackSlug ? `https://mindwriter.in/${fallbackSlug}` : undefined;
      await removeAutoArticle(env, draftSlugStr || draft.id || draft._id);
      console.log(`[Automation] Saved partially-completed article to Sanity as FAILED for review: ${fallbackPublishedUrl}`);
    } catch (fallbackErr: any) {
      console.error("[Automation] Fallback publish-as-failed also failed — leaving it in the KV drafts queue only:", fallbackErr.message || fallbackErr);
    }

    await markDraft(env, draft, "failed");
    await updateAutomationStatus(env, {
      lastRunAt: new Date().toISOString(),
      lastRunStatus: "failed",
      lastRunTitle: draft.title,
      lastRunError: err.message || String(err),
      // Without this, a failed run leaves whatever lastRunPublishedUrl was
      // set by the last *successful* run untouched (updateAutomationStatus
      // merges the patch instead of replacing it) — so the admin panel
      // kept showing a "View published article" link pointing at an old,
      // unrelated article even while lastRunStatus said "failed". Clearing
      // it here (JSON.stringify drops undefined-valued keys, so this
      // actually removes the field rather than storing a literal null) —
      // UNLESS the fallback publish above succeeded, in which case this IS
      // the correct (if failed-and-needs-review) URL to show.
      lastRunPublishedUrl: fallbackPublishedUrl,
    });
  }
}

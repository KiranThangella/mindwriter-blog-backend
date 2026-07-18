// src/services/news-engine.ts
//
// Port of the Automated AI News Engine from server.ts:
//   - fetchTopAIHeadlines (RSS feeds via raw fetch + regex parsing)
//   - getHeadlinesViaGeminiSearch (Gemini Google Search grounding fallback)
//   - getStaticFallbackHeadlines (safety net)
//   - isSlugTooSimilarToExisting (dedup heuristic)
//   - runNewsEngineCycle (the main orchestration function)
//
// Behavior changes from the original:
//   - No setInterval/setTimeout — this is invoked by the Worker's
//     `scheduled()` handler (see src/index.ts), wired to the cron trigger
//     in wrangler.jsonc ("0 * * * *"). The 12-second warm-start setTimeout
//     has no equivalent; trigger a manual run via
//     POST /api/articles/generate-news-batch if you need an immediate cycle.
//   - All caches read/write through KV (src/lib/kv-store.ts) instead of
//     disk files or in-memory arrays.
//   - crypto.createHash('md5') is replaced with Web Crypto SHA-256, since
//     MD5 isn't exposed by the Web Crypto API. The hash is only used for
//     internal duplicate-detection (never exposed externally), so the
//     algorithm change has no observable effect on behavior.

import { Type } from "@google/genai";
import type { Env, AutoArticle } from "../types";
import { generateWithGemini, generateImageAltAndCaption } from "./gemini";
import { bufferFromImageUrl } from "../lib/image-fetch";
import { extractAndParseJsonArray } from "../lib/json-extract";
import { sanitizeErrorMessage } from "../lib/sanitize";
import {
  getAIKeys,
  getAutoArticles,
  saveAutoArticles,
  getDeletedPosts,
  getCachedPostsList,
  resolveSanityContext,
} from "../lib/kv-store";
import { getSanityClient, htmlToBlocks, uploadImageBufferToSanity } from "./sanity";
import { safeInjectTocAnchors } from "../lib/toc";
import { HUMANIZE_INSTRUCTION, TENGLISH_SEO_INSTRUCTION } from "../lib/prompts";
import { generateImage } from "./image-gen";

const RSS_FEED_URLS = [
  "https://news.google.com/rss/search?q=artificial+intelligence&hl=en-US&gl=US&ceid=US:en",
  "https://techcrunch.com/category/artificial-intelligence/feed/",
  "https://venturebeat.com/category/ai/feed/",
  "https://rss.arxiv.org/rss/cs.AI",
];

/**
 * Fetches top global AI-related news headlines directly from RSS feeds.
 */
export async function fetchTopAIHeadlines(): Promise<string[]> {
  for (const url of RSS_FEED_URLS) {
    try {
      console.log(`📡 Fetching RSS headlines from source: ${url}...`);
      const controller = new AbortController();
      const timeoutId = setTimeout(() => {
        try {
          controller.abort();
        } catch {
          // ignore
        }
      }, 5000);

      const res = await fetch(url, {
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36",
          Accept: "application/rss+xml, application/xml, text/xml, */*",
        },
        signal: controller.signal,
      });

      clearTimeout(timeoutId);

      if (!res.ok) {
        console.log(`ℹ️ Source returned status ${res.status}. Trying alternate news stream...`);
        continue;
      }

      const text = await res.text();
      const titles: string[] = [];
      const itemRegex = /<item>[\s\S]*?<title>(.*?)<\/title>[\s\S]*?<\/item>/g;
      let match;
      while ((match = itemRegex.exec(text)) !== null && titles.length < 25) {
        let title = match[1]
          .replace(/&amp;/g, "&")
          .replace(/&quot;/g, '"')
          .replace(/&apos;/g, "'")
          .replace(/&lt;/g, "<")
          .replace(/&gt;/g, ">")
          .replace(/<!\[CDATA\[/g, "")
          .replace(/\]\]>/g, "");

        const suffixIdx = title.lastIndexOf(" - ");
        if (suffixIdx > 0) {
          title = title.substring(0, suffixIdx).trim();
        }
        if (title && !titles.includes(title)) {
          titles.push(title);
        }
      }

      if (titles.length > 0) {
        console.log(`✅ Successfully loaded ${titles.length} headlines from RSS stream: ${url}`);
        return titles;
      }
    } catch (err: any) {
      console.log(`ℹ️ RSS feed at ${url} is currently busy. Trying next option...`);
    }
  }

  console.log("ℹ️ All primary live RSS channels busy. Shifting to backup streams...");
  return [];
}

/**
 * Fallback: Retrieves modern AI news headlines using Gemini's live Web Search grounding.
 */
export async function getHeadlinesViaGeminiSearch(env: Env): Promise<string[]> {
  try {
    console.log("🔍 Fetching headlines via Gemini Google Search grounding fallback...");
    const keys = await getAIKeys(env);
    if (!keys.gemini) {
      console.log("ℹ️ Gemini client is inactive inside search grounding fallback.");
      return getStaticFallbackHeadlines();
    }

    const searchPrompt =
      "List 10 of the most prominent real-world global news headlines regarding artificial intelligence, machine learning, OpenAI, Google Gemini, or NVIDIA from the last 24 hours. Provide only a plain text list of these headlines, one per line.";

    const { GoogleGenAI } = await import("@google/genai");
    const searchClient = new GoogleGenAI({
      apiKey: keys.gemini,
      httpOptions: { headers: { "User-Agent": "aistudio-build" } },
    });

    const searchModelsToTry = [
      "gemini-3.1-flash-lite",
      "gemini-2.5-flash",
      "gemini-3.5-flash",
      "gemini-flash-latest",
      "gemini-3.1-pro-preview",
    ];
    let text = "";

    for (const searchModel of searchModelsToTry) {
      if (text) break;
      try {
        const result = await searchClient.models.generateContent({
          model: searchModel,
          contents: searchPrompt,
          config: { tools: [{ googleSearch: {} }] as any },
        });
        text = result.text || "";
      } catch (e) {
        console.log(`Failed with model ${searchModel} for search:`, e);
      }
    }

    const lines = text
      .split("\n")
      .map((line) => line.replace(/^[\d\-.*#\s]+/, "").trim())
      .filter((line) => line.length > 10);

    if (lines && lines.length > 0) {
      return lines;
    }
  } catch (err: any) {
    console.log("ℹ️ Gemini search context limits active. Synchronizing curated backup news...");
  }
  return getStaticFallbackHeadlines();
}

/**
 * Safety net of realistic AI headlines in case all live sources fail.
 */
export function getStaticFallbackHeadlines(): string[] {
  return [
    "OpenAI Announces GPT-5 Developer Beta with Unprecedented Multimodal Reasoning Capabilities",
    "Google Gemini Integration Transforms Workspace with Agentic AI Personal Assistants",
    "NVIDIA Unveils Next-Gen Thor Architecture for Autonomous Vehicles and Robotics",
    "Anthropic Launches Claude 4 Opus with Advanced Multi-Agent Coordination Support",
    "Apple to Integrate On-Device Private Cloud Intelligence Across Mac and iPhone Lineup",
    "DeepMind AI Predicts Comprehensive Protein-Ligand Interactions to Speed Drug Discovery",
    "Microsoft Invests $5 Billion to Expand Azure Supercomputing AI Core Infrastructure",
    "Meta Open Sources LLaMA 4 with Advanced Multilingual Translation and Zero-Shot Coding Features",
    "Global AI Safety Coalition Formulates New Cybersecurity Standards for Large Scale Deployments",
    "General Motors Partners with Waymo to Deploy Next-Generation Autonomous Delivery Fleet",
  ];
}

/**
 * Checks if a slug is too semantically similar to existing cached slugs.
 */
export function isSlugTooSimilarToExisting(newSlug: string, existingSlugs: string[]): boolean {
  if (!newSlug) return false;
  const stopWords = new Set([
    "a", "the", "and", "of", "in", "to", "for", "with", "on", "at", "by", "from", "as", "an", "that",
    "new", "released", "launched", "unveiled", "update", "model", "features", "artificial", "intelligence",
    "ai", "is", "how", "why", "what",
  ]);
  const cleanWords = newSlug.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !stopWords.has(w));
  if (cleanWords.length === 0) return false;

  for (const existing of existingSlugs) {
    if (!existing) continue;
    const existingWords = String(existing)
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length > 2 && !stopWords.has(w));
    if (existingWords.length === 0) continue;

    if (newSlug.toLowerCase().trim() === String(existing).toLowerCase().trim()) {
      return true;
    }

    const common = cleanWords.filter((w) => existingWords.includes(w));

    if (common.length >= 2) {
      console.log(
        `[Deduplication Filter] Rejecting target slug "${newSlug}" as it overlaps with existing "${existing}" on terms: ${JSON.stringify(common)}`
      );
      return true;
    }

    const overlapRatio = common.length / Math.min(cleanWords.length, existingWords.length);
    if (overlapRatio > 0.4) {
      console.log(
        `[Deduplication Filter] Rejecting target slug "${newSlug}" - too similar to existing "${existing}" (ratio: ${overlapRatio.toFixed(2)})`
      );
      return true;
    }
  }
  return false;
}

// Final safety-net fallback if AI image generation fails entirely (all
// providers down/unconfigured) — keeps the article publishable rather than
// blocking the whole cycle on an image failure.
const DEFAULT_NEWS_IMAGE =
  "https://images.unsplash.com/photo-1620712943543-bcc4688e7485?auto=format&fit=crop&q=60&w=600";

/**
 * Main routine: fetches headlines, generates Telugu articles, dedupes, and
 * persists into KV + auto-saves drafts to Sanity if configured.
 */
export async function runNewsEngineCycle(env: Env) {
  console.log("🔄 Running Automated AI News Engine Cycle...");
  try {
    const keys = await getAIKeys(env);
    if (!keys.gemini) {
      console.warn("⚠️ Gemini client not configured, skipping cycle.");
      return { success: false, error: "Gemini not configured" };
    }

    let headlines = await fetchTopAIHeadlines();
    if (!headlines || headlines.length === 0) {
      console.log("⚠️ RSS feed yielded no articles. Invoking Gemini Live Web Grounding fallback...");
      headlines = await getHeadlinesViaGeminiSearch(env);
    }

    if (!headlines || headlines.length === 0) {
      console.error("❌ Could not retrieve any recent AI headlines.");
      return { success: false, error: "No headlines found" };
    }

    console.log(`📡 Retrieved ${headlines.length} raw AI source headlines. Synthesizing translation...`);

    const existingArticles = await getAutoArticles(env);

    // Dedup needs to look beyond just the pending-draft KV cache
    // (existingArticles above) — once an article is published to Sanity it
    // gets removed from that cache (see removeAutoArticle in kv-store.ts,
    // called after a Drafts-tab publish), which would otherwise make the
    // engine "forget" it ever covered that topic and risk regenerating a
    // duplicate on a later cron cycle. Pulling in the already-published
    // posts list (reusing the existing KV cache from posts.ts — no extra
    // Sanity query needed) closes that gap.
    const publishedCache = await getCachedPostsList(env);
    const publishedArticles = publishedCache?.items || [];

    const recentTitles = [...existingArticles.map((a) => a.title), ...publishedArticles.map((p: any) => p.title)];
    const recentSlugs = [
      ...existingArticles.map((a) => {
        if (typeof a.slug === "object" && (a.slug as any)?.current) return (a.slug as any).current;
        return String(a.slug || a.id || "");
      }),
      ...publishedArticles.map((p: any) => String(p.slug || p._id || p.id || "")),
    ].filter(Boolean);

    const generationPrompt = `
      You are an expert tech journalist and translator fluent in Telugu and English.
      We have compiled the following real-world, global AI news headlines from Google News or Live Web Search of the last 24 hours:
      ${JSON.stringify(headlines.slice(0, 15))}

      Here are the titles of articles already recently published on our site:
      ${JSON.stringify(recentTitles.slice(0, 30))}

      Here are the URL slugs or key topics of articles already recently published on our site:
      ${JSON.stringify(recentSlugs.slice(0, 40))}

      Select 1 or 2 of the most significant, high-quality, completely unique and non-redundant news stories from the headlines.
      Translate the headlines and write comprehensive, click-worthy, detailed news articles about them in professional and natural Telugu script.

      CRITICAL UNIQUE & DIVERSE TOPICS RULE:
      - We want an extremely diverse, non-repetitive news stream.
      - YOU MUST NOT write about recently covered news, companies, or events listed above.
      - If we recently covered an OpenAI / ChatGPT story, select stories about totally different entities (e.g. Google Gemini, Anthropic Claude, Apple Intelligence, NVIDIA hardware breakthroughs, AI-driven healthcare/science, humanoid robotics, global AI security treaties, smart cars, etc.).
      - Choose stories that feature completely unique subject matter, companies, or products compared to what's in the recently published titles.
      
      CRITICAL LANGUAGE RULE: The generated content must be natural, fluent Telugu using Telugu script for grammar/connectors/everyday words. You are STRICTLY FORBIDDEN from generating content in Hindi or using Devanagari script. Ensure absolutely zero Hindi vocabulary is used.
${TENGLISH_SEO_INSTRUCTION}
${HUMANIZE_INSTRUCTION}
      For each selected news story, return a structured object with:
      - title: A highly click-worthy Telugu title representing the headline in Telugu script.
      - slug: A unique URL-safe slug in English using lowercase, hyphens, and alphanumeric letters only.
      - excerpt: A robust, engaging 2-3 sentence introductory summary in Telugu script.
      - bodyText: Full, rich, detailed body text in Telugu script formatted purely in standard HTML. Use h2, h3, p, ul, li, strong, em tags, and standard HTML table/tbody/tr/td format for any tabular data. Do NOT use markdown. The content must read like a premium editorial article (at least 250 words and multiple paragraphs of Telugu text).
      - category: Always set to "AI NEWS".
      - imagePrompt: A highly descriptive ENGLISH prompt for an AI image generator (Flux/Stable-Diffusion style) to create a striking, photorealistic featured/thumbnail image SPECIFIC to this exact story's subject matter (e.g. for a chip story: "macro photograph of a glowing AI semiconductor chip on a circuit board, blue and silver tones, shallow depth of field, cinematic lighting, photorealistic, 8k"). Avoid generic "technology/AI" imagery — make it visually tied to the specific company, product, or concept in the headline. Mention camera/lens style (e.g. "85mm lens, f/1.8") and "photorealistic, 8k resolution, professional photography" for quality.
      - imageCaption: A short, specific Telugu caption (under 15 words) describing what the featured image represents IN THE CONTEXT of this specific article's topic. Do NOT write a generic placeholder like "ఈ కథనానికి సంబంధించిన చిత్రం" — instead describe the actual visual concept tied to the story (e.g. for a chip/hardware story: "ఏఐ చిప్ తయారీలో నూతన సాంకేతికత స్వరూపం"). Write it as a real photo caption a journalist would use.
      
      Return ONLY a JSON array of these article objects. Do not wrap in markdown or write conversational remarks outside this JSON array.
    `;

    const newsSchema = {
      type: Type.ARRAY,
      description: "A JSON array containing 1 or 2 translated and expanded news stories.",
      items: {
        type: Type.OBJECT,
        properties: {
          title: { type: Type.STRING, description: "A highly click-worthy Telugu title representing the headline." },
          slug: { type: Type.STRING, description: "A unique URL-safe slug in English using lowercase, hyphens, and alphanumeric letters only." },
          excerpt: { type: Type.STRING, description: "A robust, engaging 2-3 sentence introductory summary in Telugu." },
          bodyText: { type: Type.STRING, description: "Full, rich, detailed body text in Telugu formatted purely in standard HTML." },
          category: { type: Type.STRING, description: "The category, which must be exactly 'AI NEWS'." },
          imagePrompt: { type: Type.STRING, description: "A highly descriptive English AI-image-generator prompt, specific to this story's exact topic (not generic AI/tech imagery)." },
          imageCaption: { type: Type.STRING, description: "A short, specific Telugu photo caption tied to this article's actual topic — not a generic placeholder." },
        },
        required: ["title", "slug", "excerpt", "bodyText", "category", "imagePrompt", "imageCaption"],
      },
    };

    const textResult = await generateWithGemini(env, generationPrompt, true, undefined, newsSchema);
    let generatedArticles: any[] = [];

    try {
      generatedArticles = extractAndParseJsonArray(textResult);
    } catch (parseErr: any) {
      console.error("❌ Failed to parse Gemini generated Telugu news JSON:", parseErr.message);
      throw new Error(`Invalid JSON format from AI: ${parseErr.message}`);
    }

    console.log(`🤖 Successfully generated ${generatedArticles.length} Telugu news articles.`);

    const deletedPosts = await getDeletedPosts(env);
    let addedCount = 0;
    const addedArticles: AutoArticle[] = [];

    let fallbackSlugCounter = 0;
    for (const art of generatedArticles) {
      // Gemini is INSTRUCTED to return an ASCII lowercase-hyphenated slug
      // (see the prompt/schema above), but nothing downstream ever
      // enforced that — if the model slips and returns Telugu script,
      // mixed case, spaces, or punctuation (or an empty string), that raw
      // value used to flow straight through into `id`, `_id`, and the
      // Sanity `slug.current` field unsanitized. A broken/empty
      // slug.current is exactly what makes the frontend's
      // `slug?.current || slug || _id || id` fallback chain resolve to
      // Sanity's random document _id, which is the "slug ravadam
      // leedu, random id vasthundi" symptom. Sanitize here the same way
      // suggestKeyword() does for manual/automation-pipeline articles,
      // with a guaranteed-non-empty last resort instead of ever letting
      // an empty/invalid slug reach Sanity.
      let slugStr = String(art.slug || "").trim().toLowerCase()
        .replace(/[^a-z0-9\s-]/g, "").trim()
        .replace(/\s+/g, "-").replace(/-+/g, "-")
        .replace(/^-+|-+$/g, "");
      if (!slugStr) {
        fallbackSlugCounter += 1;
        slugStr = `ai-news-${Date.now()}-${fallbackSlugCounter}`;
        console.warn(`[News Engine] AI returned an unusable slug for "${art.title}" (raw: "${art.slug}") — using generated fallback "${slugStr}" instead.`);
      }
      art.slug = slugStr;

      if (
        deletedPosts.includes(slugStr) ||
        (art.id && deletedPosts.includes(String(art.id))) ||
        (art._id && deletedPosts.includes(String(art._id)))
      ) {
        console.log(`🚫 Skipping blacklisted auto-news because it was deleted: "${art.title}" (Slug: ${art.slug})`);
        continue;
      }

      if (isSlugTooSimilarToExisting(slugStr, recentSlugs)) {
        console.log(`🚫 Skipping auto-news because it is too similar/repetitive to an existing topic: "${art.title}" (Slug: ${art.slug})`);
        continue;
      }

      const rawBody = art.bodyText || art.content || "";
      const { html: bodyWithToc, toc } = safeInjectTocAnchors(rawBody);

      // Generate a topic-specific featured image via the same AI image-gen
      // chain used by the manual editor (NVIDIA NIM -> Pollinations ->
      // Unsplash fallback, with WebP compression). This replaces the old
      // fixed 5-image Unsplash pool, which repeated the same generic photos
      // across unrelated articles — the featured image is the thumbnail
      // readers click on, so it should actually reflect the story.
      let featuredImageUrl = DEFAULT_NEWS_IMAGE;
      let visionImageCaption = "";
      let visionImageAlt = "";
      try {
        const imageResult = await generateImage(env, {
          prompt: art.imagePrompt || art.title || "artificial intelligence technology",
          isFeatured: false,
          timeoutProfile: "fast",
        });
        if (imageResult.success && imageResult.imageUrl) {
          featuredImageUrl = imageResult.imageUrl;

          // Caption AND alt-text the image AFTER it actually exists, by
          // looking at its real pixels — the imageCaption above (schema
          // line ~306) was written blind, in the same LLM call as the
          // article text, before any image was generated, so it's a guess
          // based on the prompt text rather than the finished picture.
          // This overrides that guess with a caption/alt grounded in what
          // the image actually shows. Best-effort only: never let this
          // block publishing. (generateImageAltAndCaption already returns
          // both altText and caption in one call — previously only
          // .caption was kept and .altText was silently discarded, so
          // these articles never got real alt text.)
          try {
            const { buffer, mimeType } = await bufferFromImageUrl(imageResult.imageUrl);
            const vision = await generateImageAltAndCaption(env, buffer, mimeType, undefined, "telugu");
            if (vision.caption) visionImageCaption = vision.caption;
            if (vision.altText) visionImageAlt = vision.altText;

            // If the generator returned a data: URL (in-memory bytes, not
            // a real hosted address — see toDataUrl in image-gen.ts),
            // upload those same bytes to Sanity now so featuredImageUrl
            // ends up as a real https:// URL. Without this, the article
            // still displays fine on-site (browsers render data: URLs in
            // <img> tags just fine) but every social-share preview
            // (WhatsApp/Facebook/Twitter/etc, none of which can fetch a
            // data: URI) silently falls back to the site's generic logo.
            if (imageResult.imageUrl.startsWith("data:")) {
              const sanityCtxForUpload = await resolveSanityContext(env, {});
              const hostedUrl = await uploadImageBufferToSanity(sanityCtxForUpload, buffer, mimeType);
              if (hostedUrl) {
                featuredImageUrl = hostedUrl;
              } else {
                console.warn(`[News Engine] Could not host "${art.title}"'s image on Sanity — it will display on-site but won't show a preview image when shared on social media.`);
              }
            }
          } catch (capErr: any) {
            console.warn(`[News Engine] Vision caption skipped for "${art.title}":`, sanitizeErrorMessage(capErr));
          }
        } else {
          console.warn(`[News Engine] Image generation failed for "${art.title}", using default fallback:`, imageResult.error);
        }
      } catch (imgErr: any) {
        console.warn(`[News Engine] Image generation threw for "${art.title}", using default fallback:`, imgErr.message || imgErr);
      }

      addedArticles.push({
        id: art.slug,
        _id: art.slug,
        title: art.title,
        slug: art.slug,
        excerpt: art.excerpt,
        content: bodyWithToc,
        bodyText: bodyWithToc,
        toc,
        category: art.category || "AI NEWS",
        publishedAt: new Date().toISOString(),
        image: featuredImageUrl,
        imageCaption: visionImageCaption || art.imageCaption || art.title || "",
        imageAlt: visionImageAlt || art.title || "",
        approved: false,
        localOnly: true,
        isAiGenerated: true,
      });
      addedCount++;
    }

    if (addedArticles.length > 0) {
      const existingSlugsSet = new Set(existingArticles.map((p) => p.slug));
      const merged = [...existingArticles];
      for (const art of addedArticles) {
        if (!existingSlugsSet.has(art.slug)) {
          merged.unshift(art);
        }
      }
      await saveAutoArticles(env, merged);

      // Auto-publish as Sanity drafts if write credentials are available.
      const sanityCtx = await resolveSanityContext(env, {});
      if (sanityCtx.projectId && sanityCtx.token) {
        console.log(`📡 Sanity credentials detected. Automatically saving ${addedArticles.length} articles to Sanity as drafts...`);
        try {
          const writeClient = getSanityClient(sanityCtx, false);

          for (const art of addedArticles) {
            try {
              const cleanSlug = art.slug.replace(/[^a-zA-Z0-9_-]/g, "-");
              const doc = {
                _type: "post",
                _id: `drafts.${cleanSlug}`,
                title: art.title,
                slug: { _type: "slug", current: art.slug },
                excerpt: art.excerpt,
                publishedAt: art.publishedAt || new Date().toISOString(),
                body: htmlToBlocks(art.bodyText || art.content || ""),
                image: art.image,
                wp_custom_image: art.image,
                imageCaption: art.imageCaption,
                imageAlt: art.imageAlt,
                category: art.category || "AI NEWS",
                isAiGenerated: true,
                approved: false,
              };
              await writeClient.createOrReplace(doc);
              console.log(`✅ [Auto Save Draft] Saved "${art.title}" successfully to Sanity as a Draft!`);
            } catch (sanityErr: any) {
              console.error(`❌ [Auto Save Draft] Failed to save "${art.title}" to Sanity:`, sanityErr.message || sanityErr);
            }
          }
        } catch (clientErr: any) {
          console.error("❌ Failed to create Sanity client for automatic draft saving:", clientErr.message || clientErr);
        }
      }
    }

    console.log(`🏁 Automated cycle finished. Added ${addedCount} articles.`);
    return { success: true, count: addedCount, articles: addedArticles };
  } catch (err: any) {
    console.error("❌ Automated News Cycle Execution Failed:", err);
    return { success: false, error: sanitizeErrorMessage(err) };
  }
}
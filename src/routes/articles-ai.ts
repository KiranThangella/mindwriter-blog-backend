// src/routes/articles-ai.ts
//
// Part 2 of the /api/articles route group: AI-generation routes.
//   - POST /analyze              (SEO/humanizer/AI-detection analysis)
//   - POST /summarize             (3-bullet summary)
//   - POST /enhance               (rewrite/humanize/expand/shorten/FAQ/summary/comparison)
//   - POST /internal-link         (smart internal linking)
//   - POST /generate-news-batch   (manually trigger one news-engine cycle)
//   - POST /generate              (multi-provider article generation)
//
// Logic ported 1:1 from server.ts. The only structural change is that every
// generateWithGemini call now takes `c.env` as its first argument (key
// resolution happens per-request from KV + secrets, not from a module-level
// client constructed once at startup).

import { Hono } from "hono";
import { Type } from "@google/genai";
import type { Env } from "../types";
import { generateWithGemini } from "../services/gemini";
import { tryOpenAICompatible, buildProviderClients } from "../services/providers";
import { extractAndParseJsonObject } from "../lib/json-extract";
import { sanitizeErrorMessage, logError } from "../lib/sanitize";
import { getAIKeys, getAutomationStatus, getAutoArticles } from "../lib/kv-store";
import { runNewsEngineCycle } from "../services/news-engine";
import { runAutomationCycle } from "../lib/automation-pipeline";
import { deleteEmptyBodyPosts } from "../lib/cleanup-empty-posts";
import { SYSTEM_PROMPT } from "../lib/prompts";
import { safeInjectTocAnchors } from "../lib/toc";
import { rateLimit } from "../middleware/rate-limit";
import { adminAuth } from "../middleware/admin-auth";
import { ENHANCE_ACTIONS, runEnhanceAction } from "../lib/enhance-actions";
import { suggestKeyword, suggestTags, suggestViralTitle } from "../lib/seo-suggestions";
import { postToTwitter, postToFacebook, postToPinterest, postToLinkedIn, postToReddit } from "../lib/social-post";
import { cropToVerticalForPinterest } from "../lib/image-compress";
import { uploadImageBufferToSanity, getSanityClient } from "../services/sanity";
import { resolveSanityContext, invalidatePostsListCache } from "../lib/kv-store";

const articlesAi = new Hono<{ Bindings: Env }>();

// Every route below costs real API money (Gemini/OpenAI/etc calls) and/or
// writes content — none of it should be reachable without the admin
// session token. generate-news-batch is also invoked by the cron
// scheduled() handler, but that calls runNewsEngineCycle(env) directly as
// a function, not through this HTTP route, so protecting the route here
// doesn't affect the unattended cron cycle.
articlesAi.use("*", adminAuth);

// ---------------------------------------------------------------------------
// POST /api/articles/analyze
// ---------------------------------------------------------------------------
articlesAi.post("/analyze", rateLimit("analyze", { perIpLimit: 5, globalLimit: 150 }), async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const { content, title, keyword } = body || {};
    const keys = await getAIKeys(c.env);
    if (!keys.gemini) return c.json({ error: "Gemini not configured" }, 500);

    const analysisPrompt = `
      Analyze the following article content for:
      - SEO Score (0-100) based on title: "${title}" and keyword: "${keyword}"
      - Humanizer Score (0-100)
      - AI Detection Score (Probability it was written by AI)
      - Readability Grade Level
      - Grammar and Style suggestions
      - EEAT (Experience, Expertise, Authoritativeness, Trustworthiness) compliance
      - Keyword Density Analysis
      
      Return ONLY a JSON object with these keys: 
      seoScore, humanizerScore, aiProbability, readability, suggestions, eeatScore, densityAnalysis, metaTitle, metaDescription
    `;

    const textResult = await generateWithGemini(c.env, `Prompt: ${analysisPrompt}\n\nContent:\n${content}`, true);
    return c.json({ success: true, analysis: extractAndParseJsonObject(textResult) });
  } catch (err: any) {
    console.error("Analysis Error:", err);
    return c.json({ error: err.message }, 500);
  }
});

// ---------------------------------------------------------------------------
// POST /api/articles/summarize
// ---------------------------------------------------------------------------
articlesAi.post("/summarize", rateLimit("summarize", { perIpLimit: 5, globalLimit: 150 }), async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const { content, title } = body || {};
    if (!content) {
      return c.json({ error: "Content is required for summarization." }, 400);
    }

    const keys = await getAIKeys(c.env);
    if (!keys.gemini) {
      return c.json({ error: "Gemini is not configured on the server." }, 500);
    }

    const summaryPrompt = `
Generate a highly engaging, clear, and professional 3-bullet point summary of the following article.
Important: Ensure the language of the summary matches the language of the article (if the article is primarily in Telugu, generate the bullet points in Telugu. If the article is primarily in English, generate the bullet points in English).

Generate EXACTLY 3 bullet points. Return them as a JSON array of 3 strings. Example format:
["First bullet point about...", "Second bullet point about...", "Third bullet point about..."]

Article Title: ${title || ""}
Article Content:
${content}
    `;

    const resultText = await generateWithGemini(
      c.env,
      summaryPrompt,
      true,
      "You are a helpful assistant that summarizes technical, scientific, AI, and lifestyle articles into exactly three concise, informative bullet points matching the article's language.",
      {
        type: Type.ARRAY,
        items: { type: Type.STRING },
        description: "An array of exactly three engaging summary bullet points.",
      }
    );

    let summary: string[] = [];
    try {
      summary = JSON.parse(resultText);
    } catch {
      const cleanText = resultText.replace(/```json/g, "").replace(/```/g, "").trim();
      summary = JSON.parse(cleanText);
    }

    if (!Array.isArray(summary)) {
      throw new Error("Result is not an array of strings.");
    }

    summary = summary.slice(0, 3);
    while (summary.length < 3) {
      summary.push("మా ప్లాట్‌ఫారమ్‌లో మరింత కంటెంట్ చదవండి.");
    }

    return c.json({ success: true, summary });
  } catch (err: any) {
    console.error("Summarization Error:", err);
    return c.json({ error: sanitizeErrorMessage(err) }, 500);
  }
});

// ---------------------------------------------------------------------------
// POST /api/articles/enhance
// ---------------------------------------------------------------------------
articlesAi.post("/enhance", rateLimit("enhance", { perIpLimit: 8, globalLimit: 200 }), async (c) => {
  const keys = await getAIKeys(c.env);
  if (!keys.gemini) {
    const errorMsg = "Gemini client is not configured on the server.";
    logError("AI_ENHANCE_INIT", new Error(errorMsg));
    return c.json({ success: false, error: errorMsg }, 500);
  }

  const body = await c.req.json().catch(() => ({}));
  const action = body.action;
  const content = typeof body.content === "string" ? body.content : "";
  const targetText = typeof body.targetText === "string" ? body.targetText : "";

  if (!action || !ENHANCE_ACTIONS.includes(action)) {
    logError("AI_ENHANCE_VALIDATION", new Error("Invalid or unsupported action provided."), { body });
    return c.json({ success: false, error: "Invalid or unsupported action provided." }, 400);
  }

  console.log(`[AI Enhance] Processing action: ${action}`);

  const textToProcess = targetText.trim() || content.trim();

  if (!textToProcess) {
    logError("AI_ENHANCE_EMPTY_TEXT", new Error("No valid text content found to process"), { action });
    return c.json(
      {
        success: false,
        error: "No valid text content found to process. Please ensure you have written content or selected a portion in the editor first.",
      },
      400
    );
  }

  try {
    const text = await runEnhanceAction(c.env, action, textToProcess);
    console.log(`[AI Enhance] Successfully completed action: ${action}`);
    return c.json({ success: true, result: text });
  } catch (err: any) {
    logError("AI_ENHANCE_EXECUTION", err, { action });
    return c.json(
      { success: false, error: err.message || "Failed to process AI tool request due to an internal generative error." },
      500
    );
  }
});

// ---------------------------------------------------------------------------
// POST /api/articles/internal-link
// ---------------------------------------------------------------------------
articlesAi.post("/internal-link", rateLimit("internal-link", { perIpLimit: 5, globalLimit: 100 }), async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const { currentTitle, currentContent, existingPosts } = body || {};
    const keys = await getAIKeys(c.env);
    if (!keys.gemini) return c.json({ error: "Gemini not configured on the server." }, 500);
    if (!currentContent) return c.json({ error: "Current editorial content is empty." }, 400);

    if (!existingPosts || !Array.isArray(existingPosts) || existingPosts.length === 0) {
      return c.json(
        {
          error:
            "రిలేటెడ్ ఆర్టికల్స్ ఏవీ కనుగొనబడలేదు. దయచేసి ముందే ప్రచురించిన మరికొన్ని ఆర్టికల్స్ ఉండాలి. (No published articles found for internal linking. Please publish some articles first.)",
        },
        400
      );
    }

    const validPosts = existingPosts.filter((p: any) => p && p.title && (p.slug || p._id || p.id));
    if (validPosts.length === 0) {
      return c.json(
        { error: "రిలేటెడ్ ఆర్టికల్స్ ఏవీ కనుగొనబడలేదు. (No published articles with valid titles/slugs found for internal linking.)" },
        400
      );
    }

    const lightPosts = validPosts.map((p: any) => {
      const slugVal = (p.slug as any)?.current || p.slug || p._id || p.id;
      return {
        id: String(p._id || p.id),
        title: p.title,
        slug: String(slugVal),
        category: p.category || "",
      };
    });

    // IMPORTANT: we intentionally do NOT ask the model to reproduce/rewrite
    // the full article body. Asking an LLM to "return the fully updated
    // content" for a long article is exactly what was silently truncating or
    // shortening articles — models don't reliably reproduce long HTML
    // verbatim. Instead we only ask for short transition paragraphs (with the
    // embedded links) and splice those into the ORIGINAL, untouched content
    // ourselves, so the existing article can never be shortened or altered.
    const plainContentPreview = String(currentContent)
      .replace(/<[^>]*>/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 3000);

    const prompt = `
      You are an expert SEO specialist, copywriter, and Telugu blogging editor.
      We want to insert 2 to 3 highly natural Internal Links into our current article, each linking to a DIFFERENT one of our previously published articles.

      Here is the article currently being edited:
      Title: "${currentTitle || "Untitled Draft"}"
      A plain-text preview of its current content (for context only — you do NOT need to reproduce this):
      """
      ${plainContentPreview}
      """

      Here are our previously published articles:
      ${JSON.stringify(lightPosts, null, 2)}

      Your rules:
      1. Select 2 to 3 of the MOST semantically relevant published articles to link to (never the same slug twice, and never a slug that matches the current article itself).
      2. For each selected article, write ONE natural Telugu transition sentence (1-2 sentences) in the same tone as the article, explaining why the linked article is relevant or inviting the reader to check it out.
         - The anchor text must read naturally, in Telugu.
         - Format each as a single standalone HTML paragraph exactly like: <p>...transition sentence... <a href="/MATCHED_SLUG" class="text-brand-purple hover:underline" target="_blank">ANCHOR_TEXT_IN_TELUGU</a>...</p>
      3. Do NOT reproduce or rewrite the original article content anywhere in your response — only return the new transition paragraphs.
      4. Return ONLY a JSON object matching the requested schema. Do not include markdown wraps like \`\`\`json.
    `;

    const internalLinkingSchema = {
      type: Type.OBJECT,
      description: "A JSON object containing the selected previously published articles and a short natural Telugu transition paragraph (with embedded link) for each.",
      properties: {
        links: {
          type: Type.ARRAY,
          description: "2 to 3 matched articles, each with its own transition paragraph.",
          items: {
            type: Type.OBJECT,
            properties: {
              matchedPost: {
                type: Type.OBJECT,
                description: "The selected previously published article.",
                properties: {
                  id: { type: Type.STRING, description: "The ID of the matched published post." },
                  title: { type: Type.STRING, description: "The title of the matched published post." },
                  slug: { type: Type.STRING, description: "The slug of the matched published post." },
                },
                required: ["id", "title", "slug"],
              },
              transitionHtml: {
                type: Type.STRING,
                description: "A single standalone <p> paragraph containing the natural Telugu transition sentence with the embedded <a> link.",
              },
            },
            required: ["matchedPost", "transitionHtml"],
          },
        },
        explanation: {
          type: Type.STRING,
          description: "A brief description of why these articles were selected.",
        },
      },
      required: ["links", "explanation"],
    };

    console.log(`[Smart Internal Link] Request received for article Title: "${currentTitle}"`);
    const textResult = await generateWithGemini(c.env, prompt, true, undefined, internalLinkingSchema);
    const parsed = extractAndParseJsonObject(textResult);

    if (!parsed || !Array.isArray(parsed.links) || parsed.links.length === 0) {
      throw new Error("Unable to parse a valid list of internal links from the model.");
    }

    // De-duplicate by slug and drop anything pointing at the article itself.
    const seenSlugs = new Set<string>();
    const cleanLinks = parsed.links.filter((l: any) => {
      const slug = l?.matchedPost?.slug;
      if (!slug || !l?.transitionHtml) return false;
      if (seenSlugs.has(slug)) return false;
      seenSlugs.add(slug);
      return true;
    }).slice(0, 3);

    if (cleanLinks.length === 0) {
      throw new Error("The model did not return any usable internal links.");
    }

    // Splice the transition paragraphs into the ORIGINAL content ourselves —
    // deterministically, so the rest of the article is guaranteed untouched.
    // We insert them together roughly 60% of the way through the article
    // (a natural spot, generally before any closing/conclusion section) when
    // the article has enough paragraphs, otherwise simply at the end.
    const original = String(currentContent);
    const transitionBlock = cleanLinks.map((l: any) => l.transitionHtml.trim()).join("\n");
    const paragraphSplitRegex = /(<\/p>)/i;
    const parts = original.split(paragraphSplitRegex);
    // `parts` alternates between paragraph content and the "</p>" delimiter,
    // so each real paragraph boundary is at an odd index.
    const paragraphBoundaries = Math.floor(parts.length / 2);

    let updatedContent: string;
    if (paragraphBoundaries >= 4) {
      const insertAfter = Math.max(2, Math.floor(paragraphBoundaries * 0.6));
      const insertIndex = insertAfter * 2; // index right after that paragraph's "</p>"
      updatedContent = parts.slice(0, insertIndex).join("") + "\n" + transitionBlock + "\n" + parts.slice(insertIndex).join("");
    } else {
      updatedContent = `${original}\n${transitionBlock}`;
    }

    console.log(`[Smart Internal Link] Successfully matched ${cleanLinks.length} past post(s): ${cleanLinks.map((l: any) => l.matchedPost?.title).join(", ")}`);
    return c.json({
      success: true,
      matchedPosts: cleanLinks.map((l: any) => l.matchedPost),
      explanation: parsed.explanation,
      updatedContent,
    });
  } catch (err: any) {
    console.error("Internal Linking Error:", err);
    return c.json(
      { success: false, error: `ఇంటర్నల్ లింకింగ్ ఫెయిల్ అయింది (Internal linking failed): ${err.message || String(err)}` },
      500
    );
  }
});

// ---------------------------------------------------------------------------
// POST /api/articles/generate-tags
// Suggests a short list of relevant SEO tags for an article based on its
// title, excerpt, body, and category. Used by the "GENERATE" button next to
// the Tags field in the admin article editor.
// ---------------------------------------------------------------------------
articlesAi.post("/generate-tags", rateLimit("generate-tags", { perIpLimit: 8, globalLimit: 150 }), async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const { title, excerpt, content, category, keyword } = body || {};
    const keys = await getAIKeys(c.env);
    if (!keys.gemini) return c.json({ success: false, error: "Gemini not configured" }, 500);

    if (!title && !content) {
      return c.json({ success: false, error: "Title or content is required to generate tags." }, 400);
    }

    const tags = await suggestTags(c.env, { title, excerpt, content, category, keyword });
    return c.json({ success: true, tags });
  } catch (err: any) {
    console.error("Generate Tags Error:", err);
    return c.json({ success: false, error: err.message || "Failed to generate tags." }, 500);
  }
});

// ---------------------------------------------------------------------------
// POST /api/articles/suggest-keyword
// Suggests a single best-fit SEO focus keyword/phrase for the article based
// purely on its own content (title/excerpt/body/category). This is a
// content-relevance suggestion only — it does NOT check real search volume
// or ranking competition, since that requires a separate keyword-research
// API (Google Keyword Planner / Ahrefs / SEMrush / Ubersuggest etc.) which
// is not wired up here.
// ---------------------------------------------------------------------------
articlesAi.post("/suggest-viral-title", rateLimit("suggest-viral-title", { perIpLimit: 8, globalLimit: 150 }), async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const { title, excerpt, content, category } = body || {};
    const keys = await getAIKeys(c.env);
    if (!keys.gemini) return c.json({ success: false, error: "Gemini not configured" }, 500);

    if (!title && !content) {
      return c.json({ success: false, error: "Title or content is required to suggest a viral title." }, 400);
    }

    const viralTitle = await suggestViralTitle(c.env, { title, originalTitle: title, excerpt, content, category });
    return c.json({ success: true, title: viralTitle });
  } catch (err: any) {
    console.error("Suggest Viral Title Error:", err);
    return c.json({ success: false, error: err.message || "Failed to suggest viral title." }, 500);
  }
});

articlesAi.post("/suggest-keyword", rateLimit("suggest-keyword", { perIpLimit: 8, globalLimit: 150 }), async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const { title, excerpt, content, category } = body || {};
    const keys = await getAIKeys(c.env);
    if (!keys.gemini) return c.json({ success: false, error: "Gemini not configured" }, 500);

    if (!title && !content) {
      return c.json({ success: false, error: "Title or content is required to suggest a keyword." }, 400);
    }

    const { keyword, slug } = await suggestKeyword(c.env, { title, excerpt, content, category });
    return c.json({ success: true, keyword, slug });
  } catch (err: any) {
    console.error("Suggest Keyword Error:", err);
    return c.json({ success: false, error: err.message || "Failed to suggest keyword." }, 500);
  }
});

// ---------------------------------------------------------------------------
// POST /api/articles/generate-news-batch
// (Manual trigger for one news-engine cycle — also invoked by the
//  scheduled() cron handler in src/index.ts)
// ---------------------------------------------------------------------------
articlesAi.post("/generate-news-batch", async (c) => {
  try {
    const result = await runNewsEngineCycle(c.env);
    if (result.success) {
      return c.json({ success: true, articles: result.articles });
    } else {
      return c.json({ error: result.error || "Failed to generate news" }, 500);
    }
  } catch (err: any) {
    console.error("News Generation Error:", err);
    return c.json({ error: err.message }, 500);
  }
});

// ---------------------------------------------------------------------------
// POST /api/articles/run-automation
// Manually triggers one automation-pipeline pass (the same thing the
// hourly cron does — see src/lib/automation-pipeline.ts) on demand, for
// testing without waiting up to an hour. Fires the pipeline in the
// background via waitUntil and responds immediately, since the full
// pipeline (several Gemini calls + image generation + publish) can take
// well over the ~30s a normal HTTP request is expected to hold open.
// ---------------------------------------------------------------------------
articlesAi.post("/run-automation", async (c) => {
  c.executionCtx.waitUntil(
    runAutomationCycle(c.env).catch((err) => console.error("Manual Automation Pipeline error:", err))
  );
  return c.json({
    success: true,
    message: "Automation pipeline started in the background — check Cloudflare Worker logs (Observability tab) for progress, or check the Drafts tab in a few minutes.",
  });
});

// ---------------------------------------------------------------------------
// POST /api/articles/cleanup-empty-body
// Manually triggers the empty-body deletion pass immediately (the same
// thing the hourly cron does — see src/lib/cleanup-empty-posts.ts).
// Runs inline (not backgrounded) since it's typically fast and the caller
// likely wants to see the actual result (how many deleted, which titles).
// ---------------------------------------------------------------------------
articlesAi.post("/cleanup-empty-body", async (c) => {
  try {
    const result = await deleteEmptyBodyPosts(c.env);
    return c.json({ success: true, ...result });
  } catch (err: any) {
    console.error("Manual Empty-Body Cleanup error:", err);
    return c.json({ success: false, error: err.message || String(err) }, 500);
  }
});

// ---------------------------------------------------------------------------
// GET /api/articles/automation-status
// Powers the admin dashboard's Automation panel: last automation run
// (success/failed + which article + published URL), last cleanup pass
// (how many empty-body posts deleted), and how many drafts are currently
// queued for automation.
// ---------------------------------------------------------------------------
articlesAi.get("/automation-status", async (c) => {
  try {
    const [status, drafts] = await Promise.all([getAutomationStatus(c.env), getAutoArticles(c.env)]);
    const queueCount = drafts.filter((a) => a.automationStatus !== "done" && a.automationStatus !== "processing").length;
    const failedCount = drafts.filter((a) => a.automationStatus === "failed").length;
    return c.json({ success: true, status, queueCount, failedCount });
  } catch (err: any) {
    console.error("Automation Status Error:", err);
    return c.json({ success: false, error: err.message || String(err) }, 500);
  }
});

// ---------------------------------------------------------------------------
// POST /api/articles/generate
// ---------------------------------------------------------------------------
articlesAi.post("/generate", rateLimit("generate", { perIpLimit: 3, globalLimit: 100 }), async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const { keyword, prompt, category, isExpertEngine, isComparisonEngine } = body || {};
    const userInstructions = `Keyword: "${keyword}", Prompt: "${prompt}", Category: "${category || "AI News"}"`;

    let dynamicSystemPrompt = SYSTEM_PROMPT;
    if (isExpertEngine) {
      dynamicSystemPrompt += `
        - metaTags (JSON array of meta tags)
        - secondaryKeywords (JSON array of secondary keywords)
        - images (Array of objects: {imageUrl, prompt, altText, caption, description})
        - Expert Engine Instructions: YOU MUST follow a strict sequential workflow before generating the final Telugu 'bodyText':
            Step 1. REWRITE PRO: Gather facts, logically structure, and rewrite the core context beautifully.
            Step 2. EXPAND CONTENT: Add structural depth, comprehensive details, examples, and rich HTML formatting.
            Step 3. COMPARISON TABLE: Add a comprehensive and neatly formatted HTML <table> for comparisons.
            Step 4. GENERATE FAQS: Add a 'Frequently Asked Questions' (తరచుగా అడిగే ప్రశ్నలు) section using <h3> and paragraphs.
            Step 5. SUMMARIZE: Add a 'Summary / Key Points' (ముఖ్యాంశాలు) section near the end formatted as bullet points. Do NOT replace the content with a summary, append it carefully.
            Step 6. CONCLUSION: Add a strong 'Conclusion' (ముగింపు) at the very end.
            CRITICAL: Ensure NO repetition of content across these sections. The article must flow naturally and professionally with excellent E-E-A-T standards.
      `;
    }

    if (isComparisonEngine) {
      dynamicSystemPrompt += `
        - SEO Comparison Table Mode: The article MUST include a detailed comparative analysis! You MUST include a beautifully formatted, clear HTML <table> (with properly aligned headers <th> and cells <td>) in the 'bodyText' under an appropriate <h2> heading (e.g., 'తులనాత్మక విశ్లేషణ' or similar comparison title in Telugu).
        The table MUST compare 2 or 3 key models, products, software options, features, or approaches related directly to the article topic.
        The content inside the comparison cells MUST be written in natural, fluent, and professional Telugu matching SEO standards (E-E-A-T guidelines). This is extremely critical to gain indexing and domain authority with search engines/indexing bots.
      `;
    }

    const keys = await getAIKeys(c.env);
    const { openai, xai, deepseek } = buildProviderClients(keys);

    const providers = [
      {
        name: "Gemini",
        run: async () => {
          const text = await generateWithGemini(c.env, userInstructions, true, dynamicSystemPrompt);
          return extractAndParseJsonObject(text);
        },
      },
      {
        name: "OpenAI",
        run: async () => {
          if (!openai) throw new Error("OpenAI Not Configured");
          return tryOpenAICompatible(openai, "gpt-4o", userInstructions, dynamicSystemPrompt);
        },
      },
      {
        name: "DeepSeek",
        run: async () => {
          if (!deepseek) throw new Error("DeepSeek Not Configured");
          return tryOpenAICompatible(deepseek, "deepseek-chat", userInstructions, dynamicSystemPrompt);
        },
      },
      {
        name: "Grok (xAI)",
        run: async () => {
          if (!xai) throw new Error("xAI Not Configured");
          try {
            return await tryOpenAICompatible(xai, "grok-2", userInstructions, dynamicSystemPrompt);
          } catch (err) {
            console.log("[Fallback] Grok-2 matches/quota limited. Trying grok-2-1212...");
            return await tryOpenAICompatible(xai, "grok-2-1212", userInstructions, dynamicSystemPrompt);
          }
        },
      },
    ];

    let lastError: any = null;
    for (const provider of providers) {
      try {
        console.log(`🌀 Attempting generation with provider: ${provider.name}...`);
        const data = await provider.run();
        if (!data || typeof data !== "object") {
          throw new Error(`Provider ${provider.name} returned invalid data format`);
        }

        // Build a Table of Contents from the generated bodyText's <h2>/<h3>
        // headings (server-side, deterministic — see src/lib/toc.ts).
        if (data.bodyText && typeof data.bodyText === "string") {
          const { html, toc } = safeInjectTocAnchors(data.bodyText);
          data.bodyText = html;
          data.toc = toc;
        }

        console.log(`✅ Generation Successful from: ${provider.name}`);
        return c.json({ success: true, data, provider: provider.name });
      } catch (err: any) {
        console.log(`[Status] Provider ${provider.name} status: ${sanitizeErrorMessage(err)}`);
        lastError = err;
      }
    }

    console.error("🏁 ALL PROVIDERS EXHAUSTED. Status:", sanitizeErrorMessage(lastError));
    return c.json(
      {
        success: false,
        error: "All AI providers failed or are unconfigured. Please check your API keys.",
        details: sanitizeErrorMessage(lastError),
      },
      500
    );
  } catch (error: any) {
    console.error("Generator endpoint crash status:", sanitizeErrorMessage(error));
    return c.json(
      {
        success: false,
        error: "An unexpected error occurred during content generation",
        details: sanitizeErrorMessage(error),
      },
      500
    );
  }
});

export default articlesAi;

// ---------------------------------------------------------------------------
// POST /api/articles/set-approved
// Manually flips an article's Edited/Not-Edited status in the Content
// Library. Needed because: (1) automatic tracking (publish.ts /
// automation-pipeline.ts setting approved:true/false) only applies going
// forward from when that was added — articles published before it still
// show as "Edited" with no way to tell if they were actually reviewed —
// and (2) even for new articles, an admin might want to manually flag one
// as still needing work, or mark one reviewed without re-publishing it.
// ---------------------------------------------------------------------------
articlesAi.post("/set-approved", async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const { id, approved } = body || {};
    if (!id || typeof approved !== "boolean") {
      return c.json({ success: false, error: "id and a boolean approved value are required." }, 400);
    }

    const sanityCtx = await resolveSanityContext(c.env, {});
    if (!sanityCtx.projectId || !sanityCtx.token) {
      return c.json({ success: false, error: "Missing Sanity project configuration." }, 500);
    }

    const writeClient = getSanityClient(sanityCtx, false);
    await writeClient.patch(id).set({ approved }).commit();
    await invalidatePostsListCache(c.env);

    return c.json({ success: true, id, approved });
  } catch (err: any) {
    console.error("Set Approved Error:", err);
    return c.json({ success: false, error: err.message || "Failed to update status." }, 500);
  }
});

// ---------------------------------------------------------------------------
// POST /api/articles/social-share
// Manual share trigger from the admin dashboard. Reddit is intentionally
// NOT part of the automatic hourly cron (see the note at the top of
// src/lib/social-post.ts) — this is the only way a Reddit post happens.
// The other platforms are also reachable here so an admin can manually
// retry one that failed during the automatic run, or re-share an older
// article, without waiting for the next cron cycle.
// ---------------------------------------------------------------------------
articlesAi.post("/social-share", rateLimit("social-share", { perIpLimit: 10, globalLimit: 100 }), async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const { platform, title, text, link, imageUrl, subreddit } = body || {};

    if (!platform || !link) {
      return c.json({ success: false, error: "platform and link are required." }, 400);
    }

    let result;
    switch (platform) {
      case "reddit":
        if (!subreddit) return c.json({ success: false, error: "subreddit is required for Reddit." }, 400);
        result = await postToReddit(c.env, subreddit, title || text || "", link);
        break;
      case "twitter":
        result = await postToTwitter(c.env, `${text || title}\n\n${link}`, imageUrl);
        break;
      case "facebook":
        result = await postToFacebook(c.env, text || title || "", link, imageUrl);
        break;
      case "pinterest": {
        if (!imageUrl) return c.json({ success: false, error: "imageUrl is required for Pinterest." }, 400);
        let pinterestImageUrl = imageUrl;
        try {
          const cropped = await cropToVerticalForPinterest(imageUrl);
          if (cropped) {
            const sanityCtx = await resolveSanityContext(c.env, {});
            const hostedUrl = await uploadImageBufferToSanity(sanityCtx, Buffer.from(cropped.base64, "base64"), "image/webp");
            if (hostedUrl) pinterestImageUrl = hostedUrl;
          }
        } catch (cropErr: any) {
          console.warn("[Social Share] Pinterest vertical crop/upload failed, using original image:", cropErr.message || cropErr);
        }
        result = await postToPinterest(c.env, title || "", text || title || "", link, pinterestImageUrl);
        break;
      }
      case "linkedin":
        if (!imageUrl) return c.json({ success: false, error: "imageUrl is required for LinkedIn." }, 400);
        result = await postToLinkedIn(c.env, text || title || "", link, imageUrl);
        break;
      default:
        return c.json({ success: false, error: `Unknown platform: ${platform}` }, 400);
    }

    return c.json({ success: result.success, attempted: result.attempted, postUrl: result.postUrl, error: result.error });
  } catch (err: any) {
    console.error("Social Share Error:", err);
    return c.json({ success: false, error: err.message || "Failed to share." }, 500);
  }
});

// src/lib/seo-suggestions.ts
//
// Keyword + tag suggestion logic, extracted out of the
// POST /api/articles/suggest-keyword and /generate-tags routes so the
// automation pipeline can call the exact same prompts directly, without
// going through HTTP/adminAuth.

import type { Env } from "../types";
import { generateWithGemini } from "../services/gemini";
import { extractAndParseJsonObject } from "./json-extract";

interface ArticleContext {
  title?: string;
  excerpt?: string;
  content?: string;
  category?: string;
  keyword?: string;
}

function plainPreview(content?: string): string {
  return String(content || "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 4000);
}

export async function suggestKeyword(env: Env, article: ArticleContext): Promise<{ keyword: string; slug?: string }> {
  const plainContent = plainPreview(article.content);
  const keywordPrompt = `
    You are an SEO assistant for a Telugu tech news blog. Based on the article details below,
    suggest:
    1. The SINGLE best SEO focus keyword or short phrase (2-5 words) that best represents
       what this article is about and what a reader would realistically search for.
    2. A short, clean, SEO-friendly URL slug for this article.

    Rules for the keyword:
    - Prefer a specific, longer-tail phrase over a single generic word (e.g. "gpt-5 telugu review"
      is better than just "AI").
    - Match the language of the title/content (Telugu article -> Telugu keyword, English -> English;
      mixed Telugu-English is fine if that matches the article).
    - No hashtags, no punctuation at the start/end, no quotes.

    Rules for the slug:
    - MUST be in English/ASCII only (transliterate or translate any Telugu words/names into their
      common English equivalent — never leave Telugu script in the slug, since URLs need ASCII).
    - Lowercase words separated by hyphens only (e.g. "gpt-5-telugu-review"), no other punctuation.
    - 3 to 6 words, concise, based on the article's title and the focus keyword above.

    Title: ${article.title || ""}
    Category: ${article.category || ""}
    Excerpt: ${article.excerpt || ""}
    Content: ${plainContent}

    Return ONLY a JSON object of the form: {"keyword": "the suggested keyword phrase", "slug": "the-suggested-url-slug"}
  `;

  const textResult = await generateWithGemini(env, keywordPrompt, true);
  const parsed = extractAndParseJsonObject(textResult);
  const keyword = String(parsed?.keyword || "").trim();
  const rawSlug = String(parsed?.slug || "").trim();
  const slug = rawSlug
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, "")
    .trim()
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");

  if (!keyword) throw new Error("Model did not return a usable keyword.");
  return { keyword, slug: slug || undefined };
}

export async function suggestViralTitle(env: Env, article: ArticleContext & { originalTitle?: string }): Promise<string> {
  const plainContent = plainPreview(article.content);
  const titlePrompt = `
    You are a viral headline writer for a Telugu tech/AI news blog (MindWriter). Rewrite the article's
    title into ONE highly click-worthy, engaging headline that a Telugu reader would want to tap on.

    Rules:
    - Match the language of the original title/content (Telugu -> Telugu headline, English -> English;
      mixed is fine if that matches the article's actual language).
    - Punchy, specific, and curiosity-driven — but NEVER misleading/clickbait that misrepresents the
      article's actual content. No ALL CAPS, no excessive punctuation (no "!!!" or "???").
    - Do NOT simply translate or lightly reword the original/source title — write a genuinely distinct
      headline suited to MindWriter's own voice and Telugu audience, not a copy of the source site's title.
    - Keep it under 70 characters where possible for good SEO title display.
    - No quotes, no trailing punctuation, no hashtags.

    Original/source title: ${article.originalTitle || article.title || ""}
    Category: ${article.category || ""}
    Excerpt: ${article.excerpt || ""}
    Content: ${plainContent}

    Return ONLY a JSON object of the form: {"title": "the new viral headline"}
  `;

  const textResult = await generateWithGemini(env, titlePrompt, true);
  const parsed = extractAndParseJsonObject(textResult);
  const title = String(parsed?.title || "").trim().replace(/^["']|["']$/g, "");
  if (!title) throw new Error("Model did not return a usable title.");
  return title;
}

export async function suggestTags(env: Env, article: ArticleContext): Promise<string[]> {
  const plainContent = plainPreview(article.content);
  const tagsPrompt = `
    You are an SEO assistant for a Telugu tech news blog. Based on the article details below,
    suggest 6 to 10 short, highly relevant SEO tags/keywords a reader might search for.

    Rules:
    - Match the language of the title/content (Telugu article -> Telugu tags, English article -> English tags; mixed is fine).
    - Each tag should be 1-4 words, no hashtags, no punctuation at the start/end.
    - Avoid duplicates and overly generic single words like "news" or "AI" alone unless clearly central to the topic.
    - Include the focus keyword ("${article.keyword || ""}") as one tag if it is relevant.

    Title: ${article.title || ""}
    Category: ${article.category || ""}
    Excerpt: ${article.excerpt || ""}
    Content: ${plainContent}

    Return ONLY a JSON object of the form: {"tags": ["tag one", "tag two", ...]}
  `;

  const textResult = await generateWithGemini(env, tagsPrompt, true);
  const parsed = extractAndParseJsonObject(textResult);
  return Array.isArray(parsed?.tags)
    ? parsed.tags.map((t: any) => String(t || "").trim()).filter(Boolean).slice(0, 10)
    : [];
}

// Generates the SEO meta title/description pair — same shape the manual
// admin editor's "Analyze" button (POST /api/articles/analyze) produces
// and the frontend's <title>/meta-description tags ultimately render (see
// src/lib/seo-meta.ts). Added because the automation pipeline was
// publishing articles with metaTitle/metaDescription left unset entirely
// — every auto-published article silently fell back to the raw article
// title/excerpt for its SEO tags instead of a keyword-optimized,
// length-constrained pair, and there was no manual "Analyze + Apply" step
// in an unattended cron pipeline to fill it in after the fact.
export async function suggestMetaTags(env: Env, article: ArticleContext): Promise<{ metaTitle: string; metaDescription: string }> {
  const plainContent = plainPreview(article.content);
  const metaPrompt = `
    You are an SEO assistant for a Telugu tech news blog. Based on the article details below,
    write an SEO title tag and meta description for search engine results pages.

    Rules for the title:
    - 50-60 characters, ideally including the focus keyword ("${article.keyword || ""}") near the start.
    - Match the language of the article title (Telugu article -> Telugu, English -> English; mixed is fine).
    - No surrounding quotes, no trailing site-name suffix (that's added separately).

    Rules for the description:
    - 120-160 characters, a compelling single-sentence-or-two summary that includes the focus keyword naturally.
    - No surrounding quotes.

    Title: ${article.title || ""}
    Category: ${article.category || ""}
    Excerpt: ${article.excerpt || ""}
    Content: ${plainContent}

    Return ONLY a JSON object of the form: {"metaTitle": "...", "metaDescription": "..."}
  `;

  const textResult = await generateWithGemini(env, metaPrompt, true);
  const parsed = extractAndParseJsonObject(textResult);
  const metaTitle = String(parsed?.metaTitle || "").trim().replace(/^["']|["']$/g, "").slice(0, 70);
  const metaDescription = String(parsed?.metaDescription || "").trim().replace(/^["']|["']$/g, "").slice(0, 160);
  return { metaTitle, metaDescription };
}

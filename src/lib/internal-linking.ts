// src/lib/internal-linking.ts
//
// Smart internal-linking logic, extracted out of POST /api/articles/
// internal-link so the automation pipeline can call it directly (no
// HTTP/adminAuth needed from a cron trigger).

import { Type } from "@google/genai";
import type { Env } from "../types";
import { generateWithGemini } from "../services/gemini";
import { extractAndParseJsonObject } from "./json-extract";

export async function addInternalLinks(
  env: Env,
  currentTitle: string,
  currentContent: string,
  existingPosts: any[]
): Promise<string> {
  if (!existingPosts || existingPosts.length === 0) {
    // Nothing to link to yet — return the content unchanged rather than
    // throwing, since this is a "nice to have" pipeline step, not one that
    // should block publishing.
    return currentContent;
  }

  const validPosts = existingPosts.filter((p: any) => p && p.title && (p.slug || p._id || p.id));
  if (validPosts.length === 0) return currentContent;

  const lightPosts = validPosts.map((p: any) => {
    const slugVal = (p.slug as any)?.current || p.slug || p._id || p.id;
    return {
      id: String(p._id || p.id),
      title: p.title,
      slug: String(slugVal),
      category: p.category || "",
    };
  });

  const plainContentPreview = String(currentContent).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 3000);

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
    properties: {
      links: {
        type: Type.ARRAY,
        items: {
          type: Type.OBJECT,
          properties: {
            matchedPost: {
              type: Type.OBJECT,
              properties: {
                id: { type: Type.STRING },
                title: { type: Type.STRING },
                slug: { type: Type.STRING },
              },
              required: ["id", "title", "slug"],
            },
            transitionHtml: { type: Type.STRING },
          },
          required: ["matchedPost", "transitionHtml"],
        },
      },
      explanation: { type: Type.STRING },
    },
    required: ["links", "explanation"],
  };

  try {
    const textResult = await generateWithGemini(env, prompt, true, undefined, internalLinkingSchema);
    const parsed = extractAndParseJsonObject(textResult);
    if (!parsed || !Array.isArray(parsed.links) || parsed.links.length === 0) return currentContent;

    const seenSlugs = new Set<string>();
    const cleanLinks = parsed.links.filter((l: any) => {
      const slug = l?.matchedPost?.slug;
      if (!slug || !l?.transitionHtml) return false;
      if (seenSlugs.has(slug)) return false;
      seenSlugs.add(slug);
      return true;
    }).slice(0, 3);

    if (cleanLinks.length === 0) return currentContent;

    const original = String(currentContent);
    const transitionBlock = cleanLinks.map((l: any) => l.transitionHtml.trim()).join("\n");
    const parts = original.split(/(<\/p>)/i);
    const paragraphBoundaries = Math.floor(parts.length / 2);

    if (paragraphBoundaries >= 4) {
      const insertAfter = Math.max(2, Math.floor(paragraphBoundaries * 0.6));
      const insertIndex = insertAfter * 2;
      return parts.slice(0, insertIndex).join("") + "\n" + transitionBlock + "\n" + parts.slice(insertIndex).join("");
    }
    return `${original}\n${transitionBlock}`;
  } catch (err: any) {
    // Internal linking is a bonus, not a requirement — never let a failure
    // here take down the whole automation run.
    console.warn("[Automation] Internal linking skipped due to error:", err.message || err);
    return currentContent;
  }
}

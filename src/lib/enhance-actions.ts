// src/lib/enhance-actions.ts
//
// The AI Lab "enhance" prompts (Rewrite Pro, Humanize, Expand, Summarize,
// FAQ, Social Snippet, Comparison Table), extracted out of the
// POST /api/articles/enhance route so the exact same prompts can be reused
// by the hourly automation pipeline (src/lib/automation-pipeline.ts) without
// going through HTTP/adminAuth — the cron trigger has no request to auth.

import type { Env } from "../types";
import { generateWithGemini } from "../services/gemini";
import { HUMANIZE_INSTRUCTION, TENGLISH_SEO_INSTRUCTION } from "./prompts";

export const ENHANCE_ACTIONS = ["REWRITE", "HUMANIZE", "EXPAND", "SHORTEN", "FAQ", "SUMMARY", "COMPARISON"] as const;
export type EnhanceAction = (typeof ENHANCE_ACTIONS)[number];

export function getEnhanceInstructions(action: EnhanceAction | string): string {
  switch (action) {
    case "REWRITE":
      return `
        Task: Rewrite the provided text at an EXPERT level — as if written by a senior subject-matter expert and experienced professional journalist with deep domain knowledge (strong E-E-A-T: Experience, Expertise, Authoritativeness, Trustworthiness).
        Make it professional, clean, highly engaging, modern, precise, and confident. Correct any weak phrasing, vague claims, or amateur-sounding sentences, and replace them with sharp, authoritative, well-informed writing. Add credible specificity where the original was vague, without inventing false facts.
${TENGLISH_SEO_INSTRUCTION}
        If the original input has HTML tags (like <p>, <strong>, <em>, <h2>, <ul>, etc.), you MUST completely preserve those HTML tags and structural layouts.
        Return ONLY the rewritten content (or rewritten HTML if input was HTML). Do NOT wrap the code in markdown blocks like \`\`\`html.
      `;
    case "HUMANIZE":
      return `
        Task: Rewrite the provided text to sound entirely warm, natural, human-written, and friendly, with varied sentence flows — completely indistinguishable from a real human writer, and able to pass AI-detection tools.
${HUMANIZE_INSTRUCTION}
${TENGLISH_SEO_INSTRUCTION}
        If the input contains HTML tags, you MUST preserve the exact HTML block and inline styling tags.
        Return ONLY the humanized content. Do NOT wrap the code in markdown blocks like \`\`\`html.
      `;
    case "EXPAND":
      return `
        Task: Expand the provided text by adding insightful depth, clean examples, and descriptive details while keeping it relevant.
        CRITICAL: Do NOT repeat any point, fact, or phrase that already exists in the text — every added sentence must introduce genuinely NEW information, context, or examples. Never restate the same idea in different words merely to add length.
${TENGLISH_SEO_INSTRUCTION}
        If the input has HTML structure, seamlessly integrate the expanded sections using proper HTML tags (e.g. nested paragraphs or lists).
        Return ONLY the expanded HTML/text content. Do NOT wrap the code in markdown blocks like \`\`\`html.
      `;
    case "SHORTEN":
      return `
        Task: Create a highly informative, well-structured summary of this article that ends with a clear conclusion.
        Structure the output as: first, a few beautiful bullet points (using <ul> and <li> tags) covering the key takeaways of the article; then, at the very end, add a short standalone concluding paragraph (using <h2>ముగింపు</h2> as the heading if the content is in Telugu, or <h2>Conclusion</h2> if in English) that wraps up the article's main message in 2-3 sentences — do not just stop after the bullet points.
        If the original text contains Telugu characters/script, you MUST write the entire output in clean, highly engaging Telugu.
        Return ONLY the summary HTML content (bullet points + final conclusion section). Do NOT include any intro/outro conversational text, and do NOT wrap the code in markdown blocks like \`\`\`html.
      `;
    case "FAQ":
      return `
        Task: Generate a high-quality list of Frequently Asked Questions (3-5 items) and helpful answers based on the input text.
        Format the result entirely in clean HTML tag blocks: use h3 (e.g. <h3>Question?</h3>) for questions, followed by normal paragraphs (e.g. <p>Answer...</p>) for answers. 
        Return ONLY the clean HTML block elements. Do NOT wrap inside generic parent div/p tags, do NOT include intro/outro text, and do NOT wrap the code in markdown blocks like \`\`\`html.
      `;
    case "SUMMARY":
      return `
        Task: Create a highly engaging, click-worthy social media post for this article, made of two parts:
        1. A punchy, curiosity-driving hook summarizing the article (aim for under 200 characters so there's room left for a link and hashtags in a 280-character post).
        2. On a new line after the hook, exactly 3 to 5 relevant hashtags (no spaces inside a hashtag, written in the same language as the article — Telugu articles should get Telugu or Tenglish hashtags where natural, e.g. #TeluguNews, plus 1-2 English ones for reach like #AI or #TechNews if relevant to the topic).
        Return ONLY the hook text, a newline, then the hashtags on their own line — nothing else, no labels like "Hook:" or "Hashtags:", no HTML tags, no markdown or code blocks.
      `;
    case "COMPARISON":
      return `
        Task: Create a highly detailed, professional, and beautifully comparative table comparing 2 or 3 models, products, software options, features, or approaches mentioned in or related to the target content.
        The table MUST use clear HTML tags: <table>, <thead>, <tbody>, <tr>, <th> for headers, and <td> for cells with properly aligned structure.
        The entire comparison block MUST start with an appropriate comparative heading (e.g. <h2>తులనాత్మక విశ్లేషణ (Comparative Analysis)</h2> or similar in Telugu).
        The content inside comparison cell headers and values MUST be written in natural, fluent, and professional Telugu if any Telugu script is present in the source, otherwise matching language.
        Return ONLY the raw HTML elements with the heading and the table. Do NOT include any introductory or concluding conversation, and do NOT wrap the code in markdown blocks like \`\`\`html.
      `;
    default:
      return "Improve the overall quality and flow of the provided text, preserving any HTML structures present.";
  }
}

/**
 * Runs one enhance action against a plain string and returns the cleaned
 * (markdown-fence-stripped) result. Callers that need the frontend's
 * "append vs replace whole body" behavior (see SecretAdminDashboard's
 * handleAiTool) should apply that themselves — this function only does the
 * Gemini call + prompt, not the body-splicing decision.
 */
export async function runEnhanceAction(env: Env, action: EnhanceAction | string, text: string): Promise<string> {
  const instructions = getEnhanceInstructions(action);
  const promptText = `TASK: ${instructions.trim()}\n\nTARGET CONTENT TO PROCESS:\n${text}`;
  let result = await generateWithGemini(env, promptText, false);
  if (result.startsWith("```")) {
    result = result.replace(/^```(?:html|xml|text|markdown)?\n?/i, "");
    result = result.replace(/\n?```$/, "");
    result = result.trim();
  }
  return result;
}

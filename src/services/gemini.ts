// src/services/gemini.ts
//
// Port of generateWithGemini from server.ts. Logic is unchanged — it's all
// SDK calls + retry/backoff control flow, which is runtime-agnostic. The only
// difference: API keys now come from `getAIKeys(env)` (KV + secrets) instead
// of a module-level in-memory object, and there's no top-level `aiClient`
// constructed once at startup (Workers don't have a persistent module scope
// across requests in the way Node does, so we construct clients per-call,
// same as the original function already did internally).

import { GoogleGenAI } from "@google/genai";
import type { Env } from "../types";
import { getAIKeys } from "../lib/kv-store";
import { sanitizeErrorMessage } from "../lib/sanitize";
import { extractAndParseJsonObject } from "../lib/json-extract";

// Fallback models to ensure maximum durability — same list as original.
const GEMINI_MODELS = [
  "gemini-3.1-flash-lite",
  "gemini-2.5-flash",
  "gemini-3.5-flash",
  "gemini-flash-latest",
  "gemini-3.1-pro-preview",
];

export async function generateWithGemini(
  env: Env,
  prompt: string,
  isJson = false,
  systemInstruction?: string,
  responseSchema?: any
): Promise<string> {
  const keys = await getAIKeys(env);
  let lastError: any = null;

  if (keys.gemini) {
    const dynamicAiClient = new GoogleGenAI({
      apiKey: keys.gemini,
      httpOptions: { headers: { "User-Agent": "aistudio-build" } },
    });

    modelLoop:
    for (const modelName of GEMINI_MODELS) {
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          console.log(
            `🤖 Attempting Gemini model '${modelName}' (attempt ${attempt}/3, isJson: ${isJson})...`
          );

          const response = await dynamicAiClient.models.generateContent({
            model: modelName,
            contents: prompt,
            config: {
              systemInstruction: systemInstruction,
              responseMimeType: isJson ? "application/json" : undefined,
              responseSchema: responseSchema,
            },
          });

          const text = response.text?.trim() || "";

          if (text) {
            return text;
          } else {
            throw new Error("Model returned an empty text string.");
          }
        } catch (err: any) {
          const errMsg = sanitizeErrorMessage(err);
          console.log(`[Gemini Try] Model '${modelName}' attempt ${attempt}/3 status: ${errMsg}`);
          lastError = err;

          // Account/key-level errors (bad key, unconfirmed, unauthorized,
          // suspended, etc.) will fail identically on every model — retrying
          // 5 models x 3 attempts against a key that's guaranteed to keep
          // failing just burns ~15 round-trips (plus backoff waits) before
          // eventually falling through anyway. Skip straight past the whole
          // Gemini cascade to cross-provider fallback the moment we see one.
          const lowerErr = errMsg.toLowerCase();
          const isAccountLevelKeyError =
            lowerErr.includes("not confirmed") ||
            lowerErr.includes("not valid") ||
            lowerErr.includes("invalid") ||
            lowerErr.includes("unauthorized") ||
            lowerErr.includes("unregistered") ||
            lowerErr.includes("permission_denied") ||
            lowerErr.includes("permission denied") ||
            lowerErr.includes("api_key_invalid");
          if (isAccountLevelKeyError) {
            console.log(
              `[Gemini Try] Account-level key error detected ("${errMsg}"). Skipping the remaining Gemini models entirely — same key would fail on all of them.`
            );
            break modelLoop;
          }

          // Speed up fallback: if it's a quota/billing error, skip straight
          // to the next model instead of burning retries.
          const isQuotaOrLimitError =
            lowerErr.includes("quota") ||
            lowerErr.includes("plan") ||
            lowerErr.includes("billing") ||
            lowerErr.includes("429") ||
            lowerErr.includes("limit");
          if (isQuotaOrLimitError) {
            console.log(
              `[Gemini Try] Quota/limit block hit on '${modelName}'. Instantly skipping retries to try next model...`
            );
            break;
          }

          if (attempt < 3) {
            await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
          }
        }
      }
    }
  } else {
    lastError = new Error("Gemini API key is not configured.");
  }

  // Cross-provider fallback chain (DeepSeek -> OpenAI -> Grok -> NVIDIA NIM)
  console.log("⚠️ All Gemini models failed or unconfigured. Triggering robust cross-provider fallback system...");
  const { tryProviderFallbackChain } = await import("./providers");
  return tryProviderFallbackChain(env, keys, prompt, isJson, systemInstruction, lastError);
}

/**
 * Vision helper shared by /api/articles/upload-asset and
 * /api/articles/generate-alt-text. Looks at the actual image and returns:
 * - altText: objective, accessibility-focused description. If a focus
 *   keyword is supplied and it genuinely fits what's in the image, it's
 *   worked in naturally (never stuffed/forced).
 * - caption: a short, human-readable on-page caption describing what's
 *   actually shown in THIS image (not a generic placeholder).
 * Falls back to sensible defaults if the model/API is unavailable so image
 * uploads never hard-fail just because captioning failed.
 */
export async function generateImageAltAndCaption(
  env: Env,
  buffer: Buffer,
  mimeType: string,
  keyword?: string,
  language: "english" | "telugu" = "english"
): Promise<{ altText: string; caption: string }> {
  const fallback = { altText: "Uploaded image", caption: "" };
  const keys = await getAIKeys(env);
  if (!keys.gemini) return fallback;

  const ai = new GoogleGenAI({
    apiKey: keys.gemini,
    httpOptions: { headers: { "User-Agent": "aistudio-build" } },
  });

  const keywordLine = keyword
    ? `The article's SEO focus keyword is "${keyword}". If — and only if — it genuinely describes what's in this image, work it in naturally to the altText. Never force an unrelated keyword into the description.`
    : "";

  const languageLine =
    language === "telugu"
      ? `Write the "caption" field in natural, fluent Telugu script (not English, not transliteration). Keep "altText" in English as usual (it's for accessibility tooling).`
      : "";

  const prompt = `
    Look carefully at this image and describe ONLY what is actually visible in it.
    Return a JSON object with exactly these two fields:
    - "altText": an objective, concise accessibility description (max 2 sentences, no prefixes/labels).
    - "caption": a short, natural, human-readable caption (under 15 words) a reader would see printed
      under the image on a news article. It should be specific to this image, not generic.
    ${languageLine}
    ${keywordLine}
    Do not invent details that aren't visible in the image.
  `;

  for (const modelName of GEMINI_MODELS) {
    try {
      const response = await ai.models.generateContent({
        model: modelName,
        contents: [
          { inlineData: { data: buffer.toString("base64"), mimeType } },
          { text: prompt },
        ],
        config: { responseMimeType: "application/json" },
      });
      const parsed = extractAndParseJsonObject(response.text?.trim() || "");
      const altText = String(parsed?.altText || "").trim();
      const caption = String(parsed?.caption || "").trim();
      if (altText) {
        return { altText, caption };
      }
    } catch (err: any) {
      console.log(`[Alt-Text/Caption Info] Model ${modelName} status: ${sanitizeErrorMessage(err)}`);
    }
  }
  return fallback;
}

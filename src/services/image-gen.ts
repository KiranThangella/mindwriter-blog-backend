// src/services/image-gen.ts
//
// Port of the image-generation logic from server.ts's
// POST /api/articles/generate-image handler. Split into a service so the
// route file stays thin.
//
// Key changes from the original:
//   - isImageSolidBlackOrEmpty (jpeg-js/pngjs pixel sampling) is REMOVED.
//     Those are heavy pure-JS decoders that burn CPU-time budget on Workers.
//     We keep only the byte-size heuristic the original already had as a
//     fallback check (`buffer.length < 25000` => likely a blank/moderated
//     image), which is a fast, dependency-free approximation.
//   - Buffer is available via the `nodejs_compat` flag, so base64 handling
//     is unchanged from the original.
//   - MyMemory translation fallback and Pollinations calls are plain fetch,
//     unchanged.

import type { Env } from "../types";
import { generateWithGemini } from "./gemini";
import { getAIKeys } from "../lib/kv-store";
import { compressToWebp } from "../lib/image-compress";

const DEFAULT_IMAGE_FALLBACK_KEYWORDS = "technology,news";

/**
 * Detects the actual image MIME type from magic bytes, so the data URL we
 * return always carries the correct content-type — instead of assuming PNG
 * regardless of what bytes the provider actually sent. NVIDIA NIM and
 * Pollinations have both been observed returning WebP-encoded bytes; labeling
 * those as image/png is technically incorrect even though many browsers
 * tolerate it by sniffing the bytes themselves.
 */
function detectImageMimeType(buffer: Buffer): string {
  if (buffer.length >= 12 && buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WEBP") {
    return "image/webp";
  }
  if (buffer.length >= 8 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
    return "image/png";
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return "image/jpeg";
  }
  if (buffer.length >= 6 && buffer.toString("ascii", 0, 3) === "GIF") {
    return "image/gif";
  }
  // Unknown signature — default to PNG label as a safe, widely-tolerated
  // fallback (matches the original code's prior unconditional assumption).
  return "image/png";
}

/**
 * Builds a correctly-labeled data URL from base64 image bytes. Attempts to
 * compress to WebP under `targetBytes` first (see lib/image-compress.ts);
 * if compression fails or isn't beneficial, falls back to the original
 * bytes with their correctly-detected MIME type rather than failing the
 * whole image-generation request over a compression issue.
 *
 * targetBytes was previously 50KB, a leftover from when generated images
 * were stored as raw base64 strings directly in KV (which has practical
 * per-value size pressure). Now that images are uploaded to Sanity's asset
 * store instead (see the base64->asset-upload fix), that constraint no
 * longer applies, but the images (generated at 1024x576 — see the
 * Pollinations URLs below) were still being squeezed down to 50KB, which
 * for a real photo-like image forces the quality sweep all the way to its
 * 20-quality floor and still often misses the target — the visible result
 * is a blurry/blocky featured image. 220KB is comfortably enough for a
 * sharp 1024x576 WebP photo at quality 70-80 (the sweep's starting range)
 * while still being far smaller than the uncompressed PNG/JPEG source.
 */
async function toDataUrl(base64Str: string, targetBytes = 320 * 1024): Promise<string> {
  try {
    const compressed = await compressToWebp(base64Str, targetBytes);
    if (compressed) {
      console.log(
        `[AI Image Studio] Compressed to WebP: ${compressed.byteLength} bytes @ quality ${compressed.quality}` +
          (compressed.metTarget ? "" : ` (target ${targetBytes} bytes not fully reached, using best effort)`)
      );
      return `data:image/webp;base64,${compressed.base64}`;
    }
  } catch (err: any) {
    console.warn("[AI Image Studio] WebP compression step failed, using original image bytes:", err.message || err);
  }

  // Compression unavailable or failed — fall back to original bytes with
  // correctly-detected MIME type (still better than the old unconditional
  // image/png label).
  try {
    const buffer = Buffer.from(base64Str, "base64");
    const mimeType = detectImageMimeType(buffer);
    return `data:${mimeType};base64,${base64Str}`;
  } catch {
    return `data:image/png;base64,${base64Str}`;
  }
}

/**
 * Lightweight replacement for the original pixel-sampled black-image check.
 * Flags suspiciously small buffers as likely blank/moderated images, without
 * decoding pixels (no jpeg-js/pngjs dependency).
 */
function isLikelyBlankImage(base64Str: string): boolean {
  if (!base64Str) return true;
  try {
    const buffer = Buffer.from(base64Str, "base64");
    if (buffer.length < 25000) {
      console.log(
        `[AI Image Studio] Image buffer suspiciously small (${buffer.length} bytes), flagging as likely blank/empty.`
      );
      return true;
    }
    return false;
  } catch (err: any) {
    console.warn("[AI Image Studio] Error during image size check:", err.message || err);
    return false;
  }
}

interface GenerateImageParams {
  prompt: string;
  isFeatured?: boolean;
  titleOverlay?: string;
  /** "full" (default) for the manual editor, "fast" for unattended cron cycles. */
  timeoutProfile?: ImageGenTimeoutProfile;
}

interface GenerateImageResult {
  success: boolean;
  imageUrl?: string;
  error?: string;
}

/**
 * Translates Telugu (or any non-ASCII) prompt text to an English
 * photography-style description, trying Gemini first, then MyMemory API,
 * then a raw ASCII-strip fallback. Ported from the inline logic in
 * server.ts's generate-image route.
 */
async function translatePromptToEnglish(env: Env, prompt: string): Promise<string> {
  let translated = "";
  try {
    console.log("[AI Image Studio] Translating/enhancing raw prompt containing Telugu to English details via Gemini...");
    const translationInstruction =
      "You are a professional bilingual English-Telugu article designer. Translate any Telugu title or text into a single-sentence highly descriptive, realistic English photography prompt (incorporating camera lens, DSLR, cinematic natural lighting) representing the scene perfectly.";
    translated = await generateWithGemini(
      env,
      `Describe this topic beautifully for a photorealistic image scene in English: "${prompt}"`,
      false,
      translationInstruction
    );
    if (translated) {
      console.log(`[AI Image Studio] Gemini translated/enhanced prompt to: "${translated}"`);
    }
  } catch (langErr) {
    console.log("Failed to translate prompt with Gemini, trying MyMemory API translation fallback...", langErr);
  }

  if (!translated) {
    try {
      console.log("[AI Image Studio] Using MyMemory free API for translation fallback...");
      const cleanInputForTrans = prompt.replace(/<[^>]*>/g, " ").substring(0, 200).trim();
      const targetUrl = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(cleanInputForTrans)}&langpair=te|en`;

      const controller = new AbortController();
      const pTimeout = setTimeout(() => controller.abort(), 6000);
      const tRes = await fetch(targetUrl, { signal: controller.signal });
      clearTimeout(pTimeout);

      if (tRes.ok) {
        const tJson: any = await tRes.json();
        const mTrans = tJson.matches?.[0]?.translation || tJson.responseData?.translatedText;
        if (mTrans && mTrans.trim() && !mTrans.includes("IS AN INVALID") && !mTrans.includes("MYMEMORY WARNING")) {
          translated = mTrans.trim();
          console.log(`[AI Image Studio] MyMemory translated prompt to English: "${translated}"`);
        }
      }
    } catch (tErr: any) {
      console.log("MyMemory translation fallback failed:", tErr.message || tErr);
    }
  }

  if (!translated) {
    const englishOnly = prompt.replace(/[^\x00-\x7F]/g, " ").replace(/\s+/g, " ").trim();
    if (englishOnly.length > 8) {
      translated = englishOnly;
    } else {
      translated = "beautiful natural scenery dramatic cinematic sunset photography landscape";
    }
    console.log(`[AI Image Studio] Both translation tools failed. Using safe ASCII fallback: "${translated}"`);
  }

  return translated;
}

/**
 * Translates a Telugu title overlay into a short, punchy English banner
 * phrase suitable for image-generator text rendering. Ported as-is.
 */
async function translateOverlayToEnglish(env: Env, overlay: string): Promise<string> {
  let cleanOverlay = overlay;
  try {
    console.log(`[AI Image Studio] Translating Telugu title overlay "${cleanOverlay}" to brief English...`);
    const overlayTrans = await generateWithGemini(
      env,
      `Translate this Telugu text into a highly-focused, short, punchy English title (maximum 3 to 5 words max, suitable for a text banner overlay on a YouTube thumbnail). Keep it extremely concise so that an image generator can paint it perfectly. Return ONLY the direct translation, nothing else: "${cleanOverlay}"`,
      false,
      "You are an expert bilingual subtitle designer. Your task is to translate any Telugu title or phrase into a very short, crisp, high-impact English title under 4-5 words max. Never write any extra text, quotes, or explanations. Return strictly the short translated English words in uppercase."
    );
    if (overlayTrans && overlayTrans.trim()) {
      return overlayTrans.trim().replace(/["']/g, "");
    }

    // Fallback: MyMemory translation API
    const targetUrl = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(cleanOverlay)}&langpair=te|en`;
    const tRes = await fetch(targetUrl);
    if (tRes.ok) {
      const tJson: any = await tRes.json();
      const mTrans = tJson.responseData?.translatedText;
      if (mTrans && mTrans.trim() && !mTrans.includes("IS AN INVALID")) {
        return mTrans.trim().replace(/["']/g, "").substring(0, 40);
      }
    }
  } catch (err: any) {
    console.warn("Could not translate Telugu overlay text: ", err.message || err);
  }
  return cleanOverlay;
}

/**
 * Combined version of translatePromptToEnglish + translateOverlayToEnglish:
 * when BOTH the scene prompt and a title overlay need Telugu->English
 * translation (the common case for featured/thumbnail images), this does it
 * in a single Gemini call with structured JSON output instead of two fully
 * separate calls — each of which internally retries up to 5 models x 3
 * attempts before falling back. Halving the number of top-level Gemini
 * calls roughly halves the worst-case retry cascade time for this step.
 *
 * Falls back to the original two separate (already-robust, multi-fallback)
 * functions if the combined call fails for any reason, so reliability is
 * unchanged — this is purely a latency optimization.
 */
async function translatePromptAndOverlayTogether(
  env: Env,
  prompt: string,
  overlay: string
): Promise<{ scenePrompt: string; overlayText: string }> {
  try {
    const { Type } = await import("@google/genai");
    const raw = await generateWithGemini(
      env,
      `Scene/topic to describe: "${prompt}"\nTitle overlay to translate: "${overlay}"`,
      true,
      "You are a bilingual English-Telugu creative director for photorealistic AI image generation. Given a Telugu scene/topic and a Telugu title overlay, produce: (1) a single-sentence, highly descriptive, realistic English photography prompt (camera lens, DSLR, cinematic natural lighting) representing the scene, and (2) a very short, crisp, high-impact English translation of the title overlay (max 4-5 words, uppercase, no quotes, suitable for a YouTube-thumbnail-style text banner). Return ONLY the JSON object, nothing else.",
      {
        type: Type.OBJECT,
        properties: {
          scenePrompt: { type: Type.STRING, description: "Descriptive English photography prompt for the scene." },
          overlayText: { type: Type.STRING, description: "Short, punchy, uppercase English title (max 4-5 words)." },
        },
        required: ["scenePrompt", "overlayText"],
      }
    );

    const parsed = JSON.parse(raw);
    if (parsed?.scenePrompt && parsed?.overlayText) {
      return {
        scenePrompt: String(parsed.scenePrompt).trim(),
        overlayText: String(parsed.overlayText).trim().replace(/["']/g, ""),
      };
    }
    throw new Error("Combined translation response missing expected fields.");
  } catch (err: any) {
    console.warn(
      "[AI Image Studio] Combined prompt+overlay translation failed, falling back to two separate calls:",
      err.message || err
    );
    const [scenePrompt, overlayText] = await Promise.all([
      translatePromptToEnglish(env, prompt),
      translateOverlayToEnglish(env, overlay),
    ]);
    return { scenePrompt, overlayText };
  }
}

/**
 * Timeout/retry profile for the image-gen chain. "full" is the original
 * behavior (used by the manual editor, where a person is waiting and a
 * slow-but-successful generation beats a fast failure). "fast" is used by
 * the news-engine cron cycle, which runs unattended and needs to stay
 * comfortably within Workers' free-tier execution budget even when
 * generating images for multiple articles in one cycle — it trades a bit
 * of generation success-rate for predictable, bounded cycle time.
 */
export type ImageGenTimeoutProfile = "full" | "fast";

interface TimeoutSettings {
  nvidiaModelCount: number;
  nvidiaSeedAttempts: number;
  nvidiaTimeoutMs: number;
  pollinationsFluxTimeoutMs: number;
  pollinationsFastTimeoutMs: number;
}

const TIMEOUT_PROFILES: Record<ImageGenTimeoutProfile, TimeoutSettings> = {
  full: {
    nvidiaModelCount: 2,
    nvidiaSeedAttempts: 2,
    // Was 90000ms. NVIDIA NIM FLUX generations normally finish well inside
    // 30s — a genuine 90s hang mostly just meant a stuck request got fully
    // waited out on EVERY one of the 2 models x 2 seed attempts (worst case
    // ~6 minutes) before ever reaching Pollinations/Unsplash. 35s keeps
    // comfortable headroom for a slow-but-real response while cutting that
    // worst case to ~2.3 minutes. Same models, same prompts, same attempt
    // count — this doesn't change generation quality, only how long a truly
    // stuck request is tolerated before moving on.
    nvidiaTimeoutMs: 35000,
    pollinationsFluxTimeoutMs: 18000,
    pollinationsFastTimeoutMs: 10000,
  },
  fast: {
    // One model, one attempt, much shorter timeouts — keeps the news-engine
    // cron cycle's total wall-clock time bounded even with 1-2 articles per
    // cycle each generating an image. Falls through to Pollinations (also
    // shortened) and then the Unsplash safety-net quickly if NVIDIA doesn't
    // respond promptly, rather than potentially spending minutes per image.
    nvidiaModelCount: 1,
    nvidiaSeedAttempts: 1,
    nvidiaTimeoutMs: 20000,
    pollinationsFluxTimeoutMs: 12000,
    pollinationsFastTimeoutMs: 8000,
  },
};

/**
 * Splits a raw API-key field into a clean list of keys. Supports a single
 * key (unchanged, existing behavior) as well as multiple keys separated by
 * commas and/or newlines, so an admin can paste several NVIDIA NIM keys as
 * fallbacks — if one is rate-limited or out of quota, generation rotates to
 * the next key immediately instead of failing (or worse, burning the full
 * per-attempt timeout on a key that was never going to succeed).
 */
function parseApiKeyList(raw: string | undefined | null): string[] {
  if (!raw) return [];
  return raw
    .split(/[\n,]+/)
    .map((k) => k.trim())
    .filter(Boolean);
}

/**
 * Attempts NVIDIA NIM (FLUX.1-schnell / FLUX.1-dev) image generation.
 * Returns a data URL on success, or null to fall through to the next provider.
 */
async function tryNvidiaGeneration(
  nvidiaKeyField: string,
  enhancedPrompt: string,
  settings: TimeoutSettings
): Promise<string | null> {
  const nvidiaModels = ["black-forest-labs/flux.1-schnell", "black-forest-labs/flux.1-dev"].slice(
    0,
    settings.nvidiaModelCount
  );
  const keyList = parseApiKeyList(nvidiaKeyField);
  if (keyList.length === 0) return null;

  for (const model of nvidiaModels) {
    let keyIndex = 0;
    let nvidiaKey = keyList[keyIndex];
    for (let seedAttempt = 1; seedAttempt <= settings.nvidiaSeedAttempts; seedAttempt++) {
      try {
        const genaiUrl = `https://ai.api.nvidia.com/v1/genai/${model}`;
        console.log(
          `[AI Image Studio] Trying Direct HTTP POST to NVIDIA NIM endpoint: ${genaiUrl} (attempt ${seedAttempt}/${settings.nvidiaSeedAttempts}, model: ${model})...`
        );

        const payload = {
          prompt: enhancedPrompt,
          seed: Math.floor(Math.random() * 1000000),
        };

        const nvController1 = new AbortController();
        const nvTimeoutId1 = setTimeout(() => nvController1.abort(), settings.nvidiaTimeoutMs);

        let nvRes: Response | undefined;
        try {
          nvRes = await fetch(genaiUrl, {
            method: "POST",
            headers: {
              Accept: "application/json",
              "Content-Type": "application/json",
              Authorization: `Bearer ${nvidiaKey}`,
            },
            body: JSON.stringify(payload),
            signal: nvController1.signal,
          });
        } finally {
          clearTimeout(nvTimeoutId1);
        }

        if (nvRes && nvRes.status === 422) {
          console.log("[AI Image Studio] NIM payload formatting updated.");
          const nvController2 = new AbortController();
          const nvTimeoutId2 = setTimeout(() => nvController2.abort(), settings.nvidiaTimeoutMs);
          try {
            nvRes = await fetch(genaiUrl, {
              method: "POST",
              headers: {
                Accept: "application/json",
                "Content-Type": "application/json",
                Authorization: `Bearer ${nvidiaKey}`,
              },
              body: JSON.stringify({
                text_prompts: [{ text: enhancedPrompt }],
                seed: Math.floor(Math.random() * 100000),
                steps: model.includes("schnell") ? 4 : 25,
              }),
              signal: nvController2.signal,
            });
          } finally {
            clearTimeout(nvTimeoutId2);
          }
        }

        if (nvRes && nvRes.ok) {
          const nvData: any = await nvRes.json();
          console.log(`[AI Image Studio] NIM outcome keys: ${Object.keys(nvData)}`);

          let base64Data = "";
          if (nvData.artifacts?.[0]?.base64) {
            base64Data = nvData.artifacts[0].base64;
          } else if (nvData.data?.[0]?.b64_json) {
            base64Data = nvData.data[0].b64_json;
          } else if (nvData.image) {
            base64Data = nvData.image;
          }

          if (base64Data) {
            if (isLikelyBlankImage(base64Data)) {
              console.warn("[AI Image Studio] Direct NIM candidate was likely blank, retrying...");
              continue;
            }
            console.log("[AI Image Studio] Direct NIM generation completed.");
            return await toDataUrl(base64Data);
          } else if (nvData.data?.[0]?.url) {
            console.log("[AI Image Studio] Direct NIM URL checked.");
            return nvData.data[0].url;
          }
        } else {
          const nvStatus = nvRes ? nvRes.status : 0;
          console.log(`[AI Image Studio] Direct NIM attempt logged (${nvStatus}). Standard backup mechanisms are engaged.`);
          // 401 (bad key), 402 (out of credits), and 429 (rate-limited) mean
          // THIS key won't succeed no matter how many more times we retry it
          // — rotate to the next fallback key right away rather than
          // burning the remaining seed attempts (and their full timeouts)
          // against a key that's already known-dead for this request.
          if ((nvStatus === 401 || nvStatus === 402 || nvStatus === 429) && keyIndex < keyList.length - 1) {
            keyIndex++;
            nvidiaKey = keyList[keyIndex];
            console.log(`[AI Image Studio] Key ${keyIndex} rate-limited/unauthorized, rotating to fallback key ${keyIndex + 1}/${keyList.length}.`);
          }
        }
      } catch {
        console.log("[AI Image Studio] Direct NIM handler bypass.");
      }
    }
  }
  return null;
}

/**
 * Attempts Pollinations image generation (flux model, then fast default).
 * Returns base64 image data, or empty string to fall through.
 */
async function tryPollinationsGeneration(enhancedPrompt: string, settings: TimeoutSettings): Promise<string> {
  let optimizedPrompt = enhancedPrompt;
  if (optimizedPrompt.length > 800) {
    optimizedPrompt = optimizedPrompt.substring(0, 800).trim();
  }
  const cleanPromptForPollination = optimizedPrompt.replace(/[^\w\s\-,()]/g, " ").replace(/\s+/g, " ").trim();

  console.log(`[Meta AI Proxy] Generating via Pollinations API for prompt: ${cleanPromptForPollination}`);

  let imageBase64 = "";

  // Attempt 1: model=flux (18s timeout)
  try {
    const pollinationUrl = `https://image.pollinations.ai/prompt/${encodeURIComponent(cleanPromptForPollination)}?width=1024&height=576&nologo=true&seed=${Math.floor(Math.random() * 1000000)}&model=flux`;
    console.log(`[AI Image Studio] Pollinations Attempt 1 (model=flux): ${pollinationUrl}`);

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), settings.pollinationsFluxTimeoutMs);
    const pFetch = await fetch(pollinationUrl, { signal: controller.signal });
    clearTimeout(timeoutId);

    if (pFetch.ok) {
      const contentType = pFetch.headers.get("content-type") || "";
      if (contentType.startsWith("image/")) {
        const arrayBuffer = await pFetch.arrayBuffer();
        if (arrayBuffer.byteLength >= 1000) {
          imageBase64 = Buffer.from(arrayBuffer).toString("base64");
          console.log("[AI Image Studio] Pollinations Flux succeeded!");
        } else {
          console.warn(`[AI Image Studio] Pollinations returned a suspiciously small image (${arrayBuffer.byteLength} bytes)`);
        }
      } else {
        console.warn(`[AI Image Studio] Pollinations returned non-image content-type: "${contentType}"`);
      }
    } else {
      console.warn(`[AI Image Studio] Pollinations response status: ${pFetch.status}`);
    }
  } catch (pErr: any) {
    console.warn("[AI Image Studio] Pollinations flux attempt 1 failed or timed out:", pErr.message || pErr);
  }

  // Attempt 2: fast default model (10s timeout)
  if (!imageBase64) {
    try {
      const pollinationUrlFast = `https://image.pollinations.ai/prompt/${encodeURIComponent(cleanPromptForPollination)}?width=1024&height=576&nologo=true&seed=${Math.floor(Math.random() * 1000000)}`;
      console.log(`[AI Image Studio] Pollinations Attempt 2 (fast default): ${pollinationUrlFast}`);

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), settings.pollinationsFastTimeoutMs);
      const pFetch = await fetch(pollinationUrlFast, { signal: controller.signal });
      clearTimeout(timeoutId);

      if (pFetch.ok) {
        const contentType = pFetch.headers.get("content-type") || "";
        if (contentType.startsWith("image/")) {
          const arrayBuffer = await pFetch.arrayBuffer();
          if (arrayBuffer.byteLength >= 1000) {
            imageBase64 = Buffer.from(arrayBuffer).toString("base64");
            console.log("[AI Image Studio] Pollinations Fast Default succeeded!");
          }
        }
      }
    } catch (pErr2: any) {
      console.warn("[AI Image Studio] Pollinations fast default attempt 2 failed or timed out:", pErr2.message || pErr2);
    }
  }

  return imageBase64;
}

/**
 * Main entry point, ported from the body of server.ts's
 * POST /api/articles/generate-image handler.
 */
export async function generateImage(env: Env, params: GenerateImageParams): Promise<GenerateImageResult> {
  const { prompt, isFeatured, titleOverlay, timeoutProfile = "full" } = params;
  if (!prompt) {
    return { success: false, error: "Image prompt is required." };
  }

  const settings = TIMEOUT_PROFILES[timeoutProfile];
  const keys = await getAIKeys(env);

  // Translate Telugu/non-ASCII prompt text (and title overlay, if present)
  // to English. When both need translation, do it in one combined Gemini
  // call instead of two fully separate ones (see
  // translatePromptAndOverlayTogether for why).
  let englishPrompt = prompt;
  const hasTelugu = /[^\x00-\x7F]/.test(prompt);

  let cleanOverlay = titleOverlay ? String(titleOverlay).replace(/<\/?[^>]+(>|$)/g, "").trim() : "";
  if (cleanOverlay.length > 50) {
    cleanOverlay = cleanOverlay.substring(0, 47) + "...";
  }
  const overlayNeedsTranslation = cleanOverlay && /[^\x00-\x7F]/.test(cleanOverlay);

  if (hasTelugu && overlayNeedsTranslation) {
    const combined = await translatePromptAndOverlayTogether(env, prompt, cleanOverlay);
    englishPrompt = combined.scenePrompt;
    cleanOverlay = combined.overlayText;
  } else {
    if (hasTelugu) {
      englishPrompt = await translatePromptToEnglish(env, prompt);
    }
    if (overlayNeedsTranslation) {
      cleanOverlay = await translateOverlayToEnglish(env, cleanOverlay);
    }
  }

  let enhancedPrompt = englishPrompt;
  if (isFeatured) {
    const overlayText = cleanOverlay
      ? `The image MUST prominently feature the large superimposed text "${cleanOverlay.toUpperCase()}" rendered in a bold, modern, highly legible white sans-serif font, styled similar to a viral YouTube thumbnail. `
      : "";
    enhancedPrompt = `A high-impact, stunning YouTube thumbnail style graphic, designed for Google Discover. It must incorporate vivid, bold colors, high contrast, and cinematic lighting. ${overlayText}The main background visual should be hyper-realistic and contextually relevant based on this concept: ${englishPrompt}. 8k resolution, photorealistic, highly polished, eye-catching composition.`;
  } else if (!enhancedPrompt.toLowerCase().includes("photography")) {
    enhancedPrompt = `${englishPrompt}, hyper-realistic photography, award-winning photorealistic image, cinematic natural soft lighting, extreme detail, 8k resolution, highly polished`;
  }

  try {
    // 0. NVIDIA NIM first, if configured.
    if (keys.nvidia) {
      console.log(`[AI Image Studio] Attempting image generation via NVIDIA NIM API (profile: ${timeoutProfile})...`);
      const nvidiaResult = await tryNvidiaGeneration(keys.nvidia, enhancedPrompt, settings);
      if (nvidiaResult) {
        return { success: true, imageUrl: nvidiaResult };
      }
    }

    // 1. Pollinations fallback.
    const imageBase64 = await tryPollinationsGeneration(enhancedPrompt, settings);
    if (imageBase64) {
      return { success: true, imageUrl: await toDataUrl(imageBase64) };
    }

    // 2. Unsplash as the final, always-available fallback.
    console.warn(
      "[AI Image Studio] All image generation APIs failed. Utilizing high-quality Unsplash dynamic imagery as a supreme resilient fallback."
    );
    const keywords = cleanOverlay || englishPrompt || DEFAULT_IMAGE_FALLBACK_KEYWORDS;
    const cleanKeywordsForUrl =
      keywords.replace(/[^\w\s]/g, " ").replace(/\s+/g, ",").substring(0, 50) || "technology";

    const unsplashUrl = `https://images.unsplash.com/featured/800x500/?${encodeURIComponent(cleanKeywordsForUrl)}`;
    return { success: true, imageUrl: unsplashUrl };
  } catch (error: any) {
    console.error("Image generation route fatal error:", error);
    return { success: false, error: error.message || "Internal server error" };
  }
}

// src/routes/image.ts
//
// Port of two image-related routes from server.ts:
//   - POST /generate-image   (delegates to services/image-gen.ts)
//   - GET  /proxy-image      (CORS-safe image proxy with Unsplash fallback)

import { Hono } from "hono";
import type { Env } from "../types";
import { generateImage } from "../services/image-gen";
import { generateImageAltAndCaption } from "../services/gemini";
import { bufferFromImageUrl } from "../lib/image-fetch";
import { rateLimit } from "../middleware/rate-limit";
import { sanitizeErrorMessage } from "../lib/sanitize";
import { adminAuth } from "../middleware/admin-auth";
import { resolveSanityContext } from "../lib/kv-store";
import { uploadImageBufferToSanity } from "../services/sanity";

const image = new Hono<{ Bindings: Env }>();

/**
 * Full "generate one article image" flow: generates the image, then
 * best-effort captions/alt-texts it via Gemini vision, then hosts it on
 * Sanity if it came back as a data: URL (bots fetching og:image can't read
 * data: URIs). Extracted out of the HTTP route below so the automation
 * pipeline (src/lib/automation-pipeline.ts) can generate feature + body
 * images directly, one at a time, without going through adminAuth/HTTP.
 */
export async function generateArticleImage(
  env: Env,
  opts: { prompt: string; isFeatured?: boolean; titleOverlay?: string; language?: "english" | "telugu" },
  sanityBodyForContext: any = {}
): Promise<{ imageUrl: string; caption: string; altText: string }> {
  const result = await generateImage(env, opts);
  if (!result.success) {
    throw new Error(result.error || "Image generation failed.");
  }

  let imageUrl = result.imageUrl!;
  let caption = "";
  let altText = "";
  try {
    const { buffer, mimeType } = await bufferFromImageUrl(imageUrl);
    const vision = await generateImageAltAndCaption(env, buffer, mimeType, undefined, opts.language || "telugu");
    caption = vision.caption;
    altText = vision.altText;

    if (imageUrl.startsWith("data:")) {
      const sanityCtx = await resolveSanityContext(env, sanityBodyForContext);
      const hostedUrl = await uploadImageBufferToSanity(sanityCtx, buffer, mimeType);
      if (hostedUrl) imageUrl = hostedUrl;
    }
  } catch (capErr: any) {
    console.warn("[Generate Image] Caption generation skipped:", sanitizeErrorMessage(capErr));
  }

  return { imageUrl, caption, altText };
}

// ---------------------------------------------------------------------------
// POST /api/articles/generate-image
// ---------------------------------------------------------------------------
image.post("/generate-image", adminAuth, rateLimit("generate-image", { perIpLimit: 5, globalLimit: 100 }), async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const { prompt, isFeatured, titleOverlay } = body || {};

  if (!prompt) {
    return c.json({ error: "Image prompt is required." }, 400);
  }

  try {
    const { imageUrl, caption, altText } = await generateArticleImage(c.env, { prompt, isFeatured, titleOverlay }, body);
    return c.json({ success: true, imageUrl, caption, altText });
  } catch (err: any) {
    return c.json({ error: err.message || "Internal server error" }, 500);
  }
});

// ---------------------------------------------------------------------------
// GET /api/proxy-image
// Note: mounted at the bare /api path (not under /api/articles) in
// src/index.ts, matching the original server.ts route path exactly.
// ---------------------------------------------------------------------------
image.get("/proxy-image", async (c) => {
  const url = c.req.query("url");
  if (!url) {
    return c.json({ error: "URL is required" }, 400);
  }

  console.log(`Proxied image request: ${url}`);
  try {
    const response = await fetch(url, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/115.0.0.0 Safari/537.36",
      },
    });

    if (response.ok) {
      const contentType = response.headers.get("content-type");
      const buffer = await response.arrayBuffer();
      return new Response(buffer, {
        headers: {
          "Content-Type": contentType || "image/jpeg",
          "Cache-Control": "public, max-age=86400",
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, OPTIONS",
        },
      });
    } else {
      console.warn(`[Proxy Image] Remote fetch failed with status ${response.status} for ${url}. Fetching premium fallback...`);
    }
  } catch (err: any) {
    console.warn(`[Proxy Image] Direct proxy exception for ${url}:`, err.message || err);
  }

  // Graceful fallback to a reliable Unsplash photo.
  try {
    const fallbackUrl = "https://images.unsplash.com/photo-1620712943543-bcc4688e7485?auto=format&fit=crop&q=60&w=600";
    const fallbackRes = await fetch(fallbackUrl);
    if (fallbackRes.ok) {
      const contentType = fallbackRes.headers.get("content-type") || "image/jpeg";
      const buffer = await fallbackRes.arrayBuffer();
      return new Response(buffer, {
        headers: {
          "Content-Type": contentType,
          "Cache-Control": "public, max-age=86400",
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, OPTIONS",
        },
      });
    }
  } catch (fbErr: any) {
    console.error("[Proxy Image] Fallback fetch failed:", fbErr.message || fbErr);
  }

  return c.text("Image not found", 404);
});

export default image;

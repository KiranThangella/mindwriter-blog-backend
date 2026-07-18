// src/routes/assets.ts
//
// Port of Sanity asset routes from server.ts:
//   - POST /upload-asset             (was: upload.single("file") -> req.file)
//   - POST /list-assets
//   - POST /delete-asset
//   - POST /generate-alt-text        (file OR url input)
//   - POST /generate-image-prompts
//
// Key change: multer's `upload.single("file")` + `req.file.buffer` is
// replaced by Hono's native `await c.req.formData()` + `file.arrayBuffer()`.
// Workers have no Node streams, so this is the standard replacement and
// requires no extra dependency.

import { Hono } from "hono";
import { Type } from "@google/genai";
import type { Env } from "../types";
import { resolveSanityContext, getAIKeys } from "../lib/kv-store";
import { getSanityClient } from "../services/sanity";
import { generateWithGemini, generateImageAltAndCaption } from "../services/gemini";
import { extractAndParseJsonObject } from "../lib/json-extract";
import { sanitizeErrorMessage } from "../lib/sanitize";
import { rateLimit } from "../middleware/rate-limit";
import { bufferFromImageUrl } from "../lib/image-fetch";
import { adminAuth } from "../middleware/admin-auth";

const assets = new Hono<{ Bindings: Env }>();
assets.use("*", adminAuth);

// ---------------------------------------------------------------------------
// POST /api/articles/upload-asset
// ---------------------------------------------------------------------------
assets.post("/upload-asset", async (c) => {
  try {
    const formData = await c.req.formData();
    const file = formData.get("file") as File | null;

    // Sanity context can also arrive as form fields alongside the file.
    const bodyForCtx: any = {
      projectId: formData.get("projectId")?.toString(),
      dataset: formData.get("dataset")?.toString(),
      token: formData.get("token")?.toString(),
    };
    const sanityCtx = await resolveSanityContext(c.env, bodyForCtx);
    const keyword = formData.get("keyword")?.toString() || "";

    if (!sanityCtx.projectId || !sanityCtx.token || !file) {
      return c.json({ error: "Missing Sanity credentials (ID or Write Token) or image file." }, 400);
    }

    const writeClient = getSanityClient(sanityCtx, false);
    const fileBuffer = Buffer.from(await file.arrayBuffer());

    console.log(`Uploading asset to Sanity Project ${sanityCtx.projectId}: ${file.name}`);

    const asset = await writeClient.assets.upload("image", fileBuffer, {
      filename: file.name,
      contentType: file.type,
    });

    console.log("Asset uploaded successfully:", asset._id);

    // Always generate real, image-specific alt-text + caption for the
    // uploaded image (rather than leaving alt as the raw filename or a
    // generic string).
    const { altText, caption } = await generateImageAltAndCaption(c.env, fileBuffer, file.type, keyword);

    return c.json({ success: true, assetId: asset._id, url: asset.url, altText, caption });
  } catch (error: any) {
    console.error("Asset upload error:", error);
    return c.json({ error: `Failed to upload image to Sanity: ${error.message || error}` }, 500);
  }
});

// ---------------------------------------------------------------------------
// POST /api/articles/list-assets
// ---------------------------------------------------------------------------
assets.post("/list-assets", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const sanityCtx = await resolveSanityContext(c.env, body);

  if (!sanityCtx.projectId || !sanityCtx.token) {
    return c.json({ error: "Missing Sanity Project ID or Authorization Token." }, 400);
  }

  try {
    const listClient = getSanityClient(sanityCtx, false);

    console.log(`Fetching previous image assets from Sanity project ${sanityCtx.projectId}...`);

    const assetsList = await listClient.fetch(`*[_type == "sanity.imageAsset"] | order(_createdAt desc) {
      _id,
      url,
      originalFilename,
      size,
      mimeType,
      _createdAt,
      metadata {
        dimensions
      }
    }`);

    return c.json({ success: true, assets: assetsList });
  } catch (error: any) {
    console.error("Sanity asset fetch error:", error);
    return c.json({ error: `Failed to list images from Sanity: ${error.message || error}` }, 500);
  }
});

// ---------------------------------------------------------------------------
// POST /api/articles/delete-asset
// ---------------------------------------------------------------------------
assets.post("/delete-asset", async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const sanityCtx = await resolveSanityContext(c.env, body);
    const { assetId } = body || {};

    if (!sanityCtx.projectId || !sanityCtx.token || !assetId) {
      return c.json({ error: "Missing Sanity credentials or asset ID." }, 400);
    }
    const deleteClient = getSanityClient(sanityCtx, false);

    console.log(`Checking references and deleting asset from Sanity Project ${sanityCtx.projectId}: ${assetId}`);

    try {
      const query = `*[references($assetId)]`;
      const referencingDocs = await deleteClient.fetch(query, { assetId });

      if (referencingDocs && referencingDocs.length > 0) {
        console.log(`Found ${referencingDocs.length} referencing documents. Automatically unlinking references...`);
        const tx = deleteClient.transaction();

        for (const doc of referencingDocs) {
          const pathsToUnset: string[] = [];

          function findRefPaths(obj: any, currentPath = "") {
            if (!obj || typeof obj !== "object") return;

            if (Array.isArray(obj)) {
              obj.forEach((item, index) => {
                if (item && item.asset && item.asset._ref === assetId) {
                  pathsToUnset.push(`${currentPath}[${index}]`);
                } else if (item && item._ref === assetId) {
                  pathsToUnset.push(`${currentPath}[${index}]`);
                } else {
                  findRefPaths(item, `${currentPath}[${index}]`);
                }
              });
            } else {
              for (const key of Object.keys(obj)) {
                const val = obj[key];
                const nextPath = currentPath ? `${currentPath}.${key}` : key;
                if (val && typeof val === "object") {
                  if (val.asset && val.asset._ref === assetId) {
                    pathsToUnset.push(nextPath);
                  } else if (val._ref === assetId) {
                    pathsToUnset.push(nextPath);
                  } else {
                    findRefPaths(val, nextPath);
                  }
                }
              }
            }
          }

          findRefPaths(doc);

          if (pathsToUnset.length > 0) {
            console.log(`Unlinking keys in doc (${doc._id}):`, pathsToUnset);
            tx.patch(doc._id, (p) => p.unset(pathsToUnset));
          }
        }

        await tx.commit();
        console.log("Successfully cleared all references.");
      }
    } catch (refErr: any) {
      console.warn("Could not query or clear references automatically, proceeding with direct delete attempt:", refErr);
    }

    await deleteClient.delete(assetId);

    console.log(`Asset ${assetId} deleted successfully.`);

    return c.json({ success: true, message: "Asset successfully deleted from Sanity CDN." });
  } catch (error: any) {
    console.error("Asset deletion error:", error);
    let details = "";
    if (error.response && error.response.body) {
      if (error.response.body.message) {
        details = ` - ${error.response.body.message}`;
      } else if (error.response.body.error && error.response.body.error.description) {
        details = ` - ${error.response.body.error.description}`;
      } else if (typeof error.response.body === "string") {
        details = ` - ${error.response.body}`;
      } else if (error.response.body.description) {
        details = ` - ${error.response.body.description}`;
      }
    }
    const errMsg = `Failed to delete image from Sanity: ${error.message || error}${details}`;
    return c.json({ error: errMsg }, 500);
  }
});

// ---------------------------------------------------------------------------
// POST /api/articles/generate-alt-text
// ---------------------------------------------------------------------------
assets.post("/generate-alt-text", rateLimit("generate-alt-text", { perIpLimit: 8, globalLimit: 150 }), async (c) => {
  try {
    const keys = await getAIKeys(c.env);
    if (!keys.gemini) {
      return c.json({ error: "Gemini API key is not configured on the server." }, 503);
    }

    const contentType = c.req.header("content-type") || "";
    let buffer: Buffer;
    let mimeType: string;
    let keyword = "";

    if (contentType.includes("multipart/form-data")) {
      const formData = await c.req.formData();
      const file = formData.get("file") as File | null;
      const url = formData.get("url")?.toString();
      keyword = formData.get("keyword")?.toString() || "";

      if (file) {
        buffer = Buffer.from(await file.arrayBuffer());
        mimeType = file.type;
      } else if (url) {
        const result = await bufferFromImageUrl(url);
        buffer = result.buffer;
        mimeType = result.mimeType;
      } else {
        return c.json({ error: "Either file or url parameter is required." }, 400);
      }
    } else {
      const body = await c.req.json().catch(() => ({}));
      const { url } = body || {};
      keyword = body?.keyword || "";
      if (!url) {
        return c.json({ error: "Either file or url parameter is required." }, 400);
      }
      const result = await bufferFromImageUrl(url);
      buffer = result.buffer;
      mimeType = result.mimeType;
    }

    const { altText, caption } = await generateImageAltAndCaption(c.env, buffer, mimeType, keyword);

    return c.json({ success: true, altText, caption });
  } catch (error: any) {
    console.error("Alt-text endpoint status:", sanitizeErrorMessage(error));
    return c.json({ error: `Failed to generate alt-text: ${sanitizeErrorMessage(error)}` }, 500);
  }
});

// ---------------------------------------------------------------------------
// POST /api/articles/generate-image-prompts
// ---------------------------------------------------------------------------
/**
 * Generates 4 image scenarios (featured + content1/2/3 for upper/middle/
 * lower body placement) for an article. Extracted out of the HTTP route so
 * the automation pipeline can call it directly without adminAuth/HTTP.
 */
export async function generateImagePrompts(env: Env, title: string, content: string): Promise<any> {
  const systemInstruction = `
    You are an expert AI image prompting designer and visual storyteller, obsessed with high click-through rates and visual engagement. Based on the provided article content (which might be in Telugu or English), design 4 extremely powerful, visually arresting, and click-worthy image scenarios.
    Your analysis MUST carefully select visual styles that flawlessly align with the article's narrative context, emotional tone, and are guaranteed to stop the user from scrolling.
    Each of the 4 scenarios MUST be designed as beautiful, award-winning, hyper-realistic, high-contrast, professional photography.

    CRITICAL IMAGE ENGAGEMENT RULES:
    - PRIORITIZE high-contrast lighting, vibrant but natural color palettes, and intense focus on the main subject.
    - USE dramatic angles and compositions that draw the eye immediately (e.g., intense close-ups, dynamic action, powerful metaphors, or striking symmetry).
    - Ensure the composition creates instant intrigue and emotional connection.
    - AVOID flat, dull, cluttered, or overly generic stock imagery.

    For each scenario, generate:
    1. A highly descriptive English prompt optimized for state-of-the-art AI image generators (like Flux, Midjourney, or Stable Diffusion). The prompt must enforce realistic details, photorealism, professional DSLR cameras (e.g. "captured on 85mm lens, f/1.8, cinematic dramatic deep lighting, highly detailed, photorealistic 8k, realistic subjects, powerful bokeh, intense focal depth, vibrant composition, expert lighting, no cartoon styles, no paintings, no drawings, no abstract vector sketches").
    2. A brief, elegant Telugu description/caption explaining how this image fits and supports the Telugu content.
    3. A brief, elegant English description/caption as an alternative.
    4. "teluguPlacement": A precise strategic recommendation in Telugu explaining exactly where to position the image inside the article structure (e.g., prominently featured at the start, beneath a specific paragraph talking about a concept, or near the final powerful conclusion) and why this visually arresting design perfectly matches that specific chunk of content to boost user dwell time.
    5. "englishPlacement": A precise strategic recommendation in English explaining exactly where to place this image inside the layout relative to the text content and why it fits there to maximize impact.

    Return a JSON object with exactly these keys:
    * "featured": an object with "prompt", "teluguDescription", "englishDescription", "teluguPlacement", and "englishPlacement"
    * "content1": an object with "prompt", "teluguDescription", "englishDescription", "teluguPlacement", and "englishPlacement" (intended for Upper section)
    * "content2": an object with "prompt", "teluguDescription", "englishDescription", "teluguPlacement", and "englishPlacement" (intended for Middle section)
    * "content3": an object with "prompt", "teluguDescription", "englishDescription", "teluguPlacement", and "englishPlacement" (intended for Lower/Concluding section)
    
    Do NOT include any external explanation or conversational remarks; return ONLY this JSON structure.
  `;

  const textResult = await generateWithGemini(env, `Article Title: ${title || "Untitled"}\n\nArticle Content:\n${content}`, true, systemInstruction);
  if (!textResult.includes("{")) {
    throw new Error("Gemini did not return JSON for image prompts.");
  }
  return extractAndParseJsonObject(textResult);
}

assets.post("/generate-image-prompts", rateLimit("generate-image-prompts", { perIpLimit: 5, globalLimit: 100 }), async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const { title, content } = body || {};
  if (!content) {
    return c.json({ error: "Article content is required to generate prompts." }, 400);
  }

  const keys = await getAIKeys(c.env);
  if (!keys.gemini) {
    return c.json({ error: "Gemini server-side client is not configured." }, 500);
  }

  try {
    console.log(`Generating matching image prompts for article: "${title || "Untitled"}"...`);
    const parsedPrompts = await generateImagePrompts(c.env, title, content);
    return c.json({ success: true, prompts: parsedPrompts });
  } catch (error: any) {
    console.error("Image prompt generation status:", sanitizeErrorMessage(error));
    return c.json({ error: `Failed to generate image prompts: ${sanitizeErrorMessage(error)}` }, 500);
  }
});

export default assets;

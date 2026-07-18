// src/services/sanity.ts
//
// Sanity client wrapper + the htmlToBlocks converter. @sanity/client is
// fetch-based under the hood, so it works on Workers as-is with
// nodejs_compat enabled. Logic ported unchanged from server.ts; only the
// config source changed (resolveSanityContext from KV instead of a
// module-level mutable object).

import { createClient, type SanityClient } from "@sanity/client";
import type { SanityContext } from "../types";

export function getSanityClient(ctx: SanityContext, useCdn = false): SanityClient {
  return createClient({
    projectId: ctx.projectId,
    dataset: ctx.dataset || "production",
    token: ctx.token,
    useCdn,
    apiVersion: "2024-03-11",
  });
}

/**
 * Uploads raw image bytes to Sanity's asset store and returns the
 * resulting CDN URL. Needed anywhere an image might start life as a
 * `data:` URI (AI-generated images — see image-gen.ts's toDataUrl) before
 * it's usable as social-share preview image: og:image (and every social
 * platform's link-preview crawler — WhatsApp, Facebook, Twitter, etc.)
 * requires a real, independently-fetchable https:// URL. A data: URI
 * embeds the bytes inline in the HTML document itself, which is fine for
 * a browser's own <img> tag but meaningless to an external crawler making
 * its own separate request — those silently fail to load it and fall
 * back to the site's generic default image instead.
 */
export async function uploadImageBufferToSanity(
  ctx: SanityContext,
  buffer: Buffer,
  mimeType: string
): Promise<string | null> {
  if (!ctx.projectId || !ctx.token) return null;
  try {
    const client = getSanityClient(ctx, false);
    const ext = mimeType.split("/")[1]?.split("+")[0] || "jpg";
    const asset = await client.assets.upload("image", buffer, {
      filename: `ai-generated-${Date.now()}.${ext}`,
      contentType: mimeType,
    });
    return asset?.url || null;
  } catch (err) {
    console.warn("[uploadImageBufferToSanity] Upload failed:", err);
    return null;
  }
}

export function getSanityReadClient(projectId: string, dataset: string): SanityClient {
  return createClient({
    projectId,
    dataset: dataset || "production",
    useCdn: true, // fast cached reads, no token needed
    apiVersion: "2024-03-11",
  });
}

/**
 * Converts simple HTML (from Tiptap editor or AI-generated bodyText) into
 * Sanity Portable Text blocks. Direct port of htmlToBlocks from server.ts —
 * pure string/regex logic, no Node APIs, unchanged for Workers.
 */
export function htmlToBlocks(html: string): any[] {
  if (!html || typeof html !== "string") return [];

  const blocks: any[] = [];
  const placeholders: string[] = [];
  let processedHtml = html;

  // Extract complex blocks that shouldn't be split inside.
  const matchers = [
    /<table[\s\S]*?<\/table>/gi,
    /<ul[\s\S]*?<\/ul>/gi,
    /<ol[\s\S]*?<\/ol>/gi,
    /<figure[\s\S]*?<\/figure>/gi,
  ];

  matchers.forEach((regex) => {
    processedHtml = processedHtml.replace(regex, (match) => {
      placeholders.push(match);
      return `__PLACEHOLDER_${placeholders.length - 1}__`;
    });
  });

  // Extracts src/alt/figcaption-text from a <figure>...<img.../>...<figcaption>...</figcaption></figure>
  // block (or a bare <img> tag with no figure wrapper at all). Used so
  // publishing an article never silently drops the AI-generated alt text /
  // caption that TiptapEditor already attached to the image.
  const extractImageFields = (fragment: string): { src: string; alt: string; caption: string } | null => {
    const imgTag = fragment.match(/<img\b[^>]*>/i)?.[0];
    if (!imgTag) return null;
    const srcMatch = imgTag.match(/src=["']([^"']+)["']/i);
    if (!srcMatch) return null;
    const altMatch = imgTag.match(/alt=["']([^"']*)["']/i);
    const dataCaptionMatch = imgTag.match(/data-caption=["']([^"']*)["']/i);
    const figcaptionMatch = fragment.match(/<figcaption[^>]*>([\s\S]*?)<\/figcaption>/i);
    const decodeEntities = (s: string) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");
    return {
      src: srcMatch[1],
      alt: altMatch ? decodeEntities(altMatch[1]).trim() : "",
      caption: figcaptionMatch
        ? decodeEntities(figcaptionMatch[1].replace(/<[^>]*>/g, "")).trim()
        : dataCaptionMatch
        ? decodeEntities(dataCaptionMatch[1]).trim()
        : "",
    };
  };

  const extractSanityAssetRef = (src: string): string | undefined => {
    if (!src.includes("cdn.sanity.io")) return undefined;
    const filename = src.split("/").pop() || "";
    // Sanity CDN filenames look like "<hash>-<width>x<height>.<ext>", e.g.
    // "f8a92b3c...9a-1920x1080.webp". The actual asset document _id Sanity
    // expects a reference to is "image-<hash>-<width>x<height>-<ext>" — the
    // old code did `filename.split("-")[1]`, which for that example grabs
    // "1920x1080.webp" (the dimensions+extension) instead of the hash,
    // and sent THAT to Sanity as if it were the asset's document _id.
    const match = filename.match(/^([a-f0-9]+)-(\d+x\d+)\.([a-z0-9]+)$/i);
    if (!match) return undefined;
    const [, hash, dimensions, ext] = match;
    return `image-${hash}-${dimensions}-${ext}`;
  };

  const buildImageBlock = (fields: { src: string; alt: string; caption: string }) => {
    const assetRef = extractSanityAssetRef(fields.src);
    if (!assetRef) {
      // Not a Sanity-hosted image (or the filename didn't match the
      // expected <hash>-<w>x<h>.<ext> shape) — a reference block with no
      // _ref fails the Sanity mutation for the WHOLE article, so fall
      // back to a plain HTML text block instead. Still renders fine on
      // the frontend, just not as a native Sanity "image" type.
      return {
        _type: "block",
        _key: Math.random().toString(36).substring(7),
        style: "normal",
        children: [{ _type: "span", text: `<img src="${fields.src}" alt="${fields.alt || ""}" />` }],
      };
    }
    return {
      _type: "image",
      _key: Math.random().toString(36).substring(7),
      url: fields.src,
      asset: {
        _type: "reference",
        _ref: assetRef,
      },
      alt: fields.alt || undefined,
      caption: fields.caption || undefined,
    };
  };

  // Split on top-level tags.
  const parts = processedHtml.split(/(?=<(?:p|h[1-6]|blockquote|div|img|__PLACEHOLDER_))/i);

  parts.forEach((part) => {
    let finalPart = part;
    let isComplexBlock = false;
    let restoredFigureOrList = "";

    if (finalPart.includes("__PLACEHOLDER_")) {
      finalPart = finalPart.replace(/__PLACEHOLDER_(\d+)__/g, (m, index) => {
        isComplexBlock = true;
        restoredFigureOrList = placeholders[parseInt(index, 10)] || m;
        return restoredFigureOrList;
      });
    }

    // A <figure> is just an image (+ optional caption) — convert it straight
    // to a proper Sanity image block with real alt/caption fields instead of
    // stuffing the raw HTML into a text span (which used to silently lose
    // the alt/caption on publish).
    if (isComplexBlock && /^\s*<figure/i.test(restoredFigureOrList)) {
      const fields = extractImageFields(restoredFigureOrList);
      if (fields) {
        blocks.push(buildImageBlock(fields));
        return;
      }
    }

    // Table/list: preserve raw HTML for the reader's specialized renderer.
    if (isComplexBlock || finalPart.match(/<(table|ul|ol|figure)/i)) {
      blocks.push({
        _type: "block",
        _key: Math.random().toString(36).substring(7),
        style: "normal",
        children: [{ _type: "span", text: finalPart.trim() }],
      });
      return;
    }

    // Image handling (bare <img> tags not wrapped in a <figure>) — still
    // pull alt/caption off the tag itself so these don't lose their
    // accessibility text/caption either.
    const imgFields = extractImageFields(finalPart);
    if (imgFields) {
      blocks.push(buildImageBlock(imgFields));
      const imgTagMatch = finalPart.match(/<img\b[^>]*>/i);
      if (imgTagMatch) finalPart = finalPart.replace(imgTagMatch[0], "");
      if (!finalPart.trim()) return;
    }

    let style = "normal";
    const rawText = finalPart.trim();

    if (finalPart.match(/<h[1-2]/i)) style = "h2";
    else if (finalPart.match(/<h3/i)) style = "h3";
    else if (finalPart.match(/<h[4-6]/i)) style = "h4";
    else if (finalPart.match(/<blockquote/i)) style = "blockquote";

    // Unwrap the outermost block tag to avoid doubling them up in frontend.
    let cleanText = rawText.replace(/^<(p|h[1-6]|blockquote|div)[^>]*>/i, "");
    cleanText = cleanText.replace(/<\/(p|h[1-6]|blockquote|div)>$/i, "");

    if (cleanText.trim()) {
      blocks.push({
        _type: "block",
        _key: Math.random().toString(36).substring(7),
        style,
        children: [{ _type: "span", text: cleanText.trim() }],
      });
    }
  });

  return blocks.length > 0
    ? blocks
    : [{ _type: "block", style: "normal", children: [{ _type: "span", text: html.replace(/<[^>]*>/g, "") }] }];
}

// ---------------------------------------------------------------------------
// Server-side image-resolution helpers, ported from server.ts
// (parseAssetRefServer, resolveImageForPost, getCleanCaptionServer)
// ---------------------------------------------------------------------------

export function parseAssetRefServer(ref: string, projectId: string, dataset: string): string {
  try {
    const parts = ref.split("-");
    if (parts.length >= 3) {
      const extension = parts[parts.length - 1];
      const dimensions = parts[parts.length - 2];
      const startIndex = parts[0] === "image" ? 1 : 0;
      const idParts = parts.slice(startIndex, parts.length - 2);
      const id = idParts.join("-");
      if (id && dimensions && extension) {
        return `https://cdn.sanity.io/images/${projectId}/${dataset}/${id}-${dimensions}.${extension}`;
      }
    }
  } catch {
    // fall through to empty string
  }
  return "";
}

export function resolveImageForPost(post: any, projectId: string, dataset: string): string {
  const serverResolvedKeys = [
    "query_mainImage", "query_image", "query_featuredImage", "query_featured_image",
    "query_featured_media", "query_featured_media_fallback", "query_wp_featured_media",
    "query_wp_custom_image", "query_postImage", "query_photo", "query_picture",
    "query_media", "query_thumbnailImage", "query_thumbnail_image", "query_main_image",
    "query_featureImage", "query_feature_image", "query_coverImage", "query_cover_image",
    "query_cover", "query_thumbnail", "query_banner", "query_hero",
  ];

  for (const sKey of serverResolvedKeys) {
    if (post[sKey] && typeof post[sKey] === "string" && post[sKey].trim()) {
      return post[sKey].trim();
    }
  }

  const prioritizedKeys = [
    "mainImage", "image", "featuredImage", "featured_image", "featured_media",
    "wp_featured_media", "featureImage", "feature_image", "featured", "coverImage",
    "cover_image", "cover", "thumbnail",
  ];

  for (const key of prioritizedKeys) {
    if (post[key]) {
      const val = post[key];
      if (typeof val === "string") {
        const trimmed = val.trim();
        if (trimmed.startsWith("http") || trimmed.startsWith("/")) return trimmed;
        if (trimmed.includes("-")) {
          const parsed = parseAssetRefServer(trimmed, projectId, dataset);
          if (parsed) return parsed;
        }
      } else if (val && typeof val === "object") {
        if (val.url) return val.url;
        if (val.asset) {
          if (val.asset.url) return val.asset.url;
          const ref = val.asset._ref || val.asset._id;
          if (ref) {
            const parsed = parseAssetRefServer(ref, projectId, dataset);
            if (parsed) return parsed;
          }
        }
        const directRef = val._ref || val._id;
        if (directRef) {
          const parsed = parseAssetRefServer(directRef, projectId, dataset);
          if (parsed) return parsed;
        }
      }
    }
  }
  return "";
}

export function getCleanCaptionServer(val: any): string {
  if (!val) return "";
  if (typeof val === "string") return val.trim();
  if (Array.isArray(val)) {
    return val
      .map((item: any) => {
        if (!item) return "";
        if (typeof item === "string") return item;
        if (item.children && Array.isArray(item.children)) {
          return item.children.map((child: any) => child?.text || "").join("");
        }
        if (item.text && typeof item.text === "string") return item.text;
        return "";
      })
      .join(" ")
      .trim();
  }
  if (typeof val === "object") {
    if (val.children && Array.isArray(val.children)) {
      return val.children.map((child: any) => child?.text || "").join("").trim();
    }
    const keys = ["text", "caption", "alt", "title", "description", "attribution", "credit"];
    for (const key of keys) {
      if (val[key]) {
        const res = getCleanCaptionServer(val[key]);
        if (res) return res;
      }
    }
  }
  return "";
}

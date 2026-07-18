// src/lib/kv-store.ts
//
// All persistent state lives in the single MINDWRITER_CACHE KV namespace,
// separated by key prefix. This replaces:
//   - disk files (auto_articles_cache.json, deleted_posts_cache.json)
//   - in-memory Maps/objects (serverSanitySlugCache, memoryApiKeys, latestSanityConfig)
// none of which survive across requests in the Workers model.

import type { Env, AutoArticle, SanityContext, AIKeys, Tool } from "../types";

const KEYS = {
  AUTO_ARTICLES: "articles:auto",
  DELETED_POSTS: "articles:deleted",
  API_KEYS: "config:api_keys",
  SANITY_CONFIG: "config:sanity",
  TOOLS: "tools:list",
  slug: (slug: string) => `slug:${slug}`,
};

const SLUG_CACHE_TTL_SECONDS = 5 * 60; // 5 minutes, mirrors original SERVER_CACHE_TTL

// ---------------------------------------------------------------------------
// Auto-generated articles cache (was: serverCachedAutoArticles + disk file)
// ---------------------------------------------------------------------------

export async function getAutoArticles(env: Env): Promise<AutoArticle[]> {
  const raw = await env.MINDWRITER_CACHE.get(KEYS.AUTO_ARTICLES);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    console.error("Failed to parse articles:auto from KV; returning empty list.");
    return [];
  }
}

/**
 * Removes a single article (matched by slug or id) from the KV auto-articles
 * cache. Used after a draft has been successfully published to Sanity, so it
 * stops showing up as "pending" in the admin Drafts tab — without this, a
 * published draft would linger in KV forever since saveAutoArticles is only
 * ever called with the full news-engine batch, never with a single removal.
 */
export async function removeAutoArticle(env: Env, slugOrId: string): Promise<void> {
  const existing = await getAutoArticles(env);
  const filtered = existing.filter((a: any) => {
    const pSlug = (a.slug as any)?.current || a.slug;
    const pId = a._id || a.id;
    return pSlug !== slugOrId && pId !== slugOrId;
  });
  if (filtered.length !== existing.length) {
    await saveAutoArticles(env, filtered);
  }
}

export async function saveAutoArticles(env: Env, articles: AutoArticle[]): Promise<void> {
  // Mirrors original 50-item cap (serverCachedAutoArticles.slice(0, 50))
  const capped = articles.slice(0, 50);
  await env.MINDWRITER_CACHE.put(KEYS.AUTO_ARTICLES, JSON.stringify(capped));
}

// ---------------------------------------------------------------------------
// Deleted/blacklisted post IDs & slugs (was: serverCachedDeletedPosts + disk file)
// ---------------------------------------------------------------------------

export async function getDeletedPosts(env: Env): Promise<string[]> {
  const raw = await env.MINDWRITER_CACHE.get(KEYS.DELETED_POSTS);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    console.error("Failed to parse articles:deleted from KV; returning empty list.");
    return [];
  }
}

export async function saveDeletedPosts(env: Env, deletedIds: string[]): Promise<void> {
  await env.MINDWRITER_CACHE.put(KEYS.DELETED_POSTS, JSON.stringify(deletedIds));
}

export async function addDeletedPosts(env: Env, newIds: string[]): Promise<void> {
  const existing = await getDeletedPosts(env);
  const merged = [...existing];
  for (const id of newIds) {
    const clean = String(id).trim();
    if (clean && !merged.includes(clean)) {
      merged.push(clean);
    }
  }
  await saveDeletedPosts(env, merged);
}

// ---------------------------------------------------------------------------
// Per-slug Sanity article cache (was: serverSanitySlugCache Map + manual TTL/eviction)
// KV's native expirationTtl replaces both the timestamp check and the
// "evict oldest when size > 200" logic from the original code.
// ---------------------------------------------------------------------------

export async function getCachedSlugArticle(env: Env, slug: string): Promise<any | null> {
  const raw = await env.MINDWRITER_CACHE.get(KEYS.slug(slug));
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export async function setCachedSlugArticle(env: Env, slug: string, article: any): Promise<void> {
  await env.MINDWRITER_CACHE.put(KEYS.slug(slug), JSON.stringify(article), {
    expirationTtl: SLUG_CACHE_TTL_SECONDS,
  });
}

// ---------------------------------------------------------------------------
// Public posts/categories list cache (was: the frontend calling Sanity's
// CDN directly on every page load — see routes/posts.ts). Stale-while-
// revalidate: `savedAt` lets the route decide "fresh enough to skip
// refetch" vs "stale but still servable while a background refetch runs"
// vs "missing, must block on a fetch". KV entries are given a generous
// expirationTtl purely as a safety net (so a dead project's data doesn't
// live in KV forever); the actual freshness logic is the savedAt check.
// ---------------------------------------------------------------------------

const POSTS_LIST_KEY = "posts:list:v1";
const CATEGORIES_LIST_KEY = "categories:list:v1";
const LIST_CACHE_HARD_TTL_SECONDS = 60 * 60 * 24; // 24h safety-net expiry

export interface CachedList<T> {
  items: T[];
  savedAt: number;
}

export async function getCachedPostsList(env: Env): Promise<CachedList<any> | null> {
  try {
    const raw = await env.MINDWRITER_CACHE.get(POSTS_LIST_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.items)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export async function invalidatePostsListCache(env: Env): Promise<void> {
  await env.MINDWRITER_CACHE.delete(POSTS_LIST_KEY);
  await env.MINDWRITER_CACHE.delete(POST_COUNT_KEY);
}

export async function setCachedPostsList(env: Env, items: any[]): Promise<void> {
  const payload: CachedList<any> = { items, savedAt: Date.now() };
  await env.MINDWRITER_CACHE.put(POSTS_LIST_KEY, JSON.stringify(payload), {
    expirationTtl: LIST_CACHE_HARD_TTL_SECONDS,
  });
}

const POST_COUNT_KEY = "posts:count:v1";

export async function getCachedPostCount(env: Env): Promise<{ total: number; savedAt: number } | null> {
  try {
    const raw = await env.MINDWRITER_CACHE.get(POST_COUNT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed.total !== "number") return null;
    return parsed;
  } catch {
    return null;
  }
}

export async function setCachedPostCount(env: Env, total: number): Promise<void> {
  await env.MINDWRITER_CACHE.put(POST_COUNT_KEY, JSON.stringify({ total, savedAt: Date.now() }), {
    expirationTtl: LIST_CACHE_HARD_TTL_SECONDS,
  });
}

// --- Automation pipeline status, surfaced in the admin dashboard's
// Automation panel (see src/lib/automation-pipeline.ts and
// src/lib/cleanup-empty-posts.ts, which write this; GET
// /api/articles/automation-status, which reads it). No TTL — this should
// persist indefinitely as a running status record, not expire like the
// short-lived list caches above. ---
const AUTOMATION_STATUS_KEY = "automation:status:v1";

export interface AutomationStatus {
  lastRunAt?: string;
  lastRunStatus?: "success" | "failed" | "idle";
  lastRunTitle?: string;
  lastRunError?: string;
  lastRunPublishedUrl?: string;
  lastCleanupAt?: string;
  lastCleanupDeletedCount?: number;
  lastCleanupDeletedTitles?: string[];
}

export async function getAutomationStatus(env: Env): Promise<AutomationStatus> {
  try {
    const raw = await env.MINDWRITER_CACHE.get(AUTOMATION_STATUS_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

export async function updateAutomationStatus(env: Env, patch: Partial<AutomationStatus>): Promise<void> {
  const current = await getAutomationStatus(env);
  const next = { ...current, ...patch };
  await env.MINDWRITER_CACHE.put(AUTOMATION_STATUS_KEY, JSON.stringify(next));
}

export async function getCachedCategoriesList(env: Env): Promise<CachedList<any> | null> {
  try {
    const raw = await env.MINDWRITER_CACHE.get(CATEGORIES_LIST_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.items)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export async function setCachedCategoriesList(env: Env, items: any[]): Promise<void> {
  const payload: CachedList<any> = { items, savedAt: Date.now() };
  await env.MINDWRITER_CACHE.put(CATEGORIES_LIST_KEY, JSON.stringify(payload), {
    expirationTtl: LIST_CACHE_HARD_TTL_SECONDS,
  });
}

// ---------------------------------------------------------------------------
// Runtime-settable AI provider keys (was: memoryApiKeys in-memory object)
// Falls back to environment secrets (wrangler secret put) when not set here.
// ---------------------------------------------------------------------------

export async function getRuntimeApiKeys(env: Env): Promise<AIKeys> {
  const raw = await env.MINDWRITER_CACHE.get(KEYS.API_KEYS);
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

export async function saveRuntimeApiKeys(env: Env, keys: AIKeys): Promise<void> {
  await env.MINDWRITER_CACHE.put(KEYS.API_KEYS, JSON.stringify(keys));
}

/**
 * Merges runtime-settable KV keys (set via /api/admin/save-keys) with
 * deployment secrets (wrangler secret put). KV value wins if present,
 * mirroring the original `memoryApiKeys.x || process.env.X` precedence.
 */
export async function getAIKeys(env: Env): Promise<AIKeys> {
  const runtime = await getRuntimeApiKeys(env);
  return {
    gemini: runtime.gemini || env.GEMINI_API_KEY,
    openai: runtime.openai || env.OPENAI_API_KEY,
    xai: runtime.xai || env.XAI_API_KEY,
    deepseek: runtime.deepseek || env.DEEPSEEK_API_KEY,
    nvidia: runtime.nvidia || env.NVIDIA_API_KEY,
  };
}

// ---------------------------------------------------------------------------
// Sanity project/dataset/token config (was: latestSanityConfig in-memory object)
// ---------------------------------------------------------------------------

const HERO_IMAGES_KEY = "hero:images:v1";

export interface HeroImage {
  url: string;
  alt: string;
}

export async function getHeroImages(env: Env): Promise<HeroImage[]> {
  try {
    const raw = await env.MINDWRITER_CACHE.get(HERO_IMAGES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export async function saveHeroImages(env: Env, images: HeroImage[]): Promise<void> {
  // Cap at 5 — this is a small rotating carousel, not a gallery.
  const capped = images.slice(0, 5);
  await env.MINDWRITER_CACHE.put(HERO_IMAGES_KEY, JSON.stringify(capped));
}

export async function getSanityConfig(env: Env): Promise<SanityContext> {
  const raw = await env.MINDWRITER_CACHE.get(KEYS.SANITY_CONFIG);
  let stored: Partial<SanityContext> = {};
  if (raw) {
    try {
      stored = JSON.parse(raw);
    } catch {
      stored = {};
    }
  }
  return {
    projectId: stored.projectId || env.VITE_SANITY_PROJECT_ID,
    dataset: stored.dataset || env.VITE_SANITY_DATASET,
    token: stored.token || env.SANITY_WRITE_TOKEN || "",
  };
}

export async function saveSanityConfig(env: Env, config: SanityContext): Promise<void> {
  await env.MINDWRITER_CACHE.put(KEYS.SANITY_CONFIG, JSON.stringify(config));
}

/**
 * Resolves the effective Sanity context for a request: explicit body values
 * win, then stored KV config, then deployment vars/secrets. Mirrors the
 * original getSanityContext(body) behavior, and persists any new values
 * back to KV the same way the original mutated latestSanityConfig in place.
 */
export async function resolveSanityContext(
  env: Env,
  body: any
): Promise<SanityContext> {
  const stored = await getSanityConfig(env);

  const projectId = (body && body.projectId) || stored.projectId;
  const dataset = (body && body.dataset) || stored.dataset;
  const token = (body && body.token) || stored.token;

  const resolved: SanityContext = { projectId, dataset, token };

  // Persist back if anything new came in from the request body, mirroring
  // the original "if (x) latestSanityConfig.x = x" side-effect.
  if (
    (body && body.projectId && body.projectId !== stored.projectId) ||
    (body && body.dataset && body.dataset !== stored.dataset) ||
    (body && body.token && body.token !== stored.token)
  ) {
    await saveSanityConfig(env, resolved);
  }

  if (!resolved.token && !resolved.projectId) {
    console.warn(
      "resolveSanityContext: Both Project ID and Token are missing from KV, env vars, and request body."
    );
  }

  return resolved;
}

// ---------------------------------------------------------------------------
// "Our Tools" directory (used by ToolManager.tsx admin + ToolsModal/ /tools
// page on the public site). Single JSON array in KV, same shape as
// auto-articles above — simple and fine at this scale (a tools directory is
// a handful to a few dozen entries, not thousands).
// ---------------------------------------------------------------------------

export async function getTools(env: Env): Promise<Tool[]> {
  const raw = await env.MINDWRITER_CACHE.get(KEYS.TOOLS);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    console.error("Failed to parse tools:list from KV; returning empty list.");
    return [];
  }
}

export async function saveTools(env: Env, tools: Tool[]): Promise<void> {
  await env.MINDWRITER_CACHE.put(KEYS.TOOLS, JSON.stringify(tools));
}

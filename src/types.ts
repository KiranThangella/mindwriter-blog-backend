// src/types.ts
// Central type definitions for Worker bindings (KV, secrets, vars).
// `Env` is injected by Cloudflare Workers runtime based on wrangler.jsonc bindings.

export interface Env {
  // --- KV Namespace ---
  MINDWRITER_CACHE: KVNamespace;

  // --- D1 Database ---
  COMMENTS_DB: D1Database;

  // --- Plaintext vars (wrangler.jsonc "vars") ---
  VITE_SANITY_PROJECT_ID: string;
  VITE_SANITY_DATASET: string;

  // --- Secrets (set via `wrangler secret put <NAME>`) ---
  GEMINI_API_KEY?: string;
  OPENAI_API_KEY?: string;
  XAI_API_KEY?: string;
  DEEPSEEK_API_KEY?: string;
  NVIDIA_API_KEY?: string;
  SANITY_WRITE_TOKEN?: string;
  ADMIN_PASSWORD?: string;

  // --- Social auto-posting secrets (optional — see src/lib/social-post.ts
  // for setup instructions; the automation pipeline skips posting quietly
  // if these aren't set) ---
  TWITTER_API_KEY?: string;
  TWITTER_API_SECRET?: string;
  TWITTER_ACCESS_TOKEN?: string;
  TWITTER_ACCESS_TOKEN_SECRET?: string;
  FB_PAGE_ACCESS_TOKEN?: string;
  FB_PAGE_ID?: string;
}

// --- Shared domain types (ported from server.ts, kept loose/any-friendly
// since the original Express server also treated most payloads as `any`) ---

export interface AutoArticle {
  id: string;
  _id: string;
  title: string;
  slug: string;
  excerpt: string;
  content: string;
  bodyText: string;
  toc?: { id: string; text: string; level: 2 | 3 }[];
  category: string;
  publishedAt: string;
  image: string;
  imageCaption?: string;
  approved: boolean;
  localOnly: boolean;
  isAiGenerated: boolean;
  /** Set by the hourly automation pipeline (src/lib/automation-pipeline.ts)
   * once it has fully processed + published this draft, so it's never
   * picked up twice. Absent/undefined means "not yet automated". */
  automationStatus?: "processing" | "done" | "failed";
  /** ISO timestamp of when automation last touched this draft — set
   * alongside automationStatus, useful for debugging stuck/failed runs. */
  automationUpdatedAt?: string;
  [key: string]: any;
}

export interface SanityContext {
  projectId: string;
  dataset: string;
  token: string;
}

export interface AIKeys {
  gemini?: string;
  openai?: string;
  xai?: string;
  deepseek?: string;
  // Supports one key, or multiple fallback keys separated by commas/newlines
  // (see parseApiKeyList in image-gen.ts). If the first key is rate-limited
  // or out of quota, generation rotates to the next one automatically.
  nvidia?: string;
}

export interface ServerCacheEntry {
  article: any;
  timestamp: number;
}

export interface Tool {
  id: string;
  name: string;
  description: string;
  icon: string; // lucide-react icon name, e.g. "Calculator"
  category: string; // free-text grouping, e.g. "Writing", "Design", "Productivity"
  isInternal: boolean;
  internalId?: string; // route key for internal tools, e.g. "calculator"
  url?: string; // destination for external tools (opens in new tab)
  enabled: boolean; // soft-hide without deleting
  order: number; // sort position, lower = earlier
  createdAt: string;
  updatedAt: string;
}

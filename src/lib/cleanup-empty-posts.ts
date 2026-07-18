// src/lib/cleanup-empty-posts.ts
//
// Finds published Sanity posts with no real body content (empty/lost body
// — see the "migrated articles show empty body" investigation) and
// PERMANENTLY DELETES them from Sanity. These posts were already invisible
// everywhere (see src/lib/groq-filters.ts's HAS_BODY_FILTER, applied to
// every read query) — this goes one step further and removes the dead
// documents outright, at Kiran's explicit request, so they stop
// accumulating in Sanity Studio too.
//
// This is a real, irreversible delete (writeClient.delete), not a soft
// hide. Runs as part of the hourly cron (see src/index.ts) and is also
// exposed as a manual admin-triggered route for on-demand testing.

import type { Env } from "../types";
import { resolveSanityContext, invalidatePostsListCache, updateAutomationStatus } from "./kv-store";
import { getSanityClient } from "../services/sanity";

export interface CleanupResult {
  checked: number;
  deleted: number;
  deletedTitles: string[];
  errors: { id: string; error: string }[];
}

export async function deleteEmptyBodyPosts(env: Env): Promise<CleanupResult> {
  const result: CleanupResult = { checked: 0, deleted: 0, deletedTitles: [], errors: [] };

  const sanityCtx = await resolveSanityContext(env, {});
  if (!sanityCtx.projectId || !sanityCtx.token) {
    console.warn("[Cleanup] Sanity not configured — skipping empty-body cleanup.");
    return result;
  }

  const writeClient = getSanityClient(sanityCtx, false);

  // Deliberately the INVERSE of HAS_BODY_FILTER (src/lib/groq-filters.ts):
  // this query exists purely to find the posts that filter hides, so the
  // two must stay logical opposites of each other.
  const query = `*[_type == "post" && !(_id in path("drafts.**")) && !(defined(body) && count(body) > 0)]{ _id, title }`;

  let candidates: { _id: string; title?: string }[] = [];
  try {
    candidates = await writeClient.fetch(query);
  } catch (err: any) {
    console.error("[Cleanup] Failed to query empty-body posts:", err.message || err);
    return result;
  }

  result.checked = candidates.length;
  if (candidates.length === 0) {
    console.log("[Cleanup] No empty-body posts found.");
    await updateAutomationStatus(env, {
      lastCleanupAt: new Date().toISOString(),
      lastCleanupDeletedCount: 0,
      lastCleanupDeletedTitles: [],
    });
    return result;
  }

  console.log(`[Cleanup] Found ${candidates.length} empty-body post(s) — deleting...`);

  for (const doc of candidates) {
    try {
      await writeClient.delete(doc._id);
      result.deleted++;
      result.deletedTitles.push(doc.title || doc._id);
      console.log(`[Cleanup] Deleted empty-body post: "${doc.title || doc._id}" (${doc._id})`);
    } catch (err: any) {
      console.error(`[Cleanup] Failed to delete post ${doc._id}:`, err.message || err);
      result.errors.push({ id: doc._id, error: err.message || String(err) });
    }
  }

  if (result.deleted > 0) {
    await invalidatePostsListCache(env).catch((e) => console.error("[Cleanup] Failed to invalidate posts list cache:", e));
  }

  await updateAutomationStatus(env, {
    lastCleanupAt: new Date().toISOString(),
    lastCleanupDeletedCount: result.deleted,
    lastCleanupDeletedTitles: result.deletedTitles,
  });

  return result;
}

// src/lib/groq-filters.ts
//
// Shared GROQ filter fragments used across multiple post-fetching routes,
// so a single change here consistently affects every place posts are read
// from Sanity (admin dashboard, public site, sitemap, social-share OG bot).

// A post with no real body content (empty/migration-lost body) is excluded
// everywhere by this same condition — invisible on the public site AND in
// the admin Library/Drafts lists, not silently broken-looking in one place
// and fine in another. The document itself is untouched in Sanity; this
// only affects what these read queries return.
export const HAS_BODY_FILTER = `defined(body) && count(body) > 0`;

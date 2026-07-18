// src/lib/indexnow.ts
//
// IndexNow (https://www.indexnow.org) lets Bing and Yandex know about a
// new/updated URL the moment it exists, instead of waiting for their
// crawler to next visit the sitemap (which can take hours to days). Google
// doesn't participate in IndexNow, but Bing (feeding Bing Chat/Copilot) and
// Yandex both do — one ping reaches both.
//
// Setup requirement: the key below must also be hosted as a static file at
// https://mindwriter.in/<KEY>.txt containing just the key itself (see
// frontend/public/<key>.txt) — that's how IndexNow verifies the ping is
// actually coming from someone who controls the site, without any OAuth/
// account linking.

const INDEXNOW_KEY = "d1f70724767b70459a219e42e80aa816";
const SITE_HOST = "mindwriter.in";
const KEY_LOCATION = `https://${SITE_HOST}/${INDEXNOW_KEY}.txt`;

/**
 * Fire-and-forget ping to IndexNow for one or more URLs. Never throws —
 * a failed ping should never block or fail a publish; worst case, Bing
 * just discovers the article via the sitemap on its normal schedule
 * instead of instantly.
 */
export async function pingIndexNow(urls: string[]): Promise<void> {
  const cleanUrls = urls.filter(Boolean);
  if (cleanUrls.length === 0) return;
  try {
    await fetch("https://api.indexnow.org/indexnow", {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({
        host: SITE_HOST,
        key: INDEXNOW_KEY,
        keyLocation: KEY_LOCATION,
        urlList: cleanUrls,
      }),
    });
  } catch (err) {
    console.warn("[IndexNow] ping failed (non-fatal):", err);
  }
}

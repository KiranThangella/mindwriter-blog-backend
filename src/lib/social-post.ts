// src/lib/social-post.ts
//
// Auto-posts a just-published article — with its feature image, plus a
// hook + hashtags as the caption (see the SUMMARY prompt in
// enhance-actions.ts) — to Twitter/X and Facebook, as the final step of
// the hourly automation pipeline. Both functions are best-effort: a
// failure here must never undo or block the publish that already
// succeeded, so callers should only log/report failures, not throw them
// further up. Image attachment is itself best-effort too — if the upload
// fails for either platform, it falls back to a text-only post rather
// than skipping the post entirely.
//
// REQUIRED SETUP (Kiran — none of this works until these are added):
//
// Twitter/X (developer.twitter.com — posting AND media upload both
// require at least the paid Basic API tier as of 2025/2026, the old free
// tier is read-only):
//   wrangler secret put TWITTER_API_KEY
//   wrangler secret put TWITTER_API_SECRET
//   wrangler secret put TWITTER_ACCESS_TOKEN
//   wrangler secret put TWITTER_ACCESS_TOKEN_SECRET
//
// Facebook (developers.facebook.com — create an app, add a Page, generate a
// long-lived Page Access Token with pages_manage_posts + pages_read_engagement):
//   wrangler secret put FB_PAGE_ACCESS_TOKEN
//   wrangler secret put FB_PAGE_ID
//
// Pinterest (developers.pinterest.com — create an app, get it approved for
// the "pins:write" + "boards:read" scopes, complete the OAuth2 consent flow
// once by hand to get a refresh_token, then create a board once — e.g.
// "AI & Tech News" — and grab its board ID from the URL or API):
//   wrangler secret put PINTEREST_APP_ID
//   wrangler secret put PINTEREST_APP_SECRET
//   wrangler secret put PINTEREST_REFRESH_TOKEN
//   wrangler secret put PINTEREST_BOARD_ID
// (access tokens are short-lived, so every run exchanges the long-lived
// refresh_token for a fresh access_token right before posting — no token
// caching needed, and the refresh_token itself doesn't expire unless
// revoked in the Pinterest developer dashboard.)
//
// LinkedIn (developer.linkedin.com — create an app, request the "Share on
// LinkedIn" + "Sign In with LinkedIn using OpenID Connect" products,
// complete the OAuth2 consent flow once by hand as the profile that should
// post, and grab that profile's URN from the /v2/userinfo response):
//   wrangler secret put LINKEDIN_ACCESS_TOKEN
//   wrangler secret put LINKEDIN_PERSON_URN
// (LinkedIn access tokens expire after 60 days and, unlike Pinterest,
// standard app access doesn't include a refresh token — this needs manual
// re-authorization every ~60 days unless/until LinkedIn approves the app
// for their separate "Programmatic Refresh Token" product.)
//
// Reddit (reddit.com/prefs/apps — create a "script" type app under the
// account that should post; that gives you a client ID + secret):
//   wrangler secret put REDDIT_CLIENT_ID
//   wrangler secret put REDDIT_CLIENT_SECRET
//   wrangler secret put REDDIT_USERNAME
//   wrangler secret put REDDIT_PASSWORD
// postToReddit takes the target subreddit as a parameter per-call rather
// than a fixed secret, since which subreddit fits a given article varies —
// deliberately NOT wired into the automatic hourly cron's Promise.all
// (see automation-pipeline.ts): Reddit's communities are strict about
// self-promotion/bot posting and hourly auto-posting risks a ban that
// could hurt the domain's reputation site-wide on Reddit. Instead it's
// only called from the admin dashboard's manual "Share to Reddit" button
// (POST /api/articles/social-share), so a human picks the subreddit and
// moment for each article.
//
// Until these secrets exist, the relevant function below simply skips and
// logs why — none of them throw, so the rest of the automation pipeline
// (and the publish itself) is unaffected either way.

import type { Env } from "../types";

// Twitter/X's API requires OAuth 1.0a request signing for posting tweets
// (v2 POST /2/tweets) — there's no simple bearer-token option for
// user-context write actions. Implemented with the Web Crypto API (HMAC-SHA1)
// since Node's `crypto` module isn't available in the Workers runtime.
async function oauth1Header(
  method: string,
  url: string,
  apiKey: string,
  apiSecret: string,
  accessToken: string,
  accessTokenSecret: string,
  signedBodyParams?: Record<string, string>
): Promise<string> {
  const oauthParams: Record<string, string> = {
    oauth_consumer_key: apiKey,
    oauth_nonce: crypto.randomUUID().replace(/-/g, ""),
    oauth_signature_method: "HMAC-SHA1",
    oauth_timestamp: Math.floor(Date.now() / 1000).toString(),
    oauth_token: accessToken,
    oauth_version: "1.0",
  };

  const encode = (s: string) => encodeURIComponent(s).replace(/[!*'()]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

  // Per OAuth1.0a, application/x-www-form-urlencoded body params are part
  // of the signature base string (unlike JSON bodies, which are not) —
  // the v2 tweet-creation call below sends JSON so this stays empty for
  // that call; the media-upload call passes its `media_data` field here.
  const allSignedParams: Record<string, string> = { ...oauthParams, ...(signedBodyParams || {}) };

  const paramString = Object.keys(allSignedParams)
    .sort()
    .map((k) => `${encode(k)}=${encode(allSignedParams[k])}`)
    .join("&");

  const signatureBase = [method.toUpperCase(), encode(url), encode(paramString)].join("&");
  const signingKey = `${encode(apiSecret)}&${encode(accessTokenSecret)}`;

  const keyData = new TextEncoder().encode(signingKey);
  const cryptoKey = await crypto.subtle.importKey("raw", keyData, { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  const signatureBuffer = await crypto.subtle.sign("HMAC", cryptoKey, new TextEncoder().encode(signatureBase));
  const signature = btoa(String.fromCharCode(...new Uint8Array(signatureBuffer)));

  const headerParams: Record<string, string> = { ...oauthParams, oauth_signature: signature };
  return (
    "OAuth " +
    Object.keys(headerParams)
      .sort()
      .map((k) => `${encode(k)}="${encode(headerParams[k])}"`)
      .join(", ")
  );
}

// Uploads an image to Twitter/X (v1.1 media/upload, simple base64 upload —
// fine for images under 5MB, which every feature image here is by a wide
// margin post-compression) and returns the media_id_string to attach to a
// tweet. Best-effort: throws on failure, and the caller (postToTwitter)
// catches it and falls back to a text-only tweet rather than losing the
// whole post over an image hiccup.
async function uploadTwitterMedia(
  imageUrl: string,
  apiKey: string,
  apiSecret: string,
  accessToken: string,
  accessTokenSecret: string
): Promise<string> {
  const imgRes = await fetch(imageUrl);
  if (!imgRes.ok) throw new Error(`Could not fetch image for Twitter upload (${imgRes.status}).`);
  const arrayBuffer = await imgRes.arrayBuffer();
  const bytes = new Uint8Array(arrayBuffer);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  const mediaData = btoa(binary);

  const uploadUrl = "https://upload.twitter.com/1.1/media/upload.json";
  const authHeader = await oauth1Header("POST", uploadUrl, apiKey, apiSecret, accessToken, accessTokenSecret, {
    media_data: mediaData,
  });

  const res = await fetch(uploadUrl, {
    method: "POST",
    headers: { Authorization: authHeader, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ media_data: mediaData }).toString(),
  });
  const data: any = await res.json().catch(() => ({}));
  if (!res.ok || !data?.media_id_string) {
    throw new Error(`Twitter media upload failed: ${JSON.stringify(data).slice(0, 300)}`);
  }
  return data.media_id_string;
}

export interface SocialPostResult {
  attempted: boolean;
  success: boolean;
  error?: string;
  postUrl?: string;
}

export async function postToTwitter(env: Env, text: string, imageUrl?: string): Promise<SocialPostResult> {
  const apiKey = (env as any).TWITTER_API_KEY;
  const apiSecret = (env as any).TWITTER_API_SECRET;
  const accessToken = (env as any).TWITTER_ACCESS_TOKEN;
  const accessTokenSecret = (env as any).TWITTER_ACCESS_TOKEN_SECRET;

  if (!apiKey || !apiSecret || !accessToken || !accessTokenSecret) {
    console.log("[Social Post] Twitter/X credentials not configured — skipping auto-tweet.");
    return { attempted: false, success: false, error: "Twitter credentials not configured." };
  }

  let mediaId: string | undefined;
  if (imageUrl) {
    try {
      mediaId = await uploadTwitterMedia(imageUrl, apiKey, apiSecret, accessToken, accessTokenSecret);
    } catch (err: any) {
      console.warn("[Social Post] Twitter media upload failed, posting text-only tweet instead:", err.message || err);
    }
  }

  const url = "https://api.twitter.com/2/tweets";
  try {
    const authHeader = await oauth1Header("POST", url, apiKey, apiSecret, accessToken, accessTokenSecret);
    const body: any = { text: text.slice(0, 280) };
    if (mediaId) body.media = { media_ids: [mediaId] };
    const res = await fetch(url, {
      method: "POST",
      headers: { Authorization: authHeader, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data: any = await res.json().catch(() => ({}));
    if (!res.ok) {
      console.error("[Social Post] Twitter post failed:", data);
      return { attempted: true, success: false, error: JSON.stringify(data).slice(0, 300) };
    }
    const tweetId = data?.data?.id;
    return { attempted: true, success: true, postUrl: tweetId ? `https://twitter.com/i/web/status/${tweetId}` : undefined };
  } catch (err: any) {
    console.error("[Social Post] Twitter post threw:", err);
    return { attempted: true, success: false, error: err.message || String(err) };
  }
}

export async function postToFacebook(env: Env, message: string, link: string, imageUrl?: string): Promise<SocialPostResult> {
  const pageAccessToken = (env as any).FB_PAGE_ACCESS_TOKEN;
  const pageId = (env as any).FB_PAGE_ID;

  if (!pageAccessToken || !pageId) {
    console.log("[Social Post] Facebook credentials not configured — skipping auto-post.");
    return { attempted: false, success: false, error: "Facebook credentials not configured." };
  }

  // Posting via /feed with just a `link` relies on Facebook's own crawler
  // to scrape the URL's OG tags for a rich preview — in practice, posts
  // made through the Graph API (as opposed to a manual share) very often
  // get this wrong and fall back to showing the connected app's own icon
  // instead of the article's feature image, regardless of how correct the
  // page's OG tags are. Posting the feature image directly via /photos
  // sidesteps that unreliable auto-scrape entirely: the actual image is
  // what gets attached, guaranteed, with the article link + summary as the
  // caption underneath it.
  if (imageUrl) {
    const photoUrl = `https://graph.facebook.com/v19.0/${pageId}/photos`;
    try {
      const params = new URLSearchParams({
        url: imageUrl,
        caption: `${message}\n\n${link}`,
        access_token: pageAccessToken,
      });
      const res = await fetch(`${photoUrl}?${params.toString()}`, { method: "POST" });
      const data: any = await res.json().catch(() => ({}));
      if (res.ok) {
        return { attempted: true, success: true, postUrl: data?.post_id ? `https://facebook.com/${data.post_id}` : undefined };
      }
      console.warn("[Social Post] Facebook photo post failed, falling back to link post:", data);
      // Fall through to the /feed attempt below rather than giving up —
      // e.g. if the image URL momentarily wasn't fetchable by Facebook's
      // servers, a plain link post is still better than nothing.
    } catch (err: any) {
      console.warn("[Social Post] Facebook photo post threw, falling back to link post:", err.message || err);
    }
  }

  const url = `https://graph.facebook.com/v19.0/${pageId}/feed`;
  try {
    const params = new URLSearchParams({
      message,
      link,
      access_token: pageAccessToken,
    });
    const res = await fetch(`${url}?${params.toString()}`, { method: "POST" });
    const data: any = await res.json().catch(() => ({}));
    if (!res.ok) {
      console.error("[Social Post] Facebook post failed:", data);
      return { attempted: true, success: false, error: JSON.stringify(data).slice(0, 300) };
    }
    return { attempted: true, success: true, postUrl: data?.id ? `https://facebook.com/${data.id}` : undefined };
  } catch (err: any) {
    console.error("[Social Post] Facebook post threw:", err);
    return { attempted: true, success: false, error: err.message || String(err) };
  }
}

export async function postToPinterest(
  env: Env,
  title: string,
  description: string,
  link: string,
  imageUrl: string
): Promise<SocialPostResult> {
  const appId = (env as any).PINTEREST_APP_ID;
  const appSecret = (env as any).PINTEREST_APP_SECRET;
  const refreshToken = (env as any).PINTEREST_REFRESH_TOKEN;
  const boardId = (env as any).PINTEREST_BOARD_ID;

  if (!appId || !appSecret || !refreshToken || !boardId) {
    console.log("[Social Post] Pinterest credentials not configured — skipping auto-pin.");
    return { attempted: false, success: false, error: "Pinterest credentials not configured." };
  }

  // Pinterest access tokens are short-lived — exchange the long-lived
  // refresh_token for a fresh one on every run rather than trying to
  // cache/reuse one across the hourly cron invocations.
  let accessToken: string;
  try {
    const basicAuth = btoa(`${appId}:${appSecret}`);
    const tokenRes = await fetch("https://api.pinterest.com/v5/oauth/token", {
      method: "POST",
      headers: {
        Authorization: `Basic ${basicAuth}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken }).toString(),
    });
    const tokenData: any = await tokenRes.json().catch(() => ({}));
    if (!tokenRes.ok || !tokenData?.access_token) {
      throw new Error(`Token refresh failed: ${JSON.stringify(tokenData).slice(0, 300)}`);
    }
    accessToken = tokenData.access_token;
  } catch (err: any) {
    console.error("[Social Post] Pinterest token refresh threw:", err);
    return { attempted: true, success: false, error: `Token refresh: ${err.message || String(err)}` };
  }

  try {
    const res = await fetch("https://api.pinterest.com/v5/pins", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        board_id: boardId,
        title: title.slice(0, 100),
        description: description.slice(0, 500),
        link,
        alt_text: title.slice(0, 500),
        media_source: { source_type: "image_url", url: imageUrl },
      }),
    });
    const data: any = await res.json().catch(() => ({}));
    if (!res.ok) {
      console.error("[Social Post] Pinterest pin creation failed:", data);
      return { attempted: true, success: false, error: JSON.stringify(data).slice(0, 300) };
    }
    return { attempted: true, success: true, postUrl: data?.id ? `https://pinterest.com/pin/${data.id}` : undefined };
  } catch (err: any) {
    console.error("[Social Post] Pinterest pin creation threw:", err);
    return { attempted: true, success: false, error: err.message || String(err) };
  }
}

export async function postToLinkedIn(
  env: Env,
  text: string,
  link: string,
  imageUrl: string
): Promise<SocialPostResult> {
  const accessToken = (env as any).LINKEDIN_ACCESS_TOKEN;
  const personUrn = (env as any).LINKEDIN_PERSON_URN;

  if (!accessToken || !personUrn) {
    console.log("[Social Post] LinkedIn credentials not configured — skipping auto-post.");
    return { attempted: false, success: false, error: "LinkedIn credentials not configured." };
  }

  const headers = {
    Authorization: `Bearer ${accessToken}`,
    "Content-Type": "application/json",
    "X-Restli-Protocol-Version": "2.0.0",
  };

  // Posting an image on LinkedIn is a 3-step dance: (1) register the
  // upload to get a one-time upload URL + asset URN, (2) PUT the raw
  // image bytes to that URL, (3) reference the asset URN in the actual
  // post. If any image step fails, fall back to a text-only post (still
  // includes the link, which LinkedIn auto-linkifies) rather than losing
  // the post entirely.
  let assetUrn: string | undefined;
  try {
    const registerRes = await fetch("https://api.linkedin.com/v2/assets?action=registerUpload", {
      method: "POST",
      headers,
      body: JSON.stringify({
        registerUploadRequest: {
          recipes: ["urn:li:digitalmediaRecipe:feedshare-image"],
          owner: personUrn,
          serviceRelationships: [{ relationshipType: "OWNER", identifier: "urn:li:userGeneratedContent" }],
        },
      }),
    });
    const registerData: any = await registerRes.json().catch(() => ({}));
    if (!registerRes.ok) throw new Error(`Register upload failed: ${JSON.stringify(registerData).slice(0, 300)}`);

    const uploadUrl = registerData?.value?.uploadMechanism?.["com.linkedin.digitalmedia.uploading.MediaUploadHttpRequest"]?.uploadUrl;
    assetUrn = registerData?.value?.asset;
    if (!uploadUrl || !assetUrn) throw new Error("Register upload response missing uploadUrl/asset.");

    const imgRes = await fetch(imageUrl);
    if (!imgRes.ok) throw new Error(`Could not fetch image for LinkedIn upload (${imgRes.status}).`);
    const imgBytes = await imgRes.arrayBuffer();

    const putRes = await fetch(uploadUrl, {
      method: "PUT",
      headers: { Authorization: `Bearer ${accessToken}` },
      body: imgBytes,
    });
    if (!putRes.ok) throw new Error(`Image binary upload failed (${putRes.status}).`);
  } catch (err: any) {
    console.warn("[Social Post] LinkedIn image upload failed, posting text-only instead:", err.message || err);
    assetUrn = undefined;
  }

  const shareCommentary = `${text}\n\n${link}`.slice(0, 3000);
  const postBody: any = {
    author: personUrn,
    lifecycleState: "PUBLISHED",
    specificContent: {
      "com.linkedin.ugc.ShareContent": {
        shareCommentary: { text: shareCommentary },
        shareMediaCategory: assetUrn ? "IMAGE" : "NONE",
        ...(assetUrn ? { media: [{ status: "READY", media: assetUrn }] } : {}),
      },
    },
    visibility: { "com.linkedin.ugc.MemberNetworkVisibility": "PUBLIC" },
  };

  try {
    const res = await fetch("https://api.linkedin.com/v2/ugcPosts", {
      method: "POST",
      headers,
      body: JSON.stringify(postBody),
    });
    const data: any = await res.json().catch(() => ({}));
    if (!res.ok) {
      console.error("[Social Post] LinkedIn post failed:", data);
      return { attempted: true, success: false, error: JSON.stringify(data).slice(0, 300) };
    }
    const postId = res.headers.get("x-restli-id") || data?.id;
    return { attempted: true, success: true, postUrl: postId ? `https://www.linkedin.com/feed/update/${postId}` : undefined };
  } catch (err: any) {
    console.error("[Social Post] LinkedIn post threw:", err);
    return { attempted: true, success: false, error: err.message || String(err) };
  }
}

// Manual-only — see the REQUIRED SETUP note at the top of this file for
// why this is never called from the automatic hourly cron. `subreddit` is
// passed per-call (from the admin dashboard's manual share button) rather
// than being a fixed secret, since the right community varies per article.
export async function postToReddit(
  env: Env,
  subreddit: string,
  title: string,
  link: string
): Promise<SocialPostResult> {
  const clientId = (env as any).REDDIT_CLIENT_ID;
  const clientSecret = (env as any).REDDIT_CLIENT_SECRET;
  const username = (env as any).REDDIT_USERNAME;
  const password = (env as any).REDDIT_PASSWORD;

  if (!clientId || !clientSecret || !username || !password) {
    console.log("[Social Post] Reddit credentials not configured — skipping.");
    return { attempted: false, success: false, error: "Reddit credentials not configured." };
  }

  const userAgent = `cloudflare-worker:mindwriter-auto-share:1.0 (by /u/${username})`;

  let accessToken: string;
  try {
    const basicAuth = btoa(`${clientId}:${clientSecret}`);
    const tokenRes = await fetch("https://www.reddit.com/api/v1/access_token", {
      method: "POST",
      headers: {
        Authorization: `Basic ${basicAuth}`,
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": userAgent,
      },
      body: new URLSearchParams({ grant_type: "password", username, password }).toString(),
    });
    const tokenData: any = await tokenRes.json().catch(() => ({}));
    if (!tokenRes.ok || !tokenData?.access_token) {
      throw new Error(`Reddit auth failed: ${JSON.stringify(tokenData).slice(0, 300)}`);
    }
    accessToken = tokenData.access_token;
  } catch (err: any) {
    console.error("[Social Post] Reddit auth threw:", err);
    return { attempted: true, success: false, error: `Auth: ${err.message || String(err)}` };
  }

  try {
    const res = await fetch("https://oauth.reddit.com/api/submit", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": userAgent,
      },
      body: new URLSearchParams({
        sr: subreddit.replace(/^r\//, ""),
        kind: "link",
        title: title.slice(0, 300),
        url: link,
        api_type: "json",
      }).toString(),
    });
    const data: any = await res.json().catch(() => ({}));
    const errors = data?.json?.errors;
    if (!res.ok || (errors && errors.length > 0)) {
      console.error("[Social Post] Reddit submit failed:", errors || data);
      return { attempted: true, success: false, error: JSON.stringify(errors || data).slice(0, 300) };
    }
    const postUrl = data?.json?.data?.url;
    return { attempted: true, success: true, postUrl };
  } catch (err: any) {
    console.error("[Social Post] Reddit submit threw:", err);
    return { attempted: true, success: false, error: err.message || String(err) };
  }
}

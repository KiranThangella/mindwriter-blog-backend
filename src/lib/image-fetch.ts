// src/lib/image-fetch.ts
//
// Turns an image URL — either a `data:` URI (what our own AI image
// generators return, see services/image-gen.ts's toDataUrl) or a regular
// http(s) URL (Unsplash fallback, NVIDIA-hosted result, Sanity CDN, etc.) —
// into raw bytes + mime type, ready to hand to a vision model.

export async function bufferFromImageUrl(url: string): Promise<{ buffer: Buffer; mimeType: string }> {
  if (url.startsWith("data:")) {
    const match = url.match(/^data:([^;,]+)(?:;charset=[^;,]+)?;base64,(.+)$/);
    if (!match) {
      throw new Error("Malformed data URL passed to bufferFromImageUrl");
    }
    const [, mimeType, base64Data] = match;
    return { buffer: Buffer.from(base64Data, "base64"), mimeType: mimeType || "image/jpeg" };
  }

  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Failed to fetch image (${res.status}): ${url}`);
  }
  const arrayBuffer = await res.arrayBuffer();
  return {
    buffer: Buffer.from(arrayBuffer),
    mimeType: res.headers.get("content-type") || "image/jpeg",
  };
}

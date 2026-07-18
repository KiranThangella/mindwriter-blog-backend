// src/lib/sanitize.ts
// Direct port of sanitizeErrorMessage from server.ts — pure string logic,
// no Node-specific APIs involved, so no changes needed for Workers.

export function sanitizeErrorMessage(err: any): string {
  if (!err) return "Unknown error";
  const raw = err.message || String(err);
  if (raw.includes("{")) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed.error?.message) {
        return parsed.error.message;
      }
    } catch {
      // not perfect JSON
    }
  }
  const match =
    raw.match(/"message"\s*:\s*"([^"]+)"/) || raw.match(/'message'\s*:\s*'([^']+)'/);
  if (match && match[1]) {
    return match[1];
  }
  return raw.substring(0, 150);
}

// Centralized error logger, ported from server.ts's logError.
export function logError(context: string, error: any, metadata?: any) {
  const timestamp = new Date().toISOString();
  console.error(`[${timestamp}] [ERROR] [${context}]`, {
    message: error?.message || "Unknown error",
    stack: error?.stack,
    metadata,
  });
}

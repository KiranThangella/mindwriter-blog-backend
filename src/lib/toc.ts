// src/lib/toc.ts
//
// New utility (not present in the original server.ts): generates a Table of
// Contents from an article's HTML bodyText.
//
// Design choice: TOC is built deterministically by parsing the AI-generated
// HTML server-side, rather than asking the AI model to produce the TOC
// itself. This guarantees the TOC always matches the actual headings in the
// body (no risk of the model inventing section names that don't exist in
// the content, or getting anchor IDs out of sync).
//
// Usage: call `injectTocAnchors(bodyText)` once on generated/fetched HTML.
// It returns the (possibly modified) HTML with `id` attributes added to
// every <h2>/<h3> tag, plus a flat `toc` array describing each entry.

export interface TocEntry {
  id: string;
  text: string;
  level: 2 | 3;
}

export interface TocResult {
  html: string;
  toc: TocEntry[];
}

/**
 * Fail-safe wrapper around injectTocAnchors. TOC is a nice-to-have feature
 * — it should never cause article generation, news-engine cycles, or
 * publishing to fail. If anything unexpected happens during parsing, this
 * logs a warning and returns the original HTML untouched with an empty TOC,
 * rather than throwing.
 *
 * All call-sites should use this instead of calling injectTocAnchors directly.
 */
export function safeInjectTocAnchors(bodyHtml: string): TocResult {
  try {
    return injectTocAnchors(bodyHtml);
  } catch (err: any) {
    console.warn("[TOC] Generation failed, continuing without TOC:", err.message || err);
    return { html: bodyHtml || "", toc: [] };
  }
}

/**
 * Strips HTML tags from a heading's inner content to get plain display text
 * (e.g. for slug generation and for the TOC label itself).
 */
function stripTags(html: string): string {
  return html.replace(/<[^>]*>/g, "").trim();
}

/**
 * Builds a URL-safe, deterministic slug for a heading. Telugu (and other
 * non-Latin scripts) won't romanize via simple regex, so non-ASCII headings
 * fall back to a positional id (toc-section-N) — this still produces a
 * stable, unique anchor that the TOC links can target.
 */
function slugifyHeading(text: string, index: number): string {
  const asciiSlug = text
    .toLowerCase()
    .replace(/[^\w\s-]/g, "")
    .trim()
    .replace(/\s+/g, "-")
    .substring(0, 60);

  if (asciiSlug && /[a-z0-9]/.test(asciiSlug)) {
    return `toc-${asciiSlug}-${index}`;
  }
  // Non-Latin script (e.g. Telugu) or empty after stripping — positional fallback.
  return `toc-section-${index}`;
}

/**
 * Parses <h2>/<h3> tags out of article HTML, assigns each a unique anchor
 * id, injects that id into the original HTML, and returns a flat TOC array
 * alongside the modified HTML.
 *
 * If the article has fewer than 2 headings, the TOC is considered not
 * worth showing (a single-entry TOC adds no navigational value), and an
 * empty `toc` array is returned — `html` is still returned unmodified in
 * that case so callers can safely always use the returned html.
 */
export function injectTocAnchors(bodyHtml: string): TocResult {
  if (!bodyHtml || typeof bodyHtml !== "string") {
    return { html: bodyHtml || "", toc: [] };
  }

  const headingRegex = /<h([23])([^>]*)>([\s\S]*?)<\/h\1>/gi;
  const entries: TocEntry[] = [];
  let index = 0;

  const html = bodyHtml.replace(headingRegex, (match, levelStr, attrs, inner) => {
    const level = (levelStr === "2" ? 2 : 3) as 2 | 3;
    const text = stripTags(inner);
    if (!text) {
      // Empty heading (e.g. just an icon/span) — leave untouched, don't TOC it.
      return match;
    }

    index += 1;
    const id = slugifyHeading(text, index);
    entries.push({ id, text, level });

    // If the heading already has an id attribute, respect it instead of
    // overwriting (avoids breaking any pre-existing anchors).
    if (/\sid\s*=\s*["'][^"']*["']/i.test(attrs)) {
      const existingIdMatch = attrs.match(/\sid\s*=\s*["']([^"']*)["']/i);
      if (existingIdMatch) {
        entries[entries.length - 1].id = existingIdMatch[1];
      }
      return match;
    }

    return `<h${level}${attrs} id="${id}">${inner}</h${level}>`;
  });

  // A TOC with only 0-1 entries isn't useful navigation — return it empty,
  // but keep any id attributes we already injected harmless in the html.
  if (entries.length < 2) {
    return { html: bodyHtml, toc: [] };
  }

  return { html, toc: entries };
}

/**
 * Renders a simple nested <nav> TOC block as HTML, suitable for prepending
 * to article bodyText if the frontend prefers server-rendered TOC markup
 * instead of building its own from the `toc` JSON array.
 */
export function renderTocHtml(toc: TocEntry[]): string {
  if (!toc || toc.length === 0) return "";

  const items = toc
    .map((entry) => {
      const indentClass = entry.level === 3 ? ' class="toc-sub"' : "";
      return `<li${indentClass}><a href="#${entry.id}">${entry.text}</a></li>`;
    })
    .join("\n");

  return `<nav class="article-toc"><ul>\n${items}\n</ul></nav>`;
}

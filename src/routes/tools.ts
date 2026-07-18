// src/routes/tools.ts
//
// "Our Tools" directory CRUD, backed by KV (tools:list) instead of the old
// ToolManager.tsx approach of writing to the admin browser's localStorage —
// which never reached the actual site, since App.tsx's `tools` state was
// never populated from anywhere. Every route here reads/writes the same KV
// list, so any device that hits the admin dashboard sees and edits the same
// directory that the public /tools page and "Our Tools" modal render.
//
// Auth note: mirrors every other /api/admin/* route in this codebase
// (save-keys, save-sanity-config, publish, delete-asset, etc.) — protected
// only by the admin dashboard's client-side passcode gate, not a per-request
// server-side auth check. Consistent with the rest of the app; tightening
// this uniformly (e.g. a shared bearer-token middleware) would be a good
// separate follow-up across all admin routes at once, not just this one.

import { Hono } from "hono";
import type { Env, Tool } from "../types";
import { getTools, saveTools } from "../lib/kv-store";
import { rateLimit } from "../middleware/rate-limit";

const tools = new Hono<{ Bindings: Env }>();

function sortByOrder(list: Tool[]): Tool[] {
  return [...list].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
}

// ---------------------------------------------------------------------------
// GET /api/tools
// Public listing. Defaults to enabled-only (what the site/modal should
// render); pass ?all=true (used by the admin ToolManager) to see everything
// including disabled entries.
// ---------------------------------------------------------------------------
tools.get("/", async (c) => {
  try {
    const all = await getTools(c.env);
    const includeDisabled = c.req.query("all") === "true";
    const list = includeDisabled ? all : all.filter((t) => t.enabled !== false);
    return c.json({ success: true, tools: sortByOrder(list) });
  } catch (error: any) {
    console.error("Error listing tools:", error);
    return c.json({ error: error.message || "Failed to load tools" }, 500);
  }
});

// ---------------------------------------------------------------------------
// POST /api/tools
// Create a new tool. Rate-limited (loosely) since it's a write endpoint.
// ---------------------------------------------------------------------------
tools.post("/", rateLimit("tools-write", { perIpLimit: 30, globalLimit: 500 }), async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const name = String(body.name || "").trim();
    const url = String(body.url || "").trim();
    const isInternal = !!body.isInternal;
    const internalId = String(body.internalId || "").trim();

    if (!name) {
      return c.json({ error: "Tool name is required." }, 400);
    }
    if (!isInternal && !url) {
      return c.json({ error: "External tools need a URL." }, 400);
    }
    if (isInternal && !internalId) {
      return c.json({ error: "Internal tools need an internalId (e.g. 'calculator')." }, 400);
    }

    const existing = await getTools(c.env);
    const now = new Date().toISOString();
    const maxOrder = existing.reduce((max, t) => Math.max(max, t.order ?? 0), -1);

    const newTool: Tool = {
      id: crypto.randomUUID(),
      name,
      description: String(body.description || "").trim(),
      icon: String(body.icon || "Cpu").trim(),
      category: String(body.category || "General").trim(),
      isInternal,
      internalId: isInternal ? internalId : undefined,
      url: isInternal ? undefined : url,
      enabled: body.enabled === undefined ? true : !!body.enabled,
      order: maxOrder + 1,
      createdAt: now,
      updatedAt: now,
    };

    const updated = [...existing, newTool];
    await saveTools(c.env, updated);

    return c.json({ success: true, tool: newTool, tools: sortByOrder(updated) });
  } catch (error: any) {
    console.error("Error creating tool:", error);
    return c.json({ error: error.message || "Failed to create tool" }, 500);
  }
});

// ---------------------------------------------------------------------------
// PUT /api/tools/reorder
// Bulk reorder: body is { order: [id1, id2, id3, ...] } in the new desired
// order. Mounted before /:id so it isn't swallowed by the param route.
// ---------------------------------------------------------------------------
tools.put("/reorder", rateLimit("tools-write", { perIpLimit: 30, globalLimit: 500 }), async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const order: string[] = Array.isArray(body.order) ? body.order : [];
    if (order.length === 0) {
      return c.json({ error: "Body must include a non-empty 'order' array of tool IDs." }, 400);
    }

    const existing = await getTools(c.env);
    const byId = new Map(existing.map((t) => [t.id, t]));
    const now = new Date().toISOString();

    const reordered = order
      .map((id, index) => {
        const t = byId.get(id);
        if (!t) return null;
        byId.delete(id);
        return { ...t, order: index, updatedAt: now };
      })
      .filter((t): t is Tool => t !== null);

    // Any tools not mentioned in `order` keep their relative order, appended
    // after the explicitly-ordered ones (defensive — shouldn't normally
    // happen if the client sends the full list).
    const remaining = sortByOrder(Array.from(byId.values())).map((t, i) => ({
      ...t,
      order: reordered.length + i,
    }));

    const updated = [...reordered, ...remaining];
    await saveTools(c.env, updated);

    return c.json({ success: true, tools: sortByOrder(updated) });
  } catch (error: any) {
    console.error("Error reordering tools:", error);
    return c.json({ error: error.message || "Failed to reorder tools" }, 500);
  }
});

// ---------------------------------------------------------------------------
// PUT /api/tools/:id
// Partial update — only fields present in the body are changed.
// ---------------------------------------------------------------------------
tools.put("/:id", rateLimit("tools-write", { perIpLimit: 30, globalLimit: 500 }), async (c) => {
  try {
    const id = c.req.param("id");
    const body = await c.req.json().catch(() => ({}));

    const existing = await getTools(c.env);
    const index = existing.findIndex((t) => t.id === id);
    if (index === -1) {
      return c.json({ error: "Tool not found." }, 404);
    }

    const current = existing[index];
    const updatedTool: Tool = {
      ...current,
      name: body.name !== undefined ? String(body.name).trim() : current.name,
      description: body.description !== undefined ? String(body.description).trim() : current.description,
      icon: body.icon !== undefined ? String(body.icon).trim() : current.icon,
      category: body.category !== undefined ? String(body.category).trim() : current.category,
      isInternal: body.isInternal !== undefined ? !!body.isInternal : current.isInternal,
      internalId: body.internalId !== undefined ? String(body.internalId).trim() : current.internalId,
      url: body.url !== undefined ? String(body.url).trim() : current.url,
      enabled: body.enabled !== undefined ? !!body.enabled : current.enabled,
      updatedAt: new Date().toISOString(),
    };

    const updated = [...existing];
    updated[index] = updatedTool;
    await saveTools(c.env, updated);

    return c.json({ success: true, tool: updatedTool, tools: sortByOrder(updated) });
  } catch (error: any) {
    console.error("Error updating tool:", error);
    return c.json({ error: error.message || "Failed to update tool" }, 500);
  }
});

// ---------------------------------------------------------------------------
// DELETE /api/tools/:id
// ---------------------------------------------------------------------------
tools.delete("/:id", rateLimit("tools-write", { perIpLimit: 30, globalLimit: 500 }), async (c) => {
  try {
    const id = c.req.param("id");
    const existing = await getTools(c.env);
    const updated = existing.filter((t) => t.id !== id);

    if (updated.length === existing.length) {
      return c.json({ error: "Tool not found." }, 404);
    }

    await saveTools(c.env, updated);
    return c.json({ success: true, tools: sortByOrder(updated) });
  } catch (error: any) {
    console.error("Error deleting tool:", error);
    return c.json({ error: error.message || "Failed to delete tool" }, 500);
  }
});

export default tools;

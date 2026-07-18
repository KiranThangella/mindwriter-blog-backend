// src/lib/json-extract.ts
// Direct port of extractAndParseJsonArray / extractAndParseJsonObject from
// server.ts. These are pure string/JSON parsing utilities used to recover
// structured data when an AI model wraps JSON in markdown fences or adds
// conversational filler around it. No Node-specific APIs — unchanged for Workers.

export function extractAndParseJsonArray(str: string): any[] {
  try {
    return JSON.parse(str.trim());
  } catch {
    // ignore, try next strategy
  }

  // Remove markdown code blocks (```json ... ```)
  let text = str.replace(/```(?:json)?\n?/gi, "").replace(/```\n?/g, "").trim();
  try {
    return JSON.parse(text);
  } catch {
    // ignore, try next strategy
  }

  const firstBracket = text.indexOf("[");
  if (firstBracket === -1) {
    throw new Error(
      `Could not find start bracket '[' of JSON array. Raw text: ${text.substring(0, 100)}...`
    );
  }

  // Gather all closing bracket ']' indices
  const indices: number[] = [];
  let index = text.indexOf("]", firstBracket);
  while (index !== -1) {
    indices.push(index);
    index = text.indexOf("]", index + 1);
  }

  // Try parsing backward from the last closing bracket found
  for (let i = indices.length - 1; i >= 0; i--) {
    const candidate = text.substring(firstBracket, indices[i] + 1);
    try {
      const parsed = JSON.parse(candidate);
      if (Array.isArray(parsed)) {
        return parsed;
      }
    } catch {
      // try next
    }
  }

  throw new Error("Unable to parse any part of the string as a valid JSON array.");
}

export function extractAndParseJsonObject(str: string): any {
  try {
    return JSON.parse(str.trim());
  } catch {
    // ignore, try next strategy
  }

  const text = str.replace(/```(?:json)?\n?/gi, "").replace(/```\n?/g, "").trim();
  try {
    return JSON.parse(text);
  } catch {
    // ignore, try next strategy
  }

  const firstBrace = text.indexOf("{");
  if (firstBrace === -1) {
    if (text.includes("```")) {
      return {}; // return empty rather than throwing aggressively
    }
    throw new Error(
      `Could not find start brace '{' of JSON object. Raw text: ${text.substring(0, 100)}...`
    );
  }

  const indices: number[] = [];
  let index = text.indexOf("}", firstBrace);
  while (index !== -1) {
    indices.push(index);
    index = text.indexOf("}", index + 1);
  }

  for (let i = indices.length - 1; i >= 0; i--) {
    const candidate = text.substring(firstBrace, indices[i] + 1);
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed;
      }
    } catch {
      // try next
    }
  }

  throw new Error("Unable to parse any part of the string as a valid JSON object.");
}

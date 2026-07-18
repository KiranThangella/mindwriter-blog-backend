// src/services/providers.ts
//
// Port of the cross-provider fallback section from server.ts's
// generateWithGemini (the DeepSeek -> OpenAI -> Grok -> NVIDIA NIM chain).
// Split into its own module so gemini.ts can lazily import it only when
// needed, and so the same chain can be reused by routes that want a direct
// "any provider" call without going through Gemini first.

import { OpenAI } from "openai";
import type { AIKeys, Env } from "../types";
import { sanitizeErrorMessage } from "../lib/sanitize";

export async function tryProviderFallbackChain(
  env: Env,
  keys: AIKeys,
  prompt: string,
  isJson: boolean,
  systemInstruction: string | undefined,
  lastError: any
): Promise<string> {
  if (keys.deepseek) {
    try {
      console.log("🌀 [Fallback] Trying DeepSeek (deepseek-chat)...");
      const client = new OpenAI({ apiKey: keys.deepseek, baseURL: "https://api.deepseek.com" });
      const messages: any[] = [
        { role: "system", content: systemInstruction || "You are a professional assistant." },
        { role: "user", content: prompt },
      ];

      const response = await client.chat.completions.create({
        model: "deepseek-chat",
        messages,
        response_format: isJson ? { type: "json_object" } : undefined,
      });

      const text = response.choices[0]?.message?.content?.trim();
      if (text) {
        console.log("✅ [Fallback] Successfully recovered using DeepSeek!");
        return text;
      }
    } catch (dsErr: any) {
      console.error("❌ [Fallback] DeepSeek recovery attempt failed:", sanitizeErrorMessage(dsErr));
      lastError = dsErr;
    }
  }

  if (keys.openai) {
    try {
      console.log("🌀 [Fallback] Trying OpenAI (gpt-4o)...");
      const client = new OpenAI({ apiKey: keys.openai });
      const messages: any[] = [
        { role: "system", content: systemInstruction || "You are a professional assistant." },
        { role: "user", content: prompt },
      ];

      const response = await client.chat.completions.create({
        model: "gpt-4o",
        messages,
        response_format: isJson ? { type: "json_object" } : undefined,
      });

      const text = response.choices[0]?.message?.content?.trim();
      if (text) {
        console.log("✅ [Fallback] Successfully recovered using OpenAI!");
        return text;
      }
    } catch (oaErr: any) {
      console.error("❌ [Fallback] OpenAI recovery attempt failed:", sanitizeErrorMessage(oaErr));
      lastError = oaErr;
    }
  }

  if (keys.xai) {
    try {
      console.log("🌀 [Fallback] Trying Grok (grok-2)...");
      const client = new OpenAI({ apiKey: keys.xai, baseURL: "https://api.x.ai/v1" });
      const messages: any[] = [
        { role: "system", content: systemInstruction || "You are a professional assistant." },
        { role: "user", content: prompt },
      ];

      const response = await client.chat.completions.create({
        model: "grok-2",
        messages,
        response_format: isJson ? { type: "json_object" } : undefined,
      });

      const text = response.choices[0]?.message?.content?.trim();
      if (text) {
        console.log("✅ [Fallback] Successfully recovered using xAI Grok!");
        return text;
      }
    } catch (grokErr: any) {
      console.error("❌ [Fallback] Grok recovery attempt failed:", sanitizeErrorMessage(grokErr));
      lastError = grokErr;
    }
  }

  if (keys.nvidia) {
    try {
      console.log("🌀 [Fallback] Trying NVIDIA NIM (meta/llama-3.1-70b-instruct)...");
      const client = new OpenAI({ apiKey: keys.nvidia, baseURL: "https://integrate.api.nvidia.com/v1" });
      const messages: any[] = [
        { role: "system", content: systemInstruction || "You are a professional assistant." },
        { role: "user", content: prompt },
      ];

      // NVIDIA NIM may not strictly support response_format json_object on all models.
      const response = await client.chat.completions.create({
        model: "meta/llama-3.1-70b-instruct",
        messages,
      });

      const text = response.choices[0]?.message?.content?.trim();
      if (text) {
        console.log("✅ [Fallback] Successfully recovered using NVIDIA NIM!");
        return text;
      }
    } catch (nvidiaErr: any) {
      console.error(
        "❌ [Fallback] NVIDIA NIM recovery attempt failed:",
        sanitizeErrorMessage(nvidiaErr)
      );
      lastError = nvidiaErr;
    }
  }

  throw lastError || new Error("All fallback models and alternative providers exhausted.");
}

/**
 * Port of tryOpenAICompatible from server.ts — used directly by the
 * /api/articles/generate route's multi-provider loop (Gemini, OpenAI,
 * DeepSeek, Grok each tried as full alternatives, not just text fallback).
 */
export async function tryOpenAICompatible(
  client: OpenAI,
  model: string,
  userPrompt: string,
  systemPrompt: string
) {
  const response = await client.chat.completions.create({
    model,
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content: userPrompt },
    ],
    response_format: { type: "json_object" },
  });
  return JSON.parse(response.choices[0].message.content || "{}");
}

/**
 * Builds OpenAI-compatible clients on demand from resolved keys. Ported from
 * the original module-level `openai`/`xai`/`deepseek` consts, but constructed
 * per-request now since Workers shouldn't rely on module-scope singletons
 * holding request-varying state (keys can change via /api/admin/save-keys).
 */
export function buildProviderClients(keys: AIKeys) {
  return {
    openai: keys.openai ? new OpenAI({ apiKey: keys.openai }) : null,
    xai: keys.xai ? new OpenAI({ apiKey: keys.xai, baseURL: "https://api.x.ai/v1" }) : null,
    deepseek: keys.deepseek
      ? new OpenAI({ apiKey: keys.deepseek, baseURL: "https://api.deepseek.com" })
      : null,
  };
}

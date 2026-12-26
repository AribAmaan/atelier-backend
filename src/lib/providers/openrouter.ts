import { streamOpenAICompatibleChat, completeOpenAICompatibleChat } from "./openaiCompatible";
import { PREMIUM_ENGINE_ID } from "./engines";
import type { GenParams } from "./index";

/**
 * Universal paid/dedicated RP-native OpenAI-compatible provider adapter.
 *
 * Works out of the box with OpenRouter, DeepInfra, Featherless, Together,
 * Fireworks, Venice, Chutes, DeepSeek, or any self-hosted vLLM endpoint:
 *   - OPENROUTER_API_KEY (plus optional _2, _3 for key rotation)
 *   - OPENROUTER_BASE_URL (default: https://openrouter.ai/api/v1)
 *   - OPENROUTER_MODEL (default: mistralai/mistral-small-3.2-24b-instruct)
 *   - OPENROUTER_PREMIUM_MODEL (optional flagship RP model for Choco Hazelnut)
 *
 * Inert until OPENROUTER_API_KEY is set, so existing NVIDIA/Groq/SambaNova
 * deployments keep their exact fallback chain untouched until enabled.
 */

function getBaseUrl(): string {
  const raw = (process.env.OPENROUTER_BASE_URL || "https://openrouter.ai/api/v1").trim();
  return raw.replace(/\/+$/, "");
}

export function resolveOpenRouterModel(params?: GenParams): string {
  const premium = process.env.OPENROUTER_PREMIUM_MODEL?.trim();
  const base = process.env.OPENROUTER_MODEL?.trim() || "mistralai/mistral-small-3.2-24b-instruct";
  // Route strictly by resolved engine tier, never by user-picked reply length.
  if (premium && params?.engineId === PREMIUM_ENGINE_ID) return premium;
  return base;
}

function openRouterHeaders(baseUrl: string): Record<string, string> | undefined {
  if (!/openrouter\.ai/i.test(baseUrl)) return undefined;
  const referer = (process.env.FRONTEND_URL || "https://atelier.app").split(",")[0].trim();
  return {
    "HTTP-Referer": referer,
    "X-Title": "Atelier",
  };
}

export function isOpenRouterConfigured(): boolean {
  return getOpenRouterKeys().length > 0;
}

export function getOpenRouterKeys(): { key: string; slot: number }[] {
  return [
    process.env.OPENROUTER_API_KEY?.trim(),
    process.env.OPENROUTER_API_KEY_2?.trim(),
    process.env.OPENROUTER_API_KEY_3?.trim(),
  ]
    .map((key, i) => ({ key, slot: i + 1 }))
    .filter((entry): entry is { key: string; slot: number } => Boolean(entry.key));
}

function genParamsExtraBody(params?: GenParams): Record<string, unknown> | undefined {
  const body: Record<string, unknown> = {};
  if (params?.temperature !== undefined) body.temperature = params.temperature;
  if (params?.topP !== undefined) body.top_p = params.topP;
  return Object.keys(body).length ? body : undefined;
}

export async function streamOpenRouterChat(
  messages: { role: "system" | "user" | "assistant"; content: string }[],
  onToken: (chunk: string) => void,
  apiKey: string,
  timeoutMs: number,
  clientSignal?: AbortSignal,
  params?: GenParams
): Promise<string> {
  const baseUrl = getBaseUrl();
  return streamOpenAICompatibleChat(
    baseUrl,
    apiKey,
    resolveOpenRouterModel(params),
    messages,
    onToken,
    timeoutMs,
    clientSignal,
    genParamsExtraBody(params),
    params?.maxTokens ?? 1024,
    params?.onFinish,
    openRouterHeaders(baseUrl)
  );
}

export async function completeOpenRouterChat(
  messages: { role: "system" | "user" | "assistant"; content: string }[],
  apiKey: string,
  timeoutMs: number,
  params?: GenParams
): Promise<string> {
  const baseUrl = getBaseUrl();
  return completeOpenAICompatibleChat(
    baseUrl,
    apiKey,
    resolveOpenRouterModel(params),
    messages,
    timeoutMs,
    genParamsExtraBody(params),
    params?.maxTokens ?? 1024,
    params?.requireComplete,
    openRouterHeaders(baseUrl)
  );
}

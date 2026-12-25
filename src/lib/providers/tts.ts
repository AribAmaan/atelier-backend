import { createHash } from "node:crypto";
import {
  synthesizeGroqSpeech,
  splitForSpeech,
  concatWavBuffers,
  TTS_VOICES,
  getGroqKeys,
} from "./groq";
import type { TtsVoice } from "./groq";
import { requestMediaResource } from "./mediaHttp";

export type VoiceProvider = "groq" | "elevenlabs" | "openai";
export type SpeechLanguage = "en" | "hi" | "hinglish";

export type CatalogVoice = {
  id: string;
  provider: VoiceProvider;
  providerVoiceId: string;
  label: string;
  description: string;
  /** True when the underlying provider voice handles Hindi/Hinglish well. */
  multilingual: boolean;
};

/**
 * Server-owned voice catalog. Every character's optional `voiceId` and the
 * `/api/characters/voices` picker draw from this list; synthesized voice
 * selection never accepts arbitrary provider voice ids from the client.
 */
export const VOICE_CATALOG: readonly CatalogVoice[] = [
  { id: "groq-hannah", provider: "groq", providerVoiceId: "hannah", label: "Hannah", description: "Warm, clear English voice.", multilingual: false },
  { id: "groq-autumn", provider: "groq", providerVoiceId: "autumn", label: "Autumn", description: "Soft, steady English voice.", multilingual: false },
  { id: "groq-diana", provider: "groq", providerVoiceId: "diana", label: "Diana", description: "Bright, expressive English voice.", multilingual: false },
  { id: "groq-austin", provider: "groq", providerVoiceId: "austin", label: "Austin", description: "Relaxed, friendly English voice.", multilingual: false },
  { id: "groq-daniel", provider: "groq", providerVoiceId: "daniel", label: "Daniel", description: "Calm, grounded English voice.", multilingual: false },
  { id: "groq-troy", provider: "groq", providerVoiceId: "troy", label: "Troy", description: "Confident, resonant English voice.", multilingual: false },
  { id: "elevenlabs-rachel", provider: "elevenlabs", providerVoiceId: "21m00Tcm4TlvDq8ikWAM", label: "Rachel", description: "Natural multilingual voice, calm and expressive.", multilingual: true },
  { id: "elevenlabs-sarah", provider: "elevenlabs", providerVoiceId: "EXAVITQu4vr4xnSDxMaL", label: "Sarah", description: "Gentle multilingual voice, bright and clear.", multilingual: true },
  { id: "elevenlabs-laura", provider: "elevenlabs", providerVoiceId: "FGY2WhTYpPnrIDTdsKH5", label: "Laura", description: "Playful multilingual voice with a light warmth.", multilingual: true },
  { id: "elevenlabs-roger", provider: "elevenlabs", providerVoiceId: "CwhRBWXzGAHq8TQ4Fs17", label: "Roger", description: "Smooth multilingual voice, relaxed and assured.", multilingual: true },
  { id: "elevenlabs-charlie", provider: "elevenlabs", providerVoiceId: "IKne3meq5aSn9XLyUdCD", label: "Charlie", description: "Youthful multilingual voice, quick and natural.", multilingual: true },
  { id: "elevenlabs-george", provider: "elevenlabs", providerVoiceId: "JBFqnCBsd6RMkjVDRZzb", label: "George", description: "Rich multilingual voice, deep and measured.", multilingual: true },
  { id: "openai-alloy", provider: "openai", providerVoiceId: "alloy", label: "Alloy", description: "Balanced multilingual voice, neutral and natural.", multilingual: true },
  { id: "openai-echo", provider: "openai", providerVoiceId: "echo", label: "Echo", description: "Clean multilingual voice, steady and clear.", multilingual: true },
  { id: "openai-fable", provider: "openai", providerVoiceId: "fable", label: "Fable", description: "Storytelling multilingual voice, lively and warm.", multilingual: true },
  { id: "openai-onyx", provider: "openai", providerVoiceId: "onyx", label: "Onyx", description: "Deep multilingual voice, confident and smooth.", multilingual: true },
  { id: "openai-nova", provider: "openai", providerVoiceId: "nova", label: "Nova", description: "Vivid multilingual voice, friendly and bright.", multilingual: true },
  { id: "openai-shimmer", provider: "openai", providerVoiceId: "shimmer", label: "Shimmer", description: "Soft multilingual voice, airy and warm.", multilingual: true },
];

const VOICE_BY_ID = new Map(VOICE_CATALOG.map(voice => [voice.id, voice]));
const GROQ_VOICE_IDS = new Set<string>(TTS_VOICES);

export function listVoiceCatalog(): CatalogVoice[] {
  return VOICE_CATALOG.map(voice => ({ ...voice }));
}

export function isCatalogVoiceId(value: unknown): value is string {
  return typeof value === "string" && VOICE_BY_ID.has(value.trim());
}

export function getCatalogVoice(voiceId: string): CatalogVoice | undefined {
  return VOICE_BY_ID.get(voiceId.trim());
}

// ---------------------------------------------------------------------------
// Language detection and speech text cleanup
// ---------------------------------------------------------------------------

const DEVANAGARI = /[\u0900-\u097F]/;

// Common romanized Hindi/Hinglish words. Ambiguous English homographs are
// deliberately kept out of the strong set so English sentences never get
// misclassified as Hinglish.
const HINGLISH_WEAK = new Set([
  "main", "mat", "par", "se", "ka", "ki", "ke", "ko", "mein", "ho", "tha", "thi", "the", "hum", "wo", "woh", "yeh", "ye", "is", "us", "na", "bhi", "to", "hi",
]);
const HINGLISH_STRONG = new Set([
  "hai", "hain", "nahi", "nahin", "kya", "kyun", "kyon", "mujhe", "tumhe", "tum", "tera", "teri", "tere", "mera", "meri", "mere",
  "aap", "aapko", "yaar", "theek", "thik", "accha", "achha", "batao", "bata", "chalo", "bolo", "pyaar", "pyar", "kaise", "kaisa",
  "kahan", "kab", "abhi", "haan", "hoon", "hun", "tujhe", "usko", "uska", "uski", "isko", "iski", "kuch", "koi", "bahut", "bohot",
  "thoda", "zara", "suno", "sunna", "dekho", "dekh", "jao", "aao", "aana", "jaana", "karna", "karo", "kar", "raha", "rahi", "rahe",
  "phir", "fir", "kyunki", "lekin", "magar", "wala", "wali", "wale", "apna", "apni", "apne", "sab", "sach", "jhooth", "dil", "jaan",
  "khushi", "dukhi", "gussa", "pareshan", "thak", "bhookh", "paani", "khana", "ghar", "naam", "yaad", "bhool", "samajh", "samjhe",
  "samjhi", "chup", "ruko", "ruk", "jaldi", "dheere", "bilkul", "shayad", "pakka", "zaroor", "matlab", "waise", "warna", "phir se",
]);

export function detectSpeechLanguage(text: string): SpeechLanguage {
  const clean = (text || "").trim();
  if (!clean) return "en";
  if (DEVANAGARI.test(clean)) return "hi";
  const tokens = clean.toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? [];
  let strong = 0;
  let weak = 0;
  for (const token of tokens) {
    if (HINGLISH_STRONG.has(token)) strong++;
    else if (HINGLISH_WEAK.has(token)) weak++;
  }
  if (strong >= 2) return "hinglish";
  if (strong >= 1 && tokens.length <= 4) return "hinglish";
  if (strong >= 1 && weak >= 1 && strong + weak >= Math.ceil(tokens.length * 0.35)) return "hinglish";
  return "en";
}

/** Removes *action* / **action** narration before speech synthesis. */
export function stripActionsForSpeech(text: string): string {
  if (!text) return "";
  let clean = text.replace(/\*\*[^*]*\*\*/g, " ").replace(/\*[^*]*\*/g, " ");
  // Nested or adjacent markers (e.g. **bold *inner* text**).
  for (let i = 0; i < 2; i++) {
    clean = clean.replace(/\*\*[^*]*\*\*/g, " ").replace(/\*[^*]*\*/g, " ");
  }
  // Drop any unclosed trailing action span starting at an asterisk.
  const firstStar = clean.indexOf("*");
  if (firstStar >= 0) clean = clean.slice(0, firstStar);
  clean = clean.replace(/\*+/g, " ");
  return clean
    .replace(/[ \t]+/g, " ")
    .replace(/\s+([,.!?;:])/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

// ---------------------------------------------------------------------------
// Deterministic per-character voice mapping and provider routing
// ---------------------------------------------------------------------------

function hashIndex(key: string, modulo: number): number {
  const digest = createHash("sha256").update(key).digest();
  return digest.readUInt32BE(0) % modulo;
}

function voicesForProvider(provider: VoiceProvider): CatalogVoice[] {
  return VOICE_CATALOG.filter(voice => voice.provider === provider);
}

/** Stable per-character voice choice within one provider, so a character
 * sounds the same across requests even when no explicit voiceId is set. */
export function deterministicVoiceForProvider(characterKey: string, provider: VoiceProvider): CatalogVoice {
  const voices = voicesForProvider(provider);
  return voices[hashIndex(`${characterKey || "character"}:${provider}`, voices.length)];
}

export function resolveCharacterVoiceId(options: {
  characterId?: string | null;
  characterName?: string | null;
  language?: SpeechLanguage;
  voiceId?: string | null;
}): string {
  if (options.voiceId && isCatalogVoiceId(options.voiceId)) return options.voiceId.trim();
  const language = options.language ?? "en";
  const key = `${options.characterId || ""}:${options.characterName || ""}`;
  const provider: VoiceProvider = language === "en" ? "groq" : "elevenlabs";
  return deterministicVoiceForProvider(key, provider).id;
}

export function providerOrderForLanguage(language: SpeechLanguage): VoiceProvider[] {
  return language === "en" ? ["groq", "elevenlabs", "openai"] : ["elevenlabs", "openai", "groq"];
}

export function parseTtsProviderOverride(raw: string | undefined = process.env.TTS_PROVIDER): VoiceProvider | null {
  const value = (raw ?? "").trim().toLowerCase();
  if (value === "elevenlabs" || value === "eleven" || value === "eleven_labs") return "elevenlabs";
  if (value === "openai" || value === "open_ai") return "openai";
  if (value === "groq" || value === "orpheus") return "groq";
  return null;
}

export function resolveProviderOrder(options: {
  language: SpeechLanguage;
  explicitProvider?: VoiceProvider | null;
  override?: VoiceProvider | null;
}): VoiceProvider[] {
  const order = providerOrderForLanguage(options.language);
  const moveFirst = (provider: VoiceProvider) => {
    const index = order.indexOf(provider);
    if (index > 0) {
      order.splice(index, 1);
      order.unshift(provider);
    }
  };
  if (options.explicitProvider) moveFirst(options.explicitProvider);
  if (options.override) moveFirst(options.override);
  return order;
}

// ---------------------------------------------------------------------------
// Synthesis
// ---------------------------------------------------------------------------

export class SpeechInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SpeechInputError";
  }
}

export class SpeechUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SpeechUnavailableError";
  }
}

export class SpeechSynthesisError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SpeechSynthesisError";
  }
}

export function ttsTimeoutMs(): number {
  const raw = process.env.TTS_TIMEOUT_SECONDS;
  const seconds = raw === undefined || raw.trim() === "" ? NaN : Number(raw);
  return Number.isFinite(seconds) && seconds >= 1 && seconds <= 120 ? seconds * 1000 : 20_000;
}

function getElevenLabsKey(): string | undefined {
  return process.env.ELEVENLABS_API_KEY?.trim() || undefined;
}

function getOpenAIKey(): string | undefined {
  return process.env.OPENAI_API_KEY?.trim() || undefined;
}

async function synthesizeElevenLabsSpeech(text: string, voice: CatalogVoice, apiKey: string, timeoutMs: number) {
  const { body, contentType } = await requestMediaResource(
    `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voice.providerVoiceId)}?output_format=mp3_44100_128`,
    {
      method: "POST",
      headers: {
        "xi-api-key": apiKey,
        "Content-Type": "application/json",
        Accept: "audio/mpeg",
      },
      body: JSON.stringify({
        text,
        model_id: process.env.ELEVENLABS_TTS_MODEL || "eleven_multilingual_v2",
        voice_settings: { stability: 0.5, similarity_boost: 0.75 },
      }),
    },
    "ElevenLabs TTS",
    timeoutMs
  );
  return { audio: body, contentType: contentType.includes("wav") ? "audio/wav" : "audio/mpeg" };
}

async function synthesizeOpenAISpeech(text: string, voice: CatalogVoice, apiKey: string, timeoutMs: number) {
  const { body, contentType } = await requestMediaResource(
    "https://api.openai.com/v1/audio/speech",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: process.env.OPENAI_TTS_MODEL || "gpt-4o-mini-tts",
        voice: voice.providerVoiceId,
        input: text,
        response_format: "mp3",
      }),
    },
    "OpenAI TTS",
    timeoutMs
  );
  return { audio: body, contentType: contentType.includes("wav") ? "audio/wav" : "audio/mpeg" };
}

async function synthesizeGroqSpeechChunks(text: string, voice: CatalogVoice, timeoutMs: number) {
  const keys = getGroqKeys();
  if (keys.length === 0) throw new Error("Groq API key is not configured.");
  const groqVoice = (TTS_VOICES as readonly string[]).includes(voice.providerVoiceId)
    ? (voice.providerVoiceId as TtsVoice)
    : "hannah";
  const chunks = splitForSpeech(text);
  let lastErr: unknown;
  for (const { key } of keys) {
    try {
      const buffers: Buffer[] = [];
      for (const chunk of chunks) {
        buffers.push(await synthesizeGroqSpeech(chunk, groqVoice, key, timeoutMs));
      }
      return { audio: concatWavBuffers(buffers), contentType: "audio/wav" };
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr ?? new Error("Groq speech synthesis failed.");
}

export type SpeechSynthesisInput = {
  text: string;
  characterId?: string | null;
  characterName?: string | null;
  /** Catalog voice id (character.voiceId or per-request voiceId). */
  voiceId?: string | null;
  /** Legacy `/speak` body `voice`: a Groq voice name or a catalog id. */
  legacyVoice?: string | null;
  language?: SpeechLanguage;
};

export type SpeechSynthesisResult = {
  audio: Buffer;
  contentType: string;
  provider: VoiceProvider;
  voiceId: string;
  language: SpeechLanguage;
  spokenText: string;
};

function resolveExplicitVoiceId(voiceId?: string | null, legacyVoice?: string | null): string | undefined {
  if (voiceId && isCatalogVoiceId(voiceId)) return voiceId.trim();
  if (legacyVoice) {
    const trimmed = legacyVoice.trim();
    if (isCatalogVoiceId(trimmed)) return trimmed;
    if (GROQ_VOICE_IDS.has(trimmed)) return `groq-${trimmed}`;
  }
  return undefined;
}

export async function synthesizeCharacterSpeech(input: SpeechSynthesisInput): Promise<SpeechSynthesisResult> {
  const spokenText = stripActionsForSpeech(input.text);
  if (!spokenText) throw new SpeechInputError("No speech text after removing actions.");
  const language = input.language ?? detectSpeechLanguage(spokenText);
  const explicitId = resolveExplicitVoiceId(input.voiceId, input.legacyVoice);
  const explicit = explicitId ? getCatalogVoice(explicitId) : undefined;
  const override = parseTtsProviderOverride();
  const order = resolveProviderOrder({
    language,
    explicitProvider: explicit?.provider ?? null,
    override,
  });
  const characterKey = `${input.characterId || ""}:${input.characterName || ""}`;
  const timeoutMs = ttsTimeoutMs();
  const errors: string[] = [];
  let attempted = 0;

  for (const provider of order) {
    const voice = explicit?.provider === provider
      ? explicit
      : deterministicVoiceForProvider(characterKey, provider);
    try {
      if (provider === "groq") {
        if (!getGroqKeys()[0]?.key) continue;
        attempted++;
        const result = await synthesizeGroqSpeechChunks(spokenText, voice, timeoutMs);
        return { ...result, provider, voiceId: voice.id, language, spokenText };
      }
      if (provider === "elevenlabs") {
        const apiKey = getElevenLabsKey();
        if (!apiKey) continue;
        attempted++;
        const result = await synthesizeElevenLabsSpeech(spokenText, voice, apiKey, timeoutMs);
        return { ...result, provider, voiceId: voice.id, language, spokenText };
      }
      const apiKey = getOpenAIKey();
      if (!apiKey) continue;
      attempted++;
      const result = await synthesizeOpenAISpeech(spokenText, voice, apiKey, timeoutMs);
      return { ...result, provider, voiceId: voice.id, language, spokenText };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      errors.push(`${provider}: ${reason}`);
      console.warn(`[tts] ${provider} synthesis failed:`, reason);
    }
  }

  if (attempted === 0) {
    throw new SpeechUnavailableError("No configured voice provider is available.");
  }
  throw new SpeechSynthesisError(`All configured voice providers failed: ${errors.join("; ")}`);
}

import { checkRateLimit } from "../lib/rateLimit";
import { requireUser } from "../lib/requireUser";
import { Router } from "express";
import { asyncHandler } from "../lib/asyncHandler";
import multer from "multer";
import { prisma } from "../lib/db";
import { getCurrentUserId } from "../lib/auth";
import sharp from "sharp";
import { inspectImage } from "../lib/imageValidation";
import { cloudflareImageTimeoutMs, imageTimeoutMs, imageTotalBudgetMs, requestMediaResource } from "../lib/providers/mediaHttp";
import { uploadAvatarBuffer } from "../lib/b2";
import { generateCloudflareImage, isCloudflareConfigured } from "../lib/providers/cloudflare";
import { generateDicebearAvatar } from "../lib/providers/dicebear";
import { acquireImageGenSlot, releaseImageGenSlot, ImageGenJobData, ImageGenJobResult } from "../lib/imageQueue";
import { ProviderBreaker, isRateLimitError, isTimeoutError } from "../lib/providers/circuitBreaker";

const router = Router();

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

const ALLOWED_TYPES: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};
const MAX_BYTES = 5 * 1024 * 1024; // 5MB

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_BYTES, files: 1, fields: 10, parts: 12 } });

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

const POLLINATIONS_IMAGE_URL = "https://image.pollinations.ai/prompt";
const POLLINATIONS_SAFE_IMAGE_MODEL = "lykon/dreamshaper-8-lcm";
const POLLINATIONS_EXPLICIT_IMAGE_MODEL = "vendouple/uncensored-image-enhanced";

const pollinationsBreaker = new ProviderBreaker("Pollinations", { cooldownSeconds: 30, timeoutTripThreshold: 2, timeoutCooldownSeconds: 15 }, "POLLINATIONS");
// Cloudflare's free tier runs out of daily neurons; once it does, every request
// would waste a round trip on a guaranteed failure, so skip it for a while.
const cloudflareBreaker = new ProviderBreaker("Cloudflare", { cooldownSeconds: 120, timeoutTripThreshold: 3, timeoutCooldownSeconds: 30 }, "CLOUDFLARE_IMAGE");
const customImageApiBreaker = new ProviderBreaker("CustomImageAPI", { cooldownSeconds: 45, timeoutTripThreshold: 2, timeoutCooldownSeconds: 20 }, "CUSTOM_IMAGE");
const CLOUDFLARE_QUOTA_RE = /daily free allocation|neurons|\b4006\b/i;
const POLLINATIONS_LIMIT_RE = /FREE_LIMIT|SERVICE_UNAVAILABLE|API error (?:402|503)\b/i;
// Don't start another provider (or Pollinations retry) with less time than this left.
const MIN_ATTEMPT_MS = 5_000;

export function isStorageUploadError(err: unknown): boolean {
  const code = String((err as any)?.Code ?? (err as any)?.name ?? "");
  const msg = err instanceof Error ? err.message : String(err);
  return (
    /InvalidAccessKeyId|SignatureDoesNotMatch|AccessDenied|NoSuchBucket|InvalidToken/i.test(code) ||
    /InvalidAccessKeyId|B2 storage is not configured|B2_BUCKET_NAME is not set/i.test(msg)
  );
}

async function withPollinationsRetry<T>(fn: (timeoutMs: number) => Promise<T>, totalMs: number, maxAttempts = 3): Promise<T> {
  const deadline = Date.now() + totalMs;
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const remainingMs = deadline - Date.now();
    if (attempt > 1 && remainingMs < MIN_ATTEMPT_MS) throw lastErr;
    try {
      if (pollinationsBreaker.isOpen()) {
        throw new Error("Pollinations circuit breaker open, retry later");
      }
      return await fn(remainingMs);
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      const isRateLimit = isRateLimitError(err) || POLLINATIONS_LIMIT_RE.test(msg);
      const isTimeout = isTimeoutError(err);
      if ((isRateLimit || isTimeout) && pollinationsBreaker.isOpen()) {
        throw err;
      }
      const isQueueFull = /429|Too Many Requests|Queue full/i.test(msg);
      if (!isQueueFull || attempt === maxAttempts) {
        if (isRateLimit) {
          pollinationsBreaker.trip(err);
        } else if (isTimeout) {
          pollinationsBreaker.recordTimeout();
        }
        throw err;
      }
      const backoffMs = 500 * attempt;
      await new Promise((resolve) => setTimeout(resolve, backoffMs));
    }
  }
  throw lastErr;
}

async function generatePollinationsAvatar(
  character: { isExplicit?: boolean },
  prompt: string,
  timeoutMs: number
): Promise<Buffer> {
  const params = new URLSearchParams({
    width: "1024",
    height: "1024",
    model: character.isExplicit ? POLLINATIONS_EXPLICIT_IMAGE_MODEL : POLLINATIONS_SAFE_IMAGE_MODEL,
    nologo: "true",
    safe: character.isExplicit ? "false" : "true",
    seed: String(Date.now() % 1_000_000),
    steps: "35",
    // Explicitly pinned off: Pollinations' `enhance` flag lets an LLM
    // rewrite the prompt before generation. Default is already false,
    // but we pin it so a user's exact custom prompt can never get
    // silently reworded if that default ever changes upstream.
    enhance: "false",
  });
  const apiKey = process.env.POLLINATIONS_API_KEY;
  if (apiKey) params.set("key", apiKey);

  const url = `${POLLINATIONS_IMAGE_URL}/${encodeURIComponent(prompt)}?${params.toString()}`;

  const { body } = await requestMediaResource(url, {}, "Pollinations", timeoutMs);
  return body;
}

async function generatePollinationsBackground(
  isExplicit: boolean,
  prompt: string,
  timeoutMs: number
): Promise<Buffer> {
  const params = new URLSearchParams({
    width: "1920",
    height: "1080",
    model: isExplicit ? POLLINATIONS_EXPLICIT_IMAGE_MODEL : POLLINATIONS_SAFE_IMAGE_MODEL,
    nologo: "true",
    safe: isExplicit ? "false" : "true",
    seed: String(Date.now() % 1_000_000),
    steps: "35",
    enhance: "false",
  });
  const apiKey = process.env.POLLINATIONS_API_KEY;
  if (apiKey) params.set("key", apiKey);

  const url = `${POLLINATIONS_IMAGE_URL}/${encodeURIComponent(prompt)}?${params.toString()}`;

  const { body } = await requestMediaResource(url, {}, "Pollinations", timeoutMs);
  return body;
}

// ---------------------------------------------------------------------------
// Prompt builders
// ---------------------------------------------------------------------------

function buildAvatarPrompt(
  character: {
    name: string;
    tagline: string;
    personality: string;
    isExplicit?: boolean;
    avatarPrompt?: string | null;
  },
  customPrompt?: string
): string {
  if (customPrompt?.trim()) {
    return customPrompt.trim();
  }

  if (character.avatarPrompt?.trim()) {
    return character.avatarPrompt.trim();
  }

  return `A highly polished digital portrait of a fictional character named ${character.name}. Tagline: ${character.tagline || "n/a"}. Traits: ${character.personality}.`;
}

function buildBackgroundPrompt(
  character: {
    name: string;
    tagline: string;
    backstory?: string;
    isExplicit?: boolean;
  },
  customPrompt?: string
): string {
  if (customPrompt?.trim()) {
    return customPrompt.trim();
  }

  const parts = [
    `A background scene for ${character.name}.`,
    character.tagline ? `Tagline: ${character.tagline}.` : null,
    character.backstory?.trim() ? `Setting: ${character.backstory.trim().slice(0, 500)}.` : null,
  ].filter(Boolean);

  return parts.join(" ");
}

function isCustomImageApiConfigured(): boolean {
  return Boolean(process.env.IMAGE_API_URL?.trim() && process.env.IMAGE_API_KEY?.trim());
}

/**
 * Optional paid OpenAI-compatible image endpoint (e.g. Together Flux, Venice,
 * Fireworks, RunPod Serverless, Fal proxy). Completely inert unless both
 * IMAGE_API_URL and IMAGE_API_KEY are set in Render env vars.
 */
async function generateCustomApiImage(
  prompt: string,
  kind: "avatar" | "background" | "scene",
  timeoutMs: number
): Promise<Buffer> {
  const endpoint = process.env.IMAGE_API_URL!.trim();
  const apiKey = process.env.IMAGE_API_KEY!.trim();
  const model = process.env.IMAGE_API_MODEL?.trim() || "black-forest-labs/FLUX.1-schnell";
  const size = kind === "background" ? "1344x768" : "1024x1024";
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(5_000, timeoutMs));
  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model,
        prompt,
        n: 1,
        size,
        response_format: "b64_json",
      }),
      signal: controller.signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`CustomImageAPI error ${res.status}: ${text.slice(0, 200)}`);
    }
    const json = (await res.json()) as { data?: Array<{ b64_json?: string; url?: string }> };
    const first = json?.data?.[0];
    if (first?.b64_json) {
      return Buffer.from(first.b64_json, "base64");
    }
    if (first?.url) {
      const { body } = await requestMediaResource(first.url, {}, "CustomImageAPI", Math.max(5_000, timeoutMs));
      return body;
    }
    throw new Error("CustomImageAPI returned no image payload");
  } finally {
    clearTimeout(timer);
  }
}

export function buildSceneImagePrompt(
  character: {
    name: string;
    tagline?: string | null;
    personality?: string | null;
    avatarPrompt?: string | null;
    scenePromptTemplate?: string | null;
  },
  sceneContext: string,
  opts: { mode?: "scene" | "selfie"; customPrompt?: string } = {}
): string {
  const parts: string[] = [];
  if (opts.mode === "selfie") {
    parts.push(`Candid eye-level close-up selfie photograph of ${character.name}, natural lighting, expressive face.`);
  }
  if (character.avatarPrompt?.trim()) {
    parts.push(character.avatarPrompt.trim().slice(0, 900));
  } else {
    parts.push(`Character ${character.name}${character.tagline ? `, ${character.tagline}` : ""}.`);
  }
  if (character.scenePromptTemplate?.trim()) {
    parts.push(character.scenePromptTemplate.trim().slice(0, 600));
  }
  const activeBeat = (opts.customPrompt?.trim() || sceneContext || "")
    .replace(/\*+/g, "")
    .replace(/["\u201c\u201d]+/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 500);
  if (activeBeat) {
    parts.push(`Current moment: ${activeBeat}`);
  }
  return parts.join(" ").slice(0, 1800);
}

// ---------------------------------------------------------------------------
// Image generation
// ---------------------------------------------------------------------------

async function validateGeneratedImage(bytes: Buffer): Promise<void> {
  await inspectImage(bytes);
  // Metadata alone accepts some truncated images; force an actual decode.
  await sharp(bytes, { limitInputPixels: 40_000_000 }).resize(1, 1).png().toBuffer();
}

type ProviderAttempt = { name: string; timeoutMs: number; run: (timeoutMs: number) => Promise<Buffer>; breaker?: ProviderBreaker };

export async function processImageGen(data: ImageGenJobData): Promise<ImageGenJobResult> {
  await acquireImageGenSlot();
  try {
    const { prompt, isExplicit, kind } = data;
    const timeoutMs = imageTimeoutMs();
    const startedAt = Date.now();
    const budgetMs = imageTotalBudgetMs();

    // Ordered priority chain, not a race: each provider is tried in turn
    // and the first success wins. Every attempt's timeout is clamped to the
    // time left in the total budget (IMAGE_GEN_TOTAL_BUDGET_SECONDS).
    //
    // Order: Cloudflare Klein 4B (4-step model, fastest and most reliable)
    // first, Pollinations as fallback. EXPLICIT characters keep Pollinations
    // first because its uncensored model is the one built for them.
    //
    // Gemini was removed (2026-08-24): its image models returned a hard
    // `limit: 0` free-tier quota for this project on every model tested.
    // Hugging Face was removed the same day: no stable public REST contract
    // for image models via Inference Providers.
    const pollinationsAttempt: ProviderAttempt = {
      name: "pollinations",
      timeoutMs,
      run: (t) => kind === "background"
        ? withPollinationsRetry((per) => generatePollinationsBackground(isExplicit, prompt, per), t)
        : withPollinationsRetry((per) => generatePollinationsAvatar({ isExplicit }, prompt, per), t),
      breaker: pollinationsBreaker,
    };
    const cloudflareAttempt: ProviderAttempt = {
      name: "cloudflare",
      timeoutMs: cloudflareImageTimeoutMs(),
      // Klein cost/latency scales with pixels. Backgrounds are rendered at
      // 1536x864 (16:9, multiples of 16); the background route upscales and
      // crops to 1920x1080 afterwards.
      run: (t) => generateCloudflareImage(
        prompt,
        t,
        kind === "background" ? { width: 1536, height: 864 } : { width: 1024, height: 1024 }
      ),
      breaker: cloudflareBreaker,
    };
    const customApiAttempt: ProviderAttempt | null = isCustomImageApiConfigured()
      ? {
          name: "custom-image-api",
          timeoutMs,
          run: (t) => generateCustomApiImage(prompt, kind, t),
          breaker: customImageApiBreaker,
        }
      : null;

    const baseChain: ProviderAttempt[] = isExplicit
      ? [pollinationsAttempt, cloudflareAttempt]
      : [cloudflareAttempt, pollinationsAttempt];
    const chain: ProviderAttempt[] = customApiAttempt ? [customApiAttempt, ...baseChain] : baseChain;

    const errors: string[] = [];

    for (const attempt of chain) {
      if (attempt.name === "cloudflare" && !isCloudflareConfigured()) {
        errors.push("cloudflare: not configured");
        continue;
      }
      if (attempt.breaker?.isOpen()) {
        errors.push(`${attempt.name}: circuit breaker open, skipped`);
        continue;
      }
      const remainingMs = budgetMs - (Date.now() - startedAt);
      if (remainingMs < MIN_ATTEMPT_MS) {
        errors.push(`${attempt.name}: skipped, total time budget used up`);
        continue;
      }
      try {
        const bytes = await attempt.run(Math.min(attempt.timeoutMs, remainingMs));
        // Validate while still inside the provider attempt so corrupt/HTML
        // success responses trigger fallback instead of failing during upload.
        await validateGeneratedImage(bytes);
        attempt.breaker?.reset();
        return { bytes, provider: attempt.name };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`[avatar] ${attempt.name} failed: ${msg.slice(0, 300)}`);
        errors.push(`${attempt.name}: ${msg}`);
        // withPollinationsRetry() already trips its own breaker
        // internally on a final rate-limit/timeout failure; avoid
        // double-tripping it here.
        if (attempt.breaker && attempt.name !== "pollinations") {
          if (isRateLimitError(err) || CLOUDFLARE_QUOTA_RE.test(msg)) attempt.breaker.trip(err);
          else if (isTimeoutError(err)) attempt.breaker.recordTimeout();
        }
      }
    }

    // Best-effort final fallback for avatars only (DiceBear has no
    // background/scene equivalent): every real AI provider failed, so
    // hand back a deterministic procedural avatar instead of a hard
    // error. Seeded from the prompt so retries for the same character
    // return a consistent placeholder rather than a different random
    // one each time.
    if (kind === "avatar") {
      try {
        // DiceBear is a fast procedural fallback: give it a short, bounded slice even when the budget is spent.
        const bytes = await generateDicebearAvatar(prompt, Math.min(timeoutMs, Math.max(MIN_ATTEMPT_MS, budgetMs - (Date.now() - startedAt))));
        await validateGeneratedImage(bytes);
        return { bytes, provider: "dicebear-fallback" };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(`dicebear: ${msg}`);
      }
    }

    throw new Error(`All providers failed: ${errors.join("; ")}`);
  } finally {
    releaseImageGenSlot();
  }
}

export function startImageGenWorker(): void {
  console.log("[image-queue] Using in-memory queue (BullMQ Postgres backend disabled)");
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

// POST /api/characters/:id/avatar — upload an image file
router.post("/:id/avatar", requireUser, upload.single("avatar"), asyncHandler(async (req, res) => {
  const userId = res.locals.uploadUserId as string;
  if (!userId) return res.status(401).json({ error: "Not signed in." });

  const character = await prisma.character.findUnique({ where: { id: req.params.id } });
  if (!character || character.ownerId !== userId) {
    return res.status(404).json({ error: "Character not found." });
  }

  const file = req.file;
  if (!file) {
    return res.status(400).json({ error: "No image file was sent." });
  }
  const ext = ALLOWED_TYPES[file.mimetype];
  if (!ext) {
    return res.status(400).json({ error: "Use a PNG, JPEG, WebP, or GIF image." });
  }

  const publicId = `${req.params.id}-${Date.now()}`;
  const avatarUrl = await uploadAvatarBuffer(file.buffer, publicId);
  const updated = await prisma.character.update({ where: { id: req.params.id }, data: { avatarUrl } });

  return res.json({ character: updated });
}));

// POST /api/characters/:id/avatar/generate — AI-generate an avatar
router.post("/:id/avatar/generate", asyncHandler(async (req, res) => {
  const userId = await getCurrentUserId(req);
  if (!userId) return res.status(401).json({ error: "Not signed in." });

  const character = await prisma.character.findUnique({ where: { id: req.params.id } });
  if (!character || character.ownerId !== userId) {
    return res.status(404).json({ error: "Character not found." });
  }

  const limit = checkRateLimit(`character-image:${userId}`, 10, 60 * 60);
  if (limit.limited) { res.set("Retry-After", String(limit.retryAfterSeconds)); return res.status(429).json({ error: "Too many image generations. Please try again later." }); }
  const body = req.body ?? {};
  const customPrompt = typeof body.prompt === "string" ? body.prompt.trim().slice(0, 2000) : undefined;
  const prompt = buildAvatarPrompt(character, customPrompt);

  try {
    const result = await processImageGen({ prompt, isExplicit: !!character.isExplicit, kind: "avatar" });
    const cleanBytes = await sharp(result.bytes).sharpen().toBuffer().catch(() => result.bytes);
    const publicId = `${req.params.id}-${Date.now()}-generated`;
    const avatarUrl = await uploadAvatarBuffer(cleanBytes, publicId);
    const updated = await prisma.character.update({ where: { id: req.params.id }, data: { avatarUrl } });
    console.log(`[avatar] generated via ${result.provider}`);
    return res.json({ character: updated, imageGeneration: { provider: result.provider, isFallback: result.provider === "dicebear-fallback" } });
  } catch (err) {
    console.error("Avatar generation failed", err);
    if ((err as any)?.status === 503 && (err as any)?.expose) {
      res.set("Retry-After", "5");
      return res.status(503).json({ error: (err as Error).message });
    }
    if (isStorageUploadError(err)) {
      return res.status(502).json({ error: "Image was generated, but image storage rejected the upload. Check B2 storage credentials." });
    }
    return res.status(502).json({ error: "Avatar generation failed. Try again, or upload an image instead." });
  }
}));

// ---------------------------------------------------------------------------
// Background generation
// ---------------------------------------------------------------------------

// POST /api/characters/:id/background/generate — AI-generate a chat background/wallpaper image
router.post("/:id/background/generate", asyncHandler(async (req, res) => {
  const userId = await getCurrentUserId(req);
  if (!userId) return res.status(401).json({ error: "Not signed in." });

  const character = await prisma.character.findUnique({ where: { id: req.params.id } });
  if (!character || character.ownerId !== userId) {
    return res.status(404).json({ error: "Character not found." });
  }

  const limit = checkRateLimit(`character-image:${userId}`, 10, 60 * 60);
  if (limit.limited) { res.set("Retry-After", String(limit.retryAfterSeconds)); return res.status(429).json({ error: "Too many image generations. Please try again later." }); }
  const body = req.body ?? {};
  const customPrompt = typeof body.prompt === "string" ? body.prompt.trim().slice(0, 2000) : undefined;
  const prompt = buildBackgroundPrompt(character, customPrompt);

  try {
    const result = await processImageGen({ prompt, isExplicit: !!character.isExplicit, kind: "background" });
    let cleanBytes = await sharp(result.bytes).sharpen().toBuffer().catch(() => result.bytes);
    if (cleanBytes.length) {
      cleanBytes = await sharp(cleanBytes)
        .resize(1920, 1080, { fit: "cover" })
        .toBuffer()
        .catch(() => cleanBytes);
    }
    const publicId = `${req.params.id}-${Date.now()}-bg`;
    const backgroundUrl = await uploadAvatarBuffer(cleanBytes, publicId);
    const updated = await prisma.character.update({ where: { id: req.params.id }, data: { backgroundUrl } });
    console.log(`[background] generated via ${result.provider}`);
    return res.json({ character: updated, imageGeneration: { provider: result.provider, isFallback: result.provider === "dicebear-fallback" } });
  } catch (err) {
    console.error("Background generation failed", err);
    if ((err as any)?.status === 503 && (err as any)?.expose) {
      res.set("Retry-After", "5");
      return res.status(503).json({ error: (err as Error).message });
    }
    if (isStorageUploadError(err)) {
      return res.status(502).json({ error: "Background was generated, but image storage rejected the upload. Check B2 storage credentials." });
    }
    return res.status(502).json({ error: "Background generation failed. Try again with a different prompt." });
  }
}));

// POST /api/characters/:id/background — upload a custom background image
router.post("/:id/background", requireUser, upload.single("background"), asyncHandler(async (req, res) => {
  const userId = res.locals.uploadUserId as string;
  if (!userId) return res.status(401).json({ error: "Not signed in." });

  const character = await prisma.character.findUnique({ where: { id: req.params.id } });
  if (!character || character.ownerId !== userId) {
    return res.status(404).json({ error: "Character not found." });
  }

  const file = req.file;
  if (!file) {
    return res.status(400).json({ error: "No image file was sent." });
  }
  const ext = ALLOWED_TYPES[file.mimetype];
  if (!ext) {
    return res.status(400).json({ error: "Use a PNG, JPEG, WebP, or GIF image." });
  }

  const publicId = `${req.params.id}-${Date.now()}-bg`;
  const backgroundUrl = await uploadAvatarBuffer(file.buffer, publicId);
  const updated = await prisma.character.update({ where: { id: req.params.id }, data: { backgroundUrl } });

  return res.json({ character: updated });
}));

// DELETE /api/characters/:id/background — remove the background image
router.delete("/:id/background", asyncHandler(async (req, res) => {
  const userId = await getCurrentUserId(req);
  if (!userId) return res.status(401).json({ error: "Not signed in." });

  const character = await prisma.character.findUnique({ where: { id: req.params.id } });
  if (!character || character.ownerId !== userId) {
    return res.status(404).json({ error: "Character not found." });
  }

  const updated = await prisma.character.update({
    where: { id: req.params.id },
    data: { backgroundUrl: null },
  });

  return res.json({ character: updated });
}));

export default router;

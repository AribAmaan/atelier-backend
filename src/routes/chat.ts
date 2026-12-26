import { Router } from "express";
import { createHash } from "node:crypto";
import { buildAwarenessTurnGuard } from "../lib/conversationAwareness";
import { formatTurnSteers, planTurnSteers } from "../lib/providers/turnDirector";
import { resolveArms } from "../lib/roleplayFlags";
import { logReplyTelemetry } from "../lib/replyTelemetry";
import { anchorPlacement, buildRecencyAnchor, insertTailSystemMessage, withRecencyAnchor } from "../lib/providers/recencyAnchor";
import { buildStoryContext } from "../lib/storyContext";
import type { Prisma } from "@prisma/client";
import { asyncHandler } from "../lib/asyncHandler";
import { prisma } from "../lib/db";
import { getCurrentUserId } from "../lib/auth";
import { checkRateLimit } from "../lib/rateLimit";
import {
  buildSystemPrompt,
  streamChatWithFallback,
  summarizeConversation,
  RECENT_MESSAGE_WINDOW,
  SUMMARIZE_TRIGGER,
  parseSpiceLevel,
  parseRoleplayStyle,
  withPersonaAnchor,
  maxTokensForIntelligence,
} from "../lib/providers";
import { ReplyStreamCleaner } from "../lib/providers/streamCleanup";
import { isRepeatRequest } from "../lib/providers/replyRepeat";
import { estimateTokens, hazelnutContextEnabled, buildRecallQuery, recallTerms, expandRecallSearchTerms, hasMemoryCallbackCue, selectHazelnutContext, hazelnutMinHistoryTokens } from "../lib/hazelnutContext";
import { withTokenAccounting } from "../lib/providers/tokenStats";
import { planReply, parseReplyLengthPreference } from "../lib/providers/replyPolicy";
import { buildDirectorTailNote, buildRoleplayTurnGuard, detectSpeakerHandoff, formatRoleplayInput, insertDirectorNote, sanitizeSceneDirective } from "../lib/roleplayInput";
import type { GenParams, UserPersona } from "../lib/providers";
import { resolveEngineForTier, normalizeMembershipTier, PREMIUM_ENGINE_ID } from "../lib/providers/engines";
import { computeRelationshipLevel } from "../lib/relationship";
import { isMatureSceneActive } from "../lib/providers/matureScene";
import { synthesizeCharacterSpeech, SpeechInputError, SpeechUnavailableError, SpeechSynthesisError } from "../lib/providers/tts";
import {
  selectActiveLoreEntries,
  parseLoreKeywords,
  MAX_LORE_ENTRIES_PER_CHARACTER,
  MAX_LORE_TITLE_LENGTH,
  MAX_LORE_KEYWORDS_LENGTH,
  MAX_LORE_CONTENT_LENGTH,
  type LoreEntryRecord,
} from "../lib/lorebook";
import { buildSceneImagePrompt, isStorageUploadError, processImageGen } from "./avatar";
import { finalizeGeneratedImage } from "../lib/finalizeImage";
import { uploadSceneBuffer } from "../lib/b2";
import { userFacingError } from "../lib/userFacingErrors";

const router = Router();

const MAX_MESSAGE_LENGTH = 4000;
// Prevent overlapping generations/mutations on the same server instance.
// Locks are scoped per conversation thread so one story never blocks another
// story of the same character. Legacy unscoped chats share a ":legacy" key.
const activeGenerations = new Set<string>();
const activeSummaries = new Set<string>();
// Characters currently being wiped wholesale (bulk delete / full reset).
const activeBulkDeletes = new Set<string>();

function conversationLockKey(characterId: string, conversationId?: string | null): string {
  return conversationId ? `${characterId}:${conversationId}` : `${characterId}:legacy`;
}

function hasActiveWorkForCharacter(characterId: string): boolean {
  if (activeBulkDeletes.has(characterId)) return true;
  const prefix = `${characterId}:`;
  for (const key of activeGenerations) if (key.startsWith(prefix)) return true;
  for (const key of activeSummaries) if (key.startsWith(prefix)) return true;
  return false;
}

function conversationThreadBusy(characterId: string, conversationId?: string | null): boolean {
  if (activeBulkDeletes.has(characterId)) return true;
  const key = conversationLockKey(characterId, conversationId);
  return activeGenerations.has(key) || activeSummaries.has(key);
}

// ---------------------------------------------------------------------------
// System prompt cache - avoids rebuilding prompts for unchanged characters
// ---------------------------------------------------------------------------
// Keyed by a hash of the character fields and generation settings that
// contribute to the prompt, so changed inputs invalidate cached content.
// Cache auto-expires after 5 minutes to handle edge cases.
// ---------------------------------------------------------------------------
interface CachedPrompt {
  prompt: string;
  expiresAt: number;
}
const promptCache = new Map<string, CachedPrompt>();
const PROMPT_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes

function getCachedPrompt(key: string): string | null {
  const cached = promptCache.get(key);
  if (!cached) return null;
  if (Date.now() > cached.expiresAt) {
    promptCache.delete(key);
    return null;
  }
  return cached.prompt;
}

function setCachedPrompt(key: string, prompt: string): void {
  // Limit cache size to prevent memory leaks
  if (promptCache.size > 1000) {
    // Delete oldest entries
    const now = Date.now();
    for (const [k, v] of promptCache) {
      if (now > v.expiresAt) promptCache.delete(k);
    }
    // If still too large, delete first 100 entries
    if (promptCache.size > 1000) {
      let count = 0;
      for (const k of promptCache.keys()) {
        if (count++ >= 100) break;
        promptCache.delete(k);
      }
    }
  }
  promptCache.set(key, { prompt, expiresAt: Date.now() + PROMPT_CACHE_TTL_MS });
}

// ---------------------------------------------------------------------------
// Conversation threads, message variants, pins, persona, and memory scope
// ---------------------------------------------------------------------------
// The conversation/pin tables are new. Route-level test harnesses that only
// mock the original character/user/message models must keep working, so every
// use of those models is capability-guarded and falls back to the legacy
// single-thread Character.memory* fields.
// ---------------------------------------------------------------------------
type ConversationRow = {
  id: string;
  characterId: string;
  userId: string;
  title: string;
  memorySummary: string;
  summarizedThrough: number;
  recallAfterCreatedAt: Date | null;
  recallAfterId: string;
  explicitEverUsed: boolean;
  personaId?: string | null;
  createdAt?: Date;
  updatedAt?: Date;
};

type PinRow = {
  id: string;
  characterId?: string;
  userId?: string;
  conversationId?: string | null;
  content: string;
  category?: string;
  createdAt?: Date;
  updatedAt?: Date;
};

type MessageVariantCarrier = {
  id?: string;
  role?: string;
  content: string;
  createdAt?: Date;
  variantsJson?: string | null;
  activeVariant?: number | null;
  conversationId?: string | null;
};

function conversationDelegate(): any | null {
  const delegate = (prisma as any).conversation;
  if (!delegate || typeof delegate !== "object") return null;
  if (
    typeof delegate.findMany !== "function" &&
    typeof delegate.findFirst !== "function" &&
    typeof delegate.findUnique !== "function"
  ) return null;
  return delegate;
}

function pinnedMemoryDelegate(): any | null {
  const delegate = (prisma as any).pinnedMemory;
  if (!delegate || typeof delegate !== "object") return null;
  if (typeof delegate.findMany !== "function" && typeof delegate.findFirst !== "function") return null;
  return delegate;
}

function conversationTime(conversation: ConversationRow): number {
  const value = conversation.updatedAt ?? conversation.createdAt;
  const time = value ? new Date(value).getTime() : 0;
  return Number.isFinite(time) ? time : 0;
}

// Monotonic timestamps for explicit conversation mutations (create / open /
// touch). Using a strictly increasing wall-clock stamp keeps "most recently
// updated is active" deterministic even when the surrounding store injects a
// fixed clock for seeded rows.
let lastConversationStamp = 0;
function nextConversationStamp(): Date {
  const now = Date.now();
  lastConversationStamp = Math.max(now, lastConversationStamp + 1);
  return new Date(lastConversationStamp);
}

async function listConversations(characterId: string, userId: string): Promise<ConversationRow[]> {
  const delegate = conversationDelegate();
  if (!delegate) return [];
  let rows: ConversationRow[] = [];
  try {
    if (typeof delegate.findMany === "function") {
      const found = await delegate.findMany({
        where: { characterId, userId },
        orderBy: [{ updatedAt: "desc" }, { createdAt: "desc" }, { id: "desc" }],
      });
      rows = Array.isArray(found) ? found : [];
    } else if (typeof delegate.findFirst === "function") {
      const one = await delegate.findFirst({
        where: { characterId, userId },
        orderBy: [{ updatedAt: "desc" }, { createdAt: "desc" }, { id: "desc" }],
      });
      rows = one ? [one] : [];
    }
  } catch (err) {
    console.warn("[chat] conversation list unavailable:", err);
    return [];
  }
  // Mocks may ignore orderBy; enforce the same ordering in memory.
  return rows
    .map((row, index) => ({ row, index }))
    .sort((a, b) => conversationTime(b.row) - conversationTime(a.row) || a.index - b.index)
    .map(entry => entry.row);
}

async function getConversationForUser(characterId: string, userId: string, conversationId: string): Promise<ConversationRow | null> {
  const delegate = conversationDelegate();
  if (!delegate) return null;
  try {
    if (typeof delegate.findFirst === "function") {
      const found = await delegate.findFirst({ where: { id: conversationId, characterId, userId } });
      return found ?? null;
    }
    if (typeof delegate.findUnique === "function") {
      const found = await delegate.findUnique({ where: { id: conversationId } });
      if (found && found.characterId === characterId && found.userId === userId) return found;
    }
  } catch (err) {
    console.warn("[chat] conversation lookup unavailable:", err);
  }
  return null;
}

async function clearLegacyCharacterMemory(characterId: string): Promise<void> {
  if (typeof (prisma.character as any)?.update !== "function") return;
  try {
    await prisma.character.update({
      where: { id: characterId },
      data: { memorySummary: "", summarizedThrough: 0, recallAfterCreatedAt: null, recallAfterId: "" },
    });
  } catch (err) {
    console.warn("[chat] could not clear legacy character memory:", err);
  }
}

// Coalesce concurrent first-open requests for the same (user, character) so
// two parallel GETs never race to create duplicate default stories.
const defaultConversationInFlight = new Map<string, Promise<ConversationRow | null>>();

async function ensureDefaultConversation(characterId: string, userId: string, character: any): Promise<ConversationRow | null> {
  const delegate = conversationDelegate();
  if (!delegate) return null;
  const existing = await listConversations(characterId, userId);
  if (existing.length > 0) return existing[0];
  if (typeof delegate.create !== "function") return null;

  const flightKey = `${userId}:${characterId}`;
  const inFlight = defaultConversationInFlight.get(flightKey);
  if (inFlight) return inFlight;

  const work = (async (): Promise<ConversationRow | null> => {
    const createInTx = async (tx: any): Promise<ConversationRow | null> => {
      if (typeof tx.$executeRaw === "function") {
        try {
          await tx.$executeRaw`SELECT id FROM \`Character\` WHERE id = ${characterId} FOR UPDATE`;
        } catch {
          // Non-SQL test doubles may not support FOR UPDATE; single-flight still serializes in-process.
        }
      }
      const txConv = tx.conversation ?? delegate;
      if (txConv && typeof txConv.findMany === "function") {
        const rechecked = await txConv.findMany({
          where: { characterId, userId },
          orderBy: [{ updatedAt: "desc" }, { createdAt: "desc" }, { id: "desc" }],
        });
        if (Array.isArray(rechecked) && rechecked.length > 0) return rechecked[0];
      } else if (txConv && typeof txConv.findFirst === "function") {
        const rechecked = await txConv.findFirst({
          where: { characterId, userId },
          orderBy: [{ updatedAt: "desc" }, { createdAt: "desc" }, { id: "desc" }],
        });
        if (rechecked) return rechecked;
      }

      const created: ConversationRow = await txConv.create({
        data: {
          characterId,
          userId,
          title: "New story",
          memorySummary: character.memorySummary ?? "",
          summarizedThrough: Number.isInteger(character.summarizedThrough) ? character.summarizedThrough : 0,
          recallAfterCreatedAt: character.recallAfterCreatedAt ?? null,
          recallAfterId: character.recallAfterId ?? "",
          explicitEverUsed: Boolean(character.explicitEverUsed),
        },
      });
      // Adopt legacy unscoped messages into the freshly created default thread.
      const txMsg = tx.message ?? (prisma.message as any);
      if (txMsg && typeof txMsg.updateMany === "function") {
        try {
          await txMsg.updateMany({
            where: { characterId, userId, conversationId: null },
            data: { conversationId: created.id },
          });
        } catch (err) {
          console.warn("[chat] could not adopt legacy messages into default conversation:", err);
        }
      }
      // Memory now lives on the conversation. Character.explicitEverUsed remains
      // the character-wide relationship marker.
      const txChar = tx.character ?? (prisma.character as any);
      if (txChar && typeof txChar.update === "function") {
        try {
          await txChar.update({
            where: { id: characterId },
            data: { memorySummary: "", summarizedThrough: 0, recallAfterCreatedAt: null, recallAfterId: "" },
          });
        } catch (err) {
          console.warn("[chat] could not clear legacy character memory:", err);
        }
      }
      return created;
    };

    if (typeof (prisma as any).$transaction === "function") {
      return prisma.$transaction(tx => createInTx(tx));
    }
    return createInTx(prisma);
  })().finally(() => {
    defaultConversationInFlight.delete(flightKey);
  });

  defaultConversationInFlight.set(flightKey, work);
  return work;
}

async function resolveConversationForRequest(
  characterId: string,
  userId: string,
  character: any,
  conversationIdRaw: unknown
): Promise<{ conversation: ConversationRow | null; error?: string }> {
  const delegate = conversationDelegate();
  if (!delegate) return { conversation: null };
  const conversationId = typeof conversationIdRaw === "string" && conversationIdRaw.trim() ? conversationIdRaw.trim() : null;
  if (conversationId) {
    const conversation = await getConversationForUser(characterId, userId, conversationId);
    if (!conversation) return { conversation: null, error: "Conversation not found." };
    return { conversation };
  }
  return { conversation: await ensureDefaultConversation(characterId, userId, character) };
}

async function createFreshConversation(characterId: string, userId: string, rawTitle: unknown): Promise<ConversationRow | null> {
  const delegate = conversationDelegate();
  if (!delegate || typeof delegate.create !== "function") return null;
  const title = typeof rawTitle === "string" && rawTitle.trim() ? rawTitle.trim().slice(0, 120) : "New story";
  const stamp = nextConversationStamp();
  return delegate.create({
    data: {
      characterId,
      userId,
      title,
      memorySummary: "",
      summarizedThrough: 0,
      recallAfterCreatedAt: null,
      recallAfterId: "",
      explicitEverUsed: false,
      createdAt: stamp,
      updatedAt: stamp,
    },
  });
}

async function touchConversation(conversationId?: string | null): Promise<void> {
  if (!conversationId) return;
  const delegate = conversationDelegate();
  if (!delegate || typeof delegate.update !== "function") return;
  try {
    await delegate.update({ where: { id: conversationId }, data: { updatedAt: nextConversationStamp() } });
  } catch {
    // Ordering metadata is best-effort; never fail a chat turn over it.
  }
}

/** Migrates legacy unscoped messages/memory into a default story on first use. */
async function migrateLegacyIntoDefaultIfNeeded(characterId: string, userId: string, character: any): Promise<void> {
  if (!conversationDelegate()) return;
  const existing = await listConversations(characterId, userId);
  if (existing.length > 0) return;
  let legacyMessages = 0;
  if (typeof (prisma.message as any)?.count === "function") {
    try {
      legacyMessages = await prisma.message.count({ where: { characterId, userId } });
    } catch {
      legacyMessages = 0;
    }
  }
  const hasLegacyMemory = Boolean(
    (character.memorySummary ?? "").trim() ||
    (Number.isInteger(character.summarizedThrough) && character.summarizedThrough > 0) ||
    (character.recallAfterCreatedAt && character.recallAfterId)
  );
  if (legacyMessages > 0 || hasLegacyMemory) {
    await ensureDefaultConversation(characterId, userId, character);
  }
}

function messageScopeWhere(
  characterId: string,
  userId: string,
  conversation: ConversationRow | null
): { characterId: string; userId: string; conversationId?: string } {
  return conversation
    ? { characterId, userId, conversationId: conversation.id }
    : { characterId, userId };
}

type MemoryScope = {
  memorySummary: string;
  summarizedThrough: number;
  recallAfterCreatedAt: Date | null;
  recallAfterId: string;
  explicitEverUsed: boolean;
};

function memoryScopeFor(character: any, conversation: ConversationRow | null): MemoryScope {
  if (conversation) {
    return {
      memorySummary: conversation.memorySummary ?? "",
      summarizedThrough: Number.isInteger(conversation.summarizedThrough) ? conversation.summarizedThrough : 0,
      recallAfterCreatedAt: conversation.recallAfterCreatedAt ?? null,
      recallAfterId: conversation.recallAfterId ?? "",
      explicitEverUsed: Boolean(conversation.explicitEverUsed),
    };
  }
  return {
    memorySummary: character.memorySummary ?? "",
    summarizedThrough: Number.isInteger(character.summarizedThrough) ? character.summarizedThrough : 0,
    recallAfterCreatedAt: character.recallAfterCreatedAt ?? null,
    recallAfterId: character.recallAfterId ?? "",
    explicitEverUsed: Boolean(character.explicitEverUsed),
  };
}

function recallCutoffClause(scope: MemoryScope): Record<string, unknown>[] {
  if (!scope.recallAfterCreatedAt) return [];
  return [{
    OR: [
      { createdAt: { gt: scope.recallAfterCreatedAt } },
      { createdAt: scope.recallAfterCreatedAt, id: { gt: scope.recallAfterId } },
    ],
  }];
}

/** Bounded older-history recall: one recent-candidate sweep (so semantic
 * matches that never contain a query keyword are still found) plus one
 * keyword sweep. Both are scoped to the active conversation and respect the
 * forget-memory recall cutoff. */
async function fetchOlderHistoryRecall(options: {
  characterId: string;
  userId: string;
  conversation: ConversationRow | null;
  oldest: { id: string; createdAt: Date } | undefined;
  terms: string[];
  scope: MemoryScope;
}): Promise<Array<{ id: string; role: string; content: string; createdAt: Date }>> {
  const { characterId, userId, conversation, oldest, terms, scope } = options;
  if (!oldest || typeof (prisma.message as any).findMany !== "function") return [];
  const conversationFilter = conversation ? { conversationId: conversation.id } : {};
  const olderClause = {
    OR: [
      { createdAt: { lt: oldest.createdAt } },
      { createdAt: oldest.createdAt, id: { lt: oldest.id } },
    ],
  };
  const cutoffClause = recallCutoffClause(scope);
  const results = new Map<string, { id: string; role: string; content: string; createdAt: Date }>();

  try {
    const recentOlder = await prisma.message.findMany({
      where: {
        characterId, userId, ...conversationFilter,
        AND: [olderClause, ...cutoffClause],
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: 32,
      select: { id: true, role: true, content: true, createdAt: true },
    });
    for (const row of recentOlder ?? []) results.set(row.id, row);
  } catch {
    // Existing memory + the recent exchange remain available on a DB
    // retrieval failure. Never fail the reply for an optional callback.
    console.warn("[hazelnut-context] Recent older-history lookup unavailable.");
  }

  const expandedTerms = expandRecallSearchTerms(terms);
  if (expandedTerms.length > 0) {
    try {
      const keywordOlder = await prisma.message.findMany({
        where: {
          characterId, userId, ...conversationFilter,
          AND: [
            olderClause,
            { OR: expandedTerms.map(term => ({ content: { contains: term } })) },
            ...cutoffClause,
          ],
        },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: 24,
        select: { id: true, role: true, content: true, createdAt: true },
      });
      for (const row of keywordOlder ?? []) results.set(row.id, row);
    } catch {
      console.warn("[hazelnut-context] Older-history lookup unavailable.");
    }
  }

  return [...results.values()];
}

// ---------------------------------------------------------------------------
// Variants: regenerate and assistant edits append a new variant rather than
// overwriting the previous reply; swipe activates any stored variant.
// ---------------------------------------------------------------------------
function storedVariants(message: MessageVariantCarrier): string[] | null {
  if (typeof message.variantsJson === "string" && message.variantsJson.trim()) {
    try {
      const parsed: unknown = JSON.parse(message.variantsJson);
      if (Array.isArray(parsed)) {
        const clean = parsed.filter((value): value is string => typeof value === "string");
        if (clean.length > 0) return clean;
      }
    } catch {
      // Malformed legacy data falls back to the visible content.
    }
  }
  return null;
}

function messageVariants(message: MessageVariantCarrier): string[] {
  return storedVariants(message) ?? [message.content];
}

function activeVariantFor(message: MessageVariantCarrier, variants = messageVariants(message)): number {
  const index = typeof message.activeVariant === "number" && Number.isInteger(message.activeVariant)
    ? message.activeVariant
    : 0;
  return index >= 0 && index < variants.length ? index : 0;
}

function serializeMessage(message: MessageVariantCarrier & { id: string; role: string }): Record<string, unknown> {
  const variants = messageVariants(message);
  const activeVariant = activeVariantFor(message, variants);
  const content = variants[activeVariant] ?? message.content;
  return {
    id: message.id,
    role: message.role,
    content,
    createdAt: message.createdAt,
    ...(message.conversationId !== undefined ? { conversationId: message.conversationId } : {}),
    activeVariant,
    variantCount: variants.length,
    variants,
  };
}

/** Appends/reuses a variant and returns the new active index. */
function withAppendedVariant(message: MessageVariantCarrier, newText: string): { variants: string[]; index: number } {
  const variants = messageVariants(message);
  const currentIndex = activeVariantFor(message, variants);
  const currentContent = variants[currentIndex] ?? message.content;
  if (currentContent === newText) return { variants, index: currentIndex };
  const existingIndex = variants.indexOf(newText);
  if (existingIndex >= 0) return { variants, index: existingIndex };
  variants.push(newText);
  return { variants, index: variants.length - 1 };
}

// ---------------------------------------------------------------------------
// Pins, persona, and prompt cache helpers
// ---------------------------------------------------------------------------
function normalizePin(pin: any): PinRow {
  return {
    id: pin?.id,
    characterId: pin?.characterId,
    userId: pin?.userId,
    conversationId: pin?.conversationId ?? null,
    content: typeof pin?.content === "string" ? pin.content : String(pin?.content ?? ""),
    category: typeof pin?.category === "string" ? pin.category : "fact",
    createdAt: pin?.createdAt,
    updatedAt: pin?.updatedAt,
  };
}

async function listPinRows(
  characterId: string,
  userId: string,
  options: { conversationId?: string | null; includeAll?: boolean } = {}
): Promise<PinRow[]> {
  const delegate = pinnedMemoryDelegate();
  if (!delegate || typeof delegate.findMany !== "function") return [];
  const where: Record<string, unknown> = { characterId, userId };
  if (!options.includeAll) {
    if (options.conversationId) {
      where.OR = [{ conversationId: null }, { conversationId: options.conversationId }];
    } else {
      where.conversationId = null;
    }
  }
  try {
    const rows = await delegate.findMany({
      where,
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: 100,
    });
    return (Array.isArray(rows) ? rows : []).map(normalizePin);
  } catch (err) {
    console.warn("[chat] pinned memories unavailable:", err);
    return [];
  }
}

async function findPinForUser(characterId: string, userId: string, pinId: string): Promise<PinRow | null> {
  const delegate = pinnedMemoryDelegate();
  if (!delegate) return null;
  try {
    if (typeof delegate.findFirst === "function") {
      const found = await delegate.findFirst({ where: { id: pinId, characterId, userId } });
      return found ? normalizePin(found) : null;
    }
    if (typeof delegate.findUnique === "function") {
      const found = await delegate.findUnique({ where: { id: pinId } });
      if (found && found.characterId === characterId && found.userId === userId) return normalizePin(found);
    }
  } catch (err) {
    console.warn("[chat] pinned memory lookup unavailable:", err);
  }
  return null;
}

async function fetchPinsForPrompt(characterId: string, userId: string, conversationId?: string | null): Promise<string[]> {
  const rows = await listPinRows(characterId, userId, { conversationId: conversationId ?? null });
  return rows
    .map(pin => pin.content.trim().slice(0, 500))
    .filter(Boolean)
    .slice(0, 40);
}

const MAX_MEMORY_PANEL_PINS = 100;
const MAX_MEMORY_PANEL_PIN_LENGTH = 2000;

/** Accepts the memory panel's plain string list of pinned facts without
 * truncating user pins down to an artificially small count or length. */
function cleanSafePins(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  return value
    .filter((item): item is string => typeof item === "string")
    .map(item => item.trim().slice(0, MAX_MEMORY_PANEL_PIN_LENGTH))
    .filter(Boolean)
    .slice(0, MAX_MEMORY_PANEL_PINS);
}

function normalizePinMatchKey(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

async function replaceScopedPinRows(
  characterId: string,
  userId: string,
  conversationId: string | null,
  contents: string[]
): Promise<void> {
  const where: Record<string, unknown> = conversationId
    ? { characterId, userId, OR: [{ conversationId: null }, { conversationId }] }
    : { characterId, userId, conversationId: null };
  await prisma.$transaction(async tx => {
    const pins = (tx as any).pinnedMemory;
    if (!pins) return;
    let existing: PinRow[] = [];
    if (typeof pins.findMany === "function") {
      const rows = await pins.findMany({
        where,
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      });
      existing = (Array.isArray(rows) ? rows : []).map(normalizePin);
    }

    // Preserve character-wide (conversationId === null) pins as character-wide
    // instead of deleting and recreating them as single-story pins.
    const usedIds = new Set<string>();
    const toCreate: Array<{ content: string; conversationId: string | null; category: string }> = [];
    const toUpdate: Array<{ id: string; content: string }> = [];

    // Prefer global pins first when matching identical text so character-wide
    // scope is never accidentally downgraded.
    const orderedExisting = [
      ...existing.filter(pin => pin.conversationId === null),
      ...existing.filter(pin => pin.conversationId !== null),
    ];

    for (const content of contents) {
      const exact = orderedExisting.find(pin => !usedIds.has(pin.id) && pin.content.trim() === content);
      const normalizedKey = normalizePinMatchKey(content);
      const matched = exact ?? orderedExisting.find(
        pin => !usedIds.has(pin.id) && normalizePinMatchKey(pin.content) === normalizedKey
      );
      if (matched) {
        usedIds.add(matched.id);
        if (matched.content !== content && typeof pins.update === "function") {
          toUpdate.push({ id: matched.id, content });
        }
      } else {
        toCreate.push({ content, conversationId, category: "fact" });
      }
    }

    const removedIds = existing.filter(pin => !usedIds.has(pin.id)).map(pin => pin.id);
    if (removedIds.length > 0 && typeof pins.deleteMany === "function") {
      await pins.deleteMany({ where: { id: { in: removedIds }, characterId, userId } });
    } else if (existing.length === 0 && typeof pins.findMany !== "function" && typeof pins.deleteMany === "function") {
      await pins.deleteMany({ where });
    }
    for (const update of toUpdate) {
      await pins.update({ where: { id: update.id }, data: { content: update.content } });
    }
    if (typeof pins.create === "function") {
      for (const item of toCreate) {
        await pins.create({
          data: {
            characterId,
            userId,
            conversationId: item.conversationId,
            content: item.content,
            category: item.category,
          },
        });
      }
    }
  });
}

function buildUserPersona(user: any): UserPersona {
  return {
    name: typeof user?.personaName === "string" ? user.personaName : null,
    gender: typeof user?.personaGender === "string" ? user.personaGender : null,
    pronouns: typeof user?.personaPronouns === "string" ? user.personaPronouns : null,
    details: typeof user?.personaDetails === "string" ? user.personaDetails : null,
  };
}

async function resolveEffectiveUserPersona(
  userId: string,
  requestingUser: any,
  requestedPersonaId?: unknown,
  conversationPersonaId?: string | null
): Promise<{ persona: UserPersona; resolvedPersonaId: string | null }> {
  const personaDelegate = (prisma as any).userPersona;
  if (personaDelegate && typeof personaDelegate.findUnique === "function") {
    const targetId = typeof requestedPersonaId === "string" && requestedPersonaId.trim()
      ? requestedPersonaId.trim()
      : conversationPersonaId ?? null;
    try {
      if (targetId) {
        const found = await personaDelegate.findUnique({ where: { id: targetId } });
        if (found && found.userId === userId) {
          return {
            persona: {
              name: found.name ?? null,
              gender: found.gender ?? null,
              pronouns: found.pronouns ?? null,
              details: found.details ?? null,
            },
            resolvedPersonaId: found.id,
          };
        }
      }
      if (typeof personaDelegate.findFirst === "function") {
        const def = await personaDelegate.findFirst({ where: { userId, isDefault: true } });
        if (def) {
          return {
            persona: {
              name: def.name ?? null,
              gender: def.gender ?? null,
              pronouns: def.pronouns ?? null,
              details: def.details ?? null,
            },
            resolvedPersonaId: null,
          };
        }
      }
    } catch {
      // Fall back cleanly to account-level persona fields.
    }
  }
  return { persona: buildUserPersona(requestingUser), resolvedPersonaId: null };
}

function loreEntryDelegate(): any | null {
  const delegate = (prisma as any).loreEntry;
  if (!delegate || typeof delegate !== "object") return null;
  if (typeof delegate.findMany !== "function") return null;
  return delegate;
}

function normalizeLoreRow(row: any): LoreEntryRecord {
  return {
    id: String(row?.id ?? ""),
    title: typeof row?.title === "string" ? row.title : "Lore",
    keywords: typeof row?.keywords === "string" ? row.keywords : "",
    content: typeof row?.content === "string" ? row.content : "",
    enabled: row?.enabled !== false,
    alwaysActive: row?.alwaysActive === true,
    priority: typeof row?.priority === "number" && Number.isFinite(row.priority) ? row.priority : 10,
    conversationId: row?.conversationId ?? null,
  };
}

async function listLoreEntries(
  characterId: string,
  userId: string,
  conversationId?: string | null
): Promise<LoreEntryRecord[]> {
  const delegate = loreEntryDelegate();
  if (!delegate) return [];
  try {
    const where: Record<string, unknown> = conversationId
      ? { characterId, userId, OR: [{ conversationId: null }, { conversationId }] }
      : { characterId, userId, conversationId: null };
    const rows = await delegate.findMany({
      where,
      orderBy: [{ priority: "desc" }, { createdAt: "asc" }],
    });
    return (Array.isArray(rows) ? rows : []).map(normalizeLoreRow);
  } catch (err) {
    console.warn("[chat] lorebook lookup unavailable:", err);
    return [];
  }
}

function personaCacheKey(persona: UserPersona): string {
  return [persona.name ?? "", persona.gender ?? "", persona.pronouns ?? "", persona.details ?? ""].join("\u0001");
}

// ---------------------------------------------------------------------------
// SSE Keep-Alive - prevents proxy/load balancer timeout on idle connections
// ---------------------------------------------------------------------------
// Many proxies (nginx, Render, Cloudflare) close idle connections after 30-60s.
// If a provider is slow to respond, the SSE connection can drop before any
// data is sent. Sending periodic keep-alive comments prevents this.
// ---------------------------------------------------------------------------
const KEEP_ALIVE_INTERVAL_MS = 15_000; // 15 seconds - well under typical proxy timeouts

function startKeepAlive(res: import("express").Response): () => void {
  const timer = setInterval(() => {
    try {
      res.write(encodeEvent({ type: "ping" }));
    } catch {
      // Connection closed, stop the timer
      clearInterval(timer);
    }
  }, KEEP_ALIVE_INTERVAL_MS);
  // Don't keep the process alive just for keep-alive
  if (timer.unref) timer.unref();
  return () => clearInterval(timer);
}

// POST /api/chat/bulk-delete — wipes conversation history (messages + memory)
// for a set of characters, or for every character the user owns, in one go.
// This mirrors the existing DELETE /:characterId "reset conversation"
// behavior but scoped to many characters at once, so the "manage chat
// history" screen can offer per-chat checkboxes plus a "delete all" option
// without needing N round trips. Characters themselves are never touched —
// only their messages/memory — same as the single-chat reset.
//
// IMPORTANT: this must stay registered before the generic
// `POST /:characterId` route below, or Express would match "/bulk-delete"
// as characterId="bulk-delete" and try to send a chat message instead.
router.post("/bulk-delete", asyncHandler(async (req, res) => {
  const userId = await getCurrentUserId(req);
  if (!userId) return res.status(401).json({ error: "Not signed in." });

  const body = req.body ?? {};
  const all = body.all === true;
  const requestedIds: string[] = Array.isArray(body.characterIds)
    ? body.characterIds.filter((id: unknown): id is string => typeof id === "string")
    : [];

  if (!all && requestedIds.length === 0) {
    return res.status(400).json({ error: "Select at least one chat to delete, or pass all: true." });
  }

  // Only ever touch characters the caller actually owns — requestedIds is
  // client-supplied, so this scoping is what keeps it safe.
  const owned = await prisma.character.findMany({
    where: all ? { ownerId: userId } : { ownerId: userId, id: { in: requestedIds } },
    select: { id: true },
  });
  const ownedIds = owned.map((c: { id: string }) => c.id);
  if (ownedIds.some(id => hasActiveWorkForCharacter(id))) return res.status(409).json({ error: "Wait for the active reply to finish before clearing history." });

  if (ownedIds.length === 0) {
    return res.json({ ok: true, deletedCount: 0 });
  }

  ownedIds.forEach(id => activeBulkDeletes.add(id));
  try {
    await prisma.$transaction(async tx => {
      await tx.message.deleteMany({ where: { characterId: { in: ownedIds }, userId } });
      if (typeof (tx as any).conversation?.updateMany === "function") {
        await (tx as any).conversation.updateMany({
          where: { characterId: { in: ownedIds }, userId },
          data: {
            memorySummary: "", summarizedThrough: 0, recallAfterCreatedAt: null, recallAfterId: "", explicitEverUsed: false,
          },
        });
      }
      if (typeof (tx as any).pinnedMemory?.deleteMany === "function") {
        await (tx as any).pinnedMemory.deleteMany({ where: { characterId: { in: ownedIds }, userId } });
      }
      await tx.character.updateMany({ where: { id: { in: ownedIds }, ownerId: userId }, data: {
        memorySummary: "", summarizedThrough: 0, recallAfterCreatedAt: null, recallAfterId: "", explicitEverUsed: false,
      } });
    });
  } finally { ownedIds.forEach(id => activeBulkDeletes.delete(id)); }

  return res.json({ ok: true, deletedCount: ownedIds.length });
}));

const DEFAULT_HISTORY_PAGE_SIZE = 100;
const MAX_HISTORY_PAGE_SIZE = 200;

function parseHistoryLimit(raw: unknown): number {
  if (typeof raw !== "string" && typeof raw !== "number") return DEFAULT_HISTORY_PAGE_SIZE;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) return DEFAULT_HISTORY_PAGE_SIZE;
  return Math.min(MAX_HISTORY_PAGE_SIZE, parsed);
}

router.get("/:characterId", asyncHandler(async (req, res) => {
  const userId = await getCurrentUserId(req);
  if (!userId) return res.status(401).json({ error: "Not signed in." });

  const { characterId } = req.params;
  const character = await prisma.character.findUnique({ where: { id: characterId } });
  if (!character || character.ownerId !== userId) {
    return res.status(404).json({ error: "Character not found." });
  }

  const requestedConversationId = typeof req.query.conversationId === "string" ? req.query.conversationId : undefined;
  if (requestedConversationId && !conversationDelegate()) {
    return res.status(404).json({ error: "Conversation not found." });
  }
  const { conversation, error: conversationError } = await resolveConversationForRequest(
    characterId, userId, character, requestedConversationId
  );
  if (conversationError) return res.status(404).json({ error: conversationError });

  const conversations = await listConversations(characterId, userId);
  const scopeWhere = messageScopeWhere(characterId, userId, conversation);
  const limit = parseHistoryLimit(req.query.limit);
  const rawBefore = req.query.before ?? req.query.beforeId ?? req.query.cursor;
  const beforeId = typeof rawBefore === "string" && rawBefore.trim() ? rawBefore.trim() : null;

  let pageRows: any[] = [];
  let hasMore = false;
  let anchorMissing = false;
  let beforeClause: Record<string, unknown> | null = null;
  if (beforeId) {
    const anchor = await prisma.message.findFirst({
      where: { ...scopeWhere, id: beforeId },
      select: { id: true, createdAt: true },
    });
    if (!anchor) {
      anchorMissing = true;
    } else {
      beforeClause = {
        OR: [
          { createdAt: { lt: anchor.createdAt } },
          { createdAt: anchor.createdAt, id: { lt: anchor.id } },
        ],
      };
    }
  }

  if (!anchorMissing) {
    // Load only the latest page (or the page strictly before `beforeId`) and
    // reverse into chronological ascending order so long histories stay fast.
    const fetched = await prisma.message.findMany({
      where: beforeClause ? { ...scopeWhere, AND: [beforeClause] } : scopeWhere,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: limit + 1,
      select: { id: true, role: true, content: true, createdAt: true, variantsJson: true, activeVariant: true, conversationId: true },
    });
    hasMore = fetched.length > limit;
    pageRows = (hasMore ? fetched.slice(0, limit) : fetched).reverse();
  }

  const serializedMessages = pageRows.map(serializeMessage);
  const nextCursor = hasMore && pageRows.length > 0 ? pageRows[0].id : null;
  // Relationship level is character-wide (persisted on Character), not a
  // per-thread counter; each new conversation still starts from the same bond.
  const totalMessages = typeof (prisma.message as any).count === "function"
    ? await prisma.message.count({ where: { characterId, userId } })
    : serializedMessages.length;
  const relationshipLevel = computeRelationshipLevel(
    totalMessages,
    Boolean(character.explicitEverUsed)
  );

  res.set("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0");
  return res.json({
    character,
    conversation: conversation ?? null,
    conversations,
    messages: serializedMessages,
    relationshipLevel,
    hasMore,
    nextCursor,
    pagination: {
      limit,
      hasMore,
      nextCursor,
    },
  });
}));

// Events (provider failover, stream end) are interleaved with reply text using an
// out-of-band marker the frontend strips before display: \x00EVT:{...json...}\x00
function encodeEvent(event: Record<string, unknown>) {
  return `\u0000EVT:${JSON.stringify(event)}\u0000`;
}

router.post("/:characterId", asyncHandler(async (req, res) => {
  const userId = await getCurrentUserId(req);
  if (!userId) return res.status(401).json({ error: "Not signed in." });

  const { characterId } = req.params;

  const limit = checkRateLimit(`chat:${userId}`, 30, 60);
  if (limit.limited) {
    res.set("Retry-After", String(limit.retryAfterSeconds));
    return res.status(429).json({ error: userFacingError("chatRateLimit") });
  }

  const [character, requestingUser] = await Promise.all([
    prisma.character.findUnique({ where: { id: characterId } }),
    prisma.user.findUnique({
      where: { id: userId },
      select: {
        membershipTier: true,
        explicitMode: true,
        personaName: true,
        personaGender: true,
        personaPronouns: true,
        personaDetails: true,
      },
    }),
  ]);
  if (!character || character.ownerId !== userId) {
    return res.status(404).json({ error: "Character not found." });
  }
  const body = req.body ?? {};
  const { conversation, error: conversationError } = await resolveConversationForRequest(
    characterId,
    userId,
    character,
    body.conversationId
  );
  if (conversationError) {
    return res.status(404).json({ error: conversationError });
  }
  const lockKey = conversationLockKey(characterId, conversation?.id ?? null);
  if (activeBulkDeletes.has(characterId) || activeGenerations.has(lockKey)) {
    return res.status(409).json({ error: "A reply is still being saved. Try again in a moment." });
  }
  if (body.editMessageId && activeSummaries.has(lockKey)) {
    return res.status(409).json({ error: "Memory is being updated. Try again in a moment." });
  }
  activeGenerations.add(lockKey);
  try {
  // Legacy "ultra"/"supreme" accounts count as Plus; anything else is Free.
  const membershipTier = normalizeMembershipTier(requestingUser?.membershipTier);

  let memoryScope = memoryScopeFor(character, conversation);
  const messageScope = messageScopeWhere(characterId, userId, conversation);
  const { persona: userPersona, resolvedPersonaId } = await resolveEffectiveUserPersona(
    userId,
    requestingUser,
    body.personaId,
    conversation?.personaId ?? null
  );
  // If the user selected a persona before Message 1 (when no conversation row
  // existed yet), persist that binding onto the newly created conversation so
  // subsequent refreshes keep the chosen persona active.
  if (
    conversation &&
    typeof body.personaId === "string" &&
    body.personaId.trim() &&
    resolvedPersonaId &&
    conversation.personaId !== resolvedPersonaId
  ) {
    const convDelegate = conversationDelegate();
    if (convDelegate && typeof convDelegate.update === "function") {
      try {
        await convDelegate.update({ where: { id: conversation.id }, data: { personaId: resolvedPersonaId } });
        conversation.personaId = resolvedPersonaId;
      } catch { /* non-fatal */ }
    }
  }
  const pinnedMemories = await fetchPinsForPrompt(characterId, userId, conversation?.id ?? null);
  const allLoreEntries = await listLoreEntries(characterId, userId, conversation?.id ?? null);
  const replyLength = parseReplyLengthPreference(body.replyLength);
  const isRegenerate = body.regenerate === true;
  const requestId = typeof body.requestId === "string" && /^[a-zA-Z0-9-]{16,80}$/.test(body.requestId) ? body.requestId : null;
  const turnId = requestId && !isRegenerate && !body.editMessageId && typeof body.message === "string" && body.message.trim()
    ? createHash("sha256").update(JSON.stringify([userId, characterId, conversation?.id ?? "", requestId])).digest("hex") : null;
  const storyContext = buildStoryContext(body.story);
  const editMessageId = typeof body.editMessageId === "string" ? body.editMessageId : null;
  const editContent = typeof body.editContent === "string" ? body.editContent.trim().slice(0, MAX_MESSAGE_LENGTH) : "";
  const isEdit = editMessageId !== null;
  const userMessage = typeof body.message === "string" ? body.message.trim().slice(0, MAX_MESSAGE_LENGTH) : "";
  // explicitMode is controlled by the chat UI toggle. Any signed-in user may
  // enable it for their private conversations — not limited to isExplicit characters.
  // If the client sent a named engine id (from the roleplay-engine picker),
  // its config is the source of truth — explicitMode/spiceLevel/
  // roleplayStyle/voiceNotes/temperature all come from this fixed,
  // server-owned list (see providers/engines.ts), not from the client
  // directly. Falls back to the older raw explicitMode/spiceLevel/
  // roleplayStyle body fields for any client that isn't sending an
  // engineId yet (manual slider mode).
  //
  // resolveEngineForTier is the actual paywall enforcement: a client can
  // send any engineId it wants (it's just JSON in a POST body), so
  // getEngineConfig alone would happily hand a free user "choco_hazelnut". This
  // checks body.engineId against requestingUser.membershipTier and, if the
  // user isn't entitled to it, transparently substitutes the best engine
  // their plan does cover rather than erroring the request out.
  const { engine, downgradedFrom, requiredTier } = resolveEngineForTier(body.engineId, membershipTier);
  // explicitMode is the intersection of the engine's capability and the
  // client's explicit toggle. The toggle (set by the frontend based on the
  // character's isExplicit flag + user preference) is the user's actual
  // intent — for 18+ characters, it's true; for innocent characters, it's
  // false. AND-ing it with the engine's own explicitMode flag keeps this purely a
  // content-context signal now: the OG system prompt keeps the content-mode
  // framing fixed, while explicitMode still affects intimate-response context,
  // spice/style fallback fields, and relationship tracking below. It no
  // longer has any effect on provider chain order.
  // Prefer the per-request toggle when the frontend sends it, but do not
  // silently disable mature mode when an older/stale client omits the field.
  // In that case, fall back to the user's persisted account preference. An
  // explicit `false` still wins, so the client can always turn mature mode
  // off for a particular chat.
  const clientExplicitMode = typeof body.explicitMode === "boolean" ? body.explicitMode : undefined;
  const requestedExplicitMode = clientExplicitMode ?? (requestingUser?.explicitMode === true);
  const explicitMode = engine ? engine.explicitMode && requestedExplicitMode : requestedExplicitMode;
  const explicitModeSource = clientExplicitMode === undefined ? "account-default" : "request";
  console.log(`[chat] engine=${engine?.id ?? "manual"} explicitMode=${explicitMode} source=${explicitModeSource}`);
  const spiceLevel = engine ? engine.spiceLevel : explicitMode ? parseSpiceLevel(body.spiceLevel) : undefined;
  const roleplayStyle = engine ? engine.roleplayStyle : explicitMode ? parseRoleplayStyle(body.roleplayStyle) : undefined;
  const voiceNotes = engine?.voiceNotes;
  const intelligence = engine?.intelligence ?? 5;
  const compactHazelnut = engine?.id === PREMIUM_ENGINE_ID && hazelnutContextEnabled();
  // Provider priority is fixed for every engine, including Choco Hazelnut: NVIDIA -> Groq -> SambaNova -> Cloudflare -> Ollama. Engine
  // quality remains controlled by prompt/context/sampling settings, not by
  // silently reordering providers.
  const maxTokens = maxTokensForIntelligence(intelligence);
  const genParams: GenParams = engine
    ? { temperature: engine.temperature, topP: engine.topP, maxTokens }
    : { maxTokens };
  const recentWindow = engine?.id === PREMIUM_ENGINE_ID && !compactHazelnut ? 20 : engine?.recentMessageWindow ?? RECENT_MESSAGE_WINDOW;
  const summarizeTrigger = engine?.id === PREMIUM_ENGINE_ID && !compactHazelnut ? 36 : engine?.summarizeTrigger ?? SUMMARIZE_TRIGGER;
  const sceneDirective = typeof body.sceneDirective === "string"
    ? sanitizeSceneDirective(body.sceneDirective) || undefined
    : undefined;

  if (!isRegenerate && !isEdit && !userMessage && !sceneDirective) {
    return res.status(400).json({ error: "Message can't be empty." });
  }
  if (isEdit && !editContent) {
    return res.status(400).json({ error: "Message can't be empty." });
  }

  let regenTargetId: string | null = null;
  let regenTarget: (MessageVariantCarrier & { id: string; role: string }) | null = null;
  let regenVariantsEvent: { count: number; activeVariant: number; messageId: string } | null = null;
  let editTarget: { id: string; createdAt: Date; content: string } | null = null;
  let pendingEditMemoryInvalidation: {
    memorySummary: string;
    summarizedThrough: number;
    recallAfterCreatedAt?: Date | null;
    recallAfterId?: string;
  } | null = null;
  if (isEdit) {
    const target = await prisma.message.findFirst({
      where: { id: editMessageId as string, ...messageScope, role: "user" },
      select: { id: true, createdAt: true, content: true },
    });
    if (!target) {
      return res.status(404).json({ error: "That message couldn't be found." });
    }
    editTarget = target;
    const positionAmongAll =
      (await prisma.message.count({
        where: {
          ...messageScope,
          OR: [
            { createdAt: { lt: target.createdAt } },
            { createdAt: target.createdAt, id: { lt: target.id } },
          ],
        },
      })) + 1;
    // Compute any memory invalidation in memory now, but defer deleting
    // trailing messages and mutating the DB until the replacement reply
    // actually exists — so a failed provider call never wipes the user's history.
    const editedInsideSummary = positionAmongAll <= memoryScope.summarizedThrough;
    if (editedInsideSummary) {
      if (memoryScope.recallAfterCreatedAt) {
        const forgottenBeforeTarget = await prisma.message.count({
          where: {
            ...messageScope,
            AND: [
              {
                OR: [
                  { createdAt: { lt: target.createdAt } },
                  { createdAt: target.createdAt, id: { lt: target.id } },
                ],
              },
              {
                OR: [
                  { createdAt: { lt: memoryScope.recallAfterCreatedAt } },
                  { createdAt: memoryScope.recallAfterCreatedAt, id: { lte: memoryScope.recallAfterId } },
                ],
              },
            ],
          },
        });
        pendingEditMemoryInvalidation = {
          memorySummary: "",
          summarizedThrough: Math.min(forgottenBeforeTarget, Math.max(0, positionAmongAll - 1)),
        };
      } else {
        pendingEditMemoryInvalidation = {
          memorySummary: "",
          summarizedThrough: 0,
          recallAfterCreatedAt: null,
          recallAfterId: "",
        };
      }
      memoryScope = { ...memoryScope, ...pendingEditMemoryInvalidation };
    }
  } else if (isRegenerate) {
    // "regenerate" covers two cases: redoing an existing reply (last message
    // is the assistant's — append a fresh variant rather than overwriting
    // the old one), or retrying a turn where every provider failed last time
    // (last message is still the user's — nothing to replace, just try again).
    const last = await prisma.message.findFirst({
      where: { ...messageScope },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: { id: true, role: true, content: true, variantsJson: true, activeVariant: true, conversationId: true },
    });
    if (!last) {
      return res.status(400).json({ error: "Nothing to regenerate yet." });
    }
    if (last.role === "assistant") {
      regenTargetId = last.id;
      regenTarget = last as MessageVariantCarrier & { id: string; role: string };
    }
  } else if (userMessage) {
    if (turnId) {
      const existing = await prisma.message.findUnique({ where: { id: turnId } });
      if (existing && existing.content !== userMessage) {
        return res.status(409).json({ error: "This retry belongs to a different message." });
      }
      if (existing) {
        const completed = await prisma.message.findUnique({ where: { id: `${turnId}-reply` } });
        if (completed) {
          res.set("Content-Type", "text/plain; charset=utf-8");
          return res.send(completed.content);
        }
        const latest = await prisma.message.findFirst({ where: { ...messageScope }, orderBy: [{ createdAt: "desc" }, { id: "desc" }] });
        if (latest?.id !== turnId) return res.status(409).json({ error: "The conversation has moved on. Refresh before retrying." });
      }
      await prisma.message.upsert({
        where: { id: turnId },
        update: {},
        create: {
          id: turnId,
          characterId,
          userId,
          ...(conversation ? { conversationId: conversation.id } : {}),
          role: "user",
          content: userMessage,
        },
      });
    } else {
      await prisma.message.create({
        data: {
          characterId,
          userId,
          ...(conversation ? { conversationId: conversation.id } : {}),
          role: "user",
          content: userMessage,
        },
      });
    }
    await touchConversation(conversation?.id);
  }

  // All 4xx validation checks are complete: open the stream and start
  // keep-alive immediately so slow history/provider work never sits behind an
  // unstarted HTTP response with no keep-alive. Summarization runs strictly in
  // the background after the reply finishes (never blocking streaming).
  res.set({
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    "X-Accel-Buffering": "no",
  });
  res.flushHeaders?.();

  const stopKeepAlive = startKeepAlive(res);

  // The frontend's "Stop" button aborts its fetch(), which closes this
  // connection from the client side — surfaced here as the response closing
  // before it finishes.
  const stopController = new AbortController();
  const abortOnClientDisconnect = () => {
    if (!res.writableFinished) stopController.abort();
  };
  res.on("close", abortOnClientDisconnect);

  // Surface the paywall downgrade before streaming starts.
  if (downgradedFrom && engine && !stopController.signal.aborted) {
    res.write(
      encodeEvent({
        type: "engine_downgrade",
        requested: downgradedFrom,
        used: engine.id,
        requiredTier,
      })
    );
  }

  try {
  // Fetch unsummarized message history. On an edit, build the edited view in
  // memory (messages up to editTarget, with editContent substituted) without
  // deleting trailing DB history yet.
  const allSinceSummaryRaw = editTarget
    ? await prisma.message.findMany({
        where: {
          ...messageScope,
          OR: [
            { createdAt: { lt: editTarget.createdAt } },
            { createdAt: editTarget.createdAt, id: { lte: editTarget.id } },
          ],
        },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        skip: memoryScope.summarizedThrough,
        select: { id: true, role: true, content: true, createdAt: true },
      })
    : await prisma.message.findMany({
        where: { ...messageScope },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        skip: memoryScope.summarizedThrough,
        select: { id: true, role: true, content: true, createdAt: true },
      });

  const allSinceSummary = editTarget
    ? allSinceSummaryRaw.map((m: { id: string; role: string; content: string; createdAt: Date }) =>
        m.id === editTarget!.id ? { ...m, content: editContent } : m
      )
    : allSinceSummaryRaw;

  const relevant = regenTargetId
    ? allSinceSummary.filter((m: { id: string }) => m.id !== regenTargetId)
    : allSinceSummary;
  const recentHistory = relevant.length <= summarizeTrigger * 2 ? relevant : relevant.slice(-recentWindow);

  // Explicit mode is permission, not proof that the current scene is sexual.
  // Evaluate the current/recent exchange on the server and only then add the
  // stronger adult-scene instructions. This is deliberately recomputed per turn.
  const matureSceneActive = explicitMode && isMatureSceneActive({
    explicitMode,
    recentHistory: recentHistory.map((m: { role: string; content: string }) => ({
      role: m.role,
      content: m.content,
    })),
    sceneDirective,
  });

  // Gap between the character's last reply and the user's latest message.
  let minutesSinceLastMessage: number | undefined;
  const gapPair = relevant.slice(-2);
  if (gapPair.length === 2 && gapPair[0].role === "assistant" && gapPair[1].role === "user") {
    minutesSinceLastMessage = (gapPair[1].createdAt.getTime() - gapPair[0].createdAt.getTime()) / 60000;
  }

  const intelligenceForCache = engine?.intelligence ?? 5;
  const timeGapBucket =
    intelligenceForCache < 6 || minutesSinceLastMessage === undefined || minutesSinceLastMessage < 10
      ? "none"
      : minutesSinceLastMessage < 60
      ? `m${Math.round(minutesSinceLastMessage)}`
      : minutesSinceLastMessage < 60 * 24
      ? `h${Math.round(minutesSinceLastMessage / 60)}`
      : `d${Math.round(minutesSinceLastMessage / (60 * 24))}`;
  const activeLoreEntries = selectActiveLoreEntries(allLoreEntries, relevant, sceneDirective);
  const loreCacheKey = activeLoreEntries.map(e => `${e.id}:${e.title}:${e.content}`).join("\u0001");
  // If the user swiped to an alternate opening greeting on Turn 0, honor that
  // exact authored greeting in the prompt so reply #1 stays 100% consistent.
  let effectiveGreeting = character.greeting;
  if (typeof body.activeGreeting === "string" && body.activeGreeting.trim() && relevant.length <= 1) {
    const requested = body.activeGreeting.trim();
    const allowedGreetings = [character.greeting];
    if (typeof (character as any).alternateGreetings === "string" && (character as any).alternateGreetings.trim()) {
      try {
        const parsed = JSON.parse((character as any).alternateGreetings);
        if (Array.isArray(parsed)) {
          for (const g of parsed) {
            if (typeof g === "string" && g.trim()) allowedGreetings.push(g.trim());
          }
        }
      } catch { /* ignore malformed alternateGreetings */ }
    }
    if (allowedGreetings.includes(requested)) effectiveGreeting = requested;
  }
  const promptCharacter = { ...character, greeting: effectiveGreeting, memorySummary: memoryScope.memorySummary };
  const promptCacheKey = createHash("sha256").update(JSON.stringify([
    compactHazelnut ? "compact-v15-persona-pins-lore" : "standard-v14-persona-pins-lore", characterId, character.name,
    character.personality, character.backstory, character.roleplayNotes, character.tagline, effectiveGreeting,
    memoryScope.memorySummary ?? "", character.examples ?? "", engine?.id ?? "none", explicitMode,
    spiceLevel, roleplayStyle, voiceNotes, matureSceneActive, timeGapBucket,
    personaCacheKey(userPersona), pinnedMemories.join("\u0001"), loreCacheKey,
  ])).digest("hex");
  let system = getCachedPrompt(promptCacheKey);
  if (!system) {
    system = buildSystemPrompt(promptCharacter, {
      explicitMode,
      matureSceneActive,
      spiceLevel,
      roleplayStyle,
      voiceNotes,
      engine,
      minutesSinceLastMessage,
      deferReplyGuidance: true,
      userPersona,
      pinnedMemories,
      loreEntries: activeLoreEntries,
    });
    setCachedPrompt(promptCacheKey, system);
  }
  let chatMessages: { role: "system" | "user" | "assistant"; content: string }[] = [
    { role: "system" as const, content: system + storyContext },
    ...recentHistory.map((m: { role: string; content: string }) => ({
      role: m.role as "user" | "assistant",
      content: m.content,
    })),
  ];
  const arms = resolveArms(userId);
  const anchorMode = anchorPlacement();
  // Fresh on every request, including engine switches and regeneration; never
  // cache turn-specific pacing inside the reusable character prompt.
  const latestUserText = [...recentHistory].reverse().find(m => m.role === "user")?.content ?? "";
  const lastIsUserTurn = relevant[relevant.length - 1]?.role === "user";
  const directorInput = lastIsUserTurn ? latestUserText : "";
  const priorForHandoff = lastIsUserTurn ? relevant.slice(0, -1) : relevant;
  const speakerHandoff = lastIsUserTurn ? detectSpeakerHandoff(directorInput, priorForHandoff, character.name) : null;

  // When a supporting character has taken over while the main persona left,
  // yield the recency anchor for this turn so it does not pull the absent
  // persona back into the scene.
  const tailAnchor = arms.personaAnchor && anchorMode === "tail" && !speakerHandoff?.personaAbsent
    ? buildRecencyAnchor(character)
    : "";
  if (arms.personaAnchor && anchorMode === "system" && !speakerHandoff?.personaAbsent) {
    withRecencyAnchor(chatMessages, character, "system");
  } else if (!arms.personaAnchor && !compactHazelnut && !speakerHandoff?.personaAbsent) {
    withPersonaAnchor(chatMessages, character, intelligence);
  }

  const recentScriptSample = recentHistory.slice(-4).map((m: { content: string }) => m.content).join("\n");
  const replyPlan = planReply(intelligence, lastIsUserTurn ? latestUserText : "", sceneDirective, {
    adaptiveRhythm: arms.adaptiveRhythm,
    recentText: recentScriptSample,
    characterName: character.name,
    replyLength,
  });
  genParams.engineId = engine?.id;
  genParams.maxTokens = replyPlan.maxTokens;
  genParams.continuationMaxTokens = replyPlan.continuationMaxTokens;
  genParams.preserveStreamedLength = replyPlan.preserveStreamedLength;
  genParams.targetWords = replyPlan.targetWords;
  genParams.minWords = replyPlan.minWords;
  genParams.maxWords = replyPlan.maxWords;
  chatMessages[0].content += `\n\n${replyPlan.instruction}`;
  const turnSteers = arms.director
    ? planTurnSteers({ history: relevant, latestUserText, characterName: character.name, sceneDirective,
        knownFacts: [
          character.tagline, character.personality, character.backstory, character.greeting, character.roleplayNotes,
          memoryScope.memorySummary, userPersona.name, userPersona.gender, userPersona.pronouns, userPersona.details,
          ...pinnedMemories,
          ...activeLoreEntries.map(e => `${e.title} ${e.content}`),
        ].filter(Boolean).join(" "),
        adaptiveRhythm: arms.adaptiveRhythm, actionCap: arms.actionCap, replyLength })
    : [];
  const formattedTurnSteers = formatTurnSteers(turnSteers);
  const tailAgencyNote = lastIsUserTurn && !sceneDirective
    ? "TURN GROUNDING: React strictly to what the user ACTUALLY said or did in their final message below — never narrate user touches or actions they only asked or talked about, never replay a physical hit or contact from an earlier turn, and never skip ahead to perform the next major physical step on your own; leave the next move to the user."
    : "";
  // Mirror per-turn steers + strict user-agency grounding into the recency
  // tail message (right before the final user turn) so smaller/MoE models obey
  // them instead of copying the last 2 assistant messages over a distant top-of-
  // prompt system rule.
  const tailNote = [
    tailAnchor,
    anchorMode === "tail" ? replyPlan.lengthReminder : "",
    anchorMode === "tail" ? tailAgencyNote : "",
    anchorMode === "tail" && formattedTurnSteers ? formattedTurnSteers.trim() : "",
  ].filter(Boolean).join("\n");
  const inputTurnGuard = buildAwarenessTurnGuard(relevant) +
    (lastIsUserTurn ? buildRoleplayTurnGuard(directorInput, sceneDirective) : buildRoleplayTurnGuard("", sceneDirective)) +
    (anchorMode === "system" && tailAgencyNote ? `\n\n${tailAgencyNote}` : "") +
    formattedTurnSteers;
  const rawDirectorTailNote = buildDirectorTailNote(directorInput, sceneDirective, character.name, priorForHandoff);
  // Keep length, paragraph breaks, and 3rd-person POV active right at the final
  // system message when a director/stimulus note is present on a full-length turn.
  const directorTailNote = rawDirectorTailNote && anchorMode === "tail" && replyPlan.beat !== "rapid"
    ? `${rawDirectorTailNote} Format & length: write ${replyPlan.minWords}–${replyPlan.maxWords} words (aim ~${replyPlan.targetWords}) across 2–3 distinct paragraphs separated by blank lines, using third-person *action* narration (she/he/they, never I/my outside quotes) and "quoted" dialogue — fully play out the reaction, physical sensation, and spoken follow-through instead of stopping early.`
    : rawDirectorTailNote;
  if (compactHazelnut) {
    const query = buildRecallQuery(relevant, sceneDirective);
    const terms = recallTerms(query);
    const callbackCue = hasMemoryCallbackCue(latestUserText);
    let recalled: typeof relevant = [];
    if (memoryScope.summarizedThrough > 0 && relevant[0]) {
      recalled = await fetchOlderHistoryRecall({
        characterId,
        userId,
        conversation,
        oldest: relevant[0],
        terms,
        scope: memoryScope,
      });
    }
    // Keep all unsummarized history (up to summarizeTrigger) verbatim so the
    // premium engine never drops unsummarized turns or remembers less than free.
    const selection = selectHazelnutContext({
      history: relevant,
      recalled,
      query,
      callbackCue,
      systemTokens: estimateTokens(chatMessages[0].content + inputTurnGuard + tailNote + directorTailNote),
      minHistoryTokens: hazelnutMinHistoryTokens(),
      minRecentMessages: Math.min(relevant.length, summarizeTrigger),
    });
    chatMessages = [{ role: "system", content: chatMessages[0].content + selection.memory }, ...selection.messages];
    console.log(`[hazelnut-context] ${JSON.stringify(selection.diagnostics)}`);
  } else {
    const query = buildRecallQuery(relevant, sceneDirective);
    const terms = recallTerms(query);
    const callbackCue = hasMemoryCallbackCue(latestUserText);
    const shouldRecall = memoryScope.summarizedThrough > 0 && Boolean(relevant[0]);
    if (recentHistory.length < relevant.length || shouldRecall) {
      const recalled = shouldRecall
        ? await fetchOlderHistoryRecall({
            characterId,
            userId,
            conversation,
            oldest: relevant[0],
            terms,
            scope: memoryScope,
          })
        : [];
      const systemTokens = estimateTokens(chatMessages[0].content + inputTurnGuard + tailNote + directorTailNote);
      const selection = selectHazelnutContext({ history: relevant, recalled, query, callbackCue, systemTokens,
        targetTokens: systemTokens + Math.max(1800, recentWindow * 180) });
      chatMessages = [{ role: "system", content: chatMessages[0].content + selection.memory }, ...selection.messages];
    }
  }

  chatMessages[0].content += inputTurnGuard;
  if (tailNote) insertTailSystemMessage(chatMessages, tailNote);
  if (directorTailNote) {
    if (anchorMode === "system") chatMessages[0].content += `\n\n${directorTailNote}`;
    else insertDirectorNote(chatMessages, directorTailNote);
  }
  chatMessages = chatMessages.map(m => m.role === "user"
    ? { ...m, content: formatRoleplayInput(m.content) } : m);

  // If the user explicitly asked the character to repeat/say something again,
  // disable cross-reply repeat stripping so the requested repeat isn't deleted.
  const repeatRequested = lastIsUserTurn && isRepeatRequest(latestUserText);
  const recentAssistantReplies = repeatRequested
    ? []
    : recentHistory
        .filter((m: { role: string; content: string }) => m.role === "assistant")
        .slice(-6)
        .map((m: { content: string }) => m.content);
  let rawSeen = "";
  const createStreamCleaner = () =>
    new ReplyStreamCleaner({
      intelligence,
      recentAssistant: recentAssistantReplies,
      characterName: character.name,
      maxWords: replyPlan.maxWords,
      onDelta: chunk => {
        if (!stopController.signal.aborted && !res.writableEnded) res.write(chunk);
      },
    });
  let streamCleaner = createStreamCleaner();

    const { text: fullText, provider, finishReason, telemetry: providerTelemetry } = await withTokenAccounting(engine?.id ?? "manual", "reply", () => streamChatWithFallback(
      chatMessages,
      chunk => {
        rawSeen += chunk;
        streamCleaner.push(chunk);
      },
      () => {
        // Reset cleaner & raw buffer on failover so aborted partial chunks
        // from the failed provider never leak into the replacement reply.
        rawSeen = "";
        streamCleaner = createStreamCleaner();
        if (!stopController.signal.aborted && !res.writableEnded) {
          res.write(encodeEvent({ type: "failover" }));
        }
      },
      stopController.signal,
      genParams
    ));

    if (!rawSeen && fullText.trim()) {
      streamCleaner.push(fullText.trim());
    } else if (rawSeen && fullText.startsWith(rawSeen) && fullText.length > rawSeen.length) {
      streamCleaner.push(fullText.slice(rawSeen.length));
    }
    const finalText = streamCleaner.finish();

    if (finalText.trim().length > 0) {
      if (isEdit && editTarget) {
        // Atomically apply the user edit, delete trailing history, update any
        // invalidated memory cursor, and save the new reply only now that the
        // new reply actually exists.
        await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
          if (typeof (tx as any).$executeRaw === "function") {
            try {
              await tx.$executeRaw`SELECT id FROM \`Message\` WHERE id = ${editTarget!.id} FOR UPDATE`;
            } catch {
              // Non-SQL test doubles may not support FOR UPDATE.
            }
          }
          await tx.message.deleteMany({
            where: {
              ...messageScope,
              OR: [
                { createdAt: { gt: editTarget!.createdAt } },
                { createdAt: editTarget!.createdAt, id: { gt: editTarget!.id } },
              ],
            },
          });
          await tx.message.update({ where: { id: editTarget!.id }, data: { content: editContent } });
          if (pendingEditMemoryInvalidation) {
            if (conversation) {
              const conv = (tx as any).conversation;
              if (conv && typeof conv.update === "function") {
                await conv.update({ where: { id: conversation.id }, data: pendingEditMemoryInvalidation });
              }
            } else {
              await tx.character.update({ where: { id: characterId }, data: pendingEditMemoryInvalidation });
            }
          }
          await tx.message.create({
            data: {
              characterId,
              userId,
              ...(conversation ? { conversationId: conversation.id } : {}),
              role: "assistant",
              content: finalText,
            },
          });
        });
      } else if (regenTargetId) {
        if (regenTarget) {
          const appended = withAppendedVariant(regenTarget, finalText);
          await prisma.message.update({
            where: { id: regenTargetId },
            data: {
              content: finalText,
              variantsJson: JSON.stringify(appended.variants),
              activeVariant: appended.index,
            },
          });
          regenVariantsEvent = {
            count: appended.variants.length,
            activeVariant: appended.index,
            messageId: regenTargetId,
          };
        } else {
          await prisma.message.update({ where: { id: regenTargetId }, data: { content: finalText } });
        }
      } else if (turnId) {
        await prisma.message.upsert({
          where: { id: `${turnId}-reply` },
          update: { content: finalText, ...(conversation ? { conversationId: conversation.id } : {}) },
          create: {
            id: `${turnId}-reply`,
            characterId,
            userId,
            ...(conversation ? { conversationId: conversation.id } : {}),
            role: "assistant",
            content: finalText,
          },
        });
      } else {
        await prisma.message.create({
          data: {
            characterId,
            userId,
            ...(conversation ? { conversationId: conversation.id } : {}),
            role: "assistant",
            content: finalText,
          },
        });
      }
      await touchConversation(conversation?.id);
      if (!isRegenerate && !isEdit && userMessage && typeof (prisma as any).$executeRaw === "function") {
        prisma.character.update({ where: { id: characterId }, data: { chatCount: { increment: 1 } } }).catch(() => {});
        if (character.remixOfId) {
          prisma.character.update({ where: { id: character.remixOfId }, data: { chatCount: { increment: 1 } } }).catch(() => {});
        }
      }

      if (!regenTargetId && !stopController.signal.aborted) {
        logReplyTelemetry({
          userId, characterId, engineId: engine?.id ?? "none", intelligence, arms,
          beat: replyPlan.beat, steerIds: turnSteers.map(s => s.id),
          turn: (memoryScope.summarizedThrough ?? 0) + relevant.length, reply: finalText,
          providerTelemetry,
        });
      }

      if (!stopController.signal.aborted) {
        res.write(encodeEvent({ type: "reply_final", text: finalText }));
        if (regenVariantsEvent) res.write(encodeEvent({ type: "variants", ...regenVariantsEvent }));
        if (finishReason && finishReason !== "stop" && finishReason !== "cancelled") {
          res.write(encodeEvent({ type: "reply_incomplete", message: "This reply may be unfinished. Use Continue to finish it, or Regenerate to try again." }));
        }
        // Relationship lookup is non-critical metadata; never turn a saved
        // reply into a "reply failed" fatal error if this read fails.
        try {
          const relLevel = await reportRelationshipLevel(characterId, userId, explicitMode, conversation);
          res.write(encodeEvent({ type: "relationship", level: relLevel }));
        } catch (relationshipError) {
          console.error("[chat] Could not refresh relationship after reply", relationshipError);
        }
      }
    } else if (!stopController.signal.aborted) {
      // Never end silently with a blank bubble when cleanup leaves nothing.
      console.warn("[chat] reply cleaned down to empty", JSON.stringify({
        characterId,
        conversationId: conversation?.id ?? null,
        provider,
        rawLength: fullText.length,
      }));
      res.write(encodeEvent({ type: "fatal", message: userFacingError("replyUnavailable") }));
      try {
        const relLevel = await reportRelationshipLevel(characterId, userId, explicitMode, conversation);
        res.write(encodeEvent({ type: "relationship", level: relLevel }));
      } catch (relationshipError) {
        console.error("[chat] Could not refresh relationship after empty reply", relationshipError);
      }
    }
    console.log(
      stopController.signal.aborted
        ? `[chat] reply stopped by client mid-stream (via ${provider})`
        : `[chat] reply generated via ${provider}`
    );
    stopKeepAlive();
    res.end();

    // Fold older messages into the running memory summary strictly in the
    // background after streaming ends, with one background retry on failure.
    if (finalText.trim().length > 0) {
      scheduleBackgroundSummarize(characterId, userId, intelligence, recentWindow, summarizeTrigger, conversation?.id ?? null);
    }
  } catch (err) {
    console.error(err);
    if (!stopController.signal.aborted) {
      res.write(
        encodeEvent({ type: "fatal", message: userFacingError("replyUnavailable") })
      );
      try {
        res.write(encodeEvent({ type: "relationship", level: await reportRelationshipLevel(characterId, userId, explicitMode, conversation) }));
      } catch (relationshipError) {
        console.error("Could not refresh relationship after a failed turn", relationshipError);
      }
    }
    res.end();
  } finally {
    stopKeepAlive();
    res.off("close", abortOnClientDisconnect);
  }
  } finally {
    activeGenerations.delete(lockKey);
  }
}));

// ---------------------------------------------------------------------------
// Conversation threads: list, create (fresh independent story), rename, delete.
// ---------------------------------------------------------------------------
router.get("/:characterId/conversations", asyncHandler(async (req, res) => {
  const userId = await getCurrentUserId(req);
  if (!userId) return res.status(401).json({ error: "Not signed in." });
  const { characterId } = req.params;
  const character = await prisma.character.findUnique({ where: { id: characterId } });
  if (!character || character.ownerId !== userId) {
    return res.status(404).json({ error: "Character not found." });
  }
  const conversations = await listConversations(characterId, userId);
  return res.json({ conversations });
}));

router.post("/:characterId/conversations", asyncHandler(async (req, res) => {
  const userId = await getCurrentUserId(req);
  if (!userId) return res.status(401).json({ error: "Not signed in." });
  const { characterId } = req.params;
  const character = await prisma.character.findUnique({ where: { id: characterId } });
  if (!character || character.ownerId !== userId) {
    return res.status(404).json({ error: "Character not found." });
  }
  if (!conversationDelegate()) {
    return res.status(503).json({ error: "Stories aren't available right now. Please try again shortly." });
  }
  // Migrate legacy single-thread data into a default story first so it is
  // never orphaned. A truly fresh character gets no hidden default: the new
  // story the caller asked for becomes the first one.
  await migrateLegacyIntoDefaultIfNeeded(characterId, userId, character);
  const conversation = await createFreshConversation(characterId, userId, req.body?.title ?? req.body?.name);
  if (!conversation) {
    return res.status(503).json({ error: "Couldn't start a new story right now. Please try again shortly." });
  }
  const conversations = await listConversations(characterId, userId);
  return res.json({ conversation, conversations });
}));

const updateConversationHandler = asyncHandler(async (req, res) => {
  const userId = await getCurrentUserId(req);
  if (!userId) return res.status(401).json({ error: "Not signed in." });
  const { characterId, conversationId } = req.params;
  const character = await prisma.character.findUnique({ where: { id: characterId } });
  if (!character || character.ownerId !== userId) {
    return res.status(404).json({ error: "Character not found." });
  }
  const conversation = await getConversationForUser(characterId, userId, conversationId);
  if (!conversation) return res.status(404).json({ error: "Conversation not found." });
  const delegate = conversationDelegate();
  if (!delegate || typeof delegate.update !== "function") {
    return res.status(503).json({ error: "Stories aren't available right now. Please try again shortly." });
  }
  const body = req.body ?? {};
  const data: Record<string, unknown> = {};
  if (body.title !== undefined) {
    const title = typeof body.title === "string" ? body.title.trim().slice(0, 120) : "";
    if (!title) return res.status(400).json({ error: "Title can't be empty." });
    data.title = title;
  }
  if (body.memorySummary !== undefined) {
    if (typeof body.memorySummary !== "string") {
      return res.status(400).json({ error: "memorySummary must be a string." });
    }
    data.memorySummary = body.memorySummary.trim().slice(0, 8000);
  }
  if (body.personaId !== undefined) {
    if (body.personaId === null || body.personaId === "") {
      data.personaId = null;
    } else if (typeof body.personaId === "string") {
      const personaDelegate = (prisma as any).userPersona;
      if (!personaDelegate || typeof personaDelegate.findUnique !== "function") {
        return res.status(503).json({ error: "Personas aren't available right now." });
      }
      const found = await personaDelegate.findUnique({ where: { id: body.personaId } });
      if (!found || found.userId !== userId) {
        return res.status(404).json({ error: "Persona not found." });
      }
      data.personaId = found.id;
    } else {
      return res.status(400).json({ error: "personaId must be a string or null." });
    }
  }
  if (Object.keys(data).length === 0) {
    return res.status(400).json({ error: "Nothing to update." });
  }
  // Renaming is metadata only and always free. Editing the running memory
  // summary touches the same history pipeline, so only that thread is locked.
  const touchesMemorySummary = Object.prototype.hasOwnProperty.call(data, "memorySummary");
  const lockKey = conversationLockKey(characterId, conversation.id);
  if (touchesMemorySummary && conversationThreadBusy(characterId, conversation.id)) {
    return res.status(409).json({ error: "Conversation is updating. Please try again shortly." });
  }
  if (touchesMemorySummary) activeGenerations.add(lockKey);
  try {
    const updated = await delegate.update({ where: { id: conversation.id }, data });
    return res.json({ conversation: updated ?? { ...conversation, ...data } });
  } finally {
    if (touchesMemorySummary) activeGenerations.delete(lockKey);
  }
});
router.patch("/:characterId/conversations/:conversationId", updateConversationHandler);
router.put("/:characterId/conversations/:conversationId", updateConversationHandler);

// POST /api/chat/:characterId/conversations/:conversationId/fork — branch a
// story from any message into an independent timeline without losing history.
router.post("/:characterId/conversations/:conversationId/fork", asyncHandler(async (req, res) => {
  const userId = await getCurrentUserId(req);
  if (!userId) return res.status(401).json({ error: "Not signed in." });
  const { characterId, conversationId } = req.params;
  const character = await prisma.character.findUnique({ where: { id: characterId } });
  if (!character || character.ownerId !== userId) {
    return res.status(404).json({ error: "Character not found." });
  }
  const source = await getConversationForUser(characterId, userId, conversationId);
  if (!source) return res.status(404).json({ error: "Conversation not found." });
  if (conversationThreadBusy(characterId, source.id)) {
    return res.status(409).json({ error: "Wait for the active reply or memory update to finish before branching." });
  }
  const delegate = conversationDelegate();
  if (!delegate || typeof delegate.create !== "function") {
    return res.status(503).json({ error: "Stories aren't available right now." });
  }

  const messageId = typeof req.body?.messageId === "string" ? req.body.messageId.trim() : "";
  if (!messageId) {
    return res.status(400).json({ error: "messageId is required to branch a story." });
  }

  const allMessages = await prisma.message.findMany({
    where: { characterId, userId, conversationId: source.id },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  const cutoffIndex = allMessages.findIndex(m => m.id === messageId);
  if (cutoffIndex < 0) {
    return res.status(404).json({ error: "Message not found in this story." });
  }
  const prefixMessages = allMessages.slice(0, cutoffIndex + 1);
  const requestedTitle = typeof req.body?.title === "string" ? req.body.title.trim().slice(0, 120) : "";
  const branchTitle = requestedTitle || `Branch: ${(source.title || "Story").slice(0, 108)}`;

  const now = nextConversationStamp();
  const baseStamp = now.getTime();
  // Preserve summary only if every summarized turn is still inside the forked prefix.
  const keepSummary = source.summarizedThrough > 0 && source.summarizedThrough <= prefixMessages.length;

  // Determine which index in prefixMessages corresponds to the source's "forget memory"
  // cutoff so we can remap recallAfterCreatedAt/recallAfterId to the newly cloned row.
  let recallAnchorIndex = -1;
  if (source.recallAfterCreatedAt) {
    const cutoffMs = new Date(source.recallAfterCreatedAt).getTime();
    const cutoffId = source.recallAfterId ?? "";
    for (let i = 0; i < prefixMessages.length; i++) {
      const m = prefixMessages[i];
      const t = new Date(m.createdAt).getTime();
      if (t < cutoffMs || (t === cutoffMs && cutoffId && m.id <= cutoffId)) {
        recallAnchorIndex = i;
      }
    }
  }

  const runForkTx = async (tx: Prisma.TransactionClient) => {
    const conv = (tx as any).conversation;
    const created = await conv.create({
      data: {
        characterId,
        userId,
        title: branchTitle,
        memorySummary: keepSummary ? source.memorySummary : "",
        summarizedThrough: keepSummary ? source.summarizedThrough : 0,
        recallAfterCreatedAt: null,
        recallAfterId: "",
        explicitEverUsed: Boolean(source.explicitEverUsed),
        ...(source.personaId ? { personaId: source.personaId } : {}),
        createdAt: now,
        updatedAt: now,
      },
    });
    const clonedMessages: any[] = [];
    for (let i = 0; i < prefixMessages.length; i++) {
      const m = prefixMessages[i];
      const msg = await tx.message.create({
        data: {
          characterId,
          userId,
          conversationId: created.id,
          role: m.role,
          content: m.content,
          variantsJson: m.variantsJson ?? null,
          activeVariant: m.activeVariant ?? 0,
          createdAt: new Date(baseStamp - (prefixMessages.length - i) * 1000),
        },
      });
      clonedMessages.push(msg);
    }
    // Remap the forget-memory cutoff onto the cloned message's exact timestamp + id.
    let finalConversation = created;
    if (recallAnchorIndex >= 0 && clonedMessages[recallAnchorIndex]) {
      const anchorMsg = clonedMessages[recallAnchorIndex];
      const remapped = {
        recallAfterCreatedAt: anchorMsg.createdAt,
        recallAfterId: anchorMsg.id,
      };
      if (typeof conv.update === "function") {
        finalConversation = (await conv.update({ where: { id: created.id }, data: remapped })) ?? { ...created, ...remapped };
      } else {
        finalConversation = { ...created, ...remapped };
      }
    }
    const pins = (tx as any).pinnedMemory;
    if (pins && typeof pins.findMany === "function" && typeof pins.create === "function") {
      const scopedPins = await pins.findMany({ where: { characterId, userId, conversationId: source.id } });
      if (Array.isArray(scopedPins)) {
        for (const pin of scopedPins) {
          await pins.create({
            data: {
              characterId,
              userId,
              conversationId: created.id,
              content: pin.content,
              category: pin.category ?? "fact",
            },
          });
        }
      }
    }
    const lore = (tx as any).loreEntry;
    if (lore && typeof lore.findMany === "function" && typeof lore.create === "function") {
      const scopedLore = await lore.findMany({ where: { characterId, userId, conversationId: source.id } });
      if (Array.isArray(scopedLore)) {
        for (const entry of scopedLore) {
          await lore.create({
            data: {
              characterId,
              userId,
              conversationId: created.id,
              title: entry.title,
              keywords: entry.keywords,
              content: entry.content,
              enabled: entry.enabled !== false,
              alwaysActive: entry.alwaysActive === true,
              priority: entry.priority ?? 10,
            },
          });
        }
      }
    }
    return { conversation: finalConversation, messages: clonedMessages };
  };

  const forked = typeof (prisma as any).$executeRaw === "function"
    ? await (prisma as any).$transaction(runForkTx, { timeout: 25_000 })
    : await prisma.$transaction(runForkTx);

  const conversations = await listConversations(characterId, userId);
  return res.status(201).json({
    conversation: forked.conversation,
    conversations,
    messages: forked.messages.map(serializeMessage),
  });
}));

router.delete("/:characterId/conversations/:conversationId", asyncHandler(async (req, res) => {
  const userId = await getCurrentUserId(req);
  if (!userId) return res.status(401).json({ error: "Not signed in." });
  const { characterId, conversationId } = req.params;
  const character = await prisma.character.findUnique({ where: { id: characterId } });
  if (!character || character.ownerId !== userId) {
    return res.status(404).json({ error: "Character not found." });
  }
  const conversation = await getConversationForUser(characterId, userId, conversationId);
  if (!conversation) return res.status(404).json({ error: "Conversation not found." });
  const delegate = conversationDelegate();
  if (!delegate || typeof delegate.delete !== "function") {
    return res.status(503).json({ error: "Stories aren't available right now. Please try again shortly." });
  }
  if (conversationThreadBusy(characterId, conversation.id)) {
    return res.status(409).json({ error: "Conversation is updating. Please try again shortly." });
  }
  const lockKey = conversationLockKey(characterId, conversation.id);
  activeGenerations.add(lockKey);
  try {
    await prisma.$transaction(async tx => {
      await tx.message.deleteMany({ where: { characterId, userId, conversationId: conversation.id } });
      const pins = (tx as any).pinnedMemory;
      if (pins && typeof pins.deleteMany === "function") {
        await pins.deleteMany({ where: { characterId, userId, conversationId: conversation.id } });
      }
      const lore = (tx as any).loreEntry;
      if (lore && typeof lore.deleteMany === "function") {
        await lore.deleteMany({ where: { characterId, userId, conversationId: conversation.id } });
      }
      const conv = (tx as any).conversation;
      if (conv && typeof conv.delete === "function") {
        await conv.delete({ where: { id: conversation.id } });
      } else {
        await delegate.delete({ where: { id: conversation.id } });
      }
    });
    const conversations = await listConversations(characterId, userId);
    return res.json({ ok: true, deletedConversationId: conversation.id, conversations });
  } finally { activeGenerations.delete(lockKey); }
}));

// ---------------------------------------------------------------------------
// Saved-chats compatibility aliases over conversation threads. The active
// conversation is the most recently updated one; the rest are "parked" chats.
// ---------------------------------------------------------------------------
router.get("/:characterId/chats", asyncHandler(async (req, res) => {
  const userId = await getCurrentUserId(req);
  if (!userId) return res.status(401).json({ error: "Not signed in." });
  const { characterId } = req.params;
  const character = await prisma.character.findUnique({ where: { id: characterId } });
  if (!character || character.ownerId !== userId) {
    return res.status(404).json({ error: "Character not found." });
  }
  const conversations = await listConversations(characterId, userId);
  const parked = conversations.slice(1);
  const chats: Array<{ id: string; title: string; messageCount: number; createdAt: Date | string }> = [];
  for (const conversation of parked) {
    let messageCount = 0;
    if (typeof (prisma.message as any)?.count === "function") {
      try {
        messageCount = await prisma.message.count({
          where: { characterId, userId, conversationId: conversation.id },
        });
      } catch {
        messageCount = 0;
      }
    }
    if (messageCount <= 0) continue;
    let title = typeof conversation.title === "string" ? conversation.title.trim() : "";
    if (!title || title === "New story") {
      let firstContent = "";
      try {
        const first = await prisma.message.findFirst({
          where: { characterId, userId, conversationId: conversation.id, role: "user" },
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          select: { content: true },
        });
        firstContent = typeof first?.content === "string" ? first.content : "";
      } catch {
        firstContent = "";
      }
      const derived = firstContent.replace(/\s+/g, " ").trim().slice(0, 60);
      if (derived) title = derived;
    }
    if (!title) title = "New story";
    chats.push({
      id: conversation.id,
      title,
      messageCount,
      createdAt: conversation.createdAt ?? conversation.updatedAt ?? new Date(0),
    });
  }
  return res.json({ chats });
}));

router.post("/:characterId/chats", asyncHandler(async (req, res) => {
  const userId = await getCurrentUserId(req);
  if (!userId) return res.status(401).json({ error: "Not signed in." });
  const { characterId } = req.params;
  const character = await prisma.character.findUnique({ where: { id: characterId } });
  if (!character || character.ownerId !== userId) {
    return res.status(404).json({ error: "Character not found." });
  }
  if (!conversationDelegate()) {
    return res.status(503).json({ error: "Stories aren't available right now. Please try again shortly." });
  }
  await migrateLegacyIntoDefaultIfNeeded(characterId, userId, character);
  const existing = await listConversations(characterId, userId);
  const active = existing[0] ?? null;
  if (active) {
    let activeMessages = 0;
    if (typeof (prisma.message as any)?.count === "function") {
      try {
        activeMessages = await prisma.message.count({ where: { characterId, userId, conversationId: active.id } });
      } catch {
        activeMessages = 0;
      }
    }
    const hasActiveMemory = Boolean(
      (active.memorySummary ?? "").trim() ||
      (Number.isInteger(active.summarizedThrough) && active.summarizedThrough > 0) ||
      (active.recallAfterCreatedAt && active.recallAfterId)
    );
    // The active story is already a clean, empty chat; don't stack another.
    if (activeMessages === 0 && !hasActiveMemory) {
      return res.json({ ok: true });
    }
  }
  const created = await createFreshConversation(characterId, userId, undefined);
  if (!created) {
    return res.status(503).json({ error: "Couldn't start a new story right now. Please try again shortly." });
  }
  return res.json({ ok: true });
}));

router.post("/:characterId/chats/:chatId/open", asyncHandler(async (req, res) => {
  const userId = await getCurrentUserId(req);
  if (!userId) return res.status(401).json({ error: "Not signed in." });
  const { characterId, chatId } = req.params;
  const character = await prisma.character.findUnique({ where: { id: characterId } });
  if (!character || character.ownerId !== userId) {
    return res.status(404).json({ error: "Character not found." });
  }
  const conversation = await getConversationForUser(characterId, userId, chatId);
  if (!conversation) return res.status(404).json({ error: "Saved chat not found." });
  await touchConversation(conversation.id);
  return res.json({ ok: true });
}));

router.delete("/:characterId/chats/:chatId", asyncHandler(async (req, res) => {
  const userId = await getCurrentUserId(req);
  if (!userId) return res.status(401).json({ error: "Not signed in." });
  const { characterId, chatId } = req.params;
  const character = await prisma.character.findUnique({ where: { id: characterId } });
  if (!character || character.ownerId !== userId) {
    return res.status(404).json({ error: "Character not found." });
  }
  if (conversationThreadBusy(characterId, chatId)) {
    return res.status(409).json({ error: "Conversation is updating. Please try again shortly." });
  }
  const delegate = conversationDelegate();
  if (delegate) {
    const conversation = await getConversationForUser(characterId, userId, chatId);
    const lockKey = conversationLockKey(characterId, chatId);
    activeGenerations.add(lockKey);
    try {
      await prisma.$transaction(async tx => {
        await tx.message.deleteMany({ where: { characterId, userId, conversationId: chatId } });
        const pins = (tx as any).pinnedMemory;
        if (pins && typeof pins.deleteMany === "function") {
          await pins.deleteMany({ where: { characterId, userId, conversationId: chatId } });
        }
        const conv = (tx as any).conversation;
        if (conv && typeof conv.deleteMany === "function") {
          await conv.deleteMany({ where: { id: chatId, characterId, userId } });
        } else if (conv && typeof conv.delete === "function" && conversation) {
          await conv.delete({ where: { id: conversation.id } });
        }
      });
    } finally {
      activeGenerations.delete(lockKey);
    }
  }
  return res.json({ ok: true });
}));

// ---------------------------------------------------------------------------
// Message variants: swipe between regenerated/edited versions, and edit an
// assistant reply while preserving the previous wording as another variant.
// ---------------------------------------------------------------------------
function parseSwipeTarget(body: any, current: number, count: number): { index?: number; error?: string } {
  const rawIndex = body?.index ?? body?.variantIndex ?? body?.activeVariant;
  let numeric: number | null = null;
  if (typeof rawIndex === "number" && Number.isFinite(rawIndex)) numeric = Math.trunc(rawIndex);
  else if (typeof rawIndex === "string" && /^-?\d+$/.test(rawIndex.trim())) numeric = Number(rawIndex.trim());
  if (numeric !== null) {
    if (numeric < 0 || numeric >= count) return { error: "That version doesn't exist." };
    return { index: numeric };
  }
  const direction = typeof body?.direction === "string" ? body.direction.trim().toLowerCase() : "";
  let delta: number;
  if (direction === "prev" || direction === "previous" || direction === "left" || direction === "back") delta = -1;
  else if (direction === "next" || direction === "right" || direction === "forward") delta = 1;
  else if (typeof body?.delta === "number" && Number.isFinite(body.delta)) delta = Math.trunc(body.delta);
  else delta = 1;
  return { index: ((current + delta) % count + count) % count };
}

async function invalidateSummaryOnMessageChange(
  tx: any,
  options: {
    characterId: string;
    userId: string;
    conversation: ConversationRow | null;
    scope: MemoryScope;
    scopedWhere: { characterId: string; userId: string; conversationId?: string };
    messageId: string;
    messageCreatedAt: Date;
    positionAmongAll: number;
    action: "delete" | "mutate";
  }
): Promise<void> {
  const { characterId, conversation, scope, scopedWhere, messageId, messageCreatedAt, positionAmongAll, action } = options;
  if (positionAmongAll > scope.summarizedThrough) return;

  const atOrBeforeForget = Boolean(
    scope.recallAfterCreatedAt &&
    (messageCreatedAt.getTime() < scope.recallAfterCreatedAt.getTime() ||
      (messageCreatedAt.getTime() === scope.recallAfterCreatedAt.getTime() && messageId <= scope.recallAfterId))
  );

  let updateData: { memorySummary?: string; summarizedThrough: number } | null = null;
  if (atOrBeforeForget) {
    if (action === "delete") {
      updateData = { summarizedThrough: Math.max(0, scope.summarizedThrough - 1) };
    }
  } else {
    let rewindCursor = 0;
    if (scope.recallAfterCreatedAt) {
      rewindCursor = await tx.message.count({
        where: {
          ...scopedWhere,
          OR: [
            { createdAt: { lt: scope.recallAfterCreatedAt } },
            { createdAt: scope.recallAfterCreatedAt, id: { lte: scope.recallAfterId } },
          ],
        },
      });
    }
    updateData = { memorySummary: "", summarizedThrough: rewindCursor };
  }

  if (!updateData) return;
  if (conversation) {
    const conv = tx.conversation;
    if (conv && typeof conv.update === "function") {
      await conv.update({ where: { id: conversation.id }, data: updateData });
    }
  } else {
    await tx.character.update({ where: { id: characterId }, data: updateData });
  }
}

router.post("/:characterId/messages/:messageId/swipe", asyncHandler(async (req, res) => {
  const userId = await getCurrentUserId(req);
  if (!userId) return res.status(401).json({ error: "Not signed in." });
  const { characterId, messageId } = req.params;
  const character = await prisma.character.findUnique({ where: { id: characterId } });
  if (!character || character.ownerId !== userId) {
    return res.status(404).json({ error: "Character not found." });
  }
  const message = await prisma.message.findFirst({
    where: { id: messageId, characterId, userId },
    select: { id: true, role: true, content: true, createdAt: true, variantsJson: true, activeVariant: true, conversationId: true },
  });
  if (!message) return res.status(404).json({ error: "Message not found." });
  const messageConversationId = typeof (message as any).conversationId === "string" && (message as any).conversationId
    ? (message as any).conversationId as string
    : null;
  if (conversationThreadBusy(characterId, messageConversationId)) {
    return res.status(409).json({ error: "Conversation is updating. Please try again shortly." });
  }
  const variants = messageVariants(message as any);
  if (variants.length < 2) {
    return res.status(400).json({ error: "There are no other versions to swipe to." });
  }
  const current = activeVariantFor(message as any, variants);
  const target = parseSwipeTarget(req.body ?? {}, current, variants.length);
  if (target.error || target.index === undefined) {
    return res.status(400).json({ error: target.error ?? "That version doesn't exist." });
  }
  const activeVariant = target.index;
  const content = variants[activeVariant];
  const lockKey = conversationLockKey(characterId, messageConversationId);
  activeGenerations.add(lockKey);
  let updated: any;
  try {
    const conversation = messageConversationId
      ? await getConversationForUser(characterId, userId, messageConversationId)
      : null;
    const scope = memoryScopeFor(character, conversation);
    const scopedWhere = messageConversationId
      ? { characterId, userId, conversationId: messageConversationId }
      : messageScopeWhere(characterId, userId, conversation);
    const contentChanged = content !== message.content;
    const positionAmongAll = contentChanged && scope.summarizedThrough > 0
      ? (await prisma.message.count({
          where: {
            ...scopedWhere,
            OR: [
              { createdAt: { lt: message.createdAt } },
              { createdAt: message.createdAt, id: { lt: message.id } },
            ],
          },
        })) + 1
      : Number.MAX_SAFE_INTEGER;

    updated = await prisma.$transaction(async tx => {
      const row = await tx.message.update({
        where: { id: messageId },
        data: { content, activeVariant },
      });
      if (contentChanged) {
        await invalidateSummaryOnMessageChange(tx, {
          characterId,
          userId,
          conversation,
          scope,
          scopedWhere,
          messageId: message.id,
          messageCreatedAt: message.createdAt,
          positionAmongAll,
          action: "mutate",
        });
      }
      return row;
    });
  } finally {
    activeGenerations.delete(lockKey);
  }
  const stored = {
    ...(message as any),
    ...(updated && typeof updated === "object" ? updated : {}),
    content,
    variantsJson: JSON.stringify(variants),
    activeVariant,
  };
  return res.json({
    ok: true,
    message: serializeMessage(stored),
    id: messageId,
    content,
    activeVariant,
    variantCount: variants.length,
    variants,
  });
}));

const editAssistantMessageHandler = asyncHandler(async (req, res) => {
  const userId = await getCurrentUserId(req);
  if (!userId) return res.status(401).json({ error: "Not signed in." });
  const { characterId, messageId } = req.params;
  const character = await prisma.character.findUnique({ where: { id: characterId } });
  if (!character || character.ownerId !== userId) {
    return res.status(404).json({ error: "Character not found." });
  }
  const message = await prisma.message.findFirst({
    where: { id: messageId, characterId, userId },
    select: { id: true, role: true, content: true, createdAt: true, variantsJson: true, activeVariant: true, conversationId: true },
  });
  if (!message) return res.status(404).json({ error: "Message not found." });
  const messageConversationId = typeof (message as any).conversationId === "string" && (message as any).conversationId
    ? (message as any).conversationId as string
    : null;
  if (conversationThreadBusy(characterId, messageConversationId)) {
    return res.status(409).json({ error: "Conversation is updating. Please try again shortly." });
  }
  if (message.role !== "assistant") {
    return res.status(400).json({ error: "Only replies can be edited here." });
  }
  const body = req.body ?? {};
  const currentVariants = messageVariants(message as any);
  const currentIndex = activeVariantFor(message as any, currentVariants);
  const wantsVariant = body.variant !== undefined;
  let variants: string[];
  let activeVariant: number;
  let content: string;
  if (wantsVariant) {
    const requested = typeof body.variant === "number"
      ? (Number.isInteger(body.variant) ? body.variant : NaN)
      : (typeof body.variant === "string" && /^-?\d+$/.test(body.variant.trim())
        ? Number(body.variant.trim())
        : NaN);
    if (!Number.isInteger(requested) || requested < 0 || requested >= currentVariants.length) {
      return res.status(400).json({ error: "That version doesn't exist." });
    }
    variants = currentVariants;
    activeVariant = requested;
    content = variants[activeVariant];
  } else {
    const rawContent = body.content !== undefined ? body.content : body.text;
    const newContent = typeof rawContent === "string" ? rawContent.trim().slice(0, MAX_MESSAGE_LENGTH) : "";
    if (!newContent) return res.status(400).json({ error: "Message can't be empty." });
    const appended = withAppendedVariant(message as any, newContent);
    variants = appended.variants;
    activeVariant = appended.index;
    content = variants[activeVariant] ?? newContent;
  }
  const needsWrite = content !== message.content || activeVariant !== currentIndex || variants.length !== currentVariants.length;
  if (needsWrite) {
    const lockKey = conversationLockKey(characterId, messageConversationId);
    activeGenerations.add(lockKey);
    try {
      const conversation = messageConversationId
        ? await getConversationForUser(characterId, userId, messageConversationId)
        : null;
      const scope = memoryScopeFor(character, conversation);
      const scopedWhere = messageConversationId
        ? { characterId, userId, conversationId: messageConversationId }
        : messageScopeWhere(characterId, userId, conversation);
      const contentChanged = content !== message.content;
      const positionAmongAll = contentChanged && scope.summarizedThrough > 0
        ? (await prisma.message.count({
            where: {
              ...scopedWhere,
              OR: [
                { createdAt: { lt: message.createdAt } },
                { createdAt: message.createdAt, id: { lt: message.id } },
              ],
            },
          })) + 1
        : Number.MAX_SAFE_INTEGER;

      await prisma.$transaction(async tx => {
        await tx.message.update({
          where: { id: messageId },
          data: { content, variantsJson: JSON.stringify(variants), activeVariant },
        });
        if (contentChanged) {
          await invalidateSummaryOnMessageChange(tx, {
            characterId,
            userId,
            conversation,
            scope,
            scopedWhere,
            messageId: message.id,
            messageCreatedAt: message.createdAt,
            positionAmongAll,
            action: "mutate",
          });
        }
      });
      if (!wantsVariant) {
        await touchConversation(messageConversationId);
      }
    } finally {
      activeGenerations.delete(lockKey);
    }
  }
  const stored = {
    ...(message as any),
    content,
    variantsJson: JSON.stringify(variants),
    activeVariant,
  };
  return res.json({
    ok: true,
    message: serializeMessage(stored),
    id: messageId,
    content,
    activeVariant,
    variantCount: variants.length,
    variants,
  });
});
router.patch("/:characterId/messages/:messageId", editAssistantMessageHandler);
router.put("/:characterId/messages/:messageId", editAssistantMessageHandler);
router.post("/:characterId/messages/:messageId/edit", editAssistantMessageHandler);

// ---------------------------------------------------------------------------
// Pinned memories: user-curated facts injected into every prompt. Pins can be
// character-wide (conversationId null) or scoped to one conversation.
// ---------------------------------------------------------------------------
router.get("/:characterId/memory/pins", asyncHandler(async (req, res) => {
  const userId = await getCurrentUserId(req);
  if (!userId) return res.status(401).json({ error: "Not signed in." });
  const { characterId } = req.params;
  const character = await prisma.character.findUnique({ where: { id: characterId } });
  if (!character || character.ownerId !== userId) {
    return res.status(404).json({ error: "Character not found." });
  }
  const rawConversationId = typeof req.query.conversationId === "string" && req.query.conversationId.trim()
    ? req.query.conversationId.trim()
    : null;
  let pins: PinRow[] = [];
  if (rawConversationId) {
    if (!conversationDelegate()) return res.status(404).json({ error: "Conversation not found." });
    const conversation = await getConversationForUser(characterId, userId, rawConversationId);
    if (!conversation) return res.status(404).json({ error: "Conversation not found." });
    pins = await listPinRows(characterId, userId, { conversationId: conversation.id });
  } else {
    pins = await listPinRows(characterId, userId, { includeAll: true });
  }
  return res.json({ pins });
}));

router.post("/:characterId/memory/pins", asyncHandler(async (req, res) => {
  const userId = await getCurrentUserId(req);
  if (!userId) return res.status(401).json({ error: "Not signed in." });
  const { characterId } = req.params;
  const character = await prisma.character.findUnique({ where: { id: characterId } });
  if (!character || character.ownerId !== userId) {
    return res.status(404).json({ error: "Character not found." });
  }
  const delegate = pinnedMemoryDelegate();
  if (!delegate || typeof delegate.create !== "function") {
    return res.status(503).json({ error: "Pinned memories aren't available right now. Please try again shortly." });
  }
  const body = req.body ?? {};
  const content = typeof body.content === "string" ? body.content.trim().slice(0, 2000) : "";
  if (!content) return res.status(400).json({ error: "Pin content can't be empty." });
  const categoryRaw = typeof body.category === "string" ? body.category.trim().slice(0, 40) : "";
  const category = categoryRaw || "fact";
  const rawConversationId = body.conversationId;
  let conversationId: string | null = null;
  if (rawConversationId !== undefined && rawConversationId !== null && rawConversationId !== "") {
    if (typeof rawConversationId !== "string") {
      return res.status(400).json({ error: "conversationId must be a string or null." });
    }
    if (!conversationDelegate()) return res.status(404).json({ error: "Conversation not found." });
    const conversation = await getConversationForUser(characterId, userId, rawConversationId.trim());
    if (!conversation) return res.status(404).json({ error: "Conversation not found." });
    conversationId = conversation.id;
  }
  const existingPins = await listPinRows(characterId, userId, { conversationId });
  if (existingPins.length >= MAX_MEMORY_PANEL_PINS) {
    return res.status(400).json({
      error: `You can pin up to ${MAX_MEMORY_PANEL_PINS} memories per story. Edit or remove one to add another.`,
    });
  }
  const created = await delegate.create({
    data: { characterId, userId, conversationId, content, category },
  });
  return res.json({ pin: normalizePin(created ?? { characterId, userId, conversationId, content, category }) });
}));

const updatePinHandler = asyncHandler(async (req, res) => {
  const userId = await getCurrentUserId(req);
  if (!userId) return res.status(401).json({ error: "Not signed in." });
  const { characterId, pinId } = req.params;
  const character = await prisma.character.findUnique({ where: { id: characterId } });
  if (!character || character.ownerId !== userId) {
    return res.status(404).json({ error: "Character not found." });
  }
  const existing = await findPinForUser(characterId, userId, pinId);
  if (!existing) return res.status(404).json({ error: "Memory not found." });
  const delegate = pinnedMemoryDelegate();
  if (!delegate || typeof delegate.update !== "function") {
    return res.status(503).json({ error: "Pinned memories aren't available right now. Please try again shortly." });
  }
  const body = req.body ?? {};
  const data: Record<string, unknown> = {};
  if (body.content !== undefined) {
    const content = typeof body.content === "string" ? body.content.trim().slice(0, 2000) : "";
    if (!content) return res.status(400).json({ error: "Pin content can't be empty." });
    data.content = content;
  }
  if (body.category !== undefined) {
    const category = typeof body.category === "string" ? body.category.trim().slice(0, 40) : "";
    data.category = category || "fact";
  }
  if (body.conversationId !== undefined) {
    if (body.conversationId === null || body.conversationId === "") {
      data.conversationId = null;
    } else if (typeof body.conversationId === "string") {
      if (!conversationDelegate()) return res.status(404).json({ error: "Conversation not found." });
      const conversation = await getConversationForUser(characterId, userId, body.conversationId.trim());
      if (!conversation) return res.status(404).json({ error: "Conversation not found." });
      data.conversationId = conversation.id;
    } else {
      return res.status(400).json({ error: "conversationId must be a string or null." });
    }
  }
  if (Object.keys(data).length === 0) {
    return res.status(400).json({ error: "Nothing to update." });
  }
  const updated = await delegate.update({ where: { id: existing.id }, data });
  return res.json({ pin: normalizePin(updated ?? { ...existing, ...data }) });
});
router.patch("/:characterId/memory/pins/:pinId", updatePinHandler);
router.put("/:characterId/memory/pins/:pinId", updatePinHandler);

router.delete("/:characterId/memory/pins/:pinId", asyncHandler(async (req, res) => {
  const userId = await getCurrentUserId(req);
  if (!userId) return res.status(401).json({ error: "Not signed in." });
  const { characterId, pinId } = req.params;
  const character = await prisma.character.findUnique({ where: { id: characterId } });
  if (!character || character.ownerId !== userId) {
    return res.status(404).json({ error: "Character not found." });
  }
  const existing = await findPinForUser(characterId, userId, pinId);
  if (!existing) return res.status(404).json({ error: "Memory not found." });
  const delegate = pinnedMemoryDelegate();
  if (!delegate || typeof delegate.delete !== "function") {
    return res.status(503).json({ error: "Pinned memories aren't available right now. Please try again shortly." });
  }
  await delegate.delete({ where: { id: existing.id } });
  return res.json({ ok: true });
}));

// ---------------------------------------------------------------------------
// Keyword-Triggered Lorebook / World Info CRUD (character-wide or story-scoped)
// ---------------------------------------------------------------------------
router.get("/:characterId/lore", asyncHandler(async (req, res) => {
  const userId = await getCurrentUserId(req);
  if (!userId) return res.status(401).json({ error: "Not signed in." });
  const { characterId } = req.params;
  const character = await prisma.character.findUnique({ where: { id: characterId } });
  if (!character || character.ownerId !== userId) {
    return res.status(404).json({ error: "Character not found." });
  }
  const rawConversationId = typeof req.query.conversationId === "string" && req.query.conversationId.trim()
    ? req.query.conversationId.trim()
    : null;
  let conversationId: string | null = null;
  if (rawConversationId) {
    if (!conversationDelegate()) return res.status(404).json({ error: "Conversation not found." });
    const conv = await getConversationForUser(characterId, userId, rawConversationId);
    if (!conv) return res.status(404).json({ error: "Conversation not found." });
    conversationId = conv.id;
  }
  const entries = await listLoreEntries(characterId, userId, conversationId);
  return res.json({ entries });
}));

router.post("/:characterId/lore", asyncHandler(async (req, res) => {
  const userId = await getCurrentUserId(req);
  if (!userId) return res.status(401).json({ error: "Not signed in." });
  const { characterId } = req.params;
  const character = await prisma.character.findUnique({ where: { id: characterId } });
  if (!character || character.ownerId !== userId) {
    return res.status(404).json({ error: "Character not found." });
  }
  const delegate = loreEntryDelegate();
  if (!delegate || typeof delegate.create !== "function") {
    return res.status(503).json({ error: "Lorebook isn't available right now." });
  }
  const body = req.body ?? {};
  const title = typeof body.title === "string" ? body.title.trim().slice(0, MAX_LORE_TITLE_LENGTH) : "";
  const content = typeof body.content === "string" ? body.content.trim().slice(0, MAX_LORE_CONTENT_LENGTH) : "";
  if (!title || !content) {
    return res.status(400).json({ error: "Title and lore content are required." });
  }
  const keywords = (Array.isArray(body.keywords)
    ? body.keywords.filter((k: unknown): k is string => typeof k === "string").join(", ")
    : typeof body.keywords === "string" ? body.keywords : ""
  ).trim().slice(0, MAX_LORE_KEYWORDS_LENGTH);
  const alwaysActive = body.alwaysActive === true;
  if (!alwaysActive && parseLoreKeywords(keywords).length === 0) {
    return res.status(400).json({ error: "Add at least one trigger keyword (2+ chars), or enable Always Active." });
  }
  const enabled = body.enabled !== false;
  const priority = typeof body.priority === "number" && Number.isFinite(body.priority)
    ? Math.max(0, Math.min(100, Math.round(body.priority)))
    : 10;

  let conversationId: string | null = null;
  if (typeof body.conversationId === "string" && body.conversationId.trim()) {
    const conv = await getConversationForUser(characterId, userId, body.conversationId.trim());
    if (!conv) return res.status(404).json({ error: "Conversation not found." });
    conversationId = conv.id;
  }

  if (typeof delegate.count === "function") {
    const count = await delegate.count({ where: { characterId, userId } });
    if (count >= MAX_LORE_ENTRIES_PER_CHARACTER) {
      return res.status(400).json({ error: `A character can hold up to ${MAX_LORE_ENTRIES_PER_CHARACTER} lore entries.` });
    }
  }

  const created = await delegate.create({
    data: { characterId, userId, conversationId, title, keywords, content, enabled, alwaysActive, priority },
  });
  return res.status(201).json({ entry: normalizeLoreRow(created) });
}));

const updateLoreHandler = asyncHandler(async (req, res) => {
  const userId = await getCurrentUserId(req);
  if (!userId) return res.status(401).json({ error: "Not signed in." });
  const { characterId, entryId } = req.params;
  const character = await prisma.character.findUnique({ where: { id: characterId } });
  if (!character || character.ownerId !== userId) {
    return res.status(404).json({ error: "Character not found." });
  }
  const delegate = loreEntryDelegate();
  if (!delegate || typeof delegate.findUnique !== "function") {
    return res.status(503).json({ error: "Lorebook isn't available right now." });
  }
  const existing = await delegate.findUnique({ where: { id: entryId } });
  if (!existing || existing.characterId !== characterId || existing.userId !== userId) {
    return res.status(404).json({ error: "Lore entry not found." });
  }
  const body = req.body ?? {};
  const data: Record<string, unknown> = { updatedAt: new Date() };
  if (body.title !== undefined) {
    const title = typeof body.title === "string" ? body.title.trim().slice(0, MAX_LORE_TITLE_LENGTH) : "";
    if (!title) return res.status(400).json({ error: "Title can't be empty." });
    data.title = title;
  }
  if (body.content !== undefined) {
    const content = typeof body.content === "string" ? body.content.trim().slice(0, MAX_LORE_CONTENT_LENGTH) : "";
    if (!content) return res.status(400).json({ error: "Content can't be empty." });
    data.content = content;
  }
  if (body.keywords !== undefined) {
    data.keywords = (Array.isArray(body.keywords)
      ? body.keywords.filter((k: unknown): k is string => typeof k === "string").join(", ")
      : typeof body.keywords === "string" ? body.keywords : ""
    ).trim().slice(0, MAX_LORE_KEYWORDS_LENGTH);
  }
  if (body.enabled !== undefined) data.enabled = body.enabled !== false;
  if (body.alwaysActive !== undefined) data.alwaysActive = body.alwaysActive === true;
  if (body.priority !== undefined && typeof body.priority === "number" && Number.isFinite(body.priority)) {
    data.priority = Math.max(0, Math.min(100, Math.round(body.priority)));
  }
  const nextAlwaysActive = data.alwaysActive !== undefined ? Boolean(data.alwaysActive) : Boolean(existing.alwaysActive);
  const nextKeywords = data.keywords !== undefined ? String(data.keywords) : String(existing.keywords ?? "");
  if (!nextAlwaysActive && parseLoreKeywords(nextKeywords).length === 0) {
    return res.status(400).json({ error: "Add at least one trigger keyword (2+ chars), or enable Always Active." });
  }
  const updated = await delegate.update({ where: { id: existing.id }, data });
  return res.json({ entry: normalizeLoreRow(updated) });
});
router.patch("/:characterId/lore/:entryId", updateLoreHandler);
router.put("/:characterId/lore/:entryId", updateLoreHandler);

router.delete("/:characterId/lore/:entryId", asyncHandler(async (req, res) => {
  const userId = await getCurrentUserId(req);
  if (!userId) return res.status(401).json({ error: "Not signed in." });
  const { characterId, entryId } = req.params;
  const character = await prisma.character.findUnique({ where: { id: characterId } });
  if (!character || character.ownerId !== userId) {
    return res.status(404).json({ error: "Character not found." });
  }
  const delegate = loreEntryDelegate();
  if (!delegate || typeof delegate.findUnique !== "function") {
    return res.status(503).json({ error: "Lorebook isn't available right now." });
  }
  const existing = await delegate.findUnique({ where: { id: entryId } });
  if (!existing || existing.characterId !== characterId || existing.userId !== userId) {
    return res.status(404).json({ error: "Lore entry not found." });
  }
  await delegate.delete({ where: { id: existing.id } });
  return res.json({ ok: true, deletedId: existing.id });
}));

// ---------------------------------------------------------------------------
// In-Chat "Visualize Scene / Character Selfie" — identity-locked scene art
// anchored by character.avatarPrompt + scenePromptTemplate + current moment.
// ---------------------------------------------------------------------------
router.post("/:characterId/scene-image", asyncHandler(async (req, res) => {
  const userId = await getCurrentUserId(req);
  if (!userId) return res.status(401).json({ error: "Not signed in." });

  const limit = checkRateLimit(`scene-image:${userId}`, 6, 60);
  if (limit.limited) {
    res.set("Retry-After", String(limit.retryAfterSeconds));
    return res.status(429).json({ error: "You're generating scenes quickly — wait a few seconds before creating another." });
  }

  const { characterId } = req.params;
  const [character, requestingUser] = await Promise.all([
    prisma.character.findUnique({ where: { id: characterId } }),
    prisma.user.findUnique({ where: { id: userId }, select: { explicitMode: true } }),
  ]);
  if (!character || character.ownerId !== userId) {
    return res.status(404).json({ error: "Character not found." });
  }

  const body = req.body ?? {};
  const mode = body.mode === "selfie" ? "selfie" : "scene";
  const customPrompt = typeof body.customPrompt === "string" ? body.customPrompt.trim().slice(0, 800) : "";
  const messageId = typeof body.messageId === "string" ? body.messageId.trim() : "";

  let sceneContext = "";
  if (messageId) {
    const targetMsg = await prisma.message.findFirst({
      where: { id: messageId, characterId, userId },
    });
    if (targetMsg?.content) sceneContext = targetMsg.content;
  }
  if (!sceneContext) {
    const latest = await prisma.message.findMany({
      where: { characterId, userId, ...(typeof body.conversationId === "string" && body.conversationId.trim() ? { conversationId: body.conversationId.trim() } : {}) },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: 2,
    });
    sceneContext = latest.reverse().map(m => m.content).join(" ");
  }

  const prompt = buildSceneImagePrompt(character, sceneContext, { mode, customPrompt });
  const isExplicit = Boolean(character.isExplicit || requestingUser?.explicitMode === true);
  try {
    const { bytes, provider } = await processImageGen({ prompt, isExplicit, kind: "scene" });
    const finalized = await finalizeGeneratedImage(bytes, { width: 1024, height: 1024 });
    const imageUrl = await uploadSceneBuffer(finalized, `scene-${character.id}-${Date.now()}`);
    return res.json({ imageUrl, provider, mode, prompt });
  } catch (err) {
    console.error("[chat] scene-image failed:", err);
    if (isStorageUploadError(err)) {
      return res.status(503).json({
        error: "Image storage isn't configured properly on the server (check Backblaze B2 credentials).",
      });
    }
    return res.status(502).json({ error: "Couldn't visualize that scene right now. Please try again in a moment." });
  }
}));

router.delete("/:characterId/messages/:messageId", asyncHandler(async (req, res) => {
  const userId = await getCurrentUserId(req);
  if (!userId) return res.status(401).json({ error: "Not signed in." });

  const { characterId, messageId } = req.params;
  const character = await prisma.character.findUnique({ where: { id: characterId } });
  if (!character || character.ownerId !== userId) {
    return res.status(404).json({ error: "Character not found." });
  }
  const message = await prisma.message.findFirst({
    where: { id: messageId, characterId, userId },
    select: { id: true, createdAt: true, conversationId: true },
  });
  if (!message) {
    return res.status(404).json({ error: "Message not found." });
  }

  const messageConversationId =
    typeof (message as any).conversationId === "string" && (message as any).conversationId
      ? (message as any).conversationId as string
      : null;
  if (conversationThreadBusy(characterId, messageConversationId)) {
    return res.status(409).json({ error: "Conversation is updating. Please try again shortly." });
  }
  const lockKey = conversationLockKey(characterId, messageConversationId);
  activeGenerations.add(lockKey);
  try {
    const conversation = messageConversationId
      ? await getConversationForUser(characterId, userId, messageConversationId)
      : null;
    const scope = memoryScopeFor(character, conversation);
    const scopedWhere = messageConversationId
      ? { characterId, userId, conversationId: messageConversationId }
      : messageScopeWhere(characterId, userId, conversation);

    // Deleting a message inside the summarized prefix must also invalidate the
    // stale memorySummary (not merely decrement summarizedThrough) so deleted
    // text never lingers in the story's summary.
    const positionAmongAll =
      (await prisma.message.count({
        where: {
          ...scopedWhere,
          OR: [
            { createdAt: { lt: message.createdAt } },
            { createdAt: message.createdAt, id: { lt: message.id } },
          ],
        },
      })) + 1;

    await prisma.$transaction(async tx => {
      await tx.message.delete({ where: { id: messageId } });
      await invalidateSummaryOnMessageChange(tx, {
        characterId,
        userId,
        conversation,
        scope,
        scopedWhere,
        messageId: message.id,
        messageCreatedAt: message.createdAt,
        positionAmongAll,
        action: "delete",
      });
    });
    const relationshipLevel = await reportRelationshipLevel(characterId, userId, false, conversation);
    return res.json({ ok: true, relationshipLevel });
  } finally { activeGenerations.delete(lockKey); }
}));

// Resets a conversation: wipes stored messages and the running memory summary
// for this character, scoped to the current user, without deleting the character itself.
// Pass a conversationId to reset just one thread; omitting it resets all of
// this user's threads for the character (the legacy single-chat behavior).
router.delete("/:characterId", asyncHandler(async (req, res) => {
  const userId = await getCurrentUserId(req);
  if (!userId) return res.status(401).json({ error: "Not signed in." });

  const { characterId } = req.params;
  const character = await prisma.character.findUnique({ where: { id: characterId } });
  if (!character || character.ownerId !== userId) {
    return res.status(404).json({ error: "Character not found." });
  }
  const rawConversationId =
    (typeof req.query.conversationId === "string" ? req.query.conversationId : undefined) ??
    (typeof req.body?.conversationId === "string" ? req.body.conversationId : undefined);
  const requestedConversationId = typeof rawConversationId === "string" && rawConversationId.trim()
    ? rawConversationId.trim()
    : null;
  let scopedConversation: ConversationRow | null = null;
  if (requestedConversationId) {
    if (!conversationDelegate()) return res.status(404).json({ error: "Conversation not found." });
    scopedConversation = await getConversationForUser(characterId, userId, requestedConversationId);
    if (!scopedConversation) return res.status(404).json({ error: "Conversation not found." });
  }
  if (scopedConversation) {
    if (conversationThreadBusy(characterId, scopedConversation.id)) {
      return res.status(409).json({ error: "Conversation is updating. Please try again shortly." });
    }
    const lockKey = conversationLockKey(characterId, scopedConversation.id);
    activeGenerations.add(lockKey);
    try {
      const conversationId = scopedConversation.id;
      const scopeWhere = { characterId, userId, conversationId };
      await prisma.$transaction(async tx => {
        await tx.message.deleteMany({ where: scopeWhere });
        const pins = (tx as any).pinnedMemory;
        if (pins && typeof pins.deleteMany === "function") {
          await pins.deleteMany({ where: { characterId, userId, conversationId } });
        }
        const conv = (tx as any).conversation;
        if (conv && typeof conv.update === "function") {
          await conv.update({
            where: { id: conversationId },
            data: {
              memorySummary: "", summarizedThrough: 0, recallAfterCreatedAt: null, recallAfterId: "", explicitEverUsed: false,
            },
          });
        }
      });
      const relationshipLevel = await reportRelationshipLevel(characterId, userId, false, null);
      return res.json({ ok: true, relationshipLevel });
    } finally { activeGenerations.delete(lockKey); }
  }

  // Full character reset wipes every story, so it waits for any active work
  // on any thread and blocks new work on all threads via activeBulkDeletes.
  if (hasActiveWorkForCharacter(characterId)) {
    return res.status(409).json({ error: "Conversation is updating. Please try again shortly." });
  }
  activeBulkDeletes.add(characterId);
  try {
    await prisma.$transaction(async tx => {
      await tx.message.deleteMany({ where: { characterId, userId } });
      const pins = (tx as any).pinnedMemory;
      if (pins && typeof pins.deleteMany === "function") {
        await pins.deleteMany({ where: { characterId, userId } });
      }
      const conv = (tx as any).conversation;
      if (conv && typeof conv.updateMany === "function") {
        await conv.updateMany({
          where: { characterId, userId },
          data: {
            memorySummary: "", summarizedThrough: 0, recallAfterCreatedAt: null, recallAfterId: "", explicitEverUsed: false,
          },
        });
      }
      await tx.character.update({ where: { id: characterId }, data: {
        memorySummary: "", summarizedThrough: 0, recallAfterCreatedAt: null, recallAfterId: "", explicitEverUsed: false,
      } });
    });

    return res.json({ ok: true, relationshipLevel: 0 });
  } finally { activeBulkDeletes.delete(characterId); }
}));

// GET /api/chat/:characterId/memory — the running memory summary + how much
// of the conversation it currently represents, for the "what I remember"
// panel. NOTE: registered before GET "/:characterId" isn't required here
// since Express matches by segment count, but keep both routes together for
// readability.
router.get("/:characterId/memory", asyncHandler(async (req, res) => {
  const userId = await getCurrentUserId(req);
  if (!userId) return res.status(401).json({ error: "Not signed in." });

  const { characterId } = req.params;
  const character = await prisma.character.findUnique({ where: { id: characterId } });
  if (!character || character.ownerId !== userId) {
    return res.status(404).json({ error: "Character not found." });
  }

  const requestedConversationId = typeof req.query.conversationId === "string" && req.query.conversationId.trim()
    ? req.query.conversationId.trim()
    : undefined;
  if (requestedConversationId && !conversationDelegate()) {
    return res.status(404).json({ error: "Conversation not found." });
  }
  const { conversation, error: conversationError } = await resolveConversationForRequest(
    characterId, userId, character, requestedConversationId
  );
  if (conversationError) return res.status(404).json({ error: conversationError });
  const scope = memoryScopeFor(character, conversation);
  const totalMessages = await prisma.message.count({
    where: messageScopeWhere(characterId, userId, conversation),
  });
  const pins = await listPinRows(characterId, userId, { conversationId: conversation?.id ?? null });

  return res.json({
    memorySummary: scope.memorySummary,
    summarizedThrough: scope.summarizedThrough,
    totalMessages,
    conversationId: conversation?.id ?? null,
    pins,
    pinnedFacts: pins.map(pin => pin.content),
  });
}));

// PUT /api/chat/:characterId/memory — either edit the memory text directly
// (the user correcting/curating what's remembered), or forget it entirely.
// "Forget" can't just reset summarizedThrough to 0, or the next
// summarization pass would re-read all the old messages and regenerate the
// exact memory the user just asked to erase — so it's marked as already
// fully accounted-for instead, at today's message count.
router.put("/:characterId/memory", asyncHandler(async (req, res) => {
  const userId = await getCurrentUserId(req);
  if (!userId) return res.status(401).json({ error: "Not signed in." });

  const { characterId } = req.params;
  const character = await prisma.character.findUnique({ where: { id: characterId } });
  if (!character || character.ownerId !== userId) {
    return res.status(404).json({ error: "Character not found." });
  }
  const body = req.body ?? {};
  const rawConversationId =
    (typeof body.conversationId === "string" ? body.conversationId : undefined) ??
    (typeof req.query.conversationId === "string" ? req.query.conversationId : undefined);
  const requestedConversationId = typeof rawConversationId === "string" && rawConversationId.trim()
    ? rawConversationId.trim()
    : undefined;
  if (requestedConversationId && !conversationDelegate()) {
    return res.status(404).json({ error: "Conversation not found." });
  }
  const { conversation, error: conversationError } = await resolveConversationForRequest(
    characterId, userId, character, requestedConversationId
  );
  if (conversationError) return res.status(404).json({ error: conversationError });
  if (conversationThreadBusy(characterId, conversation?.id ?? null)) {
    return res.status(409).json({ error: "Conversation is updating. Please try again shortly." });
  }
  const scopeWhere = messageScopeWhere(characterId, userId, conversation);
  const lockKey = conversationLockKey(characterId, conversation?.id ?? null);
  activeGenerations.add(lockKey);
  try {
    if (body.forget === true) {
      const updated = await prisma.$transaction(async tx => {
        const currentScope = memoryScopeFor(character, conversation);
        const totalMessages = await tx.message.count({ where: scopeWhere });
        // Forget only already-summarized long-term memory (plus saved pins),
        // keeping the live unsummarized conversation — including the character's
        // last reply — visible to the model on the next turn.
        const currentCursor = Number.isInteger(currentScope.summarizedThrough) ? currentScope.summarizedThrough : 0;
        const keepCursor = currentCursor < totalMessages
          ? Math.max(0, currentCursor)
          : Math.max(0, totalMessages - 2);
        let cutoffMessage: { id: string; createdAt: Date } | null = null;
        if (keepCursor > 0) {
          const atCursor = await tx.message.findMany({
            where: scopeWhere,
            orderBy: [{ createdAt: "asc" }, { id: "asc" }],
            skip: keepCursor - 1,
            take: 1,
            select: { id: true, createdAt: true },
          });
          cutoffMessage = atCursor[0] ?? null;
        }
        const data = {
          memorySummary: "",
          summarizedThrough: keepCursor,
          recallAfterCreatedAt: cutoffMessage?.createdAt ?? null,
          recallAfterId: cutoffMessage?.id ?? "",
        };
        // An explicit conversation forget only clears that thread's pins and
        // leaves character-wide (global) pins alone. A forget without an id
        // clears the global pins plus the active conversation's pins, never
        // touching other threads.
        const pins = (tx as any).pinnedMemory;
        if (pins && typeof pins.deleteMany === "function") {
          const pinWhere: Record<string, unknown> = requestedConversationId
            ? { characterId, userId, conversationId: conversation ? conversation.id : requestedConversationId }
            : conversation
              ? { characterId, userId, OR: [{ conversationId: null }, { conversationId: conversation.id }] }
              : { characterId, userId, conversationId: null };
          await pins.deleteMany({ where: pinWhere });
        }
        if (conversation) {
          const conv = (tx as any).conversation;
          if (conv && typeof conv.update === "function") {
            return conv.update({ where: { id: conversation.id }, data });
          }
        }
        return tx.character.update({
          where: { id: characterId },
          data,
        });
      });
      return res.json({
        memorySummary: updated?.memorySummary ?? "",
        summarizedThrough: updated?.summarizedThrough ?? 0,
      });
    }

    const pinsProvided = body.pinnedFacts !== undefined;
    let pinsToStore: string[] | null = null;
    if (pinsProvided) {
      pinsToStore = cleanSafePins(body.pinnedFacts);
      if (pinsToStore === null) {
        return res.status(400).json({ error: "pinnedFacts must be an array." });
      }
      const pinDelegate = pinnedMemoryDelegate();
      if (!pinDelegate || typeof pinDelegate.deleteMany !== "function" || typeof pinDelegate.create !== "function") {
        return res.status(503).json({ error: "Pinned memories aren't available right now. Please try again shortly." });
      }
    }
    let memorySummary: string | null = null;
    if (body.memorySummary !== undefined) {
      if (typeof body.memorySummary !== "string") {
        return res.status(400).json({ error: "memorySummary must be a string." });
      }
      memorySummary = body.memorySummary.trim().slice(0, 8000);
    } else if (!pinsProvided) {
      return res.status(400).json({ error: "memorySummary must be a string." });
    }
    let updated: any = null;
    if (memorySummary !== null) {
      if (conversation) {
        const delegate = conversationDelegate();
        if (delegate && typeof delegate.update === "function") {
          updated = await delegate.update({ where: { id: conversation.id }, data: { memorySummary } });
        }
      }
      if (!updated) {
        updated = await prisma.character.update({
          where: { id: characterId },
          data: { memorySummary },
        });
      }
    }
    if (pinsProvided && pinsToStore) {
      await replaceScopedPinRows(characterId, userId, conversation?.id ?? null, pinsToStore);
    }
    const currentScope = memoryScopeFor(character, conversation);
    return res.json({
      memorySummary: memorySummary !== null
        ? (updated?.memorySummary ?? memorySummary)
        : currentScope.memorySummary,
      summarizedThrough: memorySummary !== null
        ? (Number.isInteger(updated?.summarizedThrough)
            ? updated.summarizedThrough
            : currentScope.summarizedThrough)
        : currentScope.summarizedThrough,
      ...(pinsProvided ? { pinnedFacts: pinsToStore ?? [] } : {}),
    });
  } finally { activeGenerations.delete(lockKey); }
}));

const MAX_SPEECH_INPUT_CHARS = 2000; // caps how much of a long reply we'll ever synthesize in one request

// POST /api/chat/:characterId/speak — text-to-speech for a message.
// Provider routing, language detection, action stripping, and per-character
// voice selection live in lib/providers/tts.ts. Failures stay in-world and
// never mention providers, keys, or server administration.
router.post("/:characterId/speak", asyncHandler(async (req, res) => {
  const userId = await getCurrentUserId(req);
  if (!userId) return res.status(401).json({ error: "Not signed in." });

  const { characterId } = req.params;
  const character = await prisma.character.findUnique({ where: { id: characterId } });
  if (!character || character.ownerId !== userId) {
    return res.status(404).json({ error: "Character not found." });
  }

  const limit = checkRateLimit(`speak:${userId}`, 20, 60);
  if (limit.limited) {
    res.set("Retry-After", String(limit.retryAfterSeconds));
    return res.status(429).json({ error: userFacingError("voiceRateLimit") });
  }

  const body = req.body ?? {};
  const text = typeof body.text === "string" ? body.text.trim().slice(0, MAX_SPEECH_INPUT_CHARS) : "";
  if (!text) {
    return res.status(400).json({ error: userFacingError("voiceNothingToSay") });
  }
  const requestedVoice = typeof body.voice === "string" ? body.voice : undefined;
  const requestVoiceId = typeof body.voiceId === "string" && body.voiceId.trim() ? body.voiceId.trim() : undefined;

  try {
    const result = await synthesizeCharacterSpeech({
      text,
      characterId,
      characterName: character.name,
      voiceId: requestVoiceId ?? (typeof (character as any).voiceId === "string" ? (character as any).voiceId : null),
      legacyVoice: requestedVoice,
    });
    res.set("Content-Type", result.contentType);
    res.set("Cache-Control", "no-store");
    return res.send(result.audio);
  } catch (err) {
    if (err instanceof SpeechInputError) {
      return res.status(400).json({ error: userFacingError("voiceNothingToSay") });
    }
    if (err instanceof SpeechUnavailableError) {
      console.error("[chat] TTS unavailable:", err.message);
      return res.status(503).json({ error: userFacingError("voiceUnavailable") });
    }
    console.error("[chat] TTS synthesis failed:", err);
    return res.status(502).json({ error: userFacingError("voiceFailed") });
  }
}));

// Persists the explicit-mode flag (only writes if it's flipping false->true,
// so a chatty conversation doesn't re-write it every turn) and returns the
// freshly computed relationship level. Pure DB reads/writes — no provider
// call, so this never costs API tokens.
async function reportRelationshipLevel(
  characterId: string,
  userId: string,
  explicitMode: boolean,
  conversation?: ConversationRow | null
): Promise<number> {
  // OPTIMIZATION: Parallelize the two independent DB reads
  const [character, totalMessages] = await Promise.all([
    prisma.character.findUnique({
      where: { id: characterId },
      select: { explicitEverUsed: true },
    }),
    prisma.message.count({ where: { characterId, userId } }),
  ]);

  let explicitEverUsed = character?.explicitEverUsed ?? false;
  if (explicitMode) {
    if (!explicitEverUsed) {
      await prisma.character.update({ where: { id: characterId }, data: { explicitEverUsed: true } });
      explicitEverUsed = true;
    }
    if (conversation && !conversation.explicitEverUsed) {
      const delegate = conversationDelegate();
      if (delegate && typeof delegate.update === "function") {
        try {
          await delegate.update({ where: { id: conversation.id }, data: { explicitEverUsed: true } });
        } catch (err) {
          console.warn("[chat] could not mark conversation explicit:", err);
        }
      }
    }
  }
  return computeRelationshipLevel(totalMessages, explicitEverUsed);
}

type SummaryFoldResult = {
  folded: boolean;
  memorySummary?: string;
  summarizedThrough?: number;
};

const MAX_STORED_SUMMARY_CHARS = 7900;

function clampStoredSummary(text: string): string {
  const clean = text.trim();
  if (clean.length <= MAX_STORED_SUMMARY_CHARS) return clean;
  const slice = clean.slice(0, MAX_STORED_SUMMARY_CHARS);
  const boundary = Math.max(slice.lastIndexOf(". "), slice.lastIndexOf("। "), slice.lastIndexOf("\n"));
  return (boundary >= Math.floor(MAX_STORED_SUMMARY_CHARS * 0.7) ? slice.slice(0, boundary + 1) : slice).trim();
}

function scheduleBackgroundSummarize(
  characterId: string,
  userId: string,
  intelligence: number,
  recentWindow: number,
  summarizeTrigger: number,
  conversationId?: string | null
): void {
  maybeSummarize(characterId, userId, intelligence, recentWindow, summarizeTrigger, conversationId, "post-reply")
    .catch((err) => {
      console.error("summarize failed", err);
      const retryDelayMs = process.env.NODE_ENV === "test" ? 10 : 1000;
      const timer = setTimeout(() => {
        maybeSummarize(characterId, userId, intelligence, recentWindow, summarizeTrigger, conversationId, "post-reply")
          .catch((retryErr) => console.error("summarize retry failed", retryErr));
      }, retryDelayMs);
      timer.unref?.();
    });
}

async function maybeSummarize(
  characterId: string,
  userId: string,
  intelligence: number = 5,
  recentWindow: number = RECENT_MESSAGE_WINDOW,
  summarizeTrigger: number = SUMMARIZE_TRIGGER,
  conversationId?: string | null,
  mode: "pre-reply" | "post-reply" = "post-reply"
): Promise<SummaryFoldResult> {
  if (activeBulkDeletes.has(characterId)) return { folded: false };
  const summaryKey = conversationLockKey(characterId, conversationId);
  if (activeSummaries.has(summaryKey)) {
    console.warn(
      `[chat] skipped ${mode} summary fold: memory is already updating`,
      JSON.stringify({ characterId, conversationId: conversationId ?? null })
    );
    return { folded: false };
  }
  activeSummaries.add(summaryKey);
  try {
  if (typeof (prisma.message as any)?.count !== "function" || typeof (prisma.message as any)?.findMany !== "function") {
    return { folded: false };
  }
  const character = await prisma.character.findUnique({ where: { id: characterId } });
  if (!character) return { folded: false };

  let conversation: ConversationRow | null = null;
  if (conversationId && conversationDelegate()) {
    conversation = await getConversationForUser(characterId, userId, conversationId);
  }
  const scope = memoryScopeFor(character, conversation);
  const messageWhere = messageScopeWhere(characterId, userId, conversation);

  const total = await prisma.message.count({ where: messageWhere });
  const unsummarized = total - scope.summarizedThrough;
  if (unsummarized < summarizeTrigger) return { folded: false };

  const toFoldCount = unsummarized - recentWindow;
  if (toFoldCount <= 0) return { folded: false };

  const toFold = await prisma.message.findMany({
    where: messageWhere,
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    skip: scope.summarizedThrough,
    take: intelligence >= 10 && hazelnutContextEnabled() ? Math.min(toFoldCount, 24) : toFoldCount,
    select: { id: true, role: true, content: true, createdAt: true },
  });
  if (toFold.length === 0) return { folded: false };

  // Bound each fold if memory processing was down for a long time. Process a
  // contiguous prefix only, so the cursor never skips an unprocessed message.
  if (intelligence >= 10 && hazelnutContextEnabled()) {
    let tokens = estimateTokens(scope.memorySummary || "") + 250;
    let count = 0;
    for (const message of toFold) {
      const next = estimateTokens(message.content) + 8;
      if (count && tokens + next > 6000) break;
      tokens += next; count++;
    }
    toFold.splice(count);
  }
  // A question or offered action needs its answer to remain in recent
  // context. This applies to every engine, not only compact Hazelnut.
  if (toFold[toFold.length - 1]?.role === "user") toFold.pop();
  if (toFold.length === 0) return { folded: false };
  const rawUpdatedSummary = await withTokenAccounting(intelligence >= 10 ? PREMIUM_ENGINE_ID : "other", "memory", () => summarizeConversation(
    character,
    scope.memorySummary,
    toFold,
    character.isExplicit || character.explicitEverUsed || scope.explicitEverUsed,
    intelligence
  ));
  const updatedSummary = clampStoredSummary(rawUpdatedSummary);
  const nextSummarizedThrough = scope.summarizedThrough + toFold.length;

  // Concurrent chat requests can reach this function with the same cursor.
  // Commit only if the cursor is still unchanged; otherwise this summary was
  // generated from stale state and must not overwrite the newer summary.
  if (conversation) {
    const delegate = conversationDelegate();
    if (delegate && typeof delegate.updateMany === "function") {
      const committed = await delegate.updateMany({
        where: {
          id: conversation.id,
          summarizedThrough: scope.summarizedThrough,
          memorySummary: scope.memorySummary,
        },
        data: {
          memorySummary: updatedSummary,
          summarizedThrough: nextSummarizedThrough,
        },
      });
      if (committed?.count === 0) {
        console.warn(`[chat] skipped stale memory-summary write for conversation ${conversation.id}`);
        return { folded: false };
      }
      return { folded: true, memorySummary: updatedSummary, summarizedThrough: nextSummarizedThrough };
    }
    if (delegate && typeof delegate.update === "function") {
      await delegate.update({
        where: { id: conversation.id },
        data: { memorySummary: updatedSummary, summarizedThrough: nextSummarizedThrough },
      });
      return { folded: true, memorySummary: updatedSummary, summarizedThrough: nextSummarizedThrough };
    }
  }
  const committed = await prisma.character.updateMany({
    where: {
      id: characterId,
      summarizedThrough: scope.summarizedThrough,
      memorySummary: scope.memorySummary,
    },
    data: {
      memorySummary: updatedSummary,
      summarizedThrough: nextSummarizedThrough,
    },
  });
  if (committed.count === 0) {
    console.warn(`[chat] skipped stale memory-summary write for character ${characterId}`);
    return { folded: false };
  }
  return { folded: true, memorySummary: updatedSummary, summarizedThrough: nextSummarizedThrough };
  } finally { activeSummaries.delete(summaryKey); }
}

export default router;

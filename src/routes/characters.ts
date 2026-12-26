import { Router } from "express";
import { asyncHandler } from "../lib/asyncHandler";
import { prisma } from "../lib/db";
import { getCurrentUserId } from "../lib/auth";
import { checkRateLimit } from "../lib/rateLimit";
import { draftCharacterWithFallback, listAvailableProviders } from "../lib/providers";
import { getCatalogVoice, isCatalogVoiceId, listVoiceCatalog } from "../lib/providers/tts";
import { MAX_LORE_CONTENT_LENGTH, MAX_LORE_ENTRIES_PER_CHARACTER, MAX_LORE_KEYWORDS_LENGTH, MAX_LORE_TITLE_LENGTH } from "../lib/lorebook";
import { userFacingError } from "../lib/userFacingErrors";


const router = Router();


const MAX_FIELD_LENGTH = 1200;
const MAX_BACKSTORY_LENGTH = 4000;
const MAX_IMPORT_BATCH = 50;

function clean(value: unknown, fallback = "") {
  if (typeof value !== "string") return fallback;
  return value.trim().slice(0, MAX_FIELD_LENGTH);
}

function cleanLongText(value: unknown, fallback = "") {
  if (typeof value !== "string") return fallback;
  return value.trim().slice(0, MAX_BACKSTORY_LENGTH);
}

type CharacterInput = {
  name: string;
  tagline: string;
  personality: string;
  backstory: string;
  greeting: string;
  avatarEmoji: string;
  accentColor: string;
  isExplicit: boolean;
  isPublic: boolean;
  roleplayNotes: string;
  avatarPrompt: string;
  scenePromptTemplate: string;
  examples: string;
  tags: string;
  voiceId: string | null;
  alternateGreetings?: string | null;
};

function parseVoiceIdInput(raw: unknown): { value?: string | null; error?: string } {
  if (raw === undefined) return { value: undefined };
  if (raw === null) return { value: null };
  if (typeof raw !== "string") {
    return { error: "voiceId must be a catalog voice id or null." };
  }
  const trimmed = raw.trim();
  if (!trimmed) return { value: null };
  if (!isCatalogVoiceId(trimmed)) {
    return { error: "That voice isn't available. Choose one from GET /api/characters/voices." };
  }
  return { value: trimmed };
}

const GROQ_VOICE_ALIASES: Record<string, string> = {
  autumn: "groq-autumn",
  diana: "groq-diana",
  hannah: "groq-hannah",
  austin: "groq-austin",
  daniel: "groq-daniel",
  troy: "groq-troy",
};

/** Short Groq voice name exposed to older clients for a Groq catalog voice. */
function voiceAliasFor(voiceId: unknown): string {
  if (typeof voiceId !== "string") return "";
  const catalog = getCatalogVoice(voiceId);
  return catalog && catalog.provider === "groq" ? catalog.providerVoiceId : "";
}

function withVoiceAlias<T extends Record<string, any>>(character: T): T & { voice: string } {
  return { ...character, voice: voiceAliasFor(character?.voiceId) };
}

/** Accepts the simpler editor's `voice` field: a Groq name, catalog id, or empty. */
function parseVoiceAliasInput(raw: unknown): { value?: string | null; error?: string } {
  if (raw === undefined) return { value: undefined };
  if (raw === null) return { value: null };
  if (typeof raw !== "string") {
    return { error: "voice must be a catalog voice id or Groq voice name, or null." };
  }
  const trimmed = raw.trim();
  if (!trimmed) return { value: null };
  const alias = GROQ_VOICE_ALIASES[trimmed.toLowerCase()];
  if (alias) return { value: alias };
  if (isCatalogVoiceId(trimmed)) return { value: trimmed };
  return { error: "That voice isn't available. Choose one from GET /api/characters/voices." };
}

const MAX_PROMPT_FIELD_LENGTH = 2000;

function cleanPrompt(value: unknown, fallback = "") {
  if (typeof value !== "string") return fallback;
  return value.trim().slice(0, MAX_PROMPT_FIELD_LENGTH);
}

function parseExamples(value: unknown): string {
  let parsed: unknown;
  if (Array.isArray(value)) {
    parsed = value;
  } else if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return "[]";
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return "[]";
    }
  } else {
    return "[]";
  }
  if (!Array.isArray(parsed)) return "[]";
  const sanitized = parsed.slice(0, 10).map((turn: any) => ({
    user: typeof turn?.user === "string" ? turn.user.slice(0, 500) : "",
    character: typeof turn?.character === "string" ? turn.character.slice(0, 500) : "",
  })).filter((turn: any) => turn.user || turn.character);
  while (JSON.stringify(sanitized).length > 8000) sanitized.pop();
  return JSON.stringify(sanitized);
}

function parseTags(value: unknown): string {
  if (Array.isArray(value)) {
    const sanitized = value
      .filter((t: unknown): t is string => typeof t === "string")
      .map((t) => t.trim().slice(0, 30))
      .filter(Boolean)
      .slice(0, 10);
    return JSON.stringify(sanitized);
  }
  if (typeof value !== "string") return "[]";
  const trimmed = value.trim();
  if (!trimmed) return "[]";
  try {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      const sanitized = parsed.filter((t: any) => typeof t === "string").map((t: string) => t.trim().slice(0, 30)).filter(Boolean).slice(0, 10);
      return JSON.stringify(sanitized);
    }
  } catch {
    // fall through to comma-separated parsing
  }
  const sanitized = trimmed.split(",").map((t) => t.trim().slice(0, 30)).filter(Boolean).slice(0, 10);
  return JSON.stringify(sanitized);
}

function parseAlternateGreetings(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  let list: unknown;
  if (Array.isArray(value)) {
    list = value;
  } else if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    try {
      list = JSON.parse(trimmed);
    } catch {
      return null;
    }
  } else {
    return null;
  }
  if (!Array.isArray(list)) return null;
  const sanitized = list
    .filter((item): item is string => typeof item === "string")
    .map((s) => s.trim().slice(0, 2000))
    .filter(Boolean)
    .slice(0, 10);
  return sanitized.length > 0 ? JSON.stringify(sanitized) : null;
}

function parseImportedLoreEntries(raw: unknown): { title: string; keywords: string; content: string; alwaysActive: boolean; priority: number }[] {
  if (!Array.isArray(raw)) return [];
  const out: { title: string; keywords: string; content: string; alwaysActive: boolean; priority: number }[] = [];
  for (const item of raw.slice(0, MAX_LORE_ENTRIES_PER_CHARACTER)) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const content = typeof obj.content === "string" ? obj.content.trim().slice(0, MAX_LORE_CONTENT_LENGTH) : "";
    if (!content) continue;
    const title = (typeof obj.title === "string" && obj.title.trim() ? obj.title.trim() : "Lore entry").slice(0, MAX_LORE_TITLE_LENGTH);
    const rawKeywords = Array.isArray(obj.keywords)
      ? obj.keywords.filter((k): k is string => typeof k === "string").join(", ")
      : typeof obj.keywords === "string"
        ? obj.keywords
        : "";
    const keywords = rawKeywords.trim().slice(0, MAX_LORE_KEYWORDS_LENGTH);
    const alwaysActive = obj.alwaysActive === true || obj.constant === true;
    const priority = typeof obj.priority === "number" && Number.isFinite(obj.priority)
      ? Math.max(0, Math.min(100, Math.round(obj.priority)))
      : 10;
    out.push({ title, keywords, content, alwaysActive, priority });
  }
  return out;
}

function parseCharacterInput(body: unknown): { data?: CharacterInput; error?: string } {
  if (typeof body !== "object" || body === null) {
    return { error: "Each entry must be an object." };
  }
  const raw = body as Record<string, unknown>;
  const name = clean(raw.name).slice(0, 191);
  const tagline = clean(raw.tagline).slice(0, 191);
  const personality = cleanLongText(raw.personality);
  const backstory = cleanLongText(raw.backstory);
  const greeting = cleanLongText(raw.greeting);
  const avatarEmoji = clean(raw.avatarEmoji, "🌸").slice(0, 8) || "🌸";
  const accentColor = /^#[0-9a-fA-F]{6}$/.test(String(raw.accentColor ?? ""))
    ? String(raw.accentColor)
    : "#c9a227";
  const isExplicit = raw.isExplicit === true;
  // Explicit characters CAN be shared publicly — /discover already gates
  // them server-side behind ?nsfw=1, which the client only ever sends once
  // the person has explicitly turned on the 18+ toggle (see explore/page.tsx).
  // So a public+explicit character simply never appears to a viewer who
  // hasn't opted in, the same way a private character never appears to
  // anyone but its owner.
  const isPublic = raw.isPublic === true;
  const roleplayNotes = isExplicit ? clean(raw.roleplayNotes) : "";
  const avatarPrompt = cleanPrompt(raw.avatarPrompt);
  const scenePromptTemplate = cleanPrompt(raw.scenePromptTemplate);
  const examples = parseExamples(raw.examples);
  const tags = parseTags(raw.tags);
  const alternateGreetings = parseAlternateGreetings(raw.alternateGreetings);
  // Strict `voiceId` keeps its catalog-only contract; the short `voice` alias
  // is consulted only when `voiceId` is omitted.
  const parsedVoice = raw.voiceId !== undefined
    ? parseVoiceIdInput(raw.voiceId)
    : parseVoiceAliasInput(raw.voice);
  if (parsedVoice.error) {
    return { error: parsedVoice.error };
  }

  if (!name || !personality || !backstory || !greeting) {
    return { error: "Name, personality, backstory, and greeting are all required." };
  }

  return {
    data: {
      name,
      tagline,
      personality,
      backstory,
      greeting,
      avatarEmoji,
      accentColor,
      isExplicit,
      isPublic,
      roleplayNotes,
      avatarPrompt,
      scenePromptTemplate,
      examples,
      tags,
      voiceId: parsedVoice.value ?? null,
      ...(alternateGreetings !== undefined ? { alternateGreetings } : {}),
    },
  };
}

async function loadOwnedCharacter(id: string, userId: string) {
  const character = await prisma.character.findUnique({ where: { id } });
  if (!character || character.ownerId !== userId) return null;
  return character;
}

router.get("/", asyncHandler(async (req, res) => {
  const userId = await getCurrentUserId(req);
  if (!userId) return res.status(401).json({ error: "Not signed in." });

  const characters = await prisma.character.findMany({
    where: { ownerId: userId },
    orderBy: { createdAt: "desc" },
  });

  type LatestRow = { characterId: string; content: string; role: string; createdAt: Date };

  // One row per character: its single most recent message (if any), so the
  // dashboard can show a preview + "last active" time without an N+1 query
  // per card.
  const latest: LatestRow[] = await prisma.$queryRaw`
    SELECT m.\`characterId\`, m.content, m.role, m.\`createdAt\`
    FROM \`Message\` AS m
    WHERE m.\`userId\` = ${userId}
      AND NOT EXISTS (
        SELECT 1
        FROM \`Message\` AS newer
        WHERE newer.\`userId\` = m.\`userId\`
          AND newer.\`characterId\` = m.\`characterId\`
          AND (
            newer.\`createdAt\` > m.\`createdAt\`
            OR (newer.\`createdAt\` = m.\`createdAt\` AND newer.id > m.id)
          )
      )
  `;
  const latestByCharacter = new Map<string, LatestRow>(latest.map((m: LatestRow) => [m.characterId, m]));

  const enriched = characters.map((c: any) => {
    const last = latestByCharacter.get(c.id);
    return {
      ...c,
      lastMessagePreview: last?.content ?? null,
      lastMessageRole: last?.role ?? null,
      lastActivityAt: last?.createdAt ?? c.createdAt,
    };
  });

  // Most recently active conversation first; characters with no messages
  // yet fall back to their creation time, so brand-new ones still show up
  // near the top rather than sorting as if long-forgotten.
  enriched.sort(
    (a: { lastActivityAt: Date }, b: { lastActivityAt: Date }) =>
      new Date(b.lastActivityAt).getTime() - new Date(a.lastActivityAt).getTime()
  );

  return res.json({ characters: enriched.map(withVoiceAlias) });
}));

// Sharing to the public Discover gallery requires a verified email address —
// it's the one place in the app where a stranger's content reaches other
// users, so we want at least that much confidence in who published it.
async function enforceVerifiedForPublic(userId: string, isPublic: boolean): Promise<string | null> {
  if (!isPublic) return null;
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { emailVerified: true } });
  if (!user?.emailVerified) {
    return "Verify your email before sharing a character to Discover. Check your inbox, or resend the link from your account.";
  }
  return null;
}

router.post("/", asyncHandler(async (req, res) => {
  const userId = await getCurrentUserId(req);
  if (!userId) return res.status(401).json({ error: "Not signed in." });

  const parsed = parseCharacterInput(req.body ?? {});
  if (!parsed.data) {
    return res.status(400).json({ error: parsed.error });
  }

  const verifyError = await enforceVerifiedForPublic(userId, parsed.data.isPublic);
  if (verifyError) return res.status(403).json({ error: verifyError });

  const character = await prisma.character.create({
    data: { ownerId: userId, ...parsed.data },
  });

  return res.json({ character: withVoiceAlias(character) });
}));

// POST /api/characters/draft — turn a one-line idea into a full character
// draft (name/tagline/personality/backstory/greeting) for the user to review
// before creating. Uses the same free-tier provider chain as chat.
router.post("/draft", asyncHandler(async (req, res) => {
  const userId = await getCurrentUserId(req);
  if (!userId) return res.status(401).json({ error: "Not signed in." });

  const limit = checkRateLimit(`draft:${userId}`, 10, 60);
  if (limit.limited) {
    res.set("Retry-After", String(limit.retryAfterSeconds));
    return res.status(429).json({ error: "Too many draft requests. Please slow down a bit." });
  }

  const idea = typeof req.body?.idea === "string" ? req.body.idea.trim().slice(0, 300) : "";
  const allowExplicit = req.body?.allowExplicit === true;
  if (!idea) {
    return res.status(400).json({ error: "Describe your character idea in a sentence first." });
  }

  const available = await listAvailableProviders();
  if (available.length === 0) {
    return res.status(502).json({ error: userFacingError("draftUnavailable") });
  }

  try {
    const draft = await draftCharacterWithFallback(idea, allowExplicit);
    return res.json({ draft });
  } catch (err) {
    console.error(err);
    return res.status(502).json({ error: userFacingError("draftFailed") });
  }
}));

// POST /api/characters/import — bulk-create characters from a JSON array
router.post("/import", asyncHandler(async (req, res) => {
  const userId = await getCurrentUserId(req);
  if (!userId) return res.status(401).json({ error: "Not signed in." });

  const limit = checkRateLimit(`import:${userId}`, 5, 60);
  if (limit.limited) {
    res.set("Retry-After", String(limit.retryAfterSeconds));
    return res.status(429).json({ error: "Too many import requests. Please slow down a bit." });
  }

  const raw = req.body?.characters;
  if (!Array.isArray(raw) || raw.length === 0) {
    return res.status(400).json({ error: "Send a non-empty characters array." });
  }
  if (raw.length > MAX_IMPORT_BATCH) {
    return res.status(400).json({ error: `Import at most ${MAX_IMPORT_BATCH} characters at once.` });
  }

  // Same verified-email gate that POST / and PUT /:id enforce before a
  // character can reach the public Discover gallery. Checked once up front
  // (rather than per-item) since it depends only on the requesting user.
  // Bulk import intentionally never hard-fails the whole batch over this —
  // any entry requesting isPublic gets silently downgraded to private, and
  // the user is told so in the response instead of losing the rest of the
  // batch. Explicit characters are no longer excluded from this — they can
  // be public too, gated at read time by /discover's ?nsfw=1 param.
  const canPublish = !(await enforceVerifiedForPublic(userId, true));

  const created: Awaited<ReturnType<typeof prisma.character.create>>[] = [];
  const errors: { index: number; name: string; error: string }[] = [];
  let downgradedForVerification = 0;

  for (let i = 0; i < raw.length; i++) {
    const parsed = parseCharacterInput(raw[i]);
    if (!parsed.data) {
      errors.push({ index: i, name: clean((raw[i] as Record<string, unknown>)?.name), error: parsed.error ?? "Invalid entry." });
      continue;
    }
    if (parsed.data.isPublic && !canPublish) {
      parsed.data.isPublic = false;
      downgradedForVerification++;
    }
    const character = await prisma.character.create({
      data: { ownerId: userId, ...parsed.data },
    });
    const importedLore = parseImportedLoreEntries((raw[i] as Record<string, unknown>)?.loreEntries);
    const loreDelegate = (prisma as any).loreEntry;
    if (importedLore.length > 0 && loreDelegate && typeof loreDelegate.create === "function") {
      for (const entry of importedLore) {
        try {
          await loreDelegate.create({
            data: {
              characterId: character.id,
              userId,
              title: entry.title,
              keywords: entry.keywords,
              content: entry.content,
              alwaysActive: entry.alwaysActive,
              priority: entry.priority,
              enabled: true,
            },
          });
        } catch {
          // Non-fatal on partial mock doubles or duplicate constraints.
        }
      }
    }
    created.push(character);
  }

  return res.json({
    imported: created.length,
    characters: created.map(withVoiceAlias),
    errors,
    ...(downgradedForVerification > 0
      ? {
          notice: `${downgradedForVerification} character(s) were imported as private instead of public — verify your email to share to Discover.`,
        }
      : {}),
  });
}));

// GET /api/characters/discover — public gallery of characters shared by any
// user. Two separate galleries, not one filtered list: by default only
// non-explicit ("SFW") characters are returned; pass ?nsfw=1 to switch to
// the explicit gallery instead. This is the server-side half of the
// homepage's 18+ toggle — the client sends ?nsfw=1 only once the person has
// switched it on, so explicit content never reaches a browser that hasn't
// asked for it.
// NOTE: this must be registered before GET "/:id" below, or Express will
// treat "discover" as an :id and this route will never be reached.
router.get("/discover", asyncHandler(async (req, res) => {
  const userId = await getCurrentUserId(req);
  if (!userId) return res.status(401).json({ error: "Not signed in." });

  const includeExplicit = req.query.nsfw === "1" || req.query.nsfw === "true";

  // Two separate galleries, not layered: the 18+ toggle switches from SFW to
  // explicit rather than adding explicit on top of SFW.
  const explicitFilter = includeExplicit
    ? { isExplicit: true }
    : { isExplicit: false };

  const sort = typeof req.query.sort === "string" ? req.query.sort.trim().toLowerCase() : "";
  const dbOrderBy: any[] = sort === "popular"
    ? [{ likeCount: "desc" }, { chatCount: "desc" }, { createdAt: "desc" }, { id: "desc" }]
    : [{ createdAt: "desc" }, { id: "desc" }];

  const characters = await prisma.character.findMany({
    where: {
      isPublic: true,
      isHidden: false,
      ...explicitFilter,
    },
    orderBy: dbOrderBy,
    take: 100,
    // IMPORTANT: Discover is a cross-user/public surface. Never return a
    // full Character row here: it contains conversation memory, private
    // roleplay notes, and moderation/internal state. Keep this projection
    // explicit so adding a new private column to the Prisma model cannot
    // accidentally publish it later.
    select: {
      id: true,
      ownerId: true,
      name: true,
      tagline: true,
      avatarEmoji: true,
      avatarUrl: true,
      backgroundUrl: true,
      accentColor: true,
      personality: true,
      backstory: true,
      greeting: true,
      alternateGreetings: true,
      avatarPrompt: true,
      scenePromptTemplate: true,
      examples: true,
      tags: true,
      isExplicit: true,
      isPublic: true,
      likeCount: true,
      chatCount: true,
      voiceId: true,
      remixOfId: true,
      createdAt: true,
      owner: { select: { displayName: true } },
      // Real remix count — replaces the frontend's fabricated pseudoViews()
      // and is also the strongest available "this character is good" signal
      // in a template/remix product (more direct than raw message volume,
      // since messages happen on the *remix*, not the original).
      _count: { select: { remixes: true } },
    },
  });

  // Recent message activity per character, for trending. Because this product
  // is template/remix-based, chats happen on the *remix* rows, not the
  // original template. Walk the full remix tree (any depth) and aggregate
  // descendant messages back to their root template so trendScore reflects
  // actual template popularity. Queried separately since Message doesn't
  // roll up via `include` with a date filter.
  const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

  const rootMap = new Map<string, string>();
  const toVisit = [...characters.map((c) => c.id)];
  const visited = new Set<string>(characters.map((c) => c.id));
  for (const id of characters.map((c) => c.id)) {
    rootMap.set(id, id);
  }

  while (toVisit.length > 0) {
    const batch = toVisit.splice(0);
    const remixes = await prisma.character.findMany({
      where: { remixOfId: { in: batch } },
      select: { id: true, remixOfId: true },
    });
    for (const remix of remixes) {
      if (visited.has(remix.id)) continue;
      visited.add(remix.id);
      rootMap.set(remix.id, rootMap.get(remix.remixOfId!)!);
      toVisit.push(remix.id);
    }
  }

  const allIds = Array.from(visited);
  const recentActivity = await prisma.message.groupBy({
    by: ["characterId"],
    where: {
      characterId: { in: allIds },
      createdAt: { gte: sevenDaysAgo },
    },
    _count: { _all: true },
  });

  const templateMessageCounts = new Map<string, number>();
  for (const activity of recentActivity) {
    const rootId = rootMap.get(activity.characterId) ?? activity.characterId;
    templateMessageCounts.set(rootId, (templateMessageCounts.get(rootId) ?? 0) + activity._count._all);
  }

  const likedIds = new Set<string>();
  const likeDelegate = (prisma as any).characterLike;
  if (characters.length > 0 && likeDelegate && typeof likeDelegate.findMany === "function") {
    try {
      const likes = await likeDelegate.findMany({
        where: { userId, characterId: { in: characters.map((c) => c.id) } },
        select: { characterId: true },
      });
      if (Array.isArray(likes)) {
        for (const l of likes) {
          if (typeof l?.characterId === "string") likedIds.add(l.characterId);
        }
      }
    } catch {
      // Non-fatal if like lookup is unavailable on test doubles.
    }
  }

  const now = Date.now();
  const withStats = characters.map((c) => {
    const remixCount = c._count.remixes;
    const likeCount = typeof (c as any).likeCount === "number" ? (c as any).likeCount : 0;
    const chatCount = typeof (c as any).chatCount === "number" ? (c as any).chatCount : 0;
    const recentMessages = templateMessageCounts.get(c.id) ?? 0;
    const ageDays = (now - c.createdAt.getTime()) / (24 * 60 * 60 * 1000);
    const trendScore = recentMessages * 3 + remixCount * 10 + likeCount * 5 + chatCount * 2 - Math.min(ageDays, 30) * 0.5;
    const { _count, ...rest } = c;
    return withVoiceAlias({
      ...rest,
      likeCount,
      chatCount,
      likedByMe: likedIds.has(c.id),
      remixCount,
      trendScore,
    });
  });

  if (sort === "trending") {
    withStats.sort((a, b) => b.trendScore - a.trendScore);
  } else if (sort === "popular") {
    withStats.sort((a, b) => (b.likeCount * 3 + b.chatCount + b.remixCount * 4) - (a.likeCount * 3 + a.chatCount + a.remixCount * 4));
  } else if (sort === "remixes") {
    withStats.sort((a, b) => b.remixCount - a.remixCount);
  }

  return res.json({ characters: withStats });
}));

// GET /api/characters/voices — server-owned catalog of TTS voices accepted by
// character create/update. Must stay before GET "/:id".
router.get("/voices", asyncHandler(async (req, res) => {
  const userId = await getCurrentUserId(req);
  if (!userId) return res.status(401).json({ error: "Not signed in." });
  return res.json({ voices: listVoiceCatalog() });
}));

router.get("/:id", asyncHandler(async (req, res) => {
  const userId = await getCurrentUserId(req);
  if (!userId) return res.status(401).json({ error: "Not signed in." });

  const owned = await loadOwnedCharacter(req.params.id, userId);
  if (owned) {
    let likedByMe = false;
    const likeDelegate = (prisma as any).characterLike;
    if (likeDelegate && typeof likeDelegate.findUnique === "function") {
      try {
        const existingLike = await likeDelegate.findUnique({
          where: { characterId_userId: { characterId: owned.id, userId } },
        });
        likedByMe = Boolean(existingLike);
      } catch {
        // Non-fatal on partial test doubles.
      }
    }
    return res.json({
      character: withVoiceAlias({
        ...owned,
        likeCount: typeof (owned as any).likeCount === "number" ? (owned as any).likeCount : 0,
        chatCount: typeof (owned as any).chatCount === "number" ? (owned as any).chatCount : 0,
        likedByMe,
      }),
    });
  }

  // Public Discover detail pages (/characters/:id) also read characters owned
  // by other creators. Return only the safe public projection (never private
  // memory, roleplay notes, or moderation state).
  const publicChar = await prisma.character.findUnique({
    where: { id: req.params.id },
    select: {
      id: true,
      ownerId: true,
      name: true,
      tagline: true,
      avatarEmoji: true,
      avatarUrl: true,
      backgroundUrl: true,
      accentColor: true,
      personality: true,
      backstory: true,
      greeting: true,
      alternateGreetings: true,
      avatarPrompt: true,
      scenePromptTemplate: true,
      examples: true,
      tags: true,
      isExplicit: true,
      isPublic: true,
      isHidden: true,
      likeCount: true,
      chatCount: true,
      voiceId: true,
      remixOfId: true,
      createdAt: true,
      owner: { select: { displayName: true } },
      _count: { select: { remixes: true } },
    },
  });
  if (!publicChar || !publicChar.isPublic || publicChar.isHidden) {
    return res.status(404).json({ error: "Character not found." });
  }
  let likedByMe = false;
  const likeDelegate = (prisma as any).characterLike;
  if (likeDelegate && typeof likeDelegate.findUnique === "function") {
    try {
      const existingLike = await likeDelegate.findUnique({
        where: { characterId_userId: { characterId: publicChar.id, userId } },
      });
      likedByMe = Boolean(existingLike);
    } catch {
      // Non-fatal on partial test doubles.
    }
  }
  const { _count, isHidden: _ignoredHidden, ...rest } = publicChar;
  return res.json({
    character: withVoiceAlias({
      ...rest,
      likeCount: typeof (publicChar as any).likeCount === "number" ? (publicChar as any).likeCount : 0,
      chatCount: typeof (publicChar as any).chatCount === "number" ? (publicChar as any).chatCount : 0,
      likedByMe,
      remixCount: _count?.remixes ?? 0,
    }),
  });
}));

router.put("/:id", asyncHandler(async (req, res) => {
  const userId = await getCurrentUserId(req);
  if (!userId) return res.status(401).json({ error: "Not signed in." });

  const existing = await loadOwnedCharacter(req.params.id, userId);
  if (!existing) return res.status(404).json({ error: "Character not found." });

  const body = req.body ?? {};
  const name = clean(body.name, existing.name).slice(0, 191);
  const tagline = clean(body.tagline, existing.tagline).slice(0, 191);
  const personality = cleanLongText(body.personality, existing.personality);
  const backstory = cleanLongText(body.backstory, existing.backstory);
  const greeting = cleanLongText(body.greeting, existing.greeting);
  const avatarEmoji = clean(body.avatarEmoji, existing.avatarEmoji).slice(0, 8) || existing.avatarEmoji;
  const accentColor = /^#[0-9a-fA-F]{6}$/.test(body.accentColor) ? body.accentColor : existing.accentColor;
  const isExplicit = typeof body.isExplicit === "boolean" ? body.isExplicit : existing.isExplicit;
  const requestedPublic = typeof body.isPublic === "boolean" ? body.isPublic : existing.isPublic;
  // Same as parseCharacterInput above — explicit no longer forces private,
  // /discover's ?nsfw=1 gate handles visibility instead.
  const isPublic = requestedPublic;
  const roleplayNotes = isExplicit
    ? clean(body.roleplayNotes, existing.roleplayNotes ?? "")
    : "";
  const avatarPrompt = cleanPrompt(body.avatarPrompt, existing.avatarPrompt ?? "");
  const scenePromptTemplate = cleanPrompt(body.scenePromptTemplate, existing.scenePromptTemplate ?? "");
  const examples = typeof body.examples === "string" || Array.isArray(body.examples) ? parseExamples(body.examples) : existing.examples;
  const tags = typeof body.tags === "string" || Array.isArray(body.tags) ? parseTags(body.tags) : existing.tags;
  const parsedAlternateGreetings = parseAlternateGreetings(body.alternateGreetings);
  let voiceId: string | null = existing.voiceId ?? null;
  if (body.voiceId !== undefined) {
    const parsedVoice = parseVoiceIdInput(body.voiceId);
    if (parsedVoice.error) {
      return res.status(400).json({ error: parsedVoice.error });
    }
    voiceId = parsedVoice.value ?? null;
  } else if (body.voice !== undefined) {
    const parsedVoice = parseVoiceAliasInput(body.voice);
    if (parsedVoice.error) {
      return res.status(400).json({ error: parsedVoice.error });
    }
    voiceId = parsedVoice.value ?? null;
  }

  if (!name || !personality || !backstory || !greeting) {
    return res.status(400).json({ error: "Name, personality, backstory, and greeting are all required." });
  }

  if (isPublic && !existing.isPublic) {
    const verifyError = await enforceVerifiedForPublic(userId, true);
    if (verifyError) return res.status(403).json({ error: verifyError });
  }

  const character = await prisma.character.update({
    where: { id: req.params.id },
    data: {
      name,
      tagline,
      personality,
      backstory,
      greeting,
      avatarEmoji,
      accentColor,
      isExplicit,
      isPublic,
      roleplayNotes,
      avatarPrompt,
      scenePromptTemplate,
      examples,
      tags,
      voiceId,
      ...(parsedAlternateGreetings !== undefined ? { alternateGreetings: parsedAlternateGreetings } : {}),
    },
  });

  return res.json({ character: withVoiceAlias(character) });
}));

router.delete("/:id", asyncHandler(async (req, res) => {
  const userId = await getCurrentUserId(req);
  if (!userId) return res.status(401).json({ error: "Not signed in." });

  const character = await loadOwnedCharacter(req.params.id, userId);
  if (!character) return res.status(404).json({ error: "Character not found." });

  await prisma.character.delete({ where: { id: req.params.id } });
  return res.json({ ok: true });
}));

// POST /api/characters/:id/remix — clone a public character into the
// requesting user's own collection so they can chat with and edit their own
// copy. The original stays untouched and owned by whoever shared it.
router.post("/:id/remix", asyncHandler(async (req, res) => {
  const userId = await getCurrentUserId(req);
  if (!userId) return res.status(401).json({ error: "Not signed in." });

  const source = await prisma.character.findUnique({ where: { id: req.params.id } });
  if (!source || !source.isPublic || source.isHidden) {
    return res.status(404).json({ error: "That character isn't available to remix." });
  }

  const character = await prisma.character.create({
    data: {
      ownerId: userId,
      name: source.name,
      tagline: source.tagline,
      personality: source.personality,
      backstory: source.backstory,
      greeting: source.greeting,
      ...((source as any).alternateGreetings ? { alternateGreetings: (source as any).alternateGreetings } : {}),
      avatarEmoji: source.avatarEmoji,
      avatarUrl: source.avatarUrl,
      backgroundUrl: source.backgroundUrl,
      accentColor: source.accentColor,
      isExplicit: source.isExplicit,
      avatarPrompt: source.avatarPrompt,
      scenePromptTemplate: source.scenePromptTemplate,
      examples: source.examples,
      tags: source.tags,
      voiceId: isCatalogVoiceId(source.voiceId) ? source.voiceId : null,
      isPublic: false, // the remix starts private; the user can choose to share their own copy later
      remixOfId: source.id, // lineage only — this row is otherwise a fully independent copy
    },
  });

  // Also clone the creator's character-wide enabled Lorebook entries so
  // remixed Discover characters keep their full World Info out of the box.
  const loreDelegate = (prisma as any).loreEntry;
  if (loreDelegate && typeof loreDelegate.findMany === "function") {
    try {
      const sourceLore = await loreDelegate.findMany({
        where: { characterId: source.id, userId: source.ownerId, conversationId: null, enabled: true },
        orderBy: [{ priority: "desc" }, { createdAt: "asc" }],
      });
      if (Array.isArray(sourceLore) && sourceLore.length > 0) {
        const rows = sourceLore.slice(0, MAX_LORE_ENTRIES_PER_CHARACTER).map((entry: any) => ({
          characterId: character.id,
          userId,
          conversationId: null,
          title: entry.title,
          keywords: entry.keywords,
          content: entry.content,
          enabled: true,
          alwaysActive: entry.alwaysActive === true,
          priority: entry.priority ?? 10,
        }));
        if (typeof loreDelegate.createMany === "function") {
          await loreDelegate.createMany({ data: rows });
        } else if (typeof loreDelegate.create === "function") {
          for (const data of rows) {
            await loreDelegate.create({ data });
          }
        }
      }
    } catch {
      // Non-fatal on mock test doubles or partial setups.
    }
  }

  return res.json({ character: withVoiceAlias(character) });
}));

// POST /api/characters/:id/like — toggle a like on a public (or owned) character.
router.post("/:id/like", asyncHandler(async (req, res) => {
  const userId = await getCurrentUserId(req);
  if (!userId) return res.status(401).json({ error: "Not signed in." });

  const limit = checkRateLimit(`like:${userId}`, 60, 60);
  if (limit.limited) {
    res.set("Retry-After", String(limit.retryAfterSeconds));
    return res.status(429).json({ error: "Slow down a bit before liking more characters." });
  }

  const target = await prisma.character.findUnique({ where: { id: req.params.id } });
  if (!target || ((!target.isPublic || target.isHidden) && target.ownerId !== userId)) {
    return res.status(404).json({ error: "Character not found." });
  }
  const likeDelegate = (prisma as any).characterLike;
  if (!likeDelegate || typeof likeDelegate.findUnique !== "function") {
    return res.status(503).json({ error: "Likes aren't available right now." });
  }

  const result = await prisma.$transaction(async tx => {
    const likes = (tx as any).characterLike;
    const existing = await likes.findUnique({
      where: { characterId_userId: { characterId: target.id, userId } },
    });
    if (existing) {
      await likes.delete({ where: { id: existing.id } });
      const count = typeof likes.count === "function"
        ? await likes.count({ where: { characterId: target.id } })
        : Math.max(0, ((target as any).likeCount ?? 1) - 1);
      await tx.character.update({ where: { id: target.id }, data: { likeCount: count } });
      return { liked: false, likeCount: count };
    }
    try {
      await likes.create({ data: { characterId: target.id, userId } });
    } catch (err: any) {
      // Handle rapid concurrent double-click race gracefully.
      if (err?.code !== "P2002") throw err;
    }
    const count = typeof likes.count === "function"
      ? await likes.count({ where: { characterId: target.id } })
      : ((target as any).likeCount ?? 0) + 1;
    await tx.character.update({ where: { id: target.id }, data: { likeCount: count } });
    return { liked: true, likeCount: count };
  });

  return res.json(result);
}));

export default router;

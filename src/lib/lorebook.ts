/**
 * Deterministic, zero-cost Keyword-Triggered World Info / Lorebook engine.
 *
 * Scans the latest conversation turns and optional scene directive against a
 * character's (or story's) enabled lore entries. Only entries whose trigger
 * keywords match the recent context — or entries marked `alwaysActive` — are
 * injected into the prompt, ordered by priority and capped by a strict budget
 * so large world books never bloat token usage.
 */

export type LoreEntryRecord = {
  id: string;
  title: string;
  keywords: string;
  content: string;
  enabled: boolean;
  alwaysActive: boolean;
  priority: number;
  conversationId?: string | null;
};

export const MAX_LORE_ENTRIES_PER_CHARACTER = 100;
export const MAX_LORE_TITLE_LENGTH = 120;
export const MAX_LORE_KEYWORDS_LENGTH = 500;
export const MAX_LORE_CONTENT_LENGTH = 2000;
const DEFAULT_MAX_MATCHED_ENTRIES = 6;
const DEFAULT_MAX_LORE_CHARS = 2400;

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function parseLoreKeywords(raw: string): string[] {
  return (raw || "")
    .split(/[,\n;|]+/)
    .map((k) => k.trim())
    .filter((k) => k.length >= 2)
    .slice(0, 30);
}

function keywordMatchesText(keyword: string, haystack: string): boolean {
  const clean = keyword.trim();
  if (clean.length < 2 || !haystack) return false;
  // Multi-word phrases or non-ASCII (Devanagari/CJK/etc.) match case-insensitively
  // with Unicode letter boundaries where applicable.
  const escaped = escapeRegex(clean);
  if (/^[\p{L}\p{N}_-]+$/u.test(clean)) {
    const re = new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, "iu");
    return re.test(haystack);
  }
  return haystack.toLowerCase().includes(clean.toLowerCase());
}

/**
 * Selects up to `maxEntries` / `maxChars` of relevant lore entries for the
 * current turn. Always-active entries are evaluated first, then keyword hits,
 * tie-broken by descending `priority` (higher number = injected first).
 */
export function selectActiveLoreEntries(
  entries: LoreEntryRecord[],
  recentMessages: { role: string; content: string }[],
  sceneDirective = "",
  opts: { scanDepth?: number; maxEntries?: number; maxChars?: number } = {}
): LoreEntryRecord[] {
  const enabled = (entries || []).filter((e) => e && e.enabled && e.content?.trim());
  if (enabled.length === 0) return [];

  const scanDepth = Math.max(1, Math.min(10, opts.scanDepth ?? 4));
  const maxEntries = Math.max(1, Math.min(12, opts.maxEntries ?? DEFAULT_MAX_MATCHED_ENTRIES));
  const maxChars = Math.max(300, opts.maxChars ?? DEFAULT_MAX_LORE_CHARS);

  const haystack = [
    ...recentMessages.slice(-scanDepth).map((m) => m.content || ""),
    sceneDirective || "",
  ]
    .filter(Boolean)
    .join("\n");

  const scored: { entry: LoreEntryRecord; rank: number }[] = [];
  for (const entry of enabled) {
    if (entry.alwaysActive) {
      scored.push({ entry, rank: 2 });
      continue;
    }
    const keywords = parseLoreKeywords(entry.keywords);
    if (keywords.length === 0) continue;
    if (keywords.some((kw) => keywordMatchesText(kw, haystack))) {
      scored.push({ entry, rank: 1 });
    }
  }

  scored.sort((a, b) => {
    if (b.entry.priority !== a.entry.priority) return b.entry.priority - a.entry.priority;
    if (b.rank !== a.rank) return b.rank - a.rank;
    return a.entry.title.localeCompare(b.entry.title);
  });

  const selected: LoreEntryRecord[] = [];
  let usedChars = 0;
  for (const { entry } of scored) {
    if (selected.length >= maxEntries) break;
    const chunk = `${entry.title}: ${entry.content.trim()}`;
    if (selected.length > 0 && usedChars + chunk.length > maxChars) continue;
    selected.push(entry);
    usedChars += chunk.length;
  }
  return selected;
}

/** Formats active lore entries as a compact quoted-data prompt block. */
export function buildLorebookBlock(entries: LoreEntryRecord[] | null | undefined): string {
  if (!entries || entries.length === 0) return "";
  const lines = entries
    .map((e) => ({
      title: (e.title || "Lore").trim().slice(0, MAX_LORE_TITLE_LENGTH),
      fact: (e.content || "").trim().slice(0, 600),
    }))
    .filter((e) => e.fact);
  if (lines.length === 0) return "";
  return `WORLD INFO / LOREBOOK (triggered fictional canon for this scene — apply naturally without reciting verbatim):\n${lines.map((l) => `- ${JSON.stringify(l.title)}: ${JSON.stringify(l.fact)}`).join("\n")}\n`;
}

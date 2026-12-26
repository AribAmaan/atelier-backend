import { classifyUserBeat, type UserBeat } from "./turnDirector";
import { detectStimulus } from "../stimulus";
import { flagEnabled } from "../roleplayFlags";
import { LENGTH_MARKER } from "./recencyAnchor";

const DEVANAGARI_OR_INDIC = /[\u0900-\u0DFF]/;
const OTHER_HIGH_TOKEN_SCRIPT = /[\u0370-\u05FF\u0600-\u06FF\u0E00-\u0E7F\u3040-\u30FF\u3400-\u9FFF\uAC00-\uD7AF]/;
const EXPLICIT_HINDI_REQUEST = /\b(?:in\s+hindi|hindi\s+m(?:e|ei|ai)n|devanagari|shuddh\s+hindi)\b/i;
const HINGLISH_STRONG_TOKENS = new Set([
  "hai", "hain", "nahi", "nahin", "kya", "kyun", "kyon", "mujhe", "tumhe", "tum", "tera", "teri", "tere",
  "mera", "meri", "mere", "aap", "aapko", "yaar", "theek", "thik", "accha", "achha", "batao", "bata",
  "chalo", "bolo", "pyaar", "pyar", "kaise", "kaisa", "kahan", "kab", "abhi", "haan", "hoon", "hun",
  "tujhe", "usko", "uska", "uski", "isko", "iski", "kuch", "koi", "bahut", "bohot", "thoda", "zara",
  "suno", "dekho", "jao", "aao", "karna", "karo", "raha", "rahi", "rahe", "phir", "kyunki", "lekin",
  "magar", "wala", "wali", "wale", "apna", "apni", "apne", "sach", "jhooth", "dil", "jaan", "khushi",
  "dukhi", "gussa", "pareshan", "paani", "khana", "ghar", "naam", "yaad", "bhool", "samajh", "ruko",
  "jaldi", "dheere", "bilkul", "shayad", "pakka", "zaroor", "matlab", "waise", "warna", "dobara", "dubara",
]);

/**
 * BPE tokenizers spend roughly 3-5x as many tokens per word on Devanagari /
 * Indic scripts (and ~2.5x on other non-Latin scripts, ~1.5x on romanized
 * Hinglish) as on English. Scale token budgets — never the word ceiling — so
 * Hindi/multilingual replies and summaries finish naturally instead of hitting
 * max_tokens mid-sentence.
 */
export function scriptTokenMultiplier(text: string): number {
  const sample = (text || "").trim();
  if (!sample) return 1;
  if (DEVANAGARI_OR_INDIC.test(sample)) return 3;
  if (OTHER_HIGH_TOKEN_SCRIPT.test(sample)) return 2.5;
  if (EXPLICIT_HINDI_REQUEST.test(sample)) return 2.5;
  const words = sample.toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? [];
  let strong = 0;
  for (const w of words) {
    if (HINGLISH_STRONG_TOKENS.has(w)) {
      strong++;
      if (strong >= 2) return 1.5;
    }
  }
  if (strong >= 1 && words.length <= 4) return 1.5;
  return 1;
}

/**
 * Reply length and quality are engine properties first and user-message
 * properties only at the margin. The tier's CEILING, token budget and quality
 * never move: a greeting, long narration, an action-only turn, or a request to
 * be "short"/"detailed" cannot inflate or downgrade the selected tier.
 *
 * Adaptive rhythm is ON by default (see roleplayFlags.ts): when the user's
 * turn is a brief, light beat (a greeting, acknowledgement, banter), the reply
 * aims to be genuinely short — a line or two, not a padded paragraph. Weighty
 * or ordinary turns keep the tier's full range, and the hard ceiling never
 * changes.
 */
export type ReplyLengthPreference = "short" | "balanced" | "detailed";

export function parseReplyLengthPreference(raw: unknown): ReplyLengthPreference {
  if (raw === "short" || raw === "detailed" || raw === "balanced") return raw;
  return "balanced";
}

export function replyProfile(intelligence: number, lengthPref: ReplyLengthPreference = "balanced") {
  // Manual (no engine selected) mode runs at intelligence 5.
  if (intelligence <= 5) {
    if (lengthPref === "short") {
      return { name: "Balanced", purpose: "natural conversation", ordinaryWords: 35, minWords: 25, maxWords: 45, tokens: 120, detailedTokens: 120 };
    }
    if (lengthPref === "detailed") {
      return { name: "Balanced", purpose: "natural conversation", ordinaryWords: 115, minWords: 95, maxWords: 140, tokens: 288, detailedTokens: 288 };
    }
    return {
      name: "Balanced",
      purpose: "natural conversation",
      ordinaryWords: 50,
      minWords: 40,
      maxWords: 60,
      tokens: 144,
      detailedTokens: 144,
    };
  }
  // Strawberry (free engine).
  if (intelligence <= 7) {
    if (lengthPref === "short") {
      return { name: "Strawberry", purpose: "attentive conversation with a relevant reaction", ordinaryWords: 40, minWords: 30, maxWords: 50, tokens: 120, detailedTokens: 120 };
    }
    if (lengthPref === "detailed") {
      return { name: "Strawberry", purpose: "attentive conversation with a relevant reaction", ordinaryWords: 135, minWords: 110, maxWords: 165, tokens: 336, detailedTokens: 336 };
    }
    return {
      name: "Strawberry",
      purpose: "attentive conversation with a relevant reaction",
      ordinaryWords: 60,
      minWords: 50,
      maxWords: 70,
      // 104 tokens was too close to the 70-word ceiling for punctuation-heavy
      // roleplay text and could end with finish_reason=length mid-sentence.
      tokens: 144,
      detailedTokens: 144,
    };
  }
  // Choco Hazelnut (premium engine). Keeps Hazelnut's envelope by default,
  // and lets players explicitly pick Short (snappy) or Detailed (Novella).
  if (lengthPref === "short") {
    return {
      name: "Choco Hazelnut",
      purpose: "grounded presence, emotional follow-through, precise voice, subtext, continuity and initiative",
      ordinaryWords: 70,
      minWords: 55,
      maxWords: 85,
      tokens: 192,
      detailedTokens: 192,
    };
  }
  if (lengthPref === "detailed") {
    return {
      name: "Choco Hazelnut",
      purpose: "grounded presence, emotional follow-through, precise voice, subtext, continuity and initiative",
      ordinaryWords: 235,
      minWords: 190,
      maxWords: 280,
      tokens: 512,
      detailedTokens: 512,
    };
  }
  return {
    name: "Choco Hazelnut",
    purpose: "grounded presence, emotional follow-through, precise voice, subtext, continuity and initiative",
    ordinaryWords: 120,
    minWords: 105,
    maxWords: 130,
    tokens: 256,
    detailedTokens: 256,
  };
}

/**
 * True when `prefix` stops right after an interrupted dialogue quote ending in
 * a dash (`"I ain't mad, but — "` or `"Now you — " She tilts her head.`) with
 * no closing continuation quote yet in the same paragraph. Stopping at the
 * short narration beat inside a split quote leaves a broken mid-sentence
 * cutoff when the word ceiling drops the continuation.
 */
export function endsAfterInterruptedDialogue(prefix: string): boolean {
  if (!prefix) return false;
  const lastNl = prefix.lastIndexOf("\n");
  const para = lastNl >= 0 ? prefix.slice(lastNl + 1) : prefix;
  if (!para.includes('"') && !para.includes("\u201d")) return false;

  // Walk balanced quotes in this paragraph to find the last closed quote.
  let inStraight = false;
  let lastClose = -1;
  for (let i = 0; i < para.length; i++) {
    const ch = para[i];
    if (ch === "\\") { i++; continue; }
    if (ch === '"') {
      if (inStraight) {
        inStraight = false;
        lastClose = i;
      } else {
        inStraight = true;
      }
    } else if (ch === "\u201d") {
      lastClose = i;
    }
  }
  if (lastClose < 0) return false;

  // Only treat as an interrupted-dialogue beat if the trailing narration after
  // the closing quote is a beat inside the same paragraph (not a long standalone
  // passage) and the quote itself ended on an interruption dash.
  const tailAfterQuote = para.slice(lastClose + 1);
  if (tailAfterQuote.length > 260) return false;
  const beforeClose = para.slice(0, lastClose).replace(/[\s*]+$/g, "");
  return /(?:—|–|--|\s-)$/.test(beforeClose);
}

/** Sentence boundaries shared by streaming and final word-cap reconciliation. */
export function replySentenceEnds(text: string, final = false): number[] {
  const ends: number[] = [];
  const pattern = /[.!?。！？।॥]+["'”’)*_\]]*(?=\s|$)/gu;
  for (const match of text.matchAll(pattern)) {
    let end = (match.index ?? 0) + match[0].length;
    // A punctuation-only chunk may still be followed by a quote, a decimal
    // digit, or another part of the same word. Wait for the next separator.
    if (!final && end === text.length) continue;
    let prefix = text.slice(0, end);
    if (/\b(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St)\.$/i.test(prefix) || /\b[A-Z]\.$/.test(prefix)) continue;

    // Some models emit a stray space between terminal punctuation and a closing
    // quote (e.g. `"Shoot, babe. "`). If the only open delimiter is that exact
    // closing quote right after horizontal whitespace, consume it as part of
    // this sentence boundary so the sentence is still recognized cleanly.
    let closers = formatClosers(prefix);
    if (closers === '"' || closers === "\u201d") {
      const rest = text.slice(end);
      const spacedClose = rest.match(/^[ \t]+(["\u201d])[)*_\]]*(?=\s|$)/);
      if (spacedClose && spacedClose[1] === closers) {
        end += spacedClose[0].length;
        if (!final && end === text.length) continue;
        prefix = text.slice(0, end);
        closers = formatClosers(prefix);
      }
    }

    if (!closers && !endsAfterInterruptedDialogue(prefix)) ends.push(end);
  }
  return ends;
}

/** Only close paired reply formatting, never rewrite its content. */
function formatClosers(text: string): string {
  const stack: string[] = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\\") { i++; continue; }
    if (ch === "*" || ch === '"') {
      if (stack[stack.length - 1] === ch) stack.pop(); else stack.push(ch);
    } else if (ch === "“") stack.push("”");
    else if (ch === "”" && stack[stack.length - 1] === ch) stack.pop();
  }
  return stack.reverse().join("");
}

/** Prefer a complete sentence inside the hard tier ceiling. */
export function clampReplyToWordCeiling(text: string, maxWords: number, minWords = 0): string {
  const clean = text.trim();
  if (!clean || maxWords <= 0) return clean;

  const words = [...clean.matchAll(/\S+/g)];
  // Preserve the provider text byte-for-byte when it is already inside the
  // ceiling. This matters while streaming: trimming harmless trailing space
  // here can make a later continuation emit an extra separator.
  if (words.length <= maxWords) return text;

  const hard = words[maxWords - 1];
  const hardEnd = (hard.index ?? 0) + hard[0].length;
  const prefix = clean.slice(0, hardEnd);

  // Avoid collapsing a premium reply too far below its own soft minimum merely
  // because an early sentence happens to end well before the tier ceiling.
  const floorWord = Math.min(maxWords - 1, Math.max(0, Math.min(minWords, maxWords) - 1));
  const floor = words[floorWord];
  const floorEnd = floor ? (floor.index ?? 0) + floor[0].length : Math.floor(hardEnd * 0.7);

  let boundary = -1;
  let lastCompleteBoundary = -1;
  for (const end of replySentenceEnds(prefix, true)) {
    lastCompleteBoundary = end;
    if (end >= floorEnd) boundary = end;
  }
  if (boundary > 0) return prefix.slice(0, boundary).trim();

  // Completeness beats mechanically hitting the soft minimum.
  if (lastCompleteBoundary > 0) return prefix.slice(0, lastCompleteBoundary).trim();

  // Last resort for one extremely long unpunctuated sentence: stay inside
  // the hard ceiling and close any open formatting without fabricating a fake
  // full stop mid-sentence.
  const clipped = prefix.replace(/[\s,;:—–-]+$/g, "").trim();
  const closed = formatClosers(clipped);
  return clipped + closed;
}

/** Rapid-beat sizing. A light greeting gets a genuinely short reply. */
const RAPID_MIN_WORDS = 6;
export function rapidSizing(intelligence: number): { minWords: number; targetWords: number } {
  return {
    minWords: RAPID_MIN_WORDS,
    targetWords: intelligence <= 5 ? 12 : intelligence <= 7 ? 14 : 18,
  };
}

/** The default-on adaptive rhythm flag (see roleplayFlags.ts). */
export function adaptiveRhythmEnabled(): boolean {
  return flagEnabled("adaptiveRhythm");
}

export function buildReplyGuidance(
  intelligence: number,
  beat: UserBeat = "normal",
  adaptive: boolean = adaptiveRhythmEnabled(),
  lengthPref: ReplyLengthPreference = "balanced"
): string {
  const p = replyProfile(intelligence, lengthPref);
  const rapid = beat === "rapid" && adaptive && lengthPref !== "detailed";
  const rapidSize = rapidSizing(intelligence);
  const aim = rapid ? rapidSize.targetWords : p.ordinaryWords;
  const floor = rapid ? rapidSize.minWords : p.minWords;

  let size: string;
  if (rapid) {
    size = `The user's turn is brief. If light (a greeting, acknowledgement, banter), keep the reply genuinely short — about ${aim} words (${floor}–${Math.max(aim + 8, 28)} words), a line or two, never a padded paragraph. If it carries feeling, news or a decision, use the fuller ${p.minWords}–${p.maxWords} range.`;
  } else if (adaptive) {
    size = `Aim for around ${aim} words, usually ${floor}–${p.maxWords}; let the moment set the length and keep a light or one-line turn natural rather than padded.`;
  } else {
    size = `Aim for around ${aim} words, normally ${floor}–${p.maxWords} words. Even a greeting or a one-line message gets at least ${floor} words: spend them on one or two fuller passages (a developed action with concrete physical detail, plus a short line of the character's own), never on several short beats, repeated reassurance, or guesses about how the user feels.`;
  }
  return `TIER-LOCKED REPLY ENVELOPE — ${p.name}: ${p.purpose}. ${size} ${p.maxWords} is the hard ceiling regardless of message length or format. The engine's quality does not drop for a brief, long, narration-only or action-only turn. One coherent beat at this tier's depth; every sentence adds a response, choice, consequence or detail. Do not pad with repeated emotions, gestures, recaps, or automatic questions. Wrap up before the ceiling; finish the current sentence instead of opening a thread. Do not imitate earlier reply lengths.`;
}

/**
 * One short line placed as its own system message right before the final
 * message. The full envelope lives at the top of the system prompt; restating
 * the size at the point of generation keeps the FIRST pass natural without a
 * hidden second call.
 */
export function buildLengthReminder(
  minWords: number,
  targetWords: number,
  maxWords: number,
  opts: { brief?: boolean; adaptive?: boolean } = {}
): string {
  const adaptive = opts.adaptive ?? adaptiveRhythmEnabled();
  if (adaptive && opts.brief) {
    return `${LENGTH_MARKER} (apply silently): keep this brief turn short and natural — roughly ${minWords}–${maxWords} words, aiming for about ${targetWords}; a light greeting or acknowledgement is a line or two, never padded. Use third-person *action* beats and "quoted" dialogue. Finish your last sentence before ${maxWords}.`;
  }
  if (adaptive) {
    return `${LENGTH_MARKER} (apply silently): write ${minWords}–${maxWords} words, aiming for about ${targetWords} across 2–3 distinct paragraphs separated by blank lines; put third-person actions in *asterisks* (she/he/they, never I/my outside quotes) and spoken lines in "quotes". Fully play out the reaction, physical sensation, and spoken follow-through. Do not stop short of ${minWords} words; finish your last sentence before ${maxWords}.`;
  }
  return `${LENGTH_MARKER} (apply silently): write ${minWords}–${maxWords} words, aiming for about ${targetWords} across 2–3 distinct paragraphs separated by blank lines; put third-person actions in *asterisks* (she/he/they, never I/my outside quotes) and spoken lines in "quotes", even if the user's message is a greeting or one line. Do not stop short of ${minWords}; finish your last sentence before ${maxWords}.`;
}

/**
 * Ceiling and token budget are input-invariant. Only the floor/aim relax, and
 * only for a quick user beat (see the header comment). A scene steer from the
 * quick-action chips always gets the normal envelope.
 */
export function planReply(
  intelligence: number,
  latestUserText: string,
  sceneDirective = "",
  opts: { adaptiveRhythm?: boolean; recentText?: string; characterName?: string; replyLength?: ReplyLengthPreference } = {}
) {
  const lengthPref = parseReplyLengthPreference(opts.replyLength);
  const p = replyProfile(intelligence, lengthPref);
  const rawBeat: UserBeat = sceneDirective.trim() ? "normal" : classifyUserBeat(latestUserText);
  // A direct physical action ("*i squeeze her ass*", "hey babe *slap her ass*")
  // or explicit "detailed" (Novella) mode is a real scene beat, never shrunk to 18 words.
  const beat: UserBeat = rawBeat === "rapid" && (lengthPref === "detailed" || detectStimulus(latestUserText, opts.characterName)) ? "normal" : rawBeat;
  const adaptive = opts.adaptiveRhythm ?? adaptiveRhythmEnabled();
  const rapid = beat === "rapid" && adaptive && lengthPref !== "detailed";
  const rapidSize = rapidSizing(intelligence);
  const minWords = rapid ? rapidSize.minWords : p.minWords;
  const targetWords = rapid ? rapidSize.targetWords : p.ordinaryWords;
  const scriptSample = [latestUserText, sceneDirective, opts.recentText ?? ""].filter(Boolean).join("\n");
  const tokenScale = scriptTokenMultiplier(scriptSample);
  const baseContinuation = lengthPref === "detailed" ? 256 : (p.name === "Strawberry" ? 128 : 160);
  return {
    mode: "tier" as const,
    beat,
    replyLength: lengthPref,
    maxTokens: Math.min(1400, Math.round(p.tokens * tokenScale)),
    continuationMaxTokens: Math.min(1024, Math.round(baseContinuation * tokenScale)),
    // Sentence-aware streaming uses the same boundaries as the final cap.
    preserveStreamedLength: false,
    targetWords,
    minWords,
    maxWords: p.maxWords,
    instruction: buildReplyGuidance(intelligence, beat, adaptive, lengthPref),
    lengthReminder: buildLengthReminder(minWords, targetWords, p.maxWords, { brief: rapid, adaptive }),
  };
}

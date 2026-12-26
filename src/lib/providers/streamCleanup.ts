import { endsAfterInterruptedDialogue, replyProfile, replySentenceEnds } from "./replyPolicy";
import { STOCK_CLOSERS, stripStockCloser, closeDanglingAsterisks } from "./replyPolish";

/**
 * Incremental, append-only version of the reply cleanup pipeline.
 *
 * The client renders streamed deltas as soon as they arrive and treats the
 * final text as authoritative. That contract only works if every transformation
 * happens BEFORE a character is emitted: nothing visible may be silently
 * removed or rewritten later. This cleaner therefore holds only the small
 * ambiguous prefixes that could still turn into removable content (a leaked
 * label/meta note, a repeated sentence, a stock hand-back, action markup that
 * may need restoring) and streams ordinary words immediately.
 */

type Next = (chunk: string) => void;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// ---------------------------------------------------------------------------
// Shared sentence/text helpers (kept byte-compatible with replyRepeat.ts)
// ---------------------------------------------------------------------------

function tokens(sentence: string): string[] {
  return sentence
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}\s]/gu, " ")
    .split(/\s+/)
    .filter(Boolean);
}

function overlapStats(a: string[], b: string[]): { jaccard: number; containment: number; prefix: number } {
  const sa = new Set(a), sb = new Set(b);
  let shared = 0;
  for (const w of sa) if (sb.has(w)) shared++;
  let prefix = 0;
  const maxPrefix = Math.min(a.length, b.length);
  while (prefix < maxPrefix && a[prefix] === b[prefix]) prefix++;
  return {
    jaccard: shared / (sa.size + sb.size - shared || 1),
    containment: shared / (Math.min(sa.size, sb.size) || 1),
    prefix,
  };
}

type PieceBase = { raw: string; key: string; tokens: string[] };

function makePiece(raw: string): PieceBase {
  const t = tokens(raw);
  return { raw, key: t.join(" "), tokens: t };
}

function splitPieces(text: string): PieceBase[] {
  const out: PieceBase[] = [];
  let start = 0;
  for (const end of replySentenceEnds(text, true)) {
    if (end <= start) continue;
    out.push(makePiece(text.slice(start, end)));
    start = end;
  }
  if (start < text.length) out.push(makePiece(text.slice(start)));
  return out;
}

type HistEntry = { key: string; tokens: string[]; min: number };

function sameTokens(a: string[], aKey: string, b: string[], bKey: string, min: number): boolean {
  if (a.length < min || b.length < min) return false;
  if (aKey === bKey) return true;
  const shortest = Math.min(a.length, b.length);
  if (shortest < 6) return false;
  const { jaccard: j, containment, prefix } = overlapStats(a, b);
  if (j >= 0.85) return true;
  if (shortest >= 10 && (prefix >= 7 || (containment >= 0.8 && j >= 0.62))) return true;
  return false;
}

function isTokenPrefix(prefix: string[], full: string[]): boolean {
  if (prefix.length > full.length) return false;
  for (let i = 0; i < prefix.length; i++) if (prefix[i] !== full[i]) return false;
  return true;
}

// ---------------------------------------------------------------------------
// Pre-stage: newline normalization, leading trim, leaked meta, OOC, AI notes
// ---------------------------------------------------------------------------

const AI_DISCLAIMER_OPENERS: string[] = (() => {
  const out = ["as an ai"];
  for (const im of ["i'm", "im"]) {
    for (const soft of ["", "just ", "only "]) {
      for (const article of ["a ", "an "]) {
        for (const noun of ["ai", "language model", "virtual assistant", "chatbot"]) {
          out.push(`${im} ${soft}${article}${noun}`);
        }
      }
    }
  }
  return out;
})();

function disclaimerStatus(text: string): "none" | "prefix" | "full" {
  const lower = text.toLowerCase();
  let prefix = false;
  for (const opener of AI_DISCLAIMER_OPENERS) {
    if (lower.startsWith(opener)) return "full";
    if (opener.startsWith(lower)) prefix = true;
  }
  return prefix ? "prefix" : "none";
}

const OOC_RE = /^\(\s*OOC:[^)]{0,300}\)$/i;
const AS_META_BODY_RE = /^\(\s*as\s+[^,)]{1,60},\s*[^)]{0,200}\)$/i;

function skipLeadingWs(text: string, from: number): number {
  let i = from;
  while (i < text.length && /\s/.test(text[i])) i++;
  return i;
}

class PreStage {
  private buf = "";
  private crHold = false;
  private started = false;
  private strippingLeadingWs = false;
  private hasOutput = false;
  private asTrailing: string | null = null;
  // Sentence-start detector for the narrow AI-disclaimer cleanup.
  private disclaimerPos = true;
  private sawPunct = false;
  private disclaimerDone = false;

  next: Next = () => {};

  push(chunk: string) {
    if (!chunk) return;
    let incoming = chunk;
    if (this.crHold) {
      if (incoming.startsWith("\n")) incoming = "\n" + incoming.slice(1);
      else incoming = "\r" + incoming;
      this.crHold = false;
    }
    if (incoming.endsWith("\r")) {
      this.crHold = true;
      incoming = incoming.slice(0, -1);
    }
    this.buf += incoming.replace(/\r\n/g, "\n");
    this.drain(false);
  }

  finish() {
    if (this.crHold) {
      this.buf += "\r";
      this.crHold = false;
    }
    this.drain(true);
  }

  private emitChar(ch: string) {
    this.hasOutput = true;
    this.next(ch);
    if (/\s/.test(ch)) {
      if (this.sawPunct) {
        this.disclaimerPos = true;
        this.sawPunct = false;
      }
      return;
    }
    this.disclaimerPos = false;
    if (ch === "." || ch === "!" || ch === "?") this.sawPunct = true;
    else this.sawPunct = false;
  }

  private emitNormal(text: string) {
    for (const ch of text) this.emitChar(ch);
  }

  private atDisclaimerPosition(): boolean {
    return !this.hasOutput || this.disclaimerPos;
  }

  private drain(final: boolean) {
    while (this.buf.length) {
      if (!this.started) {
        const trimmed = this.buf.replace(/^\s+/, "");
        if (!trimmed) {
          this.buf = "";
          if (final) break;
          return;
        }
        this.buf = trimmed;
        this.started = true;
      }

      if (this.strippingLeadingWs) {
        const stripped = this.buf.replace(/^\s+/, "");
        if (!stripped) {
          this.buf = "";
          if (final) this.strippingLeadingWs = false;
          return;
        }
        this.buf = stripped;
        this.strippingLeadingWs = false;
      }

      // Held trailing "(as ...)" candidate: decide only once non-whitespace
      // follows it (or the stream ends).
      if (this.asTrailing !== null) {
        const nonWs = this.buf.search(/\S/);
        if (nonWs < 0) {
          if (!final) return;
          // It was indeed trailing; the clean path drops it (and the trailing
          // whitespace is trimmed by the final stage).
          this.asTrailing = null;
          this.buf = "";
          break;
        }
        const held = this.asTrailing;
        this.asTrailing = null;
        this.emitNormal(held);
        // Continue with whitespace + following content in the buffer.
      }

      // Parentheses that might be a leading/trailing "(as ...)" tag or a
      // removable "(OOC: ...)" note. Everything else is ordinary text.
      if (this.buf[0] === "(") {
        const result = this.handleParen(final);
        if (result === "wait") return;
        if (result === "consumed") continue;
        // "emit-open": the "(" itself was emitted; continue with the rest.
        this.buf = this.buf.slice(1);
        this.emitNormal("(");
        continue;
      }

      if (!this.disclaimerDone && this.atDisclaimerPosition()) {
        const status = disclaimerStatus(this.buf);
        if (status === "prefix") {
          if (!final) return;
        } else if (status === "full") {
          const term = this.buf.search(/[.!?]/);
          if (term >= 0) {
            this.buf = this.buf.slice(term + 1);
            this.disclaimerDone = true;
            continue;
          }
          if (!final) return;
        }
        // status none, or an unfinished disclaimer candidate at stream end:
        // emit one ordinary character and continue.
        if (status !== "none" || final || !this.disclaimerPos) {
          this.emitChar(this.buf[0]);
          this.buf = this.buf.slice(1);
          continue;
        }
        if (!this.disclaimerPos) {
          // fall through to normal scanning
        } else {
          this.emitChar(this.buf[0]);
          this.buf = this.buf.slice(1);
          continue;
        }
      }

      // Emit ordinary text up to the next possible meta/disclaimer trigger.
      let trigger = this.buf.length;
      const paren = this.buf.indexOf("(");
      if (paren > 0) trigger = Math.min(trigger, paren);
      else if (paren === 0) trigger = 0;
      if (!this.disclaimerDone) {
        const re = /[.!?]\s+/g;
        let m: RegExpExecArray | null;
        while ((m = re.exec(this.buf))) {
          const at = m.index + m[0].length;
          if (at > 0 && at < trigger) trigger = at;
        }
      }
      if (trigger === 0) trigger = 1;
      const chunk = this.buf.slice(0, trigger);
      this.buf = this.buf.slice(trigger);
      this.emitNormal(chunk);
    }
  }

  /**
   * Returns "consumed" if the leading "(" was part of a removable note (or
   * started a trailing candidate and was swallowed), "emit-open" if the "("
   * is ordinary text, or "wait" if more characters are needed.
   */
  private handleParen(final: boolean): "consumed" | "emit-open" | "wait" {
    const s = this.buf;
    const firstNonWs = skipLeadingWs(s, 1);
    if (firstNonWs >= s.length) {
      // Just "(" or "(   " so far; could be either pattern.
      return final ? "emit-open" : "wait";
    }
    const rest = s.slice(firstNonWs);
    const lower = rest.toLowerCase();

    // (OOC: ...)
    if ("ooc:".startsWith(lower) || lower.startsWith("ooc:")) {
      if ("ooc:".startsWith(lower)) {
        return final && lower !== "ooc:" ? "emit-open" : "wait";
      }
      const close = s.indexOf(")", firstNonWs + 4);
      if (close < 0) {
        // The regex allows up to 300 body chars.
        const bodyLen = s.length - (firstNonWs + 4);
        if (bodyLen > 300) return "emit-open";
        return final ? "emit-open" : "wait";
      }
      const candidate = s.slice(0, close + 1);
      if (OOC_RE.test(candidate)) {
        this.buf = s.slice(close + 1);
        return "consumed";
      }
      return "emit-open";
    }

    // (as Name, description)
    if ("as".startsWith(lower) || lower.startsWith("as")) {
      if ("as".startsWith(lower)) return final ? "emit-open" : "wait";
      const afterAs = firstNonWs + 2;
      if (afterAs >= s.length) return final ? "emit-open" : "wait";
      if (!/\s/.test(s[afterAs])) return "emit-open";
      const bodyStart = skipLeadingWs(s, afterAs);
      if (bodyStart >= s.length) return final ? "emit-open" : "wait";
      const close = s.indexOf(")", bodyStart);
      if (close < 0) {
        const comma = s.indexOf(",", bodyStart);
        if (comma < 0) {
          if (s.slice(bodyStart).length > 60) return "emit-open";
        } else {
          if (s.slice(bodyStart, comma).length < 1 || s.slice(bodyStart, comma).length > 60) return "emit-open";
          if (s.slice(comma + 1).length > 200) return "emit-open";
        }
        return final ? "emit-open" : "wait";
      }
      const candidate = s.slice(0, close + 1);
      if (!AS_META_BODY_RE.test(candidate)) return "emit-open";
      const isLeading = !this.hasOutput;
      if (isLeading) {
        this.buf = s.slice(close + 1);
        this.strippingLeadingWs = true;
        return "consumed";
      }
      // Could be a trailing tag: hold it until we know whether anything
      // non-whitespace follows.
      this.asTrailing = candidate;
      this.buf = s.slice(close + 1);
      return "consumed";
    }

    return "emit-open";
  }
}

// ---------------------------------------------------------------------------
// Speaker-label stage (only at the very start of a reply)
// ---------------------------------------------------------------------------

function speakerLabelOpeners(characterName: string): string[] {
  const names = [characterName.trim(), "assistant", "character", "ai"].filter(Boolean);
  const out: string[] = [];
  for (const name of names) {
    const n = name.toLowerCase();
    out.push(`${n}:`, `${n}：`, `[${n}]`, `[${n}]:`, `[${n}]：`, `(${n})`, `(${n}):`, `(${n})：`);
    for (const stars of ["*", "**"]) {
      out.push(`${stars}${n}:${stars}`, `${stars}${n}：${stars}`, `${stars}${n}${stars}:`, `${stars}${n}${stars}：`);
      out.push(`${stars} ${n}:${stars}`, `${stars} ${n}: ${stars}`);
    }
  }
  return out;
}

function stripSpeakerLabelMatch(text: string, characterName: string): string | null {
  const names = [characterName.trim(), "assistant", "character", "ai"].filter(Boolean).map(escapeRegExp).join("|");
  if (!names) return null;
  const forms = [
    new RegExp(`^\\s*(\\*{1,2})\\s*(?:${names})\\s*[:：]\\s*\\1\\s*`, "i"),
    new RegExp(`^\\s*(\\*{1,2})\\s*(?:${names})\\s*\\1\\s*[:：]\\s*`, "i"),
    new RegExp(`^\\s*[\\[(]\\s*(?:${names})\\s*[\\])]\\s*[:：]?\\s*`, "i"),
    new RegExp(`^\\s*(?:${names})\\s*[:：]\\s*`, "i"),
  ];
  for (const form of forms) {
    const m = text.match(form);
    if (m && m[0].length > 0) {
      // Consume a partial match too: the opener may still be followed by
      // content. Caller decides whether a stripped reply is non-empty.
      return text.slice(m[0].length);
    }
  }
  return null;
}

class SpeakerStage {
  private buf = "";
  private done = false;

  next: Next = () => {};

  constructor(private readonly characterName: string) {}

  push(chunk: string) {
    if (!chunk) return;
    if (this.done) {
      this.next(chunk);
      return;
    }
    this.buf += chunk;
    this.drain(false);
  }

  finish() {
    if (this.done) return;
    this.drain(true);
    if (!this.done && this.buf) {
      this.done = true;
      this.next(this.buf);
      this.buf = "";
    }
  }

  private drain(final: boolean) {
    while (!this.done && this.buf.length) {
      const stripped = stripSpeakerLabelMatch(this.buf, this.characterName);
      if (stripped !== null) {
        if (stripped.trim()) {
          this.done = true;
          const out = stripped;
          this.buf = "";
          this.next(out);
          return;
        }
        // Label with no content yet: keep waiting, because a label-only reply
        // must be preserved rather than emptied.
        if (!final) return;
        this.done = true;
        const original = this.buf;
        this.buf = "";
        this.next(original);
        return;
      }
      // Could more characters turn this into a label opener?
      const probe = this.buf.replace(/^\s+/, "").toLowerCase();
      const openers = speakerLabelOpeners(this.characterName);
      const couldBeLabel =
        !probe ||
        openers.some(op => op.startsWith(probe)) ||
        /^\*{1,2}\s+/.test(probe);
      if (couldBeLabel && !final) return;
      this.done = true;
      const out = this.buf;
      this.buf = "";
      this.next(out);
      return;
    }
  }
}

// ---------------------------------------------------------------------------
// Sentence stage: repeat guard + stock closer + lead-in handling
// ---------------------------------------------------------------------------

const TRAILING_PEEL = /[\s*"”_]+$/;
const LEADING_PEEL = /^[\s*"“_]+/;

function stockCloserCore(raw: string): string {
  return raw.trimEnd().replace(LEADING_PEEL, "").replace(TRAILING_PEEL, "");
}

function isStockCloserPiece(raw: string): boolean {
  const core = stockCloserCore(raw);
  return STOCK_CLOSERS.some(re => re.test(core));
}

const LEAD_IN_WORDS = ["so", "well", "anyway", "and", "but", "now", "then", "okay", "alright"];
const LEAD_IN_PIECE_RE = /(^|[\s*_"“”)\]])(?:so|well|anyway|and|but|now|then|okay|alright)(?:\s*,|\s*\.{2,}|\s*…)\s*$/i;

function isLeadInPiece(raw: string): boolean {
  return LEAD_IN_PIECE_RE.test(raw.trimEnd());
}

function closerVariantsA(): string[] {
  const out: string[] = [];
  for (const lead of ["", "so, ", "so ", "well, ", "well "]) {
    for (const would of ["would", "do"]) {
      for (const want of ["like", "want", "wish"]) {
        for (const to of ["do", "talk about", "try", "explore"]) {
          for (const when of ["next", "now", "from here"]) {
            out.push(`${lead}what ${would} you ${want} to ${to} ${when}`);
          }
        }
      }
    }
  }
  return out;
}

const CLOSER_A_BASES = closerVariantsA();

function closerBasesB(): string[] {
  const out: string[] = [];
  for (const lead of ["", "is there "]) {
    for (const branch of ["i can", "you'd like me to", "you would like me to"]) {
      out.push(`${lead}anything else ${branch}`);
    }
  }
  return out;
}

function closerBasesC(): string[] {
  const out: string[] = [];
  const tails: string[] = [];
  for (const you of ["you'd", "you would"]) {
    for (const to of ["", "to "]) {
      for (const verb of ["continue", "proceed"]) tails.push(`if ${you} like ${to}${verb}`);
    }
    tails.push(`how ${you} like to proceed`, `how ${you} like to continue`);
  }
  tails.push("if there's anything else", "if there is anything else");
  const heads = ["let me know "];
  for (const lead of ["", "please "]) {
    for (const tail of tails) out.push(`${lead}let me know ${tail}`);
  }
  return out;
}

const CLOSER_B_BASES = closerBasesB();
const CLOSER_C_BASES = closerBasesC();
const TRAILING_WRAP_CHARS = /^[\s*"”_]*$/;

function dividerTailOk(rest: string): boolean {
  // After a complete terminal punctuation in A: only more "?" and wrapper
  // characters may follow.
  return /^\?*[\s*"”_]*$/.test(rest);
}

function couldBeStockCloserPrefix(raw: string): boolean {
  const lower = raw.toLowerCase().replace(LEADING_PEEL, "");
  const collapsed = lower.replace(/\s+/g, " ");
  if (!collapsed) return true;

  // A: optional lead-in + "what would/do you ... next/now/from here?"
  for (const base of CLOSER_A_BASES) {
    if (base.startsWith(collapsed)) return true;
    if (collapsed.startsWith(base)) {
      let rest = collapsed.slice(base.length);
      // Pattern allows whitespace before the question mark.
      rest = rest.replace(/^ +/, "");
      if (dividerTailOk(rest) && !(rest.length > 0 && !rest.startsWith("?") && !TRAILING_WRAP_CHARS.test(rest))) {
        // Wrapper chars may only follow at least one "?".
        if (rest.length === 0 || rest.startsWith("?")) return true;
      }
      if (/^\?+[\s*"”_]*$/.test(rest)) return true;
    }
    // Partial with trailing whitespace before ?: trim trailing spaces once.
    const trimmed = collapsed.replace(/ +$/, "");
    if (base.startsWith(trimmed)) return true;
  }

  // B: optional "is there " + "anything else i can ... ?" (wildcard body)
  for (const base of CLOSER_B_BASES) {
    if (base.startsWith(collapsed)) return true;
    if (collapsed.startsWith(base)) {
      const nextChar = collapsed[base.length] ?? "";
      if (nextChar && /[a-z0-9_]/i.test(nextChar)) continue;
      const rest = collapsed.slice(base.length);
      const q = rest.indexOf("?");
      if (q < 0) return true;
      const after = rest.slice(q);
      if (/^\?+[\s*"”_]*$/.test(after)) return true;
    }
  }

  // C: optional "please " + "let me know if/how ..." (wildcard body, optional . or !)
  for (const base of CLOSER_C_BASES) {
    if (base.startsWith(collapsed)) return true;
    if (collapsed.startsWith(base)) {
      const nextChar = collapsed[base.length] ?? "";
      if (nextChar && /[a-z0-9_]/i.test(nextChar)) continue;
      const rest = collapsed.slice(base.length);
      const term = rest.search(/[.!?]/);
      if (term < 0) return true;
      const ch = rest[term];
      if (ch === "?") continue;
      const after = rest.slice(term + 1);
      if (/^[\s*"”_]*$/.test(after)) return true;
    }
  }

  return false;
}

function couldBeLeadInPrefix(raw: string): boolean {
  const lower = raw.toLowerCase().replace(LEADING_PEEL, "");
  if (!lower) return true;
  for (const word of LEAD_IN_WORDS) {
    if (word.startsWith(lower)) return true;
    if (lower.startsWith(word)) {
      const rest = lower.slice(word.length);
      // Optional whitespace, then a comma / ellipsis / two+ dots, then
      // optional trailing whitespace only.
      if (/^\s*$/.test(rest)) return true;
      if (/^\s*,/.test(rest)) {
        if (/^\s*,[\s]*$/.test(rest)) return true;
      }
      if (/^\s*\.+$/.test(rest)) return true;
      if (/^\s*…[\s]*$/.test(rest)) return true;
      if (/^\s*\.+[\s]*$/.test(rest)) return true;
    }
  }
  return false;
}

type QueueEntry = { kind: "leadin" | "closer"; raw: string };

class SentenceStage {
  private history: HistEntry[] = [];
  private lastMatch = -1;
  private current = "";
  private emittedLen = 0;
  private pieceSafe = false;
  private pendingOpener: PieceBase | null = null;
  private queue: QueueEntry[] = [];
  private outputStarted = false;
  private emittedText = "";
  private droppedBeforeOutput: string[] = [];

  next: Next = () => {};

  constructor(priorAssistant: string[] = []) {
    for (const prior of priorAssistant) {
      if (!prior) continue;
      for (const p of splitPieces(prior)) {
        this.history.push({ key: p.key, tokens: p.tokens, min: 5 });
      }
    }
  }

  push(chunk: string) {
    if (!chunk) return;
    this.current += chunk;
    this.processComplete(false);
    this.advanceCurrent();
  }

  finish() {
    this.processComplete(true);
    if (this.current.length > 0) {
      const raw = this.current;
      this.current = "";
      this.completePiece(raw, true);
    }
    if (this.pendingOpener) {
      const p = this.pendingOpener;
      this.pendingOpener = null;
      this.acceptKeptPiece(p);
    }
    this.finalizeQueue();
    // Mirror dropRepeatedSentences's safety net: a reply made solely of
    // repeated lines must not vanish into an empty string.
    if (!this.outputStarted && this.droppedBeforeOutput.length > 0) {
      this.emitStage(this.droppedBeforeOutput.join(""));
      this.droppedBeforeOutput = [];
    }
  }

  private emitStage(raw: string) {
    if (!raw) return;
    let out = raw;
    if (!this.outputStarted) {
      out = out.replace(/^\s+/, "");
      if (!out) return;
    }
    this.outputStarted = true;
    this.emittedText += out;
    this.next(out);
  }

  private processComplete(final: boolean) {
    while (this.current.length) {
      const ends = replySentenceEnds(this.current, final);
      if (!ends.length) break;
      const end = ends[0];
      const raw = this.current.slice(0, end);
      this.current = this.current.slice(end);
      this.completePiece(raw, false);
    }
  }

  private completePrefixOfCurrent(): string {
    if (!this.current) return "";
    if (/\s$/.test(this.current)) return this.current;
    const lastWs = this.current.search(/\s[^\s]*$/);
    if (lastWs < 0) return "";
    return this.current.slice(0, lastWs + 1);
  }

  private repeatCouldStillMatch(completeTokenPrefix: string[]): boolean {
    if (!this.history.length) return false;
    for (const h of this.history) {
      // Exact repeat (respecting the entry's min-word threshold).
      if (h.tokens.length >= h.min && isTokenPrefix(completeTokenPrefix, h.tokens)) return true;
      // Near-identical wording (Jaccard >= 0.85) or trimmed copy-paste of a long
      // prior sentence (7+ shared leading tokens or high containment + Jaccard).
      if (h.tokens.length >= 6) {
        const hSet = new Set(h.tokens);
        const cSet = new Set(completeTokenPrefix);
        const union = new Set([...hSet, ...cSet]).size;
        if (union > 0 && hSet.size / union >= 0.85) return true;
        if (h.tokens.length >= 10) {
          let sharedPrefix = 0;
          const maxPrefix = Math.min(completeTokenPrefix.length, h.tokens.length);
          while (sharedPrefix < maxPrefix && completeTokenPrefix[sharedPrefix] === h.tokens[sharedPrefix]) sharedPrefix++;
          // Hold while every token so far matches the start of a long prior
          // sentence (or already matched 7+ leading tokens).
          if (sharedPrefix >= 7 || (completeTokenPrefix.length > 0 && sharedPrefix === completeTokenPrefix.length)) return true;
          if (union > 0 && hSet.size / union >= 0.62) return true;
        }
      }
    }
    // Look-ahead opener of a repeated run.
    for (let j = 1; j < this.history.length; j++) {
      if (isTokenPrefix(completeTokenPrefix, this.history[j - 1].tokens)) return true;
    }
    // Continuation of a repeated run after a dropped sentence.
    if (this.lastMatch >= 0) {
      const nextRun = this.history[this.lastMatch + 1];
      if (nextRun && isTokenPrefix(completeTokenPrefix, nextRun.tokens)) return true;
    }
    return false;
  }

  private resolvePendingOpener(kept: boolean) {
    const p = this.pendingOpener;
    if (!p) return;
    this.pendingOpener = null;
    if (!kept) return;
    this.acceptKeptPiece(p);
  }

  private flushQueue() {
    if (!this.queue.length) return;
    const items = this.queue;
    this.queue = [];
    for (const item of items) this.emitStage(item.raw);
  }

  private advanceCurrent() {
    if (!this.current || this.pieceSafe) {
      if (this.pieceSafe && this.emittedLen < this.current.length) {
        const add = this.current.slice(this.emittedLen);
        this.emittedLen = this.current.length;
        this.emitStage(add);
      }
      return;
    }
    const complete = this.completePrefixOfCurrent();
    const completeTokens = tokens(complete);
    const repeatUnsafe = this.repeatCouldStillMatch(completeTokens);
    const closerUnsafe = couldBeStockCloserPrefix(this.current) || couldBeLeadInPrefix(this.current);
    if (!repeatUnsafe && !closerUnsafe) {
      // This piece is guaranteed to be ordinary kept content. Any pending
      // opener was not the start of a repeated run; flush older held closers.
      this.resolvePendingOpener(true);
      this.flushQueue();
      this.pieceSafe = true;
      const add = this.current.slice(this.emittedLen);
      this.emittedLen = this.current.length;
      this.emitStage(add);
    }
  }

  private matchHistory(piece: PieceBase): number {
    for (let i = 0; i < this.history.length; i++) {
      const h = this.history[i];
      if (sameTokens(piece.tokens, piece.key, h.tokens, h.key, h.min)) return i;
    }
    return -1;
  }

  private completePiece(raw: string, isRemainder: boolean) {
    // Trailing whitespace after the last real sentence is trimmed by the
    // batch cleaner before sentence splitting; mirror that here.
    if (isRemainder && raw.trim() === "") return;

    const piece = makePiece(raw);
    if (piece.tokens.length === 0 && isRemainder && raw.trim() === "") return;

    // If this piece was already being streamed as guaranteed ordinary
    // content, finish publishing whatever part of it arrived in this chunk.
    if (this.pieceSafe) {
      if (this.emittedLen < raw.length) {
        const add = raw.slice(this.emittedLen);
        this.emittedLen = raw.length;
        this.emitStage(add);
      }
      // It was guaranteed non-closer/non-leadin when the safe decision was
      // made; just record it in the repeat history.
      this.history.push({ key: piece.key, tokens: piece.tokens, min: 4 });
      this.lastMatch = -1;
      this.resetCurrent();
      return;
    }

    // Resolve a held potential repeated-run opener against this next piece.
    if (this.pendingOpener) {
      const j2 = this.matchHistory(piece);
      if (j2 > 0 && this.history[j2 - 1].key === this.pendingOpener.key) {
        if (!this.outputStarted) this.droppedBeforeOutput.push(this.pendingOpener.raw);
        this.pendingOpener = null;
        this.lastMatch = j2 - 1;
      } else {
        this.resolvePendingOpener(true);
      }
    }

    const j = this.matchHistory(piece);
    if (j >= 0) {
      if (!this.outputStarted) this.droppedBeforeOutput.push(piece.raw);
      this.lastMatch = j;
      this.resetCurrent();
      return;
    }
    if (this.lastMatch >= 0 && this.history[this.lastMatch + 1]?.key === piece.key) {
      if (!this.outputStarted) this.droppedBeforeOutput.push(piece.raw);
      this.lastMatch += 1;
      this.resetCurrent();
      return;
    }

    // Look-ahead drop for an opener directly before a repeated run: hold this
    // piece until the next sentence tells us whether it starts a repeated
    // sequence (only exact history keys qualify in the batch guard).
    for (let j2 = 1; j2 < this.history.length; j2++) {
      if (this.history[j2 - 1].key === piece.key) {
        this.pendingOpener = piece;
        this.resetCurrent();
        return;
      }
    }

    this.acceptKeptPiece(piece);
    this.resetCurrent();
  }

  private resetCurrent() {
    this.emittedLen = 0;
    this.pieceSafe = false;
  }

  private acceptKeptPiece(piece: PieceBase) {
    this.history.push({ key: piece.key, tokens: piece.tokens, min: 4 });
    this.lastMatch = -1;

    if (isLeadInPiece(piece.raw)) {
      if (this.queue.length > 0 && this.queue[this.queue.length - 1].kind === "closer") {
        this.flushQueue();
      }
      this.queue.push({ kind: "leadin", raw: piece.raw });
      return;
    }
    if (isStockCloserPiece(piece.raw)) {
      if (this.queue.length > 0 && this.queue[this.queue.length - 1].kind === "closer") {
        this.flushQueue();
      }
      this.queue.push({ kind: "closer", raw: piece.raw });
      return;
    }
    this.flushQueue();
    this.emitStage(piece.raw);
  }

  private finalizeQueue() {
    if (!this.queue.length) return;
    const pending = this.queue.map(q => q.raw).join("");
    const all = this.emittedText + pending;
    const expected = stripStockCloser(all);
    if (expected.startsWith(this.emittedText)) {
      const suffix = expected.slice(this.emittedText.length);
      if (suffix) this.emitStage(suffix);
    } else if (expected.startsWith(this.emittedText.replace(/\s+$/, ""))) {
      const base = this.emittedText.replace(/\s+$/, "");
      const suffix = expected.slice(base.length);
      if (suffix) this.emitStage(suffix);
      // Any whitespace already emitted at the very end is trimmed by the
      // final stage's trailing-whitespace handling.
    } else {
      // Should not happen for normal input; keep whatever was held rather
      // than risk losing content.
      this.emitStage(pending);
    }
    this.queue = [];
  }
}

// ---------------------------------------------------------------------------
// Action-markup stage (restore *narration* when a quoted reply has no asterisks)
// ---------------------------------------------------------------------------

const SPEAKER_LABEL_LINE = /^[\p{L}][\p{L}\p{M} .'\u2019-]{0,30}:$/u;

function wrapNarrationPart(part: string): string {
  if (!part) return part;
  const core = part.trim();
  if (!/\p{L}/u.test(core) || SPEAKER_LABEL_LINE.test(core) || core.includes("*")) return part;
  const lead = part.match(/^\s*/)![0], trail = part.match(/\s*$/)![0];
  return `${lead}*${core}*${trail}`;
}

function wrapNarrationRun(run: string): string {
  return run.split(/(\n+)/).map(part => {
    if (!part || /^\n+$/.test(part)) return part;
    return wrapNarrationPart(part);
  }).join("");
}

class MarkupStage {
  private mode: "unknown" | "raw" | "restore" = "unknown";
  private buf = "";
  private restoreRest = ""; // unprocessed text in restore mode
  private narration = "";
  private inQuote = false;
  private quoteClose = "";
  private committedPrefix = "";

  next: Next = () => {};

  push(chunk: string) {
    if (!chunk) return;
    if (this.mode === "raw") {
      this.next(chunk);
      return;
    }
    if (this.mode === "restore") {
      this.restoreRest += chunk;
      this.drainRestore(false);
      return;
    }
    this.buf += chunk;
    this.considerStart(false);
  }

  finish() {
    if (this.mode === "raw") {
      if (this.buf) {
        const out = this.buf;
        this.buf = "";
        this.next(out);
      }
      return;
    }
    if (this.mode === "restore") {
      this.drainRestore(true);
      return;
    }
    this.considerStart(true);
    const modeAfter: string = this.mode;
    if (modeAfter === "raw" && this.buf) {
      const out = this.buf;
      this.buf = "";
      this.next(out);
    } else if (modeAfter === "restore") {
      this.drainRestore(true);
    } else if (this.buf) {
      const out = this.buf;
      this.buf = "";
      this.next(out);
    }
  }

  private commitRaw(out?: string) {
    this.mode = "raw";
    const text = out ?? this.buf;
    this.buf = "";
    if (text) this.next(text);
  }

  private considerStart(final: boolean) {
    while (this.mode === "unknown" && this.buf.length) {
      // Ignore leading whitespace (the batch cleaner trims the reply first).
      const trimmed = this.buf.replace(/^\s+/, "");
      if (!trimmed) {
        if (final) {
          this.mode = "raw";
          this.buf = "";
        }
        return;
      }
      this.buf = trimmed;
      const first = this.buf[0];
      if (first !== '"' && first !== "\u201c") {
        this.commitRaw();
        return;
      }
      const closeChar = first === '"' ? '"' : "\u201d";
      const close = this.buf.indexOf(closeChar, 1);
      if (this.buf.includes("*")) {
        this.commitRaw();
        return;
      }
      if (close < 0) {
        if (!final) return;
        this.commitRaw();
        return;
      }
      // First quoted line is closed and no asterisk was seen: commit to the
      // form-only markup restore for narration runs, and stream the dialogue
      // as-is.
      const prefix = this.buf.slice(0, close + 1);
      this.buf = this.buf.slice(close + 1);
      this.committedPrefix = prefix;
      this.mode = "restore";
      this.next(prefix);
      this.restoreRest += this.buf;
      this.buf = "";
      // The first quote pair is already emitted; start after it in narration
      // mode.
      this.inQuote = false;
      this.drainRestore(false);
      return;
    }
  }

  private drainRestore(final: boolean) {
    let guard = 0;
    while (guard++ < 10000) {
      if (this.inQuote) {
        const closeAt = this.restoreRest.indexOf(this.quoteClose);
        if (closeAt < 0) {
          if (this.restoreRest) {
            const out = this.restoreRest;
            this.restoreRest = "";
            this.next(out);
          }
          return;
        }
        const out = this.restoreRest.slice(0, closeAt + 1);
        this.restoreRest = this.restoreRest.slice(closeAt + 1);
        this.next(out);
        this.inQuote = false;
        continue;
      }

      const straight = this.restoreRest.indexOf('"');
      const curly = this.restoreRest.indexOf("\u201c");
      let quoteAt = -1;
      let opener = "";
      if (straight >= 0 && (curly < 0 || straight < curly)) {
        quoteAt = straight;
        opener = '"';
      } else if (curly >= 0) {
        quoteAt = curly;
        opener = "\u201c";
      }

      if (quoteAt >= 0) {
        const narrationAdd = this.restoreRest.slice(0, quoteAt);
        this.restoreRest = this.restoreRest.slice(quoteAt);
        this.narration += narrationAdd;
        if (this.narration) {
          const wrapped = wrapNarrationRun(this.narration);
          this.narration = "";
          if (wrapped) this.next(wrapped);
        }
        const quote = this.restoreRest[0];
        this.restoreRest = this.restoreRest.slice(1);
        this.next(quote);
        this.inQuote = true;
        this.quoteClose = quote === '"' ? '"' : "\u201d";
        continue;
      }

      // No quote opener yet: emit complete narration lines early; hold the
      // current incomplete line until its newline, a quote, or stream end.
      this.narration += this.restoreRest;
      this.restoreRest = "";
      if (final) {
        if (this.narration) {
          const wrapped = wrapNarrationRun(this.narration);
          this.narration = "";
          if (wrapped) this.next(wrapped);
        }
        return;
      }
      let nl = this.narration.indexOf("\n");
      while (nl >= 0) {
        const line = this.narration.slice(0, nl);
        if (line) this.next(wrapNarrationPart(line));
        let j = nl;
        while (j < this.narration.length && this.narration[j] === "\n") j++;
        const breaks = this.narration.slice(nl, j);
        this.next(breaks);
        this.narration = this.narration.slice(j);
        nl = this.narration.indexOf("\n");
      }
      return;
    }
  }
}

// ---------------------------------------------------------------------------
// Final stage: whitespace cleanup, sentence-aware word ceiling, asterisk closure
// ---------------------------------------------------------------------------

const FINAL_SENTENCE_FINISH_GRACE_WORDS = 35;

function countStageWords(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

function endsWithStageSentence(text: string): boolean {
  if (!text) return false;
  const ends = replySentenceEnds(text, true);
  return ends.length > 0 && ends[ends.length - 1] === text.length;
}

function normalizeStageWs(raw: string): string {
  return raw.replace(/[ \t]{2,}/g, " ").replace(/\n{3,}/g, "\n\n");
}

const QUOTE_CLOSE_PUNCT = /[,.!?…;:—–-]$/;
const QUOTE_OPEN_PREV = /[\s(\[{*—–-]$/;

type QuoteState = { inStraight: boolean; inCurly: boolean; escaped: boolean };

function shouldDropPendingWsForQuote(ch: string, pendingWs: string, prevText: string, state: QuoteState): boolean {
  if (!pendingWs || !/^[ \t]+$/.test(pendingWs) || !prevText) return false;
  if (state.escaped) return false;
  if ((ch === '"' && state.inStraight) || ch === "\u201d") {
    return QUOTE_CLOSE_PUNCT.test(prevText);
  }
  if ((ch === "—" || ch === "–") && (state.inStraight || state.inCurly)) {
    const last = prevText[prevText.length - 1];
    return last === '"' || last === "\u201c";
  }
  return false;
}

function advanceQuoteState(state: QuoteState, ch: string, prevChar: string) {
  if (state.escaped) {
    state.escaped = false;
    return;
  }
  if (ch === "\\") {
    state.escaped = true;
    return;
  }
  if (ch === '"') {
    if (state.inStraight) {
      state.inStraight = false;
    } else if (!prevChar || QUOTE_OPEN_PREV.test(prevChar)) {
      state.inStraight = true;
    }
    return;
  }
  if (ch === "\u201c") {
    state.inCurly = true;
  } else if (ch === "\u201d") {
    state.inCurly = false;
  }
}

class FinalStage {
  private emitted = "";
  private pendingWs = "";
  private holdBuf = "";
  private holdPendingWs = "";
  private buffering = false;
  private outBuf = "";
  private hasOutput = false;
  private inWord = false;
  private wordCount = 0;
  private truncated = false;
  private readonly holdStart: number;
  private quoteState: QuoteState = { inStraight: false, inCurly: false, escaped: false };
  private holdQuoteState: QuoteState = { inStraight: false, inCurly: false, escaped: false };

  constructor(
    private readonly maxWords: number,
    private readonly onDelta?: (chunk: string) => void
  ) {
    this.holdStart = maxWords > 0 ? Math.max(0, Math.floor(maxWords * 0.5)) : 0;
  }

  push(chunk: string) {
    if (!chunk || this.truncated) return;
    for (const ch of chunk) {
      if (this.truncated) break;

      if (this.buffering) {
        if (/\s/.test(ch)) {
          this.holdPendingWs += ch;
          continue;
        }
        const holdPrev = this.holdBuf || this.emitted;
        if (this.holdPendingWs) {
          if (shouldDropPendingWsForQuote(ch, this.holdPendingWs, holdPrev, this.holdQuoteState)) {
            this.holdPendingWs = "";
          } else {
            const normWs = normalizeStageWs(this.holdPendingWs);
            this.holdBuf += normWs;
            if (normWs) this.holdQuoteState.escaped = false;
            this.holdPendingWs = "";
          }
        }
        const prevCh = this.holdBuf ? this.holdBuf[this.holdBuf.length - 1] : (this.emitted ? this.emitted[this.emitted.length - 1] : "");
        this.holdBuf += ch;
        advanceQuoteState(this.holdQuoteState, ch, prevCh);
        this.drainHold();
        continue;
      }

      if (/\s/.test(ch)) {
        this.pendingWs += ch;
        this.inWord = false;
        continue;
      }

      // Drop stray horizontal spaces emitted inside quotes around punctuation
      // (e.g. `"Oh, "` -> `"Oh,"`, `" — fixing"` -> `"— fixing"`).
      if (this.pendingWs && shouldDropPendingWsForQuote(ch, this.pendingWs, this.emitted, this.quoteState)) {
        this.pendingWs = "";
        this.inWord = true;
      }

      if (!this.inWord) {
        if (this.maxWords > 0 && this.hasOutput) {
          const atSentenceBoundary = this.pendingWs.length > 0 && endsWithStageSentence(this.emitted);
          if (atSentenceBoundary && this.wordCount >= this.maxWords) {
            this.truncated = true;
            this.pendingWs = "";
            break;
          }
          if (atSentenceBoundary && this.wordCount >= this.holdStart) {
            this.buffering = true;
            this.holdQuoteState = { ...this.quoteState };
            const normWs = normalizeStageWs(this.pendingWs);
            this.holdBuf = normWs + ch;
            this.pendingWs = "";
            const prevCh = normWs ? normWs[normWs.length - 1] : (this.emitted ? this.emitted[this.emitted.length - 1] : "");
            if (normWs) this.holdQuoteState.escaped = false;
            advanceQuoteState(this.holdQuoteState, ch, prevCh);
            this.drainHold();
            continue;
          }
          if (this.wordCount >= this.maxWords + FINAL_SENTENCE_FINISH_GRACE_WORDS) {
            this.truncated = true;
            this.pendingWs = "";
            break;
          }
        }
        this.wordCount++;
        this.inWord = true;
      }
      if (this.pendingWs) this.flushWs();
      const prevCh = this.emitted ? this.emitted[this.emitted.length - 1] : "";
      this.emit(ch);
      advanceQuoteState(this.quoteState, ch, prevCh);
    }
    this.flushOut();
  }

  finish() {
    // Trailing whitespace is intentionally dropped, not emitted.
    this.pendingWs = "";
    this.holdPendingWs = "";
    if (this.buffering && !this.truncated && this.holdBuf) {
      const rem = this.holdBuf.replace(/\s+$/, "");
      this.holdBuf = "";
      if (rem) {
        const remWords = countStageWords(rem);
        if (this.wordCount + remWords <= this.maxWords) {
          this.emit(rem);
          this.wordCount += remWords;
        } else {
          let bestEnd = 0;
          for (const end of replySentenceEnds(rem, true)) {
            const candidate = rem.slice(0, end);
            if (
              this.wordCount + countStageWords(candidate) <= this.maxWords &&
              !endsAfterInterruptedDialogue(this.emitted + candidate)
            ) {
              bestEnd = end;
            }
          }
          if (bestEnd > 0) {
            const accepted = rem.slice(0, bestEnd).replace(/\s+$/, "");
            if (accepted) {
              this.emit(accepted);
              this.wordCount += countStageWords(accepted);
            }
          }
          this.truncated = true;
        }
      }
    }
    if (!this.emitted) return;
    const repaired = closeDanglingAsterisks(this.emitted);
    if (repaired.startsWith(this.emitted) && repaired.length > this.emitted.length) {
      this.emit(repaired.slice(this.emitted.length));
    }
    this.flushOut();
  }

  get text(): string {
    return this.emitted;
  }

  private drainHold() {
    while (this.holdBuf.length > 0 && !this.truncated) {
      const ends = replySentenceEnds(this.holdBuf, false);
      const safeEnd = ends.find(end => !endsAfterInterruptedDialogue(this.emitted + this.holdBuf.slice(0, end)));
      if (safeEnd !== undefined) {
        const piece = this.holdBuf.slice(0, safeEnd);
        const words = countStageWords(piece);
        if (this.wordCount + words <= this.maxWords) {
          this.emit(piece);
          this.wordCount += words;
          this.holdBuf = this.holdBuf.slice(safeEnd);
          continue;
        }
        this.truncated = true;
        this.holdBuf = "";
        this.holdPendingWs = "";
        break;
      }
      if (this.wordCount + countStageWords(this.holdBuf) > this.maxWords) {
        this.truncated = true;
        this.holdBuf = "";
        this.holdPendingWs = "";
        break;
      }
      break;
    }
  }

  private flushWs() {
    const raw = this.pendingWs;
    this.pendingWs = "";
    if (!this.hasOutput) return; // no leading whitespace
    const norm = normalizeStageWs(raw);
    if (norm) {
      this.emit(norm);
      this.quoteState.escaped = false;
    }
  }

  private emit(text: string) {
    if (!text) return;
    this.emitted += text;
    this.outBuf += text;
    this.hasOutput = true;
  }

  private flushOut() {
    if (!this.outBuf) return;
    const out = this.outBuf;
    this.outBuf = "";
    this.onDelta?.(out);
  }
}

// ---------------------------------------------------------------------------
// Public wrapper
// ---------------------------------------------------------------------------

export type ReplyStreamCleanerOptions = {
  intelligence?: number;
  recentAssistant?: string[];
  characterName?: string;
  maxWords?: number;
  minWords?: number;
  onDelta?: (chunk: string) => void;
};

export class ReplyStreamCleaner {
  private readonly pre = new PreStage();
  private readonly speaker: SpeakerStage;
  private readonly sentence: SentenceStage;
  private readonly markup = new MarkupStage();
  private readonly final: FinalStage;
  private done = false;

  constructor(opts: ReplyStreamCleanerOptions = {}) {
    const profile = replyProfile(opts.intelligence ?? 5);
    this.speaker = new SpeakerStage(opts.characterName ?? "");
    this.sentence = new SentenceStage(opts.recentAssistant ?? []);
    this.final = new FinalStage(opts.maxWords ?? profile.maxWords, opts.onDelta);

    this.pre.next = chunk => this.speaker.push(chunk);
    this.speaker.next = chunk => this.sentence.push(chunk);
    this.sentence.next = chunk => this.markup.push(chunk);
    this.markup.next = chunk => this.final.push(chunk);
  }

  push(chunk: string) {
    if (this.done || !chunk) return;
    this.pre.push(chunk);
  }

  finish(): string {
    if (this.done) return this.final.text;
    this.done = true;
    this.pre.finish();
    this.speaker.finish();
    this.sentence.finish();
    this.markup.finish();
    this.final.finish();
    return this.final.text;
  }

  get text(): string {
    return this.final.text;
  }
}

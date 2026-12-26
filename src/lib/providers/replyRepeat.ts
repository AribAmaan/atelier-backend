import { replySentenceEnds } from "./replyPolicy";

/**
 * Deterministic repetition guard for character replies.
 *
 * Why it exists: models (especially small/quantized fallbacks) loop. Three
 * shapes were seen in production chats:
 *   1. A continuation/top-up call RESTARTS the reply instead of continuing it,
 *      so the opening sentences appear twice in one message.
 *   2. The same sentence recurs inside one reply ("Main tumhe kabhi jaane nahi
 *      dungi..." twice).
 *   3. A stock line from an earlier reply is repeated verbatim in the next one.
 * No extra model call is made; sentences are compared after normalisation.
 */

/** Words in a normalised sentence. Unicode-aware so Devanagari etc. work. */
function tokens(sentence: string): string[] {
  return sentence
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}\s]/gu, " ")
    .split(/\s+/)
    .filter(Boolean);
}

type Piece = { text: string; key: string; tokens: string[] };

/** Split into pieces that concatenate back to the exact original text. */
function pieces(text: string): Piece[] {
  const out: Piece[] = [];
  let start = 0;
  for (const end of replySentenceEnds(text, true)) {
    if (end <= start) continue;
    const raw = text.slice(start, end);
    const t = tokens(raw);
    out.push({ text: raw, key: t.join(" "), tokens: t });
    start = end;
  }
  if (start < text.length) {
    const raw = text.slice(start);
    const t = tokens(raw);
    out.push({ text: raw, key: t.join(" "), tokens: t });
  }
  return out;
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

/** Same sentence, ignoring case/punctuation, an almost identical rewording, or a trimmed copy of a long prior sentence. */
function sameSentence(a: Piece, b: Piece, minTokens: number): boolean {
  if (a.tokens.length < minTokens || b.tokens.length < minTokens) return false;
  if (a.key === b.key) return true;
  const shortest = Math.min(a.tokens.length, b.tokens.length);
  if (shortest < 6) return false;
  const { jaccard: j, containment, prefix } = overlapStats(a.tokens, b.tokens);
  if (j >= 0.85) return true;
  // Catch trimmed copy-pastes from the previous reply (e.g. a 26-word opener
  // pasted back as 20 words with the same 7+ leading words or high containment).
  if (shortest >= 10 && (prefix >= 7 || (containment >= 0.8 && j >= 0.62))) return true;
  return false;
}

export type RepeatOptions = {
  /** Shortest sentence (in words) that counts as a repeat inside the reply. */
  minWordsWithin?: number;
  /** Shortest sentence (in words) that counts as a repeat of an earlier reply. */
  minWordsAcross?: number;
  /** Trim the result (default). Disable for continuation suffixes whose leading space matters. */
  trim?: boolean;
  /** Return "" when every sentence was a repeat (continuations) instead of keeping the original. */
  allowEmpty?: boolean;
};

const REPEAT_REQUEST_PATTERNS: RegExp[] = [
  // English explicit repeat / read-back requests (excluding negative forms like "never do that again").
  /\b(?:say\s+(?:that|it|the\s+last\s+(?:line|part|sentence|thing|bit)|what\s+you\s+(?:just\s+)?said)\s+again|say\s+again)\b/i,
  /\b(?:repeat\s+(?:that|it|yourself|what\s+you\s+(?:just\s+)?said|your\s+last\s+(?:line|message|reply|sentence|words?)|the\s+last\s+(?:line|part|sentence|thing))|(?:please|can\s+you|could\s+you|would\s+you|will\s+you)\s+repeat\b|^\s*repeat\s*[.!?]*\s*$)/i,
  /\b(?:what\s+did\s+you\s+(?:just\s+)?say|come\s+again|tell\s+me\s+(?:that\s+)?again|read\s+(?:that|it)\s+(?:back|again)|one\s+more\s+time)\b/i,
  /\b(?:i\s+)?didn'?t\s+(?:catch|hear)\s+(?:that|you|what\s+you\s+said)\b/i,
  /^\s*(?:say\s+that\s+again|repeat\s+that|what\s+was\s+that|pardon|excuse\s+me)\s*[.!?]*\s*$/i,
  // Hinglish repeat requests.
  /\b(?:dobara|dubara|phir\s+se|fir\s+se|ek\s+baa?r\s+(?:phir|fir|aur)|wapas|vaapas)\s+(?:bol\w*|kah\w*|bata\w*|sunaa?\w*|likh\w*|repeat)\b/i,
  /\b(?:phir|fir)\s+(?:bolo|bolna|kaho|kahna|batao)\b/i,
  /\b(?:repeat\s+kar\w*|ek\s+baa?r\s+(?:phir|fir|aur)\s*[.!?]*$|kya\s+(?:kaha|bola|boli|bole)\b)/i,
  // Hindi (Devanagari) repeat requests.
  /(?:दोबारा|दुबारा|फिर\s*से|एक\s*बार\s*(?:फिर|और)|वापस)\s*(?:बोल|कह|बता|सुना|लिख|दोहरा)/u,
  /(?:एक\s*बार\s*(?:फिर|और)|क्या\s*(?:कहा|बोला|बोली|बोले)|रिपीट\s*कर)/u,
];

const REPEAT_NEGATION = /\b(?:don'?t|do\s+not|never|stop)\s+(?:say|repeat|tell)\b/i;

/**
 * True when the user's latest turn explicitly asks the character to repeat or
 * say something again. In that case, cross-reply repeat stripping must stand
 * down so the requested repetition is not deleted down to leftover fragments.
 */
export function isRepeatRequest(userText: string): boolean {
  const normalized = (userText || "").replace(/[\u2018\u2019]/g, "'").trim();
  if (!normalized || REPEAT_NEGATION.test(normalized)) return false;
  return REPEAT_REQUEST_PATTERNS.some((re) => re.test(normalized));
}

/**
 * Remove sentences that repeat earlier text. `prior` are earlier assistant
 * replies (or the already-visible start of this reply). Sentences shorter than
 * the thresholds ("Meri.", "Fine, English.") are normally kept, because short
 * dialogue legitimately recurs. They are dropped only when they sit INSIDE a
 * repeated run: directly after a removed repeat, or directly before one, in the
 * same order as the earlier copy. That removes whole restarted replies cleanly.
 * Unless `allowEmpty` is set, never returns an empty string for a non-empty input.
 */
export function dropRepeatedSentences(text: string, prior: string[] = [], opts: RepeatOptions = {}): string {
  const within = opts.minWordsWithin ?? 4;
  const across = opts.minWordsAcross ?? 5;
  const trim = opts.trim ?? true;
  if (!text.trim()) return text;

  type Entry = { piece: Piece; min: number };
  const history: Entry[] = prior.flatMap(p => pieces(p)).map(piece => ({ piece, min: across }));
  const matchIndex = (piece: Piece): number =>
    history.findIndex(h => sameSentence(piece, h.piece, h.min));

  const all = pieces(text);
  const kept: Piece[] = [];
  let lastMatch = -1; // history index the previous piece was a repeat of; -1 when the run is over
  let removed = 0;

  for (let i = 0; i < all.length; i++) {
    const piece = all[i];
    if (!piece.tokens.length) { kept.push(piece); continue; }

    const j = matchIndex(piece);
    let drop = false;
    if (j >= 0) {
      drop = true;
      lastMatch = j;
    } else if (lastMatch >= 0 && history[lastMatch + 1]?.piece.key === piece.key) {
      drop = true; // continues a repeated run ("Tum meri zimmedari ho. Meri.")
      lastMatch += 1;
    } else {
      const next = all[i + 1];
      const j2 = next && next.tokens.length ? matchIndex(next) : -1;
      if (j2 > 0 && history[j2 - 1].piece.key === piece.key) {
        drop = true; // opener of a repeated run ("Fine, English. She looks up...")
        lastMatch = j2 - 1;
      }
    }

    if (drop) { removed++; continue; }
    lastMatch = -1;
    kept.push(piece);
    history.push({ piece, min: within });
  }

  if (!removed) return text;
  let result = kept.map(p => p.text).join("");
  // If dropping a repeated mid-line dialogue tag left two quoted spoken spans
  // glued together on the same line (`"Line one?" "Line two."`), merge them
  // into one clean quote (`"Line one? Line two."`).
  result = result
    .replace(/([.!?…])"[ \t]+"/g, "$1 ")
    .replace(/([.!?…])\u201d[ \t]+\u201c/g, "$1 ")
    .replace(/[ \t]{2,}/g, " ");
  if (trim) result = result.trim();
  if (result.trim()) return result;
  // Safety net: a reply made only of repeats is better than an empty one.
  return opts.allowEmpty ? "" : text;
}

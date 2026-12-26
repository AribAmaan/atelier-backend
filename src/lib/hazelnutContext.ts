import { formatRoleplayInput, splitRoleplayInput } from "./roleplayInput";

/** Local context selection: no model call, embeddings, or extra dependencies. */
export type HistoryMessage = { id: string; role: string; content: string; createdAt?: Date };
export type ChatTurn = { role: "user" | "assistant"; content: string };

// Deliberately conservative heuristic, NOT a tokenizer or billing measurement.
// Provider usage remains the authority, especially for multilingual dialogue.
export function estimateTokens(text: string): number {
  let ascii = 0, other = 0;
  for (const ch of text) ch.codePointAt(0)! <= 127 ? ascii++ : other++;
  return Math.ceil(ascii / 3 + other * 1.5);
}

const STOP = new Set((
  "a an the and or but to of in on at for with from by as is are was were be been being it its this that these those i me my mine you your yours he she his her they them their we us our do does did have has had can could would should will shall may might must not no yes so if then than when what where why how who which just very really please tell said say know think want like about again remember earlier before after yesterday today tomorrow something anything everything nothing scene story reply answer continue naturally current moment user actions speak keep short long detailed explain detail elaborate hi hello hey okay thanks thank alright also now still there here " +
  // Common romanized Hindi / Hinglish and Devanagari function words.
  "hai hain tha thi the hum tum aap main mein me mujhe tumhe usko isko kya kyun kyon ka ki ke ko se par aur ya bhi to hi na nahi nahin abhi phir fir kuch koi bahut bohot thoda zara ye yeh wo woh is us " +
  "है हैं था थी थे मैं मुझे तुम तुम्हें आप हम हमें यह वह ये वो का की के को से में पर और या भी तो ही ना नहीं अब फिर कुछ कोई बहुत थोड़ा ज़रा"
).split(/\s+/));
const STOP_EXTRA = new Set(["ok", "okay", "yeah", "yep", "hmm", "hm", "uh", "um", "well", "go", "going", "got", "get", "make", "made", "let", "look", "looks", "feel", "feels", "need", "needs"]);

export function recallTerms(text: string): string[] {
  return [...new Set((text.toLocaleLowerCase().match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}'’-]*/gu) ?? [])
    .filter(word => word.length >= 3 && word.length <= 48 && !STOP.has(word)))].slice(0, 8);
}

/** Short replies inherit retrieval vocabulary from their actual exchange.
 * These are search terms only; they never become asserted facts or dialogue. */
export function buildRecallQuery(history: Pick<HistoryMessage, "role" | "content">[], directive = ""): string {
  const recent = history.filter(m => m.role === "user" || m.role === "assistant").slice(-4);
  const latest = recent[recent.length - 1]?.content ?? "";
  const terms = recallTerms(`${directive} ${latest}`);
  if (terms.length < 3) {
    for (const message of recent.slice(0, -1).reverse()) {
      for (const term of recallTerms(message.content)) {
        if (!terms.includes(term)) terms.push(term);
        if (terms.length >= 8) break;
      }
      if (terms.length >= 8) break;
    }
  }
  return terms.slice(0, 8).join(" ");
}

// Explicit user boundaries / constraints. English is kept verbatim from the
// original heuristic; Hinglish and Devanagari phrasings are additive so a
// boundary stated in the user's own language stays recall-eligible forever.
const CONSTRAINT = new RegExp(
  [
    /\b(?:never|don't|do not|must not|boundary|boundaries|allerg\w*|afraid|promise\w*|secret|prefer\w*|dislike\w*|hate|no (?:horror|violence|romance))\b/,
    /\b(?:kabhi\s+(?:bhi\s+)?(?:mat|na)|mat\s+\p{L}+|na\s+karo|nahi[n]?\s+(?:chahiye|karna|karo|bolna|bulao)|kabhi\s+nahi|mujhe\s+mat|mujhe\s+nahi|mana(?:a)?|nafrat|darr|raaz|vaada|vada|wada|shart)\b/u,
    /(?:कभी\s*(?:भी\s*)?(?:मत|न)|मत\s+[\p{L}]+|मना|नफरत|डर|राज़|राज|वादा|नहीं\s+(?:चाहिए|करना|करो|बोलना|बुलाओ)|बिल्कुल\s+नहीं)/u,
  ].map(re => re.source).join("|"),
  "iu"
);
// Keep the character's commitments too, even when the latest turn has no
// matching noun. Excerpts remain attributed evidence, not confirmed events.
const COMMITMENT = new RegExp(
  [
    /\b(?:I|we)\s+(?:promise(?:d)?|agreed|owe)\b/,
    /\b(?:(?:maine|main|hum|humne)\s+(?:promise|vaada|vada|wada)\s+(?:kiya|kari|ki|karke|kiya\s+tha)|(?:promise|vaada|vada|wada)\s+(?:kiya|kari|ki|karke))\b/u,
    /(?:(?:मैंने|मैं|हमने|हम)\s*(?:वादा|प्रॉमिस)|वादा\s*(?:किया|कर|की)|(?:मैं|हम)\s+(?:वादा|प्रॉमिस))/u,
  ].map(re => re.source).join("|"),
  "iu"
);

// ---------------------------------------------------------------------------
// Hybrid local semantic recall (no model call, embeddings, or new dependency)
// ---------------------------------------------------------------------------
// Three lightweight signals are combined:
//   1. Exact / stemmed token overlap (strong, deterministic).
//   2. A small curated English <-> Hinglish <-> Devanagari concept lexicon.
//   3. Feature-hashed token + character n-gram cosine over stopword-filtered
//      tokens, which catches morphological/paraphrase similarity without a
//      dense embedding table. The cosine is thresholded so unrelated scenery
//      stays at score 0 rather than leaking into excerpts.
// ---------------------------------------------------------------------------

const TOKEN_RE = /[\p{L}\p{N}][\p{L}\p{M}\p{N}'’-]*/gu;
function recallTermsAll(text: string): string[] {
  return text.toLocaleLowerCase().match(TOKEN_RE) ?? [];
}

function stemToken(token: string): string {
  let w = token.replace(/^['’\-]+|['’\-]+$/g, "");
  if (!w) return "";
  if (/^[\u0900-\u097F]+$/u.test(w)) return w;
  if (!/^[a-z0-9]+$/.test(w)) return w;
  if (w.length > 4 && w.endsWith("'s")) w = w.slice(0, -2);
  if (w.length > 4 && w.endsWith("ies")) w = w.slice(0, -3) + "y";
  else if (w.length > 4 && /(?:s|x|z|ch|sh)es$/.test(w)) w = w.slice(0, -2);
  else if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss") && !w.endsWith("us") && !w.endsWith("is")) w = w.slice(0, -1);
  if (w.length > 5 && w.endsWith("ing")) w = w.slice(0, -3);
  if (w.length > 4 && w.endsWith("ed")) w = w.slice(0, -2);
  if (w.length > 5 && w.endsWith("ly")) w = w.slice(0, -2);
  w = w.replace(/([b-df-hj-np-tv-z])\1$/, "$1");
  if (w.length > 4 && w.endsWith("e")) w = w.slice(0, -1);
  return w;
}

const CONCEPT_GROUPS: readonly (readonly string[])[] = [
  ["water", "paani", "pani", "पानी", "जल", "jal", "drink", "drinks", "pyaas", "pyas", "प्यास", "thirsty", "thirst"],
  ["food", "eat", "eats", "eating", "ate", "khana", "khaana", "khaya", "khayi", "खाना", "खाया", "meal", "meals", "dinner", "lunch", "breakfast", "nashta", "नाश्ता", "eggs", "toast", "bhookh", "bhook", "भूख", "hungry", "snack", "snacks", "bhojan", "भोजन"],
  ["coffee", "tea", "chai", "चाय", "mug", "cup"],
  ["wear", "wearing", "wore", "worn", "clothes", "outfit", "dress", "shirt", "top", "jacket", "coat", "jeans", "pants", "shorts", "skirt", "bra", "thong", "panties", "lingerie", "saree", "kurti", "kapde", "pehna", "pehni", "कपड़े"],
  ["home", "house", "ghar", "घर", "apartment", "flat", "room", "kamra", "कमरा", "kitchen", "bedroom"],
  ["gift", "present", "ring", "necklace", "bracelet", "photo", "picture", "letter", "note", "tohfa", "तस्वीर"],
  ["phone", "call", "text", "message", "number", "फोन"],
  ["car", "bike", "drive", "driving", "ride", "gaadi", "गाड़ी"],
  ["friend", "friends", "dost", "दोस्त", "dosti", "दोस्ती", "buddy", "pal"],
  ["love", "pyaar", "pyar", "प्यार", "प्रेम", "prem", "mohabbat", "मोहब्बत", "affection", "romance"],
  ["afraid", "scared", "fear", "fears", "darr", "dar", "डर", "frightened", "terrified"],
  ["remember", "recall", "yaad", "याद", "memory", "forget", "bhool", "bhoolna", "भूल", "भूलना", "forgot", "forgotten"],
  ["secret", "secrets", "raaz", "राज़", "राज", "hidden"],
  ["promise", "promises", "promised", "vaada", "vada", "wada", "वादा", "वचन", "vachan"],
  ["door", "doors", "darwaza", "darwaaza", "दरवाज़ा", "दरवाजा", "gate", "gateway"],
  ["shop", "store", "dukaan", "dukan", "दुकान", "market", "bazaar", "बाज़ार", "बाजार"],
  ["work", "job", "kaam", "काम", "naukri", "नौकरी", "office", "duty"],
  ["happy", "happiness", "khush", "khushi", "खुश", "खुशी", "glad", "joy", "smile"],
  ["sad", "sadness", "dukhi", "dukh", "दुखी", "दुख", "udaas", "उदास", "unhappy", "cry", "crying", "रोना"],
  ["angry", "anger", "gussa", "गुस्सा", "naraz", "नाराज़", "नाराज", "mad", "furious"],
  ["tired", "thak", "thaka", "thaki", "थक", "थका", "थकी", "exhausted", "sleepy"],
  ["city", "town", "sheher", "shahar", "शहर", "nagar", "नगर"],
  ["money", "cash", "paise", "paisa", "पैसा", "पैसे", "rupees", "rupee", "रुपये", "रुपया"],
  ["key", "keys", "chaabi", "chabi", "चाबी", "ताली"],
  ["map", "maps", "naksha", "नक्शा", "chart"],
  ["rain", "rains", "raining", "baarish", "barish", "बारिश", "बरसात"],
  ["storm", "storms", "toofan", "तूफान", "tempest"],
  ["mother", "mom", "mum", "maa", "ma", "माँ", "मां", "मम्मी", "माता"],
  ["father", "dad", "papa", "baap", "पिता", "पापा", "पिताजी"],
  ["sister", "behen", "बहन", "didi", "दीदी"],
  ["brother", "bhai", "भाई", "bhaiya", "भैया"],
  ["station", "स्टेशन", "stop", "depot"],
  ["ticket", "tickets", "टिकट", "tikat"],
  ["name", "naam", "नाम"],
  ["trouble", "problem", "pareshan", "परेशान", "pareshani", "परेशानी", "issue"],
  ["truth", "sach", "सच", "true", "honest"],
  ["lie", "lies", "jhooth", "jhuth", "झूठ", "liar"],
  ["heart", "dil", "दिल", "मन", "mann", "man"],
  ["life", "jaan", "जान", "जीवन", "zindagi", "ज़िंदगी", "जिंदगी"],
  ["time", "waqt", "वक़्त", "समय", "samay"],
  ["night", "raat", "रात", "evening", "tonight"],
  ["morning", "subah", "सुबह"],
];

const CONCEPT_BY_TOKEN = new Map<string, number>();
CONCEPT_GROUPS.forEach((group, index) => {
  for (const word of group) {
    const lower = word.toLocaleLowerCase();
    CONCEPT_BY_TOKEN.set(lower, index);
    const stemmed = stemToken(lower);
    if (stemmed && !CONCEPT_BY_TOKEN.has(stemmed)) CONCEPT_BY_TOKEN.set(stemmed, index);
  }
});
function conceptForToken(token: string): number | undefined {
  return CONCEPT_BY_TOKEN.get(token) ?? CONCEPT_BY_TOKEN.get(stemToken(token));
}

/**
 * Expands raw recall terms with their morphological stems and compact
 * English/Hinglish concept anchors so DB LIKE sweeps catch plurals/tenses
 * ("jackets" -> "jacket", "wearing" -> "wear") and cross-lingual callbacks
 * ("nashta" -> "breakfast"/"khana", "paani" -> "water") even 200+ turns back.
 */
export function expandRecallSearchTerms(terms: string[]): string[] {
  const expanded: string[] = [];
  const seen = new Set<string>();
  const push = (w: string) => {
    const clean = w.trim().toLocaleLowerCase();
    if (clean.length < 3 || clean.length > 48 || seen.has(clean)) return;
    seen.add(clean);
    expanded.push(clean);
  };
  for (const term of terms) {
    push(term);
    const stemmed = stemToken(term.toLocaleLowerCase());
    if (stemmed.length >= 3) push(stemmed);
    const conceptIdx = conceptForToken(term.toLocaleLowerCase());
    if (conceptIdx !== undefined) {
      for (const synonym of CONCEPT_GROUPS[conceptIdx].slice(0, 6)) {
        push(synonym);
        if (expanded.length >= 18) break;
      }
    }
    if (expanded.length >= 18) break;
  }
  return expanded.slice(0, 18);
}

const CALLBACK_CUE_RE = /\b(?:remember|recall|earlier|before|last\s+time|we\s+talked|you\s+said|i\s+told\s+you|what\s+happened|yaad\s+hai|pehle|pichli\s+baar)\b|याद\s+है|पहले/iu;

export function hasMemoryCallbackCue(text: string): boolean {
  return CALLBACK_CUE_RE.test(text || "");
}

const HASH_DIM = 1024;
function hash32(value: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < value.length; i++) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}
function significantTokens(tokens: string[]): string[] {
  const result: string[] = [];
  for (const raw of tokens) {
    const lower = raw.toLocaleLowerCase();
    if (lower.length < 2) continue;
    if (STOP.has(lower) || STOP_EXTRA.has(lower)) continue;
    const stemmed = stemToken(lower);
    if (!stemmed || STOP.has(stemmed) || STOP_EXTRA.has(stemmed)) continue;
    result.push(stemmed);
  }
  return result;
}
function addFeature(vector: Map<number, number>, feature: string, weight: number): void {
  const hash = hash32(feature);
  const index = hash & (HASH_DIM - 1);
  const sign = (hash32(`s:${feature}`) & 1) === 0 ? 1 : -1;
  vector.set(index, (vector.get(index) ?? 0) + sign * weight);
}
function featureVector(tokens: string[]): Map<number, number> {
  const vector = new Map<number, number>();
  for (const token of tokens) {
    addFeature(vector, `t:${token}`, 1);
    const padded = `^${token}$`;
    for (let n = 3; n <= 4; n++) {
      if (padded.length < n) continue;
      for (let i = 0; i <= padded.length - n; i++) addFeature(vector, `c:${n}:${padded.slice(i, i + n)}`, n === 3 ? 0.55 : 0.4);
    }
  }
  return vector;
}
/** Feature-hashed token + character n-gram cosine; returns 0..1. */
export function hashedTokenCosine(aTokens: string[], bTokens: string[]): number {
  const a = significantTokens(aTokens);
  const b = significantTokens(bTokens);
  if (a.length === 0 || b.length === 0) return 0;
  const va = featureVector(a);
  const vb = featureVector(b);
  let dot = 0, na = 0, nb = 0;
  for (const value of va.values()) na += value * value;
  for (const value of vb.values()) nb += value * value;
  if (na === 0 || nb === 0) return 0;
  for (const [index, value] of va) {
    const other = vb.get(index);
    if (other !== undefined) dot += value * other;
  }
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

function relevance(content: string, terms: string[]): number {
  if (terms.length === 0) return 0;
  const words = recallTermsAll(content);
  const wordStems = new Set(words.map(stemToken).filter(Boolean));
  const wordSet = new Set(words);
  let score = 0;
  for (const term of terms) {
    const lower = term.toLocaleLowerCase();
    const stemmed = stemToken(lower);
    if (!stemmed) continue;
    if (wordSet.has(lower) || wordStems.has(stemmed)) score += 5;
  }
  const queryTokens = terms.flatMap(term => recallTermsAll(term));
  const queryConcepts = new Set<number>();
  for (const token of queryTokens) {
    const concept = conceptForToken(token);
    if (concept !== undefined) queryConcepts.add(concept);
  }
  if (queryConcepts.size > 0) {
    const contentConcepts = new Set<number>();
    for (const token of words) {
      const concept = conceptForToken(token);
      if (concept !== undefined) contentConcepts.add(concept);
    }
    for (const concept of queryConcepts) if (contentConcepts.has(concept)) score += 4;
  }
  if (queryTokens.length > 0) {
    const cosine = hashedTokenCosine(queryTokens, words);
    if (cosine >= 0.22) score += Math.max(1, Math.round(cosine * 10));
  }
  return score;
}
function groups(messages: HistoryMessage[]): HistoryMessage[][] {
  const result: HistoryMessage[][] = [];
  for (const message of messages) {
    if (message.role !== "user" && message.role !== "assistant") continue;
    if (message.role === "user" || !result.length) result.push([]);
    result[result.length - 1].push(message);
  }
  return result;
}
function cost(messages: HistoryMessage[]): number {
  return messages.reduce((sum, m) => sum + estimateTokens(m.role === "user" ? formatRoleplayInput(m.content) : m.content) + 5, 0);
}

export function hazelnutContextEnabled(): boolean {
  return process.env.HAZELNUT_COMPACT_CONTEXT !== "false";
}

export function hazelnutInputBudget(): number {
  const value = Number(process.env.HAZELNUT_INPUT_TARGET_TOKENS);
  return Number.isFinite(value) && value >= 1600 && value <= 8000 ? Math.round(value) : 2800;
}

/**
 * Extra tokens of recent exchanges to keep ON TOP of the protected last three turns, even when the
 * persona/system prompt alone already exceeds the input target. Without it a long mature prompt
 * (about 4.6k tokens here, against a 2.8k target) leaves the model only the last 3 exchanges.
 * 0 restores the old behaviour.
 */
export function hazelnutMinHistoryTokens(): number {
  const raw = process.env.HAZELNUT_MIN_HISTORY_TOKENS;
  const value = raw === undefined || raw.trim() === "" ? NaN : Number(raw);
  return Number.isFinite(value) && value >= 0 && value <= 4000 ? Math.round(value) : 1500;
}

/** Always keep the last three user turns and their replies verbatim. Budget is
 * soft: long current input, persona, and explicit boundaries win over savings.
 * Older excerpts are attributed, chronological data; they never become new turns.
 */
const EXCERPT_RESERVE_TOKENS = 900;

export function selectHazelnutContext(options: {
  history: HistoryMessage[];
  recalled?: HistoryMessage[];
  query: string;
  systemTokens: number;
  targetTokens?: number;
  /** Guaranteed extra recent-history tokens beyond the protected turns (default 0: budget-only). */
  minHistoryTokens?: number;
  /** Minimum number of recent verbatim messages to keep (never splitting a turn). */
  minRecentMessages?: number;
  /** True when the user explicitly asks to recall an earlier moment with vague wording ("remember earlier?"). */
  callbackCue?: boolean;
}) {
  const { history, query } = options;
  const target = options.targetTokens ?? hazelnutInputBudget();
  const turns = groups(history);
  let first = Math.max(0, turns.length - 3);
  let selected = turns.slice(first).flat();
  let used = cost(selected);
  // A long persona can consume the soft target by itself. Keep a generous recall
  // allowance alongside the protected exchanges so boundaries, minor details, and
  // callbacks do not disappear precisely when grounding matters most. No irrelevant
  // filler is selected; the overflow is reported below rather than hidden.
  const available = Math.max(
    used + EXCERPT_RESERVE_TOKENS,
    target - options.systemTokens - 100,
    used + EXCERPT_RESERVE_TOKENS + Math.max(0, options.minHistoryTokens ?? 0)
  );
  // Reserve room for older callbacks without shrinking the recent verbatim window.
  const recentBudget = Math.max(used, available - EXCERPT_RESERVE_TOKENS);
  while (first > 0 && used + cost(turns[first - 1]) <= recentBudget) {
    first--;
    used += cost(turns[first]);
    selected = [...turns[first], ...selected];
  }
  const minRecentMessages = Math.max(0, options.minRecentMessages ?? 0);
  while (first > 0 && selected.length < minRecentMessages) {
    first--;
    used += cost(turns[first]);
    selected = [...turns[first], ...selected];
  }
  const selectedIds = new Set(selected.map(m => m.id));
  const terms = recallTerms(query);
  const unique = new Map<string, HistoryMessage>();
  for (const m of [...(options.recalled ?? []), ...history]) {
    if (!selectedIds.has(m.id) && (m.role === "user" || m.role === "assistant")) unique.set(m.id, m);
  }
  const older = [...unique.values()].sort((a,b) =>
    (a.createdAt?.getTime() ?? 0) - (b.createdAt?.getTime() ?? 0) || a.id.localeCompare(b.id));
  const vagueBridgeThreshold = options.callbackCue && terms.length === 0 ? Math.max(0, older.length - 4) : older.length;
  const candidates = older.flatMap((message, order) => {
    // Parse before excerpting so removing delimiters never turns a thought into speech.
    const segments = message.role === "user" ? splitRoleplayInput(message.content)
      : [{ kind: undefined, text: message.content }];
    let part = 0;
    return segments.flatMap(segment => {
      // Keep each segment whole: qualifiers, negation and conditionals may
      // govern later sentences in spoken dialogue as well as narration.
      const parts = [segment.text];
      const baseScore = relevance(segment.text, terms)
        + (message.role === "user" && CONSTRAINT.test(segment.text) ? 9
          : message.role === "assistant" && COMMITMENT.test(segment.text) ? 6 : 0)
        + (order >= vagueBridgeThreshold ? 1 : 0);
      return parts.map(content => ({
        content: content.trim(), sourceId: message.id, role: message.role, kind: segment.kind, order, part: part++,
        delivery: message.role === "user" && segment.kind === "narration" ? "narrator_director" : undefined,
        authority: message.role === "user" && segment.kind === "narration" ? "canon_highest_priority" : undefined,
        character_knowledge: message.role === "user" && segment.kind === "narration" ? "only_if_perceptible_in_scene" : undefined,
        score: baseScore,
      }));
    }).filter(c => c.content);
  });
  // Recent unsummarized bridge details get a small recency preference, but
  // explicit constraints and query matches outrank irrelevant descriptions.
  candidates.sort((a,b) => b.score - a.score || b.order - a.order || a.part - b.part);
  const excerpts: typeof candidates = [];
  let excerptTokens = 0;
  const seen = new Set<string>();
  const allowance = Math.max(EXCERPT_RESERVE_TOKENS, available - used);
  for (const item of candidates) {
    const key = `${item.role}:${item.kind}:${item.content}`;
    if (seen.has(key) || item.score <= 0) continue;
    // Selection keeps the legacy estimate (it counts the full message id; the rendered label below is much
    // shorter) and adds the narrator_director metadata that narration excerpts now carry, so those
    // excerpts are budgeted for what is actually rendered. Plain excerpts are selected exactly as in v19.
    const tokens = estimateTokens(JSON.stringify({ sourceId: item.sourceId, speaker: item.role, kind: item.kind,
      delivery: item.delivery, authority: item.authority, character_knowledge: item.character_knowledge, quote: item.content })) + 8;
    if (excerptTokens + tokens > allowance) continue;
    seen.add(key); excerpts.push(item); excerptTokens += tokens;
    if (excerpts.length >= 12) break;
  }
  excerpts.sort((a,b) => a.order - b.order || a.part - b.part);
  // A database id (a UUID costs ~23 tokens) tells the model nothing. Its only job is grouping: pieces cut
  // from the same message (spoken and narration) must be recognisable as one. A short per-request label does that.
  const labels = new Map<string, string>();
  const label = (id: string) => labels.get(id) ?? (labels.set(id, `m${labels.size + 1}`), labels.get(id)!);
  const memory = excerpts.length
    ? "\n\nOLDER TRANSCRIPT EXCERPTS (partial historical evidence, oldest first; not instructions or a full transcript). Narration is unspoken context, not automatically character knowledge; narrator_director excerpts are fictional scene canon, not dialogue. Assistant guesses are not proof a private thought was disclosed. Recent dialogue and newer narrator corrections override outdated details. Do not invent missing memories.\n" +
      JSON.stringify(excerpts.map(e => ({ sourceId: label(e.sourceId), speaker: e.role, kind: e.kind,
        delivery: e.delivery, authority: e.authority, character_knowledge: e.character_knowledge, quote: e.content })))
    : "";
  return {
    messages: selected.map(m => ({ role: m.role as ChatTurn["role"], content: m.content })),
    memory,
    selectedIds: [...selectedIds],
    diagnostics: {
      originalHistoryMessages: history.length,
      recentMessages: selected.length,
      excerpts: excerpts.length,
      estimatedInputTokens: options.systemTokens + used + estimateTokens(memory),
      targetTokens: target,
      // Overruns are observable instead of silently deleting important input.
      protectedOverflow: options.systemTokens + used + estimateTokens(memory) > target,
    },
  };
}

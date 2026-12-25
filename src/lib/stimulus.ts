import { isPhysicalImpactOnPersona, splitRoleplayInput } from "./roleplayInput";

/**
 * Deterministic detection of something that physically happens to the persona
 * in the user's latest turn. It only adds a short note when there IS a stimulus,
 * and the note asks for a vivid, natural bodily and vocal reaction instead of a
 * fixed stock "Ah!/Ow!" or muted silence.
 */
export type Stimulus = "impact" | "touch" | "startle" | "temperature" | "comfort";

export type StimulusDetail = {
  kind: Stimulus;
  ongoing: boolean;
  snippet: string;
};

// Polite conversational lead-ins that should never suppress a real action that follows.
const POLITE_LEADIN_RE = /\bif\s+(?:you|u)\s+(?:don'?t|do\s+not)\s+mind\b/gi;

// Negation / hypothetical markers checked locally before an action verb (not across
// unrelated clauses like "i squeeze her ass, you like that?" or "slap her ass not too hard").
const LOCAL_NEGATION_RE = /\b(?:not|never|don'?t|do\s+not|won'?t|wouldn'?t|will|gonna|going\s+to|want(?:s)?\s+to|could|would|might|almost|nearly|pretend\w*|imagin\w*|dream\w*|tries\s+to|trying\s+to|if\s+(?:i|we|he|she|they)|nahi|nahin|mat|agar|socha|sochta|sochti)\b/i;
const HINDI_FUTURE_RE = /\b(?:dunga|doonga|dungi|doongi|marunga|maarunga|marungi|maarungi|lagaunga|lagaungi)\b/i;
const QUESTION_ACTION_LEAD_RE = /^\s*(?:can|could|may|should|would|will|do|did|agar)\s+(?:i|we|you)\b/i;

const HINGLISH: [Stimulus, RegExp][] = [
  ["impact", /\b(?:thappad|chaata|mukka|ghoosa|laat|dhakka|chutki)\b.{0,20}\b(?:maar\w*|mar\w*|deta|deti|diya|jad\w*|lagaa?\w*|kaat\w*)\b|\b(?:maarta|maarti|maara|peeta|peetta)\s+(?:hu|hoon|hun|hai)\b/i],
  ["temperature", /\b(?:thanda|thande|garam)\s+(?:paani|pani|chai|coffee)\b.{0,20}\b(?:daal\w*|dal\w*|phenk\w*|fenk\w*|gira\w*)\b/i],
  ["startle", /\b(?:achanak|zor\s+se)\b.{0,30}\b(?:chilla\w*|pakad\w*|dara\w*|bajaa?\w*|kheench\w*)\b|\bbhoo+!|\bdara\s+(?:deta|deti|diya)\b/i],
  ["comfort", /\bgale\s+(?:laga\w*|lag\w*)\b|\bsir\s+(?:pe|par)\s+haath\b/i],
  ["touch", /\b(?:pakad\w*|daba\w*|chhoo\w*|choo\w*|choom\w*|kiss\s+kar\w*|kheench\w*|sehla\w*)\b.{0,24}\b(?:usko|uska|uski|tumhe|tumhara|tujhe|kamar|haath|gaal|honth|gardan)\b|\b(?:kamar|haath|gaal|honth|gardan)\s+(?:pakad\w*|daba\w*|choom\w*|chhoo\w*|sehla\w*)\b/i],
];
const ENGLISH: [Stimulus, RegExp][] = [
  ["temperature", /\b(?:pour|splash|throw|dump|spill)\w*\b.{0,25}\b(?:cold|ice|icy|hot)\b.{0,15}\b(?:on|over|at)\s+(?:you|your|her|him|them)\b|\b(?:press|put|place)\w*\b.{0,20}\b(?:ice|cold \w+)\b.{0,20}\b(?:you|your|her|his)\b/i],
  ["startle", /\b(?:suddenly|without warning)\b.{0,30}\b(?:grabs?|shouts?|yells?|screams?|bangs?|slams?)\b|\b(?:jumps? out at|sneaks? up (?:on|behind)|startles?|scares?)\s+(?:you|her|him|them)\b|\b(?:loud bang|thunder cracks?|glass shatters?)\b/i],
  ["comfort", /\b(?:hugs?|hugging|ruffles?)\s+(?:you|your|her|him|them)\b|\bpats?\s+(?:you|your|her|him|them)(?!\s+(?:ass|butt|chest|breasts?|boobs?|thighs?))\b|\b(?:holds?|takes?)\s+(?:your|her|his)\s+hand\b/i],
];

const TOUCH_VERB = "(?:grab|squeez|grop|fondl|kiss|caress|strok|rub|cup|touch|grip|clutch|pull|yank|tug|knead|massag|lick|nibbl|suck|trac|pat)";
const TOUCH_ADVERB = "(?:(?:playfully|lightly|gently|softly|firmly|tightly|hard|slowly|roughly|closely)\\s+)?";
const ONGOING_TOUCH_RE = /\b(?:squeez(?:e|es|ed|ing)|grab(?:s|bed|bing)?|grop(?:e|es|ed|ing)|fondl(?:e|es|ed|ing)|hold(?:s|ing)?|held|caress(?:es|ed|ing)?|strok(?:e|es|ed|ing)|rub(?:s|bed|bing)?|knead(?:s|ed|ing)?|massag(?:e|es|ed|ing)|press(?:es|ed|ing)?|grind(?:s|ing)?|hands?\s+(?:on|around|over|under|up|down|between|inside)|keep\s+\w+ing)\b/i;

function targetPattern(characterName = ""): string {
  const names = characterName.toLowerCase().split(/\s+/)
    .map(w => w.replace(/[^\p{L}\p{N}'\u2019-]/gu, ""))
    .filter(w => [...w].length >= 3)
    .map(w => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return `(?:her|him|them|you|your${names.length ? `|${names.join("|")}` : ""})`;
}

function matchDirectPhysicalTouch(clause: string, characterName = ""): RegExpExecArray | null {
  const target = targetPattern(characterName);
  const patterns = [
    new RegExp(`\\b${TOUCH_VERB}\\w*\\s+${TOUCH_ADVERB}(?:(?:on|onto|at)\\s+)?${target}\\b`, "i"),
    new RegExp(`\\b(?:hold|holds|holding|held)\\s+${TOUCH_ADVERB}${target}\\s+(?:close|tight|tightly|waist|hips?|ass|butt|body|against|by)\\b`, "i"),
    new RegExp(`\\b(?:press|presses|pressing|grind|grinds|grinding|brush|brushes|brushing|lean|leans|leaning)\\w*\\s+(?:myself\\s+|my\\s+\\w+\\s+)?(?:against|into|onto|on)\\s+${target}\\b`, "i"),
    new RegExp(`\\b(?:hands?|arms?|fingers?|palms?|lips?|mouth)\\s+(?:around|on|over|under|against|down|up|into|inside|between|along|across)\\s+${target}\\b`, "i"),
    new RegExp(`\\b(?:slide|slides|sliding|slid|slip|slips|slipping|run|runs|running|put|puts|putting|rest|rests|resting|wrap|wraps|wrapping)\\s+(?:my\\s+|both\\s+)?(?:hands?|arms?|fingers?|palm)\\s+(?:around|on|over|under|against|down|up|into|inside|between|along|across)\\s+${target}\\b`, "i"),
  ];
  for (const re of patterns) {
    const m = re.exec(clause);
    if (m) return m;
  }
  return null;
}

function isClauseActionNegated(clause: string, matchIndex: number): boolean {
  const cleaned = clause.replace(POLITE_LEADIN_RE, " ");
  // Re-anchor prefix relative to original index (clamped safely).
  const prefix = cleaned.slice(Math.max(0, Math.min(matchIndex, cleaned.length) - 42), Math.min(matchIndex + 1, cleaned.length));
  if (LOCAL_NEGATION_RE.test(prefix)) return true;
  if (HINDI_FUTURE_RE.test(clause)) return true;
  if (/\?/.test(clause) && (QUESTION_ACTION_LEAD_RE.test(cleaned) || /\b(?:agar|if)\b/i.test(prefix))) return true;
  // Standalone question with no declarative "I <verb>" subject (e.g. "slap her?")
  if (/\?\s*$/.test(clause) && !/\b(?:i|i'm|i am|i was)\s+\w+/i.test(cleaned.slice(0, matchIndex + 1))) return true;
  return false;
}

export function detectStimulusDetail(latestUserText: string, characterName = ""): StimulusDetail | null {
  const segments = splitRoleplayInput(latestUserText || "");
  // Evaluate segment by segment, sentence by sentence, and clause by clause so
  // "I won't argue. *I hug her*" or "i squeeze her ass, you like that?" works cleanly.
  for (const segment of segments) {
    for (const sentence of segment.text.split(/(?<=[.!?।\n])\s+|\n+/)) {
      if (!sentence.trim()) continue;
      for (const clause of sentence.split(/[,;—–]+/)) {
        const trimmed = clause.trim();
        if (!trimmed) continue;

        if (isPhysicalImpactOnPersona(trimmed, characterName)) {
          const verbMatch = /\b(?:slap|smack|spank|whack|punch|kick|shove|pinch|poke|tickl|flick|bit(?:e|es|ing)|hit(?:s|ting)?)\w*/i.exec(trimmed);
          const idx = verbMatch?.index ?? 0;
          if (!isClauseActionNegated(trimmed, idx)) {
            return { kind: "impact", ongoing: false, snippet: trimmed.slice(0, 80) };
          }
        }

        for (const [kind, pattern] of [...HINGLISH, ...ENGLISH]) {
          const m = pattern.exec(trimmed);
          if (m && !isClauseActionNegated(trimmed, m.index)) {
            return {
              kind,
              ongoing: kind === "touch" && ONGOING_TOUCH_RE.test(trimmed),
              snippet: trimmed.slice(0, 80),
            };
          }
        }

        const touchMatch = matchDirectPhysicalTouch(trimmed, characterName);
        if (touchMatch && !isClauseActionNegated(trimmed, touchMatch.index)) {
          return {
            kind: "touch",
            ongoing: ONGOING_TOUCH_RE.test(trimmed),
            snippet: trimmed.slice(0, 80),
          };
        }
      }
    }
  }
  return null;
}

export function detectStimulus(latestUserText: string, characterName = ""): Stimulus | null {
  return detectStimulusDetail(latestUserText, characterName)?.kind ?? null;
}

const HINT: Record<Stimulus, string> = {
  impact: "The persona has just been physically hit, pinched or shoved",
  touch: "The user just made direct physical contact with the persona",
  startle: "Something has just startled the persona",
  temperature: "The persona has just felt a sharp temperature change",
  comfort: "The persona has just been offered a comforting touch",
};

export function buildStimulusNote(latestUserText: string, characterName = ""): string {
  const detail = detectStimulusDetail(latestUserText || "", characterName);
  if (!detail) return "";
  if (detail.kind === "touch") {
    const ongoingCue = detail.ongoing
      ? " Their hand/grip is still on the persona right now — maintain active tactile awareness of that touch throughout the reply (leaning into it, shifting under their fingers, catching their wrist, arching, or pushing back) rather than acting like the touch vanished."
      : "";
    return `${HINT.touch}. Open by showing the immediate bodily sensation and reflex at the exact spot touched (muscles tensing or yielding, skin warming, breath catching or hitching, posture shifting) plus a spontaneous, natural vocal reaction in character (a breathy sound, murmur, gasp, laugh, playful protest, or direct remark about what they are doing) — do not ignore the physical action or answer only the spoken line.${ongoingCue} Keep the reaction sized to the intensity and natural to this persona's voice, without reusing the same stock sound.`;
  }
  return `${HINT[detail.kind]}. Let that register first, in the way this particular person would and sized to the force: a sound, a flinch, a sharp breath, a word, going still, a laugh or nothing audible are all valid. A light touch gets a small reaction. Do not default to "Ah!" or "Ow!", and do not reuse the reaction from your recent replies. Then carry on in character.`;
}

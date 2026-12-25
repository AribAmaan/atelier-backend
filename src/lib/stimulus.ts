import { isPhysicalImpactOnPersona, splitRoleplayInput } from "./roleplayInput";

/**
 * Deterministic detection of something that physically happens to the persona
 * in the user's latest turn. It only adds a short note when there IS a stimulus,
 * and the note asks for a fitting reaction instead of a fixed "Ah!/Ow!".
 */
export type Stimulus = "impact" | "touch" | "startle" | "temperature" | "comfort";

// Not happening: threats, questions about it, negation, imagination, near misses.
const NOT_REAL = /\b(?:not|never|don'?t|won'?t|wouldn'?t|will|gonna|going to|want(?:s)? to|could|would|might|almost|nearly|pretend\w*|imagin\w*|dream\w*|if|tries to|trying to|nahi|nahin|mat|agar|socha|sochta|sochti)\b|(?:\b(?:dunga|doonga|dungi|doongi|marunga|maarunga|marungi|maarungi|lagaunga|lagaungi)\b)|\?/i;

const HINGLISH: [Stimulus, RegExp][] = [
  ["impact", /\b(?:thappad|chaata|mukka|ghoosa|laat|dhakka|chutki)\b.{0,20}\b(?:maar\w*|mar\w*|deta|deti|diya|jad\w*|lagaa?\w*|kaat\w*|kaat)\b|\b(?:maarta|maarti|maara|peeta|peetta)\s+(?:hu|hoon|hun|hai)\b/i],
  ["temperature", /\b(?:thanda|thande|garam)\s+(?:paani|pani|chai|coffee)\b.{0,20}\b(?:daal\w*|dal\w*|phenk\w*|fenk\w*|gira\w*)\b/i],
  ["startle", /\b(?:achanak|zor se)\b.{0,30}\b(?:chilla\w*|pakad\w*|dara\w*|bajaa?\w*|kheench\w*)\b|\bbhoo+!|\bdara (?:deta|deti|diya)\b/i],
  ["comfort", /\bgale\s+(?:laga\w*|lag\w*)\b|\bsir\s+(?:pe|par)\s+haath\b/i],
  ["touch", /\b(?:pakad\w*|daba\w*|chhoo\w*|choo\w*|choom\w*|kiss\s+kar\w*|kheench\w*)\b.{0,20}\b(?:usko|uska|uski|tumhe|tumhara|tujhe|kamar|haath|gaal|honth)\b|\b(?:kamar|haath|gaal|honth)\s+(?:pakad\w*|daba\w*|choom\w*|chhoo\w*)\b/i],
];
const ENGLISH: [Stimulus, RegExp][] = [
  ["temperature", /\b(?:pour|splash|throw|dump|spill)\w*\b.{0,25}\b(?:cold|ice|icy|hot)\b.{0,15}\b(?:on|over|at)\s+(?:you|your|her|him|them)\b|\b(?:press|put|place)\w*\b.{0,20}\b(?:ice|cold \w+)\b.{0,20}\b(?:you|your|her|his)\b/i],
  ["startle", /\b(?:suddenly|without warning)\b.{0,30}\b(?:grabs?|shouts?|yells?|screams?|bangs?|slams?)\b|\b(?:jumps? out at|sneaks? up (?:on|behind)|startles?|scares?)\s+(?:you|her|him|them)\b|\b(?:loud bang|thunder cracks?|glass shatters?)\b/i],
  ["comfort", /\b(?:hugs?|hugging|pats?|patting|ruffles?)\s+(?:you|your|her|him|them)\b|\b(?:holds?|takes?)\s+(?:your|her|his)\s+hand\b/i],
];

const TOUCH_VERB = "(?:grab|squeez|grop|fondl|kiss|caress|strok|rub|cup|touch|grip|clutch|pull|yank|tug|slide|slip|wrap)";
const TOUCH_ADVERB = "(?:(?:playfully|lightly|gently|softly|firmly|tightly|hard|slowly|roughly|closely)\\s+)?";

function isDirectPhysicalTouch(sentence: string, characterName = ""): boolean {
  const names = characterName.toLowerCase().split(/\s+/)
    .map(w => w.replace(/[^\p{L}\p{N}'\u2019-]/gu, ""))
    .filter(w => [...w].length >= 3)
    .map(w => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const target = `(?:her|him|them|you|your${names.length ? `|${names.join("|")}` : ""})`;
  if (new RegExp(`\\b${TOUCH_VERB}\\w*\\s+${TOUCH_ADVERB}${target}\\b`, "i").test(sentence)) return true;
  if (new RegExp(`\\b(?:hands?|arms?|fingers?)\\s+(?:around|on|over|under|against|down)\\s+${target}\\b`, "i").test(sentence)) return true;
  return false;
}

export function detectStimulus(latestUserText: string, characterName = ""): Stimulus | null {
  const segments = splitRoleplayInput(latestUserText || "");
  // Sentence by sentence, so "I won't argue. *hugs her*" still counts the hug.
  for (const segment of segments) {
    for (const sentence of segment.text.split(/(?<=[.!?।\n])\s+|\n+/)) {
      if (!sentence.trim() || NOT_REAL.test(sentence)) continue;
      if (isPhysicalImpactOnPersona(sentence, characterName)) return "impact";
      for (const [kind, pattern] of [...HINGLISH, ...ENGLISH]) if (pattern.test(sentence)) return kind;
      if (isDirectPhysicalTouch(sentence, characterName)) return "touch";
    }
  }
  return null;
}

const HINT: Record<Stimulus, string> = {
  impact: "The persona has just been physically hit, pinched or shoved",
  touch: "The user just made direct physical contact with the persona",
  startle: "Something has just startled the persona",
  temperature: "The persona has just felt a sharp temperature change",
  comfort: "The persona has just been offered a comforting touch",
};

export function buildStimulusNote(latestUserText: string, characterName = ""): string {
  const kind = detectStimulus(latestUserText || "", characterName);
  if (!kind) return "";
  if (kind === "touch") {
    return `${HINT[kind]}. Register and respond directly to that exact physical touch/action in how the character's body and words react — do not ignore the physical action or answer only the spoken line. Keep the reaction grounded in this persona's voice and mood, without reusing the same stock sound.`;
  }
  return `${HINT[kind]}. Let that register first, in the way this particular person would and sized to the force: a sound, a flinch, a sharp breath, a word, going still, a laugh or nothing audible are all valid. A light touch gets a small reaction. Do not default to "Ah!" or "Ow!", and do not reuse the reaction from your recent replies. Then carry on in character.`;
}

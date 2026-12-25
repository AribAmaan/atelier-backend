import { isPhysicalImpactOnPersona, splitRoleplayInput } from "./roleplayInput";

/**
 * Deterministic detection of something that physically happens to the persona
 * in the user's latest turn. It only adds a short note when there IS a stimulus,
 * and the note asks for a vivid, natural bodily and vocal reaction instead of a
 * fixed stock "Ah!/Ow!" or muted silence.
 */
export type Stimulus = "impact" | "touch" | "startle" | "temperature" | "comfort";

export type StimulusScenario =
  | "intimate_impact"
  | "sharp_impact"
  | "playful_impact"
  | "intimate_touch"
  | "tender_touch"
  | "general";

export type StimulusDetail = {
  kind: Stimulus;
  ongoing: boolean;
  intimate: boolean;
  scenario: StimulusScenario;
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
  ["touch", /\b(?:pakad\w*|daba\w*|masal\w*|chhoo\w*|choo\w*|choom\w*|chum\w*|pappi\s+(?:de\w*|le\w*|kar\w*)|kiss\s+kar\w*|kheench\w*|sehla\w*|chaat\w*|chat\w*|choos\w*|chus\w*|ragad\w*|ghis\w*|chipak\w*|ungli\s+(?:kar\w*|daal\w*)|chod\w*|thok\w*|pel\w*|ghusa\w*|haath\s+(?:pher\w*|daal\w*|rakh\w*)|andar\s+daal\w*)\b.{0,28}\b(?:usko|uska|uski|uske|isko|iska|iski|tumhe|tumhara|tumhari|tujhe|teri|tera|kamar|haath|gaal|honth|hoth|gardan|gaand|gand|chuchi\w*|chhati|seena|nabhi|naabhi|jaangh\w*|taang\w*|chut|choot|phuddi|fuddi|lund|lauda|loda|kapde|kurti|blouse|saari|saree|salwar|dupatta|bra|panty|boobs?|ass|thighs?|nipples?)\b|\b(?:kamar|haath|gaal|honth|hoth|gardan|gaand|gand|chuchi\w*|chhati|seena|nabhi|naabhi|jaangh\w*|taang\w*|chut|choot|phuddi|fuddi|lund|lauda|loda|kapde|kurti|blouse|saari|saree|salwar|dupatta|bra|panty)\s+(?:pakad\w*|daba\w*|masal\w*|choom\w*|chum\w*|chhoo\w*|choo\w*|sehla\w*|chaat\w*|chat\w*|choos\w*|chus\w*|ragad\w*|ghis\w*|khol\w*|utaar\w*|utar\w*|hata\w*|maar\w*)\b|\b(?:chod(?:ta|ti|raha|rahi|diya|deta|deti)|chudai|chudwa\w*|chatai|chusai|gaand\s+maar\w*)\b/i],
];
const ENGLISH: [Stimulus, RegExp][] = [
  ["temperature", /\b(?:pour|splash|throw|dump|spill)\w*\b.{0,25}\b(?:cold|ice|icy|hot)\b.{0,15}\b(?:on|over|at)\s+(?:you|your|her|him|them)\b|\b(?:press|put|place)\w*\b.{0,20}\b(?:ice|cold \w+)\b.{0,20}\b(?:you|your|her|his)\b/i],
  ["startle", /\b(?:suddenly|without warning)\b.{0,30}\b(?:grabs?|shouts?|yells?|screams?|bangs?|slams?)\b|\b(?:jumps? out at|sneaks? up (?:on|behind)|startles?|scares?)\s+(?:you|her|him|them)\b|\b(?:loud bang|thunder cracks?|glass shatters?)\b/i],
  ["comfort", /\b(?:hugs?|hugging|ruffles?)\s+(?:you|your|her|him|them)\b|\bpats?\s+(?:you|your|her|him|them)(?!\s+(?:ass|arse|butt|booty|chest|breasts?|boobs?|boobies|tits?|titties|thighs?|groin|crotch|pussy|clit|cunt|cock|dick|bulge|panties|bra|lingerie))\b|\b(?:holds?|takes?)\s+(?:your|her|his)\s+hand\b/i],
];

const TOUCH_VERB = "(?:grab(?:s|bed|bing)?|squeez(?:e|es|ed|ing)|grop(?:e|es|ed|ing)|fondl(?:e|es|ed|ing)|kiss(?:es|ed|ing)?|smooch(?:es|ed|ing)?|peck(?:s|ed|ing)?|caress(?:es|ed|ing)?|strok(?:e|es|ed|ing)|rub(?:s|bed|bing)?|cup(?:s|ped|ping)?|touch(?:es|ed|ing)?|grip(?:s|ped|ping)?|clutch(?:es|ed|ing)?|cradl(?:e|es|ed|ing)|pull(?:s|ed|ing)?|yank(?:s|ed|ing)?|tug(?:s|ged|ging)?|knead(?:s|ed|ing)?|massag(?:e|es|ed|ing)|lick(?:s|ed|ing)?|nibbl(?:e|es|ed|ing)|suck(?:s|ed|ing)?|suckl(?:e|es|ed|ing)|slurp(?:s|ed|ing)?|trac(?:e|es|ed|ing)|pat(?:s|ted|ting)?|teas(?:e|es|ed|ing)|tweak(?:s|ed|ing)?|nuzzl(?:e|es|ed|ing)|graz(?:e|es|ed|ing)|straddl(?:e|es|ed|ing)|mount(?:s|ed|ing)?|rid(?:e|es|ing)|thrust(?:s|ed|ing)?|grind(?:s|ing)?|hump(?:s|ed|ing)?|rut(?:s|ted|ting)?|fuck(?:s|ed|ing)?|shag(?:s|ged|ging)?|screw(?:s|ed|ing)?|finger(?:s|ed|ing)?|fist(?:s|ed|ing)?|penetrat(?:e|es|ed|ing)|pound(?:s|ed|ing)?|rail(?:s|ed|ing)?|ram(?:s|med|ming)?|plow(?:s|ed|ing)?|plough(?:s|ed|ing)?|drill(?:s|ed|ing)?|pump(?:s|ed|ing)?|breed(?:s|ing)?|rim(?:s|med|ming)?|deepthroat(?:s|ed|ing)?|facefuck(?:s|ed|ing)?|titfuck(?:s|ed|ing)?|tittyfuck(?:s|ed|ing)?|assfuck(?:s|ed|ing)?|peg(?:s|ged|ging)?|edg(?:e|es|ed|ing)|milk(?:s|ed|ing)?|chok(?:e|es|ed|ing)|undress(?:es|ed|ing)?|strip(?:s|ped|ping)?|unbutton(?:s|ed|ing)?|unzip(?:s|ped|ping)?|unhook(?:s|ed|ing)?|unclasp(?:s|ed|ing)?|untie(?:s|d)?|untying|expos(?:e|es|ed|ing)|bar(?:e|es|ed|ing))";
const TOUCH_ADVERB = "(?:(?:playfully|lightly|gently|softly|firmly|tightly|hard|slowly|roughly|closely|deeply|passionately|hungrily|sensually|eagerly|aggressively|wildly|tenderly)\\s+)?";
const INTIMATE_PART = "(?:ass|arse|butt|buttocks?|asscheeks?|booty|cheeks?|hips?|waist|thighs?|inner\\s+thighs?|legs?|breasts?|boobs?|boobies|tits?|titties|jugs|melons|rack|bust|chest|nipples?|nips|areolas?|cleavage|neck|collarbone|ear(?:lobe)?s?|lips?|mouth|throat|tongue|pussy|clit(?:oris)?|cunt|vagina|slit|folds|core|hole|asshole|butthole|anus|cock|dick|penis|prick|shaft|member|length|balls?|testicles?|sack|groin|crotch|bulge|lap|hair|bra|panties|knickers|underwear|thong|g-string|lingerie|corset|bodysuit|stockings|skirt|dress|shirt|top|blouse|pants|jeans|shorts|leggings|boxers|briefs|towel|robe)";
const INTIMATE_STIMULUS_RE = /\b(?:ass|arse|butt|buttocks?|asscheeks?|booty|hips?|waist|thighs?|inner\s+thighs?|breasts?|boobs?|boobies|tits?|titties|jugs|melons|rack|bust|chest|nipples?|nips|areolas?|cleavage|neck|collarbone|ear(?:lobe)?s?|lips?|pussy|clit(?:oris)?|cunt|vagina|slit|folds|core|asshole|butthole|anus|cock|dick|penis|prick|shaft|balls?|testicles?|groin|crotch|bulge|bra|panties|knickers|underwear|thong|g-string|lingerie|corset|bodysuit|skirt|blouse|spank(?:s|ed|ing)?|grop(?:e|es|ed|ing)|fondl(?:e|es|ed|ing)|finger(?:s|ed|ing)?|fist(?:s|ed|ing)?|rim(?:s|med|ming)?|fuck(?:s|ed|ing)?|shag(?:s|ged|ging)?|screw(?:s|ed|ing)?|pound(?:s|ed|ing)?|rail(?:s|ed|ing)?|thrust(?:s|ed|ing)?|grind(?:s|ing)?|hump(?:s|ed|ing)?|straddl(?:e|es|ed|ing)|mount(?:s|ed|ing)?|suck(?:s|ed|ing)?|suckl(?:e|es|ed|ing)|lick(?:s|ed|ing)?|slurp(?:s|ed|ing)?|unhook(?:s|ed|ing)?|unclasp(?:s|ed|ing)?|undress(?:es|ed|ing)?|strip(?:s|ped|ping)?|cum(?:s|med|ming)?|creampie(?:s|d)?|eat(?:s|ing)?\s+(?:her|him|you)\s+out|go(?:es|ing)?\s+down\s+on|make(?:s|ing)?\s+out|feel(?:s|ing)?\s+up|gaand|gand|chuchi\w*|chhati|seena|nabhi|naabhi|jaangh\w*|chut|choot|phuddi|fuddi|lund|lauda|loda|honth|hoth|gardan|kamar|chod\w*|chudai|chudwa\w*|chatai|chusai|masal\w*|daba\w*|chaat\w*|choos\w*|ungli\s+(?:kar\w*|daal\w*))\b/i;
const PLAYFUL_IMPACT_RE = /\b(?:tickl\w*|pok(?:e|es|ed|ing)|flick(?:s|ed|ing)?)\b/i;
const FORCEFUL_IMPACT_RE = /\b(?:slap|smack|spank|whack|punch|kick|shove|pinch|bit(?:e|es|ing)|hit(?:s|ting)?|thappad|chaata|mukka|ghoosa|laat|dhakka|chutki)\w*/i;
const ONGOING_TOUCH_RE = /\b(?:squeez(?:e|es|ed|ing)|grab(?:s|bed|bing)?|grop(?:e|es|ed|ing)|fondl(?:e|es|ed|ing)|hold(?:s|ing)?|held|caress(?:es|ed|ing)?|strok(?:e|es|ed|ing)|rub(?:s|bed|bing)?|knead(?:s|ed|ing)?|massag(?:e|es|ed|ing)|press(?:es|ed|ing)?|grind(?:s|ing)?|hump(?:s|ed|ing)?|lick(?:s|ed|ing)?|suck(?:s|ed|ing)?|suckl(?:e|es|ed|ing)|kiss(?:es|ed|ing)?|smooch(?:es|ed|ing)?|nibbl(?:e|es|ed|ing)|finger(?:s|ed|ing)?|fist(?:s|ed|ing)?|thrust(?:s|ed|ing)?|rid(?:e|es|ing)|bounc(?:e|es|ing)\s+on|fuck(?:s|ed|ing)?|shag(?:s|ged|ging)?|pump(?:s|ed|ing)?|pound(?:s|ed|ing)?|rail(?:s|ed|ing)?|plow(?:s|ed|ing)?|plough(?:s|ed|ing)?|rim(?:s|med|ming)?|edg(?:e|es|ed|ing)|milk(?:s|ed|ing)?|teas(?:e|es|ed|ing)|chok(?:e|es|ed|ing)|nuzzl(?:e|es|ed|ing)|straddl(?:e|es|ed|ing)|play(?:s|ing)?\s+with|feel(?:s|ing)?\s+up|eat(?:s|ing)?\s+(?:her|him|you)\s+out|go(?:es|ing)?\s+down\s+on|hands?\s+(?:on|around|over|under|up|down|between|inside)|keep\s+\w+ing|daba\w*|masal\w*|sehla\w*|chaat\w*|choos\w*|ragad\w*|ghis\w*|chod\w*|pel\w*|thok\w*|ungli\s+(?:kar\w*|daal\w*))\b/i;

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
    new RegExp(`\\b${TOUCH_VERB}\\s+${TOUCH_ADVERB}(?:(?:on|onto|at|into|inside|off|down|up|out|aside|between)\\s+)?${target}\\b`, "i"),
    new RegExp(`\\b(?:spread(?:s|ing)?|part(?:s|ed|ing)?|play(?:s|ed|ing)?\\s+with|twist(?:s|ed|ing)?|roll(?:s|ed|ing)?)\\s+${TOUCH_ADVERB}${target}\\s+${INTIMATE_PART}\\b`, "i"),
    new RegExp(`\\b(?:blow(?:s|ing)?\\s+${target}(?!\\s+(?:up|away|off\\s+steam))|french[-\\s]kiss(?:es|ed|ing)?\\s+${target}|dry[-\\s]hump(?:s|ed|ing)?\\s+${target}|bang(?:s|ed|ing)?\\s+${target}|nail(?:s|ed|ing)?\\s+${target}|bounc(?:e|es|ed|ing)\\s+on\\s+${target}|give(?:s|ing)?\\s+${target}\\s+(?:a\\s+)?(?:head|oral|blowjob|handjob|titjob|footjob|rimjob|hickey|love\\s+bite)|feel(?:s|ing)?\\s+up\\s+${target}|make(?:s|ing)?\\s+out\\s+with\\s+${target}|go(?:es|ing)?\\s+down\\s+on\\s+${target}|eat(?:s|ing)?\\s+${target}\\s+out|suck(?:s|ed|ing)?\\s+${target}\\s+off|(?:jerk|jack|wank|tug)(?:s|ed|ing)?\\s+${target}\\s+off|pin(?:s|ned|ning)?\\s+${target}\\s+(?:down|against)|lift(?:s|ed|ing)?\\s+${target}\\s+(?:up|onto)|bend(?:s|ing)?\\s+${target}\\s+over|push(?:es|ed|ing)?\\s+(?:my\\s+)?(?:fingers?|cock|dick|penis|hand|tongue|hips?|length|shaft)\\s+(?:in|into|inside|against|between|deep\\s+inside)\\s+${target})\\b`, "i"),
    new RegExp(`\\b(?:pull|pulls|pulled|pulling|tug|tugs|tugged|tugging|yank|yanks|yanked|yanking|slide|slides|sliding|slid|slip|slips|slipped|slipping|peel|peels|peeled|peeling|push|pushes|pushed|pushing|hike|hikes|hiked|hiking|lift|lifts|lifted|lifting|rip|rips|ripped|ripping|tear|tears|tore|tearing)\\s+(?:off|down|up|aside)\\s+${target}\\s+${INTIMATE_PART}\\b`, "i"),
    new RegExp(`\\b(?:hold|holds|holding|held)\\s+${TOUCH_ADVERB}${target}\\s+(?:close|tight|tightly|down|against|by|${INTIMATE_PART})\\b`, "i"),
    new RegExp(`\\b(?:press(?:es|ed|ing)?|grind(?:s|ing)?|thrust(?:s|ed|ing)?|hump(?:s|ed|ing)?|brush(?:es|ed|ing)?|lean(?:s|ed|ing)?|rub(?:s|bed|bing)?|bury|buries|buried|burying|slam(?:s|med|ming)?|ram(?:s|med|ming)?)\\s+(?:myself\\s+|my\\s+\\w+\\s+)?(?:against|into|onto|on|inside|between|in|deep\\s+into|deep\\s+inside)\\s+${target}\\b`, "i"),
    new RegExp(`\\b(?:hands?|arms?|fingers?|palms?|lips?|mouth|tongue|cock|dick|penis|shaft|hips?|body)\\s+(?:around|on|over|under|against|down|up|into|inside|between|along|across)\\s+${target}\\b`, "i"),
    new RegExp(`\\b(?:slide|slides|sliding|slid|slip|slips|slipped|slipping|run|runs|running|put|puts|putting|rest|rests|resting|wrap|wraps|wrapped|wrapping|bury|buries|buried|burying|shove|shoves|shoved|shoving|push|pushes|pushed|pushing|sink|sinks|sank|sinking|ram|rams|rammed|ramming)\\s+(?:my\\s+|both\\s+)?(?:hands?|arms?|fingers?|palm|face|lips?|mouth|tongue|cock|dick|penis|shaft|length|tip)\\s+(?:around|on|over|under|against|down|up|into|inside|between|along|across|in|deep\\s+into|deep\\s+inside)\\s+${target}\\b`, "i"),
    new RegExp(`\\b(?:enter(?:s|ed|ing)?|penetrat(?:e|es|ed|ing)|fill(?:s|ed|ing)?|stretch(?:es|ed|ing)?|cum(?:s|med|ming)?|came|finish(?:es|ed|ing)?|nut(?:s|ted|ting)?|creampie(?:s|d)?)\\s+(?:inside|in|into|on|over|all\\s+over|deep\\s+inside)\\s+${target}\\b`, "i"),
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

function classifyImpactScenario(clause: string): { intimate: boolean; scenario: StimulusScenario } {
  const intimate = INTIMATE_STIMULUS_RE.test(clause);
  if (intimate) return { intimate: true, scenario: "intimate_impact" };
  if (PLAYFUL_IMPACT_RE.test(clause) && !FORCEFUL_IMPACT_RE.test(clause)) {
    return { intimate: false, scenario: "playful_impact" };
  }
  return { intimate: false, scenario: "sharp_impact" };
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
            const { intimate, scenario } = classifyImpactScenario(trimmed);
            return {
              kind: "impact",
              ongoing: ONGOING_TOUCH_RE.test(trimmed),
              intimate,
              scenario,
              snippet: trimmed.slice(0, 80),
            };
          }
        }

        for (const [kind, pattern] of [...HINGLISH, ...ENGLISH]) {
          const m = pattern.exec(trimmed);
          if (m && !isClauseActionNegated(trimmed, m.index)) {
            if (kind === "impact") {
              const { intimate, scenario } = classifyImpactScenario(trimmed);
              return {
                kind,
                ongoing: ONGOING_TOUCH_RE.test(trimmed),
                intimate,
                scenario,
                snippet: trimmed.slice(0, 80),
              };
            }
            const intimate = kind === "touch" && INTIMATE_STIMULUS_RE.test(trimmed);
            return {
              kind,
              ongoing: kind === "touch" && ONGOING_TOUCH_RE.test(trimmed),
              intimate,
              scenario: kind === "touch" ? (intimate ? "intimate_touch" : "tender_touch") : "general",
              snippet: trimmed.slice(0, 80),
            };
          }
        }

        const touchMatch = matchDirectPhysicalTouch(trimmed, characterName);
        if (touchMatch && !isClauseActionNegated(trimmed, touchMatch.index)) {
          const intimate = INTIMATE_STIMULUS_RE.test(trimmed);
          return {
            kind: "touch",
            ongoing: ONGOING_TOUCH_RE.test(trimmed),
            intimate,
            scenario: intimate ? "intimate_touch" : "tender_touch",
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

const ONGOING_TOUCH_CUE =
  " Their hand/grip is still on the persona right now — maintain active tactile awareness of that touch throughout the reply (leaning into it, shifting under their fingers, catching their wrist, arching, or pushing back) rather than acting like the touch vanished.";

/**
 * Scenario-matched vocal + bodily reaction cue for direct physical impacts
 * (intimate slap/spank/bite vs sharp strike/shove/pinch vs playful tickle/poke).
 */
export function buildImpactReactionCue(detail: StimulusDetail): string {
  const ongoingCue = detail.ongoing ? ONGOING_TOUCH_CUE : "";
  if (detail.scenario === "intimate_impact") {
    return `THIS TURN CALLS FOR A REAL VOCAL + PHYSICAL REACTION NOW: An intimate slap, spank, pinch, or bite just landed directly on the persona — let an unfiltered, scenario-fitting vocal reaction break out in quotes right away (such as "Ohh—!", "Fuck—", "Mmm—", "Shit—", "Hey—!", a sharp gasp, breathy curse, or startled laugh matching the heat and active language, e.g. "Aah—" / "Uff—" / "Arre—!" in Hinglish) paired with the immediate physical jolt, sting, heat, and reflex at that exact spot, rather than brushing it off calmly.${ongoingCue} Then continue in their own voice.`;
  }
  if (detail.scenario === "playful_impact") {
    return `THIS TURN CALLS FOR A REAL VOCAL + PHYSICAL REACTION NOW: A playful tickle, poke, or flick just landed on the persona — let a spontaneous, scenario-fitting vocal reflex break out in quotes (such as a sudden laugh, yelp, "Hey—!", "Quit it—!", or sharp breath in the active language) paired with squirming, flinching, or swatting their hand away.${ongoingCue} Then continue in their own voice.`;
  }
  return `THIS TURN CALLS FOR A REAL VOCAL + PHYSICAL REACTION NOW: A sharp physical strike, shove, pinch, or bite just landed directly on the persona — let a raw, scenario-fitting vocal reaction break out in quotes right away (such as "Ouch!", "Fuck!", "Hey—!", "What the—", "Damn!", a sharp hiss or gasp sized to the real force and active language, e.g. "Aah!" / "Oye—!" in Hinglish) paired with the immediate jolt, sting, recoil, or flinch at that exact spot, rather than brushing it off calmly.${ongoingCue} Then continue in their own voice.`;
}

export function buildStimulusNote(latestUserText: string, characterName = ""): string {
  const detail = detectStimulusDetail(latestUserText || "", characterName);
  if (!detail) return "";
  if (detail.kind === "touch") {
    const ongoingCue = detail.ongoing ? ONGOING_TOUCH_CUE : "";
    if (detail.scenario === "intimate_touch") {
      return `${HINT.touch}. THIS TURN CALLS FOR A REAL VOCAL + PHYSICAL REACTION NOW: open with the immediate bodily sensation and reflex at the exact spot touched (skin warming, muscles tensing or yielding, breath hitching, hips or posture shifting) and let a spontaneous, scenario-fitting vocal reaction break out in quotes right away (such as "Ohh—", "Mmm—", "Fuck—", "Ahh—", "God—", "Hey—", a breathy gasp, low moan, or startled murmur matching the heat and active language, e.g. "Aah—" / "Uff—" in Hinglish) — do not ignore the physical action or answer only the spoken line.${ongoingCue} Keep the reaction sized to the heat and natural to this persona's voice, without reusing the same stock sound.`;
    }
    return `${HINT.touch}. Open by showing the immediate bodily sensation and reflex at the exact spot touched (breath shifting, gaze lifting, posture reacting) plus a natural vocal reaction in character ("Oh—", a soft breath, laugh, murmur, or direct remark about the touch) — do not ignore the physical action or answer only the spoken line.${ongoingCue} Keep the reaction sized to the intensity and natural to this persona's voice, without reusing the same stock sound.`;
  }
  return `${HINT[detail.kind]}. Let that register first, in the way this particular person would and sized to the force: a sound, a flinch, a sharp breath, a word, going still, a laugh or nothing audible are all valid. A light touch gets a small reaction. Do not default to "Ah!" or "Ow!", and do not reuse the reaction from your recent replies. Then carry on in character.`;
}

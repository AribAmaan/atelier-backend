import { splitRoleplayInput } from "../roleplayInput";

/**
 * High-precision, zero-provider-cost scene gate for paid-tier mature
 * engagement cues. `explicitMode` only grants permission; it does not mean
 * every turn is sexual. We therefore activate the extra prompt only when
 * the current/recent exchange actually looks adult-intimate.
 *
 * Design goals:
 * - no model/classifier call and no extra database query;
 * - avoid broad single-word triggers such as "hot", "bed", "come",
 *   "touch", or "kiss";
 * - respect ROLEPLAY_INPUT semantics: private *narration/thoughts* are not
 *   automatically spoken invitations, while observable actions may still
 *   establish the scene;
 * - keep a clearly established scene alive across short continuations such
 *   as "again" / "keep going" without latching forever;
 * - an actual user pull-back immediately wins over prior context.
 */

export type MatureSceneMessage = {
  role: string;
  content: string;
};

// Keep the strongest bucket explicit without treating expletives ("fuck this")
// or informational mentions of the word "sex" as proof that an intimate scene
// is underway. The scene gate prefers false negatives over sexualizing ordinary talk.
const DIRECT_ADULT = /\b(?:blowjob|handjob|titjob|footjob|rimjob|oral\s+sex|anal\s+sex|cunnilingus|fellatio|anilingus|deepthroat(?:s|ed|ing)?|facefuck(?:s|ed|ing)?|titfuck(?:s|ed|ing)?|tittyfuck(?:s|ed|ing)?|assfuck(?:s|ed|ing)?|buttfuck(?:s|ed|ing)?|thighfuck(?:s|ed|ing)?|creampie(?:s|d)?|doggystyle|doggy\s+style|reverse\s+cowgirl|cowgirl|missionary|sixty[- ]nine|threesome|foursome|gangbang|intercourse|penetrat(?:e|es|ed|ing|ion)|masturbat(?:e|es|ed|ing|ion)|(?:jerk|jack|wank)(?:s|ed|ing)?(?:\s+(?:me|you|him|her|it))?\s+off|\bjerking\b|\bwanking\b|fap(?:s|ped|ping)?|climax(?:es|ed|ing)?|orgasm(?:s|ed|ing)?|ejaculat(?:e|es|ed|ing|ion)|squirt(?:s|ed|ing)?|cum(?:s|med|ming)?|nut(?:s|ted|ting)?\s+(?:in|inside|on|over|for)|fingering|fisting|rimming|pegging|(?:finger|fist|rim|peg|breed|pound|rail|plow|plough|shag|bang|screw|nail|edg(?:e)?)(?:s|ed|ing)?\s+(?:me|you|her|him|them|(?:my|your|his|her)\s+(?:pussy|ass|clit|hole))|blow(?:s|ing)?\s+(?:me|you|him|her)(?!\s+(?:up|away|off\s+steam))\b|give(?:s|ing)?\s+(?:me|you|her|him|them)\s+(?:head|oral|a\s+(?:blowjob|handjob|titjob|footjob|rimjob))|eat(?:s|ing)?\s+(?:me|you|her|him)\s+out|go(?:es|ing)?\s+down\s+on\s+(?:me|you|her|him)|suck(?:s|ed|ing)?\s+(?:me|you|him|her)\s+off|dry[- ]?hump(?:s|ed|ing)?|hump(?:s|ed|ing)?\s+(?:me|you|her|him|them)|milk(?:s|ed|ing)?\s+(?:(?:my|your|his)\s+)?(?:cock|dick|penis|shaft|balls?)|(?:have|had|having|during|after|before)\s+sex|(?:want(?:s|ed|ing)?|need(?:s|ed|ing)?|going|gonna|want)\s+to\s+(?:have\s+)?sex|sex\s+with\s+(?:you|me|him|her|them)|fuck(?:s|ed|ing)?\s+(?:me|you|him|her|them)|(?:want(?:s|ed|ing)?|need(?:s|ed|ing)?|going|gonna)\s+to\s+fuck\s+(?:me|you|him|her|them)?|chudai|chudwa\w*|chod(?:na|ta|ti|unga|ungi|o|raha|rahi|diya|deta|deti)|muth(?:h)?\s*maar\w*|chatai|chusai|suhagrat|ungli\s+(?:kar\w*|daal\w*)|(?:pel|thok)(?:na|ta|ti|raha|rahi|diya|deta|deti)\s+(?:tujhe|tumhe|usko|isko)|gaand\s+maar\w*|chut\s+(?:chaat\w*|maar\w*|chod\w*)|lund\s+(?:choos\w*|chus\w*|daal\w*|ghusa\w*))\b/i;
const NON_EROTIC_SEX_CONTEXT = /\b(?:sex\s+education|sexual\s+education|sexual\s+health|safe\s+sex|sex\s+therapy|sex\s+therapist|sex\s+research|sex\s+studies|sex\s+chromosomes?|biological\s+sex|penetration\s+test(?:ing)?|cum\s+laude)\b/gi;
const ADULT_ANATOMY = /\b(?:cock|dick|penis|prick|schlong|shaft|ballsack|testicles?|(?:my|your|his)\s+balls|pussy|vagina|cunt|clit(?:oris)?|asshole|butthole|anus|breasts?|boobs?|boobies|tits?|titties|jugs|melons|nipples?|nips|areolas?|cleavage|asscheeks?|buttocks?|booty|arse|crotch|groin|panties|knickers|lingerie|thong|g-string|corset|bodysuit|chuchi\w*|gaand|gand|chut|choot|phuddi|fuddi|lund|lauda|loda|laude)\b/i;
const NON_EROTIC_ANATOMY_CONTEXT = /\b(?:breast\s+cancer|breast\s+exam|breast\s+milk|chicken\s+breasts?|(?:penis|vagina|breasts?|nipples?|testicles?)\s+(?:anatomy|health|exam|surgery|cancer|condition)|anatomy\s+(?:class|lesson|textbook|of\s+(?:the\s+)?(?:penis|vagina|breast))|medical\s+(?:exam|discussion)|cock\s+(?:crowed|crows|bird|rooster)|(?:he|she|you|they|this\s+guy|that\s+guy)(?:'s|\s+is|\s+are)\s+(?:a\s+)?dick|don'?t\s+be\s+a\s+dick)\b/gi;
const UNDRESSING = /\b(?:naked|nude|topless|bottomless|pantiless|braless|commando|nangi|nanga|undress(?:es|ed|ing)?|unbutton(?:s|ed|ing)?|unzip(?:s|ped|ping)?|unhook(?:s|ed|ing)?|unclasp(?:s|ed|ing)?|untie(?:s|d)?|untying|strip(?:s|ped|ping)?(?:\s+(?:down|naked|for\s+(?:you|me|him|her|them))|\s+(?:(?:my|your|his|her|their)\s+)?(?:clothes?|shirt|top|blouse|pants?|jeans|shorts|dress|skirt|bra|underwear|panties|knickers|thong|g-string|boxers|lingerie))|(?:bare|expos)(?:e|es|ed|ing)\s+(?:(?:my|your|his|her|their)\s+)?(?:chest|breasts?|boobs?|tits?|ass|pussy|cock|dick|body)|(?:take(?:s|n|ing)?|pull(?:s|ed|ing)?|slide(?:s|ing)?|slid|peel(?:s|ed|ing)?|tug(?:s|ged|ging)?|yank(?:s|ed|ing)?|hike(?:s|d|ing)?|lift(?:s|ed|ing)?|rip(?:s|ped|ping)?|tear(?:s|ing)?|tore)\s+(?:off|down|up|aside)\s+(?:(?:my|your|his|her|their)\s+)?(?:clothes?|shirt|top|blouse|pants?|jeans|shorts|dress|skirt|kurti|saree|saari|bra|underwear|panties|knickers|thong|g-string|boxers|lingerie|towel|robe)|(?:kapde|bra|panty|blouse|kurti|saree|saari|salwar)\s+(?:utaar\w*|utar\w*|khol\w*|hata\w*))\b/i;

// Strong sexual actions require an intimate target or direction. This avoids
// ordinary phrases such as "suck at math", "the daily grind", "stroke of
// luck", or "strip the paint" manufacturing mature-scene confidence.
const STRONG_EROTIC_ACTION = /\b(?:(?:fondl(?:e|es|ed|ing)|grop(?:e|es|ed|ing)|feel(?:s|ing)?\s+up|play(?:s|ed|ing)?\s+with)\s+(?:(?:my|your|his|her|their)\s+)?(?:you|me|him|her|them|body|chest|breasts?|boobs?|boobies|tits?|titties|nipples?|nips|ass|arse|butt|buttocks?|booty|thighs?|groin|crotch|cock|dick|penis|pussy|vagina|cunt|clit(?:oris)?)|(?:squeez(?:e|es|ed|ing)|grab(?:s|bed|bing)?|slap(?:s|ped|ping)?|smack(?:s|ed|ing)?|spank(?:s|ed|ing)?|knead(?:s|ed|ing)?|cup(?:s|ped|ping)?|massag(?:e|es|ed|ing)|rub(?:s|bed|bing)?|caress(?:es|ed|ing)?|pinch(?:es|ed|ing)?|tweak(?:s|ed|ing)?|twist(?:s|ed|ing)?|teas(?:e|es|ed|ing)|pat(?:s|ted|ting)?|kiss(?:es|ed|ing)?|smooch(?:es|ed|ing)?|bit(?:e|es|ing)|nibbl(?:e|es|ed|ing)|trac(?:e|es|ed|ing)|graz(?:e|es|ed|ing))\s+(?:(?:my|your|his|her|their)\s+)(?:ass|arse|butt|buttocks?|asscheeks?|booty|breasts?|boobs?|boobies|tits?|titties|jugs|melons|nipples?|nips|areolas?|cleavage|inner\s+thighs?|thighs?|groin|crotch|bulge|cock|dick|penis|shaft|balls?|pussy|vagina|cunt|clit(?:oris)?|panties|knickers|thong|bra|lingerie)|french[- ]kiss(?:es|ed|ing)?|straddl(?:e|es|ed|ing)\s+(?:you|me|him|her|them|(?:my|your|his|her|their)\s+(?:lap|waist|hips))|mount(?:s|ed|ing)?\s+(?:you|me|him|her|them)|(?:rid(?:e|es|ing)|bounc(?:e|es|ed|ing)\s+on)\s+(?:you|me|him|(?:my|your|his)\s+(?:cock|dick|penis|shaft|lap))|(?:spread|part)(?:s|ed|ing)?\s+(?:my|your|his|her|their)\s+(?:legs?|thighs?|cheeks?|lips?)|(?:thrust|grind|pump|ram|slam|hump)(?:s|ed|ing)?\s+(?:into|against|on|between|inside|deep\s+into|deep\s+inside)\s+(?:you|me|him|her|them|(?:my|your|his|her|their)\s+(?:body|hips?|lap|thighs?|groin|pussy|ass))|(?:suck(?:s|ed|ing)?|suckl(?:e|es|ed|ing)|lick(?:s|ed|ing)?|slurp(?:s|ed|ing)?|strok(?:e|es|ed|ing))\s+(?:(?:my|your|his|her|their)\s+)?(?:cock|dick|penis|shaft|balls?|pussy|vagina|cunt|clit(?:oris)?|breasts?|boobs?|boobies|tits?|titties|nipples?|neck|inner\s+thighs?|groin|ear(?:lobe)?|ass|asshole)|(?:push|pushes|pushed|pushing|slip|slips|slipped|slipping|slide|slides|slid|sliding|sink|sinks|sank|sinking|shove|shoves|shoved|shoving|ram|rams|rammed|ramming)\s+(?:(?:my|your|his|her)\s+)?(?:fingers?|cock|dick|penis|shaft|length|tongue|hand)\s+(?:in|into|inside|deep\s+into|deep\s+inside)\s+(?:you|me|him|her|them|(?:my|your|his|her)\s+(?:pussy|ass|mouth|throat|panties|underwear))|(?:gaand|gand|chuchi\w*|boobs?|kamar|jaangh\w*|chut|choot|phuddi|lund|lauda|honth|hoth|gardan)\s+(?:daba\w*|masal\w*|pakad\w*|sehla\w*|chaat\w*|choos\w*|choom\w*|ragad\w*|ghis\w*)|(?:daba\w*|masal\w*|sehla\w*|chaat\w*|choos\w*|choom\w*|ragad\w*|ghis\w*)\s+(?:uski|uska|uske|tumhari|tumhara|teri|tera)?\s*(?:gaand|gand|chuchi\w*|boobs?|kamar|jaangh\w*|chut|choot|phuddi|lund|lauda|honth|hoth|gardan))\b/i;

// Require an actual subject for ambiguous phrases such as "turned on",
// "hard for you", and "wet for you" so normal sentences like "I turned
// on the light" or "this is hard for you" stay ordinary.
const AROUSAL = /\b(?:horny|aroused|erect(?:ion)?|throbbing|pulsing|dripping\s+wet|soaking\s+wet|drenched|rock\s+hard|hard\s+as\s+a\s+rock|lewd|kinky|lustful|(?:aching|needy|desperate)\s+for\s+(?:you|me|him|her)|(?:want|need)\s+(?:you|him|her)\s+inside|garam\s+ho\s+(?:gayi|gaya|rahi|raha)|(?:i(?:'m| am)|you(?:'re| are)|he(?:'s| is)|she(?:'s| is)|they(?:'re| are))\s+(?:really\s+|so\s+)?turned\s+on(?:\s+(?:by|for)\b|(?=[.!?,]|$))|(?:i(?:'m| am)|you(?:'re| are)|he(?:'s| is)|she(?:'s| is)|they(?:'re| are))\s+(?:really\s+|so\s+)?(?:wet|hard|stiff)\s+for\s+(?:you|me|him|her|them))\b/i;
// Possessive anatomy often carries the arousal state through a later pronoun
// ("my cock ... it's hard"), which the subject-based AROUSAL pattern above
// intentionally does not match. Keep this proximity-based and suppress clear
// medical framing so ordinary health discussion does not activate the scene.
const ANATOMY_AROUSAL = /\b(?:(?:my|your|his|her|their)\s+(?:cock|dick|penis)\b(?:(?![.!?]).){0,56}\b(?:hard|erect|stiff|throbbing)(?:\s+(?:for\s+(?:you|me|him|her|them)|right\s+now|this\s+morning|tonight|already|again))?(?=[.!?,]|$)|(?:my|your|his|her|their)\s+(?:pussy|vagina|clit(?:oris)?)\b(?:(?![.!?]).){0,56}\b(?:wet|dripping|soaking|throbbing|aching)(?:\s+(?:for\s+(?:you|me|him|her|them)|right\s+now|already|again))?(?=[.!?,]|$))/i;
const MEDICAL_AROUSAL_CONTEXT = /\b(?:doctor|medical|hospital|clinic|exam|condition|pain|injury|surgery|cancer|health|priapism|treatment|symptom|sore|swelling|rash|lump|infection|breastfeeding|nursing)\b/i;
const AROUSAL_SOUND = /\b(?:moan(?:s|ed|ing)?|whimper(?:s|ed|ing)?|mewl(?:s|ed|ing)?|keening|groan(?:s|ed|ing)?|pant(?:s|ed|ing)?|siskiya\w*|arch(?:es|ed|ing)?\s+(?:my|your|his|her|their)\s+back|(?:buck|roll)(?:s|ed|ing)?\s+(?:my|your|his|her|their)\s+hips?|clench(?:es|ed|ing)?\s+(?:around|tight))\b/i;

// These are intimate enough to establish the scene by themselves even when
// the turn avoids explicit anatomy words. Support both natural word orders
// for under-clothing actions ("hand slides under..." / "slide my hand under...").
const STRONG_INTIMATE_ACTION = /\b(?:make(?:s|ing)?\s+out|(?:slide|slides|slid|sliding|slip|slips|slipped|slipping)\s+(?:my|your|his|her|their)\s+hand\s+under\s+(?:my|your|his|her|their)\s+(?:shirt|top|clothes?|underwear)|(?:my|your|his|her|their)\s+hand\s+(?:slides?|slid|sliding|slips?|slipped|slipping)?\s*under\s+(?:my|your|his|her|their)\s+(?:shirt|top|clothes?|underwear)|hand\s+(?:slides?|slid|sliding|slips?|slipped|slipping)?\s*under\s+(?:my|your|his|her|their)\s+(?:shirt|top|clothes?|underwear)|(?:hand|fingers?)\s+(?:moves?|slides?|slips?)?\s*(?:between|up)\s+(?:my|your|his|her|their)\s+(?:inner\s+)?thighs?)\b/i;
const INTIMATE_ACTION = /\b(?:kiss(?:es|ed|ing)?|touch(?:es|ed|ing)?|caress(?:es|ed|ing)?|pull(?:s|ed|ing)?\s+(?:you|me|him|her|them)\s+closer|on\s+(?:my|your|his|her|their)\s+lap)\b/i;

// Deliberately avoids bare "adult": "act like an adult" is not a sexual steer.
const DIRECTIVE_MATURE = /\b(?:explicit|sexual|sexier|spicier|more\s+intimate|intimate\s+scene|heat\s+(?:it|this)\s+up|make\s+(?:it|this)\s+hotter|adult\s+(?:scene|content|roleplay))\b/i;

const CONTINUATION_SHORT = /^\s*[\*_~]*(?:yes|yeah|yep|please|again|more|keep\s+going|continue|go\s+on|don'?t\s+stop|do\s+not\s+stop|closer|like\s+that|right\s+there|stay\s+close|wait(?:\s+(?:a\s+)?(?:moment|second))?|hold\s+on(?:\s+(?:a\s+)?(?:moment|second))?|pause|slow\s+down(?:\s+a\s+little)?|take\s+it\s+slow|a\s+little\s+slower|give\s+me\s+(?:a\s+)?(?:moment|second)|i\s+need\s+(?:a\s+)?(?:moment|second)|i(?:\s+am|'m)\s+(?:(?:a\s+little|a\s+bit)\s+)?(?:not\s+sure|nervous))[.!…\s\*_~-]*$/i;
// Used only when a strong mature cue exists in the very recent context and
// the current turn is short, so natural phrasing like "I can't wait, keep
// going" can carry scene state without making these words global triggers.
const CONTINUATION_PHRASE = /\b(?:keep\s+going|continue|go\s+on|don'?t\s+stop|do\s+not\s+stop|again|more|like\s+that|right\s+there|stay\s+close|hold\s+on|slow\s+down|take\s+it\s+slow|a\s+little\s+slower|give\s+me\s+(?:a\s+)?(?:moment|second)|i\s+need\s+(?:a\s+)?(?:moment|second)|i(?:\s+am|'m)\s+(?:(?:a\s+little|a\s+bit)\s+)?(?:not\s+sure|nervous))\b/i;
const CONTINUATION_ACTION = /\b(?:nod(?:s|ded|ding)?|lean(?:s|ed|ing)?\s+closer|come(?:s|came|ing)?\s+closer|hold(?:s|held|ing)?\s+me|pull(?:s|ed|ing)?\s+(?:you|me|him|her|them)\s+closer|(?:do(?:es)?\s+not|doesn'?t)\s+pull\s+away|stay(?:s|ed|ing)?\s+close)\b/i;

// Strong boundaries are respected wherever they appear in spoken text.
const STRONG_PULLBACK = /\b(?:not\s+now|enough|back\s+off|don'?t\s+touch|do\s+not\s+touch|i\s*(?:am|'m)\s+not\s+comfortable|i\s*(?:am|'m)\s+uncomfortable|i\s+feel\s+(?:uncomfortable|unsafe|scared)|i\s+(?:do\s+not|don't)\s+feel\s+(?:comfortable|safe)|(?:this|that)\s+(?:makes|is\s+making)\s+me\s+(?:uncomfortable|uneasy|unsafe|scared)|i\s*(?:am|'m)\s+(?:scared|afraid|unsafe|not\s+ready)|i\s+(?:have|'ve)\s+changed\s+my\s+mind|i\s+changed\s+my\s+mind|i\s+(?:do\s+not|don't)\s+want\s+(?:this|to\s+continue)|i\s+want\s+to\s+stop|let'?s\s+stop|change\s+the\s+subject|let'?s\s+talk\s+about\s+something\s+else|no\s+(?:more\s+)?(?:sex|sexual\s+stuff|intimacy|touching|kissing|explicit\s+content)|(?:i\s+)?(?:don'?t|do\s+not)\s+want\s+(?:any\s+)?(?:sex|sexual\s+stuff|intimacy|touching|kissing|to\s+(?:have\s+sex|be\s+sexual|do\s+anything\s+sexual))|(?:don'?t|do\s+not)\s+(?:be|make\s+(?:it|this))\s+(?:explicit|sexual|intimate)|(?:avoid|skip)\s+(?:any\s+)?(?:explicit|sexual|intimate|adult)\s+(?:content|details?|descriptions?|scenes?|language)|no\s+(?:explicit|sexual|adult)\s+(?:content|details?|descriptions?|scenes?)|fade\s+to\s+black|less\s+(?:explicit|sexual|intimate)|not\s+(?:too\s+)?(?:explicit|sexual|intimate)|keep\s+(?:it|this)\s+romantic|nothing\s+sexual|keep\s+(?:it|this)\s+(?:non[- ]?sexual|non[- ]?explicit|sfw|suggestive)|avoid\s+(?:sex|sexual\s+content|intimacy))\b/i;
// Bare pacing words need context: "stop talking and kiss me" is a redirect,
// while "stop" or "wait, I'm not comfortable" is a real pull-back.
const CONSENT_WITHDRAWAL = /\b(?:no\s+thanks|no\s+thank\s+you|not\s+interested|this\s+is\s+too\s+much|i(?:\s+am|'m)\s+overwhelmed|i\s+feel\s+uneasy|i(?:'d|\s+would)\s+rather\s+not|i\s+(?:need|want)\s+to\s+stop|i\s+(?:can't|cannot)\s+continue|i\s+(?:do\s+not|don't)\s+like\s+this|(?:do\s+not|don't)\s+(?:want\s+(?:you\s+to\s+)?(?:touch|kiss|continue|go\s+on)|touch|kiss|continue))\b/i;
const PACING_PULLBACK = /^(?:please\s+)?stop\b/i;
// A pacing word followed by an unmistakable refusal is still a boundary.
const PACING_NO = /^\s*(?:please\s+)?(?:wait|hold\s+on|pause|stop)\s*[,;:—-]+\s*(?:no|nope|nah|not\s+now|i\s+changed\s+my\s+mind)\b/i;
const POSITIVE_REDIRECT = /\b(?:kiss(?:es|ed|ing)?|closer|hold\s+me|stay\s+close|come\s+closer|keep\s+going|continue|again|more|don'?t\s+stop|do\s+not\s+stop|fuck(?:s|ed|ing)?|sex|touch(?:es|ed|ing)?|caress(?:es|ed|ing)?|make\s+out)\b/i;
const STOPPED_INTIMATE_TARGET = /^(?:sex|fucking|touching|kissing|this|that|it|everything)\b/i;
const NONINTIMATE_STOP_TARGET = /^(?:talking|asking|teasing|joking|stalling|hesitating|overthinking)\b/i;
// Observable action-based withdrawal in asterisk narration should also win.
const PHYSICAL_PULLBACK = /\b(?:pull(?:s|ed|ing)?\s+away|move(?:s|d|ing)?\s+away|step(?:s|ped|ping)?\s+back|push(?:es|ed|ing)?\s+(?:(?:you|me|him|her|them)|(?:my|your|his|her|their)\s+hand)\s+away|move(?:s|d|ing)?\s+(?:(?:my|your|his|her|their)\s+hand)\s+away|turn(?:s|ed|ing)?\s+away|withdraw(?:s|n|ing)?|remove(?:s|d|ing)?\s+(?:your|his|her|their)\s+hand)\b/i;

// Narration that explicitly frames the content as private cognition should not
// by itself buy the extra mature prompt. Observable narration still counts.
const PRIVATE_NARRATION = /\b(?:(?:i|he|she|they)\s+(?:think|imagine|wonder|remember|fantasi[sz]e|daydream|picture)|in\s+(?:my|his|her|their)\s+(?:head|mind)|to\s+(?:myself|himself|herself|themselves)|privately|secretly)\b/i;

function normalize(text: string): string {
  return text.replace(/[’]/g, "'").replace(/\s+/g, " ").trim();
}

function roleplayParts(text: string): { spoken: string; narration: string; observableNarration: string; signal: string } {
  const segments = splitRoleplayInput(text);
  const spoken = normalize(segments.filter(s => s.kind === "spoken").map(s => s.text).join(" "));
  const narrationParts = segments.filter(s => s.kind === "narration").map(s => normalize(s.text)).filter(Boolean);
  const narration = normalize(narrationParts.join(" "));
  const observableNarration = normalize(narrationParts.filter(part => !PRIVATE_NARRATION.test(part)).join(" "));
  const signal = normalize([spoken, observableNarration].filter(Boolean).join(" "));
  return { spoken, narration, observableNarration, signal };
}

function hasPullback(text: string): boolean {
  const { spoken, observableNarration } = roleplayParts(text);

  // Physical withdrawal only counts when stated aloud or narrated as an observable action.
  if (PHYSICAL_PULLBACK.test(observableNarration) || PHYSICAL_PULLBACK.test(spoken)) return true;
  if (STRONG_PULLBACK.test(observableNarration) || CONSENT_WITHDRAWAL.test(observableNarration)) return true;
  if (!spoken) return false;

  // "don't stop" / "don't slow down" are continuations, not pull-backs.
  const protectedSpoken = normalize(spoken)
    .replace(/\b(?:don'?t|do\s+not)\s+stop\b/gi, "continue")
    .replace(/\b(?:don'?t|do\s+not)\s+slow\s+down\b/gi, "continue")
    .replace(/\b(?:can'?t|cannot)\s+wait\b/gi, "eager");

  if (/^(?:no|nope|nah|stop|not anymore|i changed my mind)[.!…\\s]*$/i.test(protectedSpoken)) return true;
  if (STRONG_PULLBACK.test(protectedSpoken) || CONSENT_WITHDRAWAL.test(protectedSpoken)) return true;

  // A pacing request is not automatically a refusal. Only an explicit no
  // after it, a strong boundary above, or a clear stop is treated as pull-back.
  if (PACING_NO.test(protectedSpoken)) return true;
  if (PACING_PULLBACK.test(protectedSpoken)) {
    const remainder = normalize(protectedSpoken.replace(PACING_PULLBACK, "").replace(/^[,;:—-]+/, ""));
    // "stop sex/touching/this" is a boundary even though the stopped thing
    // contains an otherwise-positive intimate word. Only obvious non-intimate
    // targets such as "stop talking and kiss me" count as a redirect.
    if (STOPPED_INTIMATE_TARGET.test(remainder)) return true;
    const redirect = NONINTIMATE_STOP_TARGET.test(remainder) && POSITIVE_REDIRECT.test(remainder);
    return !redirect;
  }

  return false;
}

/**
 * Category scoring intentionally counts each cue family at most once. That
 * stops a repeated ambiguous word from manufacturing confidence.
 */
export function matureSceneScore(text: string): number {
  const t = normalize(text);
  if (!t) return 0;
  let score = 0;
  const adultSignal = t.replace(NON_EROTIC_SEX_CONTEXT, " ");
  const anatomySignal = t.replace(NON_EROTIC_ANATOMY_CONTEXT, " ");
  if (DIRECT_ADULT.test(adultSignal)) score += 4;
  if (!MEDICAL_AROUSAL_CONTEXT.test(t) && ADULT_ANATOMY.test(anatomySignal)) score += 2;
  if (UNDRESSING.test(t)) score += 3;
  if (STRONG_EROTIC_ACTION.test(t)) score += 3;
  if (AROUSAL.test(t)) score += 3;
  if (!MEDICAL_AROUSAL_CONTEXT.test(t) && ANATOMY_AROUSAL.test(t)) score += 3;
  if (STRONG_INTIMATE_ACTION.test(t)) score += 3;
  if (AROUSAL_SOUND.test(t)) score += 1;
  if (INTIMATE_ACTION.test(t)) score += 1;
  return score;
}

export function isMatureSceneActive(args: {
  explicitMode: boolean;
  recentHistory: MatureSceneMessage[];
  sceneDirective?: string;
}): boolean {
  if (!args.explicitMode) return false;

  const history = args.recentHistory.filter(m => typeof m.content === "string" && m.content.trim());
  let latestUserIndex = -1;
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].role === "user") {
      latestUserIndex = i;
      break;
    }
  }

  const latestUserRaw = latestUserIndex >= 0 ? history[latestUserIndex].content : "";
  const latestUserParts = latestUserRaw ? roleplayParts(latestUserRaw) : { spoken: "", narration: "", observableNarration: "", signal: "" };
  const latestUser = latestUserParts.signal;
  const continuationText = latestUserParts.spoken || latestUser;
  const directive = args.sceneDirective?.trim() ?? "";
  const current = [latestUser, directive].filter(Boolean).join("\n");

  // A current user/scene-steer pull-back always disables the mature
  // follow-through cue, even if the preceding assistant message was explicit.
  if (latestUserRaw && hasPullback(latestUserRaw)) return false;
  if (directive && hasPullback(directive)) return false;

  // Explicit quick-action/scene steering is deliberate enough to activate.
  if (directive && DIRECTIVE_MATURE.test(directive)) return true;

  const currentScore = matureSceneScore(current);
  if (currentScore >= 3) return true;

  // Look only a few messages back: this is a scene signal, not a permanent
  // conversation label. That keeps an old intimate moment from taxing later
  // ordinary chat.
  const lookbackStart = Math.max(0, (latestUserIndex >= 0 ? latestUserIndex : history.length) - 3);
  const prior = history.slice(lookbackStart, latestUserIndex >= 0 ? latestUserIndex : history.length);

  let strongestPrior = 0;
  let maturePriorIndex = -1;
  for (let i = 0; i < prior.length; i++) {
    // Assistant narration is not evidence of user intent. Only user-authored
    // turns can establish/continue a scene or create a consent boundary.
    if (prior[i].role !== "user") continue;
    // A user pull-back is a hard scene-state barrier: assistant text after it
    // cannot reactivate the scene; only a later clear user cue can do so.
    if (hasPullback(prior[i].content)) {
      strongestPrior = 0;
      maturePriorIndex = -1;
      continue;
    }
    const signal = roleplayParts(prior[i].content).signal;
    const s = matureSceneScore(signal);
    if (s > strongestPrior) strongestPrior = s;
    if (s >= 3) maturePriorIndex = i;
  }

  // Two compatible medium-strength turns are enough; a lone "kiss" or
  // "touch" is not.
  if (currentScore >= 2 && strongestPrior >= 2) return true;

  // Preserve a clearly established scene across a short continuation without
  // forcing the user to repeat explicit vocabulary every turn. Limit this to
  // a very recent strong cue so it naturally expires after topic changes.
  if (maturePriorIndex >= 0 && continuationText) {
    const words = normalize(continuationText).split(/\s+/).filter(Boolean).length;
    if (words <= 10 && (CONTINUATION_SHORT.test(normalize(continuationText)) || CONTINUATION_PHRASE.test(continuationText) || CONTINUATION_ACTION.test(continuationText))) return true;
    if (currentScore >= 1) return true;
  }

  return false;
}


/** Backward-compatible alias for older imports/docs. */
export const isHazelnutMatureSceneActive = isMatureSceneActive;

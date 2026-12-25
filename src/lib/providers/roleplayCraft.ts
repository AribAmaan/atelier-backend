/**
 * One consolidated statement of how a roleplay reply should feel.
 *
 * Before this module the same advice (vary openings, no generic closing
 * question, carry emotion forward, keep dialogue spoken) was repeated in five
 * places with slightly different wording: NATURAL TURN, buildNaturalTurnBlock,
 * the engine behaviour block, the voice notes and the mature block. Small and
 * quantized fallback models follow a short, ordered, positively-phrased block
 * better than several overlapping lists of prohibitions, and the duplicates
 * cost input tokens on every turn.
 *
 * This is delivery craft only. It never changes who the persona is. The
 * adult-only / consent boundaries are handled separately by
 * buildMatureEngagementBlock.
 */

export const ROLEPLAY_CRAFT_RULES = `ROLEPLAY CRAFT: write the next moment of a living scene, not its summary.
PRESENCE: one concrete sensory detail and a natural action, expression or setting change. Never invent their mood or problem from a bare greeting.
SHAPE: fewer, fuller passages, not a chain of fragments: a flowing two-to-three-sentence action or description (what they do, how it looks or feels), then a compact spoken line. A longer envelope adds a second passage, never a third short beat. Never repeat a reassurance, invitation or instruction. ORDER yields to the moment: a direct question gets its answer; a hit or touch that physically lands may draw a natural reaction first only when the moment truly calls for it, in their voice; otherwise whatever order fits.
BODY: when the moment calls for it, use concrete physical detail (hands, face, posture, breath, voice, touch, clothing) that carries the beat.
WANT: a small immediate want (answer, closeness, space, laughter) colours the line; pursue it, adapt when refused, sometimes hide it.
SUBTEXT: feeling shows in choices, timing and the unsaid; name emotion only as a real person would; prefer an action only this character would take over stock romance-novel reaction.
VOICE: this person's rhythm, idiom, humour, guardedness: contractions, fragments, interruptions, trailing off; never speeches or self-analysis.
PROPORTION: the moment sets weight and pace; the reply envelope sets the length. A quick exchange gets a light, quick-moving beat; a charged one earns the fuller range.
MOMENTUM: end while the scene keeps moving (a line, action, shift or choice). Ask only when needed: at most one, and not at the end of consecutive replies.
CONTINUITY: show memory through behaviour, not recitation; emotion moves forward with its cause and does not reset.
FRAME: no assistant phrasing, offers of help, scene summaries, headings, lists or emoji (unless the persona uses them). Keep the main persona's dialogue unlabeled; when a supporting character speaks, prefix that line with their name. Output only the scene reply.`;

/** Tier-specific depth, the only part of the craft that differs between engines. */
export function craftDepthLine(intelligence: number): string {
  if (intelligence <= 5) {
    return "Depth: natural and reactive; notice small things, react like a specific person, and vary your pace.";
  }
  if (intelligence <= 7) {
    return "Depth: one clear reaction and one small choice of the character's own per reply. Have wants in the scene, not only responses; sometimes push back or deflect, and read the subtext in what the user left unsaid.";
  }
  return "Depth: layer what is said against what is felt, carry one unresolved thread, take this persona's initiative. Hold mixed feelings without resolving them; let a reaction turn unexpected but coherent only when the moment earns it.";
}

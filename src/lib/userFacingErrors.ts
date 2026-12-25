/**
 * Centralized user-facing error copy. These strings are shown inside the
 * immersive chat experience, so they must never mention providers, API keys,
 * environment variables, model names, or server administration details.
 */
export const USER_FACING_ERRORS = {
  chatRateLimit: "You're moving faster than the story can follow. Take a breath and try again in a moment.",
  replyUnavailable: "The connection to the story flickered out. Please try again in a moment.",
  voiceRateLimit: "Let their voice rest for a moment, then try again.",
  voiceUnavailable: "Their voice can't reach you just now. Try again in a little while.",
  voiceFailed: "Their voice faded before it reached you. Please try again in a moment.",
  voiceNothingToSay: "There's nothing to say aloud yet.",
  draftUnavailable: "The drafting table is quiet right now. Try again shortly, or fill in the form yourself.",
  draftFailed: "That idea slipped away before it could take shape. Try again, or fill in the form yourself.",
} as const;

export type UserFacingErrorKey = keyof typeof USER_FACING_ERRORS;

export function userFacingError(key: UserFacingErrorKey): string {
  return USER_FACING_ERRORS[key];
}

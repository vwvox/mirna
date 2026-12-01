/**
 * Dictation transcribes the one language the person picked (the main language until they pick
 * another) and never detects one: on a few seconds of accented speech, detection guessed
 * wrong and sent dictations to an engine that made up text.
 */
export function dictationLanguage(
  chosen: string | null | undefined,
  mainLanguage: string | null | undefined,
) {
  return chosen || mainLanguage || "en";
}

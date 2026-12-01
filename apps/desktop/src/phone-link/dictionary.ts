import {
  commands as phoneLinkCommands,
  type PhoneDictionary,
} from "@anlg/plugin-phone-link";

import { parseReplacements, type Replacement } from "~/dictation/learning";
import { updateSettingValuesWith } from "~/settings/queries";
import type { SettingValues } from "~/settings/schema";
import { resolveConfigValue } from "~/shared/config";
import { normalizeKeywordList } from "~/stt/keywords";

/**
 * Phones keep the same Dictionary as this Mac. This publishes the Mac's for
 * them and takes in what phones changed since. It runs in the settings write
 * queue, so an edit made here meanwhile is merged rather than lost.
 */
export function syncPhoneDictionary(): Promise<void> {
  return updateSettingValuesWith(async (stored) => {
    const mine: PhoneDictionary = {
      terms: normalizeKeywordList(
        resolveConfigValue("personalization_dictionary_terms", stored),
      ),
      replacements: parseReplacements(
        resolveConfigValue("personalization_dictionary_replacements", stored),
      ).map(({ from, to }) => ({ from, to })),
    };
    const result = await phoneLinkCommands.syncDictionary(mine);
    if (result.status === "error") throw new Error(result.error);
    return result.data ? dictionaryChanges(mine, result.data) : null;
  });
}

/** The settings to write so this Mac keeps `kept`, or null when it already does. */
export function dictionaryChanges(
  mine: PhoneDictionary,
  kept: PhoneDictionary,
): SettingValues | null {
  const values: SettingValues = {};
  const terms = normalizeKeywordList(kept.terms);
  if (JSON.stringify(terms) !== JSON.stringify(mine.terms)) {
    values.personalization_dictionary_terms = JSON.stringify(terms);
  }
  const replacements: Replacement[] = kept.replacements
    .filter(({ from, to }) => from.trim() !== "" && to !== "")
    .map(({ from, to }) => ({ from, to }));
  if (JSON.stringify(replacements) !== JSON.stringify(mine.replacements)) {
    values.personalization_dictionary_replacements =
      JSON.stringify(replacements);
  }
  return Object.keys(values).length > 0 ? values : null;
}

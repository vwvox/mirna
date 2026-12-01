// The phone and its Mac keep one Dictionary. Each note sync sends the phone's,
// with the one both last agreed on, and the Mac answers with the two merged:
// what either side added, respelled or removed since is kept.

import AsyncStorage from "@react-native-async-storage/async-storage";

import { readPreferences, setPreference } from "@/settings/preferences";
import {
  type DictionaryReplacement,
  normalizeDictionary,
  normalizeReplacements,
  type Preferences,
} from "@/settings/preferences-model";

export type Dictionary = {
  terms: string[];
  replacements: DictionaryReplacement[];
};

/** What the phone sends: its Dictionary, and the one it and the Mac last agreed on. */
export type DictionarySync = {
  current: Dictionary;
  base: Dictionary | null;
};

const BASE_KEY = "mirna.mac_link.dictionary_base";

type StoredBase = { mac_id: string; dictionary: Dictionary };

function dictionaryOf(preferences: Preferences): Dictionary {
  return {
    terms: preferences.personalization_dictionary_terms,
    replacements: preferences.personalization_dictionary_replacements,
  };
}

function same(a: unknown, b: unknown) {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** The phone's Dictionary and the one it last agreed with this Mac (none with another Mac). */
export async function dictionaryToSend(macId: string): Promise<DictionarySync> {
  const [preferences, base] = await Promise.all([
    readPreferences(),
    readBase(),
  ]);
  return {
    current: dictionaryOf(preferences),
    base: base?.mac_id === macId ? base.dictionary : null,
  };
}

/**
 * Keeps the Dictionary the Mac merged, and remembers it as the one both agree
 * on. When the Dictionary changed here while the phone was asking, nothing is
 * kept: the next sync merges that change too. Returns whether anything here
 * changed.
 */
export async function keepMergedDictionary(
  macId: string,
  sent: DictionarySync,
  merged: Dictionary,
): Promise<boolean> {
  const now = dictionaryOf(await readPreferences());
  if (!same(now, sent.current)) return false;
  // What this phone can hold; anything it can't is never counted as removed here.
  const kept: Dictionary = {
    terms: normalizeDictionary(merged.terms),
    replacements: normalizeReplacements(merged.replacements),
  };
  // The Dictionary first, then the base: a base ahead of the Dictionary would
  // read as the phone removing what the Mac added.
  if (!same(kept.terms, now.terms))
    await setPreference("personalization_dictionary_terms", kept.terms);
  if (!same(kept.replacements, now.replacements))
    await setPreference(
      "personalization_dictionary_replacements",
      kept.replacements,
    );
  await writeBase({ mac_id: macId, dictionary: kept });
  return !same(kept, now);
}

async function readBase(): Promise<StoredBase | null> {
  try {
    const stored = await AsyncStorage.getItem(BASE_KEY);
    return stored ? (JSON.parse(stored) as StoredBase) : null;
  } catch {
    return null;
  }
}

async function writeBase(base: StoredBase) {
  await AsyncStorage.setItem(BASE_KEY, JSON.stringify(base));
}

export const SHARED_PREFERENCE_KEYS = [
  "theme",
  "sidebar_show_folder",
  "sidebar_show_tags",
] as const;

/** A phrase said in dictation, and what is typed in its place. */
export type DictionaryReplacement = { from: string; to: string };

export const MAX_DICTIONARY_TERMS = 100;
export const MAX_DICTIONARY_REPLACEMENTS = 100;
export const MAX_REPLACEMENT_FROM_LENGTH = 100;
export const MAX_REPLACEMENT_TO_LENGTH = 2000;

export const DEFAULT_PREFERENCES = {
  ai_language: "en",
  spoken_languages: [] as string[],
  personalization_dictionary_terms: [] as string[],
  personalization_dictionary_replacements: [] as DictionaryReplacement[],
  theme: "system" as "system" | "light" | "dark",
  sidebar_show_folder: true,
  sidebar_show_tags: false,
};

export type Preferences = typeof DEFAULT_PREFERENCES;
export type PreferenceKey = keyof Preferences;
export const PREFERENCE_KEYS = Object.keys(
  DEFAULT_PREFERENCES,
) as PreferenceKey[];
export type PreferenceRow = {
  id: string;
  value_json: string;
  source_rank: number;
};

/** Trimmed terms of 2 to 100 characters, each once (ignoring case), like on the Mac. */
export function normalizeDictionary(terms: readonly string[]): string[] {
  const seen = new Set<string>();
  return terms
    .map((term) => term.trim().replace(/\s+/g, " "))
    .filter((term) => {
      const normalized = term.toLocaleLowerCase();
      if (term.length < 2 || term.length > 100 || seen.has(normalized))
        return false;
      seen.add(normalized);
      return true;
    })
    .slice(0, MAX_DICTIONARY_TERMS);
}

/** Replacements with both sides filled in and each spoken phrase once (ignoring case). */
export function normalizeReplacements(
  replacements: readonly DictionaryReplacement[],
): DictionaryReplacement[] {
  const seen = new Set<string>();
  return replacements
    .map(({ from, to }) => ({ from: from.trim(), to: to.trim() }))
    .filter(({ from, to }) => {
      const key = from.replace(/\s+/g, " ").toLocaleLowerCase();
      if (
        !from ||
        !to ||
        from.length > MAX_REPLACEMENT_FROM_LENGTH ||
        to.length > MAX_REPLACEMENT_TO_LENGTH ||
        seen.has(key)
      )
        return false;
      seen.add(key);
      return true;
    })
    .slice(0, MAX_DICTIONARY_REPLACEMENTS);
}

/** Whether a new replacement can be added: both sides filled in, room left, a phrase not listed yet. */
export function canAddReplacement(
  replacements: readonly DictionaryReplacement[],
  from: string,
  to: string,
): boolean {
  const said = from.trim();
  const typed = to.trim();
  if (
    !said ||
    !typed ||
    said.length > MAX_REPLACEMENT_FROM_LENGTH ||
    typed.length > MAX_REPLACEMENT_TO_LENGTH ||
    replacements.length >= MAX_DICTIONARY_REPLACEMENTS
  )
    return false;
  const key = said.replace(/\s+/g, " ").toLocaleLowerCase();
  return !replacements.some(
    (entry) => entry.from.replace(/\s+/g, " ").toLocaleLowerCase() === key,
  );
}

/** "3 terms · 1 replacement" for a Dictionary row; null when the Dictionary is empty. */
export function dictionarySummary(preferences: Preferences): string | null {
  const count = (n: number, one: string, many: string) =>
    `${n} ${n === 1 ? one : many}`;
  const terms = preferences.personalization_dictionary_terms.length;
  const replacements =
    preferences.personalization_dictionary_replacements.length;
  const parts = [
    ...(terms > 0 ? [count(terms, "term", "terms")] : []),
    ...(replacements > 0
      ? [count(replacements, "replacement", "replacements")]
      : []),
  ];
  return parts.length > 0 ? parts.join(" · ") : null;
}

function isReplacement(value: unknown): value is DictionaryReplacement {
  return (
    !!value &&
    typeof value === "object" &&
    typeof (value as DictionaryReplacement).from === "string" &&
    typeof (value as DictionaryReplacement).to === "string"
  );
}

export function parsePreferences(rows: PreferenceRow[]): Preferences {
  const result = { ...DEFAULT_PREFERENCES };
  for (const row of [...rows].sort((a, b) => a.source_rank - b.source_rank)) {
    let value: unknown;
    try {
      value = JSON.parse(row.value_json);
    } catch {
      continue;
    }
    switch (row.id) {
      case "sidebar_show_folder":
      case "sidebar_show_tags":
        if (typeof value === "boolean") result[row.id] = value;
        break;
      case "theme":
        if (value === "system" || value === "light" || value === "dark")
          result.theme = value;
        break;
      case "ai_language":
        if (
          typeof value === "string" &&
          /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(value)
        )
          result.ai_language = value;
        break;
      case "spoken_languages":
      case "personalization_dictionary_terms": {
        // Desktop stores list preferences as JSON strings inside value_json.
        if (typeof value === "string") {
          try {
            value = JSON.parse(value);
          } catch {
            continue;
          }
        }
        if (
          !Array.isArray(value) ||
          !value.every((item) => typeof item === "string")
        )
          continue;
        result[row.id] =
          row.id === "spoken_languages"
            ? [
                ...new Set(
                  value.filter((code) =>
                    /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(code),
                  ),
                ),
              ].slice(0, 8)
            : normalizeDictionary(value);
        break;
      }
      case "personalization_dictionary_replacements": {
        // Stored as a JSON string inside value_json, like the Mac.
        if (typeof value === "string") {
          try {
            value = JSON.parse(value);
          } catch {
            continue;
          }
        }
        if (!Array.isArray(value)) continue;
        result.personalization_dictionary_replacements = normalizeReplacements(
          value.filter(isReplacement),
        );
        break;
      }
    }
  }
  return result;
}

export function serializePreference<K extends PreferenceKey>(
  key: K,
  value: Preferences[K],
): string {
  return JSON.stringify(
    key === "spoken_languages" ||
      key === "personalization_dictionary_terms" ||
      key === "personalization_dictionary_replacements"
      ? JSON.stringify(value)
      : value,
  );
}

export function applyTranscriptionPreferences(
  url: URL,
  preferences: Preferences,
): URL {
  for (const language of new Set([
    preferences.ai_language,
    ...preferences.spoken_languages,
  ])) {
    url.searchParams.append("language", language);
  }
  for (const term of preferences.personalization_dictionary_terms) {
    url.searchParams.append("keywords", term);
  }
  return url;
}

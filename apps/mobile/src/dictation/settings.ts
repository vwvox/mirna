import * as Linking from "expo-linking";
import { Platform } from "react-native";

import { execute, useLiveQuery } from "@/db";
import { logDiagnostic } from "@/lib/diagnostics";
import { readPreferences } from "@/settings/preferences";
import { readProviderKey, readProviderSetup } from "@/settings/providers";

import { configureDictation } from "../../modules/dictation";
import {
  DICTATION_SETTING_ID,
  nativeDictationConfig,
  parseDictationChoices,
  type DictationChoice,
  type DictationChoices,
  type ResolvedEndpoint,
} from "./model";

const SQL = "SELECT value_json FROM app_settings WHERE id = ?";

export function useDictationChoices(): DictationChoices {
  const { data } = useLiveQuery<{ value_json: string }, DictationChoices>({
    sql: SQL,
    params: [DICTATION_SETTING_ID],
    mapRows: (rows) => parseDictationChoices(rows[0]?.value_json ?? null),
  });
  return data ?? parseDictationChoices(null);
}

export async function readDictationChoices(): Promise<DictationChoices> {
  const rows = await execute<{ value_json: string }>(SQL, [
    DICTATION_SETTING_ID,
  ]);
  return parseDictationChoices(rows[0]?.value_json ?? null);
}

/** Saves the choices and hands them to the dictation service right away. */
export async function saveDictationChoices(
  account: string | null,
  choices: DictationChoices,
) {
  await execute(
    `INSERT INTO app_settings (id, value_json, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    [DICTATION_SETTING_ID, JSON.stringify(choices), new Date().toISOString()],
  );
  await syncDictation(account, choices);
}

async function resolve(
  account: string | null,
  kind: "stt" | "llm",
  choice: DictationChoice | null,
): Promise<ResolvedEndpoint | null> {
  if (!choice) return null;
  const [setup, apiKey] = await Promise.all([
    readProviderSetup(account, kind, choice.provider),
    readProviderKey(account, kind, choice.provider),
  ]);
  if (!apiKey) return null;
  return {
    provider: choice.provider,
    baseUrl: setup.baseUrl,
    model: choice.model,
    apiKey,
  };
}

/**
 * Hands the current choices, language, dictionary and keys to the native dictation service.
 * Runs when the app opens and after every change, so the bubble always uses the latest.
 */
export async function syncDictation(
  account: string | null,
  known?: DictationChoices,
) {
  if (Platform.OS !== "android") return;
  try {
    const [choices, preferences] = await Promise.all([
      known ?? readDictationChoices(),
      readPreferences(),
    ]);
    const [speech, polish] = await Promise.all([
      resolve(account, "stt", choices.speech),
      resolve(account, "llm", choices.polish),
    ]);
    configureDictation(
      nativeDictationConfig({
        choices,
        mainLanguage: preferences.ai_language,
        terms: preferences.personalization_dictionary_terms,
        replacements: preferences.personalization_dictionary_replacements,
        settingsUrl: Linking.createURL("/settings/dictation"),
        historyUrl: Linking.createURL("/dictations"),
        speech,
        polish,
      }),
    );
  } catch (error) {
    logDiagnostic(
      "dictation_sync_failed",
      { error: error instanceof Error ? error.name : "unknown" },
      "warning",
    );
  }
}

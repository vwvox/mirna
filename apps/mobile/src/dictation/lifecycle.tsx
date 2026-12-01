import { useEffect } from "react";
import { Platform } from "react-native";

import { usePreferences } from "@/settings/preferences";

import { syncDictation } from "./settings";

/**
 * Keeps the dictation service in step with the app: its language follows the main language and
 * its dictionary follows Settings › Dictionary, so the bubble spells new terms right away.
 */
export function DictationLifecycle({
  accountUserId,
}: {
  accountUserId: string | null;
}) {
  const preferences = usePreferences();
  const language = preferences.ai_language;
  const terms = preferences.personalization_dictionary_terms.join("\n");
  useEffect(() => {
    if (Platform.OS !== "android") return;
    void syncDictation(accountUserId);
  }, [accountUserId, language, terms]);
  return null;
}

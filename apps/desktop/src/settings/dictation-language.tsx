import { Trans, useLingui } from "@lingui/react/macro";
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";

import { dictationLanguage } from "~/dictation/language";
import {
  CORE_TRANSCRIPTION_LANGUAGE_CODES,
  getBaseLanguageCode,
  getBaseLanguageDisplayName,
} from "~/settings/general/language";
import {
  SearchableSelect,
  type SearchableSelectOption,
} from "~/settings/general/searchable-select";
import { useSetSettingValue } from "~/settings/queries";
import { SettingRow } from "~/settings/setting-row";
import { useConfigValues } from "~/shared/config";
import { isSupportedLanguagesBatch } from "~/stt/capabilities";
import { getBatchProvider } from "~/stt/useRunBatch";

const MAIN = "__main__";

/** The one language dictation transcribes; it never detects another on its own. */
export function DictationLanguage() {
  const { i18n, t } = useLingui();
  const values = useConfigValues([
    "ai_language",
    "dictation_language",
    "current_stt_provider",
    "current_stt_model",
    "dictation_stt_provider",
    "dictation_stt_model",
  ] as const);
  const setLanguage = useSetSettingValue("dictation_language");
  const language = dictationLanguage(
    values.dictation_language,
    values.ai_language,
  );
  const languageName = getBaseLanguageDisplayName(language, i18n.locale);
  const mainName = getBaseLanguageDisplayName(values.ai_language, i18n.locale);

  const main = getBaseLanguageCode(values.ai_language);
  // A pick that matches the main language shows as the main language.
  const selected =
    values.dictation_language &&
    getBaseLanguageCode(values.dictation_language) !== main
      ? values.dictation_language
      : MAIN;

  const options: SearchableSelectOption[] = useMemo(() => {
    const codes = [
      ...new Set(CORE_TRANSCRIPTION_LANGUAGE_CODES.map(getBaseLanguageCode)),
    ].filter((code) => code !== main);
    return [
      { value: MAIN, label: mainName, detail: t`main` },
      ...codes
        .map((code) => ({
          value: code,
          label: getBaseLanguageDisplayName(code, i18n.locale),
        }))
        .sort((a, b) => a.label.localeCompare(b.label, i18n.locale)),
    ];
  }, [i18n.locale, main, mainName, t]);

  const ownModel = !!(
    values.dictation_stt_provider && values.dictation_stt_model
  );
  const provider = ownModel
    ? values.dictation_stt_provider
    : values.current_stt_provider;
  const model = ownModel
    ? values.dictation_stt_model
    : values.current_stt_model;
  const supported = useQuery({
    queryKey: ["dictation-language-supported", provider, model, language],
    queryFn: async () => {
      const batch = getBatchProvider(provider!, model!);
      return batch ? isSupportedLanguagesBatch(batch, model, [language]) : true;
    },
    enabled: !!provider && !!model,
  });

  return (
    <div className="flex flex-col gap-2">
      <SettingRow
        title={<Trans>Language</Trans>}
        description={
          <Trans>
            Dictation always transcribes this language and never tries to detect
            another one.
          </Trans>
        }
      >
        {(labelProps) => (
          <SearchableSelect
            {...labelProps}
            value={selected}
            onChange={(value) => setLanguage(value === MAIN ? "" : value)}
            options={options}
            placeholder={t`Select language`}
            searchPlaceholder={t`Search language...`}
            emptyMessage={t`No matching languages found`}
            className="w-full"
          />
        )}
      </SettingRow>
      {supported.data === false && (
        <p role="alert" className="text-destructive text-xs">
          <Trans>
            Your dictation speech model can't transcribe {languageName}. Choose
            another speech model above, or another language.
          </Trans>
        </p>
      )}
    </div>
  );
}

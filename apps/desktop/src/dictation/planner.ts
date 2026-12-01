import { arch, platform } from "@tauri-apps/plugin-os";
import { useMemo, useRef } from "react";

import {
  commands as dictation,
  type ContextSnapshot,
  type DictationPolicy,
  type PreviewConfig,
  type TargetApp,
} from "@anlg/plugin-dictation";
import { commands as localStt, type LocalModel } from "@anlg/plugin-local-stt";

import { useDictationAccount } from "./account";
import { DictationRetired, type DictationPlan } from "./engine";
import { dictationLanguage } from "./language";
import {
  addSuggestions,
  parseReplacements,
  parseSuggestions,
} from "./learning";
import { appCategory, parseWritingStyle } from "./styles";

import { refineDictation } from "~/ai/dictation-refine";
import {
  useLanguageModel,
  useLLMConnection,
} from "~/ai/hooks/useLLMConnection";
import { useAuth } from "~/auth";
import { getBaseLanguageDisplayName } from "~/settings/general/language";
import {
  getStoredSettingValues,
  updateSettingValue,
  useSettingsReady,
} from "~/settings/queries";
import { resolveConfigValue, useConfigValues } from "~/shared/config";
import {
  isDesktopLocalSttAvailable,
  isLocalFileSttModel,
  isOnDeviceSttModel,
  isSupportedLanguagesBatch,
} from "~/stt/capabilities";
import { getBatchProvider, useRunBatch } from "~/stt/useRunBatch";
import { useSTTConnection } from "~/stt/useSTTConnection";

const LOCAL_UNAVAILABLE =
  "Your local transcription model can't finish this dictation. Check Settings > Transcription; Mirna won't send it to a cloud provider instead.";
const DICTATION_LOCAL_UNAVAILABLE =
  "Your dictation speech model can't finish this dictation. Check the speech model in Settings > Dictation; Mirna won't send it to a cloud provider instead.";

/**
 * The on-device speech model stays loaded this long after each dictation, so the next one
 * starts at full speed; the bridge lets it go sooner when the Mac runs short of memory.
 */
export const DICTATION_MODEL_HOLD_SECONDS = 4 * 60 * 60;
// A press, its plan and the mount can each ask; one load request covers them.
const WARM_AGAIN_MS = 5_000;

// Names shown while cleanup runs; any other provider shows its own id, capitalised.
const POLISHER_NAMES: Record<string, string> = {
  anthropic: "Anthropic",
  apple_foundation: "Apple Intelligence",
  claude: "Claude",
  chatgpt: "ChatGPT",
  deepseek: "DeepSeek",
  google_generative_ai: "Gemini",
  google_vertex_ai: "Gemini",
  groq: "Groq",
  lmstudio: "LM Studio",
  mistral: "Mistral",
  ollama: "Ollama",
  openai: "OpenAI",
  openrouter: "OpenRouter",
  xai: "Grok",
  grok: "Grok",
};

/** Who cleans up the words, and whether that happens off this Mac. */
export function describePolisher(
  providerId: string | undefined,
  baseUrl: string | undefined,
): { label: string; cloud: boolean } | null {
  if (!providerId) return null;
  const label =
    POLISHER_NAMES[providerId] ??
    providerId.charAt(0).toUpperCase() + providerId.slice(1);
  const onDevice =
    providerId === "apple_foundation" || (!!baseUrl && isLoopback(baseUrl));
  return { label, cloud: !onDevice };
}

const SETTING_KEYS = [
  "current_stt_provider",
  "current_stt_model",
  "dictation_stt_provider",
  "dictation_stt_model",
  "dictation_llm_provider",
  "dictation_llm_model",
  "microphone_device",
  "ai_language",
  "dictation_language",
  "personalization_dictionary_terms",
  "personalization_dictionary_replacements",
  "dictation_live_preview",
  "dictation_cleanup",
  "dictation_voice_edit",
  "dictation_context",
  "dictation_learning",
  "dictation_ducking",
  "dictation_sounds",
  "dictation_style_personal",
  "dictation_style_work",
  "dictation_style_email",
  "dictation_style_other",
  "dictation_recovery",
  "dictation_term_weights",
] as const;

let learningWrites: Promise<void> = Promise.resolve();

/** One learning write at a time, each from the stored value it read, so none is lost. */
function serialLearning(task: () => Promise<void>) {
  const next = learningWrites.then(task).catch((error: unknown) => {
    if (!(error instanceof DictationRetired)) throw error;
  });
  learningWrites = next.catch(() => {});
  return next;
}

/**
 * Persists a learning value only if learning still applies when the settings write itself
 * runs: it can wait behind other settings writes while the account or the option changes.
 */
function learningWrite<
  K extends "dictation_term_weights" | "dictation_dictionary_suggestions",
>(
  key: K,
  learning: () => boolean,
  next: (current: string | undefined) => string,
) {
  return updateSettingValue(key, (current) => {
    if (!learning()) throw new DictationRetired();
    return next(current);
  });
}

export type DictationOptions = {
  context: boolean;
  learning: boolean;
  voiceEdit: boolean;
  cleanup: boolean;
};

/**
 * Captures, per operation, the person's current transcription route, cleanup policy and
 * dictation options. Local transcription stays local: a local route that cannot finish
 * a recording fails instead of reaching a cloud provider.
 */
export function useDictationPlanner(sessionId: string) {
  const values = useConfigValues(SETTING_KEYS);
  const sttOverride = useDictationOverride(
    values.dictation_stt_provider,
    values.dictation_stt_model,
  );
  const llmOverride = useDictationOverride(
    values.dictation_llm_provider,
    values.dictation_llm_model,
  );
  const runBatch = useRunBatch(sessionId);
  const stt = useSTTConnection(sttOverride);
  const auth = useAuth();
  const account = useDictationAccount();
  const model = useLanguageModel(undefined, llmOverride);
  const llm = useLLMConnection(llmOverride).conn;
  const settingsReady = useSettingsReady();
  const localUnavailable = sttOverride
    ? DICTATION_LOCAL_UNAVAILABLE
    : LOCAL_UNAVAILABLE;
  const latest = useRef({
    runBatch,
    stt,
    auth,
    account,
    model,
    llm,
    settingsReady,
    values,
    localUnavailable,
  });
  latest.current = {
    runBatch,
    stt,
    auth,
    account,
    model,
    llm,
    settingsReady,
    values,
    localUnavailable,
  };

  // Learning writes only while the same account is signed in with learning still on.
  const isLearning = (accountId: string) =>
    latest.current.account === accountId &&
    latest.current.values.dictation_learning;

  const warmedAt = useRef(0);
  const planner = useRef({
    microphone: () => latest.current.values.microphone_device,

    /**
     * Loads the on-device speech model now, while the person is still talking, and keeps it
     * loaded a while after each use. Loads only a downloaded model; nothing leaves the device.
     */
    warm: () => {
      const { stt } = latest.current;
      const conn = stt.conn;
      if (!stt.isLocalModel || !conn?.model.startsWith("soniqo-")) return;
      const now = Date.now();
      if (now - warmedAt.current < WARM_AGAIN_MS) return;
      warmedAt.current = now;
      // Never waited on: a dictation that finishes first just loads the model itself.
      void (async () => {
        try {
          await localStt.prepareModel(
            conn.model as LocalModel,
            DICTATION_MODEL_HOLD_SECONDS,
            false,
          );
        } catch {
          // The next press asks again.
        }
      })();
    },

    options: (): DictationOptions => {
      const { values } = latest.current;
      return {
        context: values.dictation_context,
        learning: values.dictation_learning,
        voiceEdit: values.dictation_voice_edit,
        cleanup: values.dictation_cleanup,
      };
    },

    plan: async ({
      accountId,
      context,
      app = null,
    }: {
      accountId: string;
      context: ContextSnapshot | null;
      /** The app the text goes into, which picks the writing style; none for Mirna's own fields. */
      app?: TargetApp | null;
    }): Promise<DictationPlan> => {
      const { stt, auth, model, llm, settingsReady, values, localUnavailable } =
        latest.current;
      planner.warm();
      const conn = stt.conn;
      const localOnly =
        stt.isLocalModel || (!!conn && isLoopback(conn.baseUrl));
      if (localOnly && !conn) throw new Error(localUnavailable);
      const ownModel = !!(
        values.dictation_stt_provider && values.dictation_stt_model
      );
      const policy: DictationPolicy = {
        provider:
          conn?.provider ??
          (ownModel
            ? values.dictation_stt_provider
            : values.current_stt_provider) ??
          "",
        model:
          conn?.model ??
          (ownModel ? values.dictation_stt_model : values.current_stt_model) ??
          null,
        localOnly,
      };
      const language = dictationLanguage(
        values.dictation_language,
        values.ai_language,
      );
      const languages = [language];
      const dictionary = values.personalization_dictionary_terms ?? [];
      const replacements = parseReplacements(
        values.personalization_dictionary_replacements,
      );
      const weights = values.dictation_learning
        ? values.dictation_term_weights || null
        : null;
      // Ranked while the microphone opens; the stream and batch wait for it.
      const keywords = (async () => {
        try {
          return await dictation.rankDictationTerms({
            accountId,
            nowMs: Date.now(),
            dictionary,
            replacements,
            contextTerms: context?.terms ?? [],
            weights,
            limit: null,
          });
        } catch {
          return dictionary;
        }
      })();
      const textPolicy = settingsReady
        ? {
            cleanup: values.dictation_cleanup,
            voiceEdit: values.dictation_voice_edit,
          }
        : null;
      const isCloudModel = stt.isCloudModel;
      const style = parseWritingStyle(
        values[`dictation_style_${appCategory(app)}`],
      );

      return {
        policy,
        microphoneDevice: values.microphone_device || null,
        recovery: values.dictation_recovery,
        ducking: values.dictation_ducking,
        sounds: values.dictation_sounds,
        livePreview: values.dictation_live_preview,
        cloudSpeech: !localOnly,
        polish:
          textPolicy?.cleanup && model
            ? describePolisher(llm?.providerId, llm?.baseUrl)
            : null,
        stream: async (): Promise<PreviewConfig | null> => {
          if (!conn) return null;
          const session = isCloudModel
            ? await auth.getSessionForRequest().catch(() => null)
            : null;
          if (isCloudModel && !session) return null;
          return {
            provider: conn.provider,
            baseUrl: conn.baseUrl,
            apiKey: (isCloudModel ? session?.access_token : conn.apiKey) ?? "",
            params: {
              model: conn.model,
              channels: 1,
              sample_rate: 16000,
              languages,
              keywords: await keywords,
              num_speakers: 1,
              min_speakers: null,
              max_speakers: null,
              custom_query: null,
            },
          };
        },
        transcribe: async (audioPath, signal) => {
          const current = latest.current;
          if (policy.localOnly) {
            const now = current.stt.conn;
            if (
              !conn ||
              !now ||
              now.provider !== conn.provider ||
              now.model !== conn.model ||
              !(await canBatchLocally(conn))
            )
              throw new Error(localUnavailable);
            if (
              !(await isSupportedLanguagesBatch(
                getBatchProvider(conn.provider, conn.model)!,
                conn.model,
                languages,
              ))
            )
              throw new Error(unsupportedLanguage(language));
          }
          signal.throwIfAborted();
          let text = "";
          await current.runBatch(audioPath, {
            signal,
            deferAudioFinalization: true,
            notifyOnCompletion: false,
            numSpeakers: 1,
            keywords: await keywords,
            languages,
            trustLanguages: true,
            ...(conn
              ? {
                  provider: conn.provider,
                  model: conn.model,
                  baseUrl: conn.baseUrl,
                  apiKey: conn.apiKey,
                }
              : {}),
            handlePersist: (words) => {
              text = words
                .slice()
                .sort((a, b) => a.start_ms - b.start_ms)
                .map((word) => word.text)
                .join("")
                .replace(/\s+/gu, " ")
                .trim();
            },
          });
          return text;
        },
        refine: async (request, signal) =>
          refineDictation({
            model,
            signal,
            request: {
              operationId: request.operationId,
              nowMs: Date.now(),
              text: request.text,
              selection: textPolicy?.voiceEdit ? request.selection : null,
              policy: textPolicy,
              modelReady: model !== null,
              terms: await keywords,
              replacements,
              instructions: null,
              style,
              before: request.before,
              context: request.context,
            },
          }),
      };
    },

    /** Weighs the terms of a delivered dictation; only when learning is on. */
    used: (accountId: string, text: string) =>
      serialLearning(async () => {
        const learning = () => isLearning(accountId);
        if (!learning()) return;
        const stored = await getStoredSettingValues();
        const weights = await dictation.recordDictationTerms({
          accountId,
          nowMs: Date.now(),
          dictionary: resolveConfigValue(
            "personalization_dictionary_terms",
            stored,
          ),
          weights: resolveConfigValue("dictation_term_weights", stored) || null,
          event: { type: "used", text },
        });
        if (!learning()) return;
        await learningWrite("dictation_term_weights", learning, () => weights);
      }),

    /** Suggests dictionary terms from what the person kept of this dictation. */
    kept: (
      accountId: string,
      inserted: string,
      kept: string,
      isCurrent: () => boolean,
    ) =>
      serialLearning(async () => {
        const learning = () => isCurrent() && isLearning(accountId);
        if (!learning() || kept === inserted.trim()) return;
        const stored = await getStoredSettingValues();
        const dictionary = resolveConfigValue(
          "personalization_dictionary_terms",
          stored,
        );
        const current = parseSuggestions(
          resolveConfigValue("dictation_dictionary_suggestions", stored),
          accountId,
        )!;
        const terms = await dictation.suggestDictationTerms({
          inserted,
          kept,
          dictionary,
          seen: [...current.terms, ...current.dismissed],
        });
        if (!terms.length || !learning()) return;
        const weights = await dictation.recordDictationTerms({
          accountId,
          nowMs: Date.now(),
          dictionary,
          weights: resolveConfigValue("dictation_term_weights", stored) || null,
          event: { type: "corrected", terms },
        });
        if (!learning()) return;
        // Read-modify-write, so a suggestion settled meanwhile in Dictionary stays settled.
        await learningWrite(
          "dictation_dictionary_suggestions",
          learning,
          (value) =>
            JSON.stringify(
              addSuggestions(parseSuggestions(value, accountId)!, terms),
            ),
        );
        await learningWrite("dictation_term_weights", learning, () => weights);
      }),
  }).current;

  return planner;
}

function canBatchLocally(conn: { provider: string; model: string }) {
  if (!getBatchProvider(conn.provider, conn.model)) return false;
  return !(
    (isOnDeviceSttModel(conn.provider, conn.model) ||
      isLocalFileSttModel(conn.provider, conn.model)) &&
    !isDesktopLocalSttAvailable(platform(), arch())
  );
}

function unsupportedLanguage(language: string) {
  const name = getBaseLanguageDisplayName(language);
  return `Your dictation speech model can't transcribe ${name}. Choose another language or speech model in Settings > Dictation; Mirna won't send it to a cloud provider instead.`;
}

export function isLoopback(baseUrl: string) {
  try {
    const host = new URL(baseUrl).hostname;
    return (
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "[::1]" ||
      host === "::1"
    );
  } catch {
    return false;
  }
}

/** A provider and model chosen for dictation only, or null to use the main selection. */
function useDictationOverride(
  provider: string | undefined,
  model: string | undefined,
) {
  return useMemo(
    () => (provider && model ? { provider, model } : null),
    [provider, model],
  );
}

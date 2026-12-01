// Phone dictation's choices and how they become the native service's settings.
// Pure, so it can be tested without the app.

export type WritingStyle = "formal" | "casual" | "veryCasual";
export type AppKind = "personal" | "work" | "email" | "other";

export type DictationChoice = { provider: string; model: string };

/** What the person chose in Settings › Dictation. Stored as one app_settings row. */
export type DictationChoices = {
  /** Show the bubble above the keyboard. */
  bubble: boolean;
  /** "" follows the main language. Dictation never detects the language (as on the Mac). */
  language: string;
  /** Tidy the words with the polish provider before typing them. */
  cleanup: boolean;
  /** Dictating over selected text edits it ("make this shorter"). */
  voiceEdit: boolean;
  styles: Record<AppKind, WritingStyle>;
  instructions: string;
  haptics: boolean;
  keepRecent: boolean;
  speech: DictationChoice | null;
  polish: DictationChoice | null;
};

export const DICTATION_SETTING_ID = "mirna_dictation";

export const DEFAULT_DICTATION: DictationChoices = {
  bubble: true,
  language: "",
  cleanup: true,
  voiceEdit: false,
  styles: {
    personal: "formal",
    work: "formal",
    email: "formal",
    other: "formal",
  },
  instructions: "",
  haptics: true,
  keepRecent: true,
  speech: null,
  polish: null,
};

/** Speech-to-text providers the phone's dictation calls directly (see Providers.kt). */
export const DICTATION_SPEECH_PROVIDERS = [
  "groq",
  "openai",
  "deepgram",
  "elevenlabs",
  "mistral",
  "together",
  "custom",
] as const;

/** Text models the phone's dictation can polish with (see Providers.kt). */
export const DICTATION_POLISH_PROVIDERS = [
  "deepseek",
  "groq",
  "openai",
  "anthropic",
  "google_generative_ai",
  "openrouter",
  "mistral",
  "cerebras",
  "together",
  "xai",
  "fireworks",
  "moonshot",
  "zai",
  "siliconflow",
  "alibaba_cloud",
  "venice",
  "cohere",
  "custom",
] as const;

/** A fast, sensible first model for dictation; the person can pick another. */
const SPEECH_MODELS: Record<string, string> = {
  groq: "whisper-large-v3-turbo",
  openai: "gpt-4o-mini-transcribe",
  deepgram: "nova-3",
  elevenlabs: "scribe_v2",
  mistral: "voxtral-mini-2602",
  together: "openai/whisper-large-v3",
  custom: "whisper-1",
};

const POLISH_MODELS: Record<string, string> = {
  // The model the Mac's dictation polishes with.
  deepseek: "deepseek-flash",
};

export function defaultDictationModel(
  kind: "speech" | "polish",
  provider: string,
): string {
  return (kind === "speech" ? SPEECH_MODELS : POLISH_MODELS)[provider] ?? "";
}

const STYLES: readonly WritingStyle[] = ["formal", "casual", "veryCasual"];

function choice(value: unknown, allowed: readonly string[]) {
  if (!value || typeof value !== "object") return null;
  const { provider, model } = value as Record<string, unknown>;
  if (typeof provider !== "string" || !allowed.includes(provider)) return null;
  return {
    provider,
    model: typeof model === "string" ? model.trim().slice(0, 200) : "",
  };
}

/** Reads the stored row, keeping only values that make sense. */
export function parseDictationChoices(json: string | null): DictationChoices {
  let value: Record<string, unknown> = {};
  try {
    const parsed: unknown = json ? JSON.parse(json) : {};
    if (parsed && typeof parsed === "object")
      value = parsed as Record<string, unknown>;
  } catch {
    value = {};
  }
  const flag = (key: keyof DictationChoices) =>
    typeof value[key] === "boolean"
      ? (value[key] as boolean)
      : (DEFAULT_DICTATION[key] as boolean);
  const styles = { ...DEFAULT_DICTATION.styles };
  const storedStyles = value.styles;
  if (storedStyles && typeof storedStyles === "object")
    for (const kind of Object.keys(styles) as AppKind[]) {
      const style = (storedStyles as Record<string, unknown>)[kind];
      if (STYLES.includes(style as WritingStyle))
        styles[kind] = style as WritingStyle;
    }
  return {
    bubble: flag("bubble"),
    language:
      typeof value.language === "string" &&
      /^([a-z]{2,3}(-[A-Za-z0-9]{2,8})*)?$/.test(value.language)
        ? value.language
        : "",
    cleanup: flag("cleanup"),
    voiceEdit: flag("voiceEdit"),
    styles,
    instructions:
      typeof value.instructions === "string"
        ? value.instructions.slice(0, 4000)
        : "",
    haptics: flag("haptics"),
    keepRecent: flag("keepRecent"),
    speech: choice(value.speech, DICTATION_SPEECH_PROVIDERS),
    polish: choice(value.polish, DICTATION_POLISH_PROVIDERS),
  };
}

export type ResolvedEndpoint = {
  provider: string;
  baseUrl: string;
  model: string;
  apiKey: string;
};

/**
 * The settings the native service reads. A provider without a key or model is left out, so the
 * bubble asks the person to finish setting it up instead of failing at the provider.
 */
export function nativeDictationConfig({
  choices,
  mainLanguage,
  terms,
  replacements,
  settingsUrl,
  historyUrl,
  speech,
  polish,
}: {
  choices: DictationChoices;
  mainLanguage: string;
  terms: readonly string[];
  replacements: readonly { from: string; to: string }[];
  settingsUrl: string;
  historyUrl: string;
  speech: ResolvedEndpoint | null;
  polish: ResolvedEndpoint | null;
}) {
  const usable = (endpoint: ResolvedEndpoint | null) =>
    endpoint && endpoint.apiKey && endpoint.model && endpoint.baseUrl
      ? endpoint
      : null;
  return {
    bubble: choices.bubble,
    language: choices.language || mainLanguage || "en",
    terms: [...terms],
    replacements: replacements.map(({ from, to }) => ({ from, to })),
    cleanup: choices.cleanup,
    voiceEdit: choices.voiceEdit,
    styles: choices.styles,
    instructions: choices.instructions.trim(),
    haptics: choices.haptics,
    keepRecent: choices.keepRecent,
    settingsUrl,
    historyUrl,
    speech: usable(speech),
    polish: usable(polish),
  };
}

import { NativeModule, requireOptionalNativeModule } from "expo";

declare class MirnaDictationModule extends NativeModule {
  status(): string;
  configure(json: string): void;
  openAccessibilitySettings(): boolean;
  openAppInfo(): boolean;
  recent(): string;
  clearRecent(): void;
  deleteRecent(at: number): void;
  copy(text: string): boolean;
}

const native =
  requireOptionalNativeModule<MirnaDictationModule>("MirnaDictation");

export type DictationStatus = {
  /** The native module is in this build (Android only). */
  available: boolean;
  /** Switched on in Android's accessibility settings. */
  enabled: boolean;
  /** The service is connected now. */
  running: boolean;
  microphone: boolean;
  /** The Mac's text rules loaded (cleanup, caret fitting). */
  rules: boolean;
};

/** A provider connection as the phone's dictation service uses it. */
export type DictationEndpoint = {
  provider: string;
  baseUrl: string;
  model: string;
  apiKey: string;
};

export type NativeDictationConfig = {
  bubble: boolean;
  language: string;
  terms: string[];
  /** Phrases said and what to type in their place, from Settings › Dictionary. */
  replacements: { from: string; to: string }[];
  cleanup: boolean;
  voiceEdit: boolean;
  styles: Record<"personal" | "work" | "email" | "other", string>;
  instructions: string;
  haptics: boolean;
  keepRecent: boolean;
  settingsUrl: string;
  historyUrl: string;
  speech: DictationEndpoint | null;
  polish: DictationEndpoint | null;
};

export type RecentDictation = {
  at: number;
  text: string;
  app: string;
  delivery: "typed" | "pasted" | "copied" | "nothing";
};

export function dictationStatus(): DictationStatus {
  const off = {
    available: false,
    enabled: false,
    running: false,
    microphone: false,
    rules: false,
  };
  if (!native) return off;
  try {
    return { available: true, ...JSON.parse(native.status()) };
  } catch {
    return off;
  }
}

/** Hands the settings to the dictation service; keys are encrypted on the phone. */
export function configureDictation(config: NativeDictationConfig) {
  try {
    native?.configure(JSON.stringify(config));
  } catch (error) {
    console.warn("[dictation] could not save settings", error);
  }
}

export function openDictationAccessibility(): boolean {
  try {
    return native?.openAccessibilitySettings() ?? false;
  } catch {
    return false;
  }
}

export function openMirnaAppInfo(): boolean {
  try {
    return native?.openAppInfo() ?? false;
  } catch {
    return false;
  }
}

export function recentDictations(): RecentDictation[] {
  try {
    return native ? (JSON.parse(native.recent()) as RecentDictation[]) : [];
  } catch {
    return [];
  }
}

export function clearRecentDictations() {
  try {
    native?.clearRecent();
  } catch {
    // Nothing to clear.
  }
}

/** Deletes one dictation; [at] is its id. */
export function deleteRecentDictation(at: number) {
  native?.deleteRecent(at);
}

/** Copies words to the clipboard, hidden from Android's clipboard preview. */
export function copyDictation(text: string): boolean {
  try {
    return native?.copy(text) ?? false;
  } catch {
    return false;
  }
}

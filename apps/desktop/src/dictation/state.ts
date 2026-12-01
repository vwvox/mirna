import { create } from "zustand";

import type { DictationPlan, EnginePhase } from "./engine";

/** Shown in place of the pill after a dictation ends badly, or with a note worth knowing. */
export type DictationNotice = {
  id: number;
  title: string;
  body: string | null;
  /** The last dictation's words can be copied from it. */
  copy: boolean;
};

export const useDictationStatus = create<{
  capturingShortcut: boolean;
  phase: EnginePhase;
  error: string | null;
  lastTranscript: string;
  ready: boolean;
  retry: number;
  owner: string | null;
  presentedOwner: string | null;
  microphone: string;
  amplitude: number;
  text: string;
  partial: string;
  previewEnabled: boolean;
  previewUnavailable: boolean;
  latched: boolean;
  polishing: boolean;
  cloudSpeech: boolean;
  polish: DictationPlan["polish"];
  /** When this dictation started listening, for the hands-free clock. */
  startedAt: number;
  notice: DictationNotice | null;
  expanded: boolean;
  cancel: (() => void) | null;
  finish: (() => void) | null;
  recoveryVersion: number;
}>(() => ({
  capturingShortcut: false,
  phase: "idle",
  error: null,
  lastTranscript: "",
  ready: false,
  retry: 0,
  owner: null,
  presentedOwner: null,
  microphone: "Default microphone",
  amplitude: 0,
  text: "",
  partial: "",
  previewEnabled: false,
  previewUnavailable: false,
  latched: false,
  polishing: false,
  cloudSpeech: false,
  polish: null,
  startedAt: 0,
  notice: null,
  expanded: false,
  cancel: null,
  finish: null,
  recoveryVersion: 0,
}));

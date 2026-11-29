import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { create } from "zustand";

import {
  commands,
  type RecallHit,
  type RecallStatus,
  type SearchInput,
  type SearchResult,
} from "~/types/tauri.gen";

export type { RecallHit, RecallStatus, SearchResult };
export type RecallMode = SearchInput["mode"];

export async function recallSearch(input: SearchInput): Promise<SearchResult> {
  const result = await commands.recallSearch(input);
  if (result.status === "error") throw new Error(result.error);
  return result.data;
}

const STATUS_KEY = ["recall", "status"] as const;

/** Whether search by meaning is ready; polls while the model downloads. */
export function useRecallStatus() {
  const query = useQuery({
    queryKey: STATUS_KEY,
    queryFn: async (): Promise<RecallStatus> => {
      const result = await commands.recallStatus();
      if (result.status === "error") throw new Error(result.error);
      return result.data;
    },
    refetchInterval: (state) => {
      const data = state.state.data;
      if (!data) return 5_000;
      if (data.downloading) return 700;
      // Embedding the notes after the download finishes.
      if (data.modelLoaded && data.embedded < data.passages) return 2_000;
      return false;
    },
  });
  return query.data ?? null;
}

export function useDownloadRecallModel() {
  const client = useQueryClient();
  return async () => {
    await commands.recallDownloadModel();
    await client.invalidateQueries({ queryKey: STATUS_KEY });
  };
}

/** True once meaning search can answer. */
export function meaningReady(status: RecallStatus | null): boolean {
  return Boolean(status?.modelLoaded && status.embedded > 0);
}

/** "12:05" or "1:02:10" for a moment in a recording. */
export function clockOf(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return "";
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const ss = String(seconds).padStart(2, "0");
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, "0")}:${ss}`
    : `${minutes}:${ss}`;
}

/** A request to open a note at a moment and play it, picked up by the note. */
type MomentRequest = { sessionId: string; startMs: number; endMs: number };

export const useMomentRequest = create<{
  request: MomentRequest | null;
  set: (request: MomentRequest | null) => void;
}>((set) => ({
  request: null,
  set: (request) => set({ request }),
}));

/** Debounced value, for searching as you type. */
export function useDebounced<T>(value: T, ms: number, set: (value: T) => void) {
  useEffect(() => {
    const timeout = setTimeout(() => set(value), ms);
    return () => clearTimeout(timeout);
  }, [value, ms, set]);
}

/** Colour for a speaker's initial, stable per name. */
const SPEAKER_COLOURS = [
  "#B4532F",
  "#2B5C9E",
  "#7A3B8C",
  "#5F6B63",
  "#2F7A47",
  "#A07A12",
];

export function speakerColour(name: string, isYou: boolean): string {
  if (isYou) return "#2E4A3B";
  let hash = 0;
  for (const ch of name) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return SPEAKER_COLOURS[hash % SPEAKER_COLOURS.length]!;
}

export function initialOf(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return "?";
  const first = Array.from(trimmed)[0]!;
  return first.toUpperCase();
}

export function isYouLabel(label: string): boolean {
  return /^(you|me)$/i.test(label.trim());
}

/** A question to ask as soon as the Ask page opens (from a person's page). */
export const usePendingQuestion = create<{
  question: string | null;
  set: (question: string | null) => void;
}>((set) => ({ question: null, set: (question) => set({ question }) }));

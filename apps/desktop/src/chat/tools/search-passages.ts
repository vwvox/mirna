import { tool } from "ai";
import { z } from "zod";

import { resolveFolderPaths, type ToolCallOptions } from "./current-session";
import type { ToolDependencies } from "./types";

import { clockOf, type RecallHit, recallSearch } from "~/recall/api";

/** A short, stable reference the model cites: the same passage always gets the same one. */
export function passageRef(passageId: string): string {
  let hash = 2166136261;
  for (let index = 0; index < passageId.length; index += 1) {
    hash ^= passageId.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return `P${(hash >>> 0).toString(36).slice(-4).padStart(4, "0")}`;
}

export type CitedPassage = {
  ref: string;
  meeting_id: string;
  note: string;
  date: string;
  kind: RecallHit["kind"];
  speaker: string;
  time: string;
  text: string;
  /** For playing the moment; the model can ignore these. */
  moment_ms: number | null;
  moment_end_ms: number | null;
  matched: RecallHit["matched"];
  words: RecallHit["momentWords"];
};

export type SearchPassagesOutput = {
  passages: CitedPassage[];
  searched_notes: number;
  meaning_search: boolean;
};

const MAX_TEXT = 700;

export function citedPassage(hit: RecallHit): CitedPassage {
  return {
    ref: passageRef(hit.passageId),
    meeting_id: hit.sessionId,
    note: hit.sessionTitle,
    date: hit.sessionDate,
    kind: hit.kind,
    speaker: hit.speaker,
    time: clockOf(hit.momentMs),
    text: hit.text.length > MAX_TEXT ? `${hit.text.slice(0, MAX_TEXT)}…` : hit.text,
    moment_ms: hit.momentMs,
    moment_end_ms: hit.momentEndMs,
    matched: hit.matched,
    words: hit.momentWords ?? [],
  };
}

export const buildSearchPassagesTool = (deps: ToolDependencies) =>
  tool({
    description: `
Search everything the person has recorded or written in Mirna for what was said: transcript passages (with speaker and the moment), summaries and typed notes, across all notes or the folders in scope.
It matches the exact words and, when the on-device model is downloaded, the meaning too (other words, other languages).
Use this FIRST for any question about what someone said, suggested, explained, promised or decided, in meetings, calls, lessons or voice notes.
Each passage has a ref like P3k9. Cite the refs your answer rests on.
`.trim(),
    inputSchema: z.object({
      query: z
        .string()
        .describe(
          "What to look for, in plain words. Include names, topics and key terms from the question.",
        ),
      mode: z
        .enum(["both", "words", "meaning"])
        .optional()
        .describe(
          "both (default) finds the exact words and the meaning; words only exact words.",
        ),
      limit: z.number().int().min(1).max(12).optional(),
    }),
    execute: async (
      params: { query: string; mode?: "both" | "words" | "meaning"; limit?: number },
      options?: ToolCallOptions,
    ): Promise<SearchPassagesOutput> => {
      const folderPaths = resolveFolderPaths(deps, options);
      const result = await recallSearch({
        query: params.query,
        mode: params.mode ?? "both",
        limit: params.limit ?? 8,
        folderPaths: folderPaths.length > 0 ? folderPaths : null,
        sessionIds: null,
        kinds: null,
      });
      return {
        passages: result.hits.map(citedPassage),
        searched_notes: result.searchedNotes,
        meaning_search: result.modelReady,
      };
    },
  });

export const PASSAGE_CITATION_GUIDANCE = `
Answering from what was said:
- For questions about past conversations, lessons, calls or voice notes (what someone said, suggested, explained, promised or decided), call search_passages first with the key words of the question. Search again with other words if the first results miss.
- Answer only from the passages you get. Start with one sentence that sums up the answer, then give the points as a short numbered list.
- After each point, cite the passages it rests on with their refs in square brackets, like [P3k9] or [P3k9][P8m2]. Cite only refs returned by search_passages in this conversation. Never invent a ref, a quote or a time.
- If something the person said they would do is still open, say so as the last point.
- If the passages don't answer the question, say so plainly instead of guessing.
`.trim();

import { type LanguageModel, Output, streamText } from "ai";
import { z } from "zod";
import { create } from "zustand";

import {
  commands as transcriptionCommands,
  type RenderedTranscriptSegment,
} from "@anlg/plugin-transcription";

import {
  parsePromisesDocument,
  type PromiseItem,
  type PromisePerson,
  type PromisesDocument,
} from "./types";

import { liveQueryClient } from "~/db";
import { loadLessonDocument, writeLessonDocument } from "~/lesson/documents";
import { sheetMaxOutputTokens } from "~/lesson/generate";
import { formatClock, parseClock } from "~/lesson/time";
import { sha256Hex } from "~/session/attachments";

const PROMPT_VERSION = "promises-v1";

export const aiPromisesSchema = z.object({
  promises: z.array(
    z.object({
      what: z
        .string()
        .describe("What will be done, as a short task starting with a verb: 'Send Marta the guest list'."),
      by: z.string().describe("Who promised it, as named in the transcript. 'you' for the person marked (you)."),
      to: z.array(z.string()).describe("Who it was promised to. 'you' for the person marked (you)."),
      quote: z.string().describe("The promise in the exact words of the transcript line, at most 25 words."),
      at: z.string().describe("The [mm:ss] time of the transcript line it was said in."),
      due: z.string().nullable().describe("The deadline in the words used ('by Friday', 'next week'), or null."),
      due_date: z
        .string()
        .nullable()
        .describe("That deadline as YYYY-MM-DD, worked out from the conversation's date, or null."),
      sure: z
        .boolean()
        .describe("True for a clear commitment; false when it may only be an idea or an offer."),
    }),
  ),
});

type AiPromises = z.infer<typeof aiPromisesSchema>;

const SYSTEM = `You read the transcript of one conversation (a meeting, call, lesson or voice note) and list the promises in it: things someone said they would do, or agreed to do, for someone else or for themselves.

Rules:
- Only promises actually made in this conversation. Not general plans, not things already done, not questions.
- One entry per promise. Write "what" as a short task, starting with a verb.
- "by" and "to" use the speaker names from the transcript. The person marked (you) is "you".
- "quote" must be copied from a single transcript line, word for word, and "at" is that line's time.
- Work out due_date only when a deadline was said; use the conversation's date to turn "Friday" or "next week" into a date.
- sure is false for soft offers ("I could lend you…", "maybe I'll…").
- If there are no promises, return an empty list.

Reply with one JSON object and nothing else, matching this JSON schema:
${JSON.stringify(z.toJSONSchema(aiPromisesSchema))}`;

export type PromiseContext = {
  sessionId: string;
  title: string;
  date: string;
  selfHumanId: string | null;
  participants: { humanId: string; name: string }[];
};

function isSelf(segment: RenderedTranscriptSegment, selfHumanId: string | null) {
  return Boolean(selfHumanId) && segment.key.speaker_human_id === selfHumanId;
}

export function formatPromiseTranscript(
  segments: RenderedTranscriptSegment[],
  selfHumanId: string | null,
): string {
  return segments
    .map((segment) => {
      const name = segment.speaker_label || "Someone";
      const you = isSelf(segment, selfHumanId) ? " (you)" : "";
      return `[${formatClock(segment.start_ms)}] ${name}${you}: ${segment.text.trim()}`;
    })
    .join("\n");
}

function tokens(text: string): string[] {
  const lower = text.toLowerCase().normalize("NFKC");
  const out: string[] = [];
  for (const word of lower.split(/[^\p{L}\p{N}']+/u)) {
    if (!word) continue;
    // Chinese and Japanese run on without spaces: count each character.
    if (/[㐀-鿿぀-ヿ]/u.test(word)) out.push(...Array.from(word));
    else out.push(word);
  }
  return out;
}

function overlap(quote: string[], line: string[]): number {
  if (quote.length === 0) return 0;
  const bag = new Map<string, number>();
  for (const token of line) bag.set(token, (bag.get(token) ?? 0) + 1);
  let hits = 0;
  for (const token of quote) {
    const left = bag.get(token) ?? 0;
    if (left > 0) {
      hits += 1;
      bag.set(token, left - 1);
    }
  }
  return hits / quote.length;
}

/**
 * Where a quote was said: the transcript line near `atMs` that holds most of
 * its words, or null when no line does. A promise without its moment is not
 * shown.
 */
export function locateQuote(
  segments: RenderedTranscriptSegment[],
  quote: string,
  atMs: number | null,
): { atMs: number; endMs: number } | null {
  const wanted = tokens(quote);
  if (wanted.length === 0) return null;
  let best: { score: number; segment: RenderedTranscriptSegment } | null = null;
  for (const segment of segments) {
    const near = atMs == null || Math.abs(segment.start_ms - atMs) <= 90_000;
    const score = overlap(wanted, tokens(segment.text)) - (near ? 0 : 0.15);
    if (!best || score > best.score) best = { score, segment };
  }
  if (!best || best.score < 0.55) return null;
  const { segment } = best;
  // Start at the first quoted word when the line is long.
  const first = wanted[0]!;
  const word = segment.words.find((w) => tokens(w.text).includes(first));
  const start = Math.max(segment.start_ms, (word?.start_ms ?? segment.start_ms) - 400);
  const end = Math.min(segment.end_ms, start + 15_000);
  return { atMs: start, endMs: Math.max(end, start + 2_500) };
}

function personOf(name: string, context: PromiseContext, selfName: string | null): PromisePerson {
  const trimmed = name.trim();
  const lower = trimmed.toLowerCase();
  if (lower === "you" || lower === "me" || (selfName && lower === selfName.toLowerCase())) {
    return { name: "You", humanId: context.selfHumanId, isYou: true };
  }
  const match = context.participants.find(
    (participant) =>
      participant.name.toLowerCase() === lower ||
      participant.name.toLowerCase().split(/\s+/)[0] === lower.split(/\s+/)[0],
  );
  return {
    name: match?.name ?? trimmed,
    humanId: match?.humanId ?? null,
    isYou: false,
  };
}

function itemKey(what: string, quote: string) {
  return `${what.trim().toLowerCase()}|${quote.trim().toLowerCase().slice(0, 40)}`;
}

/** The model's promises, placed in the recording, keeping what the person
 * already ticked, kept or dismissed. */
export function toPromiseItems(
  output: AiPromises,
  segments: RenderedTranscriptSegment[],
  context: PromiseContext,
  previous: PromiseItem[],
): PromiseItem[] {
  const selfName =
    segments.find((segment) => isSelf(segment, context.selfHumanId))?.speaker_label ?? null;
  const before = new Map(previous.map((item) => [itemKey(item.what, item.quote), item]));
  const items: PromiseItem[] = [];
  output.promises.forEach((promise, index) => {
    const moment = locateQuote(segments, promise.quote, parseClock(promise.at));
    if (!moment) return;
    const key = itemKey(promise.what, promise.quote);
    const old = before.get(key);
    const dueDate = /^\d{4}-\d{2}-\d{2}$/.test(promise.due_date ?? "") ? promise.due_date : null;
    items.push({
      id: old?.id ?? `${context.sessionId.slice(0, 8)}-${Date.now().toString(36)}-${index}`,
      what: promise.what.trim(),
      by: personOf(promise.by, context, selfName),
      to: promise.to.map((name) => personOf(name, context, selfName)),
      quote: promise.quote.trim(),
      dueText: promise.due?.trim() || null,
      dueDate,
      atMs: moment.atMs,
      endMs: moment.endMs,
      sure: promise.sure,
      kept: old?.kept ?? false,
      status: old?.status ?? "open",
      doneAt: old?.doneAt ?? null,
      reminderId: old?.reminderId ?? null,
    });
  });
  return items;
}

export type PromisesStatus = { state: "finding" } | { state: "error"; message: string };

export const usePromisesStatus = create<{ bySession: Record<string, PromisesStatus> }>(() => ({
  bySession: {},
}));

function setStatus(sessionId: string, status: PromisesStatus | null) {
  usePromisesStatus.setState((current) => {
    const bySession = { ...current.bySession };
    if (status) bySession[sessionId] = status;
    else delete bySession[sessionId];
    return { bySession };
  });
}

export async function loadPromiseContext(sessionId: string): Promise<PromiseContext | null> {
  const [session] = await liveQueryClient.execute<{
    title: string | null;
    at: string | null;
    owner: string | null;
    locked: number | null;
  }>(
    `SELECT title, COALESCE(NULLIF(started_at, ''), created_at) AS at,
            owner_user_id AS owner, locked
     FROM sessions WHERE id = ? AND deleted_at IS NULL`,
    [sessionId],
  );
  if (!session || session.locked) return null;
  const participants = await liveQueryClient.execute<{ humanId: string; name: string }>(
    `SELECT h.id AS humanId, h.name AS name
     FROM session_participants p JOIN humans h ON h.id = p.human_id
     WHERE p.session_id = ? AND p.deleted_at IS NULL AND h.deleted_at IS NULL
       AND trim(h.name) != ''`,
    [sessionId],
  );
  return {
    sessionId,
    title: session.title ?? "",
    date: session.at ?? new Date().toISOString(),
    selfHumanId: session.owner || null,
    participants,
  };
}

const inFlight = new Map<string, Promise<void>>();

function modelName(model: LanguageModel) {
  return typeof model === "string" ? model : model.modelId;
}

/**
 * Finds the promises in one note and keeps them with it. With `force` unset
 * it skips a note whose transcript hasn't changed since the last time.
 */
export function requestPromises(
  sessionId: string,
  model: LanguageModel | null,
  { force = false }: { force?: boolean } = {},
): Promise<void> {
  const running = inFlight.get(sessionId);
  if (running) return running;
  const task = (async () => {
    if (!model) return;
    const context = await loadPromiseContext(sessionId);
    if (!context) return;
    const rendered = await transcriptionCommands.renderSessionTranscript({
      session_id: sessionId,
      self_human_id: context.selfHumanId,
    });
    if (rendered.status === "error") throw new Error(rendered.error);
    const segments = (rendered.data?.segments ?? []).filter((s) => s.words.length > 0);
    if (segments.length === 0) return;
    const transcript = formatPromiseTranscript(segments, context.selfHumanId);
    const prompt = `${JSON.stringify(
      {
        conversation: context.title,
        date: context.date.slice(0, 10),
        weekday: new Date(context.date).toLocaleDateString("en-GB", { weekday: "long" }),
      },
      null,
      2,
    )}\n\nTranscript:\n${transcript}`;
    const sourceHash = await sha256Hex(
      new TextEncoder().encode(`${PROMPT_VERSION}\n${prompt}`).buffer as ArrayBuffer,
    );
    const existing = await loadPromisesDocument(sessionId);
    const [stored] = await liveQueryClient.execute<{ source_hash: string }>(
      `SELECT source_hash FROM session_documents WHERE id = ? AND deleted_at IS NULL`,
      [`${sessionId}:promises`],
    );
    if (!force && existing && stored?.source_hash === sourceHash) return;

    setStatus(sessionId, { state: "finding" });
    let streamError: unknown;
    const result = streamText({
      model,
      system: SYSTEM,
      prompt,
      output: Output.object({ schema: aiPromisesSchema }),
      maxRetries: 2,
      maxOutputTokens: sheetMaxOutputTokens(model),
      timeout: { totalMs: 180_000 },
      onError: ({ error }) => {
        streamError ??= error;
      },
    });
    let output: AiPromises;
    try {
      output = (await result.output) as AiPromises;
    } catch (error) {
      throw streamError ?? error;
    }
    const items = toPromiseItems(output, segments, context, existing?.items ?? []);
    const document: PromisesDocument = {
      version: 1,
      items,
      generatedAt: new Date().toISOString(),
      model: modelName(model),
    };
    await writeLessonDocument(sessionId, "promises", document, sourceHash);
    setStatus(sessionId, null);
  })()
    .catch((error: unknown) => {
      setStatus(sessionId, {
        state: "error",
        message: error instanceof Error ? error.message : String(error),
      });
    })
    .finally(() => inFlight.delete(sessionId));
  inFlight.set(sessionId, task);
  return task;
}

export function loadPromisesDocument(sessionId: string) {
  return loadLessonDocument(sessionId, "promises", parsePromisesDocument);
}

/** Changes one promise (ticked, kept, dismissed, copied to Reminders). */
export async function updatePromise(
  sessionId: string,
  itemId: string,
  change: Partial<PromiseItem>,
): Promise<void> {
  const document = await loadPromisesDocument(sessionId);
  if (!document) return;
  const [stored] = await liveQueryClient.execute<{ source_hash: string }>(
    `SELECT source_hash FROM session_documents WHERE id = ? AND deleted_at IS NULL`,
    [`${sessionId}:promises`],
  );
  const items = document.items.map((item) =>
    item.id === itemId ? { ...item, ...change } : item,
  );
  await writeLessonDocument(
    sessionId,
    "promises",
    { ...document, items },
    stored?.source_hash ?? "",
  );
}

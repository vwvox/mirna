import { type LanguageModel, Output, streamText } from "ai";
import { z } from "zod";

import { commands as transcriptionCommands } from "@anlg/plugin-transcription";

import { executeTransaction, liveQueryClient } from "~/db";
import { sheetMaxOutputTokens } from "~/lesson/generate";
import { formatClock } from "~/lesson/time";
import { locateQuote } from "~/promises/extract";
import type { PromiseRow } from "~/promises/queries";

const PROMPT_VERSION = "person-brief-v1";

export type BriefPoint = {
  lead: string;
  text: string;
  sessionId: string | null;
  atMs: number | null;
  endMs: number | null;
  late: boolean;
};

export type PersonBrief = {
  version: 1;
  sourceHash: string;
  generatedAt: string;
  points: BriefPoint[];
  topics: { name: string; conversations: number }[];
  /** The most telling moment of each conversation. */
  moments: Record<string, { atMs: number; endMs: number }>;
};

export const aiBriefSchema = z.object({
  points: z
    .array(
      z.object({
        lead: z.string().describe("A short bold opening: 'Last time', 'You owe her the guest list.'"),
        text: z.string().describe("One sentence to finish the point."),
        conversation: z.string().describe("The id of the conversation it comes from."),
        quote: z.string().describe("Words from that conversation's transcript, copied exactly, that back the point."),
        late: z.boolean().describe("True for something overdue."),
      }),
    )
    .describe("Three or four things worth knowing before seeing them again."),
  topics: z
    .array(z.object({ name: z.string(), conversations: z.number().int() }))
    .describe("What you talk about, most frequent first, at most five."),
  best_moments: z
    .array(z.object({ conversation: z.string(), quote: z.string() }))
    .describe("For each conversation, the line most worth hearing again, copied exactly."),
});

type AiBrief = z.infer<typeof aiBriefSchema>;

const SYSTEM = `You help someone get ready to see a person again. You get their recent conversations with that person (summaries and transcript excerpts, newest first) and the promises still open between them.

Write:
- points: three or four short points worth knowing before they meet again: what was agreed last time, what is owed either way (mark overdue ones late), what to ask about, news the person shared. Each point names the conversation it comes from and quotes the transcript words that back it.
- topics: what they talk about, with how many of the conversations touch each.
- best_moments: for each conversation, the one line most worth hearing again.

Quotes must be copied word for word from the transcripts given. Write about the person in the third person, and to the reader as "you". Keep every point to one sentence.

Reply with one JSON object and nothing else, matching this JSON schema:
${JSON.stringify(z.toJSONSchema(aiBriefSchema))}`;

export type PersonConversation = {
  id: string;
  title: string;
  at: string;
  durationMs: number | null;
  summary: string;
  folderPath: string;
};

const CONVERSATIONS_SQL = `
  SELECT s.id, COALESCE(s.title, '') AS title,
         COALESCE(NULLIF(s.started_at, ''), s.created_at) AS at,
         CASE WHEN s.started_at != '' AND s.ended_at != ''
              THEN (julianday(s.ended_at) - julianday(s.started_at)) * 86400000 END AS duration_ms,
         COALESCE((SELECT d.body FROM session_documents d
                   WHERE d.session_id = s.id AND d.kind IN ('summary', 'template_output')
                     AND d.deleted_at IS NULL ORDER BY d.updated_at DESC LIMIT 1), '') AS summary,
         COALESCE(s.folder_path, '') AS folder_path
  FROM sessions s
  WHERE s.deleted_at IS NULL AND COALESCE(s.locked, 0) = 0
    AND EXISTS (SELECT 1 FROM session_participants p
                WHERE p.session_id = s.id AND p.human_id = ?
                  AND p.source <> 'excluded' AND p.deleted_at IS NULL)
  ORDER BY at DESC
`;

export type ConversationRow = {
  id: string;
  title: string;
  at: string;
  duration_ms: number | null;
  summary: string;
  folder_path: string;
};

type DocNode = { type?: string; text?: string; content?: DocNode[] };

/** A summary as plain text, whether stored as Markdown or as editor JSON. */
export function summaryText(body: string): string {
  const trimmed = body.trim();
  if (!trimmed.startsWith("{")) return trimmed;
  try {
    const lines: string[] = [];
    const walk = (node: DocNode, prefix: string) => {
      if (typeof node.text === "string") {
        lines[lines.length - 1] = `${lines[lines.length - 1] ?? ""}${node.text}`;
        return;
      }
      const block = ["paragraph", "heading", "listItem", "taskItem", "codeBlock"].includes(node.type ?? "");
      if (block) lines.push(node.type === "heading" ? "# " : prefix);
      for (const child of node.content ?? []) walk(child, node.type === "bulletList" ? "- " : prefix);
    };
    walk(JSON.parse(trimmed) as DocNode, "");
    return lines.map((line) => line.trimEnd()).filter((line) => line.replace(/^[#-]\s*/, "")).join("\n");
  } catch {
    return trimmed;
  }
}

export function conversationsFrom(rows: ConversationRow[]): PersonConversation[] {
  return rows.map((row) => ({
    id: row.id,
    title: row.title,
    at: row.at,
    durationMs: row.duration_ms == null ? null : Math.max(0, Math.round(row.duration_ms)),
    summary: summaryText(row.summary),
    folderPath: row.folder_path,
  }));
}

export { CONVERSATIONS_SQL };

/** The first real line of a summary, for a one-line description. */
export function oneLine(summary: string): string {
  for (const raw of summary.split("\n")) {
    // Headings name sections (or the note itself), not what happened.
    if (raw.trim().startsWith("#")) continue;
    const line = raw
      .replace(/^#+\s*/, "")
      .replace(/^[-*+]\s+/, "")
      .replace(/\*\*/g, "")
      .trim();
    if (line.length > 12 && !/^(summary|overview|notes?)\b/i.test(line)) {
      return line.length > 120 ? `${line.slice(0, 117)}…` : line;
    }
  }
  return "";
}

export function briefSourceKey(conversations: PersonConversation[], promises: PromiseRow[]): string {
  return [
    PROMPT_VERSION,
    ...conversations.slice(0, 6).map((c) => `${c.id}:${c.summary.length}`),
    ...promises.map((p) => `${p.id}:${p.status}`),
  ].join("|");
}

export function parseBrief(raw: unknown): PersonBrief | null {
  const value = raw as Partial<PersonBrief> | null;
  if (!value || value.version !== 1 || !Array.isArray(value.points)) return null;
  return {
    version: 1,
    sourceHash: value.sourceHash ?? "",
    generatedAt: value.generatedAt ?? "",
    points: value.points,
    topics: Array.isArray(value.topics) ? value.topics : [],
    moments: value.moments ?? {},
  };
}

async function transcriptExcerpt(sessionId: string) {
  const rendered = await transcriptionCommands.renderSessionTranscript({
    session_id: sessionId,
    self_human_id: null,
  });
  if (rendered.status === "error") return { segments: [], text: "" };
  const segments = (rendered.data?.segments ?? []).filter((s) => s.words.length > 0);
  // Long conversations are cut, so the prompt stays a manageable size.
  let text = "";
  for (const segment of segments) {
    const line = `[${formatClock(segment.start_ms)}] ${segment.speaker_label}: ${segment.text.trim()}\n`;
    if (text.length + line.length > 12_000) break;
    text += line;
  }
  return { segments, text };
}

export async function writePersonBrief({
  humanId,
  name,
  conversations,
  promises,
  model,
}: {
  humanId: string;
  name: string;
  conversations: PersonConversation[];
  promises: PromiseRow[];
  model: LanguageModel;
}): Promise<PersonBrief> {
  const recent = conversations.slice(0, 6);
  const transcripts = await Promise.all(recent.map((c) => transcriptExcerpt(c.id)));
  const prompt = JSON.stringify(
    {
      person: name,
      today: new Date().toISOString().slice(0, 10),
      open_promises: promises
        .filter((p) => p.status === "open")
        .map((p) => ({
          what: p.what,
          by: p.by.isYou ? "you" : p.by.name,
          due: p.dueDate,
          conversation: p.sessionId,
        })),
      conversations: recent.map((c, index) => ({
        id: c.id,
        title: c.title,
        date: c.at.slice(0, 10),
        summary: c.summary.slice(0, 3_000),
        transcript: transcripts[index]!.text,
      })),
    },
    null,
    1,
  );
  let streamError: unknown;
  const result = streamText({
    model,
    system: SYSTEM,
    prompt,
    output: Output.object({ schema: aiBriefSchema }),
    maxRetries: 2,
    maxOutputTokens: sheetMaxOutputTokens(model),
    timeout: { totalMs: 180_000 },
    onError: ({ error }) => {
      streamError ??= error;
    },
  });
  let output: AiBrief;
  try {
    output = (await result.output) as AiBrief;
  } catch (error) {
    throw streamError ?? error;
  }
  const segmentsOf = new Map(recent.map((c, index) => [c.id, transcripts[index]!.segments]));
  const points: BriefPoint[] = output.points.slice(0, 4).map((point) => {
    const segments = segmentsOf.get(point.conversation) ?? [];
    const moment = segments.length > 0 ? locateQuote(segments, point.quote, null) : null;
    return {
      lead: point.lead,
      text: point.text,
      sessionId: moment ? point.conversation : null,
      atMs: moment?.atMs ?? null,
      endMs: moment?.endMs ?? null,
      late: point.late,
    };
  });
  const moments: PersonBrief["moments"] = {};
  for (const best of output.best_moments) {
    const segments = segmentsOf.get(best.conversation) ?? [];
    const moment = segments.length > 0 ? locateQuote(segments, best.quote, null) : null;
    if (moment) moments[best.conversation] = moment;
  }
  const brief: PersonBrief = {
    version: 1,
    sourceHash: briefSourceKey(conversations, promises),
    generatedAt: new Date().toISOString(),
    points,
    topics: output.topics.slice(0, 5),
    moments,
  };
  await executeTransaction([
    {
      sql: `UPDATE humans
            SET metadata_json = json_set(
              CASE WHEN json_valid(metadata_json) THEN metadata_json ELSE '{}' END,
              '$.personBrief', json(?))
            WHERE id = ?`,
      params: [JSON.stringify(brief), humanId],
    },
  ]);
  return brief;
}

export const BRIEF_SQL = `
  SELECT CASE WHEN json_valid(metadata_json)
              THEN json_extract(metadata_json, '$.personBrief') END AS brief
  FROM humans WHERE id = ?
`;

/** Forgets a person's voice: Mirna stops recognising them in new recordings. */
export async function forgetVoice(humanId: string) {
  const now = new Date().toISOString();
  await executeTransaction([
    {
      sql: `UPDATE voiceprint_exemplars SET deleted_at = ?, updated_at = ?
            WHERE human_id = ? AND deleted_at IS NULL`,
      params: [now, now, humanId],
    },
  ]);
}

export async function loadConversations(humanId: string) {
  const rows = await liveQueryClient.execute<ConversationRow>(CONVERSATIONS_SQL, [humanId]);
  return conversationsFrom(rows);
}

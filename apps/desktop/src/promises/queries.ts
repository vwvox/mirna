import { commands as todoCommands } from "@anlg/plugin-todo";

import { updatePromise } from "./extract";
import { isListed, isSuggestion, parsePromisesDocument, type PromiseItem } from "./types";

import { useLiveQuery } from "~/db";
import { formatClock } from "~/lesson/time";

export type PromiseRow = PromiseItem & {
  sessionId: string;
  noteTitle: string;
  noteDate: string;
};

const ALL_SQL = `
  SELECT d.session_id AS sessionId, d.body AS body,
         COALESCE(s.title, '') AS title,
         COALESCE(NULLIF(s.started_at, ''), s.created_at) AS at
  FROM session_documents d
  JOIN sessions s ON s.id = d.session_id
  WHERE d.kind = 'promises' AND d.deleted_at IS NULL
    AND s.deleted_at IS NULL AND COALESCE(s.locked, 0) = 0
  ORDER BY at DESC
`;

export function rowsFromDocuments(
  documents: { sessionId: string; body: string; title: string; at: string }[],
): PromiseRow[] {
  const rows: PromiseRow[] = [];
  for (const document of documents) {
    let parsed = null;
    try {
      parsed = parsePromisesDocument(JSON.parse(document.body));
    } catch {
      parsed = null;
    }
    for (const item of parsed?.items ?? []) {
      rows.push({
        ...item,
        sessionId: document.sessionId,
        noteTitle: document.title,
        noteDate: document.at,
      });
    }
  }
  return rows;
}

export function useAllPromises(): PromiseRow[] {
  const { data = [] } = useLiveQuery<
    { sessionId: string; body: string; title: string; at: string },
    PromiseRow[]
  >({ sql: ALL_SQL, mapRows: rowsFromDocuments });
  return data;
}

export function useOpenPromiseCount(): number {
  return useAllPromises().filter((row) => row.status === "open" && isListed(row)).length;
}

function dayOf(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function addDays(date: Date, days: number): Date {
  const next = new Date(date);
  next.setDate(next.getDate() + days);
  return next;
}

export type PromiseGroups = {
  late: PromiseRow[];
  thisWeek: PromiseRow[];
  later: PromiseRow[];
  toYou: PromiseRow[];
  suggestions: PromiseRow[];
  done: PromiseRow[];
};

/** Late first, then your promises due this week, the rest, and those made to you. */
export function groupPromises(rows: PromiseRow[], now: Date): PromiseGroups {
  const today = dayOf(now);
  const weekEnd = dayOf(addDays(now, 7));
  const groups: PromiseGroups = {
    late: [],
    thisWeek: [],
    later: [],
    toYou: [],
    suggestions: [],
    done: [],
  };
  for (const row of rows) {
    if (isSuggestion(row)) {
      groups.suggestions.push(row);
      continue;
    }
    if (!isListed(row)) continue;
    if (row.status === "done") {
      groups.done.push(row);
      continue;
    }
    if (row.dueDate && row.dueDate < today) groups.late.push(row);
    else if (!row.by.isYou) groups.toYou.push(row);
    else if (row.dueDate && row.dueDate <= weekEnd) groups.thisWeek.push(row);
    else groups.later.push(row);
  }
  const byDue = (a: PromiseRow, b: PromiseRow) =>
    (a.dueDate ?? "9999").localeCompare(b.dueDate ?? "9999") ||
    b.noteDate.localeCompare(a.noteDate);
  groups.late.sort(byDue);
  groups.thisWeek.sort(byDue);
  groups.later.sort(byDue);
  groups.toYou.sort(byDue);
  groups.suggestions.sort((a, b) => b.noteDate.localeCompare(a.noteDate));
  groups.done.sort((a, b) => (b.doneAt ?? "").localeCompare(a.doneAt ?? ""));
  return groups;
}

export type RemindersMode = "off" | "mine" | "all";

function wantsReminder(row: PromiseRow, mode: RemindersMode) {
  if (mode === "off" || row.status !== "open" || !isListed(row)) return false;
  return mode === "all" || row.by.isYou;
}

/**
 * Keeps Apple Reminders in step: open promises get a reminder (yours, or
 * all), and one ticked in either place is ticked in both.
 */
export async function syncReminders(rows: PromiseRow[], mode: RemindersMode) {
  if (mode === "off") return;
  const access = await todoCommands.authorizationStatus();
  if (access.status === "ok" && access.data !== "fullAccess" && access.data !== "authorized") {
    const granted = await todoCommands.requestFullAccess();
    if (granted.status !== "ok" || !granted.data) return;
  }
  const linked = rows.filter((row) => row.reminderId);
  if (linked.length > 0) {
    const completed = await todoCommands.fetchTodos({
      kind: { Completed: { from: null, to: null } },
      list_ids: null,
    });
    if (completed.status === "ok") {
      const doneIds = new Set(completed.data.map((todo) => todo.calendar_item_identifier));
      for (const row of linked) {
        if (row.status === "open" && doneIds.has(row.reminderId!)) {
          await updatePromise(row.sessionId, row.id, {
            status: "done",
            doneAt: new Date().toISOString(),
          });
        }
      }
    }
  }
  for (const row of rows) {
    if (row.reminderId || !wantsReminder(row, mode)) continue;
    const who = row.by.isYou ? "" : `${row.by.name}: `;
    const created = await todoCommands.createTodo({
      title: `${who}${row.what}`,
      list_id: null,
      notes: `From Mirna: ${row.noteTitle || "a note"}, said at ${formatClock(row.atMs)}.\n“${row.quote}”`,
      url: null,
      priority: null,
      due_date: row.dueDate ? { date: row.dueDate, time: null, time_zone: null } : null,
      start_date: null,
    });
    if (created.status === "ok") {
      await updatePromise(row.sessionId, row.id, { reminderId: created.data });
    }
  }
}

/** Ticks or unticks a promise, and its reminder with it. */
export async function setPromiseDone(row: PromiseRow, done: boolean) {
  await updatePromise(row.sessionId, row.id, {
    status: done ? "done" : "open",
    doneAt: done ? new Date().toISOString() : null,
  });
  if (done && row.reminderId) {
    await todoCommands.completeTodo({
      calendar_item_identifier: row.reminderId,
      external_identifier: null,
      list_id: null,
    });
  }
}

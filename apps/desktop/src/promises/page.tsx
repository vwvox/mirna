import { Trans, useLingui } from "@lingui/react/macro";
import { useEffect, useMemo, useState } from "react";

import { Check, Play, Square } from "@anlg/ui/components/icons";
import { cn } from "@anlg/utils";

import { requestPromises, updatePromise, usePromisesStatus } from "./extract";
import {
  groupPromises,
  type PromiseRow,
  type RemindersMode,
  setPromiseDone,
  syncReminders,
  useAllPromises,
} from "./queries";
import type { PromisePerson } from "./types";

import { useLanguageModel } from "~/ai/hooks";
import { liveQueryClient } from "~/db";
import { playSessionClip, stopClip, usePlayingClip } from "~/lesson/clip-player";
import { formatClock } from "~/lesson/time";
import { initialOf, speakerColour } from "~/recall/api";
import { useConfigValue } from "~/shared/config";
import { useSetSettingValues } from "~/settings/queries";
import { useTabs } from "~/store/zustand/tabs";

type View = "open" | "mine" | "theirs" | "done";

function dateLabel(iso: string, locale: string) {
  const date = new Date(iso.length === 10 ? `${iso}T12:00:00` : iso);
  return Number.isNaN(date.getTime())
    ? ""
    : date.toLocaleDateString(locale, { weekday: "short", day: "numeric", month: "short" });
}

function PersonChip({ person }: { person: PromisePerson }) {
  const openCurrent = useTabs((state) => state.openCurrent);
  const content = (
    <>
      <span
        aria-hidden
        className="flex size-5 items-center justify-center rounded-pill text-[10px] font-bold text-white"
        style={{ background: speakerColour(person.name, person.isYou) }}
      >
        {initialOf(person.name)}
      </span>
      {person.name}
    </>
  );
  if (person.humanId && !person.isYou) {
    return (
      <button
        type="button"
        onClick={() => openCurrent({ type: "humans", id: person.humanId! })}
        className="text-foreground inline-flex items-center gap-1.5 font-semibold hover:underline"
      >
        {content}
      </button>
    );
  }
  return <span className="text-foreground inline-flex items-center gap-1.5 font-semibold">{content}</span>;
}

function HearButton({ row }: { row: PromiseRow }) {
  const { t, i18n } = useLingui();
  const id = `promise:${row.sessionId}:${row.id}`;
  const playing = usePlayingClip((state) => state.id === id);
  const label = `${row.noteTitle || t`Untitled`}, ${new Date(row.noteDate).toLocaleDateString(i18n.locale, { day: "numeric", month: "short" })}`;
  return (
    <button
      type="button"
      aria-label={playing ? t`Stop` : t`Hear it: ${label} at ${formatClock(row.atMs)}`}
      onClick={() => {
        if (playing) {
          stopClip();
          return;
        }
        void playSessionClip(row.sessionId, { startMs: row.atMs, endMs: row.endMs }, 1, id);
      }}
      className="border-border bg-background inline-flex min-h-[30px] items-center gap-1.5 rounded-pill border py-0.5 pr-2.5 pl-1 text-xs font-semibold"
    >
      <span className="bg-mirna-serra text-mirna-mist flex size-[22px] items-center justify-center rounded-pill">
        {playing ? <Square size={10} weight="bold" /> : <Play size={10} weight="bold" />}
      </span>
      {label} <span className="font-mono font-medium">{formatClock(row.atMs)}</span>
    </button>
  );
}

function DueChip({ row, now }: { row: PromiseRow; now: Date }) {
  const { t, i18n } = useLingui();
  if (!row.dueDate && !row.dueText) {
    return <span className="border-border bg-muted rounded-pill border px-2.5 py-0.5 text-xs font-semibold whitespace-nowrap">{t`No date`}</span>;
  }
  const today = now.toISOString().slice(0, 10);
  const weekEnd = new Date(now.getTime() + 7 * 86_400_000).toISOString().slice(0, 10);
  const late = Boolean(row.dueDate && row.dueDate < today && row.status === "open");
  const soon = Boolean(row.dueDate && !late && row.dueDate <= weekEnd);
  const text = row.dueDate
    ? late
      ? t`Due ${dateLabel(row.dueDate, i18n.locale)}`
      : row.dueText && !row.by.isYou
        ? `“${row.dueText}” · ${t`by ${dateLabel(row.dueDate, i18n.locale)}`}`
        : dateLabel(row.dueDate, i18n.locale)
    : `“${row.dueText}”`;
  return (
    <span
      className={cn([
        "rounded-pill border px-2.5 py-0.5 text-xs font-semibold whitespace-nowrap",
        late
          ? "border-mirna-terra/30 bg-mirna-terra/10 text-mirna-terra"
          : soon
            ? "border-mirna-ipe/40 bg-mirna-ipe/15 text-[#6B5208] dark:text-mirna-ipe"
            : "border-border bg-muted",
      ])}
    >
      {text}
    </span>
  );
}

function PromiseLine({ row, now }: { row: PromiseRow; now: Date }) {
  const { t } = useLingui();
  const done = row.status === "done";
  return (
    <li className="border-border grid grid-cols-[24px_minmax(0,1fr)_auto] items-start gap-x-3.5 gap-y-1 border-b px-4 py-3.5 last:border-b-0">
      <input
        type="checkbox"
        checked={done}
        aria-label={t`Done: ${row.what}`}
        onChange={(event) => void setPromiseDone(row, event.target.checked)}
        className="accent-mirna-serra mt-0.5 size-5"
      />
      <span className={cn(["text-[15px] leading-[1.4] font-semibold", done && "text-muted-foreground font-medium line-through"])}>
        {row.what}
      </span>
      <DueChip row={row} now={now} />
      <span className="text-muted-foreground col-span-2 col-start-2 flex flex-wrap items-center gap-2 text-xs">
        <PersonChip person={row.by} />
        {row.to.length > 0 ? <span aria-hidden>→</span> : null}
        {row.to.map((person) => (
          <PersonChip key={`${person.name}-${person.humanId}`} person={person} />
        ))}
        <HearButton row={row} />
        {row.dueText && row.by.isYou ? <span>“{row.dueText}”</span> : null}
        {row.reminderId ? (
          <span className="text-mirna-serra inline-flex items-center gap-1 font-semibold">
            <Check size={13} weight="bold" />
            <Trans>In Reminders</Trans>
          </span>
        ) : null}
      </span>
    </li>
  );
}

function Group({
  title,
  rows,
  now,
  tone,
}: {
  title: React.ReactNode;
  rows: PromiseRow[];
  now: Date;
  tone?: "late";
}) {
  if (rows.length === 0) return null;
  return (
    <section className="flex flex-col gap-2">
      <h2
        className={cn([
          "mt-2.5 text-xs font-semibold tracking-[0.06em] uppercase",
          tone === "late" ? "text-mirna-terra" : "text-muted-foreground",
        ])}
      >
        {title}
      </h2>
      <ul className="bg-card border-border overflow-hidden rounded-[14px] border">
        {rows.map((row) => (
          <PromiseLine key={`${row.sessionId}:${row.id}`} row={row} now={now} />
        ))}
      </ul>
    </section>
  );
}

const RECENT_NOTES_SQL = `
  SELECT s.id FROM sessions s
  WHERE s.deleted_at IS NULL AND COALESCE(s.locked, 0) = 0
    AND EXISTS (SELECT 1 FROM transcripts t WHERE t.session_id = s.id AND t.deleted_at IS NULL)
    AND NOT EXISTS (SELECT 1 FROM session_documents d
                    WHERE d.session_id = s.id AND d.kind = 'promises' AND d.deleted_at IS NULL)
  ORDER BY COALESCE(NULLIF(s.started_at, ''), s.created_at) DESC
  LIMIT 10
`;

function FindInPastNotes() {
  const { t } = useLingui();
  const model = useLanguageModel("enhance");
  const finding = usePromisesStatus((state) => Object.keys(state.bySession).length > 0);
  const [running, setRunning] = useState(false);
  const run = async () => {
    if (!model) return;
    setRunning(true);
    try {
      const rows = await liveQueryClient.execute<{ id: string }>(RECENT_NOTES_SQL, []);
      for (const { id } of rows) {
        await requestPromises(id, model);
      }
    } finally {
      setRunning(false);
    }
  };
  return (
    <div className="bg-muted border-border flex flex-col gap-2 rounded-[14px] border p-4">
      <p className="text-[13px] leading-[1.5]">
        <Trans>
          Promises are picked out of each new summary. Your notes from before
          this came in haven't been read for promises yet.
        </Trans>
      </p>
      <button
        type="button"
        disabled={!model || running || finding}
        onClick={() => void run()}
        className="bg-mirna-serra text-mirna-mist h-9 self-start rounded-[9px] px-3 text-[13px] font-semibold disabled:opacity-50"
      >
        {running || finding ? t`Reading your notes…` : t`Find promises in my last 10 notes`}
      </button>
      <p className="text-muted-foreground text-xs">
        {model ? (
          <Trans>Uses the AI you picked in Settings › Intelligence, one call per note.</Trans>
        ) : (
          <Trans>Pick a model in Settings › Intelligence first.</Trans>
        )}
      </p>
    </div>
  );
}

export function TabContentPromises() {
  const { t, i18n } = useLingui();
  const rows = useAllPromises();
  const now = useMemo(() => new Date(), []);
  const groups = useMemo(() => groupPromises(rows, now), [rows, now]);
  const [view, setView] = useState<View>("open");
  const remindersMode = ((useConfigValue("promises_reminders") as string) || "off") as RemindersMode;
  const setSettings = useSetSettingValues();

  const listed = rows.filter((row) => row.status !== "dismissed" && (row.sure || row.kept));
  const openRows = listed.filter((row) => row.status === "open");
  const counts = {
    open: openRows.length,
    mine: openRows.filter((row) => row.by.isYou).length,
    theirs: openRows.filter((row) => !row.by.isYou).length,
    done: groups.done.length,
  };

  const reminderKey = rows.map((row) => `${row.id}:${row.status}:${row.reminderId}`).join(",");
  useEffect(() => {
    if (remindersMode === "off") return;
    const timeout = setTimeout(() => void syncReminders(rows, remindersMode), 800);
    return () => clearTimeout(timeout);
    // Only when promises or the choice change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reminderKey, remindersMode]);

  const suggestion = groups.suggestions[0];
  const tabs: [View, string, number][] = [
    ["open", t`Open`, counts.open],
    ["mine", t`You promised`, counts.mine],
    ["theirs", t`Promised to you`, counts.theirs],
    ["done", t`Done`, counts.done],
  ];

  const mineRows = [...groups.late, ...groups.thisWeek, ...groups.later].filter((row) => row.by.isYou);
  const theirRows = [...groups.late, ...groups.toYou].filter((row) => !row.by.isYou);

  return (
    <div className="bg-background h-full overflow-y-auto">
      <header className="flex flex-col gap-3 px-9 pt-7">
        <h1 className="font-brand text-[34px] leading-[1.1] font-medium tracking-[-0.01em]">
          <Trans>Promises</Trans>
        </h1>
        <p className="font-brand text-muted-foreground max-w-[680px] text-lg leading-[1.5]">
          <Trans>
            What you said you'd do, and what others said they'd do for you.
            Mirna picks them out of every conversation, with the moment each one
            was said.
          </Trans>
        </p>
        <nav aria-label={t`Show`} className="border-border mt-1 flex flex-wrap gap-1 border-b">
          {tabs.map(([key, label, count]) => (
            <button
              key={key}
              type="button"
              aria-current={view === key ? "page" : undefined}
              onClick={() => setView(key)}
              className={cn([
                "-mb-px border-b-2 px-3.5 py-2.5 text-sm font-semibold",
                view === key
                  ? "border-mirna-serra text-mirna-serra"
                  : "text-muted-foreground border-transparent",
              ])}
            >
              {label} <span className="ml-1 font-mono font-medium">{count}</span>
            </button>
          ))}
        </nav>
      </header>

      <div className="flex flex-wrap gap-7 px-9 pt-5 pb-10">
        <div className="flex min-w-0 flex-[999_1_520px] flex-col gap-3">
          {view === "open" ? (
            <>
              <Group title={<Trans>Late</Trans>} rows={groups.late} now={now} tone="late" />
              <Group title={<Trans>This week</Trans>} rows={groups.thisWeek} now={now} />
              <Group title={<Trans>Later</Trans>} rows={groups.later} now={now} />
              <Group title={<Trans>Promised to you</Trans>} rows={groups.toYou} now={now} />
            </>
          ) : view === "mine" ? (
            <Group title={<Trans>You promised</Trans>} rows={mineRows} now={now} />
          ) : view === "theirs" ? (
            <Group title={<Trans>Promised to you</Trans>} rows={theirRows} now={now} />
          ) : (
            <Group title={<Trans>Done</Trans>} rows={groups.done} now={now} />
          )}
          {counts.open === 0 && view === "open" ? (
            <p className="text-muted-foreground mt-3 text-sm">
              <Trans>No open promises. New ones show here after each summary.</Trans>
            </p>
          ) : null}
        </div>

        <aside className="flex flex-[1_1_280px] flex-col gap-3.5">
          {suggestion ? (
            <div className="bg-card flex flex-col gap-2 rounded-xl border border-dashed border-[#B9C9BC] p-3">
              <b className="text-sm">
                <Trans>New from “{suggestion.noteTitle || t`a note`}”, {dateLabel(suggestion.noteDate, i18n.locale)}</Trans>
              </b>
              <span className="text-[13px] leading-[1.5]">
                “{suggestion.quote}” {suggestion.by.name} ·{" "}
                <span className="font-mono">{formatClock(suggestion.atMs)}</span>
              </span>
              <span className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => void updatePromise(suggestion.sessionId, suggestion.id, { kept: true })}
                  className="bg-mirna-serra text-mirna-mist h-9 rounded-[9px] px-3 text-[13px] font-semibold"
                >
                  <Trans>Keep it</Trans>
                </button>
                <button
                  type="button"
                  onClick={() => void updatePromise(suggestion.sessionId, suggestion.id, { status: "dismissed" })}
                  className="border-border bg-card h-9 rounded-[9px] border px-3 text-[13px] font-semibold"
                >
                  <Trans>Not a promise</Trans>
                </button>
              </span>
            </div>
          ) : null}
          {rows.length === 0 ? <FindInPastNotes /> : null}
          <div className="bg-muted border-border flex flex-col gap-2.5 rounded-[14px] border p-4">
            <h3 className="text-muted-foreground text-xs font-semibold tracking-[0.06em] uppercase">
              <Trans>How promises are found</Trans>
            </h3>
            <p className="text-[13px] leading-[1.5]">
              <Trans>
                When a summary is written, the AI also lists who said they'd do
                what, and by when. Each promise keeps the moment it was said, so
                you can hear it. Nothing appears without that moment. "Next week"
                becomes a date.
              </Trans>
            </p>
          </div>
          <fieldset className="bg-muted border-border flex flex-col gap-2.5 rounded-[14px] border p-4">
            <legend className="sr-only">{t`Apple Reminders`}</legend>
            <h3 className="text-muted-foreground text-xs font-semibold tracking-[0.06em] uppercase">
              <Trans>Apple Reminders</Trans>
            </h3>
            {(
              [
                ["off", t`Off`, null],
                ["mine", t`Only my promises`, t`Into your default list, with the note and the moment`],
                ["all", t`Everything`, null],
              ] as const
            ).map(([value, label, hint]) => (
              <label key={value} className="flex items-start gap-2.5 text-sm leading-[1.4]">
                <input
                  type="radio"
                  name="promises-reminders"
                  checked={remindersMode === value}
                  onChange={() => setSettings({ promises_reminders: value })}
                  className="accent-mirna-serra mt-0.5 size-[18px]"
                />
                <span>
                  {label}
                  {hint ? <small className="text-muted-foreground block text-xs">{hint}</small> : null}
                </span>
              </label>
            ))}
            <p className="text-muted-foreground text-[13px]">
              <Trans>Ticking it in either place ticks it in both.</Trans>
            </p>
          </fieldset>
        </aside>
      </div>
    </div>
  );
}

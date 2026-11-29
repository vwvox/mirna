import { Trans, useLingui } from "@lingui/react/macro";
import { useEffect, useMemo, useRef, useState } from "react";

import { Play, Square } from "@anlg/ui/components/icons";
import { cn } from "@anlg/utils";

import {
  BRIEF_SQL,
  briefSourceKey,
  CONVERSATIONS_SQL,
  type ConversationRow,
  conversationsFrom,
  forgetVoice,
  oneLine,
  parseBrief,
  type PersonBrief,
  writePersonBrief,
} from "./brief";

import { useLanguageModel } from "~/ai/hooks";
import { useHumans } from "~/contacts/queries";
import { useLiveQuery } from "~/db";
import { playSessionClip, stopClip, usePlayingClip } from "~/lesson/clip-player";
import { formatClock } from "~/lesson/time";
import { type PromiseRow, useAllPromises } from "~/promises/queries";
import { isListed } from "~/promises/types";
import { initialOf, speakerColour, usePendingQuestion } from "~/recall/api";
import { addSessionParticipant } from "~/session/queries/participants";
import { createNoteSession, openSessionAndListen } from "~/shared/useNewNote";
import { useTabs } from "~/store/zustand/tabs";

function day(iso: string, locale: string) {
  const date = new Date(iso);
  return Number.isNaN(date.getTime())
    ? ""
    : date.toLocaleDateString(locale, { day: "numeric", month: "short" });
}

function hoursAndMinutes(ms: number) {
  const minutes = Math.round(ms / 60_000);
  const hours = Math.floor(minutes / 60);
  return hours > 0 ? `${hours} h ${minutes % 60} min` : `${minutes} min`;
}

function MomentButton({
  sessionId,
  atMs,
  endMs,
  label,
  tone = "light",
}: {
  sessionId: string;
  atMs: number;
  endMs: number;
  label: React.ReactNode;
  tone?: "light" | "dark";
}) {
  const { t } = useLingui();
  const id = `person:${sessionId}:${atMs}`;
  const playing = usePlayingClip((state) => state.id === id);
  return (
    <button
      type="button"
      aria-label={playing ? t`Stop` : t`Hear it at ${formatClock(atMs)}`}
      onClick={() => {
        if (playing) stopClip();
        else void playSessionClip(sessionId, { startMs: atMs, endMs }, 1, id);
      }}
      className={cn([
        "inline-flex min-h-[30px] shrink-0 items-center gap-1.5 rounded-pill border py-0.5 pr-2.5 pl-1 text-xs font-semibold whitespace-nowrap",
        tone === "dark"
          ? "border-[#5C7A68] text-mirna-mist"
          : "border-border bg-background text-foreground",
      ])}
    >
      <span
        className={cn([
          "flex size-[22px] items-center justify-center rounded-pill",
          tone === "dark" ? "bg-mirna-ipe text-mirna-soapstone" : "bg-mirna-serra text-mirna-mist",
        ])}
      >
        {playing ? <Square size={10} weight="bold" /> : <Play size={10} weight="bold" />}
      </span>
      {label}
    </button>
  );
}

function involves(row: PromiseRow, humanId: string, name: string) {
  const first = name.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
  const matches = (person: PromiseRow["by"]) =>
    person.humanId === humanId ||
    (!person.isYou && first.length > 1 && person.name.toLowerCase().split(/\s+/)[0] === first);
  return matches(row.by) || row.to.some(matches);
}

export function PersonPage({ humanId }: { humanId: string }) {
  const { t, i18n } = useLingui();
  const humans = useHumans();
  const human = humans.find((h) => h.id === humanId) ?? null;
  const name = human?.name.trim() || t`Someone`;
  const firstName = name.split(/\s+/)[0] ?? name;
  const model = useLanguageModel("enhance");
  const openCurrent = useTabs((state) => state.openCurrent);
  const setPending = usePendingQuestion((state) => state.set);
  const [question, setQuestion] = useState("");

  const { data: conversations = [] } = useLiveQuery<ConversationRow, ReturnType<typeof conversationsFrom>>({
    sql: CONVERSATIONS_SQL,
    params: [humanId],
    mapRows: conversationsFrom,
  });
  const allPromises = useAllPromises();
  const promises = useMemo(
    () =>
      allPromises.filter(
        (row) => row.status === "open" && isListed(row) && involves(row, humanId, name),
      ),
    [allPromises, humanId, name],
  );
  const { data: brief = null } = useLiveQuery<{ brief: string | null }, PersonBrief | null>({
    sql: BRIEF_SQL,
    params: [humanId],
    mapRows: (rows) => {
      try {
        return rows[0]?.brief ? parseBrief(JSON.parse(rows[0].brief)) : null;
      } catch {
        return null;
      }
    },
  });
  const { data: voice = null } = useLiveQuery<
    { n: number; since: string | null },
    { n: number; since: string | null } | null
  >({
    sql: `SELECT COUNT(*) AS n, MIN(confirmed_at) AS since FROM voiceprint_exemplars
          WHERE human_id = ? AND deleted_at IS NULL`,
    params: [humanId],
    mapRows: (rows) => rows[0] ?? null,
  });

  const key = briefSourceKey(conversations, promises);
  const [writing, setWriting] = useState(false);
  const [briefError, setBriefError] = useState<string | null>(null);
  const started = useRef<string | null>(null);
  useEffect(() => {
    if (!model || !human || conversations.length === 0) return;
    if (brief?.sourceHash === key || started.current === key) return;
    started.current = key;
    setWriting(true);
    setBriefError(null);
    writePersonBrief({ humanId, name, conversations, promises, model })
      .catch((error: unknown) =>
        setBriefError(error instanceof Error ? error.message : String(error)),
      )
      .finally(() => setWriting(false));
  }, [model, human, conversations, promises, brief?.sourceHash, key, humanId, name]);

  const totalMs = conversations.reduce((sum, c) => sum + (c.durationMs ?? 0), 0);
  const since = conversations[conversations.length - 1]?.at;
  const last = conversations[0]?.at;
  const folders = useMemo(() => {
    const counts = new Map<string, number>();
    for (const conversation of conversations) {
      const folder = conversation.folderPath.split("/")[0] || "";
      counts.set(folder, (counts.get(folder) ?? 0) + 1);
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1]);
  }, [conversations]);
  const tags = folders.filter(([folder]) => folder).slice(0, 2).map(([folder]) => folder);
  const topicMax = Math.max(1, ...(brief?.topics ?? []).map((topic) => topic.conversations));

  const recordWith = async () => {
    const sessionId = await createNoteSession();
    await addSessionParticipant(sessionId, humanId);
    openSessionAndListen(sessionId, { behavior: "current" });
  };
  const askAbout = (text: string) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    setPending(t`About ${name}, using only my conversations with them: ${trimmed}`);
    openCurrent({ type: "ask" });
  };

  return (
    <div className="bg-background h-full overflow-y-auto">
      <header className="border-border flex flex-wrap items-center gap-[18px] border-b px-9 pt-7 pb-5">
        <span
          aria-hidden
          className="font-brand flex size-16 items-center justify-center rounded-pill text-[28px] text-white"
          style={{ background: speakerColour(name, false) }}
        >
          {initialOf(name)}
        </span>
        <div>
          <h1 className="font-brand text-[34px] leading-[1.1] font-medium tracking-[-0.01em]">{name}</h1>
          <div className="text-muted-foreground mt-1 text-[13px]">
            {conversations.length === 1 ? (
              <Trans>1 conversation</Trans>
            ) : (
              <Trans>{conversations.length} conversations</Trans>
            )}
            {since ? <> · <Trans>since {day(since, i18n.locale)}</Trans></> : null}
            {last ? <> · <Trans>last on {day(last, i18n.locale)}</Trans></> : null}
            {totalMs > 0 ? <> · <Trans>{hoursAndMinutes(totalMs)} together</Trans></> : null}
          </div>
          {tags.length > 0 || human?.jobTitle ? (
            <div className="mt-2 flex gap-1.5">
              {[human?.jobTitle, ...tags].filter(Boolean).map((tag) => (
                <span key={tag} className="bg-mirna-moss text-mirna-serra rounded-pill px-2.5 py-0.5 text-xs font-semibold">
                  {tag}
                </span>
              ))}
            </div>
          ) : null}
        </div>
        <div className="ml-auto flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => document.getElementById("ask-about-person")?.focus()}
            className="border-border bg-card h-[38px] rounded-[9px] border px-3.5 text-[13px] font-semibold"
          >
            <Trans>Ask about {firstName}</Trans>
          </button>
          <button
            type="button"
            onClick={() => void recordWith()}
            className="bg-mirna-serra text-mirna-mist h-[38px] rounded-[9px] px-3.5 text-[13px] font-semibold"
          >
            <Trans>Record with {firstName}</Trans>
          </button>
        </div>
      </header>

      <div className="flex flex-wrap gap-7 px-9 pt-6 pb-10">
        <div className="flex min-w-0 flex-[999_1_520px] flex-col gap-[22px]">
          <section aria-labelledby="brief-h" className="bg-mirna-serra text-mirna-mist flex flex-col gap-3.5 rounded-[18px] px-6 py-[22px]">
            <div className="flex flex-wrap items-baseline gap-2.5">
              <h2 id="brief-h" className="font-brand text-2xl font-medium">
                <Trans>Before you meet</Trans>
              </h2>
              <span className="text-mirna-moss text-[13px]">
                <Trans>Next time you see {firstName}</Trans>
              </span>
            </div>
            {brief && brief.points.length > 0 ? (
              <ul className="flex flex-col gap-2.5">
                {brief.points.map((point, index) => (
                  <li key={index} className="grid grid-cols-[18px_minmax(0,1fr)_auto] items-start gap-2.5 text-[15px] leading-[1.5]">
                    <span
                      aria-hidden
                      className={cn(["mt-2 ml-1 size-2 rounded-pill", point.late ? "bg-mirna-ipe" : "bg-mirna-sage"])}
                    />
                    <span>
                      <b className="font-semibold">{point.lead}</b> {point.text}
                    </span>
                    {point.sessionId && point.atMs != null ? (
                      <MomentButton
                        tone="dark"
                        sessionId={point.sessionId}
                        atMs={point.atMs}
                        endMs={point.endMs ?? point.atMs + 6_000}
                        label={
                          <>
                            {day(conversations.find((c) => c.id === point.sessionId)?.at ?? "", i18n.locale)}{" "}
                            <span className="text-mirna-moss font-mono font-medium">{formatClock(point.atMs)}</span>
                          </>
                        }
                      />
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-mirna-moss text-sm">
                {writing ? (
                  <Trans>Reading your conversations with {firstName}…</Trans>
                ) : briefError ? (
                  <Trans>The brief couldn't be written: {briefError}</Trans>
                ) : !model ? (
                  <Trans>Pick a model in Settings › Intelligence to write a brief.</Trans>
                ) : conversations.length === 0 ? (
                  <Trans>No conversations with {firstName} yet.</Trans>
                ) : (
                  <Trans>The brief comes from your conversations with {firstName}.</Trans>
                )}
              </p>
            )}
            <p className="text-xs text-[#C9D2C4]">
              <Trans>
                From your {conversations.length} conversations with {firstName}, written when they changed. Every point has the moment it came from.
              </Trans>
            </p>
          </section>

          <div className="grid grid-cols-[repeat(auto-fit,minmax(min(260px,100%),1fr))] gap-[22px]">
            <section>
              <h3 className="font-brand mb-2.5 text-[19px] font-semibold">
                <Trans>Open, both ways</Trans>
              </h3>
              <div className="bg-card border-border flex flex-col gap-2.5 rounded-[14px] border px-4 py-3.5">
                {promises.length > 0 ? (
                  promises.map((row) => {
                    const late = Boolean(row.dueDate && row.dueDate < new Date().toISOString().slice(0, 10));
                    return (
                      <div key={row.id} className="border-border flex flex-col gap-0.5 border-b pb-2.5 last:border-b-0 last:pb-0">
                        <b className="text-sm">
                          {row.by.isYou ? t`You` : row.by.name}: {row.what}
                        </b>
                        <span className={cn(["text-xs", late ? "text-mirna-terra font-semibold" : "text-muted-foreground"])}>
                          {row.dueDate
                            ? late
                              ? t`Due ${day(row.dueDate, i18n.locale)}, late`
                              : t`Due ${day(row.dueDate, i18n.locale)}`
                            : t`No date · said ${day(row.noteDate, i18n.locale)}`}
                        </span>
                      </div>
                    );
                  })
                ) : (
                  <span className="text-muted-foreground text-[13px]">
                    <Trans>Nothing open between you.</Trans>
                  </span>
                )}
              </div>
            </section>
            <section>
              <h3 className="font-brand mb-2.5 text-[19px] font-semibold">
                <Trans>What you talk about</Trans>
              </h3>
              <div className="bg-card border-border flex flex-col gap-2.5 rounded-[14px] border px-4 py-3.5">
                {(brief?.topics ?? []).length > 0 ? (
                  brief!.topics.map((topic) => (
                    <div key={topic.name} className="grid grid-cols-[minmax(0,1fr)_120px_22px] items-center gap-2.5 text-sm">
                      <span>{topic.name}</span>
                      <span className="bg-muted h-2 overflow-hidden rounded-[4px]">
                        <i
                          className="bg-mirna-serra block h-full rounded-[4px]"
                          style={{ width: `${Math.round((topic.conversations / topicMax) * 100)}%` }}
                        />
                      </span>
                      <span className="text-muted-foreground text-right font-mono text-xs">{topic.conversations}</span>
                    </div>
                  ))
                ) : (
                  <span className="text-muted-foreground text-[13px]">
                    <Trans>Topics show once the brief is written.</Trans>
                  </span>
                )}
              </div>
            </section>
          </div>

          <section>
            <h3 className="font-brand mb-2.5 text-[19px] font-semibold">
              <Trans>Conversations</Trans>
            </h3>
            <ul className="bg-card border-border overflow-hidden rounded-[14px] border">
              {conversations.map((conversation) => {
                const moment = brief?.moments[conversation.id];
                return (
                  <li key={conversation.id} className="border-border grid grid-cols-[72px_minmax(0,1fr)_auto] items-center gap-3.5 border-b px-4 py-3 last:border-b-0">
                    <span className="text-muted-foreground font-mono text-xs">{day(conversation.at, i18n.locale)}</span>
                    <button
                      type="button"
                      onClick={() => openCurrent({ type: "sessions", id: conversation.id })}
                      className="min-w-0 text-left"
                    >
                      <b className="block truncate text-sm hover:underline">{conversation.title || t`Untitled`}</b>
                      <span className="text-muted-foreground block truncate text-[13px]">{oneLine(conversation.summary)}</span>
                    </button>
                    {moment ? (
                      <MomentButton
                        sessionId={conversation.id}
                        atMs={moment.atMs}
                        endMs={moment.endMs}
                        label={<Trans>Best moment</Trans>}
                      />
                    ) : (
                      <span />
                    )}
                  </li>
                );
              })}
            </ul>
          </section>
        </div>

        <aside className="flex flex-[1_1_280px] flex-col gap-3.5">
          <div className="bg-muted border-border flex flex-col gap-2.5 rounded-[14px] border p-4">
            <h4 className="text-muted-foreground text-xs font-semibold tracking-[0.06em] uppercase">
              <Trans>Ask about {firstName}</Trans>
            </h4>
            <label className="text-muted-foreground flex flex-col gap-1.5 text-xs">
              <Trans>Searches only your conversations with them</Trans>
              <input
                id="ask-about-person"
                value={question}
                onChange={(event) => setQuestion(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") askAbout(question);
                }}
                placeholder={t`What did they say about…`}
                className="border-border bg-card text-foreground h-[42px] rounded-[10px] border px-3 text-sm"
              />
            </label>
          </div>
          <div className="bg-muted border-border flex flex-col gap-2.5 rounded-[14px] border p-4">
            <h4 className="text-muted-foreground text-xs font-semibold tracking-[0.06em] uppercase">
              <Trans>Their voice</Trans>
            </h4>
            {voice && voice.n > 0 ? (
              <>
                <p className="text-[13px] leading-[1.5]">
                  {voice.since ? (
                    <Trans>
                      Mirna recognises {firstName} in new recordings. You said yes on {day(voice.since, i18n.locale)}.
                    </Trans>
                  ) : (
                    <Trans>Mirna recognises {firstName} in new recordings.</Trans>
                  )}
                </p>
                <button
                  type="button"
                  onClick={() => void forgetVoice(humanId)}
                  className="text-mirna-terra min-h-6 self-start text-[13px] font-semibold underline"
                >
                  <Trans>Forget their voice</Trans>
                </button>
              </>
            ) : (
              <p className="text-muted-foreground text-[13px] leading-[1.5]">
                <Trans>Mirna doesn't remember {firstName}'s voice.</Trans>
              </p>
            )}
          </div>
          <div className="bg-muted border-border flex flex-col gap-2.5 rounded-[14px] border p-4">
            <h4 className="text-muted-foreground text-xs font-semibold tracking-[0.06em] uppercase">
              <Trans>Where they appear</Trans>
            </h4>
            <p className="text-[13px] leading-[1.6]">
              {folders.map(([folder, count]) => (
                <span key={folder || "none"} className="block">
                  {folder || t`Notes`} · {count}
                </span>
              ))}
            </p>
            <p className="text-muted-foreground text-[13px] leading-[1.5]">
              <Trans>
                Names come from the speakers you label and from calendar guests.
                Nothing is looked up online.
              </Trans>
            </p>
          </div>
        </aside>
      </div>
    </div>
  );
}

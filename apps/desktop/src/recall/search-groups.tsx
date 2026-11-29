import { Trans, useLingui } from "@lingui/react/macro";
import { useQuery } from "@tanstack/react-query";
import { Command as CommandPrimitive } from "cmdk";
import { useState } from "react";

import { FileText, Play, Square } from "@anlg/ui/components/icons";
import { cn } from "@anlg/utils";

import {
  clockOf,
  initialOf,
  isYouLabel,
  type RecallHit,
  type RecallMode,
  recallSearch,
  speakerColour,
  useDebounced,
} from "./api";

import { useLiveQuery } from "~/db";
import { playSessionClip, stopClip, usePlayingClip } from "~/lesson/clip-player";

export type PersonResult = {
  id: string;
  name: string;
  conversations: number;
  lastAt: string | null;
};

const PEOPLE_SQL = `
  SELECT h.id, h.name,
    (SELECT COUNT(DISTINCT p.session_id) FROM session_participants p
       JOIN sessions s ON s.id = p.session_id AND s.deleted_at IS NULL
      WHERE p.human_id = h.id AND p.deleted_at IS NULL) AS conversations,
    (SELECT MAX(COALESCE(NULLIF(s.started_at, ''), s.created_at)) FROM session_participants p
       JOIN sessions s ON s.id = p.session_id AND s.deleted_at IS NULL
      WHERE p.human_id = h.id AND p.deleted_at IS NULL) AS last_at
  FROM humans h
  WHERE h.deleted_at IS NULL AND trim(h.name) != ''
    AND instr(lower(h.name), lower(?)) > 0
  ORDER BY conversations DESC
  LIMIT 3
`;

export function usePeopleMatches(query: string): PersonResult[] {
  const trimmed = query.trim();
  const { data = [] } = useLiveQuery<
    { id: string; name: string; conversations: number; last_at: string | null },
    PersonResult[]
  >({
    sql: PEOPLE_SQL,
    params: [trimmed],
    enabled: trimmed.length >= 2,
    mapRows: (rows) =>
      rows.map((row) => ({
        id: row.id,
        name: row.name,
        conversations: Number(row.conversations ?? 0),
        lastAt: row.last_at,
      })),
  });
  return trimmed.length >= 2 ? data : [];
}

export function useRecallHits(query: string, mode: RecallMode) {
  const [debounced, setDebounced] = useState(query);
  useDebounced(query, 180, setDebounced);
  const trimmed = debounced.trim();
  return useQuery({
    queryKey: ["recall", "search", trimmed, mode],
    enabled: trimmed.length >= 2,
    staleTime: 10_000,
    placeholderData: (previous) => previous,
    queryFn: () =>
      recallSearch({ query: trimmed, mode, limit: 12 }),
  });
}

export function dateLabel(iso: string, locale: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleDateString(locale, { day: "numeric", month: "short" });
}

export type WhyMatched =
  | { kind: "meaning" }
  | { kind: "same" }
  | { kind: "all"; total: number }
  | { kind: "some"; matched: number; total: number };

export function whyMatched(hit: RecallHit): WhyMatched {
  if (hit.matched === "meaning") return { kind: "meaning" };
  if (hit.wordsTotal > 0 && hit.wordsMatched >= hit.wordsTotal) {
    return { kind: "all", total: hit.wordsTotal };
  }
  if (hit.wordsMatched === 0) return { kind: "same" };
  return { kind: "some", matched: hit.wordsMatched, total: hit.wordsTotal };
}

/** The same passage can sit in two notes made from one recording. */
export function distinctHits(hits: RecallHit[]): RecallHit[] {
  const seen = new Set<string>();
  return hits.filter((hit) => {
    const key = `${hit.kind}|${hit.momentMs ?? ""}|${hit.text.slice(0, 120)}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function hitClipId(hit: RecallHit): string {
  return `recall:${hit.passageId}`;
}

export function playHit(hit: RecallHit) {
  if (hit.momentMs == null) return;
  const id = hitClipId(hit);
  if (usePlayingClip.getState().id === id) {
    stopClip();
    return;
  }
  void playSessionClip(
    hit.sessionId,
    {
      startMs: hit.momentMs,
      endMs: hit.momentEndMs ?? hit.momentMs + 6_000,
    },
    1,
    id,
  );
}

export function Snippet({ hit }: { hit: RecallHit }) {
  return (
    <span className="block text-[15px] leading-[1.5]">
      {hit.snippet.map((part, index) =>
        part.hit ? (
          <mark
            key={index}
            className="bg-mirna-ipe/30 text-foreground rounded-[3px] px-0.5"
          >
            {part.text}
          </mark>
        ) : (
          <span key={index}>{part.text}</span>
        ),
      )}
    </span>
  );
}

function SpeakerDot({ label }: { label: string }) {
  const you = isYouLabel(label);
  return (
    <span
      aria-hidden
      className="flex size-[30px] shrink-0 items-center justify-center rounded-pill text-xs font-semibold text-white"
      style={{ background: speakerColour(label, you) }}
    >
      {initialOf(label || "?")}
    </span>
  );
}

const itemClass = cn([
  "flex cursor-pointer items-center gap-3 rounded-xl px-2.5 py-2.5",
  "text-foreground text-sm",
  "data-[selected=true]:bg-mirna-moss/60 data-[selected=true]:shadow-[inset_0_0_0_1px_var(--color-mirna-sage)]",
  "transition-colors",
]);

/** The groups ⌘K shows for a typed query: what was said, notes, people. */
export function RecallGroups({
  hits,
  people,
  onOpenHit,
  onOpenPerson,
}: {
  hits: RecallHit[];
  people: PersonResult[];
  onOpenHit: (hit: RecallHit) => void;
  onOpenPerson: (person: PersonResult) => void;
}) {
  const { t, i18n } = useLingui();
  const playing = usePlayingClip((state) => state.id);
  const unique = distinctHits(hits);
  const said = unique.filter((hit) => hit.kind === "transcript");
  const written = unique.filter((hit) => hit.kind !== "transcript");
  const whyLabel = (hit: RecallHit) => {
    const why = whyMatched(hit);
    switch (why.kind) {
      case "meaning":
        return t`close in meaning`;
      case "same":
        return t`same words`;
      case "all":
        return why.total === 1 ? t`same word` : t`all ${why.total} words`;
      case "some":
        return t`${why.matched} of ${why.total} words`;
    }
  };

  const heading = (label: React.ReactNode, count: number) => (
    <div className="text-muted-foreground flex gap-2 px-2.5 pt-3 pb-1.5 text-[11px] font-semibold tracking-[0.08em] uppercase">
      {label}
      <span className="font-mono tracking-normal normal-case">{count}</span>
    </div>
  );

  return (
    <>
      {said.length > 0 ? (
        <CommandPrimitive.Group heading={heading(<Trans>Said in conversations</Trans>, said.length)}>
          {said.map((hit) => {
            const isPlaying = playing === hitClipId(hit);
            return (
              <CommandPrimitive.Item
                key={hit.passageId}
                value={`hit-${hit.passageId}`}
                onSelect={() => onOpenHit(hit)}
                className={itemClass}
              >
                <SpeakerDot label={hit.speaker} />
                <span className="min-w-0 flex-1">
                  <Snippet hit={hit} />
                  <span className="text-muted-foreground mt-0.5 block text-xs">
                    {hit.speaker || t`Someone`} · {hit.sessionTitle || t`Untitled`},{" "}
                    {dateLabel(hit.sessionDate, i18n.locale)} ·{" "}
                    <span className="font-mono">{clockOf(hit.momentMs)}</span>
                    <span className="bg-mirna-moss/70 text-mirna-serra ml-1.5 inline-block rounded-pill px-2 text-[11px] font-semibold">
                      {whyLabel(hit)}
                    </span>
                  </span>
                </span>
                <button
                  type="button"
                  aria-label={isPlaying ? t`Stop` : t`Play this moment`}
                  onClick={(event) => {
                    event.stopPropagation();
                    playHit(hit);
                  }}
                  onPointerDown={(event) => event.stopPropagation()}
                  className="border-border bg-card text-mirna-serra flex size-10 shrink-0 items-center justify-center rounded-pill border"
                >
                  {isPlaying ? <Square size={12} weight="bold" /> : <Play size={12} weight="bold" />}
                </button>
              </CommandPrimitive.Item>
            );
          })}
        </CommandPrimitive.Group>
      ) : null}

      {written.length > 0 ? (
        <CommandPrimitive.Group heading={heading(<Trans>In notes and summaries</Trans>, written.length)}>
          {written.map((hit) => (
            <CommandPrimitive.Item
              key={hit.passageId}
              value={`hit-${hit.passageId}`}
              onSelect={() => onOpenHit(hit)}
              className={cn([itemClass, "items-start"])}
            >
              <span className="bg-muted text-mirna-serra mt-0.5 flex size-[30px] shrink-0 items-center justify-center rounded-lg">
                <FileText size={15} />
              </span>
              <span className="min-w-0 flex-1">
                <b className="block text-sm font-semibold">
                  {hit.sessionTitle || t`Untitled`}, {dateLabel(hit.sessionDate, i18n.locale)}
                </b>
                <span className="text-muted-foreground block text-[13px] leading-[1.45]">
                  <Snippet hit={hit} />
                </span>
              </span>
            </CommandPrimitive.Item>
          ))}
        </CommandPrimitive.Group>
      ) : null}

      {people.length > 0 ? (
        <CommandPrimitive.Group heading={heading(<Trans>People</Trans>, people.length)}>
          {people.map((person) => (
            <CommandPrimitive.Item
              key={person.id}
              value={`person-${person.id}`}
              onSelect={() => onOpenPerson(person)}
              className={itemClass}
            >
              <SpeakerDot label={person.name} />
              <span className="min-w-0 flex-1">
                <b className="block text-sm font-semibold">{person.name}</b>
                <span className="text-muted-foreground block text-[13px]">
                  {person.conversations === 1 ? (
                    <Trans>1 conversation</Trans>
                  ) : (
                    <Trans>{person.conversations} conversations</Trans>
                  )}
                  {person.lastAt ? (
                    <>
                      {" · "}
                      <Trans>last on {dateLabel(person.lastAt, i18n.locale)}</Trans>
                    </>
                  ) : null}
                </span>
              </span>
            </CommandPrimitive.Item>
          ))}
        </CommandPrimitive.Group>
      ) : null}
    </>
  );
}

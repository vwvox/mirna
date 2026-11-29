import { useLingui } from "@lingui/react/macro";
import { useEffect, useRef, useState } from "react";
import { create } from "zustand";

import { Play, Square } from "@anlg/ui/components/icons";
import { cn } from "@anlg/utils";

import type { CitedPassage, SearchPassagesOutput } from "~/chat/tools/search-passages";
import type { AnlgUIMessage } from "~/chat/types";
import { playSessionClip, stopClip, usePlayingClip } from "~/lesson/clip-player";
import {
  clockOf,
  initialOf,
  isYouLabel,
  speakerColour,
  useMomentRequest,
} from "~/recall/api";
import { useTabs } from "~/store/zustand/tabs";

/** Every passage the chat has found so far, by the ref the model cites. */
export const useCitations = create<{
  passages: Record<string, CitedPassage>;
  add: (passages: CitedPassage[]) => void;
}>((set) => ({
  passages: {},
  add: (passages) =>
    set((state) => {
      let changed = false;
      const next = { ...state.passages };
      for (const passage of passages) {
        if (!next[passage.ref]) {
          next[passage.ref] = passage;
          changed = true;
        }
      }
      return changed ? { passages: next } : state;
    }),
}));

/** The passages one assistant message found, in the order it found them. */
export function passagesOf(message: AnlgUIMessage): CitedPassage[] {
  const found: CitedPassage[] = [];
  for (const part of message.parts) {
    if (part.type !== "tool-search_passages") continue;
    const typed = part as { state?: string; output?: unknown };
    if (typed.state !== "output-available") continue;
    const output = typed.output as SearchPassagesOutput | undefined;
    if (output?.passages) found.push(...output.passages);
  }
  return found;
}

/** The refs a message's text cites, first mention first. */
export function citedRefs(text: string): string[] {
  const refs: string[] = [];
  for (const match of text.matchAll(/\[(P[0-9a-z]{4})\]/g)) {
    if (!refs.includes(match[1]!)) refs.push(match[1]!);
  }
  return refs;
}

export function useRegisterCitations(message: AnlgUIMessage) {
  const add = useCitations((state) => state.add);
  const found = passagesOf(message);
  const key = found.map((passage) => passage.ref).join(",");
  useEffect(() => {
    if (found.length > 0) add(found);
    // Only when the set of passages changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, add]);
}

/** Turns `[P3k9]` markers into links the renderer draws as source pills. */
export function linkCitations(text: string): string {
  return text.replace(/\[(P[0-9a-z]{4})\]/g, (_match, ref: string) => `[${ref}](#cite-${ref})`);
}

const useOpenCitation = create<{
  open: string | null;
  setOpen: (key: string | null) => void;
}>((set) => ({ open: null, setOpen: (open) => set({ open }) }));

function dateOf(iso: string, locale: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime())
    ? ""
    : date.toLocaleDateString(locale, { day: "numeric", month: "short" });
}

function clipIdOf(passage: CitedPassage) {
  return `cite:${passage.ref}`;
}

function play(passage: CitedPassage) {
  if (passage.moment_ms == null) return;
  void playSessionClip(
    passage.meeting_id,
    {
      startMs: passage.moment_ms,
      endMs: passage.moment_end_ms ?? passage.moment_ms + 6_000,
    },
    1,
    clipIdOf(passage),
  );
}

/** Milliseconds into the clip while it plays, for following its words. */
function useElapsed(active: boolean): number {
  const [elapsed, setElapsed] = useState(0);
  const started = useRef(0);
  useEffect(() => {
    if (!active) {
      setElapsed(0);
      return;
    }
    started.current = performance.now();
    let frame = 0;
    const tick = () => {
      setElapsed(performance.now() - started.current);
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [active]);
  return elapsed;
}

const BARS = Array.from({ length: 56 }, (_, i) =>
  6 + Math.round(20 * Math.abs(Math.sin(i * 0.71) * Math.cos(i * 0.23 + 0.4))),
);

function ClipStrip({ passage, playing }: { passage: CitedPassage; playing: boolean }) {
  const { t } = useLingui();
  const elapsed = useElapsed(playing);
  const openCurrent = useTabs((state) => state.openCurrent);
  const requestMoment = useMomentRequest((state) => state.set);
  const start = passage.moment_ms ?? 0;
  const end = passage.moment_end_ms ?? start + 6_000;
  const length = Math.max(1, end - start);
  const progress = playing ? Math.min(1, elapsed / length) : 0;
  const now = start + elapsed;
  const you = isYouLabel(passage.speaker);
  const words = passage.words ?? [];

  return (
    <span className="bg-muted border-border mt-2 mb-1 flex flex-col gap-2.5 rounded-[14px] border px-3.5 py-3">
      <span className="flex flex-wrap items-center gap-2.5">
        <span
          aria-hidden
          className="flex size-7 shrink-0 items-center justify-center rounded-pill text-xs font-semibold text-white"
          style={{ background: speakerColour(passage.speaker, you) }}
        >
          {initialOf(passage.speaker || "?")}
        </span>
        <b className="text-[13px]">{passage.speaker || t`Someone`}</b>
        <span className="text-muted-foreground font-mono text-xs">
          {clockOf(start)} – {clockOf(end)}
        </span>
        <button
          type="button"
          className="text-mirna-serra ml-auto text-[13px] font-semibold underline-offset-2 hover:underline"
          onClick={() => {
            stopClip();
            requestMoment({ sessionId: passage.meeting_id, startMs: start, endMs: end });
            openCurrent({
              type: "sessions",
              id: passage.meeting_id,
              state: { view: { type: "transcript" }, autoStart: null },
            });
          }}
        >
          {t`Open the note here`}
        </button>
      </span>
      <span aria-hidden className="flex h-[30px] items-center gap-[2px]">
        {BARS.map((height, index) => (
          <i
            key={index}
            className={cn([
              "block w-[3px] rounded-[2px]",
              index / BARS.length < progress ? "bg-mirna-serra" : "bg-border",
            ])}
            style={{ height }}
          />
        ))}
      </span>
      <span className="text-[15px] leading-[1.6]">
        {words.length > 0
          ? words.map((word, index) => {
              const said = playing && word.endMs <= now;
              const saying = playing && word.startMs <= now && word.endMs > now;
              return (
                <span
                  key={index}
                  className={cn([
                    saying
                      ? "bg-mirna-ipe/30 text-foreground rounded-[4px]"
                      : said
                        ? "text-foreground"
                        : "text-muted-foreground",
                  ])}
                >
                  {word.text}
                </span>
              );
            })
          : passage.text}
      </span>
    </span>
  );
}

/** A cited passage as a ▶ pill; opening it plays the moment. */
export function CitationPill({ refId, scope }: { refId: string; scope: string }) {
  const { i18n, t } = useLingui();
  const passage = useCitations((state) => state.passages[refId]);
  const key = `${scope}:${refId}`;
  const open = useOpenCitation((state) => state.open === key);
  const setOpen = useOpenCitation((state) => state.setOpen);
  const playingId = usePlayingClip((state) => state.id);
  if (!passage) {
    return null;
  }
  const playing = playingId === clipIdOf(passage);
  const canPlay = passage.kind === "transcript" && passage.moment_ms != null;
  const label = `${passage.note || t`Untitled`} · ${dateOf(passage.date, i18n.locale)}`;

  return (
    <>
      <button
        type="button"
        aria-pressed={open}
        aria-label={
          canPlay
            ? playing
              ? t`Stop: ${label} at ${passage.time}`
              : t`Play: ${label} at ${passage.time}`
            : label
        }
        onClick={() => {
          if (!canPlay) {
            setOpen(open ? null : key);
            return;
          }
          if (playing) {
            stopClip();
            return;
          }
          setOpen(key);
          play(passage);
        }}
        className={cn([
          "mx-0.5 inline-flex min-h-[30px] items-center gap-1.5 rounded-pill border py-0.5 pr-2.5 pl-1 align-middle text-[12.5px] font-semibold",
          open ? "border-mirna-serra bg-mirna-moss/50" : "border-border bg-card",
        ])}
      >
        <span className="bg-mirna-serra text-mirna-mist flex size-[22px] items-center justify-center rounded-pill">
          {playing ? <Square size={10} weight="bold" /> : <Play size={10} weight="bold" />}
        </span>
        <span>{label}</span>
        {passage.time ? (
          <span className="text-muted-foreground font-mono font-medium">{passage.time}</span>
        ) : null}
      </button>
      {open ? (
        canPlay ? (
          <ClipStrip passage={passage} playing={playing} />
        ) : (
          <span className="bg-muted border-border mt-2 mb-1 block rounded-[14px] border px-3.5 py-3 text-[14px] leading-[1.55]">
            {passage.text}
          </span>
        )
      ) : null}
    </>
  );
}

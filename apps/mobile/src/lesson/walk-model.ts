// What the Mac's review document carries for the phone (its `phone` key):
// what is due, for reminders, and the walk review, one audio file the Mac
// made with its steps. Older Macs leave it out: then there's no walk review.
// Pure helpers, so node's test runner can run them.
import type { ReviewResult } from "./review-plan.ts";

export type PhoneDue = {
  cards: number;
  fromEarlier: number;
  earlierLesson: string | null;
  minutes: number;
};

export type WalkStepKind = "say" | "meaning";

/**
 * One step of the walk. `say`: the Mac's voice says the English
 * (start → promptEnd), a silence for the learner to say it (→ turnEnd), then
 * the teacher (→ end). `meaning`: the teacher first, the silence, then the
 * Mac's voice says what it means.
 */
export type WalkStep = {
  id: string;
  kind: WalkStepKind;
  english: string;
  zh: string;
  pinyin: string;
  cardId: string | null;
  source: string;
  startMs: number;
  promptEndMs: number;
  turnEndMs: number;
  endMs: number;
};

export type WalkReview = {
  version: 1;
  clipId: string;
  introEndMs: number;
  durationMs: number;
  steps: WalkStep[];
};

export type PhoneReview = { due: PhoneDue | null; walk: WalkReview | null };

const number = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) ? value : null;
const text = (value: unknown) => (typeof value === "string" ? value : "");

function parseDue(value: unknown): PhoneDue | null {
  if (!value || typeof value !== "object") return null;
  const due = value as Record<string, unknown>;
  const cards = number(due.cards);
  if (cards === null) return null;
  return {
    cards: Math.max(0, Math.round(cards)),
    fromEarlier: Math.max(0, Math.round(number(due.fromEarlier) ?? 0)),
    earlierLesson: text(due.earlierLesson).trim() || null,
    minutes: Math.max(1, Math.round(number(due.minutes) ?? 5)),
  };
}

function parseStep(value: unknown): WalkStep | null {
  if (!value || typeof value !== "object") return null;
  const step = value as Record<string, unknown>;
  const times = [
    step.startMs,
    step.promptEndMs,
    step.turnEndMs,
    step.endMs,
  ].map(number);
  if (times.some((time) => time === null)) return null;
  const [startMs, promptEndMs, turnEndMs, endMs] = times as number[];
  if (
    !(startMs <= promptEndMs && promptEndMs <= turnEndMs && turnEndMs <= endMs)
  ) {
    return null;
  }
  const id = text(step.id);
  if (!id || (step.kind !== "say" && step.kind !== "meaning")) return null;
  return {
    id,
    kind: step.kind,
    english: text(step.english),
    zh: text(step.zh),
    pinyin: text(step.pinyin),
    cardId: typeof step.cardId === "string" && step.cardId ? step.cardId : null,
    source: text(step.source),
    startMs,
    promptEndMs,
    turnEndMs,
    endMs,
  };
}

function parseWalk(value: unknown): WalkReview | null {
  if (!value || typeof value !== "object") return null;
  const walk = value as Record<string, unknown>;
  // A newer walk this phone doesn't know how to play.
  if (walk.version !== 1 || !Array.isArray(walk.steps)) return null;
  const clipId = text(walk.clipId);
  if (!clipId.startsWith("walk-") || /[/\\]/.test(clipId)) return null;
  const steps = walk.steps
    .map(parseStep)
    .filter((step): step is WalkStep => step !== null)
    .sort((a, b) => a.startMs - b.startMs);
  if (steps.length === 0) return null;
  const last = steps[steps.length - 1]!;
  return {
    version: 1,
    clipId,
    introEndMs: number(walk.introEndMs) ?? steps[0]!.startMs,
    durationMs: Math.max(number(walk.durationMs) ?? 0, last.endMs),
    steps,
  };
}

/** The document's `phone` part; nothing from an older Mac. */
export function parsePhoneReview(value: unknown): PhoneReview | null {
  if (!value || typeof value !== "object") return null;
  const phone = value as Record<string, unknown>;
  const due = parseDue(phone.due);
  const walk = parseWalk(phone.walk);
  return due || walk ? { due, walk } : null;
}

// --- Where the walk is -------------------------------------------------------

/**
 * Where a step is: Mirna's voice (or the teacher's, for a meaning step)
 * first, then the learner's turn, then the answer; "before" while the intro
 * plays, "after" in the gap before the next step.
 */
export type WalkPhase = "before" | "prompt" | "turn" | "answer" | "after";

export function walkPosition(
  walk: WalkReview,
  positionMs: number,
): { index: number; phase: WalkPhase } {
  let index = 0;
  for (let at = 0; at < walk.steps.length; at += 1) {
    if (walk.steps[at]!.startMs <= positionMs) index = at;
  }
  const step = walk.steps[index]!;
  const phase: WalkPhase =
    positionMs < step.startMs
      ? "before"
      : positionMs < step.promptEndMs
        ? "prompt"
        : positionMs < step.turnEndMs
          ? "turn"
          : positionMs < step.endMs
            ? "answer"
            : "after";
  return { index, phase };
}

/** Whole minutes left, rounded up ("6 min left"). */
export function minutesLeft(walk: WalkReview, positionMs: number): number {
  return Math.max(0, Math.ceil((walk.durationMs - positionMs) / 60_000));
}

/** The pause the learner has to answer in, in whole seconds. */
export function turnSeconds(step: WalkStep): number {
  return Math.max(1, Math.round((step.turnEndMs - step.promptEndMs) / 1000));
}

/** The walk's length in whole minutes, for its button. */
export function walkMinutes(walk: WalkReview): number {
  return Math.max(1, Math.round(walk.durationMs / 60_000));
}

/**
 * The steps whose prompt finished playing between two updates of the
 * position. A jump (Next, Again) isn't playing: the screen starts counting
 * from where it jumped to, and a longer gap than a few updates is a jump too.
 */
export function heardBetween(
  walk: WalkReview,
  previousMs: number,
  positionMs: number,
): string[] {
  if (positionMs < previousMs || positionMs - previousMs > 4_000) return [];
  return walk.steps
    .filter(
      (step) => previousMs < step.promptEndMs && step.promptEndMs <= positionMs,
    )
    .map((step) => step.id);
}

/**
 * One result per step heard, in the walk's order, for the Mac to count: a
 * step said from memory or a meaning heard, missed only when said so.
 */
export function walkResults(
  walk: WalkReview,
  heard: Iterable<string>,
  missed: Iterable<string>,
): ReviewResult[] {
  const wasHeard = new Set(heard);
  const wasMissed = new Set(missed);
  return walk.steps
    .filter((step) => wasHeard.has(step.id) || wasMissed.has(step.id))
    .map((step) => ({
      pieceId: `walk:${step.id}`,
      kind: step.kind === "say" ? "from_memory" : "listen_pick",
      outcome: wasMissed.has(step.id) ? "missed" : "knew",
      cardId: step.cardId,
      markId: null,
    }));
}

/** "Lǎoshī Chen, Lesson 14 · 23:02" → who and where, and the time. */
export function splitSource(source: string): { who: string; at: string } {
  const at = source.lastIndexOf(" · ");
  if (at < 0) return { who: source, at: "" };
  return { who: source.slice(0, at), at: source.slice(at + 3) };
}

/** The teacher's name from a step's source, when the lesson doesn't say. */
export function teacherFromSource(source: string): string {
  const { who } = splitSource(source);
  return who.split(",")[0]!.trim();
}

/** The letter in the teacher's circle: their name's, not their title's. */
export function teacherInitial(teacher: string): string {
  const words = teacher.trim().split(/\s+/).filter(Boolean);
  const name = words[words.length - 1] ?? "";
  return [...name][0]?.toUpperCase() ?? "";
}

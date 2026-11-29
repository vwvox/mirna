import type { WalkStepInput } from "@anlg/plugin-phone-link";

import type { ReviewClip } from "~/lesson/review/types";
import { formatClock } from "~/lesson/time";
import type { LessonCardState, LessonSheet } from "~/lesson/types";

/** At most this many steps: about ten minutes on a walk. */
const MAX_STEPS = 12;

export type WalkStepPlan = {
  id: string;
  kind: "say" | "meaning";
  english: string;
  zh: string;
  pinyin: string;
  cardId: string | null;
  source: string;
  clip: ReviewClip;
};

/**
 * The walk review's steps, from the sheet's words and example sentences that
 * have the teacher's clip: say the word or sentence when you hear the English,
 * or say what it means when you hear the teacher. Words and sentences take
 * turns; each says how it was asked.
 */
export function walkSteps(
  sheet: LessonSheet,
  clips: Record<string, ReviewClip>,
  { teacher, lessonLabel }: { teacher: string; lessonLabel: string },
): WalkStepPlan[] {
  const words = sheet.vocabulary
    .filter((word) => word.meaning.trim() && clips[`word:${word.term}`])
    .map((word) => ({
      english: word.meaning.trim(),
      zh: word.term,
      pinyin: word.reading,
      cardId: word.term,
      clip: clips[`word:${word.term}`]!,
    }));
  const sentences = sheet.patterns
    .flatMap((pattern) => pattern.examples)
    .filter((example) => example.translation.trim() && clips[`example:${example.text}`])
    .map((example) => ({
      english: example.translation.trim(),
      zh: example.text,
      pinyin: "",
      cardId: null,
      clip: clips[`example:${example.text}`]!,
    }));
  const steps: WalkStepPlan[] = [];
  let w = 0;
  let s = 0;
  while (steps.length < MAX_STEPS && (w < words.length || s < sentences.length)) {
    const takeSentence = s < sentences.length && (steps.length % 2 === 1 || w >= words.length);
    const item = takeSentence ? sentences[s++]! : words[w++]!;
    // Every third step goes the other way: hear the teacher, say the meaning.
    const kind = steps.length % 3 === 2 ? "meaning" : "say";
    steps.push({
      id: `w${steps.length + 1}`,
      kind,
      english: item.english,
      zh: item.zh,
      pinyin: item.pinyin,
      cardId: item.cardId,
      source: `${teacher}, ${lessonLabel} · ${formatClock(item.clip.startMs)}`,
      clip: item.clip,
    });
  }
  return steps;
}

export function walkInput(steps: WalkStepPlan[]): WalkStepInput[] {
  return steps.map((step) => ({
    kind: step.kind,
    english: step.kind === "meaning" ? `It means: ${step.english}` : step.english,
    clip: {
      id: step.clip.id,
      start_ms: step.clip.startMs,
      end_ms: step.clip.endMs,
      channel: step.clip.channel ?? null,
    },
  }));
}

/** A short id for a set of steps: the same steps keep the same walk file. */
export function walkId(steps: WalkStepPlan[], intro: string): string {
  const text = JSON.stringify([intro, steps.map((s) => [s.kind, s.english, s.clip.id])]);
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

export function walkIntro(lessonLabel: string, teacher: string): string {
  return `Walk review of ${lessonLabel}. When you hear the English, say it before ${teacher} does. When you hear ${teacher}, say what it means.`;
}

/** Words of this lesson still to practise, for the phone's reminder. */
export function dueWords(
  sheet: LessonSheet | null,
  cards: Record<string, LessonCardState>,
  skipped: string[],
  now: Date,
): number {
  if (!sheet) return 0;
  return sheet.vocabulary.filter((word) => {
    if (skipped.includes(word.term)) return false;
    const card = cards[word.term];
    return !card || new Date(card.due).getTime() <= now.getTime();
  }).length;
}

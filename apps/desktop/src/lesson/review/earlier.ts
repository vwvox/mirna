import { t } from "@lingui/core/macro";

import { dueCards, practiceCardId } from "../practice";
import {
  loadPracticeLessons,
  type PracticeLesson,
  practiceCardsOf,
} from "../practice-data";
import { loadCourseLessons, loadLessonSession } from "../queries";
import { earlierCardId } from "./results";
import { PIECE_SECONDS, type ReviewPiece, type ReviewPlan } from "./types";

/** A word due again from an earlier lesson of the same course. */
export type EarlierWord = {
  sessionId: string;
  term: string;
  reading: string;
  meaning: string;
  note: string;
};

export const EARLIER_PIECE_ID = "earlier";
const EARLIER_WORDS = 6;

/**
 * Words of the earlier lessons that were practised before and are due again,
 * longest overdue first. Words this lesson has too are its own, and words
 * never practised wait for their own lesson, as in Practise.
 */
export function pickEarlierWords(
  lessons: PracticeLesson[],
  sessionId: string,
  now: Date,
): EarlierWord[] {
  const ordered = [
    ...lessons.filter((lesson) => lesson.sessionId === sessionId),
    ...lessons.filter((lesson) => lesson.sessionId !== sessionId),
  ];
  return dueCards(
    practiceCardsOf(ordered).filter(
      (card) =>
        card.sessionId !== sessionId && card.kind === "word" && card.state,
    ),
    now,
  )
    .slice(0, EARLIER_WORDS)
    .map((card) => ({
      sessionId: card.sessionId,
      term: card.item.term,
      reading: card.item.reading,
      meaning: card.item.meaning,
      note: card.item.note,
    }));
}

/** The due words of the lessons before this one in its course. */
export async function loadEarlierWords(
  sessionId: string,
  now = new Date(),
): Promise<EarlierWord[]> {
  const lesson = await loadLessonSession(sessionId);
  if (!lesson.isLesson || !lesson.folderPath) return [];
  const course = await loadCourseLessons(lesson.folderPath);
  const startOf = (row: (typeof course)[number]) =>
    row.started_at || row.created_at;
  const self = course.find((row) => row.id === sessionId);
  if (!self) return [];
  const before = course.filter(
    (row) => row.id !== sessionId && startOf(row) < startOf(self),
  );
  if (before.length === 0) return [];
  const lessons = await loadPracticeLessons([
    sessionId,
    ...before.map((row) => row.id),
  ]);
  return pickEarlierWords(lessons, sessionId, now);
}

/**
 * The plan with a round of earlier lessons' due words at the end of its 10
 * minutes. Added when the review is played or sent to the phone, never kept
 * in the plan, since what is due keeps changing.
 */
export function withEarlierWords(
  plan: ReviewPlan,
  words: EarlierWord[],
): ReviewPlan {
  if (plan.mindset !== "language" || words.length < 3) return plan;
  if (plan.pieces.some((piece) => piece.id === EARLIER_PIECE_ID)) return plan;
  const piece: ReviewPiece = {
    id: EARLIER_PIECE_ID,
    kind: "quick_fire",
    written: false,
    core: false,
    seconds: PIECE_SECONDS.quick_fire,
    source: t`${words.length} words due from earlier lessons`,
    prompt: t`Say what it means before you turn the card.`,
    body: {
      type: "cards",
      items: words.map((word) => ({
        front: {
          text: word.term,
          reading: word.reading || undefined,
          learning: true,
        },
        back: { text: word.meaning, sub: word.note || undefined },
        clip: null,
        cardId: earlierCardId(word.sessionId, practiceCardId("word", word.term)),
      })),
    },
    explain: "",
    clips: [],
    cardId: null,
    markId: null,
  };
  return { ...plan, pieces: [...plan.pieces, piece] };
}

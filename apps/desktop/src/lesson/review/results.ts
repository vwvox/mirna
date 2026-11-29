import { updateLessonDocument } from "../documents";
import { type PracticeGrade, scheduleCard } from "../practice";
import { emptyLessonPractice, parseLessonPractice } from "../schema";
import type { LessonPracticeDocument, LessonReviewRecord } from "../types";
import type {
  ReviewOutcome,
  ReviewPiece,
  ReviewResult,
  ReviewRun,
} from "./types";

const KEEP_REVIEWS = 50;

export function gradeOf(outcome: ReviewOutcome): PracticeGrade {
  return outcome === "knew" ? "good" : outcome === "shaky" ? "hard" : "again";
}

/** Quick-fire: most cards known is known, about half is shaky. */
export function cardsOutcome(cards: { knew: boolean }[]): ReviewOutcome {
  if (cards.length === 0) return "shaky";
  const share = cards.filter((card) => card.knew).length / cards.length;
  return share >= 0.8 ? "knew" : share >= 0.5 ? "shaky" : "missed";
}

export function runScore(results: ReviewResult[]): {
  right: number;
  total: number;
} {
  return {
    right: results.filter((result) => result.outcome === "knew").length,
    total: results.length,
  };
}

const EARLIER_PREFIX = "lesson:";

/** A card of another lesson, so a review's result goes back to that lesson. */
export function earlierCardId(sessionId: string, cardId: string): string {
  return `${EARLIER_PREFIX}${sessionId}|${cardId}`;
}

export function parseEarlierCardId(
  cardId: string,
): { sessionId: string; cardId: string } | null {
  if (!cardId.startsWith(EARLIER_PREFIX)) return null;
  const rest = cardId.slice(EARLIER_PREFIX.length);
  const bar = rest.indexOf("|");
  return bar > 0
    ? { sessionId: rest.slice(0, bar), cardId: rest.slice(bar + 1) }
    : null;
}

export type CardGrade = { cardId: string; outcome: ReviewOutcome };

function gradesOf(run: ReviewRun): CardGrade[] {
  const grades: CardGrade[] = [];
  for (const result of run.results) {
    if (result.cards?.length) {
      for (const card of result.cards) {
        grades.push({
          cardId: card.cardId,
          outcome: card.knew ? "knew" : "missed",
        });
      }
    } else if (result.cardId) {
      grades.push({ cardId: result.cardId, outcome: result.outcome });
    }
  }
  return grades;
}

function runTime(run: ReviewRun): Date {
  const ended = new Date(run.endedAt);
  return Number.isNaN(ended.getTime()) ? new Date() : ended;
}

/**
 * Cards moved by a review: a missed or shaky one comes back soon; a known one
 * only moves if it was due anyway, so a review never pushes a card further
 * than Practise would.
 */
export function gradeCards(
  current: LessonPracticeDocument,
  grades: CardGrade[],
  at: Date,
): LessonPracticeDocument {
  const cards = { ...current.cards };
  for (const { cardId, outcome } of grades) {
    const state = cards[cardId];
    const due = !state || new Date(state.due).getTime() <= at.getTime();
    if (outcome === "knew" && !due) continue;
    cards[cardId] = scheduleCard(state, gradeOf(outcome), at);
  }
  return { ...current, cards };
}

/** Earlier lessons' cards in a run, by the lesson each belongs to. */
export function earlierGrades(run: ReviewRun): Map<string, CardGrade[]> {
  const byLesson = new Map<string, CardGrade[]>();
  for (const grade of gradesOf(run)) {
    const earlier = parseEarlierCardId(grade.cardId);
    if (!earlier) continue;
    const list = byLesson.get(earlier.sessionId) ?? [];
    list.push({ cardId: earlier.cardId, outcome: grade.outcome });
    byLesson.set(earlier.sessionId, list);
  }
  return byLesson;
}

/**
 * A review's results laid onto the lesson's practice, and kept as one of its
 * reviews. Cards of earlier lessons are left for their own lessons. A run
 * already counted (sent twice from the phone) changes nothing.
 */
export function applyReviewRun(
  current: LessonPracticeDocument,
  run: ReviewRun,
): LessonPracticeDocument {
  if (current.reviews?.some((review) => review.id === run.id)) return current;
  const { cards } = gradeCards(
    current,
    gradesOf(run).filter((grade) => !parseEarlierCardId(grade.cardId)),
    runTime(run),
  );
  const { right, total } = runScore(run.results);
  const record: LessonReviewRecord = {
    id: run.id,
    startedAt: run.startedAt,
    endedAt: run.endedAt,
    length: run.length,
    device: run.device,
    right,
    total,
    results: run.results.map((result) => ({
      pieceId: result.pieceId,
      kind: result.kind,
      outcome: result.outcome,
    })),
  };
  const reviews = [...(current.reviews ?? []), record]
    .sort((a, b) => a.endedAt.localeCompare(b.endedAt))
    .slice(-KEEP_REVIEWS);
  return { ...current, cards, reviews };
}

export async function recordReviewRun(
  sessionId: string,
  run: ReviewRun,
): Promise<LessonPracticeDocument> {
  let counted = false;
  const next = await updateLessonDocument(
    sessionId,
    "lesson_practice",
    parseLessonPractice,
    emptyLessonPractice,
    (current) => {
      counted = Boolean(current.reviews?.some((review) => review.id === run.id));
      return applyReviewRun(current, run);
    },
  );
  // Words from earlier lessons go back to their own lesson, once per run.
  if (!counted) {
    for (const [lessonId, grades] of earlierGrades(run)) {
      if (lessonId === sessionId) continue;
      await updateLessonDocument(
        lessonId,
        "lesson_practice",
        parseLessonPractice,
        emptyLessonPractice,
        (current) => gradeCards(current, grades, runTime(run)),
      );
    }
  }
  return next;
}

/** What goes back into Practise after a review, for the wrap-up. */
export function intoPractice(
  pieces: ReviewPiece[],
  results: ReviewResult[],
): string[] {
  const byId = new Map(pieces.map((piece) => [piece.id, piece]));
  const lines: string[] = [];
  for (const result of results) {
    const piece = byId.get(result.pieceId);
    if (!piece) continue;
    if (piece.body.type === "cards" && result.cards) {
      for (const card of result.cards) {
        if (card.knew) continue;
        const item = piece.body.items.find(
          (entry) => entry.cardId === card.cardId,
        );
        if (item) lines.push(item.front.text);
      }
    } else if (result.cardId && result.outcome !== "knew") {
      const front =
        piece.body.type === "reveal" ? piece.body.front?.text : undefined;
      lines.push(front || piece.prompt);
    }
  }
  return [...new Set(lines)];
}

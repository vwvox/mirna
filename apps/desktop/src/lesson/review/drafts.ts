import { t } from "@lingui/core/macro";

import type { ClipRange } from "../clips";
import { languageName, scriptPattern } from "../languages";
import { practiceCardId } from "../practice";
import { formatClock } from "../time";
import type {
  LessonFixesDocument,
  LessonMarksDocument,
  LessonPracticeDocument,
  LessonSettings,
  LessonSheet,
  LessonSubject,
} from "../types";
import type { ReviewClipSource } from "./clip-source";
import { inlineMathToText, latexToText } from "./latex-text";
import type { ReviewClip, ReviewFace, ReviewPiece } from "./types";

/** A piece before the plan gives it an id, a place and a length. */
export type ReviewDraft = Omit<ReviewPiece, "id" | "core" | "seconds">;

export type ReviewInput = {
  sheet: LessonSheet;
  settings: LessonSettings;
  subject: LessonSubject;
  marks: LessonMarksDocument | null;
  practice: LessonPracticeDocument | null;
  fixes: LessonFixesDocument | null;
  clips: ReviewClipSource;
  /** The teacher's name for clip buttons; empty for "Teacher". */
  teacher: string;
  now: Date;
};

export function clipOf(
  range: ClipRange | null | undefined,
  label: string,
): ReviewClip | null {
  if (!range || !(range.endMs > range.startMs)) return null;
  const startMs = Math.max(0, Math.round(range.startMs));
  const endMs = Math.round(range.endMs);
  const channel = range.channel ?? null;
  return {
    id: `c${startMs}-${endMs}-${channel ?? "b"}`,
    startMs,
    endMs,
    channel,
    label,
  };
}

function clips(...found: (ReviewClip | null)[]): ReviewClip[] {
  const seen = new Set<string>();
  return found.filter((clip): clip is ReviewClip => {
    if (!clip || seen.has(clip.id)) return false;
    seen.add(clip.id);
    return true;
  });
}

function at(ms: number | null | undefined): string {
  return typeof ms === "number" ? formatClock(ms) : "";
}

/** A stable pseudo-random order for a seed, so a plan always shows the same. */
export function seededOrder(count: number, seed: string): number[] {
  let state = 2166136261;
  for (const char of seed) {
    state ^= char.charCodeAt(0);
    state = Math.imul(state, 16777619) >>> 0;
  }
  const order = Array.from({ length: count }, (_, index) => index);
  for (let index = count - 1; index > 0; index--) {
    state = Math.imul(state ^ (state >>> 15), 2246822519) >>> 0;
    const other = state % (index + 1);
    [order[index], order[other]] = [order[other]!, order[index]!];
  }
  return order;
}

/** A shown order that never starts out right. */
export function shuffledOrder(count: number, seed: string): number[] {
  const order = seededOrder(count, seed);
  if (count > 1 && order.every((value, index) => value === index)) {
    order.push(order.shift()!);
  }
  return order;
}

/** How much a card needs practice: missed and due ones first. */
function needOf(
  practice: LessonPracticeDocument | null,
  cardId: string,
  now: Date,
): number {
  const state = practice?.cards[cardId];
  if (!state) return 1;
  const due = new Date(state.due).getTime() <= now.getTime();
  return (state.lapses > 0 ? 2 : 0) + (due ? 1 : 0) - (state.reps > 2 ? 1 : 0);
}

function byNeed<T>(
  items: T[],
  cardOf: (item: T) => string,
  input: ReviewInput,
): T[] {
  return items
    .map((item, index) => ({
      item,
      index,
      need: needOf(input.practice, cardOf(item), input.now),
    }))
    .sort((a, b) => b.need - a.need || a.index - b.index)
    .map((entry) => entry.item);
}

function teacherLabel(input: ReviewInput): string {
  return input.teacher.trim() || t`Teacher`;
}

export function bigPictureDrafts(input: ReviewInput): ReviewDraft[] {
  const { sheet } = input;
  const summary = sheet.summary.trim();
  const chapters = sheet.chapters.filter((chapter) => chapter.title.trim());
  if (!summary || chapters.length < 2) return [];
  const back: ReviewFace[] = [{ text: summary }];
  for (const chapter of chapters.slice(0, 8)) {
    back.push({
      text: chapter.title.trim(),
      sub: formatClock(chapter.startMs),
    });
  }
  return [
    {
      kind: "big_picture",
      written: false,
      source: t`From the study sheet`,
      prompt: t`In one breath: what was this class about?`,
      body: { type: "reveal", front: null, back },
      explain: "",
      clips: clips(
        ...chapters
          .slice(0, 6)
          .map((chapter) =>
            clipOf(
              input.clips.speech(chapter.startMs, 15_000),
              chapter.title.trim(),
            ),
          ),
      ),
      cardId: null,
      markId: null,
    },
  ];
}

export function termDrafts(input: ReviewInput): ReviewDraft[] {
  const { sheet } = input;
  const teacher = teacherLabel(input);
  const terms = byNeed(
    sheet.keyTerms.filter((term) => term.term.trim() && term.definition.trim()),
    (term) => practiceCardId("term", term.term),
    input,
  );
  return terms.map((term) => {
    const example = sheet.ideas.find(
      (idea) =>
        idea.example.trim() &&
        idea.terms.some(
          (name) =>
            name.trim().toLowerCase() === term.term.trim().toLowerCase(),
        ),
    );
    const back: ReviewFace[] = [
      { text: term.definition.trim(), sub: t`In ${teacher}'s words` },
    ];
    if (example) {
      back.push({
        text: example.example.trim(),
        sub: t`Example used in class`,
      });
    }
    return {
      kind: "explain_it",
      written: false,
      source:
        term.heardAtMs !== null
          ? t`Key term · explained at ${at(term.heardAtMs)}`
          : t`Key term`,
      prompt: t`What does it mean? Use your own words.`,
      body: { type: "reveal", front: { text: term.term.trim() }, back },
      explain: "",
      clips: clips(
        clipOf(
          input.clips.speech(term.heardAtMs, 15_000) ??
            input.clips.term(term.term, term.heardAtMs),
          teacher,
        ),
      ),
      cardId: practiceCardId("term", term.term),
      markId: null,
    };
  });
}

export function patternDrafts(input: ReviewInput): ReviewDraft[] {
  const teacher = teacherLabel(input);
  return input.sheet.patterns
    .filter((pattern) => pattern.pattern.trim() && pattern.explanation.trim())
    .map((pattern) => {
      const examples = pattern.examples
        .filter((example) => example.text.trim())
        .slice(0, 2);
      return {
        kind: "explain_it",
        written: false,
        source: t`Pattern from class`,
        prompt: t`How does this pattern work? Say an example.`,
        body: {
          type: "reveal",
          front: { text: pattern.pattern.trim(), learning: true },
          back: [
            { text: pattern.explanation.trim() },
            ...examples.map((example) => ({
              text: example.text.trim(),
              sub: example.translation.trim() || undefined,
              learning: true,
            })),
          ],
        },
        explain: "",
        clips: clips(
          ...examples.map((example) =>
            clipOf(
              input.clips.line(example.text, example.atMs, { maxMs: 8_000 }),
              teacher,
            ),
          ),
        ),
        cardId: null,
        markId: null,
      };
    });
}

export function quickFireDrafts(input: ReviewInput): ReviewDraft[] {
  const teacher = teacherLabel(input);
  if (input.subject === "language") {
    const words = byNeed(
      input.sheet.vocabulary.filter(
        (word) => word.term.trim() && word.meaning.trim(),
      ),
      (word) => practiceCardId("word", word.term),
      input,
    );
    if (words.length < 3) return [];
    const chunks = [words.slice(0, 6), words.slice(6, 12)].filter(
      (chunk) => chunk.length >= 3,
    );
    return chunks.map((chunk) => ({
      kind: "quick_fire" as const,
      written: false,
      source: t`${chunk.length} words from this lesson`,
      prompt: t`Say what it means before you turn the card.`,
      body: {
        type: "cards" as const,
        items: chunk.map((word) => ({
          front: {
            text: word.term.trim(),
            reading: word.reading.trim() || undefined,
            learning: true,
          },
          back: {
            text: word.meaning.trim(),
            sub: word.note.trim() || undefined,
          },
          clip: clipOf(input.clips.term(word.term, word.heardAtMs), teacher),
          cardId: practiceCardId("word", word.term),
        })),
      },
      explain: "",
      clips: [],
      cardId: null,
      markId: null,
    }));
  }
  const terms = byNeed(
    input.sheet.keyTerms.filter(
      (term) => term.term.trim() && term.definition.trim(),
    ),
    (term) => practiceCardId("term", term.term),
    input,
  );
  // The first terms get their own Explain it; the rest go quickly.
  const rest = terms.slice(3, 9);
  if (rest.length < 3) return [];
  return [
    {
      kind: "quick_fire",
      written: false,
      source: t`${rest.length} key terms from this lesson`,
      prompt: t`Say what each one means, then turn the card.`,
      body: {
        type: "cards",
        items: rest.map((term) => ({
          front: { text: term.term.trim() },
          back: { text: term.definition.trim() },
          clip: clipOf(input.clips.speech(term.heardAtMs, 12_000), teacher),
          cardId: practiceCardId("term", term.term),
        })),
      },
      explain: "",
      clips: [],
      cardId: null,
      markId: null,
    },
  ];
}

export function formulaDrafts(input: ReviewInput): ReviewDraft[] {
  const teacher = teacherLabel(input);
  const formulas = byNeed(
    input.sheet.formulas.filter((formula) => formula.name.trim()),
    (formula) => practiceCardId("formula", formula.name),
    input,
  );
  return formulas.map((formula) => {
    const latex =
      input.fixes?.formulas[formula.name]?.latex || formula.latex || "";
    const back: ReviewFace[] = [{ text: latexToText(latex), latex }];
    for (const symbol of formula.symbols.slice(0, 5)) {
      back.push({
        text: `${latexToText(symbol.symbol)}: ${symbol.meaning.trim()}`,
      });
    }
    if (formula.whenToUse.trim()) {
      back.push({ text: formula.whenToUse.trim(), sub: t`When to use it` });
    }
    return {
      kind: "from_memory",
      written: false,
      source:
        formula.from === "notes"
          ? t`Formula from your notes`
          : formula.atMs !== null
            ? t`Formula · explained at ${at(formula.atMs)}`
            : t`Formula`,
      prompt: t`Write it out on paper, then check.`,
      body: { type: "reveal", front: { text: formula.name.trim() }, back },
      explain: "",
      clips: clips(clipOf(input.clips.speech(formula.atMs, 15_000), teacher)),
      cardId: practiceCardId("formula", formula.name),
      markId: null,
    };
  });
}

type LessonPattern = LessonSheet["patterns"][number];
type LessonSentence = LessonPattern["examples"][number] & {
  pattern: LessonPattern;
};

/**
 * The lesson's example sentences, one from each pattern before a second from
 * any, so a review doesn't spend itself on the first pattern.
 */
export function lessonSentences(sheet: LessonSheet): LessonSentence[] {
  const byPattern = sheet.patterns.map((pattern) =>
    pattern.examples
      .filter((example) => example.text.trim() && example.translation.trim())
      .map((example) => ({ ...example, pattern })),
  );
  const sentences: LessonSentence[] = [];
  for (let round = 0; byPattern.some((list) => list[round]); round++) {
    for (const list of byPattern) {
      if (list[round]) sentences.push(list[round]!);
    }
  }
  return sentences;
}

const QUESTION_END = /[?？]\s*$/u;
const SENTENCE_END = /[\s.。!！?？]+$/u;

/**
 * Two wrong meanings for a listen piece, in the right one's form (a question
 * against a question) and of about its length, so its punctuation or size
 * doesn't give it away.
 */
export function wrongMeanings(right: string, others: string[]): string[] {
  const question = QUESTION_END.test(right);
  return seededOrder(others.length, right)
    .map((index, order) => {
      const text = others[index]!;
      const gap =
        Math.abs(text.length - right.length) / Math.max(right.length, 1);
      return {
        text,
        order,
        sameForm: QUESTION_END.test(text) === question,
        far: gap > 0.6,
      };
    })
    .sort(
      (a, b) =>
        Number(b.sameForm) - Number(a.sameForm) ||
        Number(a.far) - Number(b.far) ||
        a.order - b.order,
    )
    .slice(0, 2)
    .map((entry) => entry.text);
}

const LISTEN_PIECES = 3;
const SAY_PIECES = 2;

/**
 * Pieces from the lesson's sentences: what did the teacher say (hear it), and
 * say it yourself from its meaning (say it), never the same sentence twice.
 * Each plays the sentence where it was actually said; a listen piece needs
 * that, so a sentence that can't be found is left for "say it".
 */
export function sentenceDrafts(input: ReviewInput): ReviewDraft[] {
  if (input.subject !== "language") return [];
  const teacher = teacherLabel(input);
  // A slip's right answer is already its own piece.
  const slipAnswers = new Set(
    input.sheet.corrections.map((item) => bare(item.corrected)),
  );
  const all = lessonSentences(input.sheet);
  const sentences = all
    .filter((sentence) => !slipAnswers.has(bare(sentence.text)))
    .map((sentence) => ({
      sentence,
      clip: clipOf(
        input.clips.line(sentence.text, sentence.atMs, { maxMs: 8_000 }),
        teacher,
      ),
    }));
  const meanings = [
    ...all.map((sentence) => sentence.translation.trim()),
    ...input.sheet.translations.map((item) => item.translation.trim()),
  ].filter(Boolean);

  const listen: ReviewDraft[] = [];
  const used = new Set<LessonSentence>();
  for (const { sentence, clip } of sentences) {
    if (listen.length === LISTEN_PIECES) break;
    if (!clip) continue;
    const right = sentence.translation.trim();
    const others = [
      ...new Set(meanings.filter((meaning) => meaning !== right)),
    ];
    if (others.length < 2) continue;
    const pool = [right, ...wrongMeanings(right, others)];
    // A question mark on one option alone would give it away.
    const mixed = new Set(pool.map((text) => QUESTION_END.test(text))).size > 1;
    const shown = mixed
      ? pool.map((text) => text.replace(SENTENCE_END, ""))
      : pool;
    const order = seededOrder(pool.length, `${right}|choice`);
    used.add(sentence);
    listen.push({
      kind: "listen_pick",
      written: false,
      source: t`${teacher} at ${at(clip.startMs)}`,
      prompt: t`Listen. What did ${teacher} say?`,
      body: {
        type: "choice",
        context: null,
        listen: clip,
        options: order.map((index) => ({ text: shown[index]! })),
        answer: order.indexOf(0),
        reveal: [{ text: sentence.text.trim(), sub: right, learning: true }],
      },
      explain: sentence.pattern.explanation.trim(),
      clips: clips(clip),
      cardId: null,
      markId: null,
    });
  }

  // Patterns the listen pieces didn't reach come first, then ones with the
  // teacher's voice to check against.
  const heard = new Set([...used].map((sentence) => sentence.pattern));
  const rank = (entry: (typeof sentences)[number]) =>
    (heard.has(entry.sentence.pattern) ? 2 : 0) + (entry.clip ? 0 : 1);
  const say = sentences
    .filter(({ sentence }) => !used.has(sentence))
    .sort((a, b) => rank(a) - rank(b))
    .slice(0, SAY_PIECES)
    .map(({ sentence, clip }): ReviewDraft => {
      const pattern = sentence.pattern.pattern.trim();
      return {
        kind: "from_memory",
        written: false,
        source: clip
          ? t`${teacher} at ${at(clip.startMs)}`
          : t`Sentence from class`,
        prompt: t`Say it in ${languageName(input.settings.learning)}, then check.`,
        body: {
          type: "reveal",
          front: { text: sentence.translation.trim() },
          back: [
            { text: sentence.text.trim(), learning: true },
            ...(pattern
              ? [
                  {
                    text: pattern,
                    sub: sentence.pattern.explanation.trim() || undefined,
                    learning: true,
                  },
                ]
              : []),
          ],
        },
        explain: "",
        clips: clips(clip),
        cardId: null,
        markId: null,
      };
    });
  return [...listen, ...say];
}

export function markDrafts(input: ReviewInput): ReviewDraft[] {
  const answers = new Map(
    input.sheet.markAnswers.map((entry) => [entry.markId, entry.answer.trim()]),
  );
  return (input.marks?.marks ?? [])
    .filter((mark) => mark.kind === "confused" && answers.get(mark.id))
    .map((mark) => ({
      kind: "replay_mark" as const,
      written: false,
      source: t`You marked this at ${at(mark.atMs)}`,
      prompt: t`You marked this in class. Can you explain it now?`,
      body: {
        type: "reveal" as const,
        front: {
          text: mark.note.trim() || t`The moment you marked`,
          sub: formatClock(mark.atMs),
        },
        back: [{ text: answers.get(mark.id)! }],
      },
      explain: "",
      clips: clips(
        clipOf(input.clips.speech(mark.atMs, 30_000), t`From your mark`),
      ),
      cardId: null,
      markId: mark.id,
    }));
}

const FILLERS = new Set([
  "呃",
  "嗯",
  "啊",
  "额",
  "哦",
  "唔",
  "uh",
  "um",
  "er",
  "erm",
]);
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

/**
 * What the student said without the recogniser's "呃" and false starts:
 * "我。我喜欢，我，我，都喜欢。呃。苹果。" reads "我喜欢，我，都喜欢，苹果。".
 */
export function withoutFillers(text: string): string {
  const parts = text
    .split(/[，,。.、；;！!？?…]+/u)
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length < 3) return text.trim();
  const kept = parts.filter((part) => !FILLERS.has(part.toLowerCase()));
  const said = kept.filter((part, index) => {
    const next = kept[index + 1];
    return !next || !next.startsWith(part);
  });
  if (said.length === 0) return text.trim();
  const unspaced = UNSPACED.test(text);
  const end = QUESTION_END.test(text)
    ? unspaced
      ? "？"
      : "?"
    : unspaced
      ? "。"
      : ".";
  return `${said.join(unspaced ? "，" : ", ")}${end}`;
}

/**
 * A slip's two lines: what was said and the right way. The lines found by
 * their words come first, since the sheet's time is an estimate and the
 * voices around it are often the wrong moment; the voices are kept for what
 * the words can't find, such as an attempt the recogniser heard as noise.
 */
export function slipLines(
  clips: ReviewClipSource,
  slip: { said: string; corrected: string; atMs: number | null },
  { byWords, script }: { byWords: boolean; script: RegExp | null },
): { you: ClipRange | null; answer: ClipRange | null; answerIsYours: boolean } {
  const found = clips.correction(slip.atMs);
  const saidLine = byWords
    ? clips.line(slip.said, slip.atMs, { prefer: "student", maxMs: 6_000 })
    : null;
  const rightLine =
    byWords && (!script || mostlyIn(slip.corrected, script))
      ? clips.line(slip.corrected, slip.atMs, { maxMs: 6_000 })
      : null;
  // One line can't be both the slip and its answer.
  const sameLine =
    saidLine !== null &&
    rightLine !== null &&
    saidLine.startMs === rightLine.startMs &&
    saidLine.endMs === rightLine.endMs;
  const answerLine = sameLine ? null : rightLine;
  return {
    you: saidLine ?? found.you,
    answer: answerLine ?? found.teacher,
    answerIsYours: answerLine?.role === "student",
  };
}

/** Whether a line is mostly in the language's own script rather than Latin letters. */
function mostlyIn(text: string, script: RegExp): boolean {
  const own = text.match(new RegExp(script.source, "gu"))?.length ?? 0;
  const latin = text.match(/\p{Script=Latin}/gu)?.length ?? 0;
  return own > 0 && own >= latin;
}

/** Text to compare: lower case, without spaces or punctuation. */
export function bare(text: string): string {
  return text.toLowerCase().replace(/[\s\p{P}\p{S}]/gu, "");
}

/** The sheet's word a correction was about, when it is most of what was meant. */
function triedWord(
  corrected: string,
  vocabulary: LessonSheet["vocabulary"],
): LessonSheet["vocabulary"][number] | null {
  const target = bare(corrected);
  let best: LessonSheet["vocabulary"][number] | null = null;
  for (const word of vocabulary) {
    const term = bare(word.term);
    if (!term || !word.meaning.trim() || !target.includes(term)) continue;
    if (!best || term.length > bare(best.term).length) best = word;
  }
  return best && bare(best.term).length * 2 >= target.length ? best : null;
}

/**
 * Slips: what the student said and what it should have been. In a language
 * the line has to be in that language: speech recognition writes a word the
 * student couldn't say yet as noise ("basing" for 背心), so those become
 * "how do you say it?" for the sheet's word, and notes in English are left out.
 */
export function slipDrafts(input: ReviewInput): ReviewDraft[] {
  const teacher = teacherLabel(input);
  const language = input.subject === "language";
  const script = language ? scriptPattern(input.settings.learning) : null;
  return input.sheet.corrections
    .filter((item) => item.said.trim() && item.corrected.trim())
    .flatMap((item): ReviewDraft[] => {
      if (script && !mostlyIn(item.said, script)) {
        const word = triedWord(item.corrected, input.sheet.vocabulary);
        if (!word) return [];
        return [
          {
            kind: "fix_it",
            written: false,
            source:
              item.atMs !== null
                ? t`You tried it at ${at(item.atMs)}`
                : t`You tried it in class`,
            prompt: t`You tried to say this in class. How do you say it?`,
            body: {
              type: "reveal",
              front: { text: word.meaning.trim() },
              back: [
                {
                  text: word.term.trim(),
                  reading: word.reading.trim() || undefined,
                  learning: true,
                },
                ...(item.why.trim() ? [{ text: item.why.trim() }] : []),
              ],
            },
            explain: "",
            clips: clips(
              clipOf(
                input.clips.term(word.term, item.atMs ?? word.heardAtMs),
                teacher,
              ),
            ),
            cardId: practiceCardId("word", word.term),
            markId: null,
          },
        ];
      }
      const lines = slipLines(input.clips, item, {
        byWords: language,
        script,
      });
      const you = clipOf(lines.you, t`You`);
      // Saying it right yourself, after the teacher, is your line.
      const answer = clipOf(
        lines.answer,
        lines.answerIsYours ? t`You` : teacher,
      );
      return [
        {
          kind: "fix_it",
          written: false,
          source:
            item.atMs !== null
              ? t`Your slip at ${at(item.atMs)}`
              : t`Your slip`,
          prompt: language
            ? t`You said this in class. How should it be?`
            : t`This went wrong in class. What is right?`,
          body: {
            type: "reveal",
            front: {
              text: language
                ? withoutFillers(item.said)
                : inlineMathToText(item.said.trim()),
              struck: true,
              learning: language,
            },
            back: [
              {
                text: inlineMathToText(item.corrected.trim()),
                learning: language,
              },
              ...(item.why.trim()
                ? [{ text: inlineMathToText(item.why.trim()) }]
                : []),
            ],
          },
          explain: "",
          clips: clips(you, answer),
          cardId: null,
          markId: null,
        },
      ];
    })
    .slice(0, 4);
}

export function questionDrafts(input: ReviewInput): ReviewDraft[] {
  const teacher = teacherLabel(input);
  return byNeed(
    input.sheet.checkYourself.filter(
      (item) => item.question.trim() && item.answer.trim(),
    ),
    (item) => practiceCardId("question", item.question),
    input,
  ).map((item) => ({
    kind: "check_yourself" as const,
    written: false,
    source: t`Check yourself`,
    prompt: inlineMathToText(item.question.trim()),
    body: {
      type: "reveal" as const,
      front: null,
      back: [{ text: inlineMathToText(item.answer.trim()) }],
    },
    explain: "",
    clips: clips(clipOf(input.clips.speech(item.atMs, 15_000), teacher)),
    cardId: practiceCardId("question", item.question),
    markId: null,
  }));
}

export function orderDrafts(input: ReviewInput): ReviewDraft[] {
  const teacher = teacherLabel(input);
  const drafts: ReviewDraft[] = [];
  for (const method of input.sheet.methods) {
    const steps = method.steps.filter((step) => step.text.trim());
    if (steps.length < 3 || steps.length > 7) continue;
    drafts.push({
      kind: "in_order",
      written: false,
      source:
        method.atMs !== null
          ? t`Steps from class at ${at(method.atMs)}`
          : t`Steps from class`,
      prompt: t`Put the steps in order: ${method.title.trim()}`,
      body: {
        type: "order",
        context: null,
        items: steps.map((step) => ({
          text: inlineMathToText(step.text.trim()),
        })),
        shuffled: shuffledOrder(steps.length, method.title),
      },
      explain: "",
      clips: clips(clipOf(input.clips.speech(method.atMs, 15_000), teacher)),
      cardId: null,
      markId: null,
    });
  }
  for (const example of input.sheet.workedExamples) {
    const steps = example.steps.filter((step) => step.text.trim());
    if (steps.length < 3 || steps.length > 6) continue;
    drafts.push({
      kind: "in_order",
      written: false,
      source:
        example.atMs !== null
          ? t`Worked example at ${at(example.atMs)}`
          : t`Worked example`,
      prompt: t`Put the steps of the worked example in order.`,
      body: {
        type: "order",
        context: { text: inlineMathToText(example.problem.trim()) },
        items: steps.map((step) => ({
          text: inlineMathToText(step.text.trim()),
        })),
        shuffled: shuffledOrder(steps.length, example.problem),
      },
      explain: example.answer.trim()
        ? t`Answer: ${inlineMathToText(example.answer.trim())}`
        : "",
      clips: clips(clipOf(input.clips.speech(example.atMs, 15_000), teacher)),
      cardId: null,
      markId: null,
    });
  }
  return drafts;
}

const NUMBER_ANSWER =
  /^\s*(?:[\p{L}]{1,3}\s*[=≈]\s*)?[≈~]?\s*(-?\d+(?:[.,]\d+)?)\s*(?:[\p{L}%°²³]{0,6})\s*$/u;

/** The number in an answer like "z = 2", "≈ 4.57" or "12 cm", if it is one. */
export function numericAnswer(answer: string): number | null {
  const match = NUMBER_ANSWER.exec(inlineMathToText(answer));
  if (!match) return null;
  const value = Number(match[1]!.replace(",", "."));
  return Number.isFinite(value) ? value : null;
}

export function problemDrafts(input: ReviewInput): ReviewDraft[] {
  const teacher = teacherLabel(input);
  return input.sheet.problems
    .filter((problem) => problem.question.trim() && problem.answer.trim())
    .map((problem) => {
      const steps = problem.steps
        .filter((step) => step.trim())
        .map((step) => ({ text: inlineMathToText(step.trim()) }));
      const value = numericAnswer(problem.answer);
      const answerText = inlineMathToText(problem.answer.trim());
      return {
        kind: "problem" as const,
        written: false,
        source:
          problem.atMs !== null
            ? t`Problem set in class at ${at(problem.atMs)}`
            : t`Problem from class`,
        prompt: t`Work it out.`,
        body:
          value !== null
            ? {
                type: "number" as const,
                context: { text: inlineMathToText(problem.question.trim()) },
                steps,
                answer: value,
                answerText,
              }
            : {
                type: "reveal" as const,
                front: { text: inlineMathToText(problem.question.trim()) },
                back: [...steps, { text: answerText, sub: t`Answer` }],
              },
        explain: "",
        clips: clips(clipOf(input.clips.speech(problem.atMs, 15_000), teacher)),
        cardId: practiceCardId("problem", problem.question),
        markId: null,
      };
    });
}

/** Every piece the lesson itself offers, without any AI. */
/**
 * The class sentences Mirna's own pieces already ask about: what a listen
 * piece plays, what a "say it" piece asks for and a slip's right answer.
 */
export function sentencesInDrafts(drafts: ReviewDraft[]): string[] {
  const sentences = drafts.flatMap((draft) => {
    const body = draft.body;
    if (draft.kind === "listen_pick" && body.type === "choice") {
      return body.reveal.map((item) => item.text);
    }
    if (
      (draft.kind === "from_memory" || draft.kind === "fix_it") &&
      body.type === "reveal"
    ) {
      return body.back.slice(0, 1).map((item) => item.text);
    }
    return [];
  });
  return [...new Set(sentences.map((text) => text.trim()).filter(Boolean))];
}

export function lessonDrafts(input: ReviewInput): ReviewDraft[] {
  return [
    ...bigPictureDrafts(input),
    ...termDrafts(input),
    ...(input.subject === "language" ? patternDrafts(input) : []),
    ...quickFireDrafts(input),
    ...formulaDrafts(input),
    ...sentenceDrafts(input),
    ...markDrafts(input),
    ...slipDrafts(input),
    ...questionDrafts(input),
    ...orderDrafts(input),
    ...problemDrafts(input),
  ];
}

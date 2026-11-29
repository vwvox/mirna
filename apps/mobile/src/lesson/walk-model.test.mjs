import assert from "node:assert/strict";
import test from "node:test";

import { pinyinRuns } from "./pinyin-tones.ts";
import { parseReviewPlanDocument } from "./review-plan.ts";
import {
  heardBetween,
  minutesLeft,
  parsePhoneReview,
  splitSource,
  teacherFromSource,
  teacherInitial,
  turnSeconds,
  walkPosition,
  walkResults,
} from "./walk-model.ts";

const step = (id, kind, startMs, cardId = `word:${id}`) => ({
  id,
  kind,
  english: `English ${id}`,
  zh: "面条和饺子都很好吃。",
  pinyin: "miàntiáo hé jiǎozi dōu hěn hǎochī",
  cardId,
  source: "Lǎoshī Chen, Lesson 14 · 23:02",
  startMs,
  promptEndMs: startMs + 2700,
  turnEndMs: startMs + 7800,
  endMs: startMs + 9500,
});

const phone = {
  due: { cards: 8, fromEarlier: 2, earlierLesson: "Lesson 13", minutes: 5 },
  walk: {
    version: 1,
    clipId: "walk-abc",
    introEndMs: 2400,
    durationMs: 40_000,
    steps: [step("w2", "meaning", 13_000, null), step("w1", "say", 2400)],
  },
};

test("the walk review travels in the review document's phone part", () => {
  const document = parseReviewPlanDocument(
    JSON.stringify({
      plan: { version: 1, pieces: [] },
      sourceHash: "hash-1",
      phone,
    }),
  );
  assert.equal(document.sourceHash, "hash-1");
  assert.deepEqual(document.phone.due, phone.due);
  const walk = document.phone.walk;
  assert.equal(walk.clipId, "walk-abc");
  // Steps come in the order they play.
  assert.deepEqual(
    walk.steps.map((entry) => entry.id),
    ["w1", "w2"],
  );
  assert.equal(walk.steps[1].cardId, null);
});

test("older Macs send no phone part, and odd walks are left out", () => {
  const document = parseReviewPlanDocument(
    JSON.stringify({ plan: { version: 1, pieces: [] }, sourceHash: "x" }),
  );
  assert.equal(document.phone, null);
  assert.equal(parsePhoneReview({ walk: { ...phone.walk, version: 2 } }), null);
  assert.equal(
    parsePhoneReview({ walk: { ...phone.walk, clipId: "../walk-abc" } }),
    null,
  );
  // A step whose times run backwards is dropped, the rest kept.
  const broken = { ...step("w3", "say", 30_000), turnEndMs: 1 };
  const parsed = parsePhoneReview({
    walk: { ...phone.walk, steps: [...phone.walk.steps, broken] },
  });
  assert.equal(parsed.walk.steps.length, 2);
  assert.equal(parsed.due, null);
  // Never shorter than its last step.
  assert.equal(
    parsePhoneReview({ walk: { ...phone.walk, durationMs: 1 } }).walk
      .durationMs,
    22_500,
  );
});

test("the step and its phase follow the playback position", () => {
  const { walk } = parsePhoneReview(phone);
  assert.deepEqual(walkPosition(walk, 0), { index: 0, phase: "before" });
  assert.deepEqual(walkPosition(walk, 2400), { index: 0, phase: "prompt" });
  assert.deepEqual(walkPosition(walk, 5200), { index: 0, phase: "turn" });
  assert.deepEqual(walkPosition(walk, 10_500), { index: 0, phase: "answer" });
  assert.deepEqual(walkPosition(walk, 12_500), { index: 0, phase: "after" });
  assert.deepEqual(walkPosition(walk, 13_000), { index: 1, phase: "prompt" });
  assert.deepEqual(walkPosition(walk, 39_000), { index: 1, phase: "after" });
  assert.equal(turnSeconds(walk.steps[0]), 5);
  assert.equal(minutesLeft(walk, 0), 1);
  assert.equal(minutesLeft({ ...walk, durationMs: 312_000 }, 0), 6);
  assert.equal(minutesLeft(walk, 40_000), 0);
});

test("a step is heard when its prompt plays to the end, not when skipped", () => {
  const { walk } = parsePhoneReview(phone);
  // Playing through the first prompt's end.
  assert.deepEqual(heardBetween(walk, 4900, 5150), ["w1"]);
  assert.deepEqual(heardBetween(walk, 5150, 5400), []);
  // Next from the middle of step 1 jumps over nothing heard.
  assert.deepEqual(heardBetween(walk, 3000, 13_000), []);
  // Again jumps back.
  assert.deepEqual(heardBetween(walk, 9000, 2400), []);
});

test("results go to the Mac as one per step heard, in order", () => {
  const { walk } = parsePhoneReview(phone);
  assert.deepEqual(walkResults(walk, ["w2", "w1"], ["w2"]), [
    {
      pieceId: "walk:w1",
      kind: "from_memory",
      outcome: "knew",
      cardId: "word:w1",
      markId: null,
    },
    {
      pieceId: "walk:w2",
      kind: "listen_pick",
      outcome: "missed",
      cardId: null,
      markId: null,
    },
  ]);
  // "I missed it" counts a step even when its prompt wasn't finished.
  assert.equal(walkResults(walk, [], ["w1"]).length, 1);
  assert.deepEqual(walkResults(walk, [], []), []);
});

test("the source line splits into who and when", () => {
  assert.deepEqual(splitSource("Lǎoshī Chen, Lesson 14 · 23:02"), {
    who: "Lǎoshī Chen, Lesson 14",
    at: "23:02",
  });
  assert.deepEqual(splitSource("From class"), { who: "From class", at: "" });
  assert.equal(
    teacherFromSource("Lǎoshī Chen, Lesson 14 · 23:02"),
    "Lǎoshī Chen",
  );
  assert.equal(teacherInitial("Lǎoshī Chen"), "C");
  assert.equal(teacherInitial(""), "");
});

test("pinyin splits into syllables with their tones", () => {
  const runs = pinyinRuns("miàntiáo hé jiǎozi dōu hěn hǎochī");
  assert.deepEqual(
    runs.map((run) => [run.text, run.tone]),
    [
      ["miàn", 4],
      ["tiáo", 2],
      [" ", null],
      ["hé", 2],
      [" ", null],
      ["jiǎo", 3],
      ["zi", 5],
      [" ", null],
      ["dōu", 1],
      [" ", null],
      ["hěn", 3],
      [" ", null],
      ["hǎo", 3],
      ["chī", 1],
    ],
  );
  assert.deepEqual(
    pinyinRuns("Zhōngguó rén.").map((run) => run.text),
    ["Zhōng", "guó", " ", "rén", "."],
  );
  // Backtracks when the longest first syllable leaves no pinyin behind.
  assert.deepEqual(
    pinyinRuns("kànguo").map((run) => run.text),
    ["kàn", "guo"],
  );
  assert.deepEqual(
    pinyinRuns("Xī'ān").map((run) => [run.text, run.tone]),
    [
      ["Xī", 1],
      ["'", null],
      ["ān", 1],
    ],
  );
  // Erhua stays on its syllable; words that aren't pinyin pass through.
  assert.deepEqual(
    pinyinRuns("yíhuìr OK").map((run) => [run.text, run.tone]),
    [
      ["yí", 2],
      ["huìr", 4],
      [" ", null],
      ["OK", 5],
    ],
  );
  assert.deepEqual(pinyinRuns(""), []);
});

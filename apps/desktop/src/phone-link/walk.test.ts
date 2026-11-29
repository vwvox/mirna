import { describe, expect, it } from "vitest";

import type { ReviewClip } from "~/lesson/review/types";
import type { LessonSheet } from "~/lesson/types";

import { dueWords, walkId, walkInput, walkSteps } from "./walk";

function clip(id: string, startMs: number): ReviewClip {
  return { id, startMs, endMs: startMs + 1500, channel: 1, label: "" } as ReviewClip;
}

const sheet = {
  vocabulary: [
    { term: "饺子", reading: "jiǎozi", meaning: "dumplings", note: "", heardAtMs: 1000, isNew: true },
    { term: "面条", reading: "miàntiáo", meaning: "noodles", note: "", heardAtMs: 2000, isNew: true },
    { term: "没有", reading: "méiyǒu", meaning: "", note: "", heardAtMs: 3000, isNew: true },
    { term: "茶", reading: "chá", meaning: "tea", note: "", heardAtMs: 4000, isNew: true },
  ],
  patterns: [
    {
      pattern: "都",
      explanation: "",
      examples: [{ text: "面条和饺子都很好吃。", translation: "Noodles and dumplings are both delicious.", atMs: 5000 }],
    },
  ],
} as unknown as LessonSheet;

const clips = {
  "word:饺子": clip("c1", 1000),
  "word:面条": clip("c2", 2000),
  "word:没有": clip("c3", 3000),
  "example:面条和饺子都很好吃。": clip("c5", 5000),
};

describe("walkSteps", () => {
  it("takes words and sentences with a clip and a meaning, in turns", () => {
    const steps = walkSteps(sheet, clips, { teacher: "Lǎoshī Chen", lessonLabel: "Lesson 14" });
    expect(steps.map((step) => step.zh)).toEqual(["饺子", "面条和饺子都很好吃。", "面条"]);
    expect(steps.map((step) => step.kind)).toEqual(["say", "say", "meaning"]);
    expect(steps[0]!.cardId).toBe("饺子");
    expect(steps[1]!.cardId).toBeNull();
    expect(steps[0]!.source).toBe("Lǎoshī Chen, Lesson 14 · 00:01");
    expect(walkInput(steps)[2]!.english).toBe("It means: noodles");
  });

  it("gives the same steps the same id", () => {
    const a = walkSteps(sheet, clips, { teacher: "T", lessonLabel: "L" });
    const b = walkSteps(sheet, clips, { teacher: "T", lessonLabel: "L" });
    expect(walkId(a, "intro")).toBe(walkId(b, "intro"));
    expect(walkId(a, "intro")).not.toBe(walkId(a.slice(1), "intro"));
  });
});

describe("dueWords", () => {
  it("counts words never practised or due now, not skipped ones", () => {
    const now = new Date("2026-12-01T12:00:00Z");
    const cards = {
      饺子: { due: "2026-12-05T00:00:00Z" },
      面条: { due: "2026-11-30T00:00:00Z" },
    } as never;
    expect(dueWords(sheet, cards, ["茶"], now)).toBe(2);
  });
});

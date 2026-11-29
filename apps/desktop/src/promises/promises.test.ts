import { describe, expect, it } from "vitest";

import type { RenderedTranscriptSegment } from "@anlg/plugin-transcription";

import { locateQuote, toPromiseItems } from "./extract";
import { groupPromises, type PromiseRow } from "./queries";
import type { PromiseItem } from "./types";

function segment(
  start: number,
  end: number,
  speaker: string,
  text: string,
  humanId: string | null = null,
): RenderedTranscriptSegment {
  const words = text.split(" ").map((word, index, all) => ({
    text: ` ${word}`,
    start_ms: start + Math.round(((end - start) * index) / all.length),
    end_ms: start + Math.round(((end - start) * (index + 1)) / all.length),
    channel: "DirectMic",
    is_final: true,
  }));
  return {
    id: `${start}`,
    key: { channel: "DirectMic", speaker_human_id: humanId },
    speaker_label: speaker,
    start_ms: start,
    end_ms: end,
    text,
    words,
  } as unknown as RenderedTranscriptSegment;
}

const segments = [
  segment(1_000, 6_000, "Marta", "Honestly just use Clara's studio this time"),
  segment(1_150_000, 1_154_000, "Vinicius", "I'll send you the guest list by Friday, promise", "me"),
];

describe("locateQuote", () => {
  it("finds the line near the given time that holds the quote", () => {
    const moment = locateQuote(segments, "I'll send you the guest list by Friday", 1_150_000);
    expect(moment).not.toBeNull();
    expect(moment!.atMs).toBeGreaterThanOrEqual(1_149_600);
    expect(moment!.endMs).toBeGreaterThan(moment!.atMs);
  });

  it("drops a quote no line holds", () => {
    expect(locateQuote(segments, "we will buy a new microphone", 5_000)).toBeNull();
  });
});

describe("toPromiseItems", () => {
  const context = {
    sessionId: "session-1",
    title: "Coffee with Marta",
    date: "2026-11-26T09:00:00Z",
    selfHumanId: "me",
    participants: [{ humanId: "h-marta", name: "Marta Sousa" }],
  };

  it("places promises, names people and keeps earlier choices", () => {
    const previous: PromiseItem[] = [
      {
        id: "kept-id",
        what: "Send Marta the guest list",
        by: { name: "You", humanId: "me", isYou: true },
        to: [],
        quote: "I'll send you the guest list by Friday",
        dueText: null,
        dueDate: null,
        atMs: 0,
        endMs: 0,
        sure: true,
        kept: false,
        status: "done",
        doneAt: "2026-11-27T10:00:00Z",
        reminderId: "r1",
      },
    ];
    const items = toPromiseItems(
      {
        promises: [
          {
            what: "Send Marta the guest list",
            by: "you",
            to: ["Marta"],
            quote: "I'll send you the guest list by Friday",
            at: "19:10",
            due: "by Friday",
            due_date: "2026-11-28",
            sure: true,
          },
          {
            what: "Buy a microphone",
            by: "Marta",
            to: ["you"],
            quote: "never said",
            at: "00:01",
            due: null,
            due_date: null,
            sure: false,
          },
        ],
      },
      segments,
      context,
      previous,
    );
    expect(items).toHaveLength(1);
    expect(items[0]!.id).toBe("kept-id");
    expect(items[0]!.status).toBe("done");
    expect(items[0]!.reminderId).toBe("r1");
    expect(items[0]!.by.isYou).toBe(true);
    expect(items[0]!.to[0]).toEqual({ name: "Marta Sousa", humanId: "h-marta", isYou: false });
    expect(items[0]!.dueDate).toBe("2026-11-28");
  });
});

function row(partial: Partial<PromiseRow>): PromiseRow {
  return {
    id: Math.random().toString(36),
    what: "x",
    by: { name: "You", humanId: null, isYou: true },
    to: [],
    quote: "",
    dueText: null,
    dueDate: null,
    atMs: 0,
    endMs: 0,
    sure: true,
    kept: false,
    status: "open",
    doneAt: null,
    reminderId: null,
    sessionId: "s",
    noteTitle: "n",
    noteDate: "2026-11-20",
    ...partial,
  };
}

describe("groupPromises", () => {
  it("sorts promises into late, this week, later, to you, suggestions and done", () => {
    const now = new Date("2026-12-01T12:00:00");
    const groups = groupPromises(
      [
        row({ what: "late", dueDate: "2026-11-28" }),
        row({ what: "soon", dueDate: "2026-12-04" }),
        row({ what: "someday" }),
        row({ what: "theirs", by: { name: "Rui", humanId: null, isYou: false } }),
        row({ what: "maybe", sure: false }),
        row({ what: "kept maybe", sure: false, kept: true }),
        row({ what: "finished", status: "done", doneAt: "2026-11-30" }),
        row({ what: "dismissed", status: "dismissed" }),
      ],
      now,
    );
    expect(groups.late.map((r) => r.what)).toEqual(["late"]);
    expect(groups.thisWeek.map((r) => r.what)).toEqual(["soon"]);
    expect(groups.later.map((r) => r.what).sort()).toEqual(["kept maybe", "someday"]);
    expect(groups.toYou.map((r) => r.what)).toEqual(["theirs"]);
    expect(groups.suggestions.map((r) => r.what)).toEqual(["maybe"]);
    expect(groups.done.map((r) => r.what)).toEqual(["finished"]);
  });
});

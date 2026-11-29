import { describe, expect, it } from "vitest";

import { classOnNow, DEFAULT_SCHEDULE, nextClassAt, parseSchedules } from "./schedule";

const mandarin = {
  ...DEFAULT_SCHEDULE,
  classTimes: [
    { weekday: 2, minutes: 19 * 60, durationMinutes: 50 },
    { weekday: 4, minutes: 19 * 60, durationMinutes: 50 },
  ],
};

describe("classOnNow", () => {
  // Tuesday 1 December 2026.
  it("matches from 15 minutes before until the class should end", () => {
    expect(classOnNow(new Date(2026, 11, 1, 18, 50), { Mandarin: mandarin })?.folderPath).toBe("Mandarin");
    expect(classOnNow(new Date(2026, 11, 1, 19, 40), { Mandarin: mandarin })?.folderPath).toBe("Mandarin");
    expect(classOnNow(new Date(2026, 11, 1, 18, 30), { Mandarin: mandarin })).toBeNull();
    expect(classOnNow(new Date(2026, 11, 1, 20, 0), { Mandarin: mandarin })).toBeNull();
    // Wednesday: no class.
    expect(classOnNow(new Date(2026, 11, 2, 19, 0), { Mandarin: mandarin })).toBeNull();
  });
});

describe("nextClassAt", () => {
  it("finds the next class this week or next", () => {
    const tuesdayEvening = new Date(2026, 11, 1, 21, 0);
    expect(nextClassAt(mandarin, tuesdayEvening)).toEqual(new Date(2026, 11, 3, 19, 0));
    const fridayMorning = new Date(2026, 11, 4, 9, 0);
    expect(nextClassAt(mandarin, fridayMorning)).toEqual(new Date(2026, 11, 8, 19, 0));
    expect(nextClassAt(DEFAULT_SCHEDULE, fridayMorning)).toBeNull();
  });
});

describe("parseSchedules", () => {
  it("fills defaults and drops invalid class times", () => {
    const schedules = parseSchedules(
      JSON.stringify({ Mandarin: { classTimes: [{ weekday: 9, minutes: 10 }, { weekday: 2, minutes: 1140 }] } }),
    );
    expect(schedules.Mandarin!.classTimes).toEqual([{ weekday: 2, minutes: 1140, durationMinutes: 50 }]);
    expect(schedules.Mandarin!.whenClassStarts).toBe("ask");
    expect(schedules.Mandarin!.reviewReminder.atMinutes).toBe(21 * 60 + 30);
  });
});

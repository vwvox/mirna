import { liveQueryClient } from "~/db";

/** One weekly class: ISO weekday (1 Monday … 7 Sunday), start and length. */
export type ClassTime = {
  weekday: number;
  /** Minutes after local midnight. */
  minutes: number;
  durationMinutes: number;
};

export type WhenClassStarts = "ask" | "record" | "nothing";

export type CourseSchedule = {
  classTimes: ClassTime[];
  whenClassStarts: WhenClassStarts;
  reviewReminder: { enabled: boolean; atMinutes: number; againAfterDays: number };
  warmup: { enabled: boolean; beforeMinutes: number };
};

export const DEFAULT_SCHEDULE: CourseSchedule = {
  classTimes: [],
  whenClassStarts: "ask",
  reviewReminder: { enabled: true, atMinutes: 21 * 60 + 30, againAfterDays: 2 },
  warmup: { enabled: true, beforeMinutes: 60 },
};

export const SCHEDULES_SETTING = "course_schedules";

function isClassTime(value: unknown): value is ClassTime {
  const time = value as ClassTime;
  return (
    Boolean(time) &&
    Number.isInteger(time.weekday) &&
    time.weekday >= 1 &&
    time.weekday <= 7 &&
    Number.isFinite(time.minutes) &&
    time.minutes >= 0 &&
    time.minutes < 24 * 60
  );
}

export function parseSchedule(raw: unknown): CourseSchedule {
  const value = (raw ?? {}) as Partial<CourseSchedule>;
  return {
    classTimes: Array.isArray(value.classTimes)
      ? value.classTimes.filter(isClassTime).map((time) => ({
          ...time,
          durationMinutes: time.durationMinutes > 0 ? time.durationMinutes : 50,
        }))
      : [],
    whenClassStarts:
      value.whenClassStarts === "record" || value.whenClassStarts === "nothing"
        ? value.whenClassStarts
        : "ask",
    reviewReminder: { ...DEFAULT_SCHEDULE.reviewReminder, ...(value.reviewReminder ?? {}) },
    warmup: { ...DEFAULT_SCHEDULE.warmup, ...(value.warmup ?? {}) },
  };
}

/** All courses' schedules, from the stored setting's JSON text. */
export function parseSchedules(json: string | null | undefined): Record<string, CourseSchedule> {
  if (!json) return {};
  try {
    const raw = JSON.parse(json) as Record<string, unknown>;
    return Object.fromEntries(
      Object.entries(raw ?? {}).map(([folder, schedule]) => [folder, parseSchedule(schedule)]),
    );
  } catch {
    return {};
  }
}

export async function loadSchedules(): Promise<Record<string, CourseSchedule>> {
  const rows = await liveQueryClient.execute<{ value_json: string | null }>(
    `SELECT value_json FROM app_settings WHERE id = ?`,
    [SCHEDULES_SETTING],
  );
  const stored = rows[0]?.value_json ?? null;
  // The setting holds a JSON string, itself stored as JSON.
  try {
    const inner = stored ? (JSON.parse(stored) as unknown) : null;
    return parseSchedules(typeof inner === "string" ? inner : stored);
  } catch {
    return {};
  }
}

function isoWeekday(date: Date): number {
  const day = date.getDay();
  return day === 0 ? 7 : day;
}

function startOn(date: Date, time: ClassTime): Date {
  const start = new Date(date);
  start.setHours(Math.floor(time.minutes / 60), time.minutes % 60, 0, 0);
  return start;
}

export type ClassMatch = { folderPath: string; schedule: CourseSchedule; startsAt: Date };

/**
 * The course whose class is on now: from 15 minutes before it starts until
 * it should have ended.
 */
export function classOnNow(
  now: Date,
  schedules: Record<string, CourseSchedule>,
  earlyMs = 15 * 60_000,
): ClassMatch | null {
  for (const [folderPath, schedule] of Object.entries(schedules)) {
    for (const time of schedule.classTimes) {
      if (isoWeekday(now) !== time.weekday) continue;
      const startsAt = startOn(now, time);
      const from = startsAt.getTime() - earlyMs;
      const until = startsAt.getTime() + time.durationMinutes * 60_000;
      if (now.getTime() >= from && now.getTime() <= until) {
        return { folderPath, schedule, startsAt };
      }
    }
  }
  return null;
}

/** When the course next meets after `from`, if it has class times. */
export function nextClassAt(schedule: CourseSchedule, from: Date): Date | null {
  let best: Date | null = null;
  for (const time of schedule.classTimes) {
    for (let offset = 0; offset <= 7; offset += 1) {
      const day = new Date(from);
      day.setDate(day.getDate() + offset);
      if (isoWeekday(day) !== time.weekday) continue;
      const start = startOn(day, time);
      if (start.getTime() <= from.getTime()) continue;
      if (!best || start < best) best = start;
      break;
    }
  }
  return best;
}

export function clockText(minutes: number): string {
  const hours = Math.floor(minutes / 60);
  return `${String(hours).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}

export function parseClockText(value: string): number | null {
  const match = value.match(/^(\d{1,2}):(\d{2})$/);
  if (!match) return null;
  const minutes = Number(match[1]) * 60 + Number(match[2]);
  return minutes >= 0 && minutes < 24 * 60 ? minutes : null;
}

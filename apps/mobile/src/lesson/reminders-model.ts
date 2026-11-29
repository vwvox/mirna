// Review reminders on the phone: which notifications to set, from the
// lessons on it. Android posts them at their time (alarms set after each
// sync), so nothing polls the Mac. Pure, so node's test runner can run it.
import type { PhoneDue } from "./walk-model.ts";

/** A course's classes and reminders, as the Mac keeps them in its settings. */
export type CourseSchedule = {
  /** weekday 1 = Monday … 7 = Sunday; minutes after local midnight. */
  classTimes: { weekday: number; minutes: number; durationMinutes: number }[];
  reviewReminder: {
    enabled: boolean;
    atMinutes: number;
    againAfterDays: number;
  };
  warmup: { enabled: boolean; beforeMinutes: number };
};

export type ReminderAction = {
  label: string;
  /** Open a link in the app, post the same reminder in 24 h, or just close it. */
  kind: "open" | "tomorrow" | "dismiss";
  url?: string;
};

/** A notification for Android to post, now or at `atMs`. */
export type Reminder = {
  id: string;
  /** What it's about; a reminder put off till tomorrow lasts while its group does. */
  group: string;
  atMs: number;
  title: string;
  body: string;
  /** What tapping the notification opens. */
  url: string | null;
  actions: ReminderAction[];
};

/** What the reminders need to know about a lesson on this phone. */
export type ReminderLesson = {
  sessionId: string;
  /** When the lesson was (its note's time). */
  createdAt: string;
  title: string;
  number: number | null;
  course: string | null;
  teacher: string | null;
  subject: "language" | "topic" | "maths";
  schedule: CourseSchedule | null;
  due: PhoneDue | null;
  /** It has a 5-minute review to open. */
  hasReview: boolean;
  /** Its walk review's audio is on this phone. */
  hasWalk: boolean;
  /** Reviewed since, here or on the Mac. */
  reviewed: boolean;
  /** When this phone first had it from the Mac; null until it's noted. */
  seenAt: string | null;
  hasSheet: boolean;
  /** The teacher's clips (the walk's audio isn't one). */
  clips: number;
  openQuestions: string[];
  slips: number;
};

/** Links into the app, `review/<id>?length=5`, with the app's own scheme. */
export type Link = (path: string) => string;

/** Reminders set at most, soonest first. */
export const MAX_REMINDERS = 6;

const finite = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

/** The course's schedule from a lesson's settings; null from older Macs. */
export function parseCourseSchedule(value: unknown): CourseSchedule | null {
  if (!value || typeof value !== "object") return null;
  const schedule = value as Record<string, unknown>;
  const classTimes = (
    Array.isArray(schedule.classTimes) ? schedule.classTimes : []
  )
    .filter(
      (time): time is CourseSchedule["classTimes"][number] =>
        !!time &&
        typeof time === "object" &&
        finite(time.weekday) &&
        time.weekday >= 1 &&
        time.weekday <= 7 &&
        finite(time.minutes) &&
        time.minutes >= 0 &&
        time.minutes < 24 * 60,
    )
    .map((time) => ({
      weekday: Math.round(time.weekday),
      minutes: Math.round(time.minutes),
      durationMinutes: finite(time.durationMinutes) ? time.durationMinutes : 60,
    }));
  const review = (schedule.reviewReminder ?? {}) as Record<string, unknown>;
  const warmup = (schedule.warmup ?? {}) as Record<string, unknown>;
  const reviewAt = finite(review.atMinutes) ? Math.round(review.atMinutes) : -1;
  const before = finite(warmup.beforeMinutes)
    ? Math.round(warmup.beforeMinutes)
    : -1;
  return {
    classTimes,
    reviewReminder: {
      enabled: review.enabled === true && reviewAt >= 0 && reviewAt < 24 * 60,
      atMinutes: Math.max(0, reviewAt),
      againAfterDays: finite(review.againAfterDays)
        ? Math.max(0, Math.round(review.againAfterDays))
        : 0,
    },
    warmup: {
      enabled: warmup.enabled === true && before > 0 && before <= 24 * 60,
      beforeMinutes: Math.max(0, before),
    },
  };
}

/** That day at a local time (minutes after midnight), days later. */
function localTime(day: Date, minutes: number, days = 0): Date {
  return new Date(
    day.getFullYear(),
    day.getMonth(),
    day.getDate() + days,
    0,
    minutes,
  );
}

export function lessonName(lesson: ReminderLesson): string {
  if (lesson.number !== null) return `Lesson ${lesson.number}`;
  return lesson.title.trim() || "Your lesson";
}

function plural(count: number, one: string, many = `${one}s`) {
  return `${count} ${count === 1 ? one : many}`;
}

/** "5 minutes · 8 words due, 2 of them from Lesson 13. Works offline." */
export function reviewBody(lesson: ReminderLesson): string {
  const due = lesson.due;
  const minutes = plural(due?.minutes ?? 5, "minute");
  if (!due || due.cards === 0) return `${minutes}. Works offline.`;
  const noun = lesson.subject === "language" ? "word" : "card";
  let text = `${minutes} · ${plural(due.cards, noun)} due`;
  if (due.fromEarlier > 0 && due.earlierLesson) {
    text +=
      due.fromEarlier >= due.cards
        ? `, all from ${due.earlierLesson}`
        : `, ${due.fromEarlier} of them from ${due.earlierLesson}`;
  }
  return `${text}. Works offline.`;
}

/** "1 hour", "2 hours", "45 minutes", "90 minutes". */
function beforeLabel(minutes: number) {
  if (minutes % 60 === 0) return plural(minutes / 60, "hour");
  return plural(minutes, "minute");
}

export function warmupBody(lesson: ReminderLesson): string {
  const parts: string[] = [];
  const [question, ...more] = lesson.openQuestions;
  if (question) {
    parts.push(
      `Ask ${lesson.teacher ?? "your teacher"}: ${question}` +
        (more.length > 0
          ? ` (and ${plural(more.length, "more question")})`
          : ""),
    );
  }
  if (lesson.slips > 0) {
    parts.push(
      `Go over ${plural(lesson.slips, "slip")} from ${lessonName(lesson)}.`,
    );
  }
  if (parts.length === 0) {
    return `The words and patterns from ${lessonName(lesson)}, fresh for class.`;
  }
  return parts.join(" ");
}

/** "Study sheet, review and 31 of Lǎoshī Chen’s clips". */
export function arrivedBody(lesson: ReminderLesson): string {
  const parts = [
    lesson.hasSheet ? "study sheet" : null,
    lesson.hasReview ? "review" : null,
    lesson.clips > 0
      ? lesson.teacher
        ? `${lesson.clips} of ${lesson.teacher}’s clips`
        : `${plural(lesson.clips, "clip")} from class`
      : null,
  ].filter((part): part is string => part !== null);
  const text =
    parts.length > 1
      ? `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`
      : (parts[0] ?? "the lesson");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * The newest lesson of each course (or each lesson with no course), with the
 * course's schedule: the newest one any of its lessons carries, as lessons
 * the phone had before the Mac kept schedules don't.
 */
function newestByCourse(lessons: ReminderLesson[]): ReminderLesson[] {
  const newest = new Map<string, ReminderLesson>();
  const schedules = new Map<string, ReminderLesson>();
  for (const lesson of lessons) {
    const key =
      lesson.course?.trim().toLowerCase() || `lesson:${lesson.sessionId}`;
    const known = newest.get(key);
    if (!known || lesson.createdAt > known.createdAt) newest.set(key, lesson);
    const withSchedule = schedules.get(key);
    if (
      lesson.schedule &&
      (!withSchedule || lesson.createdAt > withSchedule.createdAt)
    ) {
      schedules.set(key, lesson);
    }
  }
  return [...newest.entries()].map(([key, lesson]) => ({
    ...lesson,
    schedule: lesson.schedule ?? schedules.get(key)?.schedule ?? null,
  }));
}

function reviewReminders(
  lesson: ReminderLesson,
  now: Date,
  link: Link,
): Reminder[] {
  const schedule = lesson.schedule?.reviewReminder;
  const when = new Date(lesson.createdAt);
  if (!schedule?.enabled || Number.isNaN(when.getTime())) return [];
  // The lesson's evening, or the next day's when that had gone by before
  // the phone had the lesson (it ran past it, or came the day after).
  const seen = lesson.seenAt
    ? new Date(lesson.seenAt).getTime()
    : now.getTime();
  let first = localTime(when, schedule.atMinutes);
  if (
    first.getTime() <= Math.max(when.getTime(), Number.isNaN(seen) ? 0 : seen)
  ) {
    first = localTime(when, schedule.atMinutes, 1);
  }
  const times = [first];
  if (schedule.againAfterDays > 0) {
    times.push(localTime(first, schedule.atMinutes, schedule.againAfterDays));
  }
  const actions: ReminderAction[] = [
    {
      label: "Review",
      kind: "open",
      url: link(`review/${lesson.sessionId}?length=5`),
    },
    ...(lesson.hasWalk
      ? [
          {
            label: "Walk review",
            kind: "open" as const,
            url: link(`walk/${lesson.sessionId}`),
          },
        ]
      : []),
    { label: "Tomorrow", kind: "tomorrow" },
  ];
  return times.map((time, index) => ({
    id: `review:${lesson.sessionId}:${index === 0 ? "first" : "again"}`,
    group: `review:${lesson.sessionId}`,
    atMs: time.getTime(),
    title: `${lessonName(lesson)} is ready to review`,
    body: reviewBody(lesson),
    url: link(`note/${lesson.sessionId}`),
    actions,
  }));
}

/** The start of the course's next class whose warm-up is still to come. */
function nextClass(schedule: CourseSchedule, now: Date): Date | null {
  let soonest: Date | null = null;
  for (const time of schedule.classTimes) {
    for (let days = 0; days <= 7; days += 1) {
      const start = localTime(now, time.minutes, days);
      if (start.getDay() !== time.weekday % 7) continue;
      if (
        start.getTime() - schedule.warmup.beforeMinutes * 60_000 <=
        now.getTime()
      )
        continue;
      if (!soonest || start < soonest) soonest = start;
      break;
    }
  }
  return soonest;
}

function warmupReminder(
  lesson: ReminderLesson,
  now: Date,
  link: Link,
): Reminder | null {
  const schedule = lesson.schedule;
  if (!schedule?.warmup.enabled || !lesson.hasReview) return null;
  const start = nextClass(schedule, now);
  if (!start) return null;
  const course = lesson.course?.trim() || lesson.sessionId;
  return {
    id: `warmup:${course}`,
    group: `warmup:${course}`,
    atMs: start.getTime() - schedule.warmup.beforeMinutes * 60_000,
    // The warm-up is the last lesson's 5-minute review.
    title: `Class in ${beforeLabel(schedule.warmup.beforeMinutes)}: 5-minute warm-up`,
    body: warmupBody(lesson),
    url: link(`note/${lesson.sessionId}`),
    actions: [
      {
        label: "Warm up",
        kind: "open",
        url: link(`review/${lesson.sessionId}?length=5`),
      },
      { label: "Skip", kind: "dismiss" },
    ],
  };
}

/**
 * The reminders to set now, replacing the ones set before: for each course's
 * newest lesson not reviewed yet, one on the lesson's evening and another a
 * few days later; and a warm-up before each course's next class. Never in the
 * past, and only a handful. `keepGroups` are the reminders still wanted, so
 * one put off till tomorrow survives the next sync.
 */
export function planReminders(
  lessons: ReminderLesson[],
  now: Date,
  link: Link,
): { reminders: Reminder[]; keepGroups: string[] } {
  const newest = newestByCourse(lessons);
  const keepGroups: string[] = [];
  const all: Reminder[] = [];
  for (const lesson of newest) {
    if (
      !lesson.reviewed &&
      lesson.hasReview &&
      lesson.schedule?.reviewReminder.enabled
    ) {
      keepGroups.push(`review:${lesson.sessionId}`);
      all.push(...reviewReminders(lesson, now, link));
    }
    const warmup = warmupReminder(lesson, now, link);
    if (warmup) {
      keepGroups.push(warmup.group);
      all.push(warmup);
    }
  }
  const reminders = all
    .filter((reminder) => reminder.atMs > now.getTime())
    .sort((a, b) => a.atMs - b.atMs)
    .slice(0, MAX_REMINDERS);
  return { reminders, keepGroups };
}

/** A lesson the phone has had from the Mac, and whether it said so. */
export type SeenLesson = { id: string; at: string; told: boolean };

/** Lessons kept in the "seen" list at most. */
const SEEN_KEPT = 200;
/** "Came from your Mac" notifications in one sync at most. */
const ARRIVED_PER_SYNC = 2;

/**
 * Keeps track of the Mac's lessons on this phone: when each first arrived,
 * so its reminder times stay put from one sync to the next, and which ones
 * to announce. A lesson is announced once its sheet is here; on the very
 * first sync (nothing seen yet) none are.
 */
export function trackLessons(
  lessons: ReminderLesson[],
  seen: SeenLesson[] | null,
  now: Date,
  link: Link,
): { post: Reminder[]; seen: SeenLesson[] } {
  const firstSync = seen === null;
  const byId = new Map((seen ?? []).map((entry) => [entry.id, entry]));
  for (const lesson of lessons) {
    if (!byId.has(lesson.sessionId)) {
      byId.set(lesson.sessionId, {
        id: lesson.sessionId,
        at: now.toISOString(),
        told: firstSync,
      });
    }
  }
  const fresh = lessons
    .filter((lesson) => lesson.hasSheet && !byId.get(lesson.sessionId)!.told)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const post = fresh.slice(0, ARRIVED_PER_SYNC).map((lesson) => ({
    id: `arrived:${lesson.sessionId}`,
    group: `arrived:${lesson.sessionId}`,
    atMs: now.getTime(),
    title: `${lessonName(lesson)} came from your Mac`,
    body: arrivedBody(lesson),
    url: link(`note/${lesson.sessionId}`),
    actions: [],
  }));
  // More than a sync's worth at once: the rest aren't announced later either.
  for (const lesson of fresh) {
    byId.set(lesson.sessionId, { ...byId.get(lesson.sessionId)!, told: true });
  }
  return { post, seen: [...byId.values()].slice(-SEEN_KEPT) };
}

/** The lessons with when this phone first had each (now, if not noted yet). */
export function withSeen(
  lessons: ReminderLesson[],
  seen: SeenLesson[] | null,
): ReminderLesson[] {
  const byId = new Map((seen ?? []).map((entry) => [entry.id, entry.at]));
  return lessons.map((lesson) => ({
    ...lesson,
    seenAt: byId.get(lesson.sessionId) ?? lesson.seenAt,
  }));
}

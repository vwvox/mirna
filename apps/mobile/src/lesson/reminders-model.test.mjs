import assert from "node:assert/strict";
import test from "node:test";

import {
  arrivedBody,
  parseCourseSchedule,
  planReminders,
  reviewBody,
  trackLessons,
  warmupBody,
  withSeen,
} from "./reminders-model.ts";

const link = (path) => `mirna://${path}`;
// Local times, so the tests read the same in any time zone.
const at = (month, day, hours, minutes = 0) =>
  new Date(2026, month - 1, day, hours, minutes);

const schedule = parseCourseSchedule({
  // Tuesdays and Thursdays at 19:00.
  classTimes: [
    { weekday: 2, minutes: 1140, durationMinutes: 50 },
    { weekday: 4, minutes: 1140, durationMinutes: 50 },
  ],
  whenClassStarts: "ask",
  reviewReminder: { enabled: true, atMinutes: 1290, againAfterDays: 2 },
  warmup: { enabled: true, beforeMinutes: 60 },
});

const lesson = (overrides = {}) => ({
  sessionId: "s15",
  // Tuesday 1 December 2026, 19:00.
  createdAt: at(12, 1, 19).toISOString(),
  title: "都 and its negatives",
  number: 15,
  course: "Mandarin",
  teacher: "Lǎoshī Chen",
  subject: "language",
  schedule,
  due: { cards: 8, fromEarlier: 2, earlierLesson: "Lesson 13", minutes: 5 },
  hasReview: true,
  hasWalk: true,
  reviewed: false,
  // The phone had it straight after class.
  seenAt: at(12, 1, 19, 55).toISOString(),
  hasSheet: true,
  clips: 31,
  openQuestions: ["Can 都 go with 每?"],
  slips: 1,
  ...overrides,
});

const reviewOnly = (reminders) =>
  reminders.filter((reminder) => reminder.group.startsWith("review:"));

test("the schedule comes from the lesson's settings; older Macs have none", () => {
  assert.equal(parseCourseSchedule(undefined), null);
  assert.deepEqual(schedule.classTimes[0], {
    weekday: 2,
    minutes: 1140,
    durationMinutes: 50,
  });
  assert.equal(schedule.reviewReminder.enabled, true);
  const odd = parseCourseSchedule({
    classTimes: [{ weekday: 9, minutes: 10 }, "x"],
    reviewReminder: { enabled: true, atMinutes: 2000 },
    warmup: { enabled: true },
  });
  assert.deepEqual(odd.classTimes, []);
  assert.equal(odd.reviewReminder.enabled, false);
  assert.equal(odd.warmup.enabled, false);
});

test("a new lesson is reminded that evening, then two days later", () => {
  const { reminders, keepGroups } = planReminders(
    [lesson()],
    at(12, 1, 20),
    link,
  );
  const review = reviewOnly(reminders);
  assert.deepEqual(
    review.map((reminder) => new Date(reminder.atMs)),
    [at(12, 1, 21, 30), at(12, 3, 21, 30)],
  );
  assert.equal(review[0].title, "Lesson 15 is ready to review");
  assert.equal(
    review[0].body,
    "5 minutes · 8 words due, 2 of them from Lesson 13. Works offline.",
  );
  assert.deepEqual(review[0].actions, [
    { label: "Review", kind: "open", url: "mirna://review/s15?length=5" },
    { label: "Walk review", kind: "open", url: "mirna://walk/s15" },
    { label: "Tomorrow", kind: "tomorrow" },
  ]);
  assert.equal(review[0].url, "mirna://note/s15");
  assert.ok(keepGroups.includes("review:s15"));
});

test("a lesson that ran past the reminder time is reminded the next day", () => {
  const late = lesson({ createdAt: at(12, 1, 22).toISOString() });
  const review = reviewOnly(
    planReminders([late], at(12, 1, 23), link).reminders,
  );
  assert.deepEqual(
    review.map((reminder) => new Date(reminder.atMs)),
    [at(12, 2, 21, 30), at(12, 4, 21, 30)],
  );
  // Had the morning after: that evening instead.
  const morning = reviewOnly(
    planReminders(
      [lesson({ seenAt: at(12, 2, 8).toISOString() })],
      at(12, 2, 8),
      link,
    ).reminders,
  );
  assert.deepEqual(
    morning.map((reminder) => new Date(reminder.atMs)),
    [at(12, 2, 21, 30), at(12, 4, 21, 30)],
  );
  // A sync the morning after one that had it on time keeps its times: no
  // extra reminder that evening.
  const resync = reviewOnly(
    planReminders([lesson()], at(12, 2, 8), link).reminders,
  );
  assert.deepEqual(
    resync.map((reminder) => new Date(reminder.atMs)),
    [at(12, 3, 21, 30)],
  );
});

test("nothing is set in the past, and none once the lesson is reviewed", () => {
  const later = reviewOnly(
    planReminders([lesson()], at(12, 3, 8), link).reminders,
  );
  assert.deepEqual(
    later.map((reminder) => reminder.id),
    ["review:s15:again"],
  );
  assert.deepEqual(
    reviewOnly(planReminders([lesson()], at(12, 6, 8), link).reminders),
    [],
  );
  const { reminders, keepGroups } = planReminders(
    [lesson({ reviewed: true })],
    at(12, 1, 20),
    link,
  );
  assert.deepEqual(reviewOnly(reminders), []);
  assert.ok(!keepGroups.includes("review:s15"));
});

test("only each course's newest lesson is reminded, and only with a schedule", () => {
  const older = lesson({
    sessionId: "s14",
    number: 14,
    createdAt: at(11, 26, 19).toISOString(),
  });
  const other = lesson({
    sessionId: "stats",
    number: 3,
    course: "Statistics",
    schedule: null,
  });
  const review = reviewOnly(
    planReminders([older, lesson(), other], at(12, 1, 20), link).reminders,
  );
  assert.deepEqual(
    [...new Set(review.map((reminder) => reminder.group))],
    ["review:s15"],
  );
  // A newest lesson from before the Mac kept schedules uses the course's.
  const unscheduled = lesson({
    sessionId: "s16",
    number: 16,
    createdAt: at(12, 1, 19).toISOString(),
    schedule: null,
  });
  const fromCourse = reviewOnly(
    planReminders(
      [{ ...lesson(), createdAt: at(11, 26, 19).toISOString() }, unscheduled],
      at(12, 1, 20),
      link,
    ).reminders,
  );
  assert.deepEqual(
    fromCourse.map((reminder) => reminder.id),
    ["review:s16:first", "review:s16:again"],
  );
  // Without a walk on the phone, the notification doesn't offer one.
  const noWalk = reviewOnly(
    planReminders([lesson({ hasWalk: false })], at(12, 1, 20), link).reminders,
  );
  assert.deepEqual(
    noWalk[0].actions.map((action) => action.label),
    ["Review", "Tomorrow"],
  );
});

test("the warm-up comes an hour before the course's next class", () => {
  // Wednesday 2 December: the next class is Thursday at 19:00.
  const { reminders } = planReminders(
    [lesson({ reviewed: true })],
    at(12, 2, 12),
    link,
  );
  assert.equal(reminders.length, 1);
  const [warmup] = reminders;
  assert.deepEqual(new Date(warmup.atMs), at(12, 3, 18));
  assert.equal(warmup.title, "Class in 1 hour: 5-minute warm-up");
  assert.equal(
    warmup.body,
    "Ask Lǎoshī Chen: Can 都 go with 每? Go over 1 slip from Lesson 15.",
  );
  assert.deepEqual(warmup.actions, [
    { label: "Warm up", kind: "open", url: "mirna://review/s15?length=5" },
    { label: "Skip", kind: "dismiss" },
  ]);
  // Inside the hour before Thursday's class, the next one is Tuesday's.
  const next = planReminders(
    [lesson({ reviewed: true })],
    at(12, 3, 18, 30),
    link,
  ).reminders[0];
  assert.deepEqual(new Date(next.atMs), at(12, 8, 18));
});

test("reminders are capped and soonest first", () => {
  const courses = Array.from({ length: 8 }, (_, index) =>
    lesson({ sessionId: `s${index}`, course: `Course ${index}` }),
  );
  const { reminders } = planReminders(courses, at(12, 1, 20), link);
  assert.equal(reminders.length, 6);
  const times = reminders.map((reminder) => reminder.atMs);
  assert.deepEqual(
    times,
    [...times].sort((a, b) => a - b),
  );
});

test("the review body says what is due", () => {
  assert.equal(reviewBody(lesson({ due: null })), "5 minutes. Works offline.");
  assert.equal(
    reviewBody(
      lesson({
        subject: "maths",
        due: { cards: 1, fromEarlier: 0, earlierLesson: null, minutes: 5 },
      }),
    ),
    "5 minutes · 1 card due. Works offline.",
  );
  assert.equal(
    reviewBody(
      lesson({
        due: {
          cards: 2,
          fromEarlier: 2,
          earlierLesson: "Lesson 13",
          minutes: 3,
        },
      }),
    ),
    "3 minutes · 2 words due, all from Lesson 13. Works offline.",
  );
  assert.equal(
    warmupBody(lesson({ openQuestions: [], slips: 0 })),
    "The words and patterns from Lesson 15, fresh for class.",
  );
  assert.equal(
    warmupBody(
      lesson({ teacher: null, openQuestions: ["A?", "B?", "C?"], slips: 0 }),
    ),
    "Ask your teacher: A? (and 2 more questions)",
  );
});

test("a lesson new from the Mac is announced, but not on the first sync", () => {
  const first = trackLessons([lesson()], null, at(12, 1, 20), link);
  assert.deepEqual(first.post, []);
  assert.deepEqual(first.seen, [
    { id: "s15", at: at(12, 1, 20).toISOString(), told: true },
  ]);

  const fresh = lesson({ sessionId: "s16", number: 16 });
  const waiting = lesson({ sessionId: "s17", number: 17, hasSheet: false });
  const second = trackLessons(
    [lesson(), fresh, waiting],
    first.seen,
    at(12, 1, 21),
    link,
  );
  assert.deepEqual(
    second.post.map((reminder) => [
      reminder.title,
      reminder.body,
      reminder.url,
    ]),
    [
      [
        "Lesson 16 came from your Mac",
        "Study sheet, review and 31 of Lǎoshī Chen’s clips",
        "mirna://note/s16",
      ],
    ],
  );
  // Each is announced once; the one without its sheet when that comes.
  const third = trackLessons(
    [lesson(), fresh, { ...waiting, hasSheet: true }],
    second.seen,
    at(12, 1, 22),
    link,
  );
  assert.deepEqual(
    third.post.map((reminder) => reminder.id),
    ["arrived:s17"],
  );
  assert.deepEqual(
    trackLessons([lesson(), fresh, waiting], third.seen, at(12, 1, 23), link)
      .post,
    [],
  );
  // The time the phone first had it stays, for its reminders.
  const [withTime] = withSeen(
    [lesson({ sessionId: "s17", seenAt: null })],
    third.seen,
  );
  assert.equal(withTime.seenAt, at(12, 1, 21).toISOString());
});

test("the arrival line names what came", () => {
  assert.equal(
    arrivedBody(lesson({ hasReview: false, teacher: null, clips: 1 })),
    "Study sheet and 1 clip from class",
  );
  assert.equal(
    arrivedBody(lesson({ hasReview: false, clips: 0 })),
    "Study sheet",
  );
});

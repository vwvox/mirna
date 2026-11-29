// Review reminders: set again after each sync, when the app opens and after
// a review, from what is on the phone. Android posts them from alarms, so
// nothing polls the Mac in the meantime (see the battery rules in sender.ts).
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as Linking from "expo-linking";
import { PermissionsAndroid, Platform } from "react-native";

import { execute } from "@/db";
import { logDiagnostic } from "@/lib/diagnostics";
import { clipUri } from "@/mac-link/lessons";
import { loadReviewOutbox } from "@/mac-link/schedule";

import {
  canPostNotifications,
  postNow,
  scheduleReminders,
} from "../../modules/review-reminders";
import { parseMacLesson, parseSettings } from "./lesson-model";
import {
  parseCourseSchedule,
  planReminders,
  type ReminderLesson,
  type SeenLesson,
  trackLessons,
  withSeen,
} from "./reminders-model";
import { parseReviewPlanDocument, piecesFor } from "./review-plan";
import { parseSheetDocument } from "./sheet";

const SEEN_KEY = "mirna.lessons.seen";
const ASKED_KEY = "mirna.reminders.permission_asked";

const LESSONS_SQL = `
SELECT session.id AS session_id, session.created_at, session.title,
  json_extract(session.metadata_json, '$.lesson') AS settings,
  json_extract(session.metadata_json, '$.mac_lesson') AS mac_lesson,
  (SELECT body FROM session_documents
    WHERE id = session.id || ':lesson_sheet' AND deleted_at IS NULL) AS sheet,
  (SELECT body FROM session_documents
    WHERE id = session.id || ':lesson_review' AND deleted_at IS NULL) AS review
FROM sessions AS session
WHERE session.deleted_at IS NULL AND session.kind = 'lesson'
  AND json_extract(session.metadata_json, '$.mac_lesson') IS NOT NULL
ORDER BY session.created_at DESC
LIMIT 30
`;

type LessonRow = {
  session_id: string;
  created_at: string;
  title: string | null;
  settings: string | null;
  mac_lesson: string | null;
  sheet: string | null;
  review: string | null;
};

/** `review/<id>?length=5` with this build's scheme (mirna://, mirna-dev://). */
function link(path: string): string {
  const [route, query] = path.split("?");
  return Linking.createURL(route ?? "") + (query ? `?${query}` : "");
}

async function loadLessons(): Promise<ReminderLesson[]> {
  const [rows, outbox] = await Promise.all([
    execute<LessonRow>(LESSONS_SQL, []),
    loadReviewOutbox(),
  ]);
  const reviewedHere = new Set(outbox.map((entry) => entry.session_id));
  const lessons: ReminderLesson[] = [];
  for (const row of rows) {
    const mac = parseMacLesson(row.mac_lesson);
    if (!mac) continue;
    const settings = parseSettings(row.settings);
    const review = parseReviewPlanDocument(row.review);
    const sheet = parseSheetDocument(row.sheet);
    const walk = review?.phone?.walk ?? null;
    const subject = settings?.subject ?? "language";
    lessons.push({
      sessionId: row.session_id,
      createdAt: row.created_at,
      title: row.title ?? "",
      number: mac.number,
      course: mac.course,
      teacher:
        typeof settings?.teacher === "string"
          ? settings.teacher.trim() || null
          : null,
      subject:
        subject === "topic" || subject === "maths" ? subject : "language",
      schedule: parseCourseSchedule(settings?.courseSchedule),
      due: review?.phone?.due ?? null,
      hasReview: Boolean(review && piecesFor(review.plan, 5).length > 0),
      hasWalk: Boolean(walk && clipUri(row.session_id, walk.clipId)),
      reviewed: mac.reviews.length > 0 || reviewedHere.has(row.session_id),
      seenAt: null,
      hasSheet: sheet !== null,
      clips: mac.clips.filter((clip) => !clip.id.startsWith("walk-")).length,
      openQuestions: sheet?.sheet.openQuestions ?? [],
      slips: sheet?.sheet.corrections.length ?? 0,
    });
  }
  return lessons;
}

async function loadSeen(): Promise<SeenLesson[] | null> {
  try {
    const stored = await AsyncStorage.getItem(SEEN_KEY);
    return stored ? (JSON.parse(stored) as SeenLesson[]) : null;
  } catch {
    return null;
  }
}

function setReminders(lessons: ReminderLesson[], seen: SeenLesson[] | null) {
  const now = new Date();
  const { reminders, keepGroups } = planReminders(
    withSeen(lessons, seen),
    now,
    link,
  );
  const set = scheduleReminders(reminders, keepGroups);
  return { set, next: reminders[0]?.atMs ?? null };
}

/**
 * After a sync: says which lessons just came from the Mac, then sets the
 * reminders again for what is on the phone now.
 */
export async function afterLessonSync() {
  if (Platform.OS !== "android") return;
  try {
    const lessons = await loadLessons();
    const tracked = trackLessons(lessons, await loadSeen(), new Date(), link);
    await AsyncStorage.setItem(SEEN_KEY, JSON.stringify(tracked.seen));
    for (const reminder of tracked.post) postNow(reminder);
    const { set, next } = setReminders(lessons, tracked.seen);
    logDiagnostic("lesson_reminders_set", {
      set,
      next_in_min: next ? Math.round((next - Date.now()) / 60_000) : null,
      arrived: tracked.post.length,
      allowed: canPostNotifications(),
    });
  } catch (error) {
    console.warn("[reminders] not set", error);
  }
}

/** Sets the reminders again without the Mac: on opening, after a review. */
export async function refreshReminders() {
  if (Platform.OS !== "android") return;
  try {
    setReminders(await loadLessons(), await loadSeen());
  } catch (error) {
    console.warn("[reminders] not set", error);
  }
}

/**
 * Asks once for leave to post notifications, from a lesson whose course has
 * reminders, so they can show. Android asks at most twice anyway.
 */
export async function askForReminderPermission() {
  if (Platform.OS !== "android" || Number(Platform.Version) < 33) return;
  if (canPostNotifications()) return;
  try {
    if (await AsyncStorage.getItem(ASKED_KEY)) return;
    await AsyncStorage.setItem(ASKED_KEY, "1");
    const result = await PermissionsAndroid.request(
      PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS,
    );
    logDiagnostic("lesson_reminders_permission", { result });
  } catch (error) {
    console.warn("[reminders] could not ask for notifications", error);
  }
}

import { openNewLessonDialog } from "./components/new-lesson-dialog";
import { loadCourseLessons, loadCourseSettings, markSessionAsLesson } from "./queries";
import { classOnNow, loadSchedules } from "./schedule";
import { defaultLessonTitle } from "./title";

import { liveQueryClient } from "~/db";
import { createSession } from "~/session/queries";
import { listenerStore } from "~/store/zustand/listener/instance";
import { useTabs } from "~/store/zustand/tabs";

export const LESSON_CLASS_KEY = "lesson-class:";

export function lessonClassKey(folderPath: string): string {
  return `${LESSON_CLASS_KEY}${encodeURIComponent(folderPath)}:${Date.now()}`;
}

export function folderFromLessonClassKey(key: string | null | undefined): string | null {
  if (!key?.startsWith(LESSON_CLASS_KEY)) return null;
  const rest = key.slice(LESSON_CLASS_KEY.length);
  const end = rest.lastIndexOf(":");
  try {
    return decodeURIComponent(end > 0 ? rest.slice(0, end) : rest);
  } catch {
    return null;
  }
}

/** The person the course's lessons are most often with, for "with Lǎoshī Chen". */
export async function loadCourseTeacher(folderPath: string): Promise<string | null> {
  const rows = await liveQueryClient.execute<{ name: string }>(
    `SELECT h.name AS name
     FROM sessions s
     JOIN session_participants p ON p.session_id = s.id AND p.deleted_at IS NULL
     JOIN humans h ON h.id = p.human_id AND h.deleted_at IS NULL
     WHERE s.folder_path = ? AND s.kind = 'lesson' AND s.deleted_at IS NULL
       AND h.id != s.owner_user_id AND trim(h.name) != ''
     GROUP BY h.id ORDER BY COUNT(*) DESC LIMIT 1`,
    [folderPath],
  );
  return rows[0]?.name ?? null;
}

export type ClassPrompt = {
  folderPath: string;
  courseName: string;
  number: number;
  teacher: string | null;
  whenClassStarts: "ask" | "record" | "nothing";
};

/** The class on now, if one of the courses meets at this time. */
export async function classPromptNow(now = new Date()): Promise<ClassPrompt | null> {
  const match = classOnNow(now, await loadSchedules());
  if (!match) return null;
  const [lessons, teacher] = await Promise.all([
    loadCourseLessons(match.folderPath),
    loadCourseTeacher(match.folderPath),
  ]);
  return {
    folderPath: match.folderPath,
    courseName: match.folderPath.split("/").pop() || match.folderPath,
    number: lessons.length + 1,
    teacher,
    whenClassStarts: match.schedule.whenClassStarts,
  };
}

/**
 * Starts the next lesson of a course and records it, filed in the course
 * with its usual settings. Stops when the call app lets go of the mic.
 */
export async function startCourseLesson(folderPath: string, triggerAppIds: string[] | null) {
  const settings = await loadCourseSettings(folderPath);
  if (!settings) {
    // A course without a lesson yet: ask what kind of class it is first.
    openNewLessonDialog(folderPath);
    return;
  }
  const lessons = await loadCourseLessons(folderPath);
  const sessionId = await createSession(defaultLessonTitle(lessons.length + 1), undefined, {
    folder_id: folderPath,
  });
  await markSessionAsLesson(sessionId, settings);
  if (triggerAppIds && triggerAppIds.length > 0) {
    listenerStore.getState().setTriggerAppIds(triggerAppIds);
  }
  useTabs.getState().openNew({
    type: "sessions",
    id: sessionId,
    state: { view: null, autoStart: true, scheduledAutoStart: null },
  });
}

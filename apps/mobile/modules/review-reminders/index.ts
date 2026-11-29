import { NativeModule, requireOptionalNativeModule } from "expo";

import type { Reminder } from "../../src/lesson/reminders-model";

declare class MirnaReviewRemindersModule extends NativeModule {
  scheduleReminders(json: string, keepGroups: string[]): number;
  postNow(json: string): void;
  canPostNotifications(): boolean;
}

const native = requireOptionalNativeModule<MirnaReviewRemindersModule>(
  "MirnaReviewReminders",
);

/**
 * Sets these reminders for Android to post at their times, replacing every
 * one set before (one put off till tomorrow stays while its group is in
 * `keepGroups`). Returns how many are set; 0 where there's no module.
 */
export function scheduleReminders(
  reminders: Reminder[],
  keepGroups: string[],
): number {
  try {
    return (
      native?.scheduleReminders(JSON.stringify(reminders), keepGroups) ?? 0
    );
  } catch (error) {
    console.warn("[reminders] could not set reminders", error);
    return 0;
  }
}

/** Posts a notification now. */
export function postNow(reminder: Reminder) {
  try {
    native?.postNow(JSON.stringify(reminder));
  } catch (error) {
    console.warn("[reminders] could not post", error);
  }
}

/** Whether Android lets Mirna post notifications. */
export function canPostNotifications(): boolean {
  try {
    return native?.canPostNotifications() ?? false;
  } catch {
    return false;
  }
}

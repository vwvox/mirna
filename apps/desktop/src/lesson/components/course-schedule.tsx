import { Trans, useLingui } from "@lingui/react/macro";

import { X } from "@anlg/ui/components/icons";

import {
  type ClassTime,
  clockText,
  type CourseSchedule,
  DEFAULT_SCHEDULE,
  parseClockText,
  parseSchedules,
  type WhenClassStarts,
} from "../schedule";

import { useConfigValue } from "~/shared/config";
import { useSetSettingValues } from "~/settings/queries";

export function useCourseSchedule(folderPath: string) {
  const stored = useConfigValue("course_schedules") as string | undefined;
  const all = parseSchedules(stored);
  const setSettings = useSetSettingValues();
  const schedule = all[folderPath] ?? DEFAULT_SCHEDULE;
  const save = (next: CourseSchedule) =>
    setSettings({ course_schedules: JSON.stringify({ ...all, [folderPath]: next }) });
  return { schedule, save };
}

/** Class times and reminders for one course: Course settings › Class times. */
export function CourseScheduleSection({ folderPath }: { folderPath: string }) {
  const { t, i18n } = useLingui();
  const { schedule, save } = useCourseSchedule(folderPath);
  const weekdays = [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({
    weekday,
    // 5 January 2026 was a Monday.
    label: new Date(2026, 0, 4 + weekday).toLocaleDateString(i18n.locale, { weekday: "long" }),
  }));

  const updateTime = (index: number, change: Partial<ClassTime>) =>
    save({
      ...schedule,
      classTimes: schedule.classTimes.map((time, i) => (i === index ? { ...time, ...change } : time)),
    });

  const box = "bg-card border-border flex flex-col gap-2.5 rounded-[14px] border px-4 py-3.5";
  const heading = "text-muted-foreground text-xs font-semibold tracking-[0.06em] uppercase";

  return (
    <section className="flex flex-col gap-3.5" aria-labelledby="class-times-h">
      <h3 id="class-times-h" className="font-brand text-[22px] font-medium">
        <Trans>Class times</Trans>
      </h3>
      <div className={box}>
        <h4 className={heading}>
          <Trans>When the class meets</Trans>
        </h4>
        {schedule.classTimes.map((time, index) => (
          <div key={index} className="bg-muted flex flex-wrap items-center gap-2 rounded-[10px] px-3 py-1.5 text-sm">
            <select
              aria-label={t`Day`}
              value={time.weekday}
              onChange={(event) => updateTime(index, { weekday: Number(event.target.value) })}
              className="bg-transparent font-medium"
            >
              {weekdays.map((day) => (
                <option key={day.weekday} value={day.weekday}>
                  {day.label}
                </option>
              ))}
            </select>
            <input
              type="time"
              aria-label={t`Starts at`}
              value={clockText(time.minutes)}
              onChange={(event) => {
                const minutes = parseClockText(event.target.value);
                if (minutes != null) updateTime(index, { minutes });
              }}
              className="ml-auto bg-transparent font-mono text-[13px]"
            />
            <label className="text-muted-foreground flex items-center gap-1 font-mono text-[13px]">
              <input
                type="number"
                min={10}
                max={240}
                step={5}
                aria-label={t`Minutes long`}
                value={time.durationMinutes}
                onChange={(event) => updateTime(index, { durationMinutes: Number(event.target.value) || 50 })}
                className="w-12 bg-transparent text-right"
              />
              <Trans>min</Trans>
            </label>
            <button
              type="button"
              aria-label={t`Remove this time`}
              onClick={() =>
                save({ ...schedule, classTimes: schedule.classTimes.filter((_, i) => i !== index) })
              }
              className="text-muted-foreground hover:text-foreground flex size-7 items-center justify-center"
            >
              <X size={14} />
            </button>
          </div>
        ))}
        <button
          type="button"
          onClick={() =>
            save({
              ...schedule,
              classTimes: [
                ...schedule.classTimes,
                schedule.classTimes[schedule.classTimes.length - 1] ?? {
                  weekday: 2,
                  minutes: 19 * 60,
                  durationMinutes: 50,
                },
              ],
            })
          }
          className="text-mirna-serra min-h-7 self-start text-[13px] font-semibold"
        >
          <Trans>+ Add a time</Trans>
        </button>
      </div>

      <div className={box}>
        <h4 className={heading}>
          <Trans>When the class starts</Trans>
        </h4>
        {(
          [
            ["ask", t`Ask me`, t`A call within 15 minutes of class time gets the prompt`],
            ["record", t`Record it on its own`, t`The first time, Mirna still shows the consent reminder`],
            ["nothing", t`Do nothing`, null],
          ] as [WhenClassStarts, string, string | null][]
        ).map(([value, label, hint]) => (
          <label key={value} className="flex items-start gap-2.5 text-sm leading-[1.4]">
            <input
              type="radio"
              name={`class-start-${folderPath}`}
              checked={schedule.whenClassStarts === value}
              onChange={() => save({ ...schedule, whenClassStarts: value })}
              className="accent-mirna-serra mt-0.5 size-[18px]"
            />
            <span>
              {label}
              {hint ? <small className="text-muted-foreground block text-xs">{hint}</small> : null}
            </span>
          </label>
        ))}
      </div>

      <div className={box}>
        <h4 className={heading}>
          <Trans>After class</Trans>
        </h4>
        <label className="flex items-start gap-2.5 text-sm leading-[1.4]">
          <input
            type="checkbox"
            checked={schedule.reviewReminder.enabled}
            onChange={(event) =>
              save({ ...schedule, reviewReminder: { ...schedule.reviewReminder, enabled: event.target.checked } })
            }
            className="accent-mirna-serra mt-0.5 size-[18px]"
          />
          <span>
            <Trans>Remind me to review on my phone</Trans>
            <small className="text-muted-foreground flex flex-wrap items-center gap-1 text-xs">
              <Trans>At</Trans>
              <input
                type="time"
                aria-label={t`Reminder time`}
                value={clockText(schedule.reviewReminder.atMinutes)}
                onChange={(event) => {
                  const minutes = parseClockText(event.target.value);
                  if (minutes != null) {
                    save({ ...schedule, reviewReminder: { ...schedule.reviewReminder, atMinutes: minutes } });
                  }
                }}
                className="bg-transparent font-mono"
              />
              <Trans>then again in</Trans>
              <input
                type="number"
                min={1}
                max={7}
                aria-label={t`Days until the second reminder`}
                value={schedule.reviewReminder.againAfterDays}
                onChange={(event) =>
                  save({
                    ...schedule,
                    reviewReminder: {
                      ...schedule.reviewReminder,
                      againAfterDays: Math.min(7, Math.max(1, Number(event.target.value) || 2)),
                    },
                  })
                }
                className="w-8 bg-transparent text-right font-mono"
              />
              <Trans>days</Trans>
            </small>
          </span>
        </label>
        <label className="flex items-start gap-2.5 text-sm leading-[1.4]">
          <input
            type="checkbox"
            checked={schedule.warmup.enabled}
            onChange={(event) =>
              save({ ...schedule, warmup: { ...schedule.warmup, enabled: event.target.checked } })
            }
            className="accent-mirna-serra mt-0.5 size-[18px]"
          />
          <Trans>Warm-up an hour before the next class</Trans>
        </label>
      </div>
      <p className="text-muted-foreground text-xs">
        <Trans>Class times live in the course, so no calendar is needed.</Trans>
      </p>
    </section>
  );
}

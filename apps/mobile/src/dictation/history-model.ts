/** How many dictations the phone keeps (Recent.KEEP on the native side). */
export const RECENT_LIMIT = 25;

export const RECENT_QUERY_KEY = ["dictation-recent"];

type Dictated = {
  at: number;
  app: string;
  delivery: string;
};

const DAY_MS = 24 * 60 * 60 * 1000;

function startOfDay(date: Date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

/** "Today 14:05 · WhatsApp", "Yesterday 09:12 · Gmail · copied, not typed", "28 Nov 18:30". */
export function dictationMeta(item: Dictated, now: Date): string {
  const when = new Date(item.at);
  const time = when.toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
  const days = Math.round((startOfDay(now) - startOfDay(when)) / DAY_MS);
  const day =
    days === 0
      ? "Today"
      : days === 1
        ? "Yesterday"
        : when.toLocaleDateString([], { day: "numeric", month: "short" });
  return [
    `${day} ${time}`,
    item.app || null,
    item.delivery === "copied" ? "copied, not typed" : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

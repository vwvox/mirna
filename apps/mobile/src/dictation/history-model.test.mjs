import assert from "node:assert/strict";
import { test } from "node:test";

import { dictationMeta } from "./history-model.ts";

// 1 December 2026, 17:30 local time.
const now = new Date(2026, 11, 1, 17, 30);
const time = (date) =>
  date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

test("says today, yesterday or the date, then the app", () => {
  const today = new Date(2026, 11, 1, 9, 5);
  const yesterday = new Date(2026, 10, 30, 23, 50);
  const earlier = new Date(2026, 10, 28, 12, 0);
  assert.equal(
    dictationMeta({ at: today.getTime(), app: "WhatsApp", delivery: "typed" }, now),
    `Today ${time(today)} · WhatsApp`,
  );
  assert.equal(
    dictationMeta({ at: yesterday.getTime(), app: "Gmail", delivery: "pasted" }, now),
    `Yesterday ${time(yesterday)} · Gmail`,
  );
  assert.match(
    dictationMeta({ at: earlier.getTime(), app: "", delivery: "typed" }, now),
    /^28 Nov|^Nov 28/,
  );
});

test("says when the words were only copied", () => {
  const today = new Date(2026, 11, 1, 17, 0);
  assert.equal(
    dictationMeta({ at: today.getTime(), app: "Notes", delivery: "copied" }, now),
    `Today ${time(today)} · Notes · copied, not typed`,
  );
});

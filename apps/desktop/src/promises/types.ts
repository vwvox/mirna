/** Someone in a promise: the person who made it, or one it was made to. */
export type PromisePerson = {
  name: string;
  humanId: string | null;
  isYou: boolean;
};

export type PromiseStatus = "open" | "done" | "dismissed";

/** A promise picked out of a conversation, with the moment it was said. */
export type PromiseItem = {
  id: string;
  /** What will be done, as a short task: "Send Marta the guest list". */
  what: string;
  by: PromisePerson;
  to: PromisePerson[];
  /** The words as they were said. */
  quote: string;
  /** The deadline in the words used ("by Friday"), if any. */
  dueText: string | null;
  /** That deadline as a date (YYYY-MM-DD), if it could be worked out. */
  dueDate: string | null;
  /** Where it was said in the note's recording. */
  atMs: number;
  endMs: number;
  /** False when it may only have been an idea; shown as a suggestion. */
  sure: boolean;
  /** A suggestion the person chose to keep. */
  kept: boolean;
  status: PromiseStatus;
  doneAt: string | null;
  /** The Apple Reminders item it was copied to. */
  reminderId: string | null;
};

export type PromisesDocument = {
  version: 1;
  items: PromiseItem[];
  generatedAt: string;
  model: string;
};

function isPerson(raw: unknown): raw is PromisePerson {
  const value = raw as PromisePerson;
  return Boolean(value) && typeof value.name === "string" && typeof value.isYou === "boolean";
}

export function parsePromisesDocument(raw: unknown): PromisesDocument | null {
  const value = raw as Partial<PromisesDocument> | null;
  if (!value || value.version !== 1 || !Array.isArray(value.items)) return null;
  const items = value.items.filter(
    (item): item is PromiseItem =>
      Boolean(item) &&
      typeof item.id === "string" &&
      typeof item.what === "string" &&
      isPerson(item.by) &&
      Array.isArray(item.to) &&
      typeof item.atMs === "number",
  );
  return {
    version: 1,
    items: items.map((item) => ({
      ...item,
      to: item.to.filter(isPerson),
      dueText: item.dueText ?? null,
      dueDate: item.dueDate ?? null,
      kept: Boolean(item.kept),
      sure: item.sure !== false,
      status: item.status ?? "open",
      doneAt: item.doneAt ?? null,
      reminderId: item.reminderId ?? null,
      endMs: typeof item.endMs === "number" ? item.endMs : item.atMs + 6_000,
    })),
    generatedAt: value.generatedAt ?? "",
    model: value.model ?? "",
  };
}

/** Shown in the list: sure ones, and suggestions the person kept. */
export function isListed(item: PromiseItem): boolean {
  return item.status !== "dismissed" && (item.sure || item.kept);
}

export function isSuggestion(item: PromiseItem): boolean {
  return item.status === "open" && !item.sure && !item.kept;
}

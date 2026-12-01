import { beforeEach, describe, expect, it, vi } from "vitest";

import type { PhoneDictionary } from "@anlg/plugin-phone-link";

const mocks = vi.hoisted(() => ({
  syncDictionary: vi.fn(),
  stored: {
    values: {} as Record<string, unknown>,
    hasValues: new Set<string>(),
  },
  written: [] as unknown[],
}));

vi.mock("@anlg/plugin-phone-link", () => ({
  commands: { syncDictionary: mocks.syncDictionary },
}));
vi.mock("~/settings/queries", () => ({
  useStoredSettingValues: vi.fn(),
  updateSettingValuesWith: async (
    decide: (stored: typeof mocks.stored) => Promise<unknown>,
  ) => {
    const values = await decide(mocks.stored);
    if (values) mocks.written.push(values);
  },
}));

import { dictionaryChanges, syncPhoneDictionary } from "./dictionary";

function store(terms: string[], replacements: { from: string; to: string }[]) {
  mocks.stored = {
    values: {
      personalization_dictionary_terms: JSON.stringify(terms),
      personalization_dictionary_replacements: JSON.stringify(replacements),
    },
    hasValues: new Set([
      "personalization_dictionary_terms",
      "personalization_dictionary_replacements",
    ]),
  };
}

describe("syncPhoneDictionary", () => {
  beforeEach(() => {
    mocks.syncDictionary.mockReset();
    mocks.written = [];
  });

  it("publishes this Mac's dictionary and writes nothing when no phone changed it", async () => {
    store(
      ["Werneck", "werneck", "PostHog"],
      [{ from: "my email", to: "v@x.io" }],
    );
    mocks.syncDictionary.mockResolvedValue({ status: "ok", data: null });

    await syncPhoneDictionary();

    expect(mocks.syncDictionary).toHaveBeenCalledWith({
      terms: ["Werneck", "PostHog"],
      replacements: [{ from: "my email", to: "v@x.io" }],
    });
    expect(mocks.written).toEqual([]);
  });

  it("keeps what phones changed", async () => {
    store(["Werneck"], [{ from: "my email", to: "v@x.io" }]);
    mocks.syncDictionary.mockResolvedValue({
      status: "ok",
      data: {
        terms: ["Werneck", "Vini"],
        replacements: [{ from: "my email", to: "v@x.io" }],
      } satisfies PhoneDictionary,
    });

    await syncPhoneDictionary();

    expect(mocks.written).toEqual([
      { personalization_dictionary_terms: JSON.stringify(["Werneck", "Vini"]) },
    ]);
  });

  it("fails without writing when the phone link can't be reached", async () => {
    store([], []);
    mocks.syncDictionary.mockResolvedValue({
      status: "error",
      error: "phone link unavailable",
    });

    await expect(syncPhoneDictionary()).rejects.toThrow(
      "phone link unavailable",
    );
    expect(mocks.written).toEqual([]);
  });
});

describe("dictionaryChanges", () => {
  it("writes only the parts that changed", () => {
    const mine = {
      terms: ["Werneck"],
      replacements: [{ from: "my email", to: "v@x.io" }],
    };
    expect(dictionaryChanges(mine, mine)).toBeNull();
    expect(
      dictionaryChanges(mine, { terms: ["Werneck"], replacements: [] }),
    ).toEqual({ personalization_dictionary_replacements: "[]" });
  });
});

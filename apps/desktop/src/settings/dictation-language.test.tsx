import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  config: {} as Record<string, string>,
  set: vi.fn(),
  supported: true,
  checked: [] as unknown[][],
}));

vi.mock("@lingui/react/macro", () => ({
  Trans: ({ children }: { children: React.ReactNode }) => children,
  useLingui: () => ({
    i18n: { locale: "en" },
    t: (strings: TemplateStringsArray, ...values: unknown[]) =>
      strings.reduce((text, part, i) => text + part + (values[i] ?? ""), ""),
  }),
}));
vi.mock("~/shared/config", () => ({
  useConfigValues: (keys: readonly string[]) =>
    Object.fromEntries(keys.map((key) => [key, mocks.config[key] ?? ""])),
}));
vi.mock("~/settings/queries", () => ({
  useSetSettingValue: () => mocks.set,
}));
vi.mock("~/stt/capabilities", () => ({
  isSupportedLanguagesBatch: async (...args: unknown[]) => {
    mocks.checked.push(args);
    return mocks.supported;
  },
}));
vi.mock("~/stt/useRunBatch", () => ({
  getBatchProvider: () => "soniqo",
}));
vi.mock("~/settings/general/searchable-select", () => ({
  SearchableSelect: ({
    value,
    onChange,
    options,
  }: {
    value: string;
    onChange: (value: string) => void;
    options: { value: string; label: string }[];
  }) => (
    <select
      aria-label="Dictation language"
      value={value}
      onChange={(event) => onChange(event.target.value)}
    >
      {options.map((option) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  ),
}));

import { DictationLanguage } from "./dictation-language";

function setup() {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <DictationLanguage />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  mocks.config = {
    ai_language: "en-IE",
    dictation_language: "",
    current_stt_provider: "anarlog",
    current_stt_model: "soniqo-parakeet-batch",
  };
  mocks.set.mockReset();
  mocks.supported = true;
  mocks.checked = [];
});
afterEach(cleanup);

describe("dictation language", () => {
  it("starts on the main language and saves the one picked", () => {
    setup();
    const select = screen.getByRole<HTMLSelectElement>("combobox", {
      name: "Dictation language",
    });
    expect(select.value).toBe("__main__");
    expect(select.selectedOptions[0]!.textContent).toBe("English");
    expect(
      [...select.options].filter((option) => option.textContent === "English"),
    ).toHaveLength(1);

    fireEvent.change(select, { target: { value: "pt" } });
    expect(mocks.set).toHaveBeenLastCalledWith("pt");
    fireEvent.change(select, { target: { value: "__main__" } });
    expect(mocks.set).toHaveBeenLastCalledWith("");
  });

  it("warns when the dictation speech model can't transcribe the language", async () => {
    mocks.config = {
      ...mocks.config,
      dictation_language: "zh",
      dictation_stt_provider: "anarlog",
      dictation_stt_model: "soniqo-parakeet-batch",
    };
    mocks.supported = false;
    setup();

    expect((await screen.findByRole("alert")).textContent).toContain(
      "can't transcribe Chinese",
    );
    expect(mocks.checked).toEqual([
      ["soniqo", "soniqo-parakeet-batch", ["zh"]],
    ]);
  });
});

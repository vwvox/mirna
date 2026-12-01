import assert from "node:assert/strict";
import { test } from "node:test";

import { providersFor } from "../settings/providers-model.ts";
import {
  DEFAULT_DICTATION,
  DICTATION_POLISH_PROVIDERS,
  DICTATION_SPEECH_PROVIDERS,
  defaultDictationModel,
  nativeDictationConfig,
  parseDictationChoices,
} from "./model.ts";

test("nothing stored gives the defaults: bubble on, polish on, no providers yet", () => {
  assert.deepEqual(parseDictationChoices(null), DEFAULT_DICTATION);
  assert.deepEqual(parseDictationChoices("not json"), DEFAULT_DICTATION);
});

test("stored choices keep only sensible values", () => {
  const parsed = parseDictationChoices(
    JSON.stringify({
      bubble: false,
      language: "pt-BR",
      cleanup: "yes",
      styles: { personal: "veryCasual", work: "shouty" },
      speech: { provider: "groq", model: "whisper-large-v3-turbo" },
      polish: { provider: "chatgpt", model: "gpt-5" },
    }),
  );
  assert.equal(parsed.bubble, false);
  assert.equal(parsed.language, "pt-BR");
  assert.equal(parsed.cleanup, true, "a non-boolean keeps the default");
  assert.equal(parsed.styles.personal, "veryCasual");
  assert.equal(parsed.styles.work, "formal");
  assert.deepEqual(parsed.speech, {
    provider: "groq",
    model: "whisper-large-v3-turbo",
  });
  assert.equal(parsed.polish, null, "subscriptions can't polish on the phone");
});

test("every dictation provider is one Mirna already knows how to store", () => {
  const stt = new Set(providersFor("stt").map((entry) => entry.id));
  const llm = new Set(providersFor("llm").map((entry) => entry.id));
  for (const id of DICTATION_SPEECH_PROVIDERS) assert.ok(stt.has(id), id);
  for (const id of DICTATION_POLISH_PROVIDERS) assert.ok(llm.has(id), id);
});

test("speech providers start on a fast batch model", () => {
  for (const id of DICTATION_SPEECH_PROVIDERS)
    assert.ok(defaultDictationModel("speech", id), id);
  assert.equal(defaultDictationModel("polish", "deepseek"), "deepseek-flash");
});

test("the service gets the main language unless dictation has its own", () => {
  const base = {
    mainLanguage: "en-IE",
    terms: ["Mirna"],
    replacements: [],
    settingsUrl: "mirna://settings/dictation",
    historyUrl: "mirna://dictations",
    speech: null,
    polish: null,
  };
  assert.equal(
    nativeDictationConfig({ ...base, choices: DEFAULT_DICTATION }).language,
    "en-IE",
  );
  assert.equal(
    nativeDictationConfig({
      ...base,
      choices: { ...DEFAULT_DICTATION, language: "pt" },
    }).language,
    "pt",
  );
});

test("a provider without a key or model isn't handed to the service", () => {
  const endpoint = {
    provider: "groq",
    baseUrl: "https://api.groq.com/openai/v1",
    model: "whisper-large-v3-turbo",
    apiKey: "test-key",
  };
  const config = (speech) =>
    nativeDictationConfig({
      choices: DEFAULT_DICTATION,
      mainLanguage: "en",
      terms: [],
      replacements: [],
      settingsUrl: "",
      historyUrl: "",
      speech,
      polish: null,
    }).speech;
  assert.deepEqual(config(endpoint), endpoint);
  assert.equal(config({ ...endpoint, apiKey: "" }), null);
  assert.equal(config({ ...endpoint, model: "" }), null);
  assert.equal(config(null), null);
});

test("the service gets the dictionary's terms and replacements", () => {
  const config = nativeDictationConfig({
    choices: DEFAULT_DICTATION,
    mainLanguage: "en",
    terms: ["Werneck", "Vini"],
    replacements: [{ from: "my email", to: "vini@example.com" }],
    settingsUrl: "",
    historyUrl: "",
    speech: null,
    polish: null,
  });
  assert.deepEqual(config.terms, ["Werneck", "Vini"]);
  assert.deepEqual(config.replacements, [
    { from: "my email", to: "vini@example.com" },
  ]);
});

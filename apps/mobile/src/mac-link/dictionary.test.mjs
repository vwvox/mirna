import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { after, beforeEach, test } from "node:test";

const state = {
  preferences: {},
  storage: new Map(),
};
globalThis.dictionaryTest = state;
const root = new URL("../", import.meta.url);
const stubs = {
  "@/settings/preferences": `const state = globalThis.dictionaryTest;
    export async function readPreferences() { return { ...state.preferences }; }
    export async function setPreference(key, value) {
      state.preferences = { ...state.preferences, [key]: value };
    }`,
  "@react-native-async-storage/async-storage": `const { storage } = globalThis.dictionaryTest;
    export default {
      async getItem(key) { return storage.has(key) ? storage.get(key) : null; },
      async setItem(key, value) { storage.set(key, value); },
      async removeItem(key) { storage.delete(key); },
    };`,
};
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (stubs[specifier])
      return {
        url: `data:text/javascript,${encodeURIComponent(stubs[specifier])}`,
        shortCircuit: true,
      };
    if (specifier.startsWith("@/"))
      return {
        url: new URL(`${specifier.slice(2)}.ts`, root).href,
        shortCircuit: true,
      };
    if (/^\.\.?\//.test(specifier) && !/\.[a-z]+$/.test(specifier))
      return {
        url: new URL(`${specifier}.ts`, context.parentURL).href,
        shortCircuit: true,
      };
    return next(specifier, context);
  },
});
after(() => hooks.deregister());

const { dictionaryToSend, keepMergedDictionary } =
  await import("./dictionary.ts");

function phoneHas(terms, replacements = []) {
  state.preferences = {
    personalization_dictionary_terms: terms,
    personalization_dictionary_replacements: replacements,
  };
}

beforeEach(() => {
  state.storage.clear();
  phoneHas([]);
});

test("the first sync sends no base, and keeps the merged Dictionary as the next base", async () => {
  phoneHas(["Vini"]);
  const sent = await dictionaryToSend("mac-1");
  assert.deepEqual(sent, {
    current: { terms: ["Vini"], replacements: [] },
    base: null,
  });

  const merged = {
    terms: ["Werneck", "Vini"],
    replacements: [{ from: "my email", to: "vini@example.com" }],
  };
  assert.equal(await keepMergedDictionary("mac-1", sent, merged), true);
  assert.deepEqual(state.preferences, {
    personalization_dictionary_terms: ["Werneck", "Vini"],
    personalization_dictionary_replacements: [
      { from: "my email", to: "vini@example.com" },
    ],
  });
  assert.deepEqual(await dictionaryToSend("mac-1"), {
    current: merged,
    base: merged,
  });
  // Another Mac never sees this one's base: its first sync merges everything.
  assert.equal((await dictionaryToSend("mac-2")).base, null);
});

test("an edit made while the phone was asking is kept for the next sync", async () => {
  phoneHas(["Vini"]);
  const sent = await dictionaryToSend("mac-1");
  phoneHas(["Vini", "Glór"]);

  const merged = { terms: ["Werneck", "Vini"], replacements: [] };
  assert.equal(await keepMergedDictionary("mac-1", sent, merged), false);
  assert.deepEqual(state.preferences.personalization_dictionary_terms, [
    "Vini",
    "Glór",
  ]);
  assert.equal((await dictionaryToSend("mac-1")).base, null);
});

test("the base is what the phone can hold, so terms past its limit never count as removed", async () => {
  const sent = await dictionaryToSend("mac-1");
  const many = Array.from({ length: 120 }, (_, index) => `Term ${index}`);

  assert.equal(
    await keepMergedDictionary("mac-1", sent, {
      terms: many,
      replacements: [],
    }),
    true,
  );
  const held = state.preferences.personalization_dictionary_terms;
  assert.equal(held.length, 100);
  assert.deepEqual((await dictionaryToSend("mac-1")).base.terms, held);
});

test("an answer that changes nothing writes nothing but still records the base", async () => {
  phoneHas(["Werneck"]);
  const sent = await dictionaryToSend("mac-1");
  let writes = 0;
  const before = state.preferences;
  assert.equal(
    await keepMergedDictionary("mac-1", sent, {
      terms: ["Werneck"],
      replacements: [],
    }),
    false,
  );
  if (state.preferences !== before) writes += 1;
  assert.equal(writes, 0);
  assert.deepEqual((await dictionaryToSend("mac-1")).base, {
    terms: ["Werneck"],
    replacements: [],
  });
});

import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";

import { verifyProviderCredentials } from "@anlg/provider-validation";

import { installThrowIfAborted } from "./abort-signal.ts";

// The AbortController React Native installs on the phone.
const fromReactNative = createRequire(
  createRequire(import.meta.url).resolve("react-native/package.json"),
);
const phone = fromReactNative("abort-controller/dist/abort-controller");

test("a key the provider accepts is saved with React Native's AbortSignal", async () => {
  const native = {
    AbortController: globalThis.AbortController,
    AbortSignal: globalThis.AbortSignal,
  };
  globalThis.AbortController = phone.AbortController;
  globalThis.AbortSignal = phone.AbortSignal;
  try {
    installThrowIfAborted(phone.AbortSignal);
    await verifyProviderCredentials(
      {
        type: "stt",
        provider: "deepgram",
        baseUrl: "https://api.deepgram.com/v1",
        apiKey: "accepted-key",
      },
      async () =>
        new Response(JSON.stringify({ projects: [] }), { status: 200 }),
    );
  } finally {
    globalThis.AbortController = native.AbortController;
    globalThis.AbortSignal = native.AbortSignal;
  }
});

test("throwIfAborted throws only once the signal is aborted", () => {
  installThrowIfAborted(phone.AbortSignal);
  const controller = new phone.AbortController();
  controller.signal.throwIfAborted();
  controller.abort();
  assert.throws(
    () => controller.signal.throwIfAborted(),
    (error) => error.name === "AbortError",
  );
});

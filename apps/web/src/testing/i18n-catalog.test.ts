import { expect, spyOn, test } from "bun:test";

import {
  folioMessageLoaders,
  getMessageLocale,
  useI18nStore,
} from "@/i18n/i18n-store";

// The test preload starts every test from ready English once the store has
// loaded. These tests run in order and share the module state between them.
const gate = Promise.withResolvers();
let leftInFlight: Promise<void> | undefined;

test("a test leaves another locale ready and a load in flight", async () => {
  await useI18nStore.getState().loadMessages("cs");
  expect(getMessageLocale()).toBe("cs");

  const load = folioMessageLoaders.fr;
  const spy = spyOn(folioMessageLoaders, "fr").mockImplementation(async () => {
    await gate.promise;
    return await load();
  });
  try {
    leftInFlight = useI18nStore.getState().loadMessages("fr");
  } finally {
    spy.mockRestore();
  }
});

test("the next test starts from ready English, and the earlier load cannot land", async () => {
  expect(useI18nStore.getState().catalog).toMatchObject({
    status: "ready",
    lang: "en",
  });

  gate.resolve(undefined);
  await leftInFlight;

  expect(useI18nStore.getState().catalog).toMatchObject({
    status: "ready",
    lang: "en",
  });
  expect(getMessageLocale()).toBe("en");
});

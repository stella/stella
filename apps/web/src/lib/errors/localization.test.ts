import { expect, test } from "bun:test";

import en from "@/i18n/langs/en.json";
import { startFromShell } from "@/testing/i18n-catalog";

import { STATUS_ERROR_KEYS, translateError } from "./localization";

test("a core error message resolves before a locale is ready", () => {
  startFromShell();

  expect(translateError(STATUS_ERROR_KEYS.validation)).toBe(
    en.errors.api.validation,
  );
  expect(() => translateError("billing.addEntry")).toThrow(
    'Message "billing.addEntry" (domain "billing") is not loaded for locale "en".',
  );
});

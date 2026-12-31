import { describe, expect, test } from "bun:test";

import { resolveOutlookLocale } from "@/i18n/locale";

describe("resolveOutlookLocale", () => {
  test.each([
    { languages: ["en-US"], locale: "en" },
    { languages: ["cs-CZ", "de-DE"], locale: "cs" },
    { languages: ["pt-BR"], locale: "pt-BR" },
    { languages: ["ar-SA"], locale: "ar" },
    // A language stella does not ship leaves the choice to the next one.
    { languages: ["ja-JP", "sk-SK"], locale: "sk" },
    { languages: ["ja-JP"], locale: "en" },
    { languages: [], locale: "en" },
  ])("$languages reads $locale", ({ languages, locale }) => {
    expect(resolveOutlookLocale(languages)).toBe(locale);
  });
});

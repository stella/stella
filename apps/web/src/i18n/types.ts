import type { getCoreTranslator, getTranslator } from "@/i18n/translator";

export type TranslationKey = Parameters<ReturnType<typeof getTranslator>>[0];

/** A key of the `core` domain: it resolves before a locale has loaded. */
export type CoreTranslationKey = Parameters<
  ReturnType<typeof getCoreTranslator>
>[0];

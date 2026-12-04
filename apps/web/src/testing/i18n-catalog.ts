import { applyClientDocumentLocale, useI18nStore } from "@/i18n/i18n-store";
import type { LocaleMessages } from "@/i18n/i18n-store";
import { intlErrorHandlers } from "@/i18n/intl-errors";
import englishMessages from "@/i18n/langs/en.json";
import { createTranslators, setTranslators } from "@/i18n/translator";
import { defaultPresentationPrefs } from "@/lib/account/presentation-prefs/preferences";

/**
 * The non-React translators on one locale's whole catalog, for a test that
 * translates outside React in that locale.
 */
export const installReadyTranslators = (
  locale: string,
  messages: LocaleMessages,
): void => {
  setTranslators(
    createTranslators(
      { status: "ready", locale, messages },
      intlErrorHandlers(locale),
    ),
  );
};

/**
 * The store, the non-React translators and the formatter on the whole English
 * catalog with default presentation preferences, as the app is once its root
 * has loaded a locale. A load still in flight can no longer land. The test
 * preload applies it before each test.
 */
export const startFromReadyEnglish = (): void => {
  applyClientDocumentLocale({
    locale: "en",
    messages: englishMessages,
    prefs: defaultPresentationPrefs,
  });
};

/**
 * The store and the non-React translators on the shell, as the app is before
 * its root has loaded a locale: only the English `core` domain resolves.
 */
export const startFromShell = (): void => {
  useI18nStore.setState({ catalog: { status: "shell" } });
  setTranslators(
    createTranslators({ status: "shell" }, intlErrorHandlers("en")),
  );
};

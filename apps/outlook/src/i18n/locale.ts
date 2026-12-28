import { getUiLocaleDirection, resolveUiLocale } from "@stll/locales";
import type { UiLocale } from "@stll/locales";

/** The first of these languages stella ships, else English. */
export const resolveOutlookLocale = (
  candidates: readonly string[],
): UiLocale => {
  for (const candidate of candidates) {
    const locale = resolveUiLocale(candidate.toLowerCase());
    if (locale !== null) {
      return locale;
    }
  }
  return "en";
};

/** Tells the page its language, and which side it reads from. */
export const setPageLocale = (locale: UiLocale) => {
  document.documentElement.lang = locale;
  document.documentElement.dir = getUiLocaleDirection(locale);
};

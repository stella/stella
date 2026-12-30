import { localizedLanguageName, toLanguageCode } from "./helpers.js";
import { LANGUAGES } from "./languages.js";
import type { Language } from "./languages.js";

const LANGUAGE_BY_CODE: ReadonlyMap<string, Language> = new Map(
  LANGUAGES.map((language) => [language.code, language]),
);

type DisplayLanguageNameOptions = {
  /** "english" uses {@link Language.englishName}; "endonym" uses the autonym;
   *  "localized" names it in `displayLocale` ("Czech" in an English
   *  interface), for a language named in a sentence of that interface.
   *  Defaults to "endonym". */
  prefer?: "english" | "endonym" | "localized";
  /** Locale to localize names Intl falls back to (for codes not in the
   *  canonical list). Defaults to "en". */
  displayLocale?: string;
  /** The name stands alone (a menu item), not inside a sentence: a localized
   *  name that the locale writes lower-case mid-sentence ("čeština") starts
   *  with a capital ("Čeština"). */
  standalone?: boolean;
};

/**
 * Human-readable name for a language tag. Prefers the canonical-list entry
 * (`endonym` by default, `englishName` on request); for tags outside the
 * list it falls back to `Intl.DisplayNames`, then to the upper-cased tag.
 */
export const displayLanguageName = (
  tag: string,
  options: DisplayLanguageNameOptions = {},
): string => {
  const {
    prefer = "endonym",
    displayLocale = "en",
    standalone = false,
  } = options;
  const code = toLanguageCode(tag);
  if (code && prefer === "localized") {
    // The whole tag: a regional variant keeps its region ("Brazilian
    // Portuguese" beside "Portuguese").
    const localized = localizedLanguageName(tag, displayLocale);
    if (localized !== null) {
      return standalone
        ? localized.replace(/^\p{Ll}/u, (letter) =>
            letter.toLocaleUpperCase(displayLocale),
          )
        : localized;
    }
  }
  if (code) {
    const entry = LANGUAGE_BY_CODE.get(code);
    if (entry) {
      return prefer === "english" ? entry.englishName : entry.endonym;
    }
  }

  return localizedLanguageName(tag, displayLocale) ?? tag.toUpperCase();
};

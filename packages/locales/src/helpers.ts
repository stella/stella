// Locale-resolution and display helpers derived from the canonical
// {@link LANGUAGES} list. These replace the per-consumer copies that used to
// live in the web i18n store, the API Accept-Language parser, and the
// transactional email translator.

import { isLanguageCode, LANGUAGES, UI_LOCALES } from "./languages.js";
import type { Language, LanguageCode, UiLocale } from "./languages.js";

const UI_LOCALE_SET: ReadonlySet<string> = new Set(UI_LOCALES);

const LANGUAGE_BY_CODE: ReadonlyMap<string, Language> = new Map(
  LANGUAGES.map((language) => [language.code, language]),
);

export const isUiLocale = (value: unknown): value is UiLocale =>
  typeof value === "string" && UI_LOCALE_SET.has(value);

const normalizeLocaleTag = (value: string): string => value.replace("_", "-");

/**
 * Resolves an arbitrary locale string to a shipped UI-locale tag, or `null`.
 *
 * Behaviour preserved from the previous per-consumer copies:
 * 1. exact match against a UI-locale tag (e.g. `"pt-BR"`),
 * 2. base-code prefix match (e.g. `"de-AT"` -> `"de"`),
 * 3. the Portuguese special case: any `pt*` tag maps to `"pt-BR"`.
 */
export const resolveUiLocale = (value: string): UiLocale | null => {
  const normalized = normalizeLocaleTag(value);
  if (isUiLocale(normalized)) {
    return normalized;
  }

  const prefix = normalized.split("-").at(0);
  if (!prefix) {
    return null;
  }

  if (isUiLocale(prefix)) {
    return prefix;
  }

  if (prefix === "pt") {
    return "pt-BR";
  }

  return null;
};

type NegotiatedLocale = { locale: UiLocale; region: string };

/** Selects a catalogue and its browser region together using quality weights. */
export const negotiateAcceptLanguage = (
  header: string | undefined,
): NegotiatedLocale => {
  let selected: NegotiatedLocale = { locale: "en", region: "" };
  let highestQuality = "0000";
  for (const part of (header ?? "").split(",")) {
    const [range, ...parameters] = part.trim().split(";");
    if (!range || !/^[a-z]{1,8}(?:-[a-z0-9]{1,8})*$/iu.test(range)) {
      continue;
    }
    const weight = parameters.at(0)?.trim();
    if (
      parameters.length > 1 ||
      (weight !== undefined &&
        !/^q=(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/iu.test(weight))
    ) {
      continue;
    }
    // The accepted q grammar has one whole digit and at most three decimal
    // digits, so fixed-width ranks have the same order as numeric weights.
    const quality =
      weight === undefined
        ? "1000"
        : `${weight.charAt(2)}${(weight.split(".").at(1) ?? "").padEnd(3, "0")}`;
    const locale = resolveUiLocale(range.toLowerCase());
    if (locale !== null && quality > highestQuality) {
      // This header is untrusted; a supported prefix alone does not make a
      // complete BCP-47 tag valid (for example, a dangling Unicode extension).
      try {
        const { region } = new Intl.Locale(range);
        selected = { locale, region: region ?? "" };
        highestQuality = quality;
      } catch {
        continue;
      }
    }
  }
  return selected;
};

/** Selects a shipped catalogue using browser quality weights; exclusions never win. */
export const resolveAcceptLanguage = (header: string | undefined): UiLocale =>
  negotiateAcceptLanguage(header).locale;

/**
 * Canonicalizes a (possibly regional) language tag to its ISO 639-1 base
 * code if that base code is a known living language, else `null`. Used to
 * map template-language input (`"pt-BR"`, `"EN-gb"`) onto {@link LANGUAGES}.
 */
export const toLanguageCode = (value: string): LanguageCode | null => {
  const prefix = normalizeLocaleTag(value.trim())
    .split("-")
    .at(0)
    ?.toLowerCase();
  if (!prefix) {
    return null;
  }
  return isLanguageCode(prefix) ? prefix : null;
};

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

const languageDisplayNamesFormatters = new Map<string, Intl.DisplayNames>();

/** `Intl.DisplayNames` (type: "language") for `locale`, cached per locale so
 *  it isn't rebuilt on every {@link displayLanguageName} call. */
const getLanguageDisplayNamesFormatter = (
  locale: string,
): Intl.DisplayNames => {
  const cached = languageDisplayNamesFormatters.get(locale);
  if (cached) {
    return cached;
  }

  const formatter = new Intl.DisplayNames([locale], { type: "language" });
  languageDisplayNamesFormatters.set(locale, formatter);
  return formatter;
};

const localizedLanguageName = (
  tag: string,
  displayLocale: string,
): string | null => {
  try {
    return getLanguageDisplayNamesFormatter(displayLocale).of(tag) ?? null;
  } catch {
    // A malformed display locale makes Intl throw; the list's names remain.
    return null;
  }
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

  try {
    const intlName = getLanguageDisplayNamesFormatter(displayLocale).of(tag);
    if (intlName) {
      return intlName;
    }
  } catch {
    // Structurally malformed tags make Intl throw; fall through.
  }

  return tag.toUpperCase();
};

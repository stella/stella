import { isLanguageCode, UI_LOCALES } from "./language-codes.js";
import type { LanguageCode, UiLocale } from "./language-codes.js";

const UI_LOCALE_SET: ReadonlySet<string> = new Set(UI_LOCALES);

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

/**
 * Matches a catalogue and its browser region together using quality weights;
 * null when the header accepts no shipped catalogue.
 */
export const matchAcceptLanguage = (
  header: string | undefined,
): NegotiatedLocale | null => {
  let selected: NegotiatedLocale | null = null;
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

/** Like `matchAcceptLanguage`, with English when nothing matches. */
export const negotiateAcceptLanguage = (
  header: string | undefined,
): NegotiatedLocale =>
  matchAcceptLanguage(header) ?? { locale: "en", region: "" };

/** Selects a shipped catalogue using browser quality weights; exclusions never win. */
export const resolveAcceptLanguage = (header: string | undefined): UiLocale =>
  negotiateAcceptLanguage(header).locale;

/**
 * Canonicalizes a (possibly regional) language tag to its ISO 639-1 base
 * code if that base code is a known living language, else `null`. Used to
 * map template-language input (`"pt-BR"`, `"EN-gb"`) onto a supported language code.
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

/** `Intl`'s name for `tag` in `displayLocale`; null when it has none. */
export const localizedLanguageName = (
  tag: string,
  displayLocale: string,
): string | null => {
  try {
    return getLanguageDisplayNamesFormatter(displayLocale).of(tag) ?? null;
  } catch {
    // A malformed tag or display locale makes Intl throw; the caller falls
    // back to the canonical list or the tag itself.
    return null;
  }
};

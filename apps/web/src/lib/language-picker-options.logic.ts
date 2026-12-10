import { compareByLocale } from "@stll/collation";
import {
  displayLanguageName,
  toLanguageCode,
  UI_LANGUAGES,
} from "@stll/locales";

/** One language a picker offers: the stored code and its display label. */
export type LanguagePickerOption = {
  readonly code: string;
  readonly label: string;
};

type LanguagePickerOptionsInput = {
  /** The interface locale that labels and orders the options. */
  displayLocale: string;
  /** Stored values the field already holds. One outside the short list (a
   *  language stella does not ship, or a legacy free-text value) is still
   *  offered, so the field keeps showing what is saved. */
  keep?: readonly (string | null)[];
  /** Codes already chosen elsewhere in the field (a multi-select's chips). */
  exclude?: ReadonlySet<string>;
};

const SHIPPED_CODES: ReadonlySet<string> = new Set(
  UI_LANGUAGES.map(({ code }) => code),
);

/** A language's name in a picker and its chosen chips: named as the
 *  interface speaks ("Czech" in English, "Čeština" in Czech), so a chip and
 *  the list it was picked from always read the same. */
export const languagePickerLabel = (
  code: string,
  displayLocale: string,
): string =>
  displayLanguageName(code, {
    displayLocale,
    prefer: "localized",
    standalone: true,
  });

/**
 * The languages a content-language picker offers: the languages stella ships
 * (`UI_LANGUAGES`), plus any stored value outside them, labelled in the
 * interface locale and sorted by that label. Never the full ISO list.
 */
export const languagePickerOptions = ({
  displayLocale,
  keep = [],
  exclude,
}: LanguagePickerOptionsInput): LanguagePickerOption[] => {
  const kept = keep.filter(
    (value): value is string =>
      value !== null && !SHIPPED_CODES.has(toLanguageCode(value) ?? value),
  );
  const compareLabel = compareByLocale(displayLocale);
  // Sorted by the label the reader scans, in the interface's collation.
  return [...new Set([...SHIPPED_CODES, ...kept])]
    .filter((code) => exclude?.has(code) !== true)
    .map((code) => ({ code, label: languagePickerLabel(code, displayLocale) }))
    .toSorted((a, b) => compareLabel(a.label, b.label));
};

/** The option a stored value selects, matching a regional tag (`pt-BR`) to
 *  its base language; null when nothing is stored. */
export const selectedLanguagePickerOption = (
  options: readonly LanguagePickerOption[],
  value: string | null,
): LanguagePickerOption | null => {
  if (value === null) {
    return null;
  }
  const code = toLanguageCode(value);
  return (
    options.find((option) => option.code === value) ??
    options.find((option) => option.code === code) ??
    null
  );
};

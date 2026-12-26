import { compareByLocale } from "@stll/collation";
import {
  displayLanguageName,
  toLanguageCode,
  UI_LANGUAGES,
} from "@stll/locales";
import { createSearchQueryMatcher } from "@stll/text-normalize/search-query-matcher";

/** One language a picker offers: the stored code, its display label, and
 *  every name a reader may type to find it. */
export type LanguagePickerOption = {
  readonly code: string;
  readonly label: string;
  /** The label, the language's own name and the code. */
  readonly searchTerms: readonly string[];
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

/** A content language's name wherever stella shows it (picker rows, chosen
 *  chips, template rows, the template studio): named as the interface speaks
 *  ("Czech" in English, "Čeština" in Czech), so one language reads the same
 *  on every surface. */
export const languagePickerLabel = (
  code: string,
  displayLocale: string,
): string =>
  displayLanguageName(code, {
    displayLocale,
    prefer: "localized",
    standalone: true,
  });

/** A stored language's code as a picker or chip shows it: "CS", "PT-BR".
 *  A legacy value somebody typed has no code and keeps its letters. */
export const languagePickerTag = (code: string): string =>
  toLanguageCode(code) === null ? code : code.toUpperCase();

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
    .map((code) => ({
      code,
      label: languagePickerLabel(code, displayLocale),
      // A reader may type the language's own name ("Deutsch") or its code
      // ("de") in any interface language.
      searchTerms: [
        languagePickerLabel(code, displayLocale),
        displayLanguageName(code, { displayLocale }),
        code,
      ],
    }))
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

/** The combobox `filter` for language options: a query finds a row by its
 *  label, the language's own name, or its code. */
export const matchesLanguagePickerOption = (
  option: LanguagePickerOption,
  query: string,
): boolean => option.searchTerms.some(createSearchQueryMatcher(query));

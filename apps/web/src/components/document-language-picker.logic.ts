/**
 * Locale mapping and typeahead matching for the document-language pickers.
 * Separate from the component file so the translation dialogs' logic modules
 * (and their tests) can reach it without importing React.
 */

import {
  DOCUMENT_TRANSLATION_TARGET_LANGUAGES,
  type DocumentTranslationTargetLanguageCode,
} from "@stll/api-contract/document-translation";

const DEFAULT_TARGET_LANG: DocumentTranslationTargetLanguageCode = "EN-GB";

/** UI locales whose code differs from the document-language code. */
const LOCALE_TO_LANGUAGE = {
  en: "EN-GB",
} as const satisfies Record<string, DocumentTranslationTargetLanguageCode>;

const isMappedLocale = (
  locale: string,
): locale is keyof typeof LOCALE_TO_LANGUAGE =>
  Object.hasOwn(LOCALE_TO_LANGUAGE, locale);

/** Every language a translation may be produced in, in catalog order. */
export const DOCUMENT_TRANSLATION_TARGET_CODES =
  DOCUMENT_TRANSLATION_TARGET_LANGUAGES.map(({ code }) => code);

export const isDocumentTranslationTargetCode = (
  value: string,
): value is DocumentTranslationTargetLanguageCode =>
  DOCUMENT_TRANSLATION_TARGET_CODES.some((code) => code === value);

const languageForLocale = (
  locale: string,
): DocumentTranslationTargetLanguageCode | null => {
  const mapped = isMappedLocale(locale)
    ? LOCALE_TO_LANGUAGE[locale]
    : locale.toUpperCase();
  return isDocumentTranslationTargetCode(mapped) ? mapped : null;
};

/** Default a new translation toward the user's UI language when supported. */
export const defaultTargetLanguage = (
  locale: string,
): DocumentTranslationTargetLanguageCode =>
  languageForLocale(locale) ?? DEFAULT_TARGET_LANG;

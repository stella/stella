// parser-output-unchanged: the read-side version ranking left this module for the reading-language owner; the adapter reads only the unchanged metadata key, so parsed output is unchanged.
const LANGUAGE_SEGMENT_REGEX = /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/u;

/** Lower-case BCP-47-ish tag, or null when the input is not one. */
export const normalizePublicDecisionLanguage = (
  language: string | undefined,
): string | null => {
  const normalized = language?.trim().toLowerCase().replace(/_/gu, "-");
  if (!normalized) {
    return null;
  }

  return LANGUAGE_SEGMENT_REGEX.test(normalized) ? normalized : null;
};

/**
 * Metadata key under which a source states the language the decision was
 * given in, as authority concepts (`[{ code: "ENG", … }]`): the language of
 * the case of a CJEU decision, which is the only authentic version of it.
 * The CJEU adapter writes it from the notice; readers choosing a language
 * version read it from here.
 */
export const DECISION_AUTHENTIC_LANGUAGE_METADATA_KEY = "procedureLanguage";

/** `ENG` (an ISO 639-2 authority code) as the row language tag `en`. */
export const authenticLanguageTag = (code: string | null): string | null => {
  if (code === null || !/^[a-z]{2,3}$/iu.test(code)) {
    return null;
  }
  return normalizePublicDecisionLanguage(
    new Intl.Locale(code.toLowerCase()).language,
  );
};

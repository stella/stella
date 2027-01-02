import { TaggedError } from "better-result";

/** Why a document that marks missing text is not stored. */
const TEXT_GAP_REFUSAL = {
  /** Its caller does not state that readers show the marks. */
  READERS_NOT_STATED: "readers-not-stated",
  /** It says what one language version lacks, of an act printed in one. */
  ONE_LANGUAGE_COUNTRY: "one-language-country",
  /** Its country's statutes are stored without marks. */
  COUNTRY_WITHOUT_MARKS: "country-without-marks",
  /** The signs in its fulltext are not those its blocks mark. */
  SIGNS_DISAGREE: "signs-disagree",
} as const;

export type TextGapRefusal =
  (typeof TEXT_GAP_REFUSAL)[keyof typeof TEXT_GAP_REFUSAL];

/** Nothing was read or written; the act is refused alone, by name. */
export type TextGapsRefused = {
  type: "text-gaps-refused";
  country: string;
  eli: string;
  language: string;
  reason: TextGapRefusal;
};

export type RefusedForTextGaps = Omit<TextGapsRefused, "type">;

/** A run met acts it does not store for what they say about missing text. */
class TextGapsRefusedError extends TaggedError("TextGapsRefusedError")<{
  message: string;
  acts: readonly RefusedForTextGaps[];
}> {}

export const textGapsRefusedError = (acts: readonly RefusedForTextGaps[]) =>
  new TextGapsRefusedError({
    message: `Acts refused for their marks of missing text: ${acts
      .map(
        ({ country, eli, language, reason }) =>
          `${country} ${eli} (${language}): ${reason}`,
      )
      .join("; ")}`,
    acts,
  });

/** Publishers that print one act in several languages, each of them official. */
const SEVERAL_LANGUAGE_COUNTRIES: ReadonlySet<string> = new Set(["EU"]);

/**
 * Countries whose statutes are stored without marks of missing text, so that
 * an answer about them needs no word on it. Their loaders make none.
 */
export const COUNTRIES_WITHOUT_TEXT_GAPS: ReadonlySet<string> = new Set([
  "CZE",
  "SVK",
]);

type MarkedRevision = {
  input: { country: string; eli: string; language: string };
  marksMissingText: boolean;
  marksLanguageVersionGap: boolean;
  hasMismatchedTextGapSigns: boolean;
};

const reasonOf = (
  revision: MarkedRevision,
  textGaps: "served" | undefined,
): TextGapRefusal | null => {
  if (textGaps !== "served" && revision.marksMissingText) {
    return TEXT_GAP_REFUSAL.READERS_NOT_STATED;
  }
  if (
    revision.marksLanguageVersionGap &&
    !SEVERAL_LANGUAGE_COUNTRIES.has(revision.input.country)
  ) {
    return TEXT_GAP_REFUSAL.ONE_LANGUAGE_COUNTRY;
  }
  if (
    revision.marksMissingText &&
    COUNTRIES_WITHOUT_TEXT_GAPS.has(revision.input.country)
  ) {
    return TEXT_GAP_REFUSAL.COUNTRY_WITHOUT_MARKS;
  }
  return revision.hasMismatchedTextGapSigns
    ? TEXT_GAP_REFUSAL.SIGNS_DISAGREE
    : null;
};

/** Decided by the document alone, before any write; null where all is well. */
export const textGapRefusal = (
  revision: MarkedRevision,
  textGaps: "served" | undefined,
): TextGapsRefused | null => {
  const reason = reasonOf(revision, textGaps);
  if (reason === null) {
    return null;
  }
  const { country, eli, language } = revision.input;
  return { type: "text-gaps-refused", country, eli, language, reason };
};

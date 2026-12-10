import { describe, expect, test } from "bun:test";

import {
  DECISION_KIND_WORDS,
  type DecisionKindWordLanguage,
} from "@stll/api-contract/decision-kind-words";

import { classifiedDecisionTypeKind } from "@/api/lib/case-law/decision-type-kind";

// The European courts' languages are read under the EU's jurisdiction.
const COUNTRY_OF_LANGUAGE = {
  cs: "CZE",
  sk: "SVK",
  hu: "HUN",
  pl: "POL",
  en: "EU",
  fr: "EU",
  de: "EU",
  it: "EU",
  pt: "EU",
  es: "EU",
} as const satisfies Record<DecisionKindWordLanguage, string>;

const LANGUAGES = [
  "cs",
  "sk",
  "hu",
  "pl",
  "en",
  "fr",
  "de",
  "it",
  "pt",
  "es",
] as const satisfies readonly DecisionKindWordLanguage[];

// No stored decision type is spelled in French, Italian or Spanish, so their
// words are compared wherever the classifier knows one but need not match
// any.
const UNSTORED_LANGUAGES: readonly DecisionKindWordLanguage[] = [
  "fr",
  "it",
  "es",
];

describe("decision kind words and stored decision types", () => {
  test("every language with kind words is compared", () => {
    expect(Object.keys(DECISION_KIND_WORDS).toSorted()).toEqual(
      LANGUAGES.toSorted(),
    );
  });

  test("a word the classifier knows as a stored type names the same kind", () => {
    const classified = LANGUAGES.flatMap((language) =>
      Object.entries(DECISION_KIND_WORDS[language]).flatMap(([word, kind]) => {
        const stored = classifiedDecisionTypeKind(
          word,
          COUNTRY_OF_LANGUAGE[language],
        );
        return stored === null ? [] : [{ language, word, kind, stored }];
      }),
    );
    expect(classified.filter(({ kind, stored }) => kind !== stored)).toEqual(
      [],
    );
    // Every other language's nouns are stored types, so the comparison is not
    // vacuous.
    expect(
      LANGUAGES.filter(
        (language) => !classified.some((entry) => entry.language === language),
      ),
    ).toEqual([...UNSTORED_LANGUAGES]);
  });
});

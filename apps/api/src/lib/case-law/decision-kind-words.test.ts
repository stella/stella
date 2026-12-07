import { describe, expect, test } from "bun:test";

import {
  DECISION_KIND_WORDS,
  type DecisionKindWordLanguage,
} from "@stll/api-contract/decision-kind-words";

import { classifiedDecisionTypeKind } from "@/api/lib/case-law/decision-type-kind";

const COUNTRY_OF_LANGUAGE = {
  cs: "CZE",
  sk: "SVK",
  hu: "HUN",
  pl: "POL",
} as const satisfies Record<DecisionKindWordLanguage, string>;

const LANGUAGES = Object.keys(
  COUNTRY_OF_LANGUAGE,
) as readonly DecisionKindWordLanguage[];

describe("decision kind words and stored decision types", () => {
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
    // Every language's nouns are stored types, so the comparison is not
    // vacuous.
    expect(
      LANGUAGES.filter(
        (language) => !classified.some((entry) => entry.language === language),
      ),
    ).toEqual([]);
  });
});

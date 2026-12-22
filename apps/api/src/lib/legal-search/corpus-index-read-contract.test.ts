import { expect, test } from "bun:test";

import { CASE_LAW_JURISDICTIONS } from "@stll/api-contract/case-law-jurisdictions";
import type { CaseLawJurisdiction } from "@stll/api-contract/case-law-jurisdictions";
import { FUNCTION_WORDS } from "@stll/legal-morphology/function-words";

import {
  CASE_LAW_INDEX_GROUP_CONTRACT_CHANGES,
  CASE_LAW_INDEX_GROUP_OF,
  CASE_LAW_INDEX_GROUP_REHOMES,
  caseLawJurisdictionProvisionKeySource,
} from "@/api/lib/legal-search/case-law-index-groups";
import { CORPUS_INDEX_MANIFESTS } from "@/api/lib/legal-search/corpus-index-manifest";
import {
  caseLawCorpusQueryFields,
  caseLawIndexGroupReadContract,
  caseLawJurisdictionReadContract,
  corpusIndexReadContract,
  CorpusIndexReadContractError,
  requireCaseLawDecisionCountField,
} from "@/api/lib/legal-search/corpus-index-read-contract";
import { corpusFreeTextClause } from "@/api/lib/legal-search/corpus-query";
import { caseLawCorpusGenerationOrder } from "@/api/lib/legal-search/index-naming";

test("case-law reads use their generation's declared schema", () => {
  expect(corpusIndexReadContract("case_law", "case_law_v5")).toEqual({
    family: "case_law",
    openingPassageQuery: "is_opening:true",
    yearFacetField: "decision_year",
    stemFields: null,
    positionalFields: new Set(["title", "text"]),
    searchableFields: [],
    keywordFields: [],
  });
  // What a *bare* term reaches is the index's decision, not the reader's, so
  // the summary changed nothing here; the stem fields did, because only a
  // query naming them explicitly can reach them.
  expect(corpusIndexReadContract("case_law", "case_law_v6")).toEqual({
    family: "case_law",
    openingPassageQuery: "is_opening:true",
    yearFacetField: "decision_year",
    stemFields: { text: "text_stem", publisherSummary: "headnote_stem" },
    positionalFields: new Set([
      "title",
      "text",
      "headnote",
      "text_stem",
      "headnote_stem",
    ]),
    searchableFields: ["headnote"],
    keywordFields: [],
  });
  // A generation that maps the classification separately answers with both:
  // a reader's word reaches the tags where the publisher wrote no sentence,
  // and the field it matched decides how the hit scores.
  expect(corpusIndexReadContract("case_law", "case_law_v7")).toEqual({
    family: "case_law",
    openingPassageQuery: "is_opening:true",
    yearFacetField: "decision_year",
    stemFields: { text: "text_stem", publisherSummary: "headnote_stem" },
    positionalFields: new Set([
      "title",
      "text",
      "headnote",
      "text_stem",
      "headnote_stem",
      "keywords",
    ]),
    searchableFields: ["headnote"],
    // Its own list, because the leaf budget pays for it last.
    keywordFields: ["keywords"],
  });
  // v8 records the text stem without positions, so it can no longer answer a
  // phrase; every other field keeps what v7 has.
  expect(corpusIndexReadContract("case_law", "case_law_v8")).toEqual({
    family: "case_law",
    openingPassageQuery: "is_opening:true",
    yearFacetField: "decision_year",
    stemFields: { text: "text_stem", publisherSummary: "headnote_stem" },
    positionalFields: new Set([
      "title",
      "text",
      "headnote",
      "headnote_stem",
      "keywords",
    ]),
    searchableFields: ["headnote"],
    keywordFields: ["keywords"],
  });
});

test("the opening clause is the passage kind exactly where a generation maps it", () => {
  for (const manifest of Object.values(CORPUS_INDEX_MANIFESTS)) {
    const { openingPassageQuery } = corpusIndexReadContract(
      manifest.family,
      manifest.generation,
    );
    expect([manifest.generation, openingPassageQuery]).toEqual([
      manifest.generation,
      manifest.generation === "case_law_v13" ||
      manifest.generation === "legislation_v4"
        ? "passage_kind:opening"
        : "is_opening:true",
    ]);
    if (manifest.family === "case_law") {
      expect(
        caseLawCorpusQueryFields({
          generation: manifest.generation,
          jurisdiction: undefined,
          language: undefined,
        }).openingPassageQuery,
      ).toBe(openingPassageQuery);
    }
  }
});

test("legislation reads derive the opening marker from the manifest", () => {
  expect(corpusIndexReadContract("legislation", "legislation_v2")).toEqual({
    family: "legislation",
    openingPassageQuery: "is_opening:true",
    textStemField: null,
    positionalFields: new Set(["title", "text"]),
    window: null,
  });
  expect(corpusIndexReadContract("legislation", "legislation_v4")).toEqual({
    family: "legislation",
    openingPassageQuery: "passage_kind:opening",
    textStemField: "text_stem",
    positionalFields: new Set(["title", "text", "passage_title"]),
    window: CORPUS_INDEX_MANIFESTS.legislation_v4.projection.window,
  });
});

test("extra fields and stemming both need a generation that maps them", () => {
  expect(
    caseLawCorpusQueryFields({
      generation: "case_law_v6",
      jurisdiction: "CZE",
      language: undefined,
    }),
  ).toEqual({
    openingPassageQuery: "is_opening:true",
    surfaceFields: ["headnote"],
    keywordFields: [],
    functionWords: FUNCTION_WORDS.cs,
    documentStems: {
      languages: ["cs", "en"],
      headnoteField: "headnote_stem",
      textField: "text_stem",
    },
    stemming: {
      language: "cs",
      fields: ["text_stem", "headnote_stem"],
      positionlessFields: [],
    },
  });
  expect(
    caseLawCorpusQueryFields({
      generation: "case_law_v7",
      jurisdiction: "CZE",
      language: undefined,
    }),
  ).toEqual({
    openingPassageQuery: "is_opening:true",
    surfaceFields: ["headnote"],
    keywordFields: ["keywords"],
    functionWords: FUNCTION_WORDS.cs,
    documentStems: {
      languages: ["cs", "en"],
      headnoteField: "headnote_stem",
      textField: "text_stem",
    },
    stemming: {
      language: "cs",
      fields: ["text_stem", "headnote_stem"],
      positionlessFields: [],
    },
  });
  // Slovak has a stemmer but no published expansion dictionary; the two are
  // separate questions and only the dictionary one is answered elsewhere.
  expect(
    caseLawCorpusQueryFields({
      generation: "case_law_v6",
      jurisdiction: "SVK",
      language: undefined,
    }).stemming,
  ).toEqual({
    language: "sk",
    fields: ["text_stem", "headnote_stem"],
    positionlessFields: [],
  });
  // v8 stems into the same fields, and names the one a stemmed phrase may not
  // reach.
  expect(
    caseLawCorpusQueryFields({
      generation: "case_law_v8",
      jurisdiction: "CZE",
      language: undefined,
    }).stemming,
  ).toEqual({
    language: "cs",
    fields: ["text_stem", "headnote_stem"],
    positionlessFields: ["text_stem"],
  });
  // A generation whose indexes never mapped the fields: naming one would be
  // an invalid query against a strict mapping, not a narrower one.
  expect(
    caseLawCorpusQueryFields({
      generation: "case_law_v5",
      jurisdiction: "CZE",
      language: undefined,
    }),
    // A generation that maps no stem companion still drops function words:
    // that is a decision about the reader's text, not about a field.
  ).toEqual({
    openingPassageQuery: "is_opening:true",
    surfaceFields: [],
    keywordFields: [],
    functionWords: FUNCTION_WORDS.cs,
    documentStems: null,
    stemming: null,
  });
  // The European index carries 24 languages under one jurisdiction, so the
  // jurisdiction alone names none of them.
  expect(
    caseLawCorpusQueryFields({
      generation: "case_law_v6",
      jurisdiction: "EU",
      language: undefined,
    }).stemming,
  ).toBeNull();
  // Unscoped and unfiltered: the index pattern spans every jurisdiction of
  // the generation, so no one language describes the text being matched.
  expect(
    caseLawCorpusQueryFields({
      generation: "case_law_v6",
      jurisdiction: undefined,
      language: undefined,
    }).stemming,
  ).toBeNull();
});

test("the documents' stemmers answer for every read, with or without a language", () => {
  const stemsOf = (
    jurisdiction: string | undefined,
    language: string | undefined,
    generation = "case_law_v11",
  ) =>
    caseLawCorpusQueryFields({ generation, jurisdiction, language })
      .documentStems;

  expect(stemsOf("CZE", undefined)).toEqual({
    languages: ["cs", "en"],
    headnoteField: "headnote_stem",
    textField: "text_stem",
  });
  // The European index holds a document per language, each stemmed under its
  // own: every EU language a stemmer covers, and none it does not.
  const eu: readonly string[] = stemsOf("EU", undefined)?.languages ?? [];
  expect(eu).toContain("en");
  expect(eu).toContain("cs");
  expect(eu).toContain("fr");
  expect(eu).not.toContain("bg");
  // Unscoped: every jurisdiction the generation holds, hence the European
  // languages and every single-language corpus.
  const unscoped: readonly string[] =
    stemsOf(undefined, undefined)?.languages ?? [];
  for (const language of ["cs", "sk", "pl", "hu", "en", "de", "pt"]) {
    expect(unscoped).toContain(language);
  }
  expect(unscoped).toEqual(unscoped.toSorted());
  // A language filter names the documents' language and answers alone.
  expect(stemsOf("EU", "cs")?.languages).toEqual(["cs"]);
  expect(stemsOf(undefined, "en")?.languages).toEqual(["en"]);
  // A filtered language no stemmer covers: its documents hold surface terms.
  expect(stemsOf("EU", "bg")).toBeNull();
  // A generation that writes no stems asks for none.
  expect(stemsOf(undefined, undefined, "case_law_v5")).toBeNull();
});

test("the language filter, not the jurisdiction, decides how words stem", () => {
  const stemmingOf = (
    jurisdiction: string | undefined,
    language: string | undefined,
  ) =>
    caseLawCorpusQueryFields({
      generation: "case_law_v6",
      jurisdiction,
      language,
    }).stemming;

  // A filter with no country at all has no jurisdiction to fall back on, and
  // still names the language of the documents it selects.
  expect(stemmingOf(undefined, "cs")).toEqual({
    language: "cs",
    fields: ["text_stem", "headnote_stem"],
    positionlessFields: [],
  });
  // Agreeing: the same answer either way.
  expect(stemmingOf("CZE", "cs")).toEqual(stemmingOf("CZE", undefined));
  // Disagreeing: the European index carries 24 languages and the jurisdiction
  // names none of them, so only the filter can say what these stems are.
  expect(stemmingOf("EU", "cs")).toEqual({
    language: "cs",
    fields: ["text_stem", "headnote_stem"],
    positionlessFields: [],
  });
  expect(stemmingOf("CZE", "pl")?.language).toBe("pl");
  // Austria publishes in German, so an unfiltered Austrian search stems the
  // reader's words the way the projection stemmed the decisions.
  expect(stemmingOf("AUT", undefined)?.language).toBe("de");
  // A language no stemmer covers yields none, rather than falling back to the
  // jurisdiction's and stemming against a language the documents are not in.
  // Snowball ships no Bulgarian algorithm.
  expect(stemmingOf("CZE", "bg")).toBeNull();
});

test("a request filtered to German queries the German stems the projection wrote", () => {
  // End to end from the request's language filter to the leaves the engine
  // sees, because the two sides only agree if they pick the same algorithm:
  // the projection stems an Austrian decision with German, so a German
  // filtered query has to emit the same stem.
  const { stemming } = caseLawCorpusQueryFields({
    generation: "case_law_v6",
    jurisdiction: "AUT",
    language: "de",
  });

  expect(corpusFreeTextClause("Mietverträge", { stemming })).toBe(
    '(("Mietverträge" OR text_stem:"mietvertrag" OR headnote_stem:"mietvertrag"))',
  );
});

/** One clause per token, each split into the leaves it offers the engine. */
const leafGroups = (clause: string): string[][] =>
  clause
    .slice(1, -1)
    .split(" AND ")
    .map((group) =>
      (group.startsWith("(") ? group.slice(1, -1) : group).split(" OR "),
    );

const clauseFor = (generation: "case_law_v6" | "case_law_v7", text: string) => {
  const { surfaceFields, keywordFields, stemming } = caseLawCorpusQueryFields({
    generation,
    jurisdiction: "CZE",
    language: undefined,
  });
  return corpusFreeTextClause(text, {
    stemming,
    surfaceFields,
    keywordFields,
  });
};

test("the classification field never costs a query the leaves it had", () => {
  // Six words, and under the summary-only contract they fill the ceiling
  // exactly: six typed leaves, two stems each, then one headnote leaf each.
  // Every leaf the classification field could buy is one the budget has
  // already spent, so it must buy none rather than evict any.
  const words = [
    "nájemní",
    "smlouva",
    "výpověď",
    "nájemce",
    "náhrada",
    "škody",
  ];

  for (let count = 1; count <= words.length; count += 1) {
    const text = words.slice(0, count).join(" ");
    const withoutKeywords = clauseFor("case_law_v6", text) ?? "";
    const withKeywords = clauseFor("case_law_v7", text) ?? "";
    const before = leafGroups(withoutKeywords);
    const after = leafGroups(withKeywords);

    expect(after).toHaveLength(before.length);
    for (const [index, leaves] of before.entries()) {
      const granted = after.at(index) ?? [];
      // Every leaf the older contract bought is still bought, in order, and
      // anything the newer one adds is a classification leaf.
      expect(granted.slice(0, leaves.length)).toEqual(leaves);
      for (const extra of granted.slice(leaves.length)) {
        expect(extra.startsWith('keywords:"')).toBe(true);
      }
    }
  }

  // The exactly-full case, stated as itself: nothing left to pay with.
  expect(clauseFor("case_law_v7", words.join(" "))).toBe(
    clauseFor("case_law_v6", words.join(" ")),
  );
  expect(clauseFor("case_law_v6", words.join(" "))).toContain(
    'headnote:"škody"',
  );
});

test("a query with budget to spare reaches the classification field", () => {
  // The other half of the same rule: last in line is not never.
  const clause = clauseFor("case_law_v7", "nájemní smlouva") ?? "";

  expect(clause).toContain('keywords:"nájemní"');
  expect(clause).toContain('headnote:"nájemní"');
  expect(clause).toContain("headnote_stem:");
  expect(clause).toContain('keywords:"smlouva"');
});

// The index unit is a passage, so every decision count a search reports is a
// cardinality over the document id, and an aggregation reads a fast field. A
// generation that does not mark it fast could only report passage counts, so
// the assertion is what keeps such a deployment from serving plausible wrong
// numbers instead of failing.
test("the decision-count field is the document id, proven aggregatable", () => {
  expect(requireCaseLawDecisionCountField("case_law_v7")).toBe("document_id");
});

// A panic, not a returned error: no request can recover from a deployment
// pointed at a generation it cannot count decisions in, so the failure names
// the generation and the field rather than degrading into a wrong number.
test.each(["case_law_v5", "case_law_v6"])(
  "%s cannot count decisions and says so",
  (generation) => {
    expect(() => requireCaseLawDecisionCountField(generation)).toThrow(
      `Generation ${generation} does not mark document_id fast`,
    );
  },
);

test("the panic carries the tagged contract error as its cause", () => {
  try {
    requireCaseLawDecisionCountField("case_law_v6");
    expect.unreachable("the assertion must not accept case_law_v6");
  } catch (error) {
    expect(error instanceof Error ? error.cause : null).toBeInstanceOf(
      CorpusIndexReadContractError,
    );
  }
});

test("only the Czech group of v9 and the United States group of v13 map the provision keys field", () => {
  for (const [generation, group] of [
    ["case_law_v9", "cze"],
    ["case_law_v13", "usa"],
  ] as const) {
    expect(caseLawIndexGroupReadContract(generation, group)).toEqual({
      provisionKeysField: "provision_keys",
    });
  }
  for (const generation of [
    "case_law_v5",
    "case_law_v6",
    "case_law_v7",
    "case_law_v8",
  ]) {
    // The serving generations hold no Czech group, and no group of theirs
    // maps the field.
    for (const group of ["cze", "aut", "cs_sk", "eu", "hun", "pol", "usa"]) {
      expect([
        generation,
        group,
        caseLawIndexGroupReadContract(generation, group),
      ]).toEqual([generation, group, { provisionKeysField: null }]);
    }
  }
  // A name no group declares maps nothing.
  expect(caseLawIndexGroupReadContract("case_law_v9", "xxx")).toEqual({
    provisionKeysField: null,
  });
});

test("the target serving a jurisdiction answers whether it has provision keys", () => {
  expect(caseLawJurisdictionReadContract("case_law_v9", "CZE")).toEqual({
    provisionKeysField: "provision_keys",
  });
  expect(caseLawJurisdictionReadContract("case_law_v9", "cze")).toEqual({
    provisionKeysField: null,
  });
  // Until the flip Czech decisions are read through v8, whose group has none.
  expect(caseLawJurisdictionReadContract("case_law_v8", "CZE")).toEqual({
    provisionKeysField: null,
  });
  for (const jurisdiction of ["SVK", "POL", "AUT", "HUN", "EU", "USA"]) {
    expect(
      caseLawJurisdictionReadContract("case_law_v8", jurisdiction),
    ).toEqual({
      provisionKeysField: null,
    });
    // v9 holds none of them.
    expect(
      caseLawJurisdictionReadContract("case_law_v9", jurisdiction),
    ).toEqual({
      provisionKeysField: null,
    });
  }
  // A read spanning groups reaches indexes that do not map the field.
  expect(caseLawJurisdictionReadContract("case_law_v9", undefined)).toEqual({
    provisionKeysField: null,
  });
});

test("a jurisdiction has a provision key source exactly where some generation maps its keys", () => {
  const generations = Object.values(CORPUS_INDEX_MANIFESTS).flatMap(
    ({ family, generation }) => (family === "case_law" ? [generation] : []),
  );
  const lastBuilt = Math.max(
    ...generations.map(
      (generation) => caseLawCorpusGenerationOrder(generation) ?? 0,
    ),
  );
  // A group may take the keys from a generation not built yet (`cs_sk`).
  const mapsFromUnbuilt = (jurisdiction: CaseLawJurisdiction): boolean => {
    const groups = [
      CASE_LAW_INDEX_GROUP_OF[jurisdiction],
      ...Object.entries(CASE_LAW_INDEX_GROUP_REHOMES).flatMap(
        ([rehomed, { group }]) => (rehomed === jurisdiction ? [group] : []),
      ),
    ];
    return Object.entries(CASE_LAW_INDEX_GROUP_CONTRACT_CHANGES).some(
      ([group, { fromGeneration }]) =>
        groups.some((own) => own === group) && fromGeneration > lastBuilt,
    );
  };
  for (const jurisdiction of CASE_LAW_JURISDICTIONS) {
    expect([
      jurisdiction,
      caseLawJurisdictionProvisionKeySource(jurisdiction) !== null,
    ]).toEqual([
      jurisdiction,
      mapsFromUnbuilt(jurisdiction) ||
        generations.some(
          (generation) =>
            caseLawJurisdictionReadContract(generation, jurisdiction)
              .provisionKeysField !== null,
        ),
    ]);
  }
  expect(caseLawJurisdictionProvisionKeySource("CZE")).toBe("recorded_links");
  expect(caseLawJurisdictionProvisionKeySource("USA")).toBe("us_code_reader");
  expect(caseLawJurisdictionProvisionKeySource("xxx")).toBeNull();
});

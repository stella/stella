import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import { stemLegalTerm } from "@stll/legal-morphology/stem";

import { createSafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexDecisionTerms,
} from "@/api/lib/legal-search/corpus-index-manifest";
import { caseLawCorpusQueryFields } from "@/api/lib/legal-search/corpus-index-read-contract";
import { minimumWordsHeld } from "@/api/lib/legal-search/corpus-ranked-decision-query";
import {
  PUBLIC_READ_TIMEOUT_CODE,
  publicReadTimeoutRefusal,
} from "@/api/lib/legal-search/public-read-timeout";
import { SEARCH_INDEX_UNAVAILABLE_CODE } from "@/api/lib/legal-search/search-index-unavailable";
import { LIMITS } from "@/api/lib/limits";

import { aggregationsApplyEveryFilter } from "./search";
import {
  pageWordsRefusal,
  planRankedSearch,
  rankedCursorTarget,
  rankedHitTerms,
  rankedSearchShape,
} from "./search-ranked";

const V11 = corpusIndexDecisionTerms(CORPUS_INDEX_MANIFESTS.case_law_v11);
const V7 = corpusIndexDecisionTerms(CORPUS_INDEX_MANIFESTS.case_law_v7);

const shapeOf = (overrides: Partial<Parameters<typeof rankedSearchShape>[0]>) =>
  rankedSearchShape({
    decisionTerms: V11,
    text: "loajalita jednatel ušlý zisk",
    sort: "relevance",
    strict: false,
    functionWords: null,
    queryVariant: "off",
    jurisdiction: "CZE",
    ...overrides,
  });

describe("which requests rank whole decisions", () => {
  test("a relevance search on a generation with the decision field does", () => {
    expect(shapeOf({})).toMatchObject({ type: "ranked", arm: "half" });
    expect(shapeOf({ strict: true })).toMatchObject({
      type: "ranked",
      arm: "all",
    });
  });

  test("a caller comparing arms sets the unstrict arm; strict still means every word", () => {
    expect(shapeOf({ unstrictArm: "any" })).toMatchObject({
      type: "ranked",
      arm: "any",
    });
    expect(shapeOf({ unstrictArm: "any", strict: true })).toMatchObject({
      type: "ranked",
      arm: "all",
    });
  });

  test.each([
    [
      "a passage generation",
      { decisionTerms: V7 },
      "not_a_decision_generation",
    ],
    ["a date order", { sort: "newest" }, "date_order"],
    ["a quoted phrase", { text: '"ušlý zisk" jednatel' }, "phrase"],
    [
      "more words than one search checks",
      {
        text: Array.from(
          { length: LIMITS.caseLawSearchTermCountsMax + 1 },
          (_, index) => `slovo${String(index)}`,
        ).join(" "),
      },
      "too_many_words",
    ],
  ] as const)("%s keeps the passage scan", (_name, overrides, reason) => {
    expect(shapeOf(overrides)).toEqual({ type: "passages", reason });
  });

  test("letters count as the words they are asked for as", () => {
    const letters = Array.from(
      { length: LIMITS.caseLawSearchTermCountsMax + 1 },
      (_, index) => String.fromCodePoint(98 + index),
    ).join(" ");
    expect(shapeOf({ text: `dluh  ${letters}` })).toEqual({
      type: "passages",
      reason: "too_many_words",
    });
  });

  test("the arm is part of the cursor's identity", () => {
    const unstrict = shapeOf({});
    const all = shapeOf({ strict: true });
    expect(rankedCursorTarget("target", unstrict)).not.toBe(
      rankedCursorTarget("target", all),
    );
    expect(rankedCursorTarget("target", unstrict)).not.toBe(
      rankedCursorTarget("target", shapeOf({ unstrictArm: "any" })),
    );
    expect(rankedCursorTarget("target", { type: "passages" })).toBe("target");
    expect(rankedCursorTarget("target", unstrict)).toMatch(/^[0-9a-f]{32}$/u);
  });
});

describe("the ranked plan", () => {
  const shaped = shapeOf({});
  const shape =
    shaped.type === "ranked" ? shaped : panic("expected a ranked shape");
  const plan = planRankedSearch(shape, {
    fields: caseLawCorpusQueryFields({
      generation: "case_law_v11",
      jurisdiction: "CZE",
      language: undefined,
    }),
    legalAlternatives: (term) =>
      term === "jednatel" ? ["statutár", "člen orgánu"] : [],
    filterClauses: ['court:"Nejvyšší soud"'],
  });

  test("each word reaches the decision field typed and stemmed, and a one-word alternative too", () => {
    const leaves = plan.words.at(1)?.leaves.decisionLeaves ?? [];
    expect(leaves).toContain('decision_terms:"jednatel"');
    expect(leaves).toContain(
      `decision_terms:"${stemLegalTerm("jednatel", "cs")}"`,
    );
    expect(leaves).toContain('decision_terms:"statutár"');
    // A phrase alternative is not a word the positionless field can answer.
    expect(leaves.some((leaf) => leaf.includes("člen orgánu"))).toBe(false);
  });

  test("scope filters the scan, and the words are its should clauses", () => {
    const sent = JSON.stringify(plan.scanQuery.query);
    expect(plan.scanQuery.query).toMatchObject({
      bool: {
        minimum_should_match: minimumWordsHeld(shape.arm, plan.words.length),
      },
    });
    const { bool } = v.parse(
      v.object({
        bool: v.object({
          filter: v.array(v.unknown()),
          should: v.array(v.unknown()),
        }),
      }),
      plan.scanQuery.query,
    );
    expect(JSON.stringify(bool.filter)).toContain("is_opening:true");
    expect(JSON.stringify(bool.filter)).toContain("Nejvyšší soud");
    expect(bool.should).toHaveLength(plan.words.length);
    expect(sent).not.toContain("undefined");
  });

  test("the all-word query requires each word on the opening passage", () => {
    const query = plan.allWordsQuery(plan.scope);
    expect(query.startsWith("(is_opening:true) AND (")).toBe(true);
    expect(query.split(" AND (").length).toBeGreaterThan(plan.words.length);
    expect(plan.wordQuery(0, "")).toBe(
      `(is_opening:true) AND (${[
        ...(plan.words.at(0)?.leaves.decisionLeaves ?? []),
        ...(plan.words.at(0)?.leaves.boostedLeaves ?? []),
      ].join(" OR ")})`,
    );
  });
});

describe("a ranked plan with no language to stem under", () => {
  const planFor = (
    text: string,
    jurisdiction: string | undefined,
    language?: string,
  ) => {
    const shaped = shapeOf({ text, jurisdiction });
    const shape =
      shaped.type === "ranked" ? shaped : panic("expected a ranked shape");
    return planRankedSearch(shape, {
      fields: caseLawCorpusQueryFields({
        generation: "case_law_v11",
        jurisdiction,
        language,
      }),
      legalAlternatives: null,
      filterClauses: [],
    });
  };
  const leavesOf = (plan: ReturnType<typeof planFor>) =>
    plan.words.at(0)?.leaves.decisionLeaves ?? [];

  test.each([
    ["an unscoped search", "abandoning", undefined, "en"],
    ["an unscoped search", "loajality", undefined, "cs"],
    ["a European search without a language", "abandoning", "EU", "en"],
    ["a European search without a language", "loajality", "EU", "cs"],
  ] as const)(
    "%s asks the decision field for %s under the stemmer its documents used",
    (_name, word, jurisdiction, language) => {
      const leaves = leavesOf(planFor(word, jurisdiction));
      expect(leaves).toContain(`decision_terms:"${word}"`);
      expect(leaves).toContain(
        `decision_terms:"${stemLegalTerm(word, language)}"`,
      );
      expect(stemLegalTerm(word, language)).not.toBe(word);
    },
  );

  test("the headnote is asked in the same stems", () => {
    const plan = planFor("abandoning", undefined);
    expect(plan.words.at(0)?.leaves.boostedLeaves).toContain(
      `headnote_stem:"${stemLegalTerm("abandoning", "en")}"`,
    );
  });

  test("a scoped search asks its jurisdiction's languages, a language filter only its own", () => {
    const own = [
      ...new Set([
        'decision_terms:"loajality"',
        `decision_terms:"${stemLegalTerm("loajality", "cs")}"`,
        `decision_terms:"${stemLegalTerm("loajality", "en")}"`,
      ]),
    ];
    const scoped = leavesOf(planFor("loajality", "CZE"));
    expect(scoped.slice(0, own.length)).toEqual(own);
    expect(scoped.at(-1)).toBe('"loajality"');
    // English folds nothing, so its folded readings add no leaf.
    expect(leavesOf(planFor("abandoning", "EU", "en"))).toEqual([
      'decision_terms:"abandoning"',
      `decision_terms:"${stemLegalTerm("abandoning", "en")}"`,
      '"abandoning"',
    ]);
  });
});

describe("a word typed without its diacritics", () => {
  const planFor = (text: string, jurisdiction: string, language?: string) => {
    const shaped = shapeOf({ text, jurisdiction });
    const shape =
      shaped.type === "ranked" ? shaped : panic("expected a ranked shape");
    return planRankedSearch(shape, {
      fields: caseLawCorpusQueryFields({
        generation: "case_law_v11",
        jurisdiction,
        language,
      }),
      legalAlternatives: null,
      filterClauses: [],
    });
  };

  // What the index holds for `nájemního`: its stem, folded by the engine.
  test("the index holds the accented word's stem, folded", () => {
    expect(stemLegalTerm("nájemního", "cs")).toBe("nájemn");
    expect(stemLegalTerm("najemniho", "cs")).toBe("najemnih");
  });

  test("asks the decision field, the headnote and the passages for that stem", () => {
    const plan = planFor("najemniho smlouvy", "CZE");
    const word = plan.words.at(0) ?? panic("expected the first word");
    expect(word.leaves.decisionLeaves).toContain('decision_terms:"najemn"');
    expect(word.leaves.boostedLeaves).toContain('headnote_stem:"najemn"');
    expect(word.passageLeaves).toContain('text_stem:"najemn"');
    // A word counts as held when any of its leaves matches.
    expect(plan.wordQuery(0, "")).toContain('decision_terms:"najemn"');
    expect(plan.allWordsQuery("")).toContain('decision_terms:"najemn"');
  });

  test("asks the opening passage's surface text for the form typed", () => {
    const plan = planFor("najemniho", "CZE");
    const word = plan.words.at(0) ?? panic("expected the first word");
    expect(word.leaves.decisionLeaves).toContain('"najemniho"');
    expect(word.passageLeaves).toContain('"najemniho"');
  });

  test.each([
    ["dedickeho", "CZE", undefined, "dedick"],
    ["bezduvodneho", "CZE", undefined, "bezduvodn"],
    ["najomneho", "SVK", undefined, "najomn"],
    ["indenizacao", "EU", "pt", "indeniz"],
  ] as const)(
    "%s reaches %s's folded stem",
    (text, jurisdiction, language, stem) => {
      const plan = planFor(text, jurisdiction, language);
      expect(plan.words.at(0)?.leaves.decisionLeaves).toContain(
        `decision_terms:"${stem}"`,
      );
    },
  );

  test("a word typed in letters is held by a decision that prints the letters", () => {
    const shaped = shapeOf({
      text: "dluh na  x y z q",
      functionWords: new Set(["na"]),
    });
    const shape =
      shaped.type === "ranked" ? shaped : panic("expected a ranked shape");
    const plan = planRankedSearch(shape, {
      fields: caseLawCorpusQueryFields({
        generation: "case_law_v11",
        jurisdiction: "CZE",
        language: undefined,
      }),
      legalAlternatives: null,
      filterClauses: [],
    });
    expect(plan.words.map(({ term }) => term)).toEqual(["dluh", "xyzq"]);
    const { leaves, passageLeaves } =
      plan.words.at(1) ?? panic("expected the second word");
    expect(leaves.decisionLeaves).toContain('decision_terms:"xyzq"');
    // One leaf asks for all the letters: a decision holding them holds the
    // word, and one holding a single letter does not.
    const together = leaves.decisionLeaves.filter((leaf) =>
      leaf.includes('decision_terms:"x"'),
    );
    expect(together).toHaveLength(1);
    for (const letter of "xyzq") {
      expect(together.at(0)).toContain(`decision_terms:"${letter}"`);
    }
    expect(together.at(0)?.match(/\) AND \(/gu)).toHaveLength(3);
    expect(passageLeaves).toContain('"xyzq"');
    expect(passageLeaves.at(-1)?.match(/\) AND \(/gu)).toHaveLength(3);
    for (const query of [plan.allWordsQuery(""), plan.wordQuery(1, "")]) {
      expect(query).toContain(together.at(0) ?? panic("expected the letters"));
    }
  });

  test("the same word typed with its diacritics keeps every leaf it had", () => {
    const plan = planFor("nájemního", "CZE");
    const leaves = plan.words.at(0)?.leaves.decisionLeaves ?? [];
    expect(leaves).toEqual([
      ...new Set([
        'decision_terms:"nájemního"',
        `decision_terms:"${stemLegalTerm("nájemního", "cs")}"`,
        `decision_terms:"${stemLegalTerm("nájemního", "en")}"`,
      ]),
      '"nájemního"',
    ]);
  });
});

describe("the opening clause of a generation that maps the passage kind", () => {
  const shaped = shapeOf({ text: "fair use", jurisdiction: "USA" });
  const shape =
    shaped.type === "ranked" ? shaped : panic("expected a ranked shape");
  const planAt = (generation: string) =>
    planRankedSearch(shape, {
      fields: caseLawCorpusQueryFields({
        generation,
        jurisdiction: "USA",
        language: undefined,
      }),
      legalAlternatives: null,
      filterClauses: ['court:"Supreme Court of the United States"'],
    });
  const requestsOf = (plan: ReturnType<typeof planAt>) => [
    JSON.stringify(plan.scanQuery),
    plan.allWordsQuery(plan.scope),
    plan.wordQuery(0, plan.scope),
    plan.partialQuery,
  ];

  test("every request for opening passages requires the tagged kind", () => {
    for (const request of requestsOf(planAt("case_law_v13"))) {
      expect(request).toContain("passage_kind:opening");
      expect(request).not.toContain("is_opening");
    }
  });

  test("a generation without the kind is sent the flag and nothing new", () => {
    for (const request of requestsOf(planAt("case_law_v11"))) {
      expect(request).toContain("is_opening:true");
      expect(request).not.toContain("passage_kind");
    }
  });

  test("the generations differ in the opening clause alone", () => {
    expect(
      requestsOf(planAt("case_law_v13")).map((request) =>
        request.replaceAll("passage_kind:opening", "is_opening:true"),
      ),
    ).toEqual(requestsOf(planAt("case_law_v11")));
  });
});

describe("a decision whose decision field the projection cut", () => {
  const shaped = shapeOf({ text: "zástava hypotéka", jurisdiction: "CZE" });
  const shape =
    shaped.type === "ranked" ? shaped : panic("expected a ranked shape");
  const plan = planRankedSearch(shape, {
    fields: caseLawCorpusQueryFields({
      generation: "case_law_v11",
      jurisdiction: "CZE",
      language: undefined,
    }),
    legalAlternatives: null,
    filterClauses: [],
  });
  const revision = createSafeId<"corpusIndexProjectionIntent">();
  const read = (held: readonly number[]) =>
    new Map([["cut", { revision, held: new Set(held) }]]);

  test("its passages are asked for each word, typed and stemmed", () => {
    expect(plan.partialQuery).toBe(
      "is_opening:true AND decision_terms_partial:true",
    );
    // Under every language Czech decisions are declared in. Typed with its
    // diacritics, the word asks for its stems as written and nothing more.
    const leaves = [
      ...new Set([
        '"hypotéka"',
        `text_stem:"${stemLegalTerm("hypotéka", "cs")}"`,
        `text_stem:"${stemLegalTerm("hypotéka", "en")}"`,
      ]),
    ];
    expect(plan.passageWordQuery(1)).toBe(`(${leaves.join(" OR ")})`);
    // Not scoped to the opening passage: the cut words are on the others.
    expect(plan.passageWordQuery(1)).not.toContain("is_opening");
  });

  test("a word its passages hold is matched though its decision field lacks it", () => {
    const terms = rankedHitTerms({
      plan,
      words: { decisionField: read([0]), cutDecisions: read([1]) },
      pinnedIds: new Set(),
    })("cut", revision);
    expect(terms).toEqual({
      matchedTerms: ["zástava", "hypotéka"],
      missingTerms: [],
    });
  });

  test("a word neither holds stays missing, and an uncut decision answers from its field alone", () => {
    expect(
      rankedHitTerms({
        plan,
        words: { decisionField: read([0]), cutDecisions: read([]) },
        pinnedIds: new Set(),
      })("cut", revision),
    ).toEqual({ matchedTerms: ["zástava"], missingTerms: ["hypotéka"] });
    expect(
      rankedHitTerms({
        plan,
        words: { decisionField: read([0]), cutDecisions: new Map() },
        pinnedIds: new Set(),
      })("cut", revision),
    ).toEqual({ matchedTerms: ["zástava"], missingTerms: ["hypotéka"] });
  });
});

describe("a ranked page whose words could not be read", () => {
  test("answers a budget-ended read as the public-read timeout the tools continue", () => {
    const answer = pageWordsRefusal(
      publicReadTimeoutRefusal(new Error("budget")),
    );
    expect(answer.code).toBe(503);
    expect(answer.response).toMatchObject({
      code: PUBLIC_READ_TIMEOUT_CODE,
      retryable: true,
    });
  });

  test("answers any other failure as the index being unavailable, never a page without its words", () => {
    const answer = pageWordsRefusal(
      new HandlerError({
        status: 502,
        code: "internal_error",
        message: "Search term coverage is invalid",
      }),
    );
    expect(answer.code).toBe(503);
    expect(answer.response).toMatchObject({
      code: SEARCH_INDEX_UNAVAILABLE_CODE,
    });
  });
});

describe("which counts the engine may take", () => {
  const body = { country: "CZE", query: "nájem kauce" } as const;

  test("a request filtered only by corpus fields is counted", () => {
    expect(
      aggregationsApplyEveryFilter({ ...body, court: "NS" }, undefined),
    ).toBe(true);
  });

  test("a filter only the rows apply is not", () => {
    // Category, legal sentence, docket registers, senate: each is decided per
    // row, so an engine count under the request would count past it.
    expect(
      aggregationsApplyEveryFilter({ ...body, category: "civil" }, undefined),
    ).toBe(false);
    expect(
      aggregationsApplyEveryFilter(
        { ...body, hasLegalSentence: true },
        undefined,
      ),
    ).toBe(false);
    expect(
      aggregationsApplyEveryFilter(
        { ...body, docketRegisters: ["Cdo"] },
        undefined,
      ),
    ).toBe(false);
    expect(
      aggregationsApplyEveryFilter({ ...body, senate: 29 }, undefined),
    ).toBe(false);
  });

  test("a provision is counted only where the engine applies its whole filter", () => {
    const provision = { work: "89/2012 Sb.", anchor: "par_2910" };
    const keyFilter = {
      field: "provision_keys",
      key: "89/2012 Sb.|par_2910",
    } as const;
    expect(
      aggregationsApplyEveryFilter(
        { ...body, provision },
        { ...keyFilter, type: "section" },
      ),
    ).toBe(true);
    // A key that only narrows leaves the rest to the links.
    expect(
      aggregationsApplyEveryFilter(
        { ...body, provision },
        { ...keyFilter, type: "narrowing" },
      ),
    ).toBe(false);
    // A named key with no link filter is the engine's own.
    expect(
      aggregationsApplyEveryFilter(
        { country: "USA", query: "disparate treatment" },
        { field: "provision_keys", key: "42 U.S.C. 1983|s1983", type: "named" },
      ),
    ).toBe(true);
    // No key: the links check the candidates within the window.
    expect(
      aggregationsApplyEveryFilter({ ...body, provision }, undefined),
    ).toBe(false);
    // A citing set is the engine's own filter.
    expect(
      aggregationsApplyEveryFilter(
        { ...body, provision, provisionDecisionIds: [] },
        undefined,
      ),
    ).toBe(true);
  });
});

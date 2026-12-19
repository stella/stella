import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import * as v from "valibot";

import { stemLegalTerm } from "@stll/legal-morphology/stem";
import { assertProperty } from "@stll/property-testing";
import { sha256Hex } from "@stll/sha256/bun";

import { createSafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexDecisionTerms,
} from "@/api/lib/legal-search/corpus-index-manifest";
import { caseLawCorpusQueryFields } from "@/api/lib/legal-search/corpus-index-read-contract";
import {
  DECISION_RANKING_ARMS,
  type DecisionRankingArm,
  minimumWordsHeld,
} from "@/api/lib/legal-search/corpus-ranked-decision-query";
import {
  PUBLIC_READ_TIMEOUT_CODE,
  publicReadTimeoutRefusal,
} from "@/api/lib/legal-search/public-read-timeout";
import { SEARCH_INDEX_UNAVAILABLE_CODE } from "@/api/lib/legal-search/search-index-unavailable";
import { LIMITS } from "@/api/lib/limits";

import { aggregationsApplyEveryFilter } from "./search";
import {
  pageWordsRefusal,
  partialPhaseEntry,
  phaseScanOf,
  planRankedSearch,
  RANKED_FULL_MATCH,
  RANKED_SEARCH_PHASE,
  rankedCursorTargets,
  rankedHitTerms,
  rankedPageRead,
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
  test("a relevance search on a generation with the decision field does, its partial phase under the half arm", () => {
    expect(shapeOf({})).toMatchObject({
      type: "ranked",
      partials: { type: "ranked", arm: "half" },
    });
    expect(shapeOf({ strict: true })).toMatchObject({
      type: "ranked",
      fullMatch: RANKED_FULL_MATCH.typedWords,
      partials: { type: "none" },
    });
    expect(shapeOf({})).toMatchObject({
      fullMatch: RANKED_FULL_MATCH.subjectWords,
    });
  });

  test("a one-word search has no partial phase: holding some of one word is holding it", () => {
    expect(shapeOf({ text: "loajalita" })).toMatchObject({
      type: "ranked",
      partials: { type: "none" },
    });
    // A function word is not a subject word: the request still has one.
    expect(
      shapeOf({ text: "loajalita a", functionWords: new Set(["a"]) }),
    ).toMatchObject({ type: "ranked", partials: { type: "none" } });
  });

  test("a caller comparing arms sets the partial arm; strict still ends at every word", () => {
    expect(shapeOf({ unstrictArm: "any" })).toMatchObject({
      type: "ranked",
      partials: { type: "ranked", arm: "any" },
    });
    expect(shapeOf({ unstrictArm: "any", strict: true })).toMatchObject({
      type: "ranked",
      partials: { type: "none" },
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

  test("each phase is its own cursor identity, and the partial arm is part of it", () => {
    const targetsOf = (overrides: Parameters<typeof shapeOf>[0]) => {
      const targets = rankedCursorTargets("target", shapeOf(overrides));
      return targets.type === "ranked"
        ? targets
        : panic("expected ranked targets");
    };
    const unstrict = targetsOf({});
    const strict = targetsOf({ strict: true });
    // `strict` requires function words and reads no alternatives: its full
    // matches are another set, which a default cursor does not continue.
    expect(unstrict.allWords).not.toBe(strict.allWords);
    expect(strict.partials).toBeNull();
    const partials = unstrict.partials ?? panic("expected a partial phase");
    expect(
      new Set([unstrict.allWords, partials.continued, partials.start]).size,
    ).toBe(3);
    expect(partials.continued).not.toBe(
      targetsOf({ unstrictArm: "any" }).partials?.continued,
    );
    for (const target of [
      unstrict.allWords,
      partials.continued,
      partials.start,
    ]) {
      expect(target).toMatch(/^[0-9a-f]{32}$/u);
    }
    expect(rankedCursorTargets("target", { type: "passages" })).toEqual({
      type: "passages",
      target: "target",
    });
  });

  test("a cursor names the phase it continues, and one no phase issued is stale", () => {
    const issued = rankedCursorTargets("target", shapeOf({}));
    const targets =
      issued.type === "ranked" ? issued : panic("expected ranked phases");
    const partials = targets.partials ?? panic("expected a partial phase");
    expect(rankedPageRead(null, targets)).toEqual({
      type: "ranked",
      phase: RANKED_SEARCH_PHASE.allWords,
      from: "start",
      target: targets.allWords,
    });
    expect(rankedPageRead({ target: targets.allWords }, targets)).toEqual({
      type: "ranked",
      phase: RANKED_SEARCH_PHASE.allWords,
      from: "cursor",
      target: targets.allWords,
    });
    // Started or continued, a partial page's own cursor continues it.
    expect(rankedPageRead({ target: partials.start }, targets)).toEqual({
      type: "ranked",
      phase: RANKED_SEARCH_PHASE.partials,
      from: "start",
      target: partials.continued,
    });
    expect(rankedPageRead({ target: partials.continued }, targets)).toEqual({
      type: "ranked",
      phase: RANKED_SEARCH_PHASE.partials,
      from: "cursor",
      target: partials.continued,
    });
    expect(rankedPageRead({ target: "other" }, targets)).toBeNull();
    // A strict request has no partial phase to continue.
    expect(
      rankedPageRead(
        { target: partials.continued },
        rankedCursorTargets("target", shapeOf({ strict: true })),
      ),
    ).toBeNull();
  });

  test("a cursor a release before the phases issued is stale, not a boundary in either phase", () => {
    // The one target a ranked cursor pinned before the phases: the passage
    // target, then the arm and the boost, hashed in that order.
    const releasedTarget = (arm: DecisionRankingArm) =>
      sha256Hex(JSON.stringify(["target", "decision-ranking", arm, 2])).slice(
        0,
        32,
      );
    const shapes = [
      ...DECISION_RANKING_ARMS.map((unstrictArm) => shapeOf({ unstrictArm })),
      shapeOf({ strict: true }),
      shapeOf({ text: "loajalita" }),
    ];
    for (const shape of shapes) {
      const targets = rankedCursorTargets("target", shape);
      for (const arm of DECISION_RANKING_ARMS) {
        expect(
          rankedPageRead({ target: releasedTarget(arm) }, targets),
        ).toBeNull();
      }
    }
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

  const scanParts = (query: unknown) =>
    v.parse(
      v.object({
        bool: v.object({
          filter: v.tuple([
            v.object({ query_string: v.object({ query: v.string() }) }),
          ]),
          should: v.array(v.unknown()),
          minimum_should_match: v.number(),
        }),
      }),
      query,
    ).bool;

  test("scope filters each scan, and the words are its should clauses", () => {
    const partials =
      plan.partials.type === "ranked"
        ? plan.partials
        : panic("expected a partial phase");
    for (const [scan, arm] of [
      [plan.allWordsScan, "all"],
      [partials.scan, partials.arm],
    ] as const) {
      const bool = scanParts(scan.query);
      expect(bool.minimum_should_match).toBe(
        minimumWordsHeld(arm, plan.words.length),
      );
      const [{ query_string: scope }] = bool.filter;
      expect(scope.query).toContain("is_opening:true");
      expect(scope.query).toContain("Nejvyšší soud");
      expect(bool.should).toHaveLength(plan.words.length);
      expect(JSON.stringify(scan)).not.toContain("undefined");
    }
  });

  test("the partial scan leaves out every decision the all-words scan holds", () => {
    const partials =
      plan.partials.type === "ranked"
        ? plan.partials
        : panic("expected a partial phase");
    const [{ query_string: allWords }] = scanParts(
      plan.allWordsScan.query,
    ).filter;
    const [{ query_string: partial }] = scanParts(partials.scan.query).filter;
    // The same scope, then the all-words set excluded: the two phases never
    // share a decision. The excluded set is the one the total counts.
    const everyWord = plan
      .allWordsQuery("")
      .slice("(is_opening:true) AND ".length);
    expect(partial.query).toBe(`${allWords.query} AND NOT ${everyWord}`);
    for (const from of ["start", "cursor"] as const) {
      expect(
        phaseScanOf(plan, {
          type: "ranked",
          phase: "partials",
          from,
          target: "t",
        }),
      ).toBe(partials.scan);
      expect(
        phaseScanOf(plan, {
          type: "ranked",
          phase: "all_words",
          from,
          target: "t",
        }),
      ).toBe(plan.allWordsScan);
    }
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
    JSON.stringify(plan.allWordsScan),
    JSON.stringify(plan.partials),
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
    expect(aggregationsApplyEveryFilter({ ...body, court: "NS" })).toBe(true);
  });

  test("a filter only the rows apply is not", () => {
    // Category, legal sentence, docket registers, senate: each is decided per
    // row, so an engine count under the request would count past it.
    expect(aggregationsApplyEveryFilter({ ...body, category: "civil" })).toBe(
      false,
    );
    expect(
      aggregationsApplyEveryFilter({ ...body, hasLegalSentence: true }),
    ).toBe(false);
    expect(
      aggregationsApplyEveryFilter({ ...body, docketRegisters: ["Cdo"] }),
    ).toBe(false);
    expect(aggregationsApplyEveryFilter({ ...body, senate: 29 })).toBe(false);
  });
});

describe("a ranked search paged through both phases", () => {
  const shaped = shapeOf({});
  const plan = planRankedSearch(
    shaped.type === "ranked" ? shaped : panic("expected a ranked shape"),
    {
      fields: caseLawCorpusQueryFields({
        generation: "case_law_v11",
        jurisdiction: "CZE",
        language: undefined,
      }),
      legalAlternatives: null,
      filterClauses: [],
    },
  );
  const targets = rankedCursorTargets("target", shaped);

  type Decision = {
    id: string;
    /** Whether it holds every word: which scan admits it. */
    tier: "all_terms" | "some_terms";
    /** Its engine score, which may rank a partial decision above a full one. */
    score: number;
  };
  /** Where a page of one scan resumes: its target and position. */
  type Cursor = { target: string; position: number };

  /** One scan's page: its slice from the cursor, `skip` results in. */
  const scanPage = (
    ranked: readonly Decision[],
    {
      position,
      skip,
      limit,
    }: { position: number; skip: number; limit: number },
  ) => {
    const start = Math.min(position + skip, ranked.length);
    const end = Math.min(start + limit, ranked.length);
    const nextCursor = end < ranked.length ? end : null;
    return {
      pageRanked: ranked.slice(start, end),
      passed: start - position,
      // No decision here has another version: no group to carry.
      stop:
        nextCursor === null
          ? { type: "exhausted" as const, groups: [] }
          : {
              type: "continues" as const,
              cursor: {
                score: 0,
                id: "",
                sort: "relevance" as const,
                windowStart: 0,
              },
            },
      nextCursor,
      paginationOutcome: { type: "complete" },
      reach: "reached" as const,
    };
  };

  /** One page, read as the handler reads it: its scan, then any partial phase. */
  const readPage = (
    scans: Record<"all_words" | "partials", readonly Decision[]>,
    {
      cursor,
      offset,
      limit,
    }: { cursor: Cursor | null; offset: number; limit: number },
  ): { hits: Decision[]; next: Cursor | null } => {
    const read =
      rankedPageRead(
        cursor === null ? null : { target: cursor.target },
        targets,
      ) ?? panic("a cursor the search issued is stale");
    if (read.type !== "ranked") {
      return panic("expected a ranked read");
    }
    const scanned = scanPage(scans[read.phase], {
      // A page that starts its phase reads it from the top.
      position: read.from === "start" ? 0 : (cursor?.position ?? 0),
      skip: offset,
      limit,
    });
    const entry = partialPhaseEntry({
      plan,
      read,
      targets,
      scanned,
      limit,
      offset,
    });
    if (entry === null) {
      return {
        hits: scanned.pageRanked,
        next:
          scanned.nextCursor === null
            ? null
            : { target: read.target, position: scanned.nextCursor },
      };
    }
    if (entry.type === "past_exclusion_bound") {
      return panic("No group is carried here");
    }
    if (entry.type === "next_page") {
      return {
        hits: scanned.pageRanked,
        next: { target: entry.target, position: 0 },
      };
    }
    const partials = scanPage(scans.partials, {
      position: 0,
      skip: entry.skip,
      limit: entry.needed,
    });
    return {
      hits: [...scanned.pageRanked, ...partials.pageRanked],
      next:
        partials.nextCursor === null
          ? null
          : { target: entry.target, position: partials.nextCursor },
    };
  };

  const decisions = fc
    .uniqueArray(
      fc.record({
        id: fc.uuid(),
        tier: fc.constantFrom("all_terms" as const, "some_terms" as const),
        score: fc.double({ min: 0, max: 100, noNaN: true }),
      }),
      { selector: ({ id }) => id, maxLength: 40 },
    )
    .map((generated) => {
      const ranked = generated.toSorted(
        (left, right) => right.score - left.score,
      );
      return {
        all_words: ranked.filter(({ tier }) => tier === "all_terms"),
        partials: ranked.filter(({ tier }) => tier === "some_terms"),
      };
    });

  test("no partial match precedes a full one, across pages by cursor or by offset, and none is lost or repeated", () => {
    assertProperty(
      "no partial match precedes a full one, across pages by cursor or by offset, and none is lost or repeated",
      fc.property(
        decisions,
        fc.integer({ min: 1, max: 12 }),
        (scans, limit) => {
          const expected = [...scans.all_words, ...scans.partials];
          const walked: Decision[] = [];
          let cursor: Cursor | null = null;
          // One page past the results: a page that ended full still hands on
          // the cursor that starts the partial phase.
          for (let page = 0; page <= expected.length + 1; page += 1) {
            const read = readPage(scans, { cursor, offset: 0, limit });
            walked.push(...read.hits);
            cursor = read.next;
            if (cursor === null) {
              break;
            }
          }
          expect(cursor).toBeNull();
          expect(walked.map(({ id }) => id)).toEqual(
            expected.map(({ id }) => id),
          );
          const firstPartial = walked.findIndex(
            ({ tier }) => tier === "some_terms",
          );
          expect(
            walked
              .slice(firstPartial === -1 ? walked.length : firstPartial)
              .every(({ tier }) => tier === "some_terms"),
          ).toBe(true);
          for (let offset = 0; offset <= expected.length; offset += limit) {
            expect(
              readPage(scans, { cursor: null, offset, limit }).hits.map(
                ({ id }) => id,
              ),
            ).toEqual(
              expected.slice(offset, offset + limit).map(({ id }) => id),
            );
          }
        },
      ),
    );
  });

  test("a full match below a partial one in score still comes first", () => {
    // The production case: a decision missing one word outscores one holding
    // them all on its rarer words.
    const full = { id: "full", tier: "all_terms", score: 1 } as const;
    const partial = { id: "partial", tier: "some_terms", score: 9 } as const;
    expect(
      readPage(
        { all_words: [full], partials: [partial] },
        { cursor: null, offset: 0, limit: 10 },
      ).hits.map(({ id }) => id),
    ).toEqual(["full", "partial"]);
  });

  test("a page whose all-words scan a budget stopped does not enter the partial phase", () => {
    const read = rankedPageRead(null, targets);
    expect(
      partialPhaseEntry({
        plan,
        read: read ?? panic("expected a read"),
        targets,
        scanned: {
          pageRanked: [],
          passed: 0,
          stop: { type: "budget", budget: "passage" },
          nextCursor: null,
          paginationOutcome: { type: "truncated", reason: "scan_budget" },
          reach: "scan_budget",
        },
        limit: 10,
        offset: 0,
      }),
    ).toBeNull();
  });

  test("the partial phase leaves out the groups the all-words phase showed, or does not follow past what a cursor carries", () => {
    const read = rankedPageRead(null, targets) ?? panic("expected a read");
    const entryAfter = (
      groups: readonly string[] | null,
      shown: readonly unknown[],
    ) =>
      partialPhaseEntry({
        plan,
        read,
        targets,
        scanned: {
          pageRanked: shown,
          passed: 0,
          stop: { type: "exhausted", groups },
          nextCursor: null,
          paginationOutcome: { type: "complete" },
          reach: "reached",
        },
        limit: 2,
        offset: 0,
      });

    expect(entryAfter(["aaaaaa"], ["one"])).toMatchObject({
      type: "fill",
      excludedGroups: ["aaaaaa"],
    });
    expect(entryAfter(["aaaaaa", "bbbbbb"], ["one", "two"])).toMatchObject({
      type: "next_page",
      excludedGroups: ["aaaaaa", "bbbbbb"],
    });
    expect(entryAfter(null, ["one"])).toEqual({
      type: "past_exclusion_bound",
    });
  });
});

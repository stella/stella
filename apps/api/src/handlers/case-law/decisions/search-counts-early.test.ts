import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexDecisionTerms,
} from "@/api/lib/legal-search/corpus-index-manifest";
import { caseLawCorpusQueryFields } from "@/api/lib/legal-search/corpus-index-read-contract";
import {
  searchCaseLawArgs,
  searchCaseLawCallProfile,
} from "@/api/mcp/stella-tools-case-law-helpers";
import { installRecordingLogger } from "@/api/tests/helpers/recording-telemetry";

import { startCountsBesideScan } from "./search";
import { planRankedSearch, rankedSearchShape } from "./search-ranked";
import {
  recordCaseLawSearchCall,
  SEARCH_CALL_OUTCOME,
  SEARCH_CALL_SURFACE,
} from "./search-telemetry";

const shape = rankedSearchShape({
  decisionTerms: corpusIndexDecisionTerms(CORPUS_INDEX_MANIFESTS.case_law_v11),
  text: "zástava hypotéka",
  sort: "relevance",
  strict: false,
  functionWords: null,
  queryVariant: "off",
  jurisdiction: "CZE",
});
const PLAN = planRankedSearch(
  shape.type === "ranked" ? shape : panic("expected a ranked shape"),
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

/** Whether the counts started beside the scan, inside a call of these phrasings. */
const startedIn = async (queries: string[] | null) => {
  let started = 0;
  const read = () => async () => {
    started += 1;
    return await Promise.resolve(0);
  };
  const start = async () => {
    using step = startCountsBesideScan(PLAN, read);
    await (step?.settle({ budgetMs: 1000 }) ?? Promise.resolve(null));
    return step !== null;
  };
  if (queries === null) {
    return { early: await start(), started };
  }
  const recording = installRecordingLogger();
  try {
    const early = await recordCaseLawSearchCall({
      surface: SEARCH_CALL_SURFACE.mcp,
      profile: searchCaseLawCallProfile(
        v.parse(searchCaseLawArgs, { queries, country: "CZE" }),
      ),
      country: "CZE",
      outcomeOf: () => SEARCH_CALL_OUTCOME.hit,
      run: start,
    });
    return { early, started };
  } finally {
    recording.restore();
  }
};

describe("which searches start their counts beside the scan", () => {
  test("a call of one phrasing starts them", async () => {
    expect(await startedIn(["zástava hypotéka"])).toEqual({
      early: true,
      started: 1,
    });
  });

  test.each([
    ["three phrasings", ["zástava hypotéka", "zástava", "hypotéka"]],
    ["five phrasings", ["a b", "c d", "e f", "g h", "i j"]],
  ])(
    "a call of %s reads them after the page, as before",
    async (_name, queries) => {
      expect(await startedIn(queries)).toEqual({ early: false, started: 0 });
    },
  );

  test("a search outside any call reads them after the page, as before", async () => {
    expect(await startedIn(null)).toEqual({ early: false, started: 0 });
  });

  test("a page without ranked counts starts nothing", async () => {
    const recording = installRecordingLogger();
    try {
      const step = await recordCaseLawSearchCall({
        surface: SEARCH_CALL_SURFACE.mcp,
        profile: searchCaseLawCallProfile(
          v.parse(searchCaseLawArgs, {
            queries: ["zástava hypotéka"],
            country: "CZE",
          }),
        ),
        country: "CZE",
        outcomeOf: () => SEARCH_CALL_OUTCOME.hit,
        run: async () =>
          await Promise.resolve(
            startCountsBesideScan(
              null,
              () => async () => await Promise.resolve(0),
            ),
          ),
      });
      expect(step).toBeNull();
    } finally {
      recording.restore();
    }
  });
});

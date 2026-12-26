import { panic, Result } from "better-result";
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";

import { envBase } from "@/api/env-base";
import { searchCorpusIndexDecisions } from "@/api/handlers/case-law/decisions/search";
import { createSafeId } from "@/api/lib/branded-types";
import { resetPublicCaseLawConfigForTesting } from "@/api/lib/case-law/public-case-law-config";
import { getCorpusIndexClient } from "@/api/lib/legal-search/corpus-index-client";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexConfigFromManifest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import {
  CZECH_SLOVAK_DECISION_NAMES,
  type CzechSlovakDecisions,
  czechSlovakServingTarget,
  decisionNames,
  openCzechSlovakDecisions,
} from "@/api/tests/helpers/czech-slovak-decisions";

/**
 * Czech and Slovak words typed with and without their diacritics, against
 * the engine itself: whether "promlceni" finds "promlčení" is decided by the
 * index's own tokenizer, which no scripted engine can show.
 *
 * Opt-in: set STELLA_RUN_CORPUS_ENGINE_TESTS=true with the engine the q09
 * manifest pins serving the endpoints the test environment configures. The
 * suite creates and deletes its own index; Postgres is PGlite.
 */
const runEngineTests = process.env["STELLA_RUN_CORPUS_ENGINE_TESTS"] === "true";

const ENGINE_TIMEOUT_MS = 120_000;
// timeout: builds the PGlite schema and the engine's index; each search is
// real engine round trips.
setDefaultTimeout(ENGINE_TIMEOUT_MS);

const MANIFEST = CORPUS_INDEX_MANIFESTS.case_law_v10;
/** One index of its own for both countries, deleted at the end. */
const INDEX_ID = `case_law_v10_diacritics_${createSafeId<"corpusIndexProjectionIntent">().replaceAll("-", "")}`;
const engine = getCorpusIndexClient(MANIFEST.cluster);

type Request = Parameters<typeof searchCorpusIndexDecisions>[0]["body"] & {
  country: "CZE" | "SVK";
};

describe.skipIf(!runEngineTests)(
  "Czech and Slovak words against the engine",
  () => {
    let decisions: CzechSlovakDecisions;

    beforeAll(async () => {
      decisions = await openCzechSlovakDecisions(MANIFEST);
      resetPublicCaseLawConfigForTesting(decisions.caseLawDb);
      const created = await engine.createIndex(
        corpusIndexConfigFromManifest(MANIFEST, INDEX_ID),
        "unobserved",
      );
      if (created.isErr()) {
        panic("The index was not created", created.error);
      }
      const endpoint =
        envBase.CORPUS_INDEX_Q09_ENDPOINT ??
        envBase.CORPUS_INDEX_Q09_SEARCH_ENDPOINT;
      const lines = CZECH_SLOVAK_DECISION_NAMES.flatMap((name) =>
        decisions.documentsOf(name),
      ).map((document) => `${JSON.stringify(document)}\n`);
      const response = await fetch(
        `${String(endpoint)}/api/v1/${INDEX_ID}/ingest?commit=force`,
        {
          method: "POST",
          headers: { "content-type": "application/x-ndjson" },
          body: lines.join(""),
          signal: AbortSignal.timeout(ENGINE_TIMEOUT_MS),
        },
      );
      if (!response.ok) {
        panic(`The index took no documents: ${String(response.status)}`);
      }
    });

    afterAll(async () => {
      resetPublicCaseLawConfigForTesting();
      const deleted = await engine.deleteIndex(INDEX_ID, "unobserved");
      await decisions.close();
      if (deleted.isErr()) {
        panic("The index was not deleted", deleted.error);
      }
    });

    const search = async (body: Request) => {
      const target = czechSlovakServingTarget(MANIFEST, body.country);
      const page = await searchCorpusIndexDecisions({
        body,
        caseLawDb: decisions.caseLawDb,
        observer: "unobserved",
        dependencies: {
          configuredVariant: "off",
          readServingTarget: async () =>
            await Promise.resolve(
              Result.ok({
                ...target,
                route: { ...target.route, indexId: INDEX_ID },
              }),
            ),
        },
      });
      return "hits" in page
        ? page
        : panic("Expected a page of decisions", page);
    };

    test.each(["promlčení", "promlceni", "PROMLČENÍ", "Promlceni"])(
      "%s finds the Czech decisions, newest first",
      async (query) => {
        const page = await search({ country: "CZE", query, sort: "newest" });
        expect(decisionNames(page.hits)).toEqual([
          "supremeOrder",
          "supremeJudgment",
          "constitutionalFinding",
          "regionalOrder",
          "regionalJudgment",
        ]);
      },
    );

    test.each(["premlčanie", "premlcanie", "PREMLČANIE"])(
      "%s finds the Slovak decisions, newest first",
      async (query) => {
        const page = await search({ country: "SVK", query, sort: "newest" });
        expect(decisionNames(page.hits)).toEqual([
          "slovakOrder",
          "slovakJudgment",
          "slovakRegional",
        ]);
      },
    );

    test("filters by the court, the day and the type as the index holds them", async () => {
      const czech = await search({
        country: "CZE",
        query: "promlceni",
        court: "Nejvyšší soud",
        dateFrom: "2023-01-01",
        dateTo: "2023-03-10",
        decisionType: "rozsudek",
      });
      expect(decisionNames(czech.hits)).toEqual(["supremeJudgment"]);
      const slovak = await search({
        country: "SVK",
        query: "premlcanie",
        decisionType: "uznesenie",
      });
      expect(decisionNames(slovak.hits)).toEqual(["slovakOrder"]);
    });

    test("equal decisions are each listed once over the page boundaries", async () => {
      const listed: string[] = [];
      let cursor: string | undefined;
      for (let pages = 1; ; pages += 1) {
        const page = await search({
          country: "CZE",
          query: "uschove",
          limit: 2,
          ...(cursor === undefined ? {} : { cursor }),
        });
        listed.push(...decisionNames(page.hits));
        if (page.nextCursor === null) {
          expect(pages).toBe(3);
          break;
        }
        cursor = page.nextCursor;
      }
      expect(listed.toSorted()).toEqual([
        "equalA",
        "equalB",
        "equalC",
        "equalD",
        "equalE",
      ]);
    });
  },
);

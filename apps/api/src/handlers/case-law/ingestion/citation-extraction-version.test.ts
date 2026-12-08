import { expect, test } from "bun:test";

import { EMPTY_AST } from "@stll/case-law-ingestion-core/ingestion-types";
import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";

import {
  CASE_LAW_CITATION_EXTRACTION_VERSION,
  citationExtractionVersionOf,
} from "@/api/handlers/case-law/ingestion/citation-extraction-version";
import { plannedReplayCitations } from "@/api/handlers/case-law/ingestion/replay-citations";
import { createSafeId } from "@/api/lib/branded-types";
import { splitStoredDecisionTextMetadata } from "@/api/lib/case-law/decision-text";

// The writer stamps the citation version exactly when the replay's reading
// plans a rewritten graph, and the replay proof asks for the version only
// then: a write that records none is never read as stale for lacking it.

const observation = (country: string) =>
  plainTextIngestionResult({
    caseNumber: "1 As 1/2025-10",
    court: "Nejvyšší správní soud",
    ...(country === "USA" ? { courtId: "scotus" } : {}),
    country,
    language: country === "CZE" ? "cs" : "en",
    ...splitStoredDecisionTextMetadata({}),
    rawHash: "fixture-raw-hash",
    parserVersion: 1,
    fulltext: "The court follows its earlier ruling.",
    documentAst: EMPTY_AST,
  });

const plannedType = (country: string, incomingCarriesDocument: boolean) =>
  plannedReplayCitations({
    citingDecisionId: createSafeId<"caseLawDecision">(),
    incomingCarriesDocument,
    input: observation(country),
    projection: { citations: [], sections: [] },
  }).type;

test("a write records the citation version exactly when the replay plans a rewritten graph", () => {
  for (const country of ["CZE", "EU", "USA"]) {
    for (const incomingCarriesDocument of [true, false]) {
      const rewrites = incomingCarriesDocument && country !== "USA";
      expect({
        country,
        incomingCarriesDocument,
        stamped: citationExtractionVersionOf({
          country,
          incomingCarriesDocument,
        }),
        planned: plannedType(country, incomingCarriesDocument),
      }).toEqual({
        country,
        incomingCarriesDocument,
        // A refresh that carries no document keeps the stored graph, and a
        // US decision's reporter citations are its document's annotations.
        stamped: rewrites ? CASE_LAW_CITATION_EXTRACTION_VERSION : null,
        planned: rewrites ? "rewritten" : "untouched",
      });
    }
  }
});

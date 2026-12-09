import { describe, expect, test } from "bun:test";

import { US_REPORTER_JURISDICTION } from "@stll/api-contract/us-reporter-citation";

import { writeRewritesCitations } from "@/api/handlers/case-law/ingestion/citation-extraction-version";
import {
  CITATION_MODE,
  citationModeOf,
} from "@/api/handlers/case-law/ingestion/citation-mode";

describe("citation mode", () => {
  test("US reporter citations live in the document's annotations only", () => {
    expect(citationModeOf(US_REPORTER_JURISDICTION)).toBe(
      CITATION_MODE.ANNOTATION_ONLY,
    );
  });

  test.each(["CZE", "SVK", "AUT", "DEU", "EU", "GBR", "usa"])(
    "%s keeps its citations in the graph",
    (country) => {
      expect(citationModeOf(country)).toBe(CITATION_MODE.GRAPH);
    },
  );

  test.each([US_REPORTER_JURISDICTION, "CZE"])(
    "a write rewrites %s's graph exactly when its mode is the graph",
    (country) => {
      for (const incomingCarriesDocument of [true, false]) {
        expect(
          writeRewritesCitations({ country, incomingCarriesDocument }),
        ).toBe(
          incomingCarriesDocument &&
            citationModeOf(country) === CITATION_MODE.GRAPH,
        );
      }
    },
  );
});

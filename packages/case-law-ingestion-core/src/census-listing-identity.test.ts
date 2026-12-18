import { describe, expect, test } from "bun:test";

import { censusListingEvidenceKey } from "./census-listing-identity";
import {
  LISTING_EXCLUSION_EVIDENCE,
  LISTING_EXCLUSION_REASON,
} from "./ingestion-types";

describe("the census key of a listed row", () => {
  test("an excluded row is counted without a stored-identity lookup", () => {
    expect(
      censusListingEvidenceKey({
        type: "excluded",
        sourceDocumentId: "2f0a1d6c-9c7f-4a58-bd4a-6c1e0f7a1b23",
        reason: LISTING_EXCLUSION_REASON.NON_COURT_LISTING,
        evidence: LISTING_EXCLUSION_EVIDENCE.COURT_CODE_NONE,
      }),
    ).toBeNull();
  });

  test("a row keyed by its document is looked up by that document", () => {
    expect(
      censusListingEvidenceKey({
        type: "document",
        sourceDocumentId: "2f0a1d6c-9c7f-4a58-bd4a-6c1e0f7a1b23",
      }),
    ).toBe("document:2f0a1d6c-9c7f-4a58-bd4a-6c1e0f7a1b23");
  });
});

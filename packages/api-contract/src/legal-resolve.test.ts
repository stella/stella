import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import {
  legalResolveResponseSchema,
  servedCompleteness,
} from "./legal-resolve";

describe("legal resolve response", () => {
  test.each([
    {
      status: "resolved",
      document: {
        kind: "decision",
        appealReviews: {
          status: "not_read",
          basis: "available_corpus",
          reason: "reviews_not_extracted_check_court_register",
          reviewedBy: [],
          reviews: [],
          reviewedByTruncated: false,
          reviewsTruncated: false,
        },
        decisionId: "decision-id",
        identifier: "x",
        country: "CZE",
        caseNumber: "1 A 2/2024",
        ecli: null,
        court: "Court",
        decisionDate: null,
        language: "en",
        languageAlternates: [],
        identityMatch: "only_held",
        readerUrl: "https://example.test/decision",
        text: { status: "readable", charCount: 9000 },
      },
    },
    {
      status: "resolved",
      document: {
        kind: "decision",
        appealReviews: {
          status: "none_found",
          basis: "available_corpus",
          reason: "no_link_in_corpus",
          reviewedBy: [],
          reviews: [],
          reviewedByTruncated: false,
          reviewsTruncated: false,
        },
        decisionId: "decision-id",
        identifier: "x",
        country: "CZE",
        caseNumber: "1 A 2/2024",
        ecli: null,
        court: "Court",
        decisionDate: null,
        language: "en",
        languageAlternates: [],
        identityMatch: "only_held",
        readerUrl: "https://example.test/decision",
        text: { status: "unavailable" },
      },
    },
    ...[{}, { windowEnd: { type: "stated-until", on: "2026-01-01" } }].map(
      (window) => ({
        status: "resolved",
        document: {
          kind: "provision",
          documentId: "document-id",
          eli: "https://example.test/eli",
          country: "CZE",
          title: "Act",
          section: "12a",
          readerUrl: "https://example.test/provision",
          versionValidFrom: null,
          versionValidTo: null,
          ...window,
          inForce: { from: null, to: null },
          documentStatus: "unknown",
          wordingCheck: "date_unchecked",
          versionStatus: "date_unchecked",
          blocks: [],
        },
      }),
    ),
    {
      status: "not_found",
      basis: {
        read: "wordings",
        scope: "CZE",
        asOf: null,
        completeness: "complete",
      },
      reason: "unknown_document",
    },
    {
      status: "not_found",
      basis: {
        read: "wordings",
        scope: "CZE",
        asOf: null,
        completeness: "complete",
      },
      reason: "unknown_document",
      hint: "Use collection Zb. for 513/1991.",
    },
    {
      status: "ambiguous",
      candidates: [
        {
          decisionId: "decision-id",
          identifier: "x",
          label: "X",
          readerUrl: "https://example.test/decision",
        },
      ],
    },
    {
      status: "ambiguous",
      candidates: [],
      provisionCandidates: [
        {
          consolidationId: "consolidation-id",
          eli: "/us/usc/t28/s1932",
          title: "Judicial Panel on Multidistrict Litigation",
          section: "§ 1932",
          readerUrl: "https://example.test/legislation",
        },
      ],
      candidateSet: "truncated",
    },
    { status: "incomplete_identifier", missing: ["section"] },
    { status: "country_unavailable" },
  ])("accepts the $status envelope", (value) => {
    expect(v.safeParse(legalResolveResponseSchema, value).success).toBe(true);
  });

  test("rejects a non-text recovery hint", () => {
    expect(
      v.safeParse(legalResolveResponseSchema, {
        status: "not_found",
        basis: {
          read: "wordings",
          scope: "CZE",
          asOf: null,
          completeness: "complete",
        },
        reason: "unknown_document",
        hint: { collection: "Zb." },
      }).success,
    ).toBe(false);
  });

  test("rejects the former free-form metadata envelope", () => {
    expect(
      v.safeParse(legalResolveResponseSchema, {
        status: "resolved",
        document: {
          identifier: "x",
          country: "CZE",
          metadata: {},
        },
      }).success,
    ).toBe(false);
  });

  test.each([
    { status: "readable" },
    { status: "readable", charCount: "1200" },
    { status: "readable", charCount: 1, blocks: [] },
    { status: "readable", charCount: 1, extent: { type: "complete" } },
  ])("rejects a readable decision that is not identity only", (text) => {
    expect(
      v.safeParse(legalResolveResponseSchema, {
        status: "resolved",
        document: {
          kind: "decision",
          appealReviews: {
            status: "none_found",
            basis: "available_corpus",
            reason: "no_link_in_corpus",
            reviewedBy: [],
            reviews: [],
            reviewedByTruncated: false,
            reviewsTruncated: false,
          },
          decisionId: "decision-id",
          identifier: "x",
          country: "CZE",
          caseNumber: "1 A 2/2024",
          ecli: null,
          court: "Court",
          decisionDate: null,
          language: "en",
          languageAlternates: [],
          identityMatch: "only_held",
          readerUrl: "https://example.test/decision",
          text,
        },
      }).success,
    ).toBe(false);
  });
});

describe("the completeness of a served absence", () => {
  const basis = { read: "decision_index", scope: "CZE", asOf: null } as const;

  test.each(["complete", "partial", "unchecked"] as const)(
    "a stated %s is read as served",
    (completeness) => {
      expect(servedCompleteness({ ...basis, completeness })).toBe(completeness);
    },
  );

  test.each([undefined, null, basis, { completeness: "complete" }, "complete"])(
    "%p was not shown to be complete",
    (served) => {
      expect(servedCompleteness(served)).toBe("unchecked");
    },
  );
});

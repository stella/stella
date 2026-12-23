import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import { noDecisionReviewFound } from "@stll/api-contract/case-law-reviews";
import { DECISION_TEXT_WITHHELD_REASON } from "@stll/api-contract/case-law-text-field";
import {
  readStellaMcpAppCall,
  STELLA_MCP_APP_MIME_TYPE,
  stellaMcpAppPartSchema,
} from "@stll/api-contract/stella-mcp-app";

import { CITATION_GRAPH_RESOURCE_URI } from "../resource-uri";
import { GRAPH_TEST_CITATION_TREATMENTS } from "./citation-treatments.test-support";
import { parseCitationPage, parsePresentedCitationPage } from "./parse";
import type { CitationPage } from "./parse";

const validCitation = {
  citationId: "synthetic-citation",
  citationText: "Synthetic citation text",
  textWithheldReason: null,
  textIncompleteReason: null,
  evidenceIncompleteReason: null,
  polarityEvidence: null,
  citedPart: null,
  extractionWarnings: [],
  polarity: "unclassified",
  doctrine: null,
  decision: null,
  passage: null,
} satisfies CitationPage["citations"][number];

const validPage = {
  tracking: "partly_tracked",
  linkedOnlyByEcli: [],
  doctrineAvailability: "unavailable",
  appealReviews: noDecisionReviewFound(),
  decisionId: "synthetic-subject",
  direction: "cites",
  nextCursor: null,
  citations: [validCitation],
} satisfies CitationPage;

describe("citation page parsing", () => {
  test("a saved citation graph opens with the current text availability reason", () => {
    const unavailable = {
      ...validCitation,
      citationText: null,
      textIncompleteReason: "not_published",
    };
    const another = { ...validCitation, citationId: "another" };
    const stored = {
      ...validPage,
      citations: [unavailable, another],
    };
    const part = v.parse(stellaMcpAppPartSchema, {
      type: "ui-resource",
      toolName: "read_case_law_citations",
      toolCallId: "saved-graph",
      resource: {
        uri: CITATION_GRAPH_RESOURCE_URI,
        mimeType: STELLA_MCP_APP_MIME_TYPE,
        text: JSON.stringify({
          input: { decisionId: stored.decisionId, direction: stored.direction },
          result: { structuredContent: stored },
        }),
      },
    });
    const { structuredContent } = readStellaMcpAppCall(part).result;
    expect(parseCitationPage(structuredContent)).toBeUndefined();
    expect(parsePresentedCitationPage(structuredContent)).toEqual({
      ...stored,
      citations: [
        { ...unavailable, textIncompleteReason: "not_served" },
        another,
      ],
    });
    expect(
      parsePresentedCitationPage({ ...structuredContent, extra: true }),
    ).toBeUndefined();
  });

  test("preserves unread review coverage on a citation page", () => {
    const payload = {
      ...validPage,
      appealReviews: {
        status: "not_read",
        reason: "reviews_not_extracted_check_court_register",
        basis: "available_corpus",
        reviewedBy: [],
        reviews: [],
        reviewedByTruncated: false,
        reviewsTruncated: false,
      },
    } satisfies CitationPage;
    expect(parseCitationPage(payload)).toEqual(payload);
  });

  test("preserves the applied doctrine and polarity filters", () => {
    const payload = {
      ...validPage,
      doctrine: "limits",
      polarity: "negative",
    } satisfies CitationPage;

    expect(parseCitationPage(payload)).toEqual(payload);
  });

  test("accepts resolved docket decisions with the default identifier type omitted", () => {
    const payload = {
      ...validPage,
      citations: [
        {
          ...validCitation,
          decision: {
            url: "https://example.org/decision",
            caseNumber: "Synthetic docket",
            citationAuthority: 1,
            court: "Synthetic court",
            decisionDate: null,
            decisionId: "synthetic-target",
            decisionType: null,
            resourceName: "case-law/synthetic-target",
          },
        },
      ],
    } satisfies CitationPage;
    expect(parseCitationPage(payload)).toEqual(payload);
  });

  test("accepts the public citation shape and preserves withheld markers", () => {
    const payload = {
      ...validPage,
      citations: [
        {
          ...validCitation,
          citationText: "Synthetic text supplied with a withholding marker",
          textWithheldReason: DECISION_TEXT_WITHHELD_REASON.SOURCE_LICENCE,
          passage: {
            anchorId: "synthetic-anchor",
            text: "Synthetic excerpt supplied with a withholding marker",
            truncated: false,
            mention: "sole",
          },
        },
      ],
    } satisfies CitationPage;

    expect(parseCitationPage(payload)).toEqual(payload);
  });

  test("accepts every declared polarity, including unclassified", () => {
    for (const polarity of GRAPH_TEST_CITATION_TREATMENTS) {
      expect(
        parseCitationPage({
          ...validPage,
          citations: [{ ...validCitation, polarity }],
        })?.citations.at(0)?.polarity,
      ).toBe(polarity);
    }
  });

  test("rejects values outside the closed contract", () => {
    for (const payload of [
      {
        ...validPage,
        citations: [{ ...validCitation, polarity: "not-a-treatment" }],
      },
      {
        ...validPage,
        citations: [{ ...validCitation, extra: "not in the contract" }],
      },
      { ...validPage, direction: "incoming" },
    ]) {
      expect(parseCitationPage(payload)).toBeUndefined();
      expect(parsePresentedCitationPage(payload)).toBeUndefined();
    }
  });
});

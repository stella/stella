import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { readPublisherTextPage } from "@stll/case-law-adapters/publisher-page";
import { unreadPublisherError } from "@stll/case-law-adapters/publisher-read";
import {
  AdapterFetchError,
  ingestionStopKindOf,
} from "@stll/case-law-ingestion-core/adapter-fetch-error";
import {
  absentDecisionTextFields,
  TEXT_ABSENCE_REASON,
} from "@stll/case-law-ingestion-core/decision-text";
import { orderedDocumentFailure } from "@stll/case-law-ingestion-core/ordered-document-hold";
import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";
import { readHeldDocumentMarker } from "@stll/case-law-ingestion-core/read-outcome";
import { INGESTION_STOP_KIND } from "@stll/legal-atlas/ingestion-cycle";
import { isUnusableAnswer } from "@stll/legal-atlas/unusable-answer";

import { heldAnswerStop, unusableAnswerStop } from "./unusable-answer";

const context = { adapterKey: "test-source", cursor: "cursor-1" };

/** The page reader's own error for an answer it read. */
const pageError = (
  evidence: "expected-content-invalid" | "expected-content-missing",
) => {
  const read = readPublisherTextPage({
    ...context,
    httpStatus: 200,
    body: "<html><body><table class='results'></table></body></html>",
    inspect: () => Result.err({ type: evidence }),
    isEmpty: () => false,
  });
  if (Result.isOk(read)) {
    throw new Error("The page reader accepted a page it was told to refuse");
  }
  return read.error;
};

/** The verdict the pipeline gives a fetch that settled with this failure. */
const graded = (failure: unknown) =>
  unusableAnswerStop(ingestionStopKindOf(failure, "adapter"), failure)?.verdict;

describe("an answer the page reader found unusable", () => {
  test("is the reader's own classification, also when wrapped", () => {
    const unusable = pageError("expected-content-invalid");
    expect(unusable.classification).toBe("unusable");
    expect(graded(unusable)).toBe("unusable");
    const wrapped = new AdapterFetchError({
      ...context,
      message: "page fetch failed",
      cause: unusable,
    });
    expect(wrapped.stopKind).toBe(unusable.stopKind);
    expect(graded(wrapped)).toBe("unusable");
  });

  test("an adapter error the reader did not classify is not", () => {
    const emptyBody = unreadPublisherError({
      ...context,
      message: "search failed",
      outcome: {
        type: "unavailable",
        cause: { kind: "empty-body", status: 200 },
      },
    });
    const notFound = unreadPublisherError({
      ...context,
      message: "search failed",
      outcome: { type: "absent", evidence: "http-404" },
    });
    for (const failure of [emptyBody, notFound]) {
      expect(ingestionStopKindOf(failure, "adapter")).toBe(
        INGESTION_STOP_KIND.ADAPTER_ERROR,
      );
      expect(graded(failure)).toBeUndefined();
    }
  });

  test("a page the reader found unavailable, or a cycle graded otherwise, is not", () => {
    const unavailable = pageError("expected-content-missing");
    expect(unavailable.classification).toBe("unavailable");
    expect(graded(unavailable)).toBeUndefined();
    expect(
      unusableAnswerStop(
        INGESTION_STOP_KIND.DEADLINE,
        pageError("expected-content-invalid"),
      ),
    ).toBeUndefined();
  });
});

describe("a held document's marker", () => {
  const listing = plainTextIngestionResult({
    country: "CZE",
    language: "cs",
    court: "Nejvyšší soud",
    decisionDate: "2024-01-10",
    decisionType: "usnesení",
    textFields: absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
    caseNumber: "21 Cdo 1/2024",
    sourceDocumentId: "held-document",
    isListingOnly: true,
    metadata: {},
    rawHash: "held-document",
    documentAst: {},
  });
  /** The marker as the source config persists it and reads it back. */
  const persisted = (failure: ReturnType<typeof pageError>) => {
    const hold = orderedDocumentFailure({
      prior: undefined,
      listing,
      error: failure,
    });
    if (hold === undefined) {
      throw new Error("Expected the failed read to hold the document");
    }
    return readHeldDocumentMarker(structuredClone(hold.state.marker));
  };

  test("keeps the reader's unusable classification, and the owner makes the verdict again from it", () => {
    const marker = persisted(pageError("expected-content-invalid"));
    expect(marker?.answerClassification).toBe("unusable");
    expect(marker === undefined ? undefined : heldAnswerStop(marker)).toSatisfy(
      isUnusableAnswer,
    );
  });

  test("an answer the reader did not find unusable carries no verdict", () => {
    const marker = persisted(pageError("expected-content-missing"));
    expect(marker).toBeDefined();
    expect(marker?.answerClassification).toBeUndefined();
    expect(
      marker === undefined ? undefined : heldAnswerStop(marker),
    ).toBeUndefined();
  });

  test("a stored classification it does not know reads as none, and the marker still reads", () => {
    const stored = persisted(pageError("expected-content-invalid"));
    const marker = readHeldDocumentMarker({
      ...stored,
      answerClassification: "unreadable-in-a-later-release",
    });
    expect(marker).toMatchObject({
      stopKind: INGESTION_STOP_KIND.ADAPTER_ERROR,
    });
    expect(marker?.answerClassification).toBeUndefined();
    expect(
      marker === undefined ? undefined : heldAnswerStop(marker),
    ).toBeUndefined();
  });
});

import { describe, expect, test } from "bun:test";

import {
  decisionHasNoDocument,
  MISSING_BODY_REASON,
  missingBodyReason,
  missingBodyRetryable,
} from "@stll/decision-reader/decision-body-state.logic";
import type { MissingBodyReason } from "@stll/decision-reader/decision-body-state.logic";

test("only confirmed document absence changes notice and indexing", () => {
  for (const hasDocument of [false, true]) {
    for (const documentReadFailed of [false, true]) {
      for (const documentPending of [false, true]) {
        expect(
          decisionHasNoDocument({
            hasDocument,
            documentReadFailed,
            documentPending,
          }),
        ).toBe(!hasDocument && !documentReadFailed && !documentPending);
      }
    }
  }
});

const state = (
  overrides: Partial<Parameters<typeof missingBodyReason>[0]>,
) => ({
  documentPending: false,
  documentReadFailed: false,
  documentUnavailable: false,
  ...overrides,
});

describe("missingBodyReason", () => {
  test("a failed object read is named as one", () => {
    expect(
      missingBodyReason(
        state({ documentPending: true, documentReadFailed: true }),
      ),
    ).toBe(MISSING_BODY_REASON.readFailed);
  });

  test("a failed read outranks every other flag", () => {
    // With the payload refused nothing else can tell a failed read from a
    // decision that never had a document, so the failure has to win.
    expect(
      missingBodyReason(
        state({
          documentPending: true,
          documentReadFailed: true,
          documentUnavailable: true,
        }),
      ),
    ).toBe(MISSING_BODY_REASON.readFailed);
  });

  test("a document nobody has fetched yet is still coming", () => {
    expect(missingBodyReason(state({ documentPending: true }))).toBe(
      MISSING_BODY_REASON.pending,
    );
  });

  test("a publisher that offers no text is terminal", () => {
    expect(missingBodyReason(state({ documentUnavailable: true }))).toBe(
      MISSING_BODY_REASON.unavailable,
    );
  });

  test("a record with nothing to fetch is its own reason", () => {
    expect(missingBodyReason(state({}))).toBe(MISSING_BODY_REASON.absent);
  });
});

describe("missingBodyRetryable", () => {
  test("asking again can still produce a failed or a queued read", () => {
    expect(missingBodyRetryable(MISSING_BODY_REASON.readFailed)).toBe(true);
    expect(missingBodyRetryable(MISSING_BODY_REASON.pending)).toBe(true);
  });

  test("nothing to ask for when the text was never offered", () => {
    expect(missingBodyRetryable(MISSING_BODY_REASON.unavailable)).toBe(false);
    expect(missingBodyRetryable(MISSING_BODY_REASON.absent)).toBe(false);
  });
});

test("an explicit empty-payload reason survives settled legacy flags", () => {
  const reason = missingBodyReason(
    state({ bodyUnavailableReason: MISSING_BODY_REASON.emptyPayload }),
  );
  expect(reason).toBe(MISSING_BODY_REASON.emptyPayload);
  expect(missingBodyRetryable(reason)).toBe(false);
  expect(
    decisionHasNoDocument({
      hasDocument: true,
      documentPending: false,
      documentReadFailed: false,
      bodyUnavailableReason: reason,
    }),
  ).toBe(true);
  expect(
    decisionHasNoDocument({
      hasDocument: false,
      documentPending: false,
      documentReadFailed: false,
      bodyUnavailableReason: null,
    }),
  ).toBe(false);
});

// The read names why a held text is missing; the pane follows that reason
// alone, so the reader cannot answer a hold differently than the read does.
const RETRYABLE_BY_REASON = {
  absent: false,
  pending: true,
  readFailed: true,
  unavailable: false,
  emptyPayload: false,
  withheld: false,
  leftCorpus: false,
} as const satisfies Record<MissingBodyReason, boolean>;

test.each(Object.values(MISSING_BODY_REASON))(
  "the read's body reason %s decides the pane over the legacy flags",
  (bodyUnavailableReason) => {
    const reason = missingBodyReason(
      state({ documentUnavailable: true, bodyUnavailableReason }),
    );
    expect(reason).toBe(bodyUnavailableReason);
    expect(missingBodyRetryable(reason)).toBe(
      RETRYABLE_BY_REASON[bodyUnavailableReason],
    );
  },
);

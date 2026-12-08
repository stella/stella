import { expect, test } from "bun:test";

import { STORED_RAW_REPARSE_REJECTION } from "@stll/case-law-ingestion-core/ingestion-types";

import { createSafeId } from "@/api/lib/branded-types";

import {
  previewAdmitsWrite,
  REPLAY_ROW_OUTCOME,
  type ReplayRowResult,
  replayRowResult,
  type ReplayRunReport,
} from "./replay";
import type { ReplayRowOutcome } from "./replay-failure";

const dispositions = {
  applied: "changed",
  unchanged: "unchanged",
  "would-apply": "changed",
  rederived: "changed",
  "would-rederive": "changed",
  "not-written": null,
  rejected: "rejected",
  "missing-payload": "rejected",
  retryable: null,
  failed: null,
  "held-lost-citations": null,
  withdrawn: "rejected",
  "withdraw-incomplete": null,
  "would-withdraw": "rejected",
} as const satisfies Record<
  (typeof REPLAY_ROW_OUTCOME)[keyof typeof REPLAY_ROW_OUTCOME],
  string | null
>;

test("canonical receipts preserve identity and classify every replay outcome", () => {
  const decisionId = createSafeId<"caseLawDecision">();
  for (const outcome of Object.values(REPLAY_ROW_OUTCOME)) {
    const receipt = replayRowResult(
      {
        id: decisionId,
        caseNumber: "receipt fixture",
        language: "cs",
        outcome,
        rejection: STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH,
      },
      42,
    );
    const expected = dispositions[outcome];
    if (expected === null) {
      expect(receipt).toBeNull();
      continue;
    }
    expect(receipt?.decisionId).toBe(decisionId);
    expect(receipt?.targetParserVersion).toBe(42);
    expect(receipt?.outcome).toBe(expected);
    if (receipt?.outcome === "rejected") {
      const reason =
        outcome === REPLAY_ROW_OUTCOME.MISSING_PAYLOAD
          ? "missing-payload"
          : STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH;
      expect(receipt.reason).toBe(reason);
      continue;
    }
    expect(receipt).not.toHaveProperty("reason");
  }
});

test("a background apply writes only a row its dry run would change, derive again, or stamp", () => {
  const none = {
    applied: 0,
    unchanged: 0,
    "would-apply": 0,
    rederived: 0,
    "would-rederive": 0,
    "not-written": 0,
    rejected: 0,
    "missing-payload": 0,
    retryable: 0,
    failed: 0,
    "held-lost-citations": 0,
    withdrawn: 0,
    "withdraw-incomplete": 0,
    "would-withdraw": 0,
  } as const satisfies ReplayRunReport["outcomes"];
  const admitting: readonly ReplayRowOutcome[] = [
    REPLAY_ROW_OUTCOME.UNCHANGED,
    REPLAY_ROW_OUTCOME.WOULD_APPLY,
    REPLAY_ROW_OUTCOME.WOULD_REDERIVE,
  ];
  for (const outcome of Object.values(REPLAY_ROW_OUTCOME)) {
    expect({
      outcome,
      admits: previewAdmitsWrite({ ...none, [outcome]: 1 }),
    }).toEqual({ outcome, admits: admitting.includes(outcome) });
  }
  // A dry run that visited no row admits no write.
  expect(previewAdmitsWrite(none)).toBe(false);
});

test("canonical rejected receipts preserve every typed parser reason", () => {
  const decisionId = createSafeId<"caseLawDecision">();
  for (const reason of Object.values(STORED_RAW_REPARSE_REJECTION)) {
    const expected = {
      decisionId,
      targetParserVersion: 42,
      outcome: "rejected",
      reason,
    } as const satisfies ReplayRowResult;
    expect(
      replayRowResult(
        {
          id: decisionId,
          caseNumber: "receipt fixture",
          language: "cs",
          outcome: REPLAY_ROW_OUTCOME.REJECTED,
          rejection: reason,
        },
        42,
      ),
    ).toEqual(expected);
  }
});

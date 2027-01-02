import { expect, test } from "bun:test";

import { STORED_RAW_REPARSE_REJECTION } from "@stll/case-law-ingestion-core/ingestion-types";

import { createSafeId } from "@/api/lib/branded-types";

import {
  previewAdmitsWrite,
  REPLAY_ROW_OUTCOME,
  REPLAY_UNWRITTEN,
  replayLeftWork,
  type ReplayRowResult,
  replayRowResult,
  type ReplayRunReport,
  replaySingleRowReport,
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
  "payload-mismatch": "rejected",
  retryable: null,
  failed: null,
  "held-lost-citations": null,
  "held-until-complete": null,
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
      const stated = new Map<ReplayRowOutcome, string>([
        [REPLAY_ROW_OUTCOME.MISSING_PAYLOAD, "missing-payload"],
        [
          REPLAY_ROW_OUTCOME.PAYLOAD_MISMATCH,
          STORED_RAW_REPARSE_REJECTION.RAW_FIDELITY_LOST,
        ],
      ]);
      expect<string>(receipt.reason).toBe(
        stated.get(outcome) ?? STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH,
      );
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
    "payload-mismatch": 0,
    retryable: 0,
    failed: 0,
    "held-lost-citations": 0,
    "held-until-complete": 0,
    withdrawn: 0,
    "withdraw-incomplete": 0,
    "would-withdraw": 0,
  } as const satisfies ReplayRunReport["outcomes"];
  const admitting: readonly ReplayRowOutcome[] = [
    REPLAY_ROW_OUTCOME.UNCHANGED,
    REPLAY_ROW_OUTCOME.WOULD_APPLY,
    REPLAY_ROW_OUTCOME.WOULD_REDERIVE,
    // Its write reads whether the row is still held.
    REPLAY_ROW_OUTCOME.HELD_UNTIL_COMPLETE,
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

test("a run left work for a row it left standing unwritten, not for one taken down", () => {
  const row = {
    id: createSafeId<"caseLawDecision">(),
    caseNumber: "receipt fixture",
    language: "cs",
    outcome: REPLAY_ROW_OUTCOME.NOT_WRITTEN,
  } as const;
  for (const unwritten of Object.values(REPLAY_UNWRITTEN)) {
    const report = replaySingleRowReport({ ...row, unwritten });
    expect(report.unwritten[unwritten]).toBe(1);
    expect({ unwritten, leftWork: replayLeftWork(report) }).toEqual({
      unwritten,
      leftWork: unwritten === REPLAY_UNWRITTEN.STANDING,
    });
  }
  expect(
    replayLeftWork(
      replaySingleRowReport({ ...row, outcome: REPLAY_ROW_OUTCOME.APPLIED }),
    ),
  ).toBe(false);
});

test("a run left work for a stored payload somebody has to repair", () => {
  const report = replaySingleRowReport({
    id: createSafeId<"caseLawDecision">(),
    caseNumber: "receipt fixture",
    language: "cs",
    outcome: REPLAY_ROW_OUTCOME.PAYLOAD_MISMATCH,
  });
  expect(replayLeftWork(report)).toBe(true);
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

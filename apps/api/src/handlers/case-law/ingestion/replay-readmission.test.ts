import { expect, test } from "bun:test";

import {
  canReadmitReplayBatch,
  REPLAY_ROW_OUTCOME,
  replayReceiptRejected,
} from "./replay";

const receipt = (
  overrides: Partial<Parameters<typeof canReadmitReplayBatch>[0]>,
): Parameters<typeof canReadmitReplayBatch>[0] => ({
  status: "blocked",
  outcome: REPLAY_ROW_OUTCOME.HELD_UNTIL_COMPLETE,
  applied: 0,
  blocked: 1,
  readmissions: 0,
  sharedTextRuleEpoch: 0,
  ...overrides,
});

test("a held receipt is readmitted once in its parser generation, then stays held", () => {
  expect(canReadmitReplayBatch(receipt({}), 0)).toBe(true);
  expect(canReadmitReplayBatch(receipt({ readmissions: 1 }), 0)).toBe(false);
});

test("a held receipt's row is read as unparsed input, never against a rejecting rule epoch", () => {
  expect(replayReceiptRejected(receipt({}))).toBe(false);
  expect(
    replayReceiptRejected(receipt({ outcome: REPLAY_ROW_OUTCOME.REJECTED })),
  ).toBe(true);
});

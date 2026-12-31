import { expect, test } from "bun:test";

import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";

import { BACKGROUND_REPLAY_LIMITS } from "@/api/lib/case-law/replay-policy";

import { previewRowAttemptLimit } from "./preview-row-attempts";
import { REPLAY_FAILURE_CODES, replayFailure } from "./replay-failure";

test("a dry run closes a row its adapter failed at once, and retries every other failure", () => {
  const { maxRowAttempts } = BACKGROUND_REPLAY_LIMITS;
  const rowCodes = REPLAY_FAILURE_CODES.filter(
    (code) => replayFailure(code).scope === "row",
  );
  expect(rowCodes.length).toBeGreaterThan(1);
  for (const code of rowCodes) {
    expect(
      previewRowAttemptLimit({ adapterKey: ADAPTER_KEYS.CZ_US, code }),
      code,
    ).toBe(code === "adapter-exception" ? 1 : maxRowAttempts);
  }
});

test("a source whose re-parse reads beyond the row keeps the retries", () => {
  expect(
    previewRowAttemptLimit({
      adapterKey: ADAPTER_KEYS.PL_COURTS,
      code: "adapter-exception",
    }),
  ).toBe(BACKGROUND_REPLAY_LIMITS.maxRowAttempts);
});

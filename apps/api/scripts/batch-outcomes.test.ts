import { expect, test } from "bun:test";

import {
  batchOutcomesArgument,
  incompleteBatch,
  takeBatchOutcomesPath,
} from "./batch-outcomes";

test("only exit 0 and failed tests with their own exit code complete a batch", () => {
  for (const exitCode of [0, 1, 3, 87, 124, 137]) {
    for (const hasFailedTest of [true, false]) {
      const end = { exitCode, hasFailedTest };
      expect(
        incompleteBatch({
          ...end,
          isOverMemory: false,
          failedCheck: undefined,
        }) === null,
      ).toBe(exitCode === 0 || (exitCode === 1 && hasFailedTest));
      expect(
        incompleteBatch({ ...end, isOverMemory: true, failedCheck: undefined }),
      ).toContain("over its memory budget");
      expect(
        incompleteBatch({
          ...end,
          isOverMemory: false,
          failedCheck: "a scenario is missing",
        }),
      ).toContain("a scenario is missing");
    }
  }
});

test("the outcomes path is taken out of the arguments for the test process", () => {
  expect(
    takeBatchOutcomesPath(["--seed=3", batchOutcomesArgument("b.json"), "src"]),
  ).toEqual({ outcomesPath: "b.json", rest: ["--seed=3", "src"] });
  expect(takeBatchOutcomesPath(["src"])).toEqual({
    outcomesPath: undefined,
    rest: ["src"],
  });
});

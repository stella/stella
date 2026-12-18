import { expect, test } from "bun:test";

import { CORE_WORKFLOW, workflowFailures } from "../core/workflows";

const passing = Object.values(CORE_WORKFLOW).map((tag) => ({
  tags: [tag],
  expectedStatus: "passed",
  results: [{ status: "passed" }],
}));

test("each workflow needs its own first-attempt success", () => {
  expect(workflowFailures(passing)).toEqual([]);
  for (const run of passing) {
    const others = passing.filter((other) => other !== run);
    for (const replacement of [
      [],
      [run, run],
      [{ ...run, expectedStatus: "failed" }],
      [{ ...run, results: [] }],
      [{ ...run, results: [{ status: "skipped" }] }],
      [{ ...run, results: [{ status: "failed" }, { status: "passed" }] }],
      [{ ...run, tags: ["@core-unknown"] }],
    ]) {
      expect(
        workflowFailures([...others, ...replacement]).length,
      ).toBeGreaterThan(0);
    }
  }
});

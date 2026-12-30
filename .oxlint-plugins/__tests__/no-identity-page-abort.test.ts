import { expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule";

test("rejects a page aborted on identity evidence", async () => {
  expect(
    await lintSingleRule(
      "no-identity-page-abort",
      [
        "if (consecutiveIdentityFailures >= 3) {",
        "  await Promise.reject(failure);",
        "}",
        "if (check.exceeded) {",
        '  throw new Error("consecutive detail identity failures");',
        "}",
      ].join("\n"),
    ),
  ).toEqual([2, 5]);
});

test("accepts a returned refusal and an unrelated failure", async () => {
  expect(
    await lintSingleRule(
      "no-identity-page-abort",
      [
        "const buildItem = () => {",
        "  if (decision.identityFailure) {",
        "    return Result.err(failure);",
        "  }",
        "  return decision;",
        "};",
        "if (response.status === 503) {",
        "  await Promise.reject(failure);",
        "}",
      ].join("\n"),
    ),
  ).toEqual([]);
});

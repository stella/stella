import { expect, test } from "bun:test";

import { reportAfterFailedCheck } from "@/features/library/stated-link-file";

test("a file that could not be read stays so when the next check fails", () => {
  const unreadable = { type: "unreadable", message: "Nested" } as const;
  expect(reportAfterFailedCheck(unreadable)).toEqual(unreadable);
  expect(reportAfterFailedCheck({ type: "unavailable" })).toEqual({
    type: "unavailable",
  });
});

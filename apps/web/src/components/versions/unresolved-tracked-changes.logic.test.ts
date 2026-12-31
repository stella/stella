import { expect, test } from "bun:test";

import { countUnresolvedTrackedChanges } from "./unresolved-tracked-changes.logic";

test("both versions count, and a missing count is none", () => {
  expect(countUnresolvedTrackedChanges({ base: 1, target: 2 })).toBe(3);
  expect(countUnresolvedTrackedChanges(null)).toBe(0);
  expect(countUnresolvedTrackedChanges(undefined)).toBe(0);
});

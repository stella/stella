import { expect, test } from "bun:test";

import { citationTracking, trackedCitationCount } from "./citation-tracking";

test("a scope is tracked only when every citing document in it is read", () => {
  const isRead = (value: number) => value > 0;
  expect(citationTracking([1, 2], isRead)).toBe("tracked");
  expect(citationTracking([0, 2], isRead)).toBe("partly_tracked");
  expect(citationTracking([0, 0], isRead)).toBe("not_tracked");
  expect(citationTracking([], isRead)).toBe("not_tracked");
});

test("zero is a count only in a tracked scope, and a held count always is", () => {
  for (const tracking of ["partly_tracked", "not_tracked"] as const) {
    expect(trackedCitationCount(0, tracking)).toBeNull();
    expect(trackedCitationCount(3, tracking)).toBe(3);
  }
  expect(trackedCitationCount(0, "tracked")).toBe(0);
});

import { expect, test } from "bun:test";

import { citationTracking, trackedCitationCount } from "./citation-tracking";

test("support for every citing country still cannot certify absence", () => {
  const isRead = (value: number) => value > 0;
  expect(citationTracking([1, 2], isRead)).toBe("partly_tracked");
  expect(citationTracking([0, 2], isRead)).toBe("partly_tracked");
  expect(citationTracking([0, 0], isRead)).toBe("not_tracked");
  expect(citationTracking([], isRead)).toBe("not_tracked");
});

test("only positive lower bounds are stated", () => {
  expect(trackedCitationCount(0)).toBeNull();
  expect(trackedCitationCount(3)).toBe(3);
});

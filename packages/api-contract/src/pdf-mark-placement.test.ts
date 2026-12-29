import { expect, test } from "bun:test";

import {
  compareMarksInReadingOrder,
  DETACHED_REASON,
} from "./pdf-mark-placement";

test("marks sort by page, then by where they are placed; unplaced ones follow by stored offset", () => {
  const placedAt = (start: number) => ({
    type: "placed" as const,
    boxes: [],
    range: { start, end: start + 4 },
  });
  const detached = {
    type: "detached" as const,
    reason: DETACHED_REASON.textChanged,
  };
  // The stored offsets alone would order the first page the other way round.
  const marks = [
    { id: "next page", pageNumber: 2, startOffset: 0, placement: placedAt(0) },
    { id: "lost, later", pageNumber: 1, startOffset: 9, placement: detached },
    { id: "read last", pageNumber: 1, startOffset: 1, placement: placedAt(80) },
    { id: "lost, earlier", pageNumber: 1, startOffset: 2, placement: detached },
    {
      id: "read first",
      pageNumber: 1,
      startOffset: 50,
      placement: placedAt(5),
    },
  ];
  expect(
    marks.toSorted(compareMarksInReadingOrder).map(({ id }) => id),
  ).toEqual([
    "read first",
    "read last",
    "lost, earlier",
    "lost, later",
    "next page",
  ]);
});

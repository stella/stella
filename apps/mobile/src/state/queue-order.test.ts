import { expect, test } from "bun:test";

import { queueDropIndex, queueMoveBefore } from "./queue-order";

const rows = ["a", "b", "c", "d"].map((id) => ({ id }));
const heights = new Map([
  ["a", 40],
  ["b", 100],
  ["c", 60],
  ["d", 80],
]);

test("dragging across messages accounts for wrapping and missing measurements", () => {
  expect(queueDropIndex(rows, heights, 0, 51)).toBe(0);
  expect(queueDropIndex(rows, heights, 0, 52)).toBe(1);
  expect(queueDropIndex(rows, heights, 0, 136)).toBe(2);
  expect(queueDropIndex(rows, heights, 3, -84)).toBe(2);
  expect(queueDropIndex(rows, heights, 3, -116)).toBe(1);
  expect(queueDropIndex(rows, heights, 2, -900)).toBe(0);
  expect(queueDropIndex(rows, heights, 1, 900)).toBe(3);
  expect(queueDropIndex(rows, new Map(), 1, 900)).toBe(1);
});

test("inserting before the chosen neighbour lands on each target, including last", () => {
  for (const [from, row] of rows.entries()) {
    for (const to of rows.keys()) {
      if (from === to) {
        continue;
      }
      const before = queueMoveBefore(rows, from, to);
      const rest = rows.filter((entry) => entry !== row);
      const position =
        before === null
          ? rest.length
          : rest.findIndex((entry) => entry.id === before);
      expect(position).toBe(to);
    }
  }
});

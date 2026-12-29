import { expect, test } from "bun:test";

import { heapFetches, rowsRead } from "./plan-analyzer";

test("rows read count every scan and join rejection over their loops, named relation or not", () => {
  const tree = {
    "Node Type": "Nested Loop",
    "Actual Rows": 1000,
    "Rows Removed by Join Filter": 5,
    "Rows Removed by Filter": 7,
    "Actual Loops": 2,
    Plans: [
      {
        "Node Type": "Bitmap Heap Scan",
        "Actual Rows": 1,
        "Rows Removed by Index Recheck": 2,
        "Actual Loops": 3,
        Plans: [
          {
            "Node Type": "Bitmap Index Scan",
            "Actual Rows": 40,
            "Actual Loops": 3,
          },
          {
            "Node Type": "Index Only Scan",
            "Actual Loops": 1,
            "Heap Fetches": 9,
          },
        ],
      },
      {
        "Node Type": "Index Only Scan",
        "Actual Rows": 3,
        "Rows Removed by Filter": 4,
        "Actual Loops": 10,
        "Heap Fetches": 6,
      },
    ],
  };
  expect(rowsRead(tree)).toBe(24 + 9 + 120 + 70);
  expect(heapFetches(tree)).toBe(15);
});

import { expect, test } from "bun:test";

import { pageMatches, pdfHitIndex } from "./pdf-find";

const lines = [
  { text: "  Ústavní   soud  ", x: 10, y: 20, width: 70, height: 10 },
  { text: " ", x: 0, y: 30, width: 1, height: 10 },
  { text: "České republiky", x: 20, y: 40, width: 80, height: 15 },
  { text: "Další řádek", x: 10, y: 60, width: 90, height: 10 },
];
const page = { page: 3, pageWidth: 100, lines, remaining: 5 };

test("a folded phrase spanning lines highlights exactly the intersecting display boxes", () => {
  expect(pageMatches({ ...page, query: "SOUD  ceske" })).toEqual([
    {
      page: 3,
      boxes: [
        { x: 0.1, y: 0.2, width: 0.7, height: 0.1 },
        { x: 0.2, y: 0.4, width: 0.8, height: 0.15 },
      ],
    },
  ]);
  expect(pageMatches({ ...page, query: "ceske republiky" })).toEqual([
    {
      page: 3,
      boxes: [{ x: 0.2, y: 0.4, width: 0.8, height: 0.15 }],
    },
  ]);
});

test("folded expansions preserve repeated hits and subsequent line positions", () => {
  const result = pageMatches({
    ...page,
    lines: [
      { text: "Straße Straße", x: 0, y: 10, width: 90, height: 10 },
      { text: "STRASSE", x: 0, y: 50, width: 90, height: 10 },
    ],
    query: "strasse",
  });
  expect(result.map(({ boxes }) => boxes.map(({ y }) => y))).toEqual([
    [0.1],
    [0.1],
    [0.5],
  ]);
});

test("a full result needs a further match to indicate truncation", () => {
  for (const remaining of [0, 1, 2, 20]) {
    const matches = pageMatches({ ...page, query: "s", remaining });
    expect(matches).toHaveLength(Math.min(remaining + 1, 4));
    expect(pageMatches({ ...page, query: "zzz", remaining })).toEqual([]);
  }
  expect(pageMatches({ ...page, query: "s", lines: [] })).toEqual([]);
});

test("navigation wraps in both directions and reports zero on an empty page", () => {
  expect(pdfHitIndex({ step: -1, total: 0 })).toBe(0);
  for (const total of [1, 2, 7, 200]) {
    for (let index = 0; index < total; index += 1) {
      for (const turn of [-3, -1, 0, 1, 3]) {
        expect(pdfHitIndex({ step: index + turn * total, total })).toBe(index);
      }
    }
  }
});

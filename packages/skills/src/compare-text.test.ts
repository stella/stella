import { describe, expect, test } from "bun:test";

import { compareLineRuns, countChangedLines } from "./compare-text";

const numbered = (count: number, text: (index: number) => string) =>
  Array.from({ length: count }, (_, index) => text(index)).join("\n");

describe("comparing two versions line by line", () => {
  test("counts a rewritten line on both sides and an added one on one", () => {
    expect(countChangedLines("a\nb\nc", "a\nB\nc\nd")).toEqual({
      additions: 2,
      deletions: 1,
    });
  });

  test("an empty side is a file that does not exist", () => {
    expect(countChangedLines("", "a\nb")).toEqual({
      additions: 2,
      deletions: 0,
    });
    expect(countChangedLines("a\nb", "")).toEqual({
      additions: 0,
      deletions: 2,
    });
    expect(compareLineRuns("", "")).toEqual([]);
  });

  test("items below an inserted one are unchanged", () => {
    expect(
      countChangedLines("1. Read\n2. Write", "1. Read\n2. Check\n3. Write"),
    ).toEqual({ additions: 1, deletions: 0 });
  });

  test("texts with nothing in common are replaced whole", () => {
    const before = numbered(3000, (index) => `old ${String(index)}`);
    const after = numbered(3000, (index) => `new ${String(index)}`);
    expect(countChangedLines(before, after)).toEqual({
      additions: 3000,
      deletions: 3000,
    });
  });
});

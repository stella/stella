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

  test("a date that starts a line counts like any other change", () => {
    expect(
      countChangedLines(
        "Deadlines\n1. ledna 2026\nNotes",
        "Deadlines\n2. ledna 2026\nMore notes",
      ),
    ).toEqual({ additions: 2, deletions: 2 });
  });

  test("a passage too different to compare leaves the text around it compared", () => {
    const text = (word: string) =>
      `Title\n${numbered(1500, (index) => `${word} ${String(index)}`)}\nEnd`;
    expect(
      compareLineRuns(text("old"), text("new")).map((run) =>
        run.type === "unchanged"
          ? run
          : [run.type, run.removed.length, run.added.length],
      ),
    ).toEqual([
      { type: "unchanged", lines: ["Title"] },
      ["replaced", 1500, 1500],
      { type: "unchanged", lines: ["End"] },
    ]);
  });

  test("a long passage that is only added or only removed is no replacement", () => {
    const passage = numbered(1500, (index) => `line ${String(index)}`);
    const without = "Title\nEnd";
    const withPassage = `Title\n${passage}\nEnd`;
    const kinds = (before: string, after: string) =>
      compareLineRuns(before, after).map(({ type }) => type);
    expect(kinds(without, withPassage)).toEqual([
      "unchanged",
      "changed",
      "unchanged",
    ]);
    expect(kinds(withPassage, without)).toEqual([
      "unchanged",
      "changed",
      "unchanged",
    ]);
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

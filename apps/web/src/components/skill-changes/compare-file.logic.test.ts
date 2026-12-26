import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { compareLines, foldUnchangedLines } from "./compare-file.logic";

const summary = (before: string, after: string) =>
  compareLines(before, after).map(({ segments }) =>
    segments.map(({ text, type }) => `${type}:${text}`).join("|"),
  );

describe("comparing two versions of a skill file", () => {
  test("the items an inserted one moves on show their new number", () => {
    expect(
      summary(
        "1. Read the lease.\n2. Write a summary.",
        "1. Read the lease.\n2. Check the notice period.\n3. Write a summary.",
      ),
    ).toEqual([
      "equal:1. Read the lease.",
      "insert:2. Check the notice period.",
      "delete:2.|insert:3.|equal: Write a summary.",
    ]);
  });

  test("a rewritten line is marked word by word", () => {
    expect(summary("Read the whole lease.", "Read the signed lease.")).toEqual([
      "equal:Read the |delete:whole|insert:signed|equal: lease.",
    ]);
  });

  test("a changed date far from other changes is not folded away", () => {
    const text = (date: string, last: string) =>
      [date, ...Array.from({ length: 20 }, () => "Same."), last].join("\n");
    const shown = foldUnchangedLines(
      compareLines(text("1. ledna 2026", "a"), text("2. ledna 2026", "b")),
    ).flatMap(({ lines, type }) => (type === "shown" ? lines : []));
    expect(shown.filter(({ change }) => change !== "none")).toHaveLength(3);
    expect(shown.at(0)?.change).toBe("rewritten");
  });

  test("both versions can be read back from the comparison, whole", async () => {
    const line = fc.constantFrom(
      "",
      "1. ledna 2026",
      "2. ledna 2026",
      "1. Read the lease.",
      "2. Read the lease.",
      "2. Read the signed lease.",
      "Write a short summary.",
      "Write a long summary now.",
    );
    const text = fc.array(line, { maxLength: 24 }).map((all) => all.join("\n"));
    await assertProperty(
      "both versions can be read back from the comparison, whole",
      fc.property(text, text, (before, after) => {
        const runs = foldUnchangedLines(compareLines(before, after));
        const lines = runs.flatMap((run) => run.lines);
        // Whatever is folded away stands letter for letter in both.
        for (const run of runs.filter(({ type }) => type === "folded")) {
          expect(run.lines.every(({ change }) => change === "none")).toBe(true);
        }
        const side = (own: "delete" | "insert") => {
          const other = own === "delete" ? "insert" : "delete";
          return lines
            .filter(({ segments }) =>
              segments.some(({ type }) => type !== other),
            )
            .map(({ segments }) =>
              segments
                .filter(({ type }) => type !== other)
                .map((segment) => segment.text)
                .join(""),
            )
            .join("\n");
        };
        expect(side("insert")).toBe(after);
        expect(side("delete")).toBe(before);
      }),
    );
  });
});

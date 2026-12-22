import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { compareLines, foldUnchangedLines } from "./compare-file.logic";

const summary = (before: string, after: string) =>
  compareLines(before, after).map(({ segments }) =>
    segments.map(({ text, type }) => `${type}:${text}`).join("|"),
  );

describe("comparing two versions of a skill file", () => {
  test("an inserted list item leaves the items around it unchanged", () => {
    expect(
      summary(
        "1. Read the lease.\n2. Write a summary.",
        "1. Read the lease.\n2. Check the notice period.\n3. Write a summary.",
      ),
    ).toEqual([
      "equal:1. Read the lease.",
      "insert:2. Check the notice period.",
      "equal:3. Write a summary.",
    ]);
  });

  test("a rewritten line is marked word by word", () => {
    expect(summary("Read the whole lease.", "Read the signed lease.")).toEqual([
      "equal:Read the |delete:whole|insert:signed|equal: lease.",
    ]);
  });

  test("renumbering alone is still shown", () => {
    expect(
      compareLines("1. Read", "2. Read").some(({ changed }) => changed),
    ).toBe(true);
  });

  test("both versions can be read back from the comparison, whole", () => {
    const line = fc.constantFrom(
      "",
      "1. Read the lease.",
      "2. Read the lease.",
      "2. Read the signed lease.",
      "Write a short summary.",
      "Write a long summary now.",
    );
    const text = fc.array(line, { maxLength: 12 }).map((all) => all.join("\n"));
    const withoutNumbers = (value: string) =>
      value.replaceAll(/^\d+(?=\.)/gmu, "");
    assertProperty(
      "both versions can be read back from the comparison, whole",
      fc.property(text, text, (before, after) => {
        const lines = foldUnchangedLines(compareLines(before, after)).flatMap(
          (run) => run.lines,
        );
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
        // An unchanged item shows the number it has now.
        expect(withoutNumbers(side("delete"))).toBe(withoutNumbers(before));
      }),
    );
  });
});

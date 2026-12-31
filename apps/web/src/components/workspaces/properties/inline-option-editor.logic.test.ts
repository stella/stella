import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import {
  hasOptionSeparator,
  missingOptions,
  splitOptionValues,
} from "@/components/workspaces/properties/inline-option-editor.logic";

test("removed options come back to their places in whichever order", () => {
  const initial = ["A", "B", "C", "D"].map((value) => ({
    value,
    color: "red" as const,
  }));
  const inUse = initial.map(({ value }) => ({ option: value, columns: ["X"] }));
  for (const order of [
    ["A", "B", "C"],
    ["C", "B", "A"],
    ["B", "C", "A"],
  ]) {
    // Only D is left, renamed, with a new option after it.
    let options = [
      { value: "D2", color: "red" as const },
      { value: "New", color: "red" as const },
    ];
    let origins: (string | null)[] = ["D", null];
    for (const value of order) {
      const missing =
        missingOptions({ inUse, initial, options, origins }).find(
          (entry) => entry.type === "removed" && entry.option.value === value,
        ) ?? panic(`${value} is not missing`);
      options = options.toSpliced(missing.index, 0, {
        value,
        color: "red" as const,
      });
      origins = origins.toSpliced(missing.index, 0, value);
    }
    expect(options.map(({ value }) => value)).toEqual([
      "A",
      "B",
      "C",
      "D2",
      "New",
    ]);
    expect(missingOptions({ inUse, initial, options, origins })).toEqual([
      { type: "renamed", columns: ["X"], index: 3, name: "D" },
    ]);
  }
});

describe("splitOptionValues", () => {
  test("a pasted comma or semicolon list becomes one option per entry", () => {
    expect(
      splitOptionValues({
        text: "dismissed, quashed and remanded; rejected as inadmissible",
        existing: [],
      }),
    ).toEqual([
      "dismissed",
      "quashed and remanded",
      "rejected as inadmissible",
    ]);
  });

  test("lines split too, blanks are dropped, and duplicates are kept once", () => {
    expect(
      splitOptionValues({
        text: "Czech\n\nEnglish\nCzech,  , German",
        existing: ["German"],
      }),
    ).toEqual(["Czech", "English"]);
  });

  test("a single value passes through untouched", () => {
    expect(splitOptionValues({ text: " lease ", existing: [] })).toEqual([
      "lease",
    ]);
    expect(hasOptionSeparator("lease")).toBe(false);
    expect(hasOptionSeparator("lease; loan")).toBe(true);
  });
});

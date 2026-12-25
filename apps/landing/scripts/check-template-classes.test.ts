import { describe, expect, test } from "bun:test";

import {
  capitalsFindings,
  physicalPropertyFindings,
} from "./check-template-classes";

// The guard exists so a physical utility cannot reach the RTL surfaces. Its
// one structural weakness is formatting: the same class list is legal on one
// line or spread over many, and only the multiline form used to slip through.
describe("physicalPropertyFindings", () => {
  test("reports a physical utility however the class attribute is wrapped", () => {
    const singleLine = '<div class="ml-2 flex" />';
    const wrappedList = [
      "<div class:list={[",
      '  "ml-2",',
      '  "flex",',
      "]} />",
    ].join("\n");
    const wrappedString = ['<div class="flex', '  ml-2" />'].join("\n");

    for (const source of [singleLine, wrappedList, wrappedString]) {
      expect(physicalPropertyFindings(source)).not.toEqual([]);
    }
  });

  test("ignores logical utilities and prose", () => {
    const source = [
      "<div class:list={[",
      '  "ms-2",',
      '  "text-start",',
      "]}>right-to-left reading order</div>",
    ].join("\n");

    expect(physicalPropertyFindings(source)).toEqual([]);
  });

  test("reports each offending line once", () => {
    const source = ["<div class:list={[", '  "ml-2",', "]} />"].join("\n");

    expect(physicalPropertyFindings(source)).toEqual([
      { line: 2, text: '"ml-2",' },
    ]);
  });
});

describe("capitalsFindings", () => {
  test("reports the class and the declaration behind it", () => {
    const source = [
      '<p class="text-xs uppercase tracking-wider">Company</p>',
      "<style>",
      "  .label {",
      "    text-transform: uppercase;",
      "  }",
      "</style>",
    ].join("\n");

    expect(capitalsFindings(source).map(({ line }) => line)).toEqual([1, 4]);
  });

  test("ignores the word in prose", () => {
    for (const source of [
      "<p>Write AND in uppercase.</p>",
      '<p class="text-sm">Write AND in uppercase.</p>',
    ]) {
      expect(capitalsFindings(source)).toEqual([]);
    }
  });
});

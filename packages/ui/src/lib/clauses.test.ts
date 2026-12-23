import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { clausesOf } from "./clauses";

describe("clausesOf", () => {
  test("splits after a clause mark, in Latin and Arabic script", () => {
    expect(clausesOf("Your matters, wherever you are")).toEqual([
      "Your matters,",
      "wherever you are",
    ]);
    expect(clausesOf("New: dictation; try it")).toEqual([
      "New:",
      "dictation;",
      "try it",
    ]);
    expect(clausesOf("قضاياك، أينما كنت")).toEqual(["قضاياك،", "أينما كنت"]);
  });

  test("leaves a title without a clause, a number and a time whole", () => {
    for (const title of ["Name your team", "1,000 matters", "Open at 10:30"]) {
      expect(clausesOf(title)).toEqual([title]);
    }
  });

  test("loses nothing, and no clause holds the end of another", () => {
    const word = fc.stringMatching(/^[a-z،؛,:;0-9]{1,8}$/u);
    assertProperty(
      "loses nothing, and no clause holds the end of another",
      fc.property(fc.array(word, { minLength: 1, maxLength: 12 }), (words) => {
        const text = words.join(" ");
        const clauses = clausesOf(text);
        expect(clauses.join(" ")).toBe(text);
        for (const clause of clauses) {
          expect(clausesOf(clause)).toEqual([clause]);
        }
      }),
    );
  });
});

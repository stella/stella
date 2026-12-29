import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { clausesOf, keyedClausesOf } from "./clauses";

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

  test("names clauses that read the same apart", () => {
    const keyed = keyedClausesOf("again, again, again");
    expect(keyed.map(({ clause }) => clause)).toEqual([
      "again,",
      "again,",
      "again",
    ]);
    expect(new Set(keyed.map(({ key }) => key)).size).toBe(keyed.length);
  });

  test("leaves a title without a clause, a number and a time whole", () => {
    for (const title of ["Name your team", "1,000 matters", "Open at 10:30"]) {
      expect(clausesOf(title)).toEqual([title]);
    }
  });

  test("loses nothing, and no clause holds the end of another", async () => {
    const word = fc.stringMatching(/^[a-z،؛,:;0-9]{1,8}$/u);
    await assertProperty(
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

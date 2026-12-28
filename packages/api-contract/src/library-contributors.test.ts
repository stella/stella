import { expect, test } from "bun:test";
import * as v from "valibot";

import {
  authorNamesOf,
  contributorsOfAuthorNames,
  libraryAuthorNamesSchema,
  libraryContributorSchema,
  libraryContributorsSchema,
  readableAuthorNames,
} from "./library-contributors.ts";
import { LIBRARY_WORK_AUTHOR_MAX_LENGTH } from "./library.ts";

test("plain author names come back exactly as they were given", () => {
  const names = ["Smyšlená, Jana", "Petr Příkladný", "Ústav vzorového práva"];
  const contributors = contributorsOfAuthorNames(names);
  expect(authorNamesOf(contributors)).toEqual(names);
  expect(v.parse(libraryContributorsSchema, contributors)).toEqual(
    contributors,
  );
});

test("the author names leave out the other roles", () => {
  expect(
    authorNamesOf([
      {
        role: "editor",
        name: { type: "person", family: "Ukázka", given: "Jan" },
      },
      {
        role: "author",
        name: { type: "person", family: "Smyšlená", given: "Jana" },
      },
      { role: "author", name: { type: "person", family: "Gaius", given: "" } },
    ]),
  ).toEqual(["Jana Smyšlená", "Gaius"]);
});

test("a name needs a surname and stays within the length of an author", () => {
  const accepts = (family: string, given: string) =>
    v.is(libraryContributorSchema, {
      role: "author",
      name: { type: "person", family, given },
    });
  const half = "a".repeat(LIBRARY_WORK_AUTHOR_MAX_LENGTH / 2);
  expect(accepts("Smyšlená", "")).toBe(true);
  expect(accepts(" ", "Jana")).toBe(false);
  expect(accepts(half, half.slice(1))).toBe(true);
  expect(accepts(half, half)).toBe(false);
});

test("a name is kept without directional controls, and is none without words", () => {
  const person = (family: string, given: string) =>
    v.safeParse(libraryContributorSchema, {
      role: "author",
      name: { type: "person", family, given },
    });
  expect(person("Smy\u202Ešlená\u202C", "\u2066Jana\u2069").output).toEqual({
    role: "author",
    name: { type: "person", family: "Smyšlená", given: "Jana" },
  });
  expect(person("\u202E \u202C", "Jana").success).toBe(false);
  expect(person("Smyšlená", "\u202E").success).toBe(true);
  for (const type of ["organization", "unsplit"]) {
    expect(
      v.is(libraryContributorSchema, {
        role: "author",
        name: { type, name: "\u2066\u2069" },
      }),
    ).toBe(false);
  }
  // The bound is the stored name's: controls do not count.
  const longest = "a".repeat(LIBRARY_WORK_AUTHOR_MAX_LENGTH);
  expect(v.parse(libraryAuthorNamesSchema, [`\u202E${longest}`])).toEqual([
    longest,
  ]);
  expect(v.is(libraryAuthorNamesSchema, ["\u202E"])).toBe(false);
  expect(
    readableAuthorNames(["\u202EGaius ", "\u202E", `${longest}a`]),
  ).toEqual(["Gaius"]);
});

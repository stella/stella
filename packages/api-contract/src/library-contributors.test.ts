import { expect, test } from "bun:test";
import * as v from "valibot";

import {
  authorNamesOf,
  contributorsOfAuthorNames,
  libraryContributorSchema,
  libraryContributorsSchema,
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

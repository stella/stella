import { expect, test } from "bun:test";

import { collectionEmptyReason, toSearchQuery } from "./collection-empty.logic";

const search = (typed: string) => ({ query: toSearchQuery(typed) });
const filters = (active: boolean) => ({ active });

test("a search query is the box's text without surrounding whitespace", () => {
  expect<string>(toSearchQuery("  Kroupa a Hejl \t")).toBe("Kroupa a Hejl");
  expect<string>(toSearchQuery(" \n ")).toBe("");
});

test("any non-blank query makes an empty list a miss that names the trimmed query", () => {
  for (const query of ["a", " a", "a ", "\tSmith\n", "Empty"]) {
    expect(collectionEmptyReason(search(query), null)).toMatchObject({
      kind: "no-matches",
      query: query.trim(),
    });
    expect(collectionEmptyReason(search(query), filters(true))).toMatchObject({
      kind: "no-matches",
    });
  }
});

test("only a list nothing narrows is empty of records", () => {
  for (const query of ["", " ", "\t\n"]) {
    expect(collectionEmptyReason(search(query), filters(false))).toEqual({
      kind: "no-records",
    });
    expect(collectionEmptyReason(search(query), filters(true))).toMatchObject({
      kind: "filtered",
    });
  }
  expect(collectionEmptyReason(null, null)).toEqual({ kind: "no-records" });
});

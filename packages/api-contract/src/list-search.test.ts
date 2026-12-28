import { describe, expect, test } from "bun:test";

import { listRowMatches, peopleMatching } from "./list-search";

const row = [
  "Vyjádření k žalobě",
  "JUDr. Tereza Hromádková <hromadkova@ak-kalina-vesela.cz>",
  "Spisy/Stavby Hradec",
];

describe("a list row and a search", () => {
  test.each([
    ["", true],
    ["   ", true],
    ["vyjadreni", true],
    ["VYJÁDŘENÍ", true],
    ["hradec zalobe", true],
    ["hromadkova@ak", true],
    ["smlouva", false],
    ["hradec smlouva", false],
  ])("%j matches: %p", (query, matches) => {
    expect(listRowMatches(row, query)).toBe(matches);
  });

  test("a missing text is skipped, never matched as a word", () => {
    expect(listRowMatches([null, undefined, "plna-moc.pdf"], "null")).toBe(
      false,
    );
    expect(listRowMatches([null, "plna-moc.pdf"], "moc")).toBe(true);
  });
});

test("people whose name has a word starting with the query come first", () => {
  const people = [
    { name: "Alice Johnson", email: "alice@example.test" },
    { name: "Jan Černý", email: "jan@example.test" },
    { name: "Clara Novak", email: "clara@example.test" },
    { name: "Bob", email: "bob@example.test" },
  ];
  const asked = (query: string) =>
    peopleMatching(people, query).map(({ name }) => name);
  expect(asked("c")).toEqual(["Jan Černý", "Clara Novak", "Alice Johnson"]);
  expect(asked("")).toEqual(people.map(({ name }) => name));
  expect(asked("bob@")).toEqual(["Bob"]);
  expect(asked("nobody")).toEqual([]);
});

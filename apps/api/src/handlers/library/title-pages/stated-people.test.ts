import { expect, test } from "bun:test";

import { statedOnTitlePage } from "./stated-people";

const PAGES = `VZOROVÝ KOMENTÁŘ
JANA SMYŠLENÁ, Petr
Příkladný
Ústav vzorového práva
přeložil J. van der Ukázka
Praha 2031`;

const person = (surnameOrName: string, givenName: string | null) => ({
  kind: "person" as const,
  role: "author" as const,
  surnameOrName,
  givenName,
});

test("people and place are kept in the order and roles the pages state", () => {
  expect(
    statedOnTitlePage(
      {
        people: [
          person("Smyšlená", "Jana"),
          person("Příkladný", "Petr"),
          {
            kind: "organization",
            role: "editor",
            surnameOrName: "Ústav vzorového práva",
            givenName: null,
          },
          { ...person("van der Ukázka", "J."), role: "translator" },
        ],
        placeOfPublication: "Praha",
      },
      PAGES,
    ),
  ).toEqual({
    contributors: [
      {
        role: "author",
        name: { type: "person", family: "Smyšlená", given: "Jana" },
      },
      {
        role: "author",
        name: { type: "person", family: "Příkladný", given: "Petr" },
      },
      {
        role: "editor",
        name: { type: "organization", name: "Ústav vzorového práva" },
      },
      {
        role: "translator",
        name: { type: "person", family: "van der Ukázka", given: "J." },
      },
    ],
    publicationPlace: "Praha",
  });
});

test("nothing the pages do not say is proposed", () => {
  expect(
    statedOnTitlePage(
      {
        people: [
          person("Neuvedený", null),
          // Part of a longer word on the page.
          person("Vzor", null),
          // The page has only the initial.
          person("van der Ukázka", "Josef"),
          person(" ", null),
        ],
        placeOfPublication: "Brno",
      },
      PAGES,
    ),
  ).toEqual({ contributors: [], publicationPlace: null });
});

test("a name read from the pages is proposed without directional controls", () => {
  const family = "Smyšlená\u202E";
  expect(
    statedOnTitlePage(
      { people: [person(family, "Jana")], placeOfPublication: null },
      PAGES,
    ).contributors,
  ).toEqual([
    {
      role: "author",
      name: { type: "person", family: "Smyšlená", given: "Jana" },
    },
  ]);
});

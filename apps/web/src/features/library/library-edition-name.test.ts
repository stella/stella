import { expect, test } from "bun:test";

import { libraryEditionNames } from "./library-edition-name";

const edition = (
  id: string,
  editionLabel: string | null,
  publicationYear: number | null,
  createdAt: string,
) => ({ id, editionLabel, publicationYear, createdAt });

test("editions without a label are told apart by year, else by import date", () => {
  const names = libraryEditionNames({
    editions: [
      edition("a", "2nd edition", 2031, "2031-01-01T00:00:00.000Z"),
      edition("b", null, 2031, "2031-01-02T00:00:00.000Z"),
      edition("c", null, 2032, "2031-01-03T00:00:00.000Z"),
      edition("d", null, 2032, "2031-01-04T00:00:00.000Z"),
      edition("e", null, null, "2031-01-05T00:00:00.000Z"),
    ],
    notStated: "Not stated",
    formatDate: (date) => date.toISOString().slice(0, 10),
  }).map(({ name }) => name);
  expect(names).toEqual([
    "2nd edition",
    "Not stated (2031)",
    "Not stated (2031-01-03)",
    "Not stated (2031-01-04)",
    "Not stated (2031-01-05)",
  ]);
});

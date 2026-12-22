import { expect, test } from "bun:test";

import {
  authorLinesOf,
  authorsToImport,
  authorTextOf,
} from "@/features/library/book-authors";

test("a name with a comma stays one author, however the list is edited", () => {
  const authors = ["Vymyšlený, Jan", "Jana Vymyšlená"];
  expect(authorsToImport(authors)).toEqual(authors);
  expect(authorsToImport(authorLinesOf(authorTextOf(authors)))).toEqual(
    authors,
  );
  expect(
    authorsToImport(authorLinesOf(`${authorTextOf(authors)}\n Nová, Eva \n`)),
  ).toEqual([...authors, "Nová, Eva"]);
});

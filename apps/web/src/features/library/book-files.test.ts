import { expect, test } from "bun:test";

import { splitBookFiles } from "./book-files";

test("every dropped file is either taken or named", () => {
  const names = [
    "One.docx",
    "two.PDF",
    "three.epub",
    "notes.txt",
    "pdf",
    "a.pdf.zip",
  ];
  const { books, skippedNames } = splitBookFiles(
    names.map((name) => new File(["x"], name)),
  );
  expect(books.map(({ name }) => name)).toEqual([
    "One.docx",
    "two.PDF",
    "three.epub",
  ]);
  expect(skippedNames).toEqual(["notes.txt", "pdf", "a.pdf.zip"]);
});

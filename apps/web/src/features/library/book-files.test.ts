import { expect, test } from "bun:test";

import {
  filenameAddsToLabel,
  isMarkdownBook,
  splitBookFiles,
} from "./book-files";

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

test("a Markdown book is known by the end of its name", () => {
  expect(["a.md", "B.MARKDOWN"].every(isMarkdownBook)).toBe(true);
  expect(["a.docx", "md", "a.md.pdf"].some(isMarkdownBook)).toBe(false);
});

test.each([
  ["Ships_part-one.docx", "ships part one", false],
  ["Ships.docx", "Ships", false],
  ["ships-02.docx", "Crew", true],
  ["ships.docx", "", true],
])("the file name %s beside the name %p", (filename, partLabel, adds) => {
  expect(filenameAddsToLabel({ filename, partLabel })).toBe(adds);
});

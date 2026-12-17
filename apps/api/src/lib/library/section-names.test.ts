import { Result } from "better-result";
import { expect, test } from "bun:test";

import { ingestDocxDocument } from "./ingest-docx";
import { ingestEpubChapters } from "./ingest-epub";
import { ingestPdfPages } from "./ingest-pdf";

test("section links agree across book formats with numbered and repeated headings", () => {
  const titles = [
    "Chapter A",
    "Chapter A 2",
    "Chapter A",
    "Chapter A 2",
    "Chapter A",
  ];
  const expected = [
    "chapter-a",
    "chapter-a-2",
    "chapter-a-3",
    "chapter-a-2-2",
    "chapter-a-4",
  ];
  const docx = ingestDocxDocument({
    package: {
      document: {
        content: titles.map((text) => ({
          type: "paragraph" as const,
          formatting: { styleId: "Heading1" },
          content: [
            {
              type: "run" as const,
              content: [{ type: "text" as const, text }],
            },
          ],
        })),
      },
    },
  });
  const pdf = ingestPdfPages([
    { pageNumber: 1, lineBoxes: null, text: titles.join("\n\n") },
  ]);
  const epub = ingestEpubChapters(
    titles.map((title, i) => ({
      path: `chapter-${String(i)}.xhtml`,
      html: `<html><body><h1>${title}</h1><p>Text</p></body></html>`,
    })),
  );
  if (Result.isError(pdf)) {
    throw pdf.error;
  }
  if (Result.isError(epub)) {
    throw epub.error;
  }
  for (const book of [docx, pdf.value, epub.value]) {
    expect(book.sections.map((section) => section.slug)).toEqual(expected);
  }
});

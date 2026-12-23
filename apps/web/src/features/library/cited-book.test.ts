import { describe, expect, test } from "bun:test";

import { RELEASED_CITATION_STYLE_IDS } from "@stll/api-contract/citation-styles";
import { READER_COPY_MODES } from "@stll/api-contract/legal-reader-annotations";

import { citeBook } from "./cited-book";
import type { LibraryBook } from "./cited-book";
import { bookCopyText } from "./components/book-copy-menu";

// An invented book.
const BOOK = {
  work: {
    title: "Fiktivní smlouva",
    contributors: [
      {
        role: "author",
        name: { type: "person", family: "Smyšlená", given: "Jana" },
      },
      {
        role: "editor",
        name: { type: "person", family: "Zkušební", given: "Tomáš" },
      },
    ],
    jurisdiction: "CZE",
    language: "cs",
  },
  edition: {
    editionLabel: "2. vydání",
    publicationYear: 2024,
    publisher: "Nakladatelství Příklad",
    publicationPlace: "Praha",
  },
} as const satisfies LibraryBook & { work: { jurisdiction: string } };
const PAGES = {
  type: "printed",
  range: { first: "112", last: "113" },
} as const;

describe("a book of the library cited", () => {
  test.each(RELEASED_CITATION_STYLE_IDS)(
    "the %s style states the author, the title and the page",
    (style) => {
      const plain = citeBook({ book: BOOK, pages: PAGES, style })?.text.plain;
      expect(plain).toContain("Fiktivní smlouva");
      expect(plain).toMatch(/Smyšlená/iu);
      expect(plain).toContain("112");
    },
  );

  test("a place the details lack is reported, and the book still cited", () => {
    const cited = citeBook({
      book: { ...BOOK, edition: { ...BOOK.edition, publicationPlace: null } },
      pages: null,
      style: "cz",
    });
    expect(cited?.missing).toContain("place");
    expect(cited?.text.plain).toContain("Fiktivní smlouva");
  });

  test("a name kept as one string is cited as it stands", () => {
    const cited = citeBook({
      book: {
        ...BOOK,
        work: {
          ...BOOK.work,
          contributors: [
            {
              role: "author",
              name: { type: "unsplit", name: "Jana Smyšlená" },
            },
          ],
        },
      },
      pages: null,
      style: "cz",
    });
    expect(cited?.text.plain).toContain("Jana Smyšlená");
  });
});

describe("the copy of a passage", () => {
  const passage = { book: BOOK, pages: PAGES, quote: "slovo", style: "cz" };
  test("the quotation carries the marks of the book's language", () => {
    const { plain } = bookCopyText(
      { ...passage, style: "cz" },
      "quoteWithCitation",
    );
    expect(plain).toStartWith("„slovo“");
    expect(plain).toEndWith(".");
  });

  test.each(READER_COPY_MODES)(
    "the title is in italics wherever %s copies and previews it",
    (mode) => {
      const { html, segments } = bookCopyText(
        { ...passage, style: "cz" },
        mode,
      );
      const isCited = mode !== "textOnly";
      expect(html.includes("<em>Fiktivní smlouva</em>")).toBe(isCited);
      expect(
        segments.some(
          ({ emphasis, text }) => emphasis && text === "Fiktivní smlouva",
        ),
      ).toBe(isCited);
    },
  );

  test("the words alone are copied while the style is not known", () => {
    expect(
      bookCopyText({ ...passage, style: null }, "quoteWithCitation").plain,
    ).not.toContain("Smyšlená");
  });
});

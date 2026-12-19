import { expect, test } from "bun:test";

import { ingestPdfPages } from "./ingest-pdf";

test.each([0.75, 1, 2])(
  "uses type and spacing to distinguish titles from list items at scale %d",
  (scale) => {
    const lines = [
      ["Kapitel II", 760, 16, 110],
      ["Artikel 8. Verfahren", 732, 14, 150],
      ["1. The authority may request further evidence from the", 680, 10, 410],
      ["applicant before making a decision.", 668, 10, 280],
      ["2. Each response must identify the request and the", 656, 10, 410],
      ["date on which the request was received.", 644, 10, 260],
      ["I. Procedure", 617, 12, 125],
      ["1. Evidence", 590, 12, 120],
      ["The following evidence is admissible.", 565, 10, 290],
      ["2. Testimony", 539, 12, 120],
      ["The following witnesses may be heard.", 512, 10, 290],
      ["Article 4 of the earlier instrument", 130, 7, 150],
    ] as const;
    const book = ingestPdfPages([
      {
        pageNumber: 1,
        pointHeight: 800 * scale,
        text: lines.map(([text]) => text).join("\n"),
        lineBoxes: lines.map(([, y, height, width]) => ({
          x: 30 * scale,
          y: y * scale,
          height: height * scale,
          width: width * scale,
        })),
      },
    ]).unwrap();
    expect(
      book.sections.map(({ title, parentSectionIndex }) => [
        title,
        parentSectionIndex,
      ]),
    ).toEqual([
      ["Kapitel II", null],
      ["Artikel 8. Verfahren", 0],
      ["I. Procedure", 1],
      ["1. Evidence", 2],
      ["2. Testimony", 2],
    ]);
    const blocks = book.sections.flatMap((section) => section.blocks);
    expect(blocks.map((block) => block.plainText).join(" ")).toBe(
      lines.map(([text]) => text).join(" "),
    );
    expect(
      blocks.filter(
        (block) => block.type === "paragraph" && block.plainText.endsWith("."),
      ).length,
    ).toBe(4);
  },
);

test("rejoins a printed division, wrapped title and hanging list labels without losing their page", () => {
  const rows = [
    ["Chapter V", 100, 715, 70, 15],
    ["Evidence", 180, 715, 80, 15],
    ["Article 7. Filing,", 110, 675, 140, 15],
    ["including exhibits", 105, 657, 150, 15],
    ["1.", 40, 610, 10, 10],
    ["File the original with the registry.", 60, 610, 220, 10],
    ["2.", 40, 596, 10, 10],
    ["Keep a copy of the receipt.", 60, 596, 170, 10],
    ["Further information is available from the", 40, 560, 240, 10],
    ["registry during business hours.", 40, 548, 190, 10],
    ["Running footer", 105, 35, 150, 15],
  ] as const;
  const book = ingestPdfPages([
    {
      pageNumber: 1,
      pointHeight: 750,
      text: rows.map(([line]) => line).join("\n"),
      lineBoxes: rows.map(([, x, y, width, height]) => ({
        x,
        y,
        width,
        height,
      })),
    },
  ]).unwrap();
  expect(book.sections.map((section) => section.title)).toEqual([
    "Chapter V Evidence",
    "Article 7. Filing, including exhibits",
  ]);
  expect(
    book.sections
      .at(1)
      ?.blocks.slice(1, 3)
      .map((block) => block.plainText),
  ).toEqual([
    "1. File the original with the registry.",
    "2. Keep a copy of the receipt.",
  ]);
});

test("keeps running provisions beside verified folios out of the outline", () => {
  const book = ingestPdfPages(
    [1, 2, 3].map((pageNumber) => ({
      pageNumber,
      pointHeight: 800,
      text: `Article ${pageNumber}\n${pageNumber + 20}\nArticle ${pageNumber}. Procedure\nBody.`,
      lineBoxes: [751, 750, 665, 630].map((y, index) => ({
        x: index === 1 ? 440 : 35,
        width: 120,
        height: 11,
        y,
      })),
    })),
  ).unwrap();
  expect(
    book.sections.flatMap(({ blocks }) =>
      blocks
        .filter((block) => block.type === "heading")
        .map((block) => block.plainText),
    ),
  ).toEqual([
    "Article 1. Procedure",
    "Article 2. Procedure",
    "Article 3. Procedure",
  ]);
});

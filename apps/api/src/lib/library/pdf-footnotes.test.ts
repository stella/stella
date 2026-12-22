import { expect, test } from "bun:test";

import { plainTextOf } from "@stll/legal-ast/document-ast";

import { ingestPdfPages } from "./ingest-pdf";

const line = (y: number, height = 9) => ({ x: 50, y, width: 300, height });

const page = {
  pageNumber: 1,
  pointHeight: 800,
  text: "Výklad.¹² Podrobnosti¹² viz též.[3]\n\n12 První poznámka.\n\n[3] Druhá poznámka.",
  lineBoxes: [line(550, 12), line(0, 0), line(155), line(0, 0), line(120)],
};

test("PDF calls link to one printed note body and retain selection offsets", () => {
  const book = ingestPdfPages([page]).unwrap();
  expect(book.completenessManifest.footnoteCount).toBe(2);
  const blocks = book.sections.flatMap((section) => section.blocks);
  const [body, first, second] = blocks;
  if (!first || !second) {
    expect.unreachable("Both printed note bodies should survive ingestion");
  }
  expect(
    body?.type === "paragraph" &&
      body.inlines.filter((node) => node.type === "link"),
  ).toEqual(
    [first, first, second].map((target, index) => ({
      type: "link",
      href: `#${target.anchorId}`,
      children: [{ type: "text", text: index === 2 ? "[3]" : "¹²" }],
    })),
  );
  expect(
    blocks
      .map((block) => {
        if (block.type !== "paragraph") {
          return block.type;
        }
        expect(plainTextOf(block.inlines)).toBe(block.plainText);
        if (!block.note) {
          return block.plainText;
        }
        expect(block.note.noteId).toBe(block.anchorId);
        expect(block.plainText.startsWith(block.note.label)).toBe(true);
        return block.plainText;
      })
      .join("\n\n"),
  ).toBe(page.text);
  expect(book.sections.flatMap((section) => section.notes)).toEqual([]);
});

test("PDF notes stay plain across shard and page boundaries", () => {
  const split = ingestPdfPages([page], { maxBlocksPerShard: 1 }).unwrap();
  const separate = ingestPdfPages([
    { ...page, text: "Výklad.¹²", lineBoxes: [line(550, 12)] },
    {
      ...page,
      pageNumber: 2,
      text: "12 První poznámka.",
      lineBoxes: [line(120)],
    },
  ]).unwrap();
  for (const book of [split, separate]) {
    expect(book.completenessManifest.footnoteCount).toBe(0);
    for (const { blocks } of book.sections) {
      for (const block of blocks) {
        expect(block.type === "paragraph" && block.inlines).toEqual([
          { type: "text", text: block.plainText },
        ]);
      }
    }
  }
});

test("PDF numbers need a unique small-print match at the foot of the page", () => {
  for (const candidate of [
    { ...page, text: "Plocha 10 m² a § 10¹².\n\n12 Číslo.\n\n2 Plocha." },
    { ...page, text: "Výklad.¹²\n\n12 První.\n\n12 Druhá." },
    { ...page, text: "Výklad.12\n\n12 První.\n\n3 Druhá." },
    { ...page, lineBoxes: null },
    { ...page, lineBoxes: page.lineBoxes.slice(0, 3) },
    { ...page, lineBoxes: page.lineBoxes.map((box) => line(box.y, 12)) },
    {
      ...page,
      lineBoxes: page.lineBoxes.map((box) => line(box.y + 190, box.height)),
    },
  ]) {
    const book = ingestPdfPages([candidate]).unwrap();
    expect(book.completenessManifest.footnoteCount).toBe(0);
    expect(
      book.sections
        .flatMap(({ blocks }) => blocks.map((block) => block.plainText))
        .join("\n\n"),
    ).toBe(candidate.text);
  }
});

test("sequential flattened calls resolve adjacent notes with wrapped prose", () => {
  const book = ingestPdfPages([
    {
      ...page,
      text: "Výklad.12 Podrobnosti.13\n12 První poznámka\nna dvou řádcích.\n13 Další poznámka.",
      lineBoxes: [line(550, 12), line(156), line(145), line(134)],
    },
  ]).unwrap();
  expect(book.completenessManifest.footnoteCount).toBe(2);
  const blocks = book.sections.flatMap((section) => section.blocks);
  expect(blocks.map((block) => block.plainText)).toEqual([
    "Výklad.12 Podrobnosti.13",
    "12 První poznámka na dvou řádcích.",
    "13 Další poznámka.",
  ]);
});

test("flattened markers need ordered, unique calls outside citation and decimal tokens", () => {
  for (const body of [
    "3.12 a 4.13",
    "Čl.12 a čl.13",
    "Výklad.2012 Podrobnosti.2013",
    "Výklad.13 Podrobnosti.12",
    "Výklad.12 Výklad.12 Podrobnosti.13",
    "Výklad.12 Podrobnosti.14",
  ]) {
    const book = ingestPdfPages([
      { ...page, text: `${body}\n\n12 První.\n\n13 Druhá.` },
    ]).unwrap();
    expect(book.completenessManifest.footnoteCount).toBe(0);
  }
});

const raisedNumber = (y: number, x = 50) => ({ x, y, height: 5, width: 6 });
const noteLine = (y: number) => ({ ...line(y, 9), x: 60 });

test("raised labels join their own small-print bodies before paragraph reconstruction", () => {
  const book = ingestPdfPages([
    {
      ...page,
      text: "První úvaha.41 Druhá úvaha.42\n41\nPrvní poznámka\nna dvou řádcích.\n42\nDruhá poznámka.",
      lineBoxes: [
        line(500, 12),
        raisedNumber(144),
        noteLine(140),
        noteLine(129),
        raisedNumber(122),
        noteLine(118),
      ],
    },
  ]).unwrap();
  expect(book.completenessManifest.footnoteCount).toBe(2);
  const blocks = book.sections.flatMap((section) => section.blocks);
  expect(blocks.map((block) => block.plainText)).toEqual([
    "První úvaha.41 Druhá úvaha.42",
    "41 První poznámka na dvou řádcích.",
    "42 Druhá poznámka.",
  ]);
  expect(
    blocks.map((block) => block.type === "paragraph" && block.note?.label),
  ).toEqual([undefined, "41", "42"]);
});

test("a raised call isolated above a body line stays in extraction order", () => {
  const book = ingestPdfPages([
    {
      ...page,
      text: "41\nVýklad pokračuje.\n41\nPoznámka.",
      lineBoxes: [
        raisedNumber(504, 220),
        line(500, 12),
        raisedNumber(144),
        noteLine(140),
      ],
    },
  ]).unwrap();
  const blocks = book.sections.flatMap((section) => section.blocks);
  expect(book.completenessManifest.footnoteCount).toBe(1);
  const links = blocks.flatMap((block) =>
    block.type === "paragraph"
      ? block.inlines.filter((node) => node.type === "link")
      : [],
  );
  expect(plainTextOf(links)).toBe("41");
  expect(blocks.map((block) => block.plainText).join(" ")).toBe(
    "41 Výklad pokračuje. 41 Poznámka.",
  );
});

test("separate numbers outside the note and call geometry stay unlinked", () => {
  for (const [call, label] of [
    [raisedNumber(500, 220), raisedNumber(144)],
    [raisedNumber(504, 480), raisedNumber(144)],
    [raisedNumber(504, 220), raisedNumber(168)],
    [raisedNumber(504, 220), raisedNumber(144, 20)],
  ] as const) {
    const book = ingestPdfPages([
      {
        ...page,
        text: "41\nVýklad pokračuje.\n41\nPoznámka.",
        lineBoxes: [call, line(500, 12), label, noteLine(140)],
      },
    ]).unwrap();
    expect(book.completenessManifest.footnoteCount).toBe(0);
    expect(
      book.sections
        .flatMap(({ blocks }) => blocks.map((block) => block.plainText))
        .join(" "),
    ).toBe("41 Výklad pokračuje. 41 Poznámka.");
  }
});

test("closing punctuation supports a sequence containing one ambiguous decimal", () => {
  for (const [body, count] of [
    ["‘Finding’.7 Under rule 8.8 (confirmed).9", 3],
    ["Rate 0.7 cost 3.8 (confirmed).9", 0],
  ] as const) {
    const book = ingestPdfPages([
      {
        ...page,
        text: `${body}\n7 First.\n8 Second.\n9 Third.`,
        lineBoxes: [line(540, 12), line(140), line(129), line(118)],
      },
    ]).unwrap();
    expect(book.completenessManifest.footnoteCount).toBe(count);
  }
});

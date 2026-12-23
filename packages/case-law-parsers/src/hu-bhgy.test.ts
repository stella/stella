import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import {
  courtNumberPositions,
  huDecisionDateFrom,
  huDecisionTypeFrom,
  huDocketFrom,
  parseHuBhgyDecision as uncheckedParseHuBhgyDecision,
  parseHuBhgyDecisionV34,
} from "@stll/case-law-parsers/hu-bhgy";
import { guardParser } from "@stll/case-law-parsers/parser-reader-guard";
import {
  readRtf as readRtfDocument,
  readRtfString,
} from "@stll/case-law-parsers/rtf-reader";
import {
  VISIBLE_FIELD_DOCUMENT,
  VISIBLE_RUN_CASES,
  visibleRunDocument,
} from "@stll/case-law-parsers/run-content-text.fixtures";
import { inlinesToPlainText } from "@stll/case-law-parsers/shared-inlines";
import type {
  BlockContent,
  Document as FolioDocument,
  Footnote,
  Paragraph,
  ParagraphAlignment,
} from "@stll/docx-core/model";
/**
 * The Hungarian parser, twice over.
 *
 * The first half is fixture-free: a document is written out as folio blocks, so
 * a failure names the construct the parser read wrong rather than a decision.
 * The second half drives the two readers over decisions the publisher actually
 * served — one from each era — and asserts the AST they produce, which is the
 * only place the DOCX-versus-RTF difference is visible.
 */
import { parseDocx, table } from "@stll/folio-core/server";
import {
  DECISION_IDENTIFIER_MAX_LENGTH,
  DECISION_IDENTIFIER_TYPES,
  isDecisionIdentifier,
} from "@stll/legal-ast/decision-identifier";
import type { Block } from "@stll/legal-ast/document-ast";
import { assertProperty } from "@stll/property-testing";

import {
  assertNotePath,
  furnitureRtf,
  LINE_BOUNDARIES,
  NOTE_PATHS,
  notePathDocument,
  noteTableRtf,
} from "./document-note-paths.fixtures";
import { RETAINED_HU_CLOSING_EXCERPTS } from "./hu-bhgy-closing-date.fixtures";
import { PARSER_FIXTURES_DIR } from "./parser-fixtures-dir";
import { assertRtfLineParity } from "./rtf-line-parity.fixtures";

const parseHuBhgyDecision = (
  ...args: Parameters<typeof uncheckedParseHuBhgyDecision>
) => {
  const legacy = guardParser(parseHuBhgyDecisionV34)(...args);
  const next = guardParser(uncheckedParseHuBhgyDecision)(...args);
  // Every synthetic, generated and retained document uses this invariant.
  expect(next.documentAst.blocks).toEqual(legacy.documentAst.blocks);
  expect(next.sections).toEqual(legacy.sections);
  expect(next.fulltext).toBe(legacy.fulltext);
  if (legacy.decisionDate !== undefined) {
    expect(next.decisionDate).toBe(legacy.decisionDate);
    expect(next.documentAst.metadata).toEqual(legacy.documentAst.metadata);
  }
  return next;
};

const readRtf = (input: Uint8Array) => {
  const document = readRtfDocument(input);
  assertRtfLineParity(input, document);
  return document;
};

const FIXTURES_DIR = PARSER_FIXTURES_DIR;

const CENTERED: ParagraphAlignment = "center";

const ZERO_WIDTH_SPACE = String.fromCodePoint(0x20_0b);

type LineSpec = {
  text: string;
  bold?: boolean;
  centered?: boolean;
  footnotes?: readonly number[];
};

const paragraphOf = ({
  bold,
  centered,
  text,
  footnotes = [],
}: LineSpec): Paragraph => ({
  type: "paragraph",
  ...(centered === true ? { formatting: { alignment: CENTERED } } : {}),
  content: [
    {
      type: "run",
      ...(bold === true ? { formatting: { bold: true } } : {}),
      content: [
        { type: "text", text },
        ...footnotes.map((id) => ({ type: "footnoteRef" as const, id })),
      ],
    },
  ],
});

const documentOf = (
  lines: readonly LineSpec[],
  footnotes: readonly Footnote[] = [],
): FolioDocument => {
  const content: BlockContent[] = lines.map(paragraphOf);
  return {
    package: {
      document: { content },
      ...(footnotes.length === 0 ? {} : { footnotes: [...footnotes] }),
    },
  };
};

const documentInput = (
  document: FolioDocument,
  context: { listedCaseNumber?: string; listedDecisionYear?: number } = {},
): Parameters<typeof uncheckedParseHuBhgyDecision>[0] => ({
  document,
  listedCaseNumber: context.listedCaseNumber ?? "Gfv.30091/1900/4",
  listedDecisionYear: context.listedDecisionYear,
  court: "Kúria",
  sourceUrl: "https://eakta.birosag.hu/anonimizalt-hatarozatok?azonosito=x",
  documentUrl: "https://eakta.birosag.hu/hatarozat-letoltes/?azonosito=x",
  documentId: "3cca08de",
  statutes: [],
});

const parseDocument = (
  document: FolioDocument,
  context: Parameters<typeof documentInput>[1] = {},
) => parseHuBhgyDecision(documentInput(document, context));

const parse = (lines: readonly LineSpec[], footnotes?: readonly Footnote[]) =>
  parseDocument(documentOf(lines, footnotes));

const visibleDocumentParagraph = (document: FolioDocument) =>
  parseDocument({
    package: {
      ...document.package,
      document: {
        content: [
          paragraphOf({ text: "Indokolás" }),
          ...document.package.document.content,
        ],
      },
    },
  }).documentAst.blocks.find((block) => block.type === "paragraph");

test("HU field results keep visible hyphens and omit instructions", () => {
  const block = visibleDocumentParagraph(VISIBLE_FIELD_DOCUMENT);
  expect(block?.type).toBe("paragraph");
  if (block?.type !== "paragraph") {
    return;
  }
  expect(block.plainText).toBe("word\u2011word");
  expect(inlinesToPlainText(block.inlines)).toBe("word\u2011word");
});

test.each(Object.values(VISIBLE_RUN_CASES))(
  "HU run kind $item.type preserves its visible characters",
  ({ item, text }) => {
    const block = visibleDocumentParagraph(visibleRunDocument(item));
    expect(block?.type).toBe("paragraph");
    if (block?.type !== "paragraph") {
      return;
    }
    expect(block.plainText).toBe(`word${text}word`);
    expect(inlinesToPlainText(block.inlines)).toBe(`word${text}word`);
  },
);

test.each(["  ", "\t", "\u00a0", " \t\u00a0"])(
  "HU numbered paragraphs use the same normalized text axis after leading %j",
  (leading) => {
    const result = parse([
      { text: "Indokolás" },
      { text: `${leading}[31] Body  `, bold: true },
    ]);
    const block = result.documentAst.blocks.find(
      (candidate) => candidate.type === "paragraph" && candidate.number === 31,
    );
    expect(block?.plainText).toBe("Body");
    expect(
      block?.type === "paragraph"
        ? inlinesToPlainText(block.inlines)
        : undefined,
    ).toBe("Body");
    expect(block?.type === "paragraph" ? block.inlines : undefined).toEqual([
      { type: "bold", children: [{ type: "text", text: "Body" }] },
    ]);
  },
);

/** One paragraph whose lines a soft break joins, as a DOCX `w:br` does. */
const softBrokenParagraph = (lines: readonly string[]): Paragraph => ({
  type: "paragraph",
  content: lines.flatMap((text, index): Paragraph["content"] => [
    ...(index === 0
      ? []
      : [{ type: "run" as const, content: [{ type: "break" as const }] }]),
    { type: "run", content: [{ type: "text", text }] },
  ]),
});

/** A body of an `Indokolás` heading and the given paragraphs, with notes. */
const bodyOf = (
  paragraphs: readonly Paragraph[],
  footnotes: readonly Footnote[] = [],
): FolioDocument => ({
  package: {
    document: {
      content: [paragraphOf({ text: "Indokolás" }), ...paragraphs],
    },
    ...(footnotes.length === 0 ? {} : { footnotes: [...footnotes] }),
  },
});

const shapeOfBlock = (block: Block): string => {
  if (block.type === "heading") {
    return `h${block.level}:${block.role ?? ""}:${block.plainText}`;
  }
  if (block.type === "paragraph") {
    const number = block.number === undefined ? "" : `#${block.number}`;
    return `p:${block.role ?? ""}${number}:${block.plainText}`;
  }
  return `${block.type}:${block.plainText}`;
};

const shapeOf = (blocks: readonly Block[]): string[] =>
  blocks.map(shapeOfBlock);

test("custom XML wrappers retain every body and table-cell paragraph", () => {
  const document = documentOf([
    { text: "Indokolás" },
    { text: "[1] A bíróság minden szót megőriz." },
    { text: "[2] A következő bekezdés is megmarad." },
  ]);
  document.package.document.content.push(
    table({
      rows: [
        [
          {
            content: [paragraphOf({ text: "A cella teljes szövege." })],
          },
        ],
      ],
    }),
  );
  const expected = parseDocument(document).documentAst;
  const wrap = (content: BlockContent[]) =>
    ({
      type: "blockCustomXml",
      openingXml: '<w:customXml w:element="decision">',
      closingXml: "</w:customXml>",
      content,
    }) satisfies BlockContent;
  for (const depth of [1, 2, 4]) {
    let content = document.package.document.content.map(
      (block): BlockContent =>
        block.type === "table"
          ? {
              ...block,
              rows: block.rows.map((row) => ({
                ...row,
                cells: row.cells.map((cell) => ({
                  ...cell,
                  content: [wrap(cell.content)],
                })),
              })),
            }
          : block,
    );
    for (let level = 0; level < depth; level += 1) {
      content = [wrap(content)];
    }
    const wrapped = {
      ...document,
      package: {
        ...document.package,
        document: {
          ...document.package.document,
          content,
        },
      },
    };
    expect(parseDocument(wrapped).documentAst).toEqual(expected);
  }
});

// ── Dates, kinds and dockets ─────────────────────────────

describe("the decision's own date", () => {
  test("reads the spelled month the current era prints", () => {
    expect(huDecisionDateFrom("Budapest, 2025. október 1.")).toBe("2025-10-01");
    expect(huDecisionDateFrom("Győr, 2009. június 30. napján")).toBe(
      "2009-06-30",
    );
  });

  test("reads the all-numeric form the legacy era prints", () => {
    expect(huDecisionDateFrom("Budapest, 2024.05.06.")).toBe("2024-05-06");
  });

  test("a line with no date states none, rather than a guess from the year", () => {
    expect(huDecisionDateFrom("Rendelkező rész")).toBeUndefined();
    expect(huDecisionDateFrom("Budapest, 2025. brumaire 1.")).toBeUndefined();
  });
});

type HungarianDateParts = {
  year: number;
  month: number;
  day: number;
};

const spelledHungarianDate = ({ year, month, day }: HungarianDateParts) => {
  const monthName =
    month >= 1 && month <= 12
      ? new Intl.DateTimeFormat("hu-HU", {
          month: "long",
          timeZone: "UTC",
        }).format(new Date(Date.UTC(2000, month - 1, 1)))
      : "ismeretlen";
  return { year, monthName, day };
};

const HUNGARIAN_CLOSING_SHAPES = [
  {
    name: "month marker",
    render: ({
      year,
      monthName,
      day,
    }: ReturnType<typeof spelledHungarianDate>) =>
      `Budapest, ${year}. ${monthName} hó ${day}. napján`,
  },
  {
    name: "year and month markers",
    render: ({
      year,
      monthName,
      day,
    }: ReturnType<typeof spelledHungarianDate>) =>
      `Budapest, ${year}. év ${monthName} hó ${day}. napján`,
  },
  {
    name: "adjectival year and month markers",
    render: ({
      year,
      monthName,
      day,
    }: ReturnType<typeof spelledHungarianDate>) =>
      `Budapest, ${year}. évi ${monthName} hó ${day}. napján`,
  },
  {
    name: "year marker",
    render: ({
      year,
      monthName,
      day,
    }: ReturnType<typeof spelledHungarianDate>) =>
      `Budapest, ${year}. év ${monthName} ${day}. napján`,
  },
  {
    name: "omitted place",
    render: ({
      year,
      monthName,
      day,
    }: ReturnType<typeof spelledHungarianDate>) =>
      `, ${year}. ${monthName} ${day}.`,
  },
  {
    name: "short lowercase place",
    render: ({
      year,
      monthName,
      day,
    }: ReturnType<typeof spelledHungarianDate>) =>
      `őr, ${year}. ${monthName} ${day}.`,
  },
  {
    name: "anonymized place with a digit",
    render: ({
      year,
      monthName,
      day,
    }: ReturnType<typeof spelledHungarianDate>) =>
      `Helység3, ${year}. ${monthName} ${day}.`,
  },
  {
    name: "parenthesized anonymized place",
    render: ({
      year,
      monthName,
      day,
    }: ReturnType<typeof spelledHungarianDate>) =>
      `(helység), ${year}. ${monthName} ${day}.`,
  },
  {
    name: "anonymized place without a separator",
    render: ({
      year,
      monthName,
      day,
    }: ReturnType<typeof spelledHungarianDate>) =>
      `helység neve ${year}. ${monthName} hó ${day}. napján`,
  },
  {
    name: "indented closing",
    render: ({
      year,
      monthName,
      day,
    }: ReturnType<typeof spelledHungarianDate>) =>
      `${"\u00a0".repeat(7)} Budapest, ${year}. ${monthName} ${day}. `,
  },
  {
    name: "redacted place",
    render: ({
      year,
      monthName,
      day,
    }: ReturnType<typeof spelledHungarianDate>) =>
      `..., ${year}. ${monthName} ${day}.`,
  },
  {
    name: "ellipsis-redacted place",
    render: ({
      year,
      monthName,
      day,
    }: ReturnType<typeof spelledHungarianDate>) =>
      `………., ${year}. ${monthName} ${day}.`,
  },
  {
    name: "long month marker",
    render: ({
      year,
      monthName,
      day,
    }: ReturnType<typeof spelledHungarianDate>) =>
      `Budapest, ${year}. évi ${monthName} hónap ${day}. napján.`,
  },
  {
    name: "trailing comma",
    render: ({
      year,
      monthName,
      day,
    }: ReturnType<typeof spelledHungarianDate>) =>
      `Budapest, ${year}. ${monthName} hó ${day}. napján,`,
  },
  {
    name: "bare date with an inflected day",
    render: ({
      year,
      monthName,
      day,
    }: ReturnType<typeof spelledHungarianDate>) =>
      `${year}. ${monthName} ${day}-án`,
  },
] as const;

const closingDocument = (line: string, boundary: "paragraph" | "soft-break") =>
  boundary === "paragraph"
    ? documentOf([
        { text: "Indokolás" },
        { text: "[1] A bíróság döntése." },
        { text: line },
        { text: "Dr. Példa Anna s.k. bíró" },
      ])
    : bodyOf([
        paragraphOf({ text: "Indokolás" }),
        softBrokenParagraph([
          "[1] A bíróság döntése.",
          line,
          "Dr. Példa Anna s.k. bíró",
        ]),
      ]);

describe("a place and date the decision mentions", () => {
  // Shapes from Kúria and tribunal decisions: a defendant's place and date of
  // birth, a marriage, a treaty's signing; each set as its own line above the
  // word that finishes the sentence, so it looks like a closing line.
  test.each([
    {
      name: "a defendant's birth",
      mention: "Budapesten, 1964. január 12. napján",
      after: "született, magyar állampolgár, büntetlen előéletű",
    },
    {
      name: "a marriage",
      mention: "Győrben, 1994. augusztus 13. napján",
      after: "megkötött házasságát a bíróság felbontja.",
    },
    {
      name: "a treaty's signing",
      mention: "Rómában, 1950. november 4-én",
      after: "kelt Egyezmény 6. cikke szerint.",
    },
  ])("$name does not date the decision", ({ mention, after }) => {
    const parsed = parseDocument(
      documentOf([
        { text: "A Fővárosi Törvényszék ítélete", bold: true, centered: true },
        { text: "Rendelkező rész" },
        { text: mention },
        { text: after },
        { text: "Indokolás" },
        { text: "[1] A bíróság a vádat megalapozottnak találta." },
        { text: "Budapest, 2024. március 5." },
        { text: "Dr. Példa Anna s.k. bíró" },
      ]),
      { listedCaseNumber: "B.108/2023/24", listedDecisionYear: 2024 },
    );
    expect(parsed.decisionDate).toBe("2024-03-05");
    const roles = parsed.documentAst.blocks.flatMap((block) =>
      block.type === "paragraph" && block.plainText === mention
        ? [block.role]
        : [],
    );
    expect(roles).not.toContain("closing");
    const reasons = parsed.documentAst.blocks.find(
      (block) =>
        block.type === "paragraph" &&
        block.plainText.startsWith("[1] A bíróság"),
    );
    expect(reasons?.type === "paragraph" ? reasons.role : undefined).not.toBe(
      "signature",
    );
  });

  test("a closing line in the docket's own year still dates the decision", () => {
    const parsed = parseDocument(
      documentOf([
        { text: "A Kúria végzése", bold: true, centered: true },
        { text: "Indokolás" },
        { text: "[1] A Kúria a kérelmet elutasította." },
        { text: "Budapest, 2023. december 1." },
        { text: "Dr. Példa Anna s.k. bíró" },
      ]),
      { listedCaseNumber: "B.108/2023/24", listedDecisionYear: 2023 },
    );
    expect(parsed.decisionDate).toBe("2023-12-01");
  });
});

describe("Hungarian closing date shapes", () => {
  for (const shape of HUNGARIAN_CLOSING_SHAPES) {
    test.each(["paragraph", "soft-break"] as const)(
      `${shape.name} retains a dated read or typed refusal across a %s boundary`,
      (boundary) => {
        const line = shape.render(
          spelledHungarianDate({ year: 2024, month: 6, day: 13 }),
        );
        const document = closingDocument(line, boundary);
        const parsed = parseDocument(document);
        const legacy = parseHuBhgyDecisionV34(documentInput(document));
        const expected =
          boundary === "soft-break" ? legacy.decisionDate : "2024-06-13";
        expect(parsed.decisionDate).toBe(expected);
        expect(parsed.documentAst.metadata.decisionDate).toBe(expected ?? null);
        if (expected === undefined) {
          expect(parsed.decisionDateResolution).toMatchObject({
            type: "not-resolved",
            reason: "no-qualified-closing",
            reasonCounts: { "numbered-body": 1 },
          });
        }
      },
    );
  }

  test("a closing formula ends a continued history header", () => {
    const parsed = parse([
      { text: "A bíróság" },
      {
        text: "A másodfokú bíróság neve és a jogerős határozat száma: Példa Törvényszék, 1.P.20.001/2023/2.",
      },
      { text: "[1] A bíróság döntése." },
      { text: "Pécs, 2024. február 4." },
      { text: "Dr. Példa Anna s.k. bíró" },
    ]);
    expect(parsed.decisionDate).toBe("2024-02-04");
  });

  test.each([
    ["timestamp reference", "város, időbélyegző szerint."],
    [
      "electronic timestamp reference",
      "Budapest, elektronikus dátumbélyegző szerint",
    ],
    ["empty date placeholder", "Dátum"],
    ["redacted place without a date", "..., dátum"],
    [
      "running reference after a redacted place",
      "..., 2024. június 13. napján kelt ítélet",
    ],

    ["case summary citation", "(Kúria Kfv.IV.38.001/2020.)"],
    ["administrative attachment date", "helység1. 2024. 03.25."],
  ])("%s states no court decision date", (_name, line) => {
    expect(
      parseDocument(closingDocument(line, "paragraph")).decisionDate,
    ).toBeUndefined();
  });

  test("a certification in separate paragraphs does not date the decision", () => {
    const parsed = parse([
      { text: "Indokolás" },
      { text: "[1] A bíróság döntése." },
      { text: "A kiadmány hiteléül:" },
      { text: "Budapest, 2024. június 13." },
      { text: "Dr. Példa Anna s.k. bíró" },
    ]);
    expect(parsed.decisionDate).toBeUndefined();
  });

  test("a certification marker after a soft break excludes subsequent dated paragraphs", () => {
    const parsed = parseDocument(
      bodyOf([
        paragraphOf({ text: "Indokolás" }),
        softBrokenParagraph(["[1] A bíróság döntése.", "A kiadmány hiteléül:"]),
        paragraphOf({ text: "Budapest, 2024. június 13." }),
        paragraphOf({ text: "Dr. Példa Anna s.k. bíró" }),
      ]),
    );
    expect(parsed.decisionDate).toBeUndefined();
  });

  test("a bare date without a following signature does not date the decision", () => {
    expect(
      parse([
        { text: "Indokolás" },
        { text: "2024. június 13-án" },
        { text: "Az elsőfokú bíróság tárgyalást tartott." },
      ]).decisionDate,
    ).toBeUndefined();
  });

  test.each(["bíró", "előadó bíró", "tanácselnök", "a tanács elnöke"])(
    "a bare date before a signature bearing the %s role dates both paragraph layouts",
    (role) => {
      const signature = `Dr. Példa Anna s.k. ${role}`;
      const paragraph = parse([
        { text: "Indokolás" },
        { text: "[1] A bíróság döntése." },
        { text: "2024. június 13-án" },
        { text: signature },
      ]);
      const softBreak = parseDocument(
        bodyOf([
          paragraphOf({ text: "Indokolás" }),
          softBrokenParagraph([
            "[1] A bíróság döntése.",
            "2024. június 13-án",
            signature,
          ]),
        ]),
      );

      expect(paragraph.decisionDate).toBe("2024-06-13");
      expect(softBreak.decisionDate).toBe("2024-06-13");
    },
  );

  test("a soft-broken paragraph can open with a bare decision date", () => {
    const parsed = parseDocument(
      bodyOf([
        paragraphOf({ text: "Indokolás" }),
        softBrokenParagraph(["2024. június 13-án", "Dr. Példa Anna s.k. bíró"]),
      ]),
    );

    expect(parsed.decisionDate).toBe("2024-06-13");
    expect(parsed.documentAst.metadata.decisionDate).toBe("2024-06-13");
  });
});

const isGregorianDay = ({ year, month, day }: HungarianDateParts) => {
  if (month < 1 || month > 12 || day < 1) {
    return false;
  }
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  if (month === 2) {
    return day <= (leap ? 29 : 28);
  }
  const lastDay = [4, 6, 9, 11].includes(month) ? 30 : 31;
  return day <= lastDay;
};

describe("closing-date ownership", () => {
  test.each(RETAINED_HU_CLOSING_EXCERPTS)(
    "retained closing excerpt: $name",
    ({ date, paragraphs }) => {
      const document = documentOf([
        { text: "Indokolás" },
        ...paragraphs.map((text) => ({ text })),
      ]);
      const legacy = parseHuBhgyDecisionV34({
        document,
        listedCaseNumber: "Kfv.1/1900/2",
        listedDecisionYear: Number(date.slice(0, 4)),
        court: "Bíróság",
        sourceUrl: "",
        documentUrl: "",
        documentId: "fixture",
        statutes: [],
      });
      expect(legacy.decisionDate).toBeUndefined();
      const parsed = parseDocument(document, {
        listedCaseNumber: "Kfv.1/1900/2",
        listedDecisionYear: Number(date.slice(0, 4)),
      });
      expect(parsed.decisionDate).toBe(date);
      expect(parsed.decisionDateResolution).toMatchObject({
        type: "resolved",
        source: "closing-fallback",
      });
    },
  );

  test.each([
    { tail: ["Példa Anna s.k."], reason: "judicial-signature-absent" },
    {
      tail: [
        "Dr. Példa Anna s.k. bíró",
        "Záradék",
        "[2] Az indokolás folytatódik.",
      ],
      reason: "substantive-after-signature",
    },
    {
      tail: [
        "Dr. Példa Anna s.k. bíró",
        "Melléklet",
        "Az indokolás folytatódik.",
      ],
      reason: "substantive-after-signature",
    },
  ])("unverified or continued signature tail: $reason", ({ tail, reason }) => {
    const parsed = parse([
      { text: "Indokolás" },
      { text: "..., 2019. március hónap 12.," },
      ...tail.map((text) => ({ text })),
    ]);
    expect(parsed.decisionDate).toBeUndefined();
    expect(parsed.decisionDateResolution.candidates.at(0)?.qualification).toBe(
      reason,
    );
  });

  test.each([
    "Záradék: [2] Az indokolás folytatódik.",
    "A kiadmány hiteléül: a bizonyítékokat a bíróság újraértékelte.",
    "Melléklet: az ügy érdemi elbírálása folytatódik.",
  ])("an inline boundary remainder is not swallowed: %s", (continuation) => {
    const parsed = parse([
      { text: "Indokolás" },
      { text: "..., 2019. március hónap 12.," },
      { text: "Dr. Példa Anna s.k. bíró" },
      { text: continuation },
    ]);
    expect(parsed.decisionDate).toBeUndefined();
  });

  test("a finality keyword does not authorize substantive prose", () => {
    const parsed = parse([
      { text: "Indokolás" },
      { text: "..., 2019. március hónap 12.," },
      { text: "Dr. Példa Anna s.k. bíró" },
      { text: "Záradék" },
      {
        text: "A korábbi döntés jogerős, azonban az indítvány érdemi elbírálása folytatódik.",
      },
    ]);
    expect(parsed.decisionDate).toBeUndefined();
  });

  test.each(["”", "’"])(
    "an unmatched closing quote rejects date enrichment: %s",
    (quote) => {
      const parsed = parse([
        { text: "Indokolás" },
        { text: "..., 2019. március hónap 12.," },
        { text: "Dr. Példa Anna s.k. bíró" },
        { text: quote },
      ]);
      expect(parsed.decisionDate).toBeUndefined();
      expect(parsed.decisionDateResolution).toMatchObject({
        type: "not-resolved",
        reason: "unbalanced-quotation",
      });
    },
  );

  test("correction prose cannot remove the first judicial closing from ambiguity", () => {
    const parsed = parse([
      { text: "Indokolás" },
      { text: "..., 2019. március hónap 12.," },
      { text: "Dr. Példa Anna s.k. bíró" },
      { text: "A szöveg javítva." },
      { text: "..., 2019. március hónap 13.," },
      { text: "Dr. Példa Anna s.k. bíró" },
    ]);
    expect(parsed.decisionDate).toBeUndefined();
    expect(parsed.decisionDateResolution).toMatchObject({
      type: "ambiguous",
      reason: "distinct-judicial-dates",
    });
    expect(
      parsed.decisionDateResolution.candidates.filter(
        (candidate) => candidate.judicialSignature.length > 0,
      ),
    ).toHaveLength(2);
  });

  test.each([
    { open: "»", close: "«" },
    { open: "„", close: "”" },
    { open: '"', close: '"' },
  ])(
    "quotation scope suppresses judicial closing in $open...$close",
    ({ open, close }) => {
      const parsed = parse([
        { text: "Indokolás" },
        { text: `Idézet: ${open}` },
        { text: "A korábbi döntés szövege." },
        { text: "..., 2019. március hónap 12.," },
        { text: "Dr. Példa Anna s.k. bíró" },
        { text: close },
      ]);
      expect(parsed.decisionDate).toBeUndefined();
      expect(
        parsed.decisionDateResolution.candidates.at(0)?.qualification,
      ).toBe("quoted");
    },
  );

  test("any unclosed quotation anywhere leaves the fallback undated", () => {
    const parsed = parse([
      { text: "Indokolás" },
      { text: "..., 2019. március hónap 12.," },
      { text: "Dr. Példa Anna s.k. bíró" },
      { text: "A kiadmány hiteléül:" },
      { text: "» befejezetlen" },
    ]);
    expect(parsed.decisionDate).toBeUndefined();
    expect(parsed.decisionDateResolution).toMatchObject({
      type: "not-resolved",
      reason: "unbalanced-quotation",
      reasonCounts: { "unbalanced-quotation": 1 },
    });
  });

  test.each([
    { formatting: { indentLeft: 720 }, text: "..., 2019. március hónap 12.," },
    { formatting: {}, text: "\t..., 2019. március hónap 12.," },
  ])("an indentation-only closing is not promoted", ({ formatting, text }) => {
    const paragraph = { ...paragraphOf({ text }), formatting };
    const parsed = parseDocument(
      bodyOf([
        paragraphOf({ text: "Indokolás" }),
        paragraph,
        paragraphOf({ text: "Dr. Példa Anna s.k. bíró" }),
      ]),
    );
    expect(parsed.decisionDate).toBeUndefined();
    expect(parsed.decisionDateResolution.candidates.at(0)?.qualification).toBe(
      "indented-quotation",
    );
  });

  test.each([
    "Az elsőfokú ítélet keltezése:",
    "A tárgyalás helye és ideje:",
    "A támadott közigazgatási határozat keltezése:",
    "A születés helye és ideje:",
    "A másik határozat kelte:",
    "Az idézett ítélet keltezése:",
  ])("%s is another event, across both paragraph layouts", (label) => {
    for (const boundary of ["paragraph", "soft-break"] as const) {
      const lines = [
        label,
        "..., 2015. március hónap 3.,",
        "Budapest, 2019. március 12.",
        "Dr. Példa Anna s.k. bíró",
      ];
      const document =
        boundary === "paragraph"
          ? documentOf([
              { text: "Indokolás" },
              ...lines.map((text) => ({ text })),
            ])
          : bodyOf([
              paragraphOf({ text: "Indokolás" }),
              softBrokenParagraph(lines),
            ]);
      const parsed = parseDocument(document, {
        listedCaseNumber: "Kfv.1/2019/2",
        listedDecisionYear: 2019,
      });
      expect(parsed.decisionDate).toBe("2019-03-12");
      expect(parsed.decisionDateResolution).toMatchObject({
        type: "resolved",
        source: "v34",
        date: "2019-03-12",
        candidates: [],
      });
    }
  });

  test.each([
    "Az elsőfokú ítélet szövege:",
    "A másodfokú ítélet szövege:",
    "A támadott határozat szövege:",
    "A mellékelt ítélet:",
    "A csatolt dokumentum szövege:",
    "Az idézett okirat szövege:",
    "Az elsőfokú ítélet keltezése:",
  ])("reproduced-source scope survives every later heading: %s", (label) => {
    for (const headings of [
      ["Indokolás"],
      ["Indokolás", "Záró rész", "Indokolás"],
    ]) {
      const parsed = parseDocument(
        documentOf([
          { text: "Indokolás" },
          { text: label },
          ...headings.map((text) => ({ text })),
          { text: "A kereset alaptalan." },
          { text: "..., 2019. március hónap 12.," },
          { text: "Dr. Példa Anna s.k. bíró" },
        ]),
        { listedCaseNumber: "Kfv.1/2018/2", listedDecisionYear: 2019 },
      );
      expect(parsed.decisionDate).toBeUndefined();
      expect(parsed.documentAst.metadata.decisionDate).toBeNull();
      expect(parsed.decisionDateResolution).toMatchObject({
        type: "not-resolved",
        reason: "reproduced-decision-scope",
        reproducedDecisionLabel: label,
        reasonCounts: { "reproduced-decision-scope": 1 },
        candidates: [
          {
            date: "2019-03-12",
            qualification: "reproduced-decision-scope",
            reproducedDecisionLabel: label,
          },
        ],
      });
    }
  });

  test.each(
    [
      ["A szerződéskötés helye és ideje:"],
      ["Egyéb esemény:"],
      ["Kelt:"],
      ["A szerződéskötés helye és ideje:", "Kelt:"],
    ].map((labels) => ({ labels })),
  )(
    "an unresolved explicit label defeats terminal signature evidence: $labels",
    ({ labels }) => {
      const parsed = parseDocument(
        documentOf([
          { text: "Indokolás" },
          ...labels.map((text) => ({ text })),
          { text: "..., 2015. március 3." },
          { text: "Dr. Példa Anna s.k. bíró" },
        ]),
        { listedCaseNumber: "Kfv.1/2015/2", listedDecisionYear: 2015 },
      );
      expect(parsed.decisionDate).toBeUndefined();
      expect(parsed.decisionDateResolution).toMatchObject({
        type: "not-resolved",
        reason: labels.some((label) => label.includes("szerződés"))
          ? "reproduced-decision-scope"
          : "no-qualified-closing",
      });
      const qualification =
        parsed.decisionDateResolution.candidates.at(0)?.qualification;
      expect(
        qualification === "reproduced-decision-scope" ||
          qualification === "other-event" ||
          qualification === "unresolved-label",
      ).toBe(true);
      expect(
        parsed.documentAst.blocks.some(
          (block) => block.type === "paragraph" && block.role === "signature",
        ),
      ).toBe(false);
    },
  );

  test.each(
    [
      [
        "..., 2019. március 12.,",
        "napján kelt elsőfokú ítéletet a Kúria vizsgálta.",
      ],
      [
        "Az elsőfokú ítélet kelte, 2019. március 12.,",
        "amely ellen fellebbezést nyújtottak be.",
      ],
      [
        "Az elsőfokú bíróság",
        "Budapest, 2019. március 12.,",
        "mint a tárgyalás napja szerepel az iratokban.",
      ],
    ].map((lines) => ({ lines })),
  )("continued prose stays in the body: $lines", ({ lines }) => {
    const parsed = parseDocument(
      bodyOf([
        paragraphOf({ text: "Indokolás" }),
        softBrokenParagraph(lines),
        paragraphOf({ text: "[2] A döntés további indokolása." }),
        paragraphOf({ text: "[3] A döntés utolsó indoka." }),
      ]),
    );
    const body = parsed.documentAst.blocks.filter(
      (block) => block.type === "paragraph",
    );
    // The global v34 comparison above fixes existing roles, including the
    // old reader's classifications of date-shaped prose.
    expect(
      body.some((block) => block.plainText.includes("további indokolása")),
    ).toBe(true);
  });

  test.each([
    {
      lines: [
        "[1] Az a kiadmány hiteléül szöveg szerepel az iraton.",
        "Budapest, 2019. március 12.",
        "Dr. Példa Anna s.k. bíró",
        "Melléklet",
        "..., 2019. március hónap 13.,",
      ],
      date: "2019-03-12",
    },
    {
      lines: [
        "Az elsőfokú ítélet keltezése:",
        "..., 2015. március hónap 3.,",
        "Budapest, 2019. március 12.",
        "Dr. Példa Anna s.k. bíró",
      ],
      date: "2019-03-12",
    },
  ])(
    "an existing v34 date stays final across new syntax: $date",
    ({ lines, date }) => {
      const parsed = parseDocument(
        documentOf([{ text: "Indokolás" }, ...lines.map((text) => ({ text }))]),
        { listedCaseNumber: "Kfv.1/2018/2", listedDecisionYear: 2020 },
      );
      expect(parsed.decisionDate).toBe(date);
      expect(parsed.decisionDateResolution).toMatchObject({
        type: "resolved",
        source: "v34",
        date,
        candidates: [],
        reasonCounts: { "v34-dated": 1 },
      });
    },
  );

  test.each([
    {
      lines: ["..., 2019. március hónap 12.,"],
      rejection: "judicial-signature-absent",
    },
    {
      lines: [
        "[1] A bíróság ezt idézte: „",
        "A hosszabb idézet folytatódik.",
        "..., 2019. március hónap 12.,",
        "Dr. Példa Anna s.k. bíró",
        "”",
      ],
      rejection: "quoted",
    },
    {
      lines: [
        '[1] A bíróság ezt idézte: "',
        "A hosszabb idézet folytatódik.",
        "..., 2019. március hónap 12.,",
        "Dr. Példa Anna s.k. bíró",
        '"',
      ],
      rejection: "quoted",
    },
    {
      lines: [
        "[1] A bíróság ezt idézte: „",
        "..., 2019. március hónap 12.,",
        "Záradék",
        "[2] Az indokolás folytatódik.”",
      ],
      rejection: "quoted",
    },
    {
      lines: [
        "[1] A bíróság ezt idézte: '",
        "A hosszabb idézet folytatódik.",
        "..., 2019. március hónap 12.,",
        "Dr. Példa Anna s.k. bíró",
        "'",
      ],
      rejection: "quoted",
    },
    {
      lines: [
        "Ez a kiadmány hiteléül:",
        "..., 2019. március hónap 12.,",
        "Dr. Példa Anna s.k. bíró",
      ],
      rejection: "after-annex",
    },
    {
      lines: [
        "Melléklet",
        "..., 2019. március hónap 12.,",
        "Dr. Példa Anna s.k. bíró",
      ],
      rejection: "after-annex",
    },
    {
      lines: [
        "Záradék",
        "..., 2019. március hónap 12.,",
        "Dr. Példa Anna s.k. bíró",
      ],
      rejection: "after-annex",
    },
    {
      lines: [
        "A szerződéskötés helye és ideje:",
        "Kelt:",
        "..., 2019. március hónap 12.,",
        "Dr. Példa Anna s.k. bíró",
      ],
      rejection: "reproduced-decision-scope",
    },
    {
      lines: [
        "Az elsőfokú ítélet keltezése",
        "..., 2019. március hónap 12.,",
        "Dr. Példa Anna s.k. bíró",
      ],
      rejection: "reproduced-decision-scope",
    },
    {
      lines: [
        "Az elsőfokú ítélet keltezése:",
        "Záró rész",
        "..., 2019. március hónap 12.,",
        "Dr. Példa Anna s.k. bíró",
      ],
      rejection: "reproduced-decision-scope",
    },
    {
      lines: ["..., 2019. március hónap 12.,", "Dr. Példa Anna előadó"],
      rejection: "judicial-signature-absent",
    },
  ])(
    "undated-only fallback records $rejection without structural changes",
    ({ lines, rejection }) => {
      const parsed = parseDocument(
        documentOf([{ text: "Indokolás" }, ...lines.map((text) => ({ text }))]),
        { listedCaseNumber: "Kfv.1/2019/2", listedDecisionYear: 2019 },
      );
      expect(parsed.decisionDate).toBeUndefined();
      expect(parsed.decisionDateResolution.type).toBe("not-resolved");
      expect(
        parsed.decisionDateResolution.candidates.at(0)?.qualification,
      ).toBe(rejection);
      expect(parsed.decisionDateResolution.reasonCounts).toMatchObject({
        [rejection]: 1,
      });
    },
  );

  test.each([
    { signature: "Dr. Példa Anna bíró" },
    { signature: "Dr. Példa Anna a tanács elnöke" },
  ])(
    "an explicit named bench role supplies positive signature evidence: $signature",
    ({ signature }) => {
      const parsed = parseDocument(
        documentOf([
          { text: "Indokolás" },
          { text: "..., 2019. március hónap 12.," },
          { text: signature },
        ]),
        { listedCaseNumber: "Kfv.1/2019/2", listedDecisionYear: 2019 },
      );
      expect(parsed.decisionDate).toBe("2019-03-12");
      expect(parsed.decisionDateResolution).toMatchObject({
        type: "resolved",
        source: "closing-fallback",
      });
    },
  );

  test("a genuine signature tail dates an undated source after its quoted passage closes", () => {
    const parsed = parseDocument(
      documentOf([
        { text: "Indokolás" },
        { text: "[1] Idézett szöveg: „" },
        { text: "A korábbi döntés szövege.”" },
        { text: "Záró rész" },
        { text: "..., 2019. március hónap 12.," },
        { text: "Dr. Példa Anna s.k. bíró" },
      ]),
      { listedCaseNumber: "Kfv.1/2018/2", listedDecisionYear: 2019 },
    );
    expect(parsed.decisionDate).toBe("2019-03-12");
    expect(parsed.decisionDateResolution).toMatchObject({
      type: "resolved",
      source: "closing-fallback",
      reasonCounts: { qualified: 1 },
    });
  });

  test("distinct qualified closing dates abstain, independent of paragraph boundaries", () => {
    for (const boundary of ["paragraph", "soft-break"] as const) {
      const lines = [
        "..., 2019. március hónap 12.,",
        "Dr. Példa Anna s.k. bíró",
        "..., 2019. március hónap 13.,",
        "Dr. Példa Anna s.k. bíró",
      ];
      const parsed = parseDocument(
        boundary === "paragraph"
          ? documentOf([
              { text: "Indokolás" },
              ...lines.map((text) => ({ text })),
            ])
          : bodyOf([
              paragraphOf({ text: "Indokolás" }),
              softBrokenParagraph(lines),
            ]),
      );
      expect(parsed.decisionDate).toBeUndefined();
      expect(parsed.decisionDateResolution).toMatchObject({
        type: "ambiguous",
        reason: "distinct-judicial-dates",
      });
      expect(parsed.decisionDateResolution.candidates).toHaveLength(2);
    }
  });

  test("one unsigned date does not compete with a judicially signed closing", () => {
    for (const boundary of ["paragraph", "soft-break"] as const) {
      const lines = [
        "..., 2019. március hónap 12.,",
        "..., 2019. március hónap 13.,",
        "Dr. Példa Anna s.k. bíró",
      ];
      const document =
        boundary === "paragraph"
          ? documentOf([
              { text: "Indokolás" },
              ...lines.map((text) => ({ text })),
            ])
          : bodyOf([
              paragraphOf({ text: "Indokolás" }),
              softBrokenParagraph(lines),
            ]);
      const parsed = parseDocument(document);
      expect(parsed.decisionDate).toBe("2019-03-13");
      expect(parsed.decisionDateResolution).toMatchObject({
        type: "resolved",
        source: "closing-fallback",
        candidates: [
          { date: "2019-03-12", qualification: "judicial-signature-absent" },
          { date: "2019-03-13", qualification: "qualified" },
        ],
      });
    }
  });

  test.each([
    [
      { listedCaseNumber: "Kfv.1/2019/2", listedDecisionYear: 2020 },
      "listing-year",
    ],
    [
      { listedCaseNumber: "Kfv.1/2020/2", listedDecisionYear: 2019 },
      "before-docket-year",
    ],
  ] as const)(
    "metadata contradiction retains the date and year evidence",
    (context, reason) => {
      const parsed = parseDocument(
        closingDocument("..., 2019. március hónap 12.,", "paragraph"),
        context,
      );
      expect(parsed.decisionDate).toBeUndefined();
      expect(parsed.documentAst.metadata.decisionDate).toBeNull();
      expect(parsed.decisionDateResolution).toMatchObject({
        type: "contradicts-metadata",
        reason,
        listedDecisionYear: context.listedDecisionYear,
      });
      expect(parsed.decisionDateResolution.candidates.at(0)?.date).toBe(
        "2019-03-12",
      );
    },
  );

  test.each([
    "Budapest, 2015. március 3. napjáig",
    "2012. évi C. törvény",
    "Budapest, 2019. III. 12.",
    "Budapest, 2019. januárjában 12.",
    "Budapest, 19. március 12.",
    "„Budapest, 2019. március 12.”",
    "A másik határozat kelte, 2015. március hónap 3.",
  ])("an unsupported or quoted date is not promoted: %s", (line) => {
    expect(
      parseDocument(closingDocument(line, "paragraph")).decisionDate,
    ).toBeUndefined();
  });
});

test("v34-dated inputs never acquire a different date from expanded closing syntax", () => {
  assertProperty(
    "v34-dated inputs never acquire a different date from expanded closing syntax",
    fc.property(
      fc.integer({ min: 2000, max: 2025 }),
      fc.integer({ min: 1, max: 12 }),
      fc.integer({ min: 1, max: 28 }),
      fc.boolean(),
      fc.boolean(),
      (year, month, day, earlierOwn, softBreak) => {
        const oldDate = `${year}-01-01`;
        const oldClosing = `Budapest, ${year}. január 1.`;
        const newClosing = `..., ${year}. ${spelledHungarianDate({ year, month, day }).monthName} hónap ${day}.,`;
        const lines = earlierOwn
          ? [oldClosing, newClosing, "Dr. Példa Anna s.k. bíró"]
          : [newClosing, oldClosing, "Dr. Példa Anna s.k. bíró"];
        const parsed = parseDocument(
          softBreak
            ? bodyOf([
                paragraphOf({ text: "Indokolás" }),
                softBrokenParagraph(lines),
              ])
            : documentOf([
                { text: "Indokolás" },
                ...lines.map((text) => ({ text })),
              ]),
        );
        expect(parsed.decisionDate === oldDate).toBe(true);
        expect(parsed.decisionDateResolution).toMatchObject({
          type: "resolved",
          source: "v34",
          date: oldDate,
        });
      },
    ),
  );
});

test.each([
  ["hu-bhgy-decision.rtf", "Bhar.31/2009/6", "2009-06-30"],
  ["hu-bhgy-m-6030-2010-24.rtf", "M.6030/2010/24", "2011-12-19"],
  ["hu-bhgy-g-41582-2011-98.rtf", "G.41582/2011/98", "2014-02-20"],
  ["hu-bhgy-decision.docx", "Gfv.30197/2024/4", "2025-01-08"],
  ["hu-bhgy-kf-700217-2022-7.docx", "Kf.700217/2022/7", "2023-02-15"],
])(
  "retained source closing and body dates: %s",
  async (file, listedCaseNumber, expectedDate) => {
    const bytes = await Bun.file(new URL(file, FIXTURES_DIR)).bytes();
    const document = file.endsWith(".rtf")
      ? readRtf(bytes)
      : await parseDocx(bytes.slice().buffer, {
          detectVariables: false,
          preloadFonts: false,
        });
    const parsed = parseDocument(document, {
      listedCaseNumber,
      listedDecisionYear: Number(expectedDate.slice(0, 4)),
    });
    expect(parsed.decisionDate).toBe(expectedDate);
    expect(parsed.decisionDateResolution.type).toBe("resolved");
    // Retain the source's real historical-event dates, but remove its own
    // closing/signature tail. Those body references must not date the decision.
    const paragraphs = parsed.fulltext.split("\n\n");
    const ownClosing = paragraphs.findIndex(
      (text) =>
        huDecisionDateFrom(text) === expectedDate &&
        /^\p{Lu}[\p{L} -]+,/u.test(text),
    );
    expect(ownClosing).toBeGreaterThan(0);
    const bodyOnly = parseDocument(
      documentOf(paragraphs.slice(0, ownClosing).map((text) => ({ text }))),
      { listedCaseNumber },
    );
    expect(bodyOnly.decisionDate).toBeUndefined();
    expect(
      bodyOnly.documentAst.blocks.some(
        (block) => block.type === "paragraph" && block.role === "signature",
      ),
    ).toBe(false);
  },
);

const hungarianDateParts = fc.record({
  year: fc.oneof(
    fc.integer({ min: 1900, max: 2100 }),
    fc.constantFrom(1900, 2000, 2024, 2100),
  ),
  month: fc.integer({ min: 0, max: 13 }),
  day: fc.oneof(fc.integer({ min: 0, max: 32 }), fc.constantFrom(29, 30, 31)),
});

const expectedDateOf = (parts: {
  year: number;
  month: number;
  day: number;
}): string | undefined =>
  isGregorianDay(parts)
    ? `${parts.year}-${String(parts.month).padStart(2, "0")}-${String(parts.day).padStart(2, "0")}`
    : undefined;

test("Hungarian decision dates are real calendar dates stated in their source", () => {
  assertProperty(
    "Hungarian decision dates are real calendar dates stated in their source",
    fc.property(hungarianDateParts, (parts) => {
      const numeric = `${parts.year}.${parts.month}.${parts.day}.`;
      expect(huDecisionDateFrom(numeric)).toBe(expectedDateOf(parts));
    }),
    { numRuns: 100 },
  );
});

// One test per shape: each case parses its document many times over.
test.each(HUNGARIAN_CLOSING_SHAPES)(
  "Hungarian closing dates are real calendar dates stated in their source: $name",
  (shape) => {
    assertProperty(
      "Hungarian closing dates are real calendar dates stated in their source: $name",
      fc.property(hungarianDateParts, (parts) => {
        const expected = expectedDateOf(parts);
        const sourceDates = new Set(expected === undefined ? [] : [expected]);
        const line = shape.render(spelledHungarianDate(parts));
        for (const boundary of ["paragraph", "soft-break"] as const) {
          const document = closingDocument(line, boundary);
          const parsed = parseDocument(document);
          const legacy = parseHuBhgyDecisionV34(documentInput(document));
          const expectedReading =
            boundary === "soft-break" ? legacy.decisionDate : expected;
          expect(parsed.decisionDate).toBe(expectedReading);
          if (expected !== undefined && expectedReading === undefined) {
            expect(parsed.decisionDateResolution).toMatchObject({
              type: "not-resolved",
              reason: "no-qualified-closing",
              reasonCounts: { "numbered-body": 1 },
            });
          }
          if (parsed.decisionDate !== undefined) {
            expect(sourceDates.has(parsed.decisionDate)).toBe(true);
            const [year, month, day] = parsed.decisionDate
              .split("-")
              .map(Number);
            expect(year).toBeDefined();
            expect(month).toBeDefined();
            expect(day).toBeDefined();
            if (
              year !== undefined &&
              month !== undefined &&
              day !== undefined
            ) {
              expect(isGregorianDay({ year, month, day })).toBe(true);
            }
          }
        }
        const note = parse(
          [
            { text: "Indokolás" },
            { text: "[1] A bíróság döntése.", footnotes: [1] },
          ],
          [
            {
              type: "footnote",
              id: 1,
              content: [
                paragraphOf({ text: line }),
                paragraphOf({ text: "Dr. Példa Anna s.k." }),
              ],
            },
          ],
        );
        expect(note.decisionDate).toBeUndefined();
        const softBrokenNote = parse(
          [
            { text: "Indokolás" },
            { text: "[1] A bíróság döntése.", footnotes: [1] },
          ],
          [
            {
              type: "footnote",
              id: 1,
              content: [
                softBrokenParagraph([
                  "Példa megjegyzés.",
                  line,
                  "Dr. Példa Anna s.k.",
                ]),
              ],
            },
          ],
        );
        expect(softBrokenNote.decisionDate).toBeUndefined();
        const certification = parse([
          { text: "Indokolás" },
          { text: "[1] A bíróság döntése." },
          { text: "A kiadmány hiteléül:" },
          { text: line },
          { text: "Dr. Példa Anna s.k." },
        ]);
        expect(certification.decisionDate).toBeUndefined();
        const softBrokenCertification = parseDocument(
          bodyOf([
            paragraphOf({ text: "Indokolás" }),
            softBrokenParagraph([
              "[1] A bíróság döntése.",
              "A kiadmány hiteléül:",
              line,
              "Dr. Példa Anna s.k.",
            ]),
          ]),
        );
        expect(softBrokenCertification.decisionDate).toBeUndefined();
        const continuedCertification = parseDocument(
          bodyOf([
            paragraphOf({ text: "Indokolás" }),
            softBrokenParagraph([
              "[1] A bíróság döntése.",
              "A kiadmány hiteléül:",
            ]),
            paragraphOf({ text: line }),
            paragraphOf({ text: "Dr. Példa Anna s.k." }),
          ]),
        );
        expect(continuedCertification.decisionDate).toBeUndefined();
      }),
      { numRuns: 100 },
    );
  },
);

describe("the decision's kind", () => {
  test("is the dictionary form, lowercase, whatever case the title prints", () => {
    expect(huDecisionTypeFrom(["A Kúria", "ítélete"])).toBe("ítélet");
    expect(huDecisionTypeFrom(["V É G Z É S T :"])).toBe("végzés");
    expect(huDecisionTypeFrom(["jogegységi határozat"])).toBe(
      "jogegységi határozat",
    );
  });

  test("a back-vowel possessive in the title block names the kind too", () => {
    expect(
      huDecisionTypeFrom(["A KÚRIA", "Önkormányzati Tanácsának", "határozata"]),
    ).toBe("határozat");
    expect(huDecisionTypeFrom(["A Kúria", "jogegységi határozata"])).toBe(
      "jogegységi határozat",
    );
    expect(huDecisionTypeFrom(["A Kúria", "kollégiumi állásfoglalása"])).toBe(
      "kollégiumi állásfoglalás",
    );
  });

  test("a self-government panel's ruling is typed end to end", () => {
    const parsed = parse([
      { text: "A KÚRIA", centered: true },
      { text: "Önkormányzati Tanácsának", centered: true },
      { text: "határozata", centered: true },
      { text: "Az ügy száma: Köf.5.027/2026/4." },
      { text: "A tanács tagjai: Dr. Példa Anna a tanács elnöke" },
      { text: "Rendelkező rész" },
      {
        text: "A Kúria Önkormányzati Tanácsa a rendelet rendelkezését megsemmisíti.",
      },
      { text: "Indokolás" },
      { text: "[1] Az indítványozó a rendelet vizsgálatát kérte." },
    ]);
    expect(parsed.decisionType).toBe("határozat");
  });

  test("a title naming no kind states none", () => {
    expect(
      huDecisionTypeFrom(["Az ügy száma: Gfv.30091/2025/4"]),
    ).toBeUndefined();
  });
});

describe("the docket the document prints", () => {
  test("is read from the labelled line of the current era", () => {
    expect(huDocketFrom(["Az ügy száma:      Gfv.VI.30.091/2025/4."])).toBe(
      "Gfv.VI.30.091/2025/4",
    );
  });

  test("is read from the `szám` line of the legacy era", () => {
    expect(huDocketFrom(["Bhar.31/2009/6. szám"])).toBe("Bhar.31/2009/6");
    expect(huDocketFrom(["Pf.III.20.723/2009/5. szám"])).toBe(
      "Pf.III.20.723/2009/5",
    );
  });

  // A header built with soft breaks instead of separate paragraphs keeps the
  // rest of the document on the label's own line, because a break renders as
  // a newline rather than ending the line. Reading the label's line to the
  // end of the block took the whole body into the docket, which the corpus
  // then refused as an identifier and parked every such decision.
  test("stops at the soft break the header paragraph carries", () => {
    const header = [
      "Az ügy száma: Kfv.VI.37.123/2025/8.",
      "A tanács tagjai: Dr. Példa Péter a tanács elnöke",
      "A felperes: Példa Kft.",
      "Az ítélet indokolása ".repeat(200),
    ].join("\n");

    // The fixture has to reach the fault: unsplit, the block is past the
    // length an identifier may have, which is what the refusal was about.
    expect(header.length).toBeGreaterThan(DECISION_IDENTIFIER_MAX_LENGTH);

    expect(huDocketFrom([header])).toBe("Kfv.VI.37.123/2025/8");
  });

  // The docket leaves this parser as a `case-number` identifier and as
  // metadata, and the corpus refuses an identifier it cannot store by
  // throwing, before the decision is written. So nothing this returns may be
  // unstorable, whatever a header prints.
  test.each([
    [
      "a header paragraph joined by soft breaks",
      `Az ügy száma: ${"x".repeat(400)}\nbody`,
    ],
    [
      "a labelled line of nothing but a long run",
      `Az ügy száma: ${"A".repeat(300)}`,
    ],
    // `trim` leaves a zero-width space, so the docket is non-empty and prints
    // as nothing. Built from its code point rather than written into the
    // string: the character is invisible in review either way.
    [
      "a labelled line of zero-width characters",
      `Az ügy száma: ${ZERO_WIDTH_SPACE.repeat(2)}`,
    ],
    ["a legacy line with a labelled line after it", "Bhar.31/2009/6. szám"],
    ["a header with no docket at all", "Rendelkező rész"],
  ])("states a storable docket or none: %s", (_case, line) => {
    const docket = huDocketFrom([line]);
    if (docket === undefined) {
      return;
    }
    expect(
      isDecisionIdentifier({
        type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
        value: docket,
      }),
    ).toBe(true);
  });
});

// ── Structure ────────────────────────────────────────────

describe("reading a document folio handed over", () => {
  test("keeps visible text across fields, tracked insertions, wrappers, and nested links", () => {
    const paragraph: Paragraph = {
      type: "paragraph",
      content: [
        { type: "run", content: [{ type: "text", text: "before " }] },
        {
          type: "complexField",
          instruction: "PAGE",
          fieldType: "PAGE",
          fieldCode: [],
          fieldResult: [
            { type: "run", content: [{ type: "text", text: "field " }] },
          ],
        },
        {
          type: "simpleField",
          instruction: "PAGE",
          fieldType: "PAGE",
          content: [
            { type: "run", content: [{ type: "text", text: "simple " }] },
          ],
        },
        {
          type: "insertion",
          info: { id: 1, author: "court" },
          content: [
            { type: "run", content: [{ type: "text", text: "inserted " }] },
          ],
        },
        {
          type: "moveTo",
          info: { id: 2, author: "court" },
          content: [
            { type: "run", content: [{ type: "text", text: "moved " }] },
          ],
        },
        {
          type: "inlineSdt",
          properties: { sdtType: "richText" },
          content: [
            { type: "run", content: [{ type: "text", text: "controlled " }] },
          ],
        },
        {
          type: "inlineWrapper",
          kind: "smartTag",
          element: "name",
          content: [
            { type: "run", content: [{ type: "text", text: "wrapped " }] },
          ],
        },
        {
          type: "mathEquation",
          display: "inline",
          ommlXml: "<m:oMath><m:r><m:t>math </m:t></m:r></m:oMath>",
          plainText: "math ",
        },
        {
          type: "preservedInline",
          xml: "<opaque><w:r><w:t>preserved </w:t></w:r></opaque>",
          text: "preserved ",
        },
        {
          type: "hyperlink",
          children: [
            { type: "run", content: [{ type: "text", text: "link one " }] },
            {
              type: "inlineWrapper",
              kind: "smartTag",
              element: "linkText",
              content: [
                { type: "run", content: [{ type: "text", text: "link two " }] },
              ],
            },
            {
              type: "preservedInline",
              xml: "<opaque><w:r><w:t>link three</w:t></w:r></opaque>",
              text: "link three",
            },
          ],
        },
      ],
    };
    const parsed = parseDocument(bodyOf([paragraph]));

    expect(parsed.fulltext).toContain(
      "before field simple inserted moved controlled wrapped math preserved link one link two link three",
    );
  });

  // The same header, as the publisher actually builds it: one paragraph whose
  // runs carry `break` items, which is what an RTF `\line` reads as.
  test("a header paragraph built with soft breaks states the docket alone", () => {
    const softBreakHeader: Paragraph = {
      type: "paragraph",
      content: [
        {
          type: "run",
          content: [
            { type: "text", text: "Az ügy száma: Kfv.VI.37.123/2025/8." },
            { type: "break" },
            { type: "text", text: "A tanács tagjai: Dr. Példa Péter" },
            { type: "break" },
            { type: "text", text: "Az ítélet indokolása ".repeat(200) },
          ],
        },
      ],
    };

    const parsed = parseHuBhgyDecision({
      document: { package: { document: { content: [softBreakHeader] } } },
      listedCaseNumber: "Kfv.37123/2025/8",
      listedDecisionYear: undefined,
      court: "Kúria",
      sourceUrl: "https://eakta.birosag.hu/anonimizalt-hatarozatok?azonosito=x",
      documentUrl: "https://eakta.birosag.hu/hatarozat-letoltes/?azonosito=x",
      documentId: "3cca08de",
      statutes: [],
    });

    expect(parsed.documentDocket).toBe("Kfv.VI.37.123/2025/8");
  });

  test("the publisher's section headings cut the decision", () => {
    const parsed = parse([
      { text: "A Kúria" },
      { text: "ítélete" },
      { text: "Rendelkező rész" },
      { text: "A Kúria a jogerős ítéletet hatályában fenntartja." },
      { text: "Indokolás" },
      { text: "A felülvizsgálat alapjául szolgáló tényállás" },
      { text: "[1]\tAz alperes közgyűlése." },
    ]);
    expect(shapeOf(parsed.documentAst.blocks)).toEqual([
      "h1:decision-title:A Kúria",
      "p:intro:ítélete",
      "h1:section-heading:Rendelkező rész",
      "p:holding:A Kúria a jogerős ítéletet hatályában fenntartja.",
      "h1:section-heading:Indokolás",
      "h2:section-heading:A felülvizsgálat alapjául szolgáló tényállás",
      "p:argumentation#1:Az alperes közgyűlése.",
    ]);
  });

  test("a quoted paragraph keeps its own bracketed number as text, not as the court's", () => {
    const parsed = parse([
      { text: "Indokolás" },
      { text: "[114]\tAz Alkotmánybíróság a következőket állapította meg:" },
      {
        text: "[43] Az Alkotmánybíróság ezen megállapításait az Alaptörvény hatálybalépését követően is irányadónak tekinti.",
      },
      { text: "[115]\tA kereset ezért nem alapos." },
      { text: "[116]\tA perköltségről a bíróság döntött." },
    ]);
    expect(shapeOf(parsed.documentAst.blocks)).toEqual([
      "h1:section-heading:Indokolás",
      "p:argumentation#114:Az Alkotmánybíróság a következőket állapította meg:",
      "p:argumentation:[43] Az Alkotmánybíróság ezen megállapításait az Alaptörvény hatálybalépését követően is irányadónak tekinti.",
      "p:argumentation#115:A kereset ezért nem alapos.",
      "p:argumentation#116:A perköltségről a bíróság döntött.",
    ]);
  });

  test("the court's numbering may skip forward or restart, while a quotation numbered off its run is left out", () => {
    const court = (numbers: readonly (number | undefined)[]) =>
      [...courtNumberPositions(numbers)]
        .toSorted((left, right) => left - right)
        .map((position) => numbers[position]);
    // A quoted paragraph below the court's run.
    expect(court([114, 43, 115, 116])).toEqual([114, 115, 116]);
    // A quoted run above it, which the court's own numbers then resume.
    expect(court([114, 143, 144, 115, 116])).toEqual([114, 115, 116]);
    // A step the court skips stays, though a quotation follows it.
    expect(court([11, 13, 4, 14])).toEqual([11, 13, 14]);
    expect(court([10, 12, 13])).toEqual([10, 12, 13]);
    // Lines without a bracketed number are passed over.
    expect(court([undefined, 5, undefined, 6])).toEqual([5, 6]);
    // Numbering restarts at a [1] followed by a [2], and only there.
    expect(court([1, 2, 3, 1, 2])).toEqual([1, 2, 3, 1, 2]);
    expect(court([30, 1, 31])).toEqual([30, 31]);
  });

  test("a quoted run between two court paragraphs leaves the court's next number in place", () => {
    const parsed = parse([
      { text: "Indokolás" },
      { text: "[114]\tA Kúria a következő döntéseket idézi:" },
      { text: "[143] Az első idézett bekezdés." },
      { text: "[144] A második idézett bekezdés." },
      { text: "[115]\tA kereset ezért nem alapos." },
    ]);
    expect(shapeOf(parsed.documentAst.blocks)).toEqual([
      "h1:section-heading:Indokolás",
      "p:argumentation#114:A Kúria a következő döntéseket idézi:",
      "p:argumentation:[143] Az első idézett bekezdés.",
      "p:argumentation:[144] A második idézett bekezdés.",
      "p:argumentation#115:A kereset ezért nem alapos.",
    ]);
  });

  test("titles the court prints inside its reasons are headings, whatever their wording", () => {
    const parsed = parse([
      { text: "Indokolás" },
      { text: "Az alperes döntése" },
      { text: "[1]\tAz alperes a kérelmet elutasította." },
      { text: "Kereset" },
      {
        text: "[2]\tA felperes keresetében a határozat megsemmisítését kérte.",
      },
      { text: "A törvényszék döntése és jogi indokai", bold: true },
      { text: "[3]\tA kereset nem alapos." },
      { text: "Záró rész, perköltség, illeték" },
      { text: "[4]\tA perköltségről a bíróság a Kp. 35. §-a alapján döntött." },
    ]);
    expect(shapeOf(parsed.documentAst.blocks)).toEqual([
      "h1:section-heading:Indokolás",
      "h2:section-heading:Az alperes döntése",
      "p:argumentation#1:Az alperes a kérelmet elutasította.",
      "h2:section-heading:Kereset",
      "p:argumentation#2:A felperes keresetében a határozat megsemmisítését kérte.",
      "h2:section-heading:A törvényszék döntése és jogi indokai",
      "p:argumentation#3:A kereset nem alapos.",
      "h2:section-heading:Záró rész, perköltség, illeték",
      "p:argumentation#4:A perköltségről a bíróság a Kp. 35. §-a alapján döntött.",
    ]);
  });

  test("a sentence, a cited provision, an applied act or a sentence's continuation is never read as a title", () => {
    const parsed = parse([
      { text: "Indokolás" },
      { text: "A kereset nem alapos." },
      { text: "A Kúria az alábbiakat állapította meg:" },
      { text: "Pp. 346. § (5) bekezdés" },
      { text: "a jogerős ítélet hatályában fenntartandó" },
      { text: "[5]\tA bíróság az ügyben alkalmazta" },
      { text: "Magyarország Alaptörvénye" },
      { text: "[6]\tA bíróság a következő jogszabályokat alkalmazta:" },
      { text: "Az Alaptörvény" },
      { text: "Alkalmazott jogszabályok" },
      { text: "A polgári perrendtartásról szóló törvény" },
    ]);
    expect(shapeOf(parsed.documentAst.blocks)).toEqual([
      "h1:section-heading:Indokolás",
      "p:argumentation:A kereset nem alapos.",
      "p:argumentation:A Kúria az alábbiakat állapította meg:",
      "p:argumentation:Pp. 346. § (5) bekezdés",
      "p:argumentation:a jogerős ítélet hatályában fenntartandó",
      "p:argumentation#5:A bíróság az ügyben alkalmazta",
      "p:argumentation:Magyarország Alaptörvénye",
      "p:argumentation#6:A bíróság a következő jogszabályokat alkalmazta:",
      "p:argumentation:Az Alaptörvény",
      "h1:section-heading:Alkalmazott jogszabályok",
      "p:argumentation:A polgári perrendtartásról szóló törvény",
    ]);
  });

  test("a title heads a numbered paragraph; a sentence's opening words before its continuation stay prose", () => {
    const parsed = parse([
      { text: "Indokolás" },
      { text: "[1]\tAz alperes a kérelmet elutasította." },
      { text: "A bíróság a keresetet" },
      { text: "elutasította, mert az nem alapos." },
      { text: "A felperes keresete" },
      { text: "[2]\tA felperes a határozat megsemmisítését kérte." },
    ]);
    expect(shapeOf(parsed.documentAst.blocks)).toEqual([
      "h1:section-heading:Indokolás",
      "p:argumentation#1:Az alperes a kérelmet elutasította.",
      "p:argumentation:A bíróság a keresetet",
      "p:argumentation:elutasította, mert az nem alapos.",
      "h2:section-heading:A felperes keresete",
      "p:argumentation#2:A felperes a határozat megsemmisítését kérte.",
    ]);
  });

  test("after a paragraph without a final full stop, a title set apart in bold is a heading", () => {
    const parsed = parse([
      { text: "Indokolás" },
      { text: "[1]\tAz alperes a kérelmet elutasította" },
      { text: "A felperes keresete", bold: true },
      { text: "[2]\tA felperes a határozat megsemmisítését kérte" },
      { text: "Magyarország Alaptörvénye" },
      { text: "[3]\tA kereset nem alapos." },
    ]);
    expect(shapeOf(parsed.documentAst.blocks)).toEqual([
      "h1:section-heading:Indokolás",
      "p:argumentation#1:Az alperes a kérelmet elutasította",
      "h2:section-heading:A felperes keresete",
      "p:argumentation#2:A felperes a határozat megsemmisítését kérte",
      "p:argumentation:Magyarország Alaptörvénye",
      "p:argumentation#3:A kereset nem alapos.",
    ]);
  });

  test("a table ends the sentence before it, so a title after the table is a heading", () => {
    const document = documentOf([
      { text: "Indokolás" },
      { text: "[1]\tAz alperes a következő összegeket állapította meg" },
    ]);
    const amounts = table({
      rows: [
        [
          { content: [paragraphOf({ text: "Tőke" })] },
          { content: [paragraphOf({ text: "100 000 Ft" })] },
        ],
      ],
    });
    document.package.document.content.push(
      amounts,
      paragraphOf({ text: "A törvényszék döntése" }),
      paragraphOf({ text: "[2]\tA kereset nem alapos." }),
      amounts,
      paragraphOf({ text: "Az alperes ezt vitatta" }),
      paragraphOf({ text: "azzal, hogy a tőke kevesebb." }),
    );
    expect(shapeOf(parseDocument(document).documentAst.blocks)).toEqual([
      "h1:section-heading:Indokolás",
      "p:argumentation#1:Az alperes a következő összegeket állapította meg",
      "table:Tőke\t100 000 Ft",
      "h2:section-heading:A törvényszék döntése",
      "p:argumentation#2:A kereset nem alapos.",
      "table:Tőke\t100 000 Ft",
      "p:argumentation:Az alperes ezt vitatta",
      "p:argumentation:azzal, hogy a tőke kevesebb.",
    ]);
  });

  test("a title before a soft break heads the numbered paragraph after it, each keeping its formatting", () => {
    const parsed = parseDocument(
      bodyOf([
        {
          type: "paragraph",
          content: [
            {
              type: "run",
              formatting: { bold: true },
              content: [{ type: "text", text: "Kereset" }],
            },
            { type: "run", content: [{ type: "break" }] },
            {
              type: "run",
              content: [{ type: "text", text: "[2]\tA felperes " }],
            },
            {
              type: "run",
              formatting: { italic: true },
              content: [{ type: "text", text: "keresetében" }],
            },
            {
              type: "run",
              content: [
                { type: "text", text: " a határozat megsemmisítését kérte." },
              ],
            },
          ],
        },
        softBrokenParagraph([
          "A bíróság megállapította",
          "hogy a kereset alapos.",
        ]),
      ]),
    );
    const blocks = parsed.documentAst.blocks;
    expect(shapeOf(blocks)).toEqual([
      "h1:section-heading:Indokolás",
      "h2:section-heading:Kereset",
      "p:argumentation#2:A felperes keresetében a határozat megsemmisítését kérte.",
      "p:argumentation:A bíróság megállapította\nhogy a kereset alapos.",
    ]);
    const [, title, paragraph] = blocks;
    expect(title?.type === "heading" ? title.inlines : undefined).toEqual([
      { type: "bold", children: [{ type: "text", text: "Kereset" }] },
    ]);
    expect(
      paragraph?.type === "paragraph" ? paragraph.inlines : undefined,
    ).toEqual([
      { type: "text", text: "A felperes " },
      { type: "italic", children: [{ type: "text", text: "keresetében" }] },
      { type: "text", text: " a határozat megsemmisítését kérte." },
    ]);
  });

  test("a bracketed number after a soft break that no title opens does not count as the court's", () => {
    const parsed = parseDocument(
      bodyOf([
        softBrokenParagraph(["Az idézet szövege:", "[143] Idézett mondat."]),
        softBrokenParagraph(["[114] Első bekezdés."]),
        softBrokenParagraph(["[115] Második bekezdés."]),
      ]),
    );
    expect(shapeOf(parsed.documentAst.blocks)).toEqual([
      "h1:section-heading:Indokolás",
      "p:argumentation:Az idézet szövege:\n[143] Idézett mondat.",
      "p:argumentation#114:Első bekezdés.",
      "p:argumentation#115:Második bekezdés.",
    ]);
  });

  test("court summaries and applied legislation open substantive sections", () => {
    const parsed = parse([
      { text: "Indokolás" },
      { text: "[1] A Kúria döntése." },
      { text: "A határozat elvi tartalma" },
      { text: "A döntés jogelve." },
      { text: "A döntés elvi tartalma" },
      { text: "A döntés másik jogelve." },
      { text: "Alkalmazott jogszabályok" },
      { text: "2009. évi LXXV. törvény 40.§ (1) és (2) bekezdés" },
      { text: "Alkalmazott jogszabályok és joggyakorlat" },
      { text: "A döntésben alkalmazott joggyakorlat." },
    ]);
    expect(shapeOf(parsed.documentAst.blocks)).toEqual([
      "h1:section-heading:Indokolás",
      "p:argumentation#1:A Kúria döntése.",
      "h1:section-heading:A határozat elvi tartalma",
      "p:argumentation:A döntés jogelve.",
      "h1:section-heading:A döntés elvi tartalma",
      "p:argumentation:A döntés másik jogelve.",
      "h1:section-heading:Alkalmazott jogszabályok",
      "p:argumentation:2009. évi LXXV. törvény 40.§ (1) és (2) bekezdés",
      "h1:section-heading:Alkalmazott jogszabályok és joggyakorlat",
      "p:argumentation:A döntésben alkalmazott joggyakorlat.",
    ]);
  });

  test("court numbering ends an unlabelled caption continuation", () => {
    const parsed = parse([
      { text: "A Kúria" },
      { text: "A felperes képviselője: [név1] ([cím2])" },
      { text: "[1] A Kúria döntése." },
      { text: "A felperes képviselője: [név2] ([cím3])" },
    ]);
    expect(shapeOf(parsed.documentAst.blocks).slice(-2)).toEqual([
      "p:argumentation#1:A Kúria döntése.",
      "p:argumentation:A felperes képviselője: [név2] ([cím3])",
    ]);
  });

  test("party labels inside the body retain source placeholders as body text", () => {
    const parsed = parse([
      { text: "Indokolás" },
      { text: "A felperes: [cég1] ([cím1])" },
      { text: "A felperes képviselője: [név1] ([cím2])" },
      { text: "Az alperes: [cég2] ([cím3])" },
      { text: "Az alperes képviselője: [név2] ([cím4])" },
    ]);
    expect(shapeOf(parsed.documentAst.blocks).slice(1)).toEqual([
      "p:argumentation:A felperes: [cég1] ([cím1])",
      "p:argumentation:A felperes képviselője: [név1] ([cím2])",
      "p:argumentation:Az alperes: [cég2] ([cím3])",
      "p:argumentation:Az alperes képviselője: [név2] ([cím4])",
    ]);
  });

  test("the court's bracketed number is structure, not a prefix in the text", () => {
    const [, block] = parse([
      { text: "Indokolás" },
      { text: "[31]     A felülvizsgálati kérelem nem vezetett eredményre." },
    ]).documentAst.blocks;
    expect(block?.type).toBe("paragraph");
    expect(block?.type === "paragraph" ? block.number : null).toBe(31);
    expect(block?.plainText).toBe(
      "A felülvizsgálati kérelem nem vezetett eredményre.",
    );
  });

  test("the legacy era's spaced capitals open the operative part", () => {
    const parsed = parse([
      { text: "SZEGEDI ÍTÉLŐTÁBLA", bold: true },
      { text: "Í T É L E T E T :", bold: true, centered: true },
      { text: "Az elsőfokú bíróság ítéletét helybenhagyja." },
    ]);
    expect(shapeOf(parsed.documentAst.blocks)).toEqual([
      "h1:decision-title:SZEGEDI ÍTÉLŐTÁBLA",
      "h1:section-heading:Í T É L E T E T :",
      "p:holding:Az elsőfokú bíróság ítéletét helybenhagyja.",
    ]);
  });

  test("a centered regular glyph stays before the bold title as apparatus", () => {
    const parsed = parseDocument(
      readRtfString(
        [
          String.raw`{\rtf1\ansi\ansicpg1250\pard\qc \'e9\par\par\par\par\par`,
          String.raw`\b A K\'faria\par mint fel\'fclvizsg\'e1lati b\'edr\'f3s\'e1g\b0\par`,
          String.raw`\pard Az \'fcgy sz\'e1ma: Mfv.10.281/2023/7.\par}`,
        ].join(""),
      ),
    );
    expect(shapeOf(parsed.documentAst.blocks)).toEqual([
      "p:apparatus:é",
      "h1:decision-title:A Kúria",
      "p:intro:mint felülvizsgálati bíróság",
      "p:case-number:Az ügy száma: Mfv.10.281/2023/7.",
    ]);
  });

  test.each([
    { text: "A Kúria", centered: true },
    { text: "A Kúria", bold: true },
    { text: "Kúria", centered: true, bold: true },
    { text: "Rendelkező rész", centered: true, bold: true },
  ])("a glyph without a centered bold title witness keeps its role", (next) => {
    const parsed = parse([{ text: "é", centered: true }, next]);
    expect(shapeOf(parsed.documentAst.blocks).at(0)).toBe(
      "h1:decision-title:é",
    );
  });

  test("an opening docket gets its own role without carrying it to any continuation", () => {
    const parsed = parse([
      { text: "Szegedi Törvényszék" },
      { text: "A bíróság 7.K.24.913/2014/8.sz. alatt járt el." },
      { text: "7.K.24.913/2014/8.sz.\nA bíróság megvizsgálta a kérelmet." },
      { text: "7.K.24.913/2014/8.sz." },
      { text: "8.P.20.071/2013/2. szám" },
      { text: "Indokolás" },
      { text: "9.G.25.071/2014/5." },
    ]);
    expect(shapeOf(parsed.documentAst.blocks)).toEqual([
      "h1:decision-title:Szegedi Törvényszék",
      "p:intro:A bíróság 7.K.24.913/2014/8.sz. alatt járt el.",
      "p:intro:7.K.24.913/2014/8.sz.\nA bíróság megvizsgálta a kérelmet.",
      "p:case-number:7.K.24.913/2014/8.sz.",
      "p:intro:8.P.20.071/2013/2. szám",
      "h1:section-heading:Indokolás",
      "p:argumentation:9.G.25.071/2014/5.",
    ]);
  });

  test("front-matter labels carry the role each names", () => {
    const parsed = parse([
      { text: "A Kúria" },
      { text: "Az ügy száma: Gfv.VI.30.091/2025/4." },
      { text: "A tanács tagjai: Dr. Példa Anna a tanács elnöke" },
      { text: "A felperes: név1 (cím1)" },
      { text: "A felperes képviselője: Dr. Példa Ügyvédi Iroda (cím2)" },
      { text: "A per tárgya: közgyűlési határozatok hatályon kívül helyezése" },
      {
        text: "A másodfokú bíróság neve és a jogerős határozat száma: Fővárosi Ítélőtábla, 13.Gf.40.203/2024/8-II.",
      },
    ]);
    expect(
      parsed.documentAst.blocks.map((block) =>
        block.type === "paragraph" ? block.role : block.type,
      ),
    ).toEqual([
      "heading",
      "case-number",
      "panel",
      "parties",
      "counsel",
      "front-matter",
      "history",
    ]);
    expect(parsed.relatedProceedings).toHaveLength(1);
  });

  test("the panel block names the bench in the parts the court states", () => {
    const parsed = parse([
      { text: "A Kúria" },
      { text: "A tanács tagjai: Dr. Példa Anna a tanács elnöke" },
      { text: "Dr. Minta Béla előadó bíró" },
      { text: "Dr. Teszt Csilla bíró" },
      { text: "A felperes: név1 (cím1)" },
      { text: "Rendelkező rész" },
      { text: "A Kúria a jogerős ítéletet hatályában fenntartja." },
    ]);
    expect(parsed.judges).toEqual([
      { role: "presiding", nameAsPrinted: "Dr. Példa Anna" },
      { role: "rapporteur", nameAsPrinted: "Dr. Minta Béla" },
      { role: "panel-member", nameAsPrinted: "Dr. Teszt Csilla" },
    ]);
  });

  test("a bench written on one line is cut on the court's own separators", () => {
    const parsed = parse([
      { text: "A Kúria" },
      {
        text: "A tanács tagjai: Dr. Példa Anna a tanács elnöke / Dr. Minta Béla előadó bíró / Dr. Teszt Csilla bíró",
      },
      { text: "Rendelkező rész" },
    ]);
    expect(parsed.judges.map(({ role }) => role)).toEqual([
      "presiding",
      "rapporteur",
      "panel-member",
    ]);
  });

  test("the header's labels are what the field inventory reads back", () => {
    const parsed = parse([
      { text: "A Kúria" },
      { text: "Az ügy száma: Gfv.VI.30.091/2025/4." },
      { text: "Az alperesek: cég1 (cím3)" },
      { text: "Az alperesek képviselője: Példa Ügyvédi Iroda" },
      { text: "Rendelkező rész" },
      // Past the header a sentence opens with the same words, and the labels
      // stop there.
      { text: "Az alperesek felülvizsgálati kérelmet nyújtottak be." },
    ]);
    expect(parsed.headerLabels).toEqual([
      "Az ügy száma",
      "Az alperes",
      "Az alperes képviselője",
    ]);
    expect(
      parsed.documentAst.blocks.map((block) =>
        block.type === "paragraph" ? block.role : block.type,
      ),
    ).toEqual([
      "heading",
      "case-number",
      "parties",
      "counsel",
      "heading",
      "holding",
    ]);
  });

  test("the closing formula dates the decision and opens the signature block", () => {
    const parsed = parse([
      { text: "Indokolás" },
      { text: "[1] A Kúria döntése." },
      { text: "Budapest, 2025. október 1." },
      { text: "Dr. Példa Anna s.k. a tanács elnöke" },
      { text: "A kiadmány hiteléül:" },
      { text: "S.K. bírósági ügyintéző" },
    ]);
    expect(parsed.decisionDate).toBe("2025-10-01");
    expect(shapeOf(parsed.documentAst.blocks).slice(-4)).toEqual([
      "p:closing:Budapest, 2025. október 1.",
      "p:signature:Dr. Példa Anna s.k. a tanács elnöke",
      "p:closing:A kiadmány hiteléül:",
      "p:signature:S.K. bírósági ügyintéző",
    ]);
  });

  // A body paragraph can carry the closing formula after a soft break rather
  // than in a paragraph of its own; a match anchored to the paragraph's start
  // never saw it, and the decision went undated.
  test("a closing line after a soft break in a DOCX body paragraph dates the decision", () => {
    const parsed = parseDocument(
      bodyOf([
        softBrokenParagraph([
          "[1] A Kúria a jogerős ítéletet hatályában fenntartja.",
          "Budapest, 2021. március 3.",
          "Dr. Példa Anna s.k. a tanács elnöke",
        ]),
      ]),
    );
    expect(parsed.decisionDate).toBe("2021-03-03");
    expect(parsed.documentAst.metadata.decisionDate).toBe("2021-03-03");
  });

  test("a closing line after an RTF line break in a body paragraph dates the decision", () => {
    const rtf = String.raw`{\rtf1\ansi\ansicpg1250\deff0{\fonttbl{\f0\froman Times;}}\pard Indokol\'e1s\par\pard A t\'e1rgyal\'e1s mell\'f5z\'e9s\'e9vel hozott v\'e9gz\'e9s.\line Gy\'f5r, 2009. j\'fanius 30. napj\'e1n\line Dr. P\'e9lda Anna s.k.\par }`;
    const parsed = parseDocument(readRtf(new TextEncoder().encode(rtf)));
    expect(parsed.readerWarnings).toEqual([]);
    expect(parsed.decisionDate).toBe("2009-06-30");
  });

  test("a quoted legacy date cannot replace the original paragraph closing", () => {
    const parsed = parseDocument(
      bodyOf([
        softBrokenParagraph([
          "[1] Az elsőfokú bíróság ítélete:",
          "Szeged, 2019. május 5.",
        ]),
        paragraphOf({ text: "Budapest, 2021. március 3." }),
      ]),
    );
    expect(parsed.decisionDate).toBe("2021-03-03");
    expect(parsed.decisionDateResolution).toMatchObject({
      type: "resolved",
      source: "v34",
      date: "2021-03-03",
    });
  });

  test("a certification that a body paragraph runs on into dates nothing", () => {
    const parsed = parseDocument(
      bodyOf([
        softBrokenParagraph([
          "[1] A Kúria a jogerős ítéletet hatályában fenntartja.",
          "A kiadmány hiteléül:",
          "Budapest, 2021. március 10.",
        ]),
      ]),
    );
    expect(parsed.decisionDate).toBeUndefined();
  });

  test("a footnote's closing-shaped line after a soft break dates nothing", () => {
    const parsed = parseDocument(
      bodyOf(
        [paragraphOf({ text: "[1] A Kúria döntése.", footnotes: [1] })],
        [
          {
            type: "footnote",
            id: 1,
            content: [
              softBrokenParagraph([
                "Az elsőfokú bíróság ítélete.",
                "Budapest, 2021. március 3.",
              ]),
            ],
          },
        ],
      ),
    );
    expect(parsed.decisionDate).toBeUndefined();
  });

  test.each([
    [
      "within a line, with no break",
      [
        "[1] Az elsőfokú bíróság ítéletét (Budapest, 2021. március 3.) helybenhagyta.",
      ],
    ],
    [
      "mid-sentence on the line after a break",
      [
        "[1] A tényállás:",
        "Az elsőfokú bíróság Budapest, 2021. március 3. napján kelt ítéletét helybenhagyta.",
      ],
    ],
  ])("a date inside running text dates nothing: %s", (_case, lines) => {
    const parsed = parseDocument(bodyOf([softBrokenParagraph(lines)]));
    expect(parsed.decisionDate).toBeUndefined();
  });

  test("a footnote is apparatus carrying its mark, wherever the body left off", () => {
    // A note may read like the document's structure; its anchor controls order
    // while its note membership keeps it out of body classification.
    const parsed = parse(
      [
        { text: "Indokolás" },
        { text: "[1] A Kúria döntése.", footnotes: [3, 4] },
        { text: "Budapest, 2025. október 1." },
        { text: "Dr. Példa Anna s.k. a tanács elnöke" },
      ],
      [
        {
          type: "footnote",
          id: 3,
          content: [paragraphOf({ text: "A Ptk. 6:1. §-a." })],
        },
        {
          type: "footnote",
          id: 4,
          content: [paragraphOf({ text: "Indokolás" })],
        },
      ],
    );
    const notes = parsed.documentAst.blocks.filter(
      (block) => block.type === "paragraph" && block.note !== undefined,
    );
    expect(notes.map(shapeOfBlock)).toEqual([
      "p:apparatus:A Ptk. 6:1. §-a.",
      "p:apparatus:Indokolás",
    ]);
    expect(notes.at(0)).toMatchObject({
      note: { type: "footnote", label: "3", noteId: "fn-3" },
    });
  });

  test("a line the parser does not recognise is still a paragraph in order", () => {
    // Rule 10: classification is a promotion from "paragraph", never a filter.
    const parsed = parse([
      { text: "Indokolás" },
      { text: "Egy mondat, amelyet a parser nem ismer fel." },
    ]);
    expect(shapeOf(parsed.documentAst.blocks)).toEqual([
      "h1:section-heading:Indokolás",
      "p:argumentation:Egy mondat, amelyet a parser nem ismer fel.",
    ]);
  });
});

describe("anonymisation", () => {
  test("a numbered placeholder is marked, and only the placeholder", () => {
    const [, block] = parse([
      { text: "A Kúria" },
      { text: "A felperes: név1 (cím1) képviseletében" },
    ]).documentAst.blocks;
    const inlines = block?.type === "paragraph" ? block.inlines : [];
    expect(
      inlines.map((inline) =>
        inline.type === "text"
          ? [inline.text, inline.anonymized === true]
          : [inline.type, false],
      ),
    ).toEqual([
      ["A felperes: ", false],
      ["név1", true],
      [" (", false],
      ["cím1", true],
      [") képviseletében", false],
    ]);
  });

  test("the legacy era's spelled-out placeholder is marked too", () => {
    const [, block] = parse([
      { text: "SZEGEDI ÍTÉLŐTÁBLA" },
      { text: "a felperes alperes neve (címe) ellen indított perében" },
    ]).documentAst.blocks;
    const marked =
      block?.type === "paragraph"
        ? block.inlines.flatMap((inline) =>
            inline.type === "text" && inline.anonymized === true
              ? [inline.text]
              : [],
          )
        : [];
    expect(marked).toEqual(["alperes neve"]);
  });

  // Text a Miskolc first-instance judgment prints about its parties: the
  // number after "felperes" is an amount or a year, and "nevezett" is a word.
  test.each([
    "Felperes 5.300.000.-forint vételárat fizetett",
    "a felperes 925.-Ft/db áron vásárolta",
    "a felperes 2007.évi adókötelezettsége",
    "a felperes nevezett Rt. ügyvezetője",
    "Gyanúsított 1.000 forintot",
  ])("the court's own text about a party stays text: %s", (text) => {
    const [, block] = parse([{ text: "A Kúria" }, { text }]).documentAst.blocks;
    const marked =
      block?.type === "paragraph"
        ? block.inlines.flatMap((inline) =>
            inline.type === "text" && inline.anonymized === true
              ? [inline.text]
              : [],
          )
        : [];
    expect(marked).toEqual([]);
  });

  test.each([
    ["Terhelt1 vallomása", "Terhelt1"],
    ["Gyanúsított 1. tagadta", "Gyanúsított 1."],
    ["a név12-nek kézbesített", "név12"],
    ["felperes neve (címe) ellen", "felperes neve"],
  ])("a placeholder is still marked: %s", (text, placeholder) => {
    const [, block] = parse([{ text: "A Kúria" }, { text }]).documentAst.blocks;
    const marked =
      block?.type === "paragraph"
        ? block.inlines.flatMap((inline) =>
            inline.type === "text" && inline.anonymized === true
              ? [inline.text]
              : [],
          )
        : [];
    expect(marked).toEqual([placeholder]);
  });
});

// ── End to end, one decision per era ─────────────────────

describe("a decision the publisher served", () => {
  test("the current era's DOCX reads into a sectioned AST", async () => {
    const bytes = await Bun.file(
      new URL("hu-bhgy-decision.docx", FIXTURES_DIR),
    ).arrayBuffer();
    const parsed = parseHuBhgyDecision({
      document: await parseDocx(bytes, {
        detectVariables: false,
        preloadFonts: false,
      }),
      listedCaseNumber: "Gfv.30197/2024/4",
      listedDecisionYear: undefined,
      court: "Kúria",
      sourceUrl: "https://eakta.birosag.hu/anonimizalt-hatarozatok",
      documentUrl: "https://eakta.birosag.hu/hatarozat-letoltes/",
      documentId: "eb8acbdd-45e9-467f-b6e4-8f36bbf41046",
      statutes: [],
    });

    const headings = parsed.documentAst.blocks.flatMap((block) =>
      block.type === "heading" ? [block.plainText] : [],
    );
    // The publisher left a stray keystroke in front of this one
    // ("Re     Rendelkező rész"); the section is still cut, and the heading is
    // still printed as the document prints it.
    expect(
      headings.some((heading) => heading.includes("Rendelkező rész")),
    ).toBe(true);
    expect(headings).toContain("Indokolás");
    expect(headings).toContain("A határozat elvi tartalma");
    expect(parsed.documentDocket).toBe("Gfv.VI.30.197/2024/4");
    expect(parsed.decisionType).toBe("végzés");
    expect(parsed.decisionDate).toBe("2025-01-08");
    // Court-numbered paragraphs survive as numbers, not as text prefixes.
    const numbered = parsed.documentAst.blocks.filter(
      (block) => block.type === "paragraph" && block.number !== undefined,
    );
    expect(numbered.length).toBeGreaterThan(5);
    expect(parsed.fulltext).not.toContain("[1]");
    expect(parsed.sections.length).toBeGreaterThan(1);
    expect(parsed.readerWarnings).toEqual([]);
  });

  test("the legacy era's RTF reads into the same shape", async () => {
    const bytes = await Bun.file(
      new URL("hu-bhgy-decision.rtf", FIXTURES_DIR),
    ).bytes();
    const parsed = parseHuBhgyDecision({
      document: readRtf(bytes),
      listedCaseNumber: "Bhar.31/2009/6",
      listedDecisionYear: undefined,
      court: "Győri Ítélőtábla",
      sourceUrl: "https://eakta.birosag.hu/anonimizalt-hatarozatok",
      documentUrl: "https://eakta.birosag.hu/hatarozat-letoltes/",
      documentId: "AHK4T__4567565",
      statutes: [],
    });

    expect(parsed.readerWarnings).toEqual([]);
    expect(parsed.documentDocket).toBe("Bhar.31/2009/6");
    expect(parsed.decisionDate).toBe("2009-06-30");
    expect(
      parsed.documentAst.blocks
        .slice(0, 4)
        .map((block) => (block.type === "image" ? undefined : block.role)),
    ).toEqual(["decision-title", "case-number", "front-matter", "intro"]);
    // The Central-European code page decoded, so the vowels are Hungarian.
    expect(parsed.fulltext).toContain("Győri Ítélőtábla");
    // The legacy era sets its section titles letter by letter; the text keeps
    // the publisher's spacing and the heading is recognised through it.
    expect(parsed.fulltext).toContain("I n d o k o l á s :");
    expect(
      parsed.documentAst.blocks.flatMap((block) =>
        block.type === "heading" && block.level === 1 ? [block.plainText] : [],
      ),
    ).toEqual([
      "Győri Ítélőtábla, mint harmadfokú bíróság",
      "v é g z é s t :",
      "I n d o k o l á s :",
      "Záradék:",
    ]);
  });

  // The writer set "§" in a Japanese (`\fcharset128`) font as the Shift-JIS
  // pair `\'81\'98`, and typed some "ő" as `\u245` ("õ").
  test("M.6030/2010/24: every character reads as the letter it is", async () => {
    const bytes = await Bun.file(
      new URL("hu-bhgy-m-6030-2010-24.rtf", FIXTURES_DIR),
    ).bytes();
    const parsed = parseHuBhgyDecision({
      document: readRtf(bytes),
      listedCaseNumber: "M.6030/2010/24",
      listedDecisionYear: undefined,
      court: "Fővárosi Munkaügyi Bíróság",
      sourceUrl: "https://eakta.birosag.hu/anonimizalt-hatarozatok",
      documentUrl: "https://eakta.birosag.hu/hatarozat-letoltes/",
      documentId: "AHK4T__14414829",
      statutes: [],
    });

    expect(parsed.readerWarnings).toEqual([]);
    expect(
      parsed.documentAst.blocks
        .slice(0, 4)
        .map((block) => (block.type === "image" ? undefined : block.role)),
    ).toEqual(["decision-title", "case-number", "front-matter", "intro"]);
    expect(parsed.fulltext.match(/§/gu)).toHaveLength(18);
    expect(parsed.fulltext).toContain("Mt.134. § (2) bekezdése");
    expect(parsed.fulltext).toContain("Pp. 87. § (2) bekezdése");
    expect(parsed.fulltext).toContain("Jst. 11/A. §-a alapján");
    for (const block of parsed.documentAst.blocks) {
      expect(block.plainText).not.toMatch(/[\u0080-\u009f\ufffd]/u);
      expect(block.plainText).not.toMatch(/[õûÕÛ]/u);
    }
    expect(parsed.fulltext).toContain("illetőleg");
    expect(parsed.fulltext).toContain("megfelelően");
    expect(parsed.fulltext).toContain("szerződés");
  });
});

describe("the Latin-1 stand-ins for ő and ű", () => {
  test("a Word package's õ and û read as the Hungarian letters", () => {
    const parsed = parse([
      { text: "Indokolás" },
      { text: "A felperes illetõleg az alperes ŐSZI szerzõdése BÛNÖS" },
    ]);
    expect(parsed.fulltext).toContain(
      "A felperes illetőleg az alperes ŐSZI szerződése BŰNÖS",
    );
  });

  test("no stand-in survives, and nothing else changes", () => {
    // Each word as the court wrote it, and as a Latin-1 tool wrote it.
    const WORDS = [
      ["illetőleg", "illetõleg"],
      ["előtt", "elõtt"],
      ["ŐSZI", "ÕSZI"],
      ["bűnös", "bûnös"],
      ["BŰNÖS", "BÛNÖS"],
      ["szerződés", "szerzõdés"],
      ["törvény", "törvény"],
      ["Mt.", "Mt."],
      ["134.", "134."],
      ["§", "§"],
      ["(2)", "(2)"],
    ] as const;
    assertProperty(
      "no stand-in survives, and nothing else changes",
      fc.property(
        fc.array(
          fc.record({
            word: fc.constantFrom(...WORDS),
            standIn: fc.boolean(),
          }),
          { minLength: 1, maxLength: 12 },
        ),
        (picks) => {
          const written = picks.map(
            ({ word: [letter, standIn], standIn: s }) => (s ? standIn : letter),
          );
          const meant = picks.map(({ word: [letter] }) => letter);
          const [, body] = parse([
            { text: "Indokolás" },
            { text: `A bíróság ${written.join(" ")}` },
          ]).documentAst.blocks;
          expect(body?.plainText).toBe(`A bíróság ${meant.join(" ")}`);
        },
      ),
      { numRuns: 100 },
    );
  });
});

test("footnotes stay with their referenced paragraphs across Hungarian sections", () => {
  const rtf = String.raw`{\rtf1 Rendelkez\u337? r\u233?sz\par Holding text{\footnote Holding note}\par Indokol\u225?s\par Reasoning text{\footnote Reasoning note one\par Reasoning note two}\par Closing text\par}`;
  const parsed = parseDocument(readRtf(new TextEncoder().encode(rtf)));
  expect(parsed.documentAst.blocks.map(({ plainText }) => plainText)).toEqual([
    "Rendelkező rész",
    "Holding text",
    "Holding note",
    "Indokolás",
    "Reasoning text",
    "Reasoning note one",
    "Reasoning note two",
    "Closing text",
  ]);
  const holding = parsed.sections.find(({ text }) =>
    text.includes("Holding text"),
  );
  const reasoning = parsed.sections.find(({ text }) =>
    text.includes("Reasoning text"),
  );
  const holdingNote = parsed.sections.find(({ text }) =>
    text.includes("Holding note"),
  );
  expect(holdingNote?.index).toBeGreaterThanOrEqual(holding?.index ?? -1);
  expect(holdingNote?.index).toBeLessThan(reasoning?.index ?? -1);
  expect(holding?.text).not.toContain("Reasoning note");
  expect(reasoning?.text).toContain("Reasoning note one");
  expect(reasoning?.text).toContain("Reasoning note two");
});

const parseHuNoteHeading = (texts: readonly string[]) =>
  parse(
    [
      { text: "Indokolás" },
      { text: "Majority text", footnotes: [1] },
      { text: "Later majority text." },
    ],
    [
      {
        type: "footnote",
        id: 1,
        content: texts.map((text) => paragraphOf({ text })),
      },
    ],
  );

test("a Hungarian note heading cannot change the following body section", () => {
  const parsed = parseHuNoteHeading(["Rendelkező rész"]);
  const note = parsed.documentAst.blocks.find(
    (block) => block.plainText === "Rendelkező rész",
  );
  expect(note?.type).toBe("paragraph");
  expect(note?.type === "paragraph" ? note.note?.type : undefined).toBe(
    "footnote",
  );
  const majority = parsed.sections.find(({ text }) =>
    text.includes("Later majority text"),
  );
  expect(majority?.text).toContain("Majority text");
  expect(majority?.text).toContain("Rendelkező rész");
  const last = parsed.documentAst.blocks.at(-1);
  expect(last?.type === "paragraph" ? last.role : undefined).toBe(
    "argumentation",
  );
});

test("heading text inserted into any HU note never changes body structure or section attribution", () => {
  const baseline = parseHuNoteHeading(["Neutral note"]);
  assertProperty(
    "heading text inserted into any HU note never changes body structure or section attribution",
    fc.property(
      fc.array(
        fc.constantFrom(
          "Rendelkező rész",
          "Indokolás",
          "Záradék:",
          "végzést:",
          "Kiadmány",
          "Győr, 2009. június 30.",
        ),
        { minLength: 1, maxLength: 5 },
      ),
      (headings) => {
        const parsed = parseHuNoteHeading(headings);
        const body = (blocks: readonly Block[]) =>
          blocks
            .filter(
              (block) => block.type !== "paragraph" || block.note === undefined,
            )
            .map((block) => ({
              type: block.type,
              text: block.plainText,
              role: block.type === "image" ? undefined : block.role,
            }));
        expect(body(parsed.documentAst.blocks)).toEqual(
          body(baseline.documentAst.blocks),
        );
        for (const text of ["Majority text", "Later majority text"]) {
          expect(
            parsed.sections.find((section) => section.text.includes(text))
              ?.type,
          ).toBe(
            baseline.sections.find((section) => section.text.includes(text))
              ?.type,
          );
        }
        expect(parsed.decisionDate).toBe(baseline.decisionDate);
      },
    ),
    { numRuns: 100 },
  );
});

for (const path of NOTE_PATHS) {
  test.each(LINE_BOUNDARIES)(
    `typed note path ${path} with \\%s boundaries`,
    (boundary) => {
      const fixture = notePathDocument({
        parser: "hu",
        path,
        boundary,
        withNotes: true,
      });
      const baselineFixture = notePathDocument({
        parser: "hu",
        path,
        boundary,
        withNotes: false,
      });
      const parsePath = (document: FolioDocument) => {
        const parsed = parseDocument(document);
        return { blocks: parsed.documentAst.blocks, sections: parsed.sections };
      };
      assertNotePath({
        ...fixture,
        parsed: parsePath(fixture.document),
        baseline: parsePath(baselineFixture.document),
      });
    },
  );
}

const parseMatrixRtf = (source: string) => {
  const parsed = parseDocument(readRtfString(source));
  return { blocks: parsed.documentAst.blocks, sections: parsed.sections };
};
test.each(LINE_BOUNDARIES)(
  "RTF table-row note keeps membership across \\%s",
  (boundary) => {
    assertNotePath({
      parsed: parseMatrixRtf(noteTableRtf("hu", boundary, true)),
      baseline: parseMatrixRtf(noteTableRtf("hu", boundary, false)),
      anchorText: "Anchor text",
      noteHeading: "Rendelkező rész",
      nested: false,
      excluded: false,
    });
  },
);
for (const destination of ["header", "footer"] as const) {
  test.each(LINE_BOUNDARIES)(
    `RTF ${destination} notes and \\%s stay outside body extraction`,
    (boundary) => {
      const parsed = parseMatrixRtf(furnitureRtf("hu", destination, boundary));
      expect(
        parsed.blocks.map((block) => block.plainText).join(" "),
      ).not.toContain("Hidden");
      expect(
        parsed.blocks.filter(
          (block) => block.type === "paragraph" && block.note !== undefined,
        ),
      ).toEqual([]);
      expect(parsed.blocks.map((block) => block.plainText)).toEqual([
        "Indokolás",
        "Following body",
      ]);
    },
  );
}

describe("the operative part's introduction, wherever the court prints it", () => {
  /** Each block's kind and role, then the words it opens with. */
  const rolesOf = (blocks: readonly Block[]) =>
    blocks.map((block) =>
      block.type === "paragraph"
        ? `p:${block.role ?? "-"}:${block.plainText.split(" ").slice(0, 4).join(" ")}`
        : `${block.type}:${block.plainText}`,
    );

  // The header is a table; the kind printed alone below it (`V é g z é s`)
  // introduces the operative part, whose sentences may open with a party's
  // name.
  test("Kf.700217/2022/7: the kind below the header table opens the operative part", async () => {
    const bytes = await Bun.file(
      new URL("hu-bhgy-kf-700217-2022-7.docx", FIXTURES_DIR),
    ).arrayBuffer();
    const parsed = parseHuBhgyDecision({
      document: await parseDocx(bytes, {
        detectVariables: false,
        preloadFonts: false,
      }),
      listedCaseNumber: "Kf.700217/2022/7",
      listedDecisionYear: undefined,
      court: "Fővárosi Ítélőtábla",
      sourceUrl: "https://eakta.birosag.hu/anonimizalt-hatarozatok",
      documentUrl: "https://eakta.birosag.hu/hatarozat-letoltes/",
      documentId: "84d8db7d-444a-4ab4-9585-3b38169dbc6b",
      statutes: [],
    });
    expect(rolesOf(parsed.documentAst.blocks).slice(2, 6)).toEqual([
      "heading:V é g z é s",
      "p:holding:A Fővárosi Ítélőtábla az",
      "p:holding:A felperes másodfokú eljárásban",
      "p:holding:A végzés ellen fellebbezésnek",
    ]);
    expect(parsed.decisionType).toBe("végzés");
  });

  // The reasons are titled in bold lines no list of wordings names.
  test("Kf.700217/2022/7: the titles inside the reasons are headings", async () => {
    const bytes = await Bun.file(
      new URL("hu-bhgy-kf-700217-2022-7.docx", FIXTURES_DIR),
    ).arrayBuffer();
    const parsed = parseHuBhgyDecision({
      document: await parseDocx(bytes, {
        detectVariables: false,
        preloadFonts: false,
      }),
      listedCaseNumber: "Kf.700217/2022/7",
      listedDecisionYear: undefined,
      court: "Fővárosi Ítélőtábla",
      sourceUrl: "https://eakta.birosag.hu/anonimizalt-hatarozatok",
      documentUrl: "https://eakta.birosag.hu/hatarozat-letoltes/",
      documentId: "84d8db7d-444a-4ab4-9585-3b38169dbc6b",
      statutes: [],
    });
    const titles = parsed.documentAst.blocks.flatMap((block) =>
      block.type === "heading" && block.level === 2 ? [block.plainText] : [],
    );
    expect(titles).toEqual([
      "A fellebbezés alapjául szolgáló tényállás",
      "A felperes keresete",
      "Az elsőfokú bíróság ítélete",
      "A fellebbezés, a fellebbezési ellenkérelem",
      "A másodfokú bíróság döntése és annak jogi indokai",
      "Záró rész",
    ]);
  });

  // A partial judgment introduces its operative part as `r é s z í t é l e t e t .`
  test("G.41582/2011/98: a partial judgment's operative part is the holding", async () => {
    const bytes = await Bun.file(
      new URL("hu-bhgy-g-41582-2011-98.rtf", FIXTURES_DIR),
    ).bytes();
    const parsed = parseHuBhgyDecision({
      document: readRtf(bytes),
      listedCaseNumber: "G.41582/2011/98",
      listedDecisionYear: undefined,
      court: "Fővárosi Törvényszék",
      sourceUrl: "https://eakta.birosag.hu/anonimizalt-hatarozatok",
      documentUrl: "https://eakta.birosag.hu/hatarozat-letoltes/",
      documentId: "AHK4T__16044485",
      statutes: [],
    });
    expect(
      parsed.documentAst.blocks
        .slice(0, 4)
        .map((block) => (block.type === "image" ? undefined : block.role)),
    ).toEqual(["decision-title", "intro", "case-number", "intro"]);
    expect(rolesOf(parsed.documentAst.blocks).slice(4, 6)).toEqual([
      "heading:r é s z í t é l e t e t .",
      "p:holding:A bíróság a keresetet",
    ]);
    expect(parsed.decisionType).toBe("részítélet");
  });
});

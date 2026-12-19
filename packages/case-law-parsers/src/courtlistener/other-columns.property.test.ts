import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import type { OpinionType } from "@stll/case-law-parsers/courtlistener/vocabulary";
import { allDocumentBlocks, type Block } from "@stll/legal-ast/document-ast";
import { assertProperty, propertyTestTimeout } from "@stll/property-testing";

import { COLUMN_WORK_LIMIT } from "./column-work";
import { composeCourtListenerText } from "./compose";
import type { CourtListenerFrontMatter } from "./front-matter";
import type { OpinionRow } from "./opinion-row";
import {
  OTHER_COLUMN_STATUS,
  OTHER_COLUMN_STRUCTURE,
  otherColumnsOf,
} from "./other-columns";
import { createTextBudget } from "./outcome";
import {
  COURTLISTENER_TEXT_FORMATS,
  type CourtListenerTextFormat,
  selectOpinionText,
} from "./select";

type Columns = Partial<Record<CourtListenerTextFormat, string>>;

const opinionRow = (columns: Columns, id = "1"): OpinionRow => ({
  id,
  cluster_id: "9",
  date_created: "",
  date_modified: "",
  author_str: "",
  author_id: "",
  per_curiam: "f",
  joined_by_str: "",
  type: "020lead",
  sha1: "",
  page_count: "",
  download_url: "",
  local_path: "",
  extracted_by_ocr: "f",
  xml_scan: "",
  plain_text: "",
  html: "",
  html_lawbox: "",
  html_columbia: "",
  html_anon_2020: "",
  html_with_citations: "",
  xml_harvard: "",
  ...columns,
});

type Opinion = { readonly columns: Columns; readonly type: OpinionType };

const composeAll = (
  opinions: readonly Opinion[],
  front: CourtListenerFrontMatter = {},
) => {
  const composed = composeCourtListenerText(
    opinions.map(({ columns, type }, index) => ({
      row: { ...opinionRow(columns, String(index + 1)), type },
      type,
    })),
    front,
  );
  return composed.status === "parsed"
    ? { blocks: allDocumentBlocks(composed), opinions: composed.opinions }
    : panic(`The decision is ${composed.status}`);
};

const textOf = (blocks: readonly Block[]): string =>
  blocks.map(({ plainText }) => plainText).join("\n\n");

const compose = (columns: Columns, front: CourtListenerFrontMatter = {}) => {
  const { blocks, opinions } = composeAll(
    [{ columns, type: "020lead" }],
    front,
  );
  const [opinion] = opinions;
  if (opinion === undefined) {
    return panic("The opinion has no report");
  }
  return {
    text: textOf(blocks),
    format: opinion.format,
    otherColumns: opinion.otherColumns,
  };
};

const xml = (...paragraphs: string[]) =>
  `<opinion type="majority">${paragraphs.map((text) => `<p>${text}</p>`).join("")}</opinion>`;
const html = (...paragraphs: string[]) =>
  `<div>${paragraphs.map((text) => `<p>${text}</p>`).join("")}</div>`;

const FACTS =
  "The carrier delivered the timber to the wharf on the third day, and the consignee signed for it without protest.";
const REASONS =
  "A consignee who signs without protest accepts the count stated in the bill, unless the shortage could not then be seen.";
const ORDER = "The order of the lower court is affirmed with costs.";
const AMENDED_ORDER =
  "The order of the lower court is vacated and the cause is remanded for a new count of the timber.";
const NOTE =
  "The bill was amended twice before trial; neither amendment touches the count.";
const CAPTION =
  "Harbor Timber Company, Appellant, against Northern Wharf Lines, Appellee.";

const letterCount = (text: string): number =>
  text.replaceAll(/[^\p{L}\p{N}]/gu, "").length;

/** The shapes in which the columns of one opinion differ, on invented text. */
describe("columns of one opinion", () => {
  test("the same words in other typography leave nothing to report", () => {
    const read = compose({
      xml_harvard: xml(FACTS, REASONS, ORDER),
      html: html(FACTS.replace("third day, ", "third day - "), REASONS, ORDER),
      plain_text: [FACTS, REASONS, ORDER].join("\n\n").toUpperCase(),
    });
    expect(read.format).toBe("xml_harvard");
    expect(read.otherColumns).toEqual([]);
  });

  test("a caption the front matter holds is not missing", () => {
    const read = compose(
      {
        xml_harvard: xml(FACTS, ORDER),
        html: html(CAPTION, FACTS, ORDER),
      },
      { headmatter: `<parties>${CAPTION}</parties>` },
    );
    expect(read.format).toBe("xml_harvard");
    expect(read.otherColumns).toEqual([]);
  });

  test.each([
    ["a note", html(FACTS, REASONS, ORDER, NOTE), NOTE],
    [
      "a table",
      `<div><p>${FACTS}</p><table><tr><td>First load</td><td>ninety planks</td></tr></table><p>${REASONS}</p><p>${ORDER}</p></div>`,
      "First load ninety planks",
    ],
    [
      "matter printed after the order",
      html(FACTS, REASONS, ORDER, `Attachment. ${NOTE}`),
      `Attachment. ${NOTE}`,
    ],
    [
      "a paragraph inside the opinion",
      html(FACTS, CAPTION, REASONS, ORDER),
      CAPTION,
    ],
  ])(
    "%s only a later column holds is reported with its size",
    (_, fuller, missing) => {
      const read = compose({
        xml_harvard: xml(FACTS, REASONS, ORDER),
        html: fuller,
      });
      const size = letterCount(missing);
      expect(read.format).toBe("xml_harvard");
      expect(read.otherColumns).toMatchObject([
        {
          format: "html",
          status: "differs",
          missing: { kind: "words", characters: size, longestRun: size },
        },
      ]);
    },
  );

  test("a fuller column of the same structure is counted and not shown", () => {
    const read = compose({
      html_with_citations: html(FACTS, ORDER),
      html: html(FACTS, REASONS, ORDER),
    });
    const size = letterCount(REASONS);
    expect(read.format).toBe("html_with_citations");
    expect(read.text).not.toContain(REASONS);
    expect(read.otherColumns).toEqual([
      {
        format: "html",
        status: "differs",
        missing: { kind: "words", characters: size, longestRun: size },
        structure: "same",
      },
    ]);
  });

  test("two versions of the order are both accounted for", () => {
    const read = compose({
      xml_harvard: xml(FACTS, REASONS, ORDER),
      html: html(FACTS, REASONS, AMENDED_ORDER),
    });
    expect(read.text).toContain(ORDER);
    expect(read.otherColumns).toMatchObject([
      { format: "html", status: "differs", missing: { kind: "words" } },
    ]);
  });

  test("a passage printed twice differs from one printed once", () => {
    const read = compose({
      xml_harvard: xml(FACTS, REASONS, ORDER),
      html: html(FACTS, REASONS, REASONS, ORDER),
    });
    expect(read.otherColumns).toMatchObject([
      { format: "html", status: "differs" },
    ]);
  });

  test("numbers alone are reported as numbers", () => {
    const read = compose({
      xml_harvard: xml(FACTS, REASONS),
      html: html(`[1] ${FACTS}`, `[2] ${REASONS}`),
    });
    expect(read.otherColumns).toMatchObject([
      {
        format: "html",
        status: "differs",
        missing: { kind: "numbers", characters: 2, longestRun: 1 },
      },
    ]);
  });

  test("a column too different to align is named", () => {
    const unrelated = (word: string) =>
      Array.from({ length: 900 }, (_, at) => word + "o".repeat(at % 5)).join(
        " ",
      );
    const read = compose({
      html_with_citations: html(unrelated("timber")),
      html: html(unrelated("wharf")),
    });
    expect(read.format).toBe("html_with_citations");
    expect(read.otherColumns).toEqual([
      { format: "html", status: "unaligned" },
    ]);
  });

  test("a column that cannot be read is named", () => {
    const read = compose({
      xml_harvard: xml(FACTS, REASONS, ORDER),
      html: `<div><p>${FACTS}</p><img src="page.png"></div>`,
    });
    expect(read.otherColumns).toEqual([
      { format: "html", status: "unread", reason: "requires-assets" },
    ]);
  });

  test("a column is named unaligned once the cluster's comparisons are spent", () => {
    const opinion = {
      row: opinionRow({
        html_with_citations: html(FACTS, ORDER),
        html: html(FACTS, REASONS, ORDER),
      }),
      type: "020lead",
    } as const;
    const selection = selectOpinionText({
      ...opinion,
      budget: createTextBudget(),
    });
    if (selection.status !== "parsed") {
      return panic(`The opinion is ${selection.status}`);
    }
    expect(
      otherColumnsOf({
        frontMatter: "",
        selected: [{ opinion, selection }],
        work: { spent: COLUMN_WORK_LIMIT },
      }).get(opinion.row.id),
    ).toEqual([{ format: "html", status: OTHER_COLUMN_STATUS.UNALIGNED }]);
    return undefined;
  });
});

test("an opinion that prints only the caption keeps its place", () => {
  const { blocks, opinions } = composeAll(
    [
      { columns: { xml_harvard: xml(CAPTION) }, type: "020lead" },
      { columns: { xml_harvard: xml(CAPTION, ORDER) }, type: "040dissent" },
    ],
    { headmatter: `<parties>${CAPTION}</parties>` },
  );
  expect(blocks.filter(({ plainText }) => plainText === CAPTION)).toHaveLength(
    2,
  );
  expect(
    opinions.map(
      ({ duplicateCaptionParagraphs }) => duplicateCaptionParagraphs,
    ),
  ).toEqual([0, 1]);
});

/** Letters alone, so a word is one token: 0 is "qaaa", 1 is "qaab". */
const uniqueWord = (index: number, start = "q"): string =>
  start +
  Array.from({ length: 3 }, (_, place) =>
    String.fromCodePoint(97 + (Math.floor(index / 26 ** (2 - place)) % 26)),
  ).join("");

type PrintedPart = {
  readonly element: "p" | "h2" | "blockquote" | "td";
  readonly text: string;
  /** The page number printed after the words. */
  readonly page: number | null;
};

/** One opinion, and whether a note stands under it. */
const printedOpinion = (
  parts: readonly PrintedPart[],
  note: "note" | "no note",
): string => {
  const body = parts
    .map(({ element, page, text }) => {
      const inner =
        page === null
          ? text
          : `${text} <span class="star-pagination">*${page}</span>`;
      return element === "td"
        ? `<table><tr><td>${inner}</td></tr></table>`
        : `<${element}>${inner}</${element}>`;
    })
    .join("");
  return note === "note"
    ? `<div>${body}<p>${ORDER}<a class="footnote" href="#fn1" id="fn1_ref">1</a></p><div class="footnote" id="fn1" label="1"><a class="footnote" href="#fn1_ref">1</a><p>${NOTE}</p></div></div>`
    : `<div>${body}<p>${ORDER}</p></div>`;
};

/** A running paragraph with a page, then any parts; no word stands twice. */
const printedParts = fc
  .array(
    fc.record({
      element: fc.constantFrom<PrintedPart["element"]>(
        "p",
        "h2",
        "blockquote",
        "td",
      ),
      hasPage: fc.boolean(),
    }),
    { maxLength: 4 },
  )
  .map((parts) =>
    [{ element: "p" as const, hasPage: true }, ...parts].map(
      ({ element, hasPage }, index): PrintedPart => ({
        element,
        text: `${uniqueWord(index * 2)} ${uniqueWord(index * 2 + 1)}`,
        page: hasPage ? 253 + index : null,
      }),
    ),
  );

/** What the later column prints otherwise, besides its added words. */
const STRUCTURE_EDITS = [
  "none",
  "another page number",
  "no page number",
  "a part as running text",
  "more words in a heading or cell",
  "no note",
] as const;
type StructureEdit = (typeof STRUCTURE_EDITS)[number];

/** `parts` with the edit made at a drawn place, or null where none has one. */
const withEdit = (
  parts: readonly PrintedPart[],
  edit: StructureEdit,
  draw: number,
): PrintedPart[] | null => {
  const change = (
    holds: (part: PrintedPart) => boolean,
    next: (part: PrintedPart) => PrintedPart,
  ) => {
    const places = parts.filter(holds);
    const place = places[draw % Math.max(1, places.length)];
    return place === undefined
      ? null
      : parts.map((part) => (part === place ? next(part) : part));
  };
  switch (edit) {
    case "none":
    case "no note":
      return [...parts];
    case "another page number":
      return change(
        ({ page }) => page !== null,
        ({ element, text }) => ({ element, text, page: 999 }),
      );
    case "no page number":
      return change(
        ({ page }) => page !== null,
        ({ element, text }) => ({ element, text, page: null }),
      );
    case "a part as running text":
      return change(
        ({ element }) => element !== "p",
        ({ page, text }) => ({ element: "p", text, page }),
      );
    case "more words in a heading or cell":
      return change(
        ({ element }) => element === "h2" || element === "td",
        ({ element, page, text }) => ({
          element,
          text: `${text} ${uniqueWord(0, "y")}`,
          page,
        }),
      );
    default:
      edit satisfies never;
      return panic("Unhandled edit");
  }
};

test(
  "a fuller column never replaces the first and is counted by its structure",
  () => {
    const reached = new Set<StructureEdit>();
    assertProperty(
      "a fuller column never replaces the first and is counted by its structure",
      fc.property(
        printedParts,
        fc.constantFrom(...STRUCTURE_EDITS),
        fc.nat(),
        fc.integer({ min: 1, max: 12 }),
        fc.constantFrom("html_with_citations", "html_lawbox"),
        (parts, edit, draw, count, format) => {
          const [first, ...rest] = withEdit(parts, edit, draw) ?? [];
          fc.pre(first !== undefined);
          reached.add(edit);
          const added = Array.from({ length: count }, (_, at) =>
            uniqueWord(at, "z"),
          ).join(" ");
          const read = compose({
            [format]: printedOpinion(parts, "note"),
            html: printedOpinion(
              [
                {
                  element: first.element,
                  text: `${added} ${first.text}`,
                  page: first.page,
                },
                ...rest,
              ],
              edit === "no note" ? "no note" : "note",
            ),
          });
          expect(read.format).toBe(format);
          expect(read.otherColumns).toMatchObject([
            {
              format: "html",
              status: OTHER_COLUMN_STATUS.DIFFERS,
              missing: { kind: "words" },
              structure:
                edit === "none"
                  ? OTHER_COLUMN_STRUCTURE.SAME
                  : OTHER_COLUMN_STRUCTURE.OTHER,
            },
          ]);
        },
      ),
      { numRuns: 400 },
    );
    expect([...reached].toSorted()).toEqual([...STRUCTURE_EDITS].toSorted());
  },
  propertyTestTimeout(60_000),
);

/** Long and short paragraphs, some a digit or a word apart. */
const PARAGRAPHS = [
  FACTS,
  REASONS,
  ORDER,
  AMENDED_ORDER,
  NOTE,
  CAPTION,
  "Affirmed.",
  "It is not so.",
  "It is not not so.",
  "The fine is $100.",
  "The fine is $1000.",
  "The fine is $1,000.",
  "The fine is $10.50.",
  "The fine is $1050.",
];

type Paragraph = {
  readonly text: string;
  readonly element: PrintedPart["element"];
};

/** Repeats come from drawing the same paragraph again. */
const paragraphs = fc.array(
  fc.record({
    text: fc.constantFrom(...PARAGRAPHS),
    element: fc.constantFrom<PrintedPart["element"]>(
      "p",
      "p",
      "p",
      "p",
      "blockquote",
      "h2",
      "td",
    ),
  }),
  { minLength: 1, maxLength: 7 },
);

const printed = (
  format: CourtListenerTextFormat,
  held: readonly Paragraph[],
): string => {
  const texts = held.map(({ text }) => text);
  if (format === "xml_harvard") {
    return xml(...texts);
  }
  if (format === "plain_text") {
    return texts.join("\n\n");
  }
  const body = held
    .map(({ element, text }) =>
      element === "td"
        ? `<table><tr><td>${text}</td></tr></table>`
        : `<${element}>${text}</${element}>`,
    )
    .join("");
  return `<div>${body}</div>`;
};

/** Up to four columns of one opinion, in precedence. */
const heldColumns = fc
  .uniqueArray(
    fc.record({
      format: fc.constantFrom(...COURTLISTENER_TEXT_FORMATS),
      held: paragraphs,
    }),
    { minLength: 1, maxLength: 4, selector: ({ format }) => format },
  )
  .map((columns) =>
    columns.toSorted(
      (left, right) =>
        COURTLISTENER_TEXT_FORMATS.indexOf(left.format) -
        COURTLISTENER_TEXT_FORMATS.indexOf(right.format),
    ),
  );

const WORD_OR_NUMBER = /[a-z]+|\d[\d.,]*\d|\d/gu;

/** How often each word and number stands in `text`. */
const tally = (text: string): Map<string, number> => {
  const counts = new Map<string, number>();
  for (const [word] of text.toLowerCase().matchAll(WORD_OR_NUMBER)) {
    counts.set(word, (counts.get(word) ?? 0) + 1);
  }
  return counts;
};

const holdsEveryWord = (holder: string, text: string): boolean => {
  const held = tally(holder);
  return Array.from(tally(text)).every(
    ([word, count]) => (held.get(word) ?? 0) >= count,
  );
};

const joined = (held: readonly Paragraph[]): string =>
  held.map(({ text }) => text).join("\n\n");

const OPINION_TYPES = ["020lead", "030concurrence", "040dissent"] as const;

test(
  "the first column stays and no word of another is dropped unseen",
  () => {
    let reportedColumns = 0;
    assertProperty(
      "the first column stays and no word of another is dropped unseen",
      fc.property(
        fc.array(heldColumns, { minLength: 1, maxLength: 3 }),
        fc.option(fc.constant(CAPTION), { nil: undefined }),
        (rows, caption) => {
          const read = composeAll(
            rows.map((columns, index) => ({
              columns: Object.fromEntries(
                columns.map(({ format, held }) => [
                  format,
                  printed(format, held),
                ]),
              ),
              type: OPINION_TYPES[index] ?? panic("More rows than types"),
            })),
            caption === undefined
              ? {}
              : { headmatter: `<parties>${caption}</parties>` },
          );
          // A caption the front matter prints is left out of the opinion.
          const captions = read.opinions.flatMap(
            ({ duplicateCaptionParagraphs }) =>
              Array.from({ length: duplicateCaptionParagraphs }, () => CAPTION),
          );
          const decision = [textOf(read.blocks), ...captions].join("\n\n");
          for (const [index, columns] of rows.entries()) {
            const report =
              read.opinions.find(
                ({ opinionId }) => opinionId === String(index + 1),
              ) ?? panic("The opinion has no report");
            const first = columns[0] ?? panic("The opinion has no column");
            expect(report.format).toBe(first.format);
            expect(holdsEveryWord(decision, joined(first.held))).toBe(true);
            for (const { format, held } of columns) {
              const reported = report.otherColumns.some(
                (column) =>
                  column.format === format &&
                  (column.status === OTHER_COLUMN_STATUS.DIFFERS ||
                    column.status === OTHER_COLUMN_STATUS.UNALIGNED),
              );
              reportedColumns += reported ? 1 : 0;
              if (!holdsEveryWord(decision, joined(held))) {
                expect(reported).toBe(true);
              }
              if (joined(held) === joined(first.held)) {
                expect(reported).toBe(false);
              }
            }
          }
        },
      ),
      { numRuns: 300 },
    );
    expect(reportedColumns).toBeGreaterThan(0);
  },
  propertyTestTimeout(60_000),
);

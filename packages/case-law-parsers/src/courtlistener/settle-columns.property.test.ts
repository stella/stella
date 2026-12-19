import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import type { OpinionType } from "@stll/case-law-parsers/courtlistener/vocabulary";
import { allDocumentBlocks, type Block } from "@stll/legal-ast/document-ast";
import { assertProperty, propertyTestTimeout } from "@stll/property-testing";

import { composeCourtListenerText } from "./compose";
import type { CourtListenerFrontMatter } from "./front-matter";
import type { OpinionRow } from "./opinion-row";
import {
  COURTLISTENER_TEXT_LIMITS,
  createTextBudget,
  type TextBudget,
} from "./outcome";
import {
  COURTLISTENER_TEXT_FORMATS,
  type CourtListenerTextFormat,
  selectOpinionText,
} from "./select";
import { OTHER_COLUMN_STATUS, settleColumns } from "./settle-columns";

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
    "%s only a less structured column holds is reported with its size",
    (_, fuller, missing) => {
      // Markup proves the first column's opinion boundary, which the fuller
      // column does not, so it stays and the difference is stated.
      const read = compose({
        xml_harvard: xml(FACTS, REASONS, ORDER),
        html: fuller,
      });
      const size = letterCount(missing);
      expect(read.format).toBe("xml_harvard");
      expect(read.otherColumns).toEqual([
        {
          format: "html",
          status: "differs",
          missing: { kind: "words", characters: size, longestRun: size },
        },
      ]);
    },
  );

  test("a fuller column with the same structure is shown instead", () => {
    const read = compose({
      html_with_citations: html(FACTS, ORDER),
      html: html(FACTS, REASONS, ORDER),
    });
    expect(read.format).toBe("html");
    expect(read.text).toContain(REASONS);
    expect(read.otherColumns).toEqual([
      { format: "html_with_citations", status: "replaced" },
    ]);
  });

  test.each([
    ["only printed tags", html(FACTS, `${ORDER} &lt;span class="end"&gt;`)],
    [
      "a paragraph and printed tags",
      html(FACTS, REASONS, `${ORDER} &lt;/strong&gt;`),
    ],
  ])("a column that adds %s does not replace the first", (_, fuller) => {
    const read = compose({
      html_with_citations: html(FACTS, ORDER),
      html: fuller,
    });
    expect(read.format).toBe("html_with_citations");
    expect(read.otherColumns).toMatchObject([
      { format: "html", status: "differs", missing: { kind: "words" } },
    ]);
  });

  test.each([
    ["a table", `<table><tr><td>${ORDER}</td></tr></table>`],
    ["a heading", `<h2>${ORDER}</h2>`],
    ["a quotation", `<blockquote>${ORDER}</blockquote>`],
    ["a publisher link", `<p><a href="/opinion/1/">${ORDER}</a></p>`],
  ])(
    "a fuller column that flattens %s does not replace the first",
    (_, order) => {
      const read = compose({
        html_with_citations: `<div><p>${FACTS}</p>${order}</div>`,
        html: html(FACTS, REASONS, ORDER),
      });
      expect(read.format).toBe("html_with_citations");
      expect(read.otherColumns).toMatchObject([
        { format: "html", status: "differs", missing: { kind: "words" } },
      ]);
    },
  );

  test("a longer column that lacks a word of the first does not replace it", () => {
    const read = compose({
      html_with_citations: html(FACTS, ORDER),
      html: html(FACTS, REASONS, NOTE, AMENDED_ORDER),
    });
    expect(read.format).toBe("html_with_citations");
    expect(read.text).toContain(ORDER);
    expect(read.otherColumns).toMatchObject([
      { format: "html", status: "differs", missing: { kind: "words" } },
    ]);
  });

  test.each([
    ["a digit", "The fine is $1000.", "The fine is $100."],
    ["a thousands group", "The fine is $1,000.", "The fine is $100."],
    ["a decimal point", "The fine is $10.50.", "The fine is $1050."],
    ["a doubled word", "It is not not so.", "It is not so."],
  ])(
    "a fuller column that drops %s does not replace the first",
    (_, kept, dropped) => {
      const read = compose({
        html_with_citations: html(FACTS, kept),
        html: html(FACTS, dropped, REASONS),
      });
      expect(read.format).toBe("html_with_citations");
      expect(read.text).toContain(kept);
    },
  );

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

  test.each([
    ["xml_harvard", { xml_harvard: xml(FACTS, REASONS) }],
    ["html_with_citations", { html_with_citations: html(FACTS, REASONS) }],
  ] as const)(
    "numbers alone are reported and never replace %s",
    (format, first) => {
      const read = compose({
        ...first,
        html: html(`[1] ${FACTS}`, `[2] ${REASONS}`),
      });
      expect(read.format).toBe(format);
      expect(read.otherColumns).toEqual([
        {
          format: "html",
          status: "differs",
          missing: { kind: "numbers", characters: 2, longestRun: 1 },
        },
      ]);
    },
  );

  test("a column too different to align is named and not shown", () => {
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
});

describe("a fuller column is shown only within the cluster's limits", () => {
  const settled = (budget: TextBudget) => {
    const opinion = {
      row: opinionRow({
        html_with_citations: html(FACTS, ORDER),
        html: html(FACTS, REASONS, ORDER),
      }),
      type: "020lead",
    } as const;
    const spent = createTextBudget();
    const selection = selectOpinionText({ ...opinion, budget: spent });
    if (selection.status !== "parsed") {
      return panic(`The opinion is ${selection.status}`);
    }
    return settleColumns({
      budget,
      frontMatter: "",
      selected: [{ opinion, selection, spent }],
    }).map(({ otherColumns, selection: { format } }) => ({
      format,
      statuses: otherColumns.map(({ status }) => status),
    }));
  };

  test("with room for it", () => {
    expect(settled(createTextBudget())).toEqual([
      { format: "html", statuses: [OTHER_COLUMN_STATUS.REPLACED] },
    ]);
  });

  test.each([
    ["blocks", { blocks: COURTLISTENER_TEXT_LIMITS.BLOCKS, domNodes: 0 }],
    ["DOM nodes", { blocks: 0, domNodes: COURTLISTENER_TEXT_LIMITS.DOM_NODES }],
  ])("not where the cluster has no %s left", (_, budget) => {
    expect(settled(budget)).toEqual([
      {
        format: "html_with_citations",
        statuses: [OTHER_COLUMN_STATUS.DIFFERS],
      },
    ]);
  });
});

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
const STRUCTURED_ELEMENTS = ["blockquote", "h2", "td"] as const;

type Paragraph = {
  readonly text: string;
  readonly element: "p" | (typeof STRUCTURED_ELEMENTS)[number];
};

/** Repeats come from drawing the same paragraph again. */
const paragraphs = fc.array(
  fc.record({
    text: fc.constantFrom(...PARAGRAPHS),
    element: fc.constantFrom("p", "p", "p", "p", ...STRUCTURED_ELEMENTS),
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

type HeldColumn = {
  readonly format: CourtListenerTextFormat;
  readonly held: readonly Paragraph[];
};

/** The XML and plain columns are printed as paragraphs alone. */
const elementCount = (
  { format, held }: HeldColumn,
  element: Paragraph["element"],
): number =>
  format === "xml_harvard" || format === "plain_text"
    ? 0
    : held.filter((paragraph) => paragraph.element === element).length;

const OPINION_TYPES = ["020lead", "030concurrence", "040dissent"] as const;

test(
  "no word of any column is dropped unseen",
  () => {
    let replaced = 0;
    assertProperty(
      "no word of any column is dropped unseen",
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
            const shown =
              columns.find(({ format }) => format === report.format) ??
              panic("The shown column is none of the row's");
            expect(holdsEveryWord(joined(shown.held), joined(first.held))).toBe(
              true,
            );
            if (shown !== first) {
              replaced += 1;
              for (const element of STRUCTURED_ELEMENTS) {
                expect(elementCount(shown, element)).toBeGreaterThanOrEqual(
                  elementCount(first, element),
                );
              }
            }
            for (const { format, held } of columns) {
              const reported = report.otherColumns.some(
                (column) =>
                  column.format === format &&
                  (column.status === OTHER_COLUMN_STATUS.DIFFERS ||
                    column.status === OTHER_COLUMN_STATUS.UNALIGNED),
              );
              if (!holdsEveryWord(decision, joined(held))) {
                expect(reported).toBe(true);
              }
              if (joined(held) === joined(shown.held)) {
                expect(reported).toBe(false);
              }
            }
          }
        },
      ),
      { numRuns: 300 },
    );
    expect(replaced).toBeGreaterThan(0);
  },
  propertyTestTimeout(60_000),
);

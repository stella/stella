import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import { allDocumentBlocks } from "@stll/legal-ast/document-ast";
import { assertProperty, propertyTestTimeout } from "@stll/property-testing";

import { composeCourtListenerText } from "./compose";
import type { CourtListenerFrontMatter } from "./front-matter";
import type { OpinionRow } from "./opinion-row";
import { COURTLISTENER_TEXT_FORMATS } from "./select";
import { comparableText, missingFrom } from "./text-coverage";

type Columns = Partial<
  Record<(typeof COURTLISTENER_TEXT_FORMATS)[number], string>
>;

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

const compose = (columns: Columns, front: CourtListenerFrontMatter = {}) => {
  const composed = composeCourtListenerText(
    [{ row: opinionRow(columns), type: "020lead" }],
    front,
  );
  if (composed.status !== "parsed") {
    return panic(`The opinion is ${composed.status}`);
  }
  const [opinion] = composed.opinions;
  if (opinion === undefined) {
    return panic("The opinion has no report");
  }
  return {
    text: allDocumentBlocks(composed)
      .map(({ plainText }) => plainText)
      .join("\n\n"),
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
    // Shares no letter with the text at either of its ends, so its size is exact.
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
      const size = comparableText(missing).length;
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
    expect(read.otherColumns).toEqual([
      {
        format: "html",
        status: "differs",
        missing: { kind: "numbers", characters: 2, longestRun: 1 },
      },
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

/** Distinct paragraphs, so each one's presence is known by its own words. */
const PARAGRAPHS = [FACTS, REASONS, ORDER, AMENDED_ORDER, NOTE, CAPTION];
const held = fc.uniqueArray(fc.constantFrom(...PARAGRAPHS), {
  minLength: 1,
});

test(
  "a paragraph of any column is shown, or its column is reported",
  () => {
    assertProperty(
      "a paragraph of any column is shown, or its column is reported",
      fc.property(
        fc.record(
          {
            xml_harvard: held,
            html_with_citations: held,
            html_lawbox: held,
            html: held,
            plain_text: held,
          },
          { requiredKeys: [] },
        ),
        fc.option(fc.constantFrom(...PARAGRAPHS), { nil: undefined }),
        (columns, caption) => {
          const formats = COURTLISTENER_TEXT_FORMATS.flatMap((format) => {
            const paragraphs =
              format === "html_columbia" || format === "html_anon_2020"
                ? undefined
                : columns[format];
            return paragraphs === undefined ? [] : [{ format, paragraphs }];
          });
          const [first] = formats;
          fc.pre(first !== undefined);
          const read = compose(
            Object.fromEntries(
              formats.map(({ format, paragraphs }) => {
                if (format === "xml_harvard") {
                  return [format, xml(...paragraphs)];
                }
                return [
                  format,
                  format === "plain_text"
                    ? paragraphs.join("\n\n")
                    : html(...paragraphs),
                ];
              }),
            ),
            caption === undefined
              ? {}
              : { headmatter: `<parties>${caption}</parties>` },
          );
          const decision = comparableText(read.text);
          const holds = (paragraph: string) =>
            decision.includes(comparableText(paragraph));
          // Precedence's column never loses a word to another.
          expect(first.paragraphs.every(holds)).toBe(true);
          for (const { format, paragraphs } of formats) {
            const reported = read.otherColumns.some(
              (column) =>
                column.format === format && column.status === "differs",
            );
            expect(reported).toBe(!paragraphs.every(holds));
          }
        },
      ),
    );
  },
  propertyTestTimeout(20_000),
);

const letters = fc.string({
  unit: fc.constantFrom("a", "b", "c", "d", "1"),
  maxLength: 60,
});

test("a text is missing from nothing that contains it whole", () => {
  assertProperty(
    "a text is missing from nothing that contains it whole",
    fc.property(letters, letters, letters, (before, text, after) => {
      expect(missingFrom(`${before}${text}${after}`, text)).toBeNull();
    }),
  );
});

test("text added to a copy is found, and never more than was added", () => {
  assertProperty(
    "text added to a copy is found, and never more than was added",
    fc.property(
      letters,
      fc.string({
        unit: fc.constantFrom("x", "y", "z"),
        minLength: 1,
        maxLength: 40,
      }),
      letters,
      (before, added, after) => {
        const missing = missingFrom(
          `${before}${after}`,
          `${before}${added}${after}`,
        );
        expect(missing?.kind).toBe("words");
        expect(missing?.longestRun).toBeGreaterThanOrEqual(added.length);
        // Neighbours shorter than one window cannot be told apart from it.
        expect(missing?.characters).toBeLessThanOrEqual(added.length + 22);
      },
    ),
  );
});

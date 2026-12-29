import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import type { OpinionType } from "@stll/case-law-parsers/courtlistener/vocabulary";
import { type Block, plainTextOf } from "@stll/legal-ast/document-ast";
import { assertProperty, propertyTestTimeout } from "@stll/property-testing";

import { columnEditions } from "./column-editions";
import { COLUMN_WORK_LIMIT, createColumnWork } from "./column-work";
import { composeCourtListenerText } from "./compose";
import type { CourtListenerFrontMatter } from "./front-matter";
import { COURTLISTENER_HTML_PARSERS } from "./html";
import { opinionRow } from "./opinion-row.fixtures";
import {
  OTHER_COLUMN_STATUS,
  OTHER_COLUMN_STRUCTURE,
  otherColumnsOf,
  type OtherTextColumn,
  UNALIGNED_REASON,
} from "./other-columns";
import { createTextBudget } from "./outcome";
import { plainTextStructureOf } from "./plain-text-structure";
import { readingRecord } from "./reading-record";
import {
  COURTLISTENER_TEXT_FORMATS,
  type CourtListenerTextFormat,
  selectOpinionText,
} from "./select";

type Columns = Partial<Record<CourtListenerTextFormat, string>>;

type Opinion = { readonly columns: Columns; readonly type: OpinionType };

const readAll = (
  opinions: readonly Opinion[],
  front: CourtListenerFrontMatter = {},
) =>
  composeCourtListenerText(
    opinions.map(({ columns, type }, index) => ({
      row: { ...opinionRow(columns, String(index + 1)), type },
      type,
    })),
    front,
  );
const composeAll = (...args: Parameters<typeof readAll>) => {
  const composed = readAll(...args);
  return composed.status === "parsed"
    ? composed
    : panic(`The decision is ${composed.status}`);
};

const textOf = (blocks: readonly Block[]): string =>
  blocks.map(({ plainText }) => plainText).join("\n\n");

const compose = (columns: Columns, front: CourtListenerFrontMatter = {}) => {
  const { blocks, opinions } = composeAll(
    [{ columns, type: "020lead" }],
    front,
  );
  const opinion = opinions.at(0) ?? panic("The opinion has no report");
  return { ...opinion, text: textOf(blocks) };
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

const addedWords = (
  characters: number,
  structure: "other" | "same",
): OtherTextColumn[] => [
  {
    format: "html",
    status: "differs",
    structure,
    missing: { kind: "words", characters, longestRun: characters },
  },
];

/** The shapes in which the columns of one opinion differ, on invented text. */
describe("columns of one opinion", () => {
  for (const format of COURTLISTENER_TEXT_FORMATS) {
    test(`${format} preserves layout gaps around citations`, () => {
      for (const left of ["12", "5", "8U", "court"]) {
        for (const right of ["3", "a", "Case", "considers"]) {
          for (const gap of ["", "\n", "\r\n"]) {
            const line = `${FACTS} ${left}${gap}${right} ${REASONS}`;
            let source = line;
            if (format === "xml_harvard") {
              source = xml(line);
            } else if (format !== "plain_text") {
              source = `<pre>${FACTS} </pre><span>${left}</span><pre class="inline">${gap}${right} ${REASONS}</pre>`;
            }
            const { blocks } = composeAll([
              { columns: { [format]: source }, type: "020lead" },
            ]);
            const display = blocks
              .map((block) =>
                block.type === "paragraph" ? plainTextOf(block.inlines) : "",
              )
              .join(" ");
            const expected = `${left}${gap ? " " : ""}${right}`;
            for (const text of [display, textOf(blocks)]) {
              expect(text.replace(/\s+/gu, " ")).toContain(expected);
            }
          }
        }
      }
    });
  }

  test.each(["[1]", "1"])(
    "every text format retains the note body and accounts for its printed mark %s",
    (mark) => {
      for (const format of COURTLISTENER_TEXT_FORMATS) {
        const source =
          format === "plain_text"
            ? `${FACTS} [1]\n\n[1] ${NOTE}`
            : `<opinion type="majority"><p>${FACTS}<a class="footnote" id="r1" href="#n1">${mark}</a></p><div class="footnote" id="n1" label="${mark}"><a class="footnote" href="#r1">${mark}</a><p>${NOTE}</p></div></opinion>`;
        const row = opinionRow({
          [format]:
            format === "xml_harvard" || format === "plain_text"
              ? source
              : `<div>${source}</div>`,
        });
        const opinions = [{ row, type: "020lead" }] as const;
        const ordinary = composeCourtListenerText(opinions);
        if (ordinary.status !== "parsed") {
          panic("Expected a visible note");
        }
        expect(textOf(ordinary.blocks)).toContain(NOTE);
        const recorded = composeCourtListenerText(opinions, {}, (fields) => {
          const field = fields[0] ?? panic("Missing source");
          expect(field.field).toBe(format);
          const returns = field.entries.filter(
            (entry) => entry.kind === "note-return",
          );
          expect(returns).toHaveLength(format === "plain_text" ? 0 : 1);
          for (const entry of returns) {
            expect(entry).toMatchObject({
              label: mark,
              call: "r1",
              sourceId: "n1",
            });
            expect(
              ordinary.blocks.some(
                (block) =>
                  block.type === "paragraph" &&
                  block.note?.noteId === entry.target &&
                  block.plainText === NOTE,
              ),
            ).toBe(true);
          }
        });
        expect(recorded).toEqual(ordinary);
      }
    },
  );

  test("equal publisher fields point to the surviving run", () => {
    for (const field of ["summary", "syllabus", "headnotes"] as const) {
      const row = opinionRow({ html: html(FACTS, ORDER) });
      const front = {
        headmatter: `<${field}>${NOTE}</${field}>`,
        [field]: NOTE,
      };
      const result = composeCourtListenerText(
        [{ row, type: "020lead" }],
        front,
        (fields) => {
          expect(fields.find((item) => item.field === field)?.shared).toEqual([
            "cl-headmatter-b1",
          ]);
        },
      );
      if (result.status !== "parsed") {
        panic("Expected publisher text");
      }
      expect(result.textFields[field]).toBe(NOTE);
      expect(
        result.blocks
          .filter((block) => block.plainText === NOTE)
          .map((block) => block.id),
      ).toEqual(["cl-headmatter-b1"]);
    }
  });

  for (const format of ["html", "xml_harvard"] as const) {
    for (const position of ["before", "after"]) {
      test(`${format} refuses returns ${position} a nested note`, () => {
        const back = '<a class="footnote" href="#r">1</a>';
        for (const text of ["", "<p>In.</p>"]) {
          const inner =
            format === "xml_harvard" && !text
              ? '<footnote label="2"/>'
              : `<div class="footnote" id="n2" label="2">${text}</div>`;
          const body =
            position === "before"
              ? `<p>Outer.</p>${back}${inner}`
              : inner + back;
          const source = `<opinion type="majority"><p>T<a class="footnote" id="r" href="#n">1</a></p><div class="footnote" id="n" label="1">${body}</div><div class="footnote" id="n3" label="1"><p>Next.</p></div></opinion>`;
          const row = opinionRow({ [format]: source });
          const opinions = [{ row, type: "020lead" }] as const;
          const ordinary = composeCourtListenerText(opinions);
          expect(ordinary.status).toBe("parsed");
          const result = composeCourtListenerText(opinions, {}, () =>
            panic("Published a nested note"),
          );
          expect(result).toMatchObject({
            status: "scope-defect",
            defect: "nested-note",
          });
        }
      });
    }
  }

  for (const format of ["html", "xml_harvard"] as const) {
    test(`${format} records page marks after the last block of a note or a text`, () => {
      const page = (label: string) =>
        `<page-number label="${label}">*${label}</page-number>`;
      const note = `<div class="footnote" id="n" label="1"><p>Note.</p>${page("21")}</div>`;
      for (const body of [
        `${note}<p>After.</p>`,
        `${note}<p>After.</p>${page("22")}`,
        `<p>After.</p>${note}`,
        `<p>After.</p>${page("22")}`,
      ]) {
        const source = `<opinion type="majority"><p>T<a class="footnote" id="r" href="#n">1</a></p>${body}</opinion>`;
        const opinions = [
          { row: opinionRow({ [format]: source }), type: "020lead" },
        ] as const;
        const ordinary = composeCourtListenerText(opinions);
        expect(ordinary.status).toBe("parsed");
        let records = 0;
        const recorded = composeCourtListenerText(opinions, {}, () => {
          records += 1;
        });
        expect(recorded).toEqual(ordinary);
        expect(records).toBe(1);
      }
    });
  }

  test("recording places reciprocal returns in their own note", async () => {
    await assertProperty(
      "recording places reciprocal returns in their own note",
      fc.property(
        fc.constantFrom("1", "[1]", "*", "†", "↩"),
        fc.boolean(),
        fc.array(fc.tuple(fc.nat(5), fc.boolean(), fc.boolean()), {
          maxLength: 3,
        }),
        fc.option(fc.boolean()),
        (label, empty, links, inner) => {
          for (const format of ["html", "xml_harvard"] as const) {
            const calls = ["r1", "r2"]
              .map(
                (id) => `<a class="footnote" id="${id}" href="#n">${label}</a>`,
              )
              .join(" ");
            const expected = [];
            const xmlNote = format === "xml_harvard";
            const last =
              xmlNote && links.some(([slot]) => slot === 3) ? "o1-b4" : "o1-b3";
            const parts: [string, string, string, string, string, string] = [
              "",
              "",
              "",
              "",
              "",
              "",
            ];
            for (const [i, [position, arrow, nested]] of links
              .toSorted(([a], [b]) => a - b)
              .entries()) {
              const slot = empty ? 0 : position;
              const call = i % 2 ? "r2" : "r1";
              const mark = arrow && !xmlNote ? "↩" : label;
              const content = nested ? `<sup><em>${mark}</em></sup>` : mark;
              parts[slot] +=
                `<a class="footnote" href="#${call}">${content}</a>`;
              // Harvard removes only direct children matching the printed label.
              if (!xmlNote || [0, 2, 5].includes(slot)) {
                const paragraph = slot < 2 ? "o1-b2" : "o1-b3";
                const owner = slot === 5 ? last : paragraph;
                const block = empty ? undefined : owner;
                expected.push([call, mark, "o1-fn1", block]);
              }
            }
            const [before, first, between, own, second, after] = parts;
            const body = empty
              ? before
              : `${before}<p>${NOTE}${first}</p>${between}<p>${own}</p><p>Further ${second}reasons.</p>${after}`;
            const nestedNote =
              inner === null
                ? ""
                : `<div class="footnote" label="2">${inner ? "<p>In.</p>" : ""}</div>`;
            const source = `<opinion type="majority"><p>${FACTS}${calls}</p><div class="footnote" id="n" label="${label}">${body}${nestedNote}</div><p>${ORDER}</p></opinion>`;
            const row = opinionRow({
              [format]: xmlNote ? source : `<div>${source}</div>`,
            });
            const opinions = [{ row, type: "020lead" }] as const;
            const ordinary = composeCourtListenerText(opinions);
            expect(ordinary.status).toBe("parsed");
            const actual: (string | undefined)[][] = [];
            const recorded = composeCourtListenerText(
              opinions,
              {},
              (fields) => {
                for (const { entries, destinations } of fields) {
                  for (const [i, entry] of entries.entries()) {
                    if (entry.kind === "note-return") {
                      const owner = destinations.find(
                        (d) => d.first <= i && i < d.past,
                      );
                      actual.push([
                        entry.call,
                        entry.label,
                        entry.target,
                        owner?.block,
                      ]);
                    }
                  }
                }
              },
            );
            if (inner !== null) {
              expect(recorded).toMatchObject({
                status: "scope-defect",
                defect: "nested-note",
              });
              expect(actual).toEqual([]);
              continue;
            }
            expect(recorded).toEqual(ordinary);
            expect(actual).toEqual(expected);
          }
        },
      ),
      {
        examples: [
          [
            "1",
            false,
            [
              [0, false, true],
              [5, true, false],
            ],
            null,
          ],
        ],
      },
    );
  });

  test("an empty explicit call leaves the printed return in the note", () => {
    const { text } = compose({
      xml_harvard: `<opinion type="majority"><p>${FACTS}<a class="footnote" href="#fn1" id="r1"></a></p><div class="footnote" id="fn1" label="1"><a class="footnote" href="#r1">1</a><p>${NOTE}</p></div></opinion>`,
    });
    expect(text).toContain(`1\n\n${NOTE}`);
  });

  test("recording is separate and partitions each selected field in bytes", () => {
    for (const columns of [
      { html: html("§ 2 &amp; 3", FACTS, ORDER) },
      { xml_harvard: xml("§ 2 &amp; 3", FACTS, ORDER) },
      {
        html_with_citations: `<pre>${FACTS}</pre><a href="/reference">§ 2</a><pre>\n &amp; 3\n\n${ORDER}</pre>`,
      },
      { plain_text: ["§ 2 & 3", FACTS, ORDER].join("\n\n") },
    ]) {
      const row = opinionRow(columns);
      const opinions = [{ row, type: "020lead" }] as const;
      const expected = composeCourtListenerText(opinions);
      expect(expected.status).toBe("parsed");
      let recorded = false;
      const actual = composeCourtListenerText(opinions, {}, (fields) => {
        recorded = true;
        expect(fields).toHaveLength(1);
        for (const field of fields) {
          expect(field.row).toBe(row.id);
          let cursor = 0;
          for (const entry of field.entries) {
            expect(entry.start).toBe(cursor);
            expect(entry.end).toBeGreaterThan(cursor);
            cursor = entry.end;
          }
          expect(cursor).toBe(
            Buffer.byteLength(Object.values(columns)[0] ?? ""),
          );
          if (expected.status === "parsed") {
            expect(
              field.destinations.map((destination) => destination.block),
            ).toEqual(expected.blocks.map((block) => block.id));
          }
        }
      });
      expect(recorded).toBe(true);
      expect(JSON.stringify(actual)).toBe(JSON.stringify(expected));
    }
  });

  test("unrecorded removals refuse before publishing any record", () => {
    const row = opinionRow({
      html: html(FACTS, "<script>hidden()</script>", ORDER),
    });
    const opinions = [{ row, type: "020lead" }] as const;
    expect(composeCourtListenerText(opinions).status).toBe("parsed");
    let published = false;
    expect(
      composeCourtListenerText(opinions, {}, () => {
        published = true;
      }).status,
    ).toBe("scope-defect");
    expect(published).toBe(false);
  });

  for (const field of [
    ...Object.keys(COURTLISTENER_HTML_PARSERS),
    "xml_harvard",
  ]) {
    test(`${field} keeps each caption page on a unique survivor`, () => {
      const marked = `<page-number label="21">*21</page-number>${CAPTION}<page-number label="22">*22</page-number>`;
      const wrap = field === "xml_harvard" ? xml : html;
      for (const copies of [1, 2]) {
        const { blocks } = composeAll(
          [{ columns: { [field]: wrap(marked, ORDER) }, type: "020lead" }],
          {
            headmatter: html(...Array.from({ length: copies }, () => CAPTION)),
          },
        );
        const captions = blocks.filter((block) => block.plainText === CAPTION);
        expect(captions).toHaveLength(copies === 1 ? 1 : 3);
        const last = captions.at(-1);
        expect(
          last?.type === "paragraph" &&
            last.inlines
              .filter((item) => item.type === "page-anchor")
              .map((item) => item.label),
        ).toEqual(["21", "22"]);
      }
    });
  }
  test("editions take the largest addition first and reconsider covered passages", () => {
    const separate = `${NOTE} The court heard argument. ${FACTS}`;
    const { blocks, furtherEditions } = composeAll([
      {
        type: "020lead",
        columns: {
          html_with_citations: html(FACTS),
          html_lawbox: html(FACTS, REASONS),
          html: html(FACTS, REASONS, ORDER),
          plain_text: separate,
        },
      },
    ]);
    expect(textOf(blocks)).toBe(FACTS);
    expect(
      furtherEditions?.map((e) => [e.sourceRowId, textOf(e.blocks)]),
    ).toEqual([
      ["1-html", [FACTS, REASONS, ORDER].join("\n\n")],
      ["1-plain-text", separate],
    ]);
  });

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
      expect(read.text).toBe([FACTS, REASONS, ORDER].join("\n\n"));
      expect(read.otherColumns).toEqual(addedWords(size, "other"));
    },
  );

  test("a column that holds more, the first a word subsequence of it, is never shown: the added word may reverse the holding", () => {
    const read = compose({
      html_with_citations: html(FACTS, "The court did find fraud."),
      html: html(FACTS, "The court did not find fraud."),
    });
    expect(read.format).toBe("html_with_citations");
    expect(read.text).toBe([FACTS, "The court did find fraud."].join("\n\n"));
    expect(read.otherColumns).toEqual(addedWords(3, "same"));
  });

  test("a second copy of the caption that the decision leaves out is reported", () => {
    const read = compose(
      {
        xml_harvard: xml(CAPTION, ORDER),
        html: html(CAPTION, CAPTION, ORDER),
      },
      { headmatter: `<parties>${CAPTION}</parties>` },
    );
    const size = letterCount(CAPTION);
    expect(read.text).toBe([CAPTION, ORDER].join("\n\n"));
    expect(read.otherColumns).toMatchObject([
      {
        format: "html",
        status: "differs",
        missing: { kind: "words", characters: size, longestRun: size },
      },
    ]);
  });

  test("apparatus the opinion already shows does not answer for a second copy", () => {
    const syllabus = `<opinion type="majority"><syllabus><p>${NOTE}</p></syllabus><p>${ORDER}</p></opinion>`;
    const read = compose(
      { xml_harvard: syllabus, html: html(NOTE, NOTE, ORDER) },
      { syllabus: NOTE },
    );
    expect(read.text).toBe([NOTE, ORDER].join("\n\n"));
    expect(read.otherColumns).toMatchObject([
      {
        format: "html",
        status: "differs",
        missing: { kind: "words", characters: letterCount(NOTE) },
      },
    ]);
  });

  const changedText = (kept: string, fuller: string) => {
    const read = compose({
      html_with_citations: html(FACTS, kept),
      html: fuller,
    });
    expect(read.format).toBe("html_with_citations");
    expect(read.text).toBe([FACTS, kept].join("\n\n"));
    expect(read.otherColumns).toMatchObject([
      { format: "html", status: "differs", missing: { kind: "words" } },
    ]);
  };
  test.each([
    ["only printed tags", html(FACTS, `${ORDER} &lt;span class="end"&gt;`)],
    [
      "a paragraph and printed tags",
      html(FACTS, REASONS, `${ORDER} &lt;/strong&gt;`),
    ],
    ["another version of the order", html(FACTS, REASONS, AMENDED_ORDER)],
  ])("a column that adds %s leaves the first as printed", (_, fuller) => {
    changedText(ORDER, fuller);
  });
  test.each([
    ["a digit", "The fine is $1000.", "The fine is $100."],
    ["a thousands group", "The fine is $1,000.", "The fine is $100."],
    ["a decimal point", "The fine is $10.50.", "The fine is $1050."],
    ["a doubled word", "It is not not so.", "It is not so."],
  ])(
    "a fuller column that drops %s leaves the first as printed",
    (_, kept, dropped) => {
      changedText(kept, html(FACTS, dropped, REASONS));
    },
  );

  test.each([
    ["a table", `<table><tr><td>${ORDER}</td></tr></table>`],
    ["a heading", `<h2>${ORDER}</h2>`],
    ["a quotation", `<blockquote>${ORDER}</blockquote>`],
  ])("a fuller column that flattens %s has another structure", (_, order) => {
    const read = compose({
      html_with_citations: `<div><p>${FACTS}</p>${order}</div>`,
      html: html(FACTS, REASONS, ORDER),
    });
    const size = letterCount(REASONS);
    expect(read.format).toBe("html_with_citations");
    expect(read.text).toBe([FACTS, ORDER].join("\n\n"));
    expect(read.otherColumns).toEqual(addedWords(size, "other"));
  });

  test("a fuller column of the same structure leaves the primary unchanged", () => {
    const read = compose({
      html_with_citations: html(FACTS, ORDER),
      html: html(FACTS, REASONS, ORDER),
    });
    const size = letterCount(REASONS);
    expect(read.format).toBe("html_with_citations");
    expect(read.text).toBe([FACTS, ORDER].join("\n\n"));
    expect(read.otherColumns).toEqual(addedWords(size, "same"));
  });

  test.each([
    "The caption of this case",
    "A caption of this case",
    "The court and the evidence in its order",
  ])(
    "words the opinion shares with the caption %j keep its structure",
    (headmatter) => {
      const shown = "The court considered the evidence and entered its order.";
      const read = compose(
        {
          html_with_citations: html(shown),
          html: html(shown, "Affirmed with costs."),
        },
        { headmatter: `<p>${headmatter}</p>` },
      );
      expect(read.otherColumns).toMatchObject([
        {
          format: "html",
          status: "differs",
          missing: { characters: letterCount("Affirmed with costs.") },
          structure: "same",
        },
      ]);
    },
  );

  test("two versions of the order are both accounted for", () => {
    const read = compose({
      xml_harvard: xml(FACTS, REASONS, ORDER),
      html: html(FACTS, REASONS, AMENDED_ORDER),
    });
    expect(read.text).toBe([FACTS, REASONS, ORDER].join("\n\n"));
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
    "numbers alone are reported as numbers beside %s",
    (format, first) => {
      const read = compose({
        ...first,
        html: html(`[1] ${FACTS}`, `[2] ${REASONS}`),
      });
      expect(read.format).toBe(format);
      expect(read.text).toBe([FACTS, REASONS].join("\n\n"));
      expect(read.otherColumns).toMatchObject([
        {
          format: "html",
          status: "differs",
          missing: { kind: "numbers", characters: 2, longestRun: 1 },
        },
      ]);
    },
  );

  test("a column too different to align is named", () => {
    // Every sixth of 3,012 words differs, more edits than the allowance.
    const scattered = (other: string) =>
      Array.from({ length: 3012 }, (_, at) =>
        at % 6 === 5 ? other : uniqueWord(at),
      ).join(" ");
    const read = compose({
      html_with_citations: html(scattered("wharf")),
      html: html(scattered("timber")),
    });
    expect(read.format).toBe("html_with_citations");
    expect(read.otherColumns).toEqual([
      {
        format: "html",
        status: "unaligned",
        reason: "too-different",
        characters: 2510 * 4 + 502 * 6,
        shownCharacters: 2510 * 4 + 502 * 5,
        atLeast: { type: "surplus", kind: "words", characters: 502 * 6 },
      },
    ]);
  });

  test("a column shown text could not be is still compared", () => {
    const payload = html(FACTS, ORDER, "0123456789abcdef".repeat(4));
    const alone = selectOpinionText({
      row: opinionRow({ html: payload }),
      type: "020lead",
      budget: createTextBudget(),
    });
    expect(alone.status).toBe("no-usable-text");
    const read = compose({
      html_with_citations: html(FACTS, ORDER),
      html: payload,
    });
    expect(read.text).toBe([FACTS, ORDER].join("\n\n"));
    expect(read.otherColumns).toMatchObject([
      {
        format: "html",
        status: "differs",
        missing: { characters: 64, longestRun: 64 },
      },
    ]);
  });

  test.each([
    ["a short decision", 1],
    ["a decision longer than the edit allowance", 100],
  ])("a notice in place of the text is named beside %s", (_, copies) => {
    const paragraphs = Array.from({ length: copies }, (__, at) =>
      FACTS.replace("third", () => `${at + 1}th`),
    );
    const read = compose({
      html_with_citations: html(...paragraphs, ORDER),
      html: html("File unavailable"),
    });
    expect(read.otherColumns).toEqual([
      { format: "html", status: "unread", reason: "source-placeholder" },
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

  test("a column of marks past settling is passed over, never shown in part", () => {
    const unsettled = `${"<abc".repeat(50)} Disposition affirmed.`;
    const first = compose({
      html_with_citations: unsettled,
      html: "<p>Disposition affirmed.</p>",
    });
    expect(first.format).toBe("html");
    expect(first.text).toBe("Disposition affirmed.");
    const later = compose({
      html_with_citations: html(FACTS, ORDER),
      html_lawbox: `<pre>${unsettled}`,
      html: unsettled,
    });
    expect(later.otherColumns).toEqual([
      { format: "html_lawbox", status: "unread", reason: "unsettled-markup" },
      { format: "html", status: "unread", reason: "unsettled-markup" },
    ]);
  });

  test("a decision whose front matter is past settling is held", () => {
    for (const field of ["headmatter", "headnotes"] as const) {
      const composed = readAll(
        [{ columns: { html: html(FACTS, ORDER) }, type: "020lead" }],
        { [field]: `${"<abc".repeat(50)} Notice held good.` },
      );
      expect(composed).toMatchObject({
        status: "held",
        reason: "no-usable-text",
      });
    }
  });
});

/** One opinion as the decision prints it, with the columns behind it. */
const composedOpinion = (
  columns: Columns,
  id: string,
  budget = createTextBudget(),
) => {
  const opinion = { row: opinionRow(columns, id), type: "020lead" } as const;
  const selection = selectOpinionText({ ...opinion, budget });
  return selection.status === "parsed"
    ? {
        opinion,
        selection,
        format: selection.format,
        units: selection.text.units,
        captions: new Set<string>(),
      }
    : panic(`The opinion is ${selection.status}`);
};

test("opinions whose columns agree cost the same however many there are", () => {
  const costOf = (count: number): number => {
    const opinions = Array.from({ length: count }, (_, at) =>
      composedOpinion(
        { html_with_citations: html(ORDER), html: html(ORDER) },
        String(at + 1),
      ),
    );
    const work = createColumnWork();
    const columns = otherColumnsOf({ frontMatter: [], opinions, work });
    expect([...columns.values()].flat()).toEqual([]);
    return COLUMN_WORK_LIMIT - work.left;
  };
  // The front matter is read once.
  const front = 2 * costOf(1) - costOf(2);
  expect(front).toBeLessThanOrEqual(1);
  expect(costOf(1000) - front).toBe(1000 * (costOf(1) - front));
});

describe("a later column is charged for every node it builds", () => {
  const DIVS = "<div></div>".repeat(10_000);
  const NESTED = `${"<span>".repeat(300)}x${"</span>".repeat(300)}`;
  const CITED = { html_with_citations: html(ORDER) } as const;
  const readWithin = (columns: Columns, limit?: number) => {
    const work = createColumnWork(limit);
    const read = otherColumnsOf({
      frontMatter: [],
      opinions: [composedOpinion({ ...CITED, ...columns }, "1")],
      work,
    });
    return { columns: [...read.values()].flat(), work };
  };

  test.each([
    ["empty elements, then deep ones", { html: DIVS + NESTED }],
    ["deep elements, then empty ones", { html: NESTED + DIVS }],
    ["the same in a preformatted body", { html: `<pre>${NESTED}${DIVS}` }],
    ["the same in plain text", { plain_text: DIVS + NESTED }],
    ["the same in XML", { html: `<opinion>${DIVS}${NESTED}</opinion>` }],
    [
      "texts between XML elements",
      { html: `<opinion>${"<p/>x".repeat(900)}</opinion>` },
    ],
    [
      "CDATA sections",
      { html: `<opinion>${"<![CDATA[x]]>y".repeat(300)}</opinion>` },
    ],
  ])("%s end 500 units of work", (_, columns) => {
    const read = readWithin(columns, 500);
    expect(read.work.status).toBe("spent");
    expect(read.columns).toMatchObject([
      { status: OTHER_COLUMN_STATUS.UNALIGNED, reason: "work-limit" },
    ]);
  });

  const PROBED = `${"<div></div>".repeat(490)}<p>Disposition affirmed.</p>`;
  test("a tree built only to choose the parser has cost its nodes", () => {
    const work = createColumnWork(500);
    expect(plainTextStructureOf(PROBED, createTextBudget(work))).toBe("html");
    // What is left cannot hold the second tree of the same text.
    expect(work).toMatchObject({ status: "open" });
    expect(work.left).toBeLessThan(10);
    for (const columns of [
      { plain_text: PROBED },
      { html: `<pre></pre>${PROBED}` },
    ]) {
      const read = readWithin(columns, 500);
      expect(read.work.status).toBe("spent");
      expect(read.columns).toMatchObject([
        { status: OTHER_COLUMN_STATUS.UNALIGNED, reason: "work-limit" },
      ]);
      const unlimited = readWithin(columns);
      expect(COLUMN_WORK_LIMIT - unlimited.work.left).toBeGreaterThan(980);
      expect(unlimited.columns).toMatchObject([
        { status: OTHER_COLUMN_STATUS.DIFFERS },
      ]);
    }
  });

  test.each([
    ["HTML", (text: string) => ({ html: text })],
    ["XML", (text: string) => ({ html: `<opinion>${text}</opinion>` })],
    ["a preformatted body", (text: string) => ({ html: `<pre>${text}</pre>` })],
  ])("%s nested too deep is unread and has cost its nodes", (_, columnsOf) => {
    const costOf = (text: string) => {
      const { columns, work } = readWithin(columnsOf(text));
      expect(columns).toMatchObject([
        { status: OTHER_COLUMN_STATUS.UNREAD, reason: "over-limit" },
      ]);
      return COLUMN_WORK_LIMIT - work.left;
    };
    const deep = costOf(NESTED);
    expect(deep).toBeGreaterThan(300);
    // The order of the nodes changes nothing.
    expect(costOf(DIVS + NESTED)).toBe(deep + 10_000);
    expect(costOf(NESTED + DIVS)).toBe(deep + 10_000);
  });
});

test("every limit on the work leaves complete reports, then unaligned ones only", () => {
  const opinions = ["1", "2"].map((id) =>
    composedOpinion(
      {
        html_with_citations: html(FACTS, ORDER),
        html_lawbox: html(FACTS, ORDER),
        html: html(FACTS, REASONS, ORDER),
        plain_text: [FACTS, NOTE, ORDER].join("\n\n"),
      },
      id,
    ),
  );
  const reportWithin = (limit: number) => {
    const work = createColumnWork(limit);
    const columns = otherColumnsOf({ frontMatter: [], opinions, work });
    expect(work.left).toBeGreaterThanOrEqual(0);
    return {
      work,
      reports: [...columns].flatMap(([id, others]) =>
        others.map((column) => ({ id, ...column })),
      ),
    };
  };
  const enough = 1_000_000;
  const full = reportWithin(enough);
  const cost = enough - full.work.left;
  expect(full.reports.map(({ format, status }) => [format, status])).toEqual([
    ["html", OTHER_COLUMN_STATUS.DIFFERS],
    ["plain_text", OTHER_COLUMN_STATUS.DIFFERS],
    ["html", OTHER_COLUMN_STATUS.DIFFERS],
    ["plain_text", OTHER_COLUMN_STATUS.DIFFERS],
  ]);
  for (let limit = 0; limit < cost; limit += 7) {
    const { reports, work } = reportWithin(limit);
    expect(work.status).toBe("spent");
    const complete = reports.filter(
      ({ status }) => status !== OTHER_COLUMN_STATUS.UNALIGNED,
    );
    expect(complete).toEqual(full.reports.slice(0, complete.length));
    expect(reports.slice(0, complete.length)).toEqual(complete);
    expect(reports.length).toBeGreaterThan(complete.length);
    for (const { format, id, ...report } of reports.slice(complete.length)) {
      const { row } =
        opinions.find(({ opinion }) => opinion.row.id === id)?.opinion ??
        panic("A report names no opinion");
      expect(report).toEqual({
        status: OTHER_COLUMN_STATUS.UNALIGNED,
        reason: UNALIGNED_REASON.WORK_LIMIT,
        sourceLength: row[format].length,
        shownSourceLength: row.html_with_citations.length,
      });
    }
  }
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
  readonly page: number | null;
  readonly pageAt?: "after the words" | "before the last word";
};

/** How the two notes under an opinion are called, or that it prints none. */
type PrintedNotes =
  | "in order"
  | "first call moved"
  | "first call after the equal word"
  | "both calls to the first"
  | "none";

const noteCall = (target: 1 | 2, label: 1 | 2): string =>
  `<a class="footnote" href="#fn${target}" id="fn${label}_ref">${label}</a>`;

const ORDER_WITH_CALLS: Record<PrintedNotes, string> = {
  "in order": `The order is affirmed,${noteCall(1, 1)} affirmed with costs.${noteCall(2, 2)}`,
  "first call moved": `The order is${noteCall(1, 1)} affirmed, affirmed with costs.${noteCall(2, 2)}`,
  "first call after the equal word": `The order is affirmed, affirmed${noteCall(1, 1)} with costs.${noteCall(2, 2)}`,
  "both calls to the first": `The order is affirmed,${noteCall(1, 1)} affirmed with costs.${noteCall(1, 2)}`,
  none: "The order is affirmed, affirmed with costs.",
};

const printedNote = (label: 1 | 2, text: string): string =>
  `<div class="footnote" id="fn${label}" label="${label}"><a class="footnote" href="#fn${label}_ref">${label}</a><p>${text}</p></div>`;

/** One opinion of the class the publisher states, with its notes. */
const printedOpinion = (
  parts: readonly PrintedPart[],
  { notes, opinionType }: { notes: PrintedNotes; opinionType: string },
): string => {
  const body = parts
    .map(({ element, page, pageAt = "after the words", text }) => {
      const words = text.split(" ");
      const at = pageAt === "after the words" ? words.length : words.length - 1;
      const inner = (
        page === null
          ? words
          : words.toSpliced(
              at,
              0,
              `<span class="star-pagination">*${page}</span>`,
            )
      ).join(" ");
      return element === "td"
        ? `<table><tr><td>${inner}</td></tr></table>`
        : `<${element}>${inner}</${element}>`;
    })
    .join("");
  const printedNotes =
    notes === "none" ? "" : printedNote(1, NOTE) + printedNote(2, FACTS);
  return `<div><div class="opinion" opiniontype="${opinionType}">${body}<p>${ORDER_WITH_CALLS[notes]}</p>${printedNotes}</div></div>`;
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
  "no notes",
  "a note call moved within its sentence",
  "a note call moved between two equal words",
  "a note call to another note",
  "another opinion class",
  "a page number moved by a word",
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
    case "no notes":
    case "a note call moved within its sentence":
    case "a note call moved between two equal words":
    case "a note call to another note":
    case "another opinion class":
      return [...parts];
    case "a page number moved by a word":
      return change(
        ({ page }) => page !== null,
        (part) => ({ ...part, pageAt: "before the last word" }),
      );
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

const notesAfter = (edit: StructureEdit): PrintedNotes => {
  switch (edit) {
    case "no notes":
      return "none";
    case "a note call moved within its sentence":
      return "first call moved";
    case "a note call moved between two equal words":
      return "first call after the equal word";
    case "a note call to another note":
      return "both calls to the first";
    case "a page number moved by a word":
    case "none":
    case "another page number":
    case "no page number":
    case "a part as running text":
    case "more words in a heading or cell":
    case "another opinion class":
      return "in order";
    default:
      edit satisfies never;
      return panic("Unhandled edit");
  }
};

test(
  "a fuller column never replaces the first and is counted by its structure",
  async () => {
    const reached = new Set<StructureEdit>();
    await assertProperty(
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
            [format]: printedOpinion(parts, {
              notes: "in order",
              opinionType: "majority",
            }),
            html: printedOpinion(
              [{ ...first, text: `${added} ${first.text}` }, ...rest],
              {
                notes: notesAfter(edit),
                opinionType:
                  edit === "another opinion class" ? "concurrence" : "majority",
              },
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

/** Letters and digits of the words `text` prints more often than `holder`. */
const charactersLost = (holder: string, text: string): number => {
  const held = tally(holder);
  let lost = 0;
  for (const [word, count] of tally(text)) {
    lost += letterCount(word) * Math.max(0, count - (held.get(word) ?? 0));
  }
  return lost;
};

const wordsIn = (text: string): string[] =>
  Array.from(text.toLowerCase().matchAll(WORD_OR_NUMBER), ([word]) => word);

const joined = (held: readonly Paragraph[]): string =>
  held.map(({ text }) => text).join("\n\n");

const OPINION_TYPES = ["020lead", "030concurrence", "040dissent"] as const;

test(
  "the first column stays and no word of another is dropped unseen",
  async () => {
    let reportedColumns = 0;
    await assertProperty(
      "the first column stays and no word of another is dropped unseen",
      fc.property(
        fc.array(heldColumns, { minLength: 1, maxLength: 3 }),
        fc.option(fc.constant(CAPTION), { nil: undefined }),
        (rows, caption) => {
          const read = readAll(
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
          if (read.status !== "parsed") {
            expect(read).toMatchObject({
              status: "held",
              reason: "columns hold different decisions",
            });
            return;
          }
          const decision = textOf(read.blocks);
          // Exactly the first columns, but for captions the front matter prints.
          const shown = rows.flatMap((columns, index) => {
            const first = columns.at(0) ?? panic("The opinion has no column");
            const structured =
              first.format !== "xml_harvard" && first.format !== "plain_text";
            const start = first.held.findIndex(
              ({ text, element }) =>
                text !== caption ||
                (structured && (element === "h2" || element === "td")),
            );
            // An all-caption opinion keeps its only structural unit.
            const removed = Math.max(0, start);
            expect(read.opinions[index]?.duplicateCaptionParagraphs).toBe(
              removed,
            );
            return first.held.slice(removed);
          });
          expect(wordsIn(decision)).toEqual(
            wordsIn([caption ?? "", joined(shown)].join("\n\n")),
          );
          for (const [index, columns] of rows.entries()) {
            const report =
              read.opinions.find(
                ({ opinionId }) => opinionId === String(index + 1),
              ) ?? panic("The opinion has no report");
            const first = columns[0] ?? panic("The opinion has no column");
            expect(report.format).toBe(first.format);
            for (const { format, held } of columns.slice(1)) {
              const reported = report.otherColumns.find(
                (column) => column.format === format,
              );
              reportedColumns += reported === undefined ? 0 : 1;
              // Texts this short always align, so every loss has its size.
              const lost = charactersLost(decision, joined(held));
              if (lost > 0) {
                expect(reported).toMatchObject({
                  status: OTHER_COLUMN_STATUS.DIFFERS,
                });
              }
              if (reported?.status === OTHER_COLUMN_STATUS.DIFFERS) {
                expect(reported.missing.characters).toBeGreaterThanOrEqual(
                  lost,
                );
              }
              if (
                joined(held) === joined(first.held) &&
                report.duplicateCaptionParagraphs === 0
              ) {
                expect(reported).toBeUndefined();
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

test("signs and quoted markup remain distinct from empty separators", () => {
  for (const tag of ["X", "g^", "S=", "gss title='Held'", "g=s"]) {
    const text = `■<${tag}>Notice given.`;
    expect(
      compose({ html: html(FACTS, ORDER) }, { headnotes: `<p>${text}</p>` })
        .text,
    ).toContain(text);
  }
  expect(
    compose({ html: "<p><em>First</em>&lt;spacing /&gt;<em>motion</em></p>" })
      .text,
  ).toBe("First<spacing />motion");
});
test("a paragraph after the opening run stays in the opinion", () => {
  const { blocks } = composeAll(
    [{ columns: { html: html(CAPTION, FACTS, ORDER) }, type: "020lead" }],
    { headmatter: html(CAPTION, ORDER) },
  );
  expect(blocks.filter((b) => b.plainText === ORDER)).toHaveLength(2);
});
test("ambiguous separators do not supply wording", () => {
  for (const markup of [
    "<p><em>non</em><spacing/><em>payment</em></p>",
    '<p class="case_cite">12</p><p>ABC &amp;AMP; DEF</p>',
  ]) {
    const row = opinionRow({ html_with_citations: markup, plain_text: FACTS });
    expect(composeCourtListenerText([{ row, type: "020lead" }]).status).toBe(
      "held",
    );
  }
  const row = opinionRow({ html: html(FACTS, ORDER) });
  expect(
    composeCourtListenerText([{ row, type: "020lead" }], {
      headnotes: "<p>■<fcc>Notice</p>",
    }).status,
  ).toBe("held");
});
test("a repaired note and a transferred page retain their source ranges", () => {
  for (const end of ["", "</p>"]) {
    const row = opinionRow({
      html: `<p><page-number label="21">*21</page-number>${CAPTION}</p><p>Held<sup id="r"><a href="#n">1</a></sup></p><p><footnote_body><sup id="n"><a href="#r">1</a></sup>${end}<p>Costs.</p></footnote_body><p>A &lt; B.</p>`,
    });
    let page;
    const result = composeCourtListenerText(
      [{ row, type: "020lead" }],
      { headmatter: html(CAPTION) },
      (fields) => {
        page = fields.flatMap((f) => f.entries).find((e) => e.kind === "page");
      },
    );
    expect(result.status).toBe("parsed");
    expect(page).toMatchObject({ block: "cl-headmatter-b1", offset: 0 });
  }
});

test("the source walk rejects shifted pages and missing word borders", () => {
  const selected = composedOpinion(
    {
      html: '<p>now here<page-number label="21">*21</page-number>after</p>',
    },
    "1",
    { ...createTextBudget(), recordRanges: true },
  );
  const block = selected.units.at(0)?.blocks.at(0);
  if (block?.type !== "paragraph") {
    panic("Expected paragraph");
  }
  const page =
    block.inlines.find((item) => item.type === "page-anchor") ??
    panic("Expected page");
  const read = () =>
    readingRecord({
      front: {},
      fields: undefined,
      rows: [selected],
      header: [],
    });
  const record = read();
  if (typeof record === "string") {
    panic(record);
  }
  expect(record[0]?.entries.find((e) => e.kind === "page")).toMatchObject({
    offset: 8,
  });
  for (const first of ["nowhere", "now herea"]) {
    const last = first.endsWith("a") ? "fter" : "after";
    block.inlines.splice(
      0,
      block.inlines.length,
      { type: "text", text: first },
      page,
      { type: "text", text: last },
    );
    block.plainText = first + last;
    expect(read()).toMatch(/Unrecorded/u);
  }
});

test("a window cannot bridge two printings", () => {
  const a = "AAAAAAAAAA ".repeat(10);
  const b = "B".repeat(8);
  const c = "C".repeat(8);
  const columns = {
    xml_harvard: xml(a + b),
    html: html(c + a + "DDDDDDDDDD ".repeat(10)),
    plain_text: a + "X".repeat(24) + b + c + "Y".repeat(24),
  };
  expect(
    composeAll([{ type: "020lead", columns }]).furtherEditions,
  ).toHaveLength(2);
});

test("a short ruling must occur in full", () => {
  for (const short of ["Affirmed.", `${"AAAAAAAAAA ".repeat(6)}AAB`]) {
    const xml_harvard = xml(short);
    const plain_text = "AAAAAAAAAA ".repeat(10) + "Z".repeat(400);
    expect(
      readAll([{ type: "020lead", columns: { xml_harvard, plain_text } }]),
    ).toMatchObject({
      status: "held",
      reason: "columns hold different decisions",
    });
    expect(
      compose({ xml_harvard, plain_text: plain_text + short }).format,
    ).toBe("xml_harvard");
  }
});

test("edition candidates stop at the decision budget", () => {
  const alternate = html(FACTS, REASONS) + "<p>Costs</p>".repeat(39_998);
  const rows = Array.from({ length: 100 }, (_, i) => {
    const entry = composedOpinion({ xml_harvard: xml(FACTS) }, String(i + 1));
    const row = {
      ...entry.opinion.row,
      get html() {
        if (i > 1) {
          panic("Read past the second candidate");
        }
        return alternate;
      },
    };
    return { ...entry, opinion: { ...entry.opinion, row } };
  });
  expect(columnEditions(rows, [], createTextBudget())).toBe("over-limit");
});

test("a link to a statute inside a note stays printed", () => {
  const xml_harvard =
    '<opinion><p>Costs<a class="footnote" id="r" href="#n">1</a></p><footnote id="n" label="1"><a class="footnote" href="#statute">1</a><p>Costs</p></footnote></opinion>';
  const opinions = [
    { row: opinionRow({ xml_harvard }), type: "020lead" },
  ] as const;
  const result = composeCourtListenerText(opinions);
  expect(
    result.status === "parsed" && textOf(result.blocks).replace(/\s/gu, ""),
  ).toBe("Costs11Costs");
  expect(composeCourtListenerText(opinions, {}, () => undefined)).toEqual(
    result,
  );
});

import { panic } from "better-result";
import { expect, test } from "bun:test";
import * as fc from "fast-check";

import { foldMarkText } from "@stll/decision-reader/query-marks";
import { createReaderSearchIndex } from "@stll/decision-reader/reader-search";
import { displayElisions, drawnText } from "@stll/legal-ast/display-elision";
import {
  type Block,
  type Inline,
  projectPlainText,
} from "@stll/legal-ast/document-ast";
import { buildDocumentAstSearchPieces } from "@stll/legal-ast/document-search-pieces";
import { assertProperty } from "@stll/property-testing";

import {
  corpusBlockTextProjection,
  projectCorpusFulltext,
} from "@/api/lib/case-law/corpus-plain-text";
import { verifyQuote } from "@/api/mcp/verify-quote.logic";

import {
  publishedSpacing,
  publishedSpacingJoins,
} from "../../../../../packages/text-normalize/tests/published-spacing";

const noteCall = (label: string, href = "#note"): Inline => ({
  type: "link",
  href,
  children: [
    { type: "superscript", children: [{ type: "text", text: label }] },
  ],
});

test("note calls delimit digits on both sides in corpus text", async () => {
  const digits = fc.stringMatching(/^[0-9]{1,6}$/u);
  await assertProperty(
    "note calls delimit digits on both sides in corpus text",
    fc.property(digits, digits, digits, (before, label, after) => {
      const body = {
        plainText: before + label + after,
        inlines: [
          { type: "text", text: before },
          { type: "bold", children: [noteCall(label)] },
          { type: "text", text: after },
        ] satisfies Inline[],
      };
      const note = {
        anchorId: "note",
        note: { label },
        plainText: "See file.",
      };
      const project = corpusBlockTextProjection([body, note]);
      expect(project(body)).toBe(`${before}[${label}]${after}`);
      expect(project(body).match(/\d+/gu)).toEqual([before, label, after]);
    }),
  );
});

test("table note calls preserve cell separators and existing brackets", () => {
  const body = {
    plainText: "20315\t2031^2",
    rows: [
      [
        {
          plainText: "20315",
          inlines: [{ type: "text", text: "2031" }, noteCall("[5]", "#n%205")],
        },
        {
          plainText: "2031^2",
          inlines: [
            { type: "text", text: "2031" },
            noteCall("2", "#ordinary-link"),
          ],
        },
      ],
    ] satisfies { plainText: string; inlines: Inline[] }[][],
  };
  const note = {
    anchorId: "n 5",
    plainText: "See file.",
    note: { label: "5" },
  };
  const project = corpusBlockTextProjection([body, note]);
  expect(project(body)).toBe("2031[5]\t2031^2");
});

test("stored full text retains surrounding lines and the link's spaces", () => {
  const body = {
    plainText: "2016 5 record",
    inlines: [
      { type: "text", text: "2016" },
      noteCall(" 5 "),
      { type: "text", text: "record" },
    ] satisfies Inline[],
  };
  const note = {
    anchorId: "note",
    note: { label: "5" },
    plainText: "See file.",
  };
  const fulltext = "Title\n2016 5 record\nSee file.\nPublisher footer";
  expect(projectCorpusFulltext([body, note], fulltext)).toBe(
    "Title\n2016 [5] record\nSee file.\nPublisher footer",
  );
});

test("a date's note call and a prose reference can target the same note", () => {
  const body = {
    plainText: "18. 2. 20315; see note 5.",
    inlines: [
      { type: "text", text: "18. 2. 2031" },
      noteCall("5", "#n%3a5"),
      { type: "text", text: "; " },
      {
        type: "link",
        href: "#n%3a5",
        children: [{ type: "text", text: "see note 5" }],
      },
      { type: "text", text: "." },
    ] satisfies Inline[],
  };
  const note = {
    anchorId: "n:5",
    note: { label: "5)" },
    plainText: "See file.",
  };
  expect(corpusBlockTextProjection([body, note])(body)).toBe(
    "18. 2. 2031[5]; see note 5.",
  );
});

test("stored full text matches publisher printed runs when block plainText uses caret superscripts", () => {
  const body = {
    plainText: "v roce 2016^5 rozhodl",
    inlines: [
      { type: "text", text: "v roce 2016" },
      noteCall("5"),
      { type: "text", text: " rozhodl" },
    ] satisfies Inline[],
  };
  const note = {
    anchorId: "note",
    note: { label: "5" },
    plainText: "See file.",
  };
  const fulltext = "Title\nv roce 20165 rozhodl\nSee file.\nFooter";
  expect(projectCorpusFulltext([body, note], fulltext)).toBe(
    "Title\nv roce 2016[5] rozhodl\nSee file.\nFooter",
  );
});

test("adding note brackets preserves the stored spacing reading", () => {
  const note = { anchorId: "note", note: { label: "5" }, plainText: "Note." };
  for (const word of ["xyzq", "x y z q"]) {
    const body = {
      plainText: `Text ${word} text 5`,
      inlines: [
        { type: "text", text: "Text x y z q text " },
        noteCall("5"),
      ] satisfies Inline[],
    };
    expect(corpusBlockTextProjection([body, note])(body)).toBe(
      `Text ${word} text [5]`,
    );
  }
});

// What the served page drew and stored before a block had a reading.
const publishedPlainText = (text: string) =>
  publishedSpacing(text.replaceAll("\u00a0", " ").trim());

const publishedPage = (text: string) => {
  const joins = new Set(publishedSpacingJoins(text));
  return text
    .split("")
    .filter((_, index) => !joins.has(index))
    .join("")
    .replaceAll(/\s+/gu, " ");
};

test("stored readings preserve published display gaps alongside the plain-text projection", async () => {
  await assertProperty(
    "stored readings preserve published display gaps alongside the plain-text projection",
    fc.property(
      fc.oneof(
        fc
          .array(
            fc.constantFrom(
              "x y z q",
              "s a",
              "rozhodnutí",
              "p o d l e",
              "A B C D",
              "r u š í",
              "j e p o v i n n ý",
            ),
            { minLength: 1, maxLength: 6 },
          )
          .map((words) => `Súd ${words.join(" ")} dnes`),
        fc.constantFrom(
          "Text x y z q text",
          "Súd j e p o v i n n ý rozhodnúť",
          "Súd r u\u00a0š í rozsudok",
          "Body  A B C D  platia",
          "Soud p o d l e zákona",
          "Súd\u00a0s a dnes  r u š í",
        ),
      ),
      fc.nat(),
      (text, cut) => {
        const split = cut % (text.length + 1);
        const inlines: Inline[] = [
          { type: "text", text: text.slice(0, split) },
          {
            type: "bold",
            children: [{ type: "text", text: text.slice(split) }],
          },
        ];
        for (const plainText of [
          publishedPlainText(text),
          projectPlainText(inlines),
        ]) {
          const cell = { inlines, plainText };
          const common = { id: "p", anchorId: "p", ...cell };
          const blocks: Block[] = [
            { ...common, type: "paragraph" },
            { ...common, type: "heading", level: 1 },
            {
              ...common,
              type: "paragraph",
              note: { type: "footnote", label: "1" },
            },
            {
              id: "t",
              anchorId: "t",
              type: "table",
              rows: [[cell]],
              plainText,
            },
          ];
          for (const block of blocks) {
            const served = corpusBlockTextProjection([block])(block);
            expect(served).toBe(plainText);
            expect(corpusBlockTextProjection([block], "index")(block)).toBe(
              plainText,
            );
            const pieces = buildDocumentAstSearchPieces([block]);
            const copy = drawnText(
              text,
              displayElisions(
                text,
                pieces.at(0)?.spacing ?? panic("Expected a search piece"),
              ),
            ).replaceAll(/\s+/gu, " ");
            // Published display used the original gaps, while the plain
            // projection first turned no-break spaces into ordinary spaces.
            const visible =
              plainText === publishedPlainText(text)
                ? publishedPage(text)
                : plainText.replaceAll(/\s+/gu, " ");
            expect(copy).toBe(visible);
            expect(
              createReaderSearchIndex(pieces).pieces.at(0)?.folded.text,
            ).toBe(foldMarkText(visible, "drawn").text);
            expect(
              verifyQuote({
                text: served,
                quote: text.includes("\u00a0") ? plainText : copy,
                located: [],
                url: null,
              }).status,
            ).toBe("exact");
          }
        }
      },
    ),
  );
});

test("a stored text that no reading gives keeps the published reading", () => {
  // Texts earlier readers stored: joined further, and joined less.
  const cases = [
    {
      printed: "Soud a o dovolání r o z h o d l takto.",
      stored: "Soud ao dovolání rozhodl takto.",
    },
    { printed: "j e v i n n ý , ž e", stored: "jevinný, ž e" },
  ];
  for (const { printed, stored } of cases) {
    const inlines: Inline[] = [{ type: "text", text: printed }];
    const block = {
      type: "paragraph",
      id: "p1",
      anchorId: "p1",
      inlines,
      plainText: stored,
    } satisfies Block;
    const published = publishedPlainText(printed);
    expect(stored).not.toBe(published);
    expect(stored).not.toBe(projectPlainText(inlines));
    // The served text is the stored one; page and index read as published.
    expect(corpusBlockTextProjection([block])(block)).toBe(stored);
    expect(corpusBlockTextProjection([block], "index")(block)).toBe(published);
    const [piece] = buildDocumentAstSearchPieces([block]);
    expect(piece?.spacing).toBe("published");
  }
});

test("a letter note call keeps the published join beside it in paragraphs and cells", () => {
  const note = { anchorId: "note", note: { label: "i" }, plainText: "Note." };
  const cell = {
    inlines: [
      { type: "text", text: "x y z q " },
      { type: "link", href: "#note", children: [{ type: "text", text: "i" }] },
    ] satisfies Inline[],
    plainText: "xyzqi",
  };
  for (const body of [cell, { rows: [[cell]], plainText: cell.plainText }]) {
    for (const purpose of ["read", "index"] as const) {
      expect(corpusBlockTextProjection([body, note], purpose)(body)).toBe(
        "xyzq [i]",
      );
    }
  }
});

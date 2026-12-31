import { renderToStaticMarkup } from "react-dom/server";

import { expect, test } from "bun:test";
import * as fc from "fast-check";
import { readFileSync } from "node:fs";
import path from "node:path";

import type { Block, ParagraphBlock } from "@stll/legal-ast/document-ast";
import { IMAGE_PLACEHOLDER } from "@stll/legal-ast/inline";
import { assertProperty } from "@stll/property-testing";

import { fakeReaderAdapters } from "../tests/reader-adapters";
import {
  BlockRenderer,
  documentTargets,
  ReaderDocumentTargets,
} from "./document-ast-text";
import { ReaderPresentationProvider } from "./reader-adapters";

const { messages } = fakeReaderAdapters;

const renderBlocks = (blocks: readonly Block[]): string =>
  renderToStaticMarkup(
    <ReaderPresentationProvider adapters={{ messages }}>
      <ReaderDocumentTargets value={documentTargets(blocks)}>
        {blocks.map((block) => (
          <BlockRenderer
            activeMatchIndex={-1}
            block={block}
            key={block.id}
            rangesByPieceId={{}}
            variant="case-law"
          />
        ))}
      </ReaderDocumentTargets>
    </ReaderPresentationProvider>,
  );

const paragraph = (
  id: string,
  text: string,
  extra: Partial<ParagraphBlock> = {},
): ParagraphBlock => ({
  anchorId: id,
  id,
  inlines: [{ text, type: "text" }],
  plainText: text,
  type: "paragraph",
  ...extra,
});

test("inline images without descriptions use the reader locale", () => {
  const markup = renderBlocks([
    paragraph("figure", IMAGE_PLACEHOLDER.text, {
      inlines: [IMAGE_PLACEHOLDER],
    }),
  ]);
  expect(markup).toContain(
    `aria-label="${messages["caseLaw.reader.imagePlaceholder"]}"`,
  );
  expect(markup.split(IMAGE_PLACEHOLDER.text)).toHaveLength(2);
});

test("empty sections retain their addressable structure", () => {
  const markup = renderBlocks([
    {
      anchorId: "empty-heading",
      id: "empty-heading",
      inlines: [],
      level: 2,
      plainText: "",
      type: "heading",
    },
    paragraph("empty-paragraph", ""),
    {
      anchorId: "empty-table",
      id: "empty-table",
      plainText: "",
      rows: [],
      type: "table",
    },
  ]);

  expect(markup).toContain('<h2 class="group relative');
  expect(markup).toContain('id="empty-heading"');
  expect(markup).toContain('id="empty-paragraph"');
  expect(markup).toContain('id="empty-table"');
  expect(markup).toContain("<tbody></tbody>");
});

test("all supported list depths render without flattening their anchors", () => {
  const blocks = ([1, 2, 3, 4] as const).map((depth) =>
    paragraph(`depth-${String(depth)}`, `(${String(depth)}) item`, {
      listDepth: depth,
    }),
  );
  const markup = renderBlocks(blocks);

  for (const depth of [1, 2, 3, 4]) {
    expect(markup).toContain(`id="depth-${String(depth)}"`);
    expect(markup).toContain(`(${String(depth)}) item`);
  }
  for (const [depth, indent] of [
    [1, "ms-4 @[32rem]/reader-canvas:ms-8"],
    [2, "ms-8 @[32rem]/reader-canvas:ms-16"],
    [3, "ms-12 @[32rem]/reader-canvas:ms-24"],
    [4, "ms-16 @[32rem]/reader-canvas:ms-32"],
  ] as const) {
    const escaped = indent.replaceAll(/[[\]/]/gu, "\\$&");
    expect(markup).toMatch(
      new RegExp(
        `<p class="[^"]*${escaped}[^"]*"[^>]*id="depth-${String(depth)}"`,
        "u",
      ),
    );
  }
});

test.each([undefined, { type: "footnote", label: "9" }] as const)(
  "a reference to a missing anchor is text a reader can copy",
  (note) => {
    const markup = renderBlocks([
      paragraph("reference", "Text9", {
        inlines: [{ text: "Text", type: "text" }, linkTo("#missing-note", "9")],
        note,
      }),
    ]);
    expect(markup).toContain("Text9");
    expect(markup).not.toContain("missing-note");
    expect(markup).not.toContain("reader-note-ref");
  },
);

const linkTo = (
  href: string,
  text: string,
): ParagraphBlock["inlines"][number] => ({
  children: [{ text, type: "text" }],
  href,
  type: "link",
});

test("a link in a note leads back only to the block that calls the note", () => {
  const document = (noteInlines: ParagraphBlock["inlines"], noteId?: string) =>
    renderBlocks([
      paragraph("p-3", "Statement12", {
        inlines: [
          { text: "Statement", type: "text" },
          { type: "superscript", children: [linkTo("#fn%2D12", "12")] },
        ],
      }),
      paragraph("p-12", "The limitation period."),
      paragraph("fn-12", "note", {
        inlines: noteId === undefined ? noteInlines : [],
        note: { type: "footnote", label: "12", noteId },
      }),
      ...(noteId === undefined
        ? []
        : [
            paragraph("fn-12-more", "note", {
              inlines: noteInlines,
              note: { type: "footnote", label: "12", noteId },
            }),
          ]),
    ]);
  const marks = (markup: string) => markup.split("reader-note-ref").length - 1;
  // The call itself is one mark; a way back is the second, whatever it shows.
  for (const label of ["12", "[12]", "¹²", "↑", "Back"]) {
    for (const noteId of [undefined, "n12"]) {
      expect(marks(document([linkTo("#p-3", label)], noteId))).toBe(2);
      expect(marks(document([linkTo("#p-12", label)], noteId))).toBe(1);
      expect(marks(document([linkTo("#missing", label)], noteId))).toBe(1);
    }
  }
  const words = document([
    { text: "See ", type: "text" },
    linkTo("#p-12", "[12]"),
    { text: " and ", type: "text" },
    linkTo("#missing", "[99]"),
  ]);
  expect(words).toContain('href="#p-12"');
  expect(words).toContain(" and [99]");
});

test("a note whose anchor reads like another note's id is not that note", () => {
  const markup = renderBlocks([
    paragraph("p-12", "Text1", { inlines: [linkTo("#fn-a", "1")] }),
    paragraph("fn-a", "First.", {
      note: { type: "footnote", label: "1", noteId: "shared" },
    }),
    paragraph("shared", "see paragraph 12", {
      inlines: [linkTo("#p-12", "paragraph 12")],
      note: { type: "footnote", label: "2" },
    }),
  ]);
  expect(markup.split("reader-note-ref").length - 1).toBe(1);
});

test("a percent-encoded link reaches the note it names", () => {
  const call = (href: string) =>
    renderBlocks([
      paragraph("p-1", "Text1", { inlines: [linkTo(href, "1")] }),
      paragraph("fn:12", "First footnote.", {
        note: { type: "footnote", label: "1" },
      }),
    ]);
  for (const href of ["#fn%3A12", "#fn:12"]) {
    const markup = call(href);
    expect(markup).toContain("reader-note-ref");
    expect(markup).toContain('href="#fn:12"');
  }
  expect(call("#fn%E0%A4%A")).not.toContain("reader-note-ref");
});

test("anonymized names and mixed-direction text preserve the source wording", () => {
  const markup = renderBlocks([
    {
      anchorId: "parties",
      id: "parties",
      inlines: [
        { anonymized: true, text: "J. N.", type: "text" },
        { text: " ضد ACME בע״מ", type: "text" },
      ],
      plainText: "J. N. ضد ACME בע״מ",
      role: "parties",
      type: "paragraph",
    },
  ]);

  expect(markup).toContain(">[J. N.]</span>");
  expect(markup).toContain(" ضد ACME בע״מ");
});

test("tables retain headers, spans, cell anchors, and inline formatting", () => {
  const markup = renderBlocks([
    {
      anchorId: "orders",
      id: "orders",
      plainText: "OrderGranted\nCosts€10",
      rows: [
        [
          {
            colSpan: 2,
            header: true,
            inlines: [{ text: "Order", type: "text" }],
            plainText: "Order",
          },
          {
            inlines: [
              { children: [{ text: "Granted", type: "text" }], type: "bold" },
            ],
            plainText: "Granted",
            rowSpan: 2,
          },
        ],
        [
          {
            inlines: [{ text: "Costs", type: "text" }],
            plainText: "Costs",
          },
          {
            inlines: [
              { children: [{ text: "€10", type: "text" }], type: "italic" },
            ],
            plainText: "€10",
          },
        ],
      ],
      type: "table",
    },
  ]);

  expect(markup).toContain('<th class="border-border-subtle');
  expect(markup).toContain('colSpan="2"');
  expect(markup).toContain('rowSpan="2"');
  expect(markup).toContain('data-anchor="table:orders:0:0"');
  expect(markup).toContain("<strong");
  expect(markup).toContain("<em");
});

test("paragraph rendering preserves arbitrary long Unicode wording", async () => {
  const character = fc.constantFrom("a", "Z", " ", "ž", "界", "ا", "א", "😀");
  await assertProperty(
    "paragraph rendering preserves arbitrary long Unicode wording",
    fc.property(
      fc.array(character, { minLength: 256, maxLength: 4096 }),
      (characters) => {
        const text = characters.join("");
        const markup = renderBlocks([paragraph("long", text)]);
        const renderedText = markup.replaceAll(/<[^>]*>|<!-- -->/gu, "");
        expect(renderedText).toBe(text);
      },
    ),
    { numRuns: 40 },
  );
});

test("a published paragraph number is named by its own attribute", () => {
  const markup = renderBlocks([
    paragraph("p-13", "The court held.", { number: 13 }),
    paragraph("p-unnumbered", "No number here."),
  ]);
  // Exactly one box, the numbered paragraph's, and it holds only the number.
  expect(markup.match(/data-paragraph-number=""/gu)).toHaveLength(1);
  expect(markup).toContain("reader-numbered-paragraph");
  expect(markup).toContain("reader-paragraph-number");
  const box =
    /<span[^>]*\bdata-paragraph-number=""[^>]*>(?<inner>.*?)<\/span><\/span>/u.exec(
      markup,
    );
  expect(box?.groups?.["inner"]?.replaceAll(/<[^>]*>/gu, "")).toBe("13");
});

test("numbered paragraph renders permalink link on the paragraph number when copy adapter is provided", () => {
  const css = readFileSync(
    path.resolve(import.meta.dir, "reader.css"),
    "utf-8",
  );
  expect(css).toContain("padding-inline-start: 2.25em;");
  expect(css).toContain("@container reader-canvas (max-width: 32rem)");
  expect(css).toContain("position: static;");
  expect(css).toContain("margin-inline-end: 0.5em;");

  const markup = renderToStaticMarkup(
    <ReaderPresentationProvider
      adapters={{
        messages,
        renderPermalinkCopy: ({ render }) =>
          render({ copied: false, copy: () => undefined }),
      }}
    >
      <BlockRenderer
        activeMatchIndex={0}
        block={paragraph("p-7", "Narrow reader paragraph.", { number: 7 })}
        rangesByPieceId={{}}
        variant="case-law"
      />
    </ReaderPresentationProvider>,
  );
  expect(markup).toContain('class="reader-paragraph-number-link');
  expect(markup).toContain('href="#p-7"');
  expect(css).toContain(".reader-numbered-paragraph > a[data-reader-chrome]");
});

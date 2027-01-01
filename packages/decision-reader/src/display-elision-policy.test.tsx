import { describe, expect, test } from "bun:test";

import type { Block, Inline } from "@stll/legal-ast/document-ast";
import { buildDocumentAstSearchPieces } from "@stll/legal-ast/document-search-pieces";

import { renderReaderFixture as renderToStaticMarkup } from "../tests/reader-adapters";
import { LiteralTextProvider } from "./display-elision-policy";
import {
  BlockRenderer,
  InlineContent,
  inlinesToPlainText,
} from "./document-ast-text";
import { buildSearchResults } from "./reader-search";

const SPACED_LETTERS = "The choices are A B C D.";

const paragraph = (text: string, stored?: string): Block => {
  const inlines: Inline[] = [{ text, type: "text" }];
  return {
    anchorId: "par_1",
    id: "b1",
    inlines,
    plainText: stored ?? inlinesToPlainText(inlines),
    type: "paragraph",
  };
};

const renderedText = (markup: string) =>
  markup.replaceAll(/<[^>]*>/gu, "").replaceAll("&nbsp;", " ");

const ELIDED = "data-reader-elided";

const renderBlock = (text: string, stored?: string) => (
  <BlockRenderer
    activeMatchIndex={-1}
    anchorPresentation="embedded"
    block={paragraph(text, stored)}
    rangesByPieceId={{}}
    variant="case-law"
  />
);

describe("display elision policy", () => {
  test("a court document marks the publisher's letter spacing as elided", () => {
    const heading = "R O Z S U D E K";
    const markup = renderToStaticMarkup(renderBlock(heading));
    expect(markup).toContain(ELIDED);
    expect(renderedText(markup)).toBe(heading);
  });

  test("ordinary initials remain visible in a court document", () => {
    const markup = renderToStaticMarkup(renderBlock(SPACED_LETTERS));
    expect(markup).not.toContain(ELIDED);
    expect(renderedText(markup)).toBe(SPACED_LETTERS);
  });

  test("literal text keeps every stored character visible", () => {
    const markup = renderToStaticMarkup(
      <LiteralTextProvider>{renderBlock(SPACED_LETTERS)}</LiteralTextProvider>,
    );
    expect(markup).not.toContain(ELIDED);
    expect(renderedText(markup)).toBe(SPACED_LETTERS);
  });
});

test("no-break gaps stay visible and searchable when the stored text joins them", () => {
  const text = "x\u00a0y\u00a0z\u00a0q";
  const markup = renderToStaticMarkup(renderBlock(text, "xyzq"));
  expect(markup).not.toContain(ELIDED);
  expect(renderedText(markup).replaceAll("\u00a0", " ")).toBe("x y z q");
  const pieces = buildDocumentAstSearchPieces([paragraph(text, "xyzq")]);
  expect(
    buildSearchResults({ pieces, query: "y" }).rangesByPieceId["b1"],
  ).toMatchObject([{ start: 2, end: 3 }]);
});

test("pasting a spaced phrase finds it in the published and current blocks", () => {
  const text = "Súd j e p o v i n n ý rozhodnúť";
  const pieces = buildDocumentAstSearchPieces([
    paragraph(text, "Súd jepovinný rozhodnúť"),
    { ...paragraph(text), id: "b2" },
  ]);
  const { rangesByPieceId } = buildSearchResults({ pieces, query: text });
  for (const id of ["b1", "b2"]) {
    expect(rangesByPieceId[id]).toMatchObject([{ start: 0, end: text.length }]);
  }
});

test("plain supplements keep the published reading with no stored block", () => {
  const markup = renderToStaticMarkup(
    <InlineContent
      activeMatchIndex={-1}
      storedBlock={undefined}
      initialOffset={4}
      inlines={[{ type: "text", text: "Text x y z q text" }]}
      pieceId="abstract"
      ranges={[]}
    />,
  );
  expect(markup.match(/data-reader-elided/gu)).toHaveLength(3);
});

test("the published word fallback never expands a pasted clause into individual letters", () => {
  const pieces = buildDocumentAstSearchPieces([
    paragraph(
      "Súd j e p o v i n n ý rozhodnúť, inak postupuje.",
      "Súd jepovinný rozhodnúť, inak postupuje.",
    ),
  ]);
  const result = buildSearchResults({
    pieces,
    query: "Iný j e p o v i n n ý dôkaz",
  });
  expect(result.rangesByPieceId["b1"]).toMatchObject([{ start: 4, end: 21 }]);
});

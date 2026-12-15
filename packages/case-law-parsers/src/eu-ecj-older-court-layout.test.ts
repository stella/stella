import { describe, expect, test } from "bun:test";

import { parseEcjDecisionHtml as uncheckedParseEcjDecisionHtml } from "@stll/case-law-parsers/eu-ecj";
import { guardParser } from "@stll/case-law-parsers/parser-reader-guard";

/**
 * The Court's older HTML layout: each numbered paragraph and each sub-heading
 * is a two-cell table (`p.count` beside `p.normal`), and the table of contents
 * follows the signatures in a `div.toc` of `CTOCn` entries. A marked row is a
 * heading only where that table of contents lists it: a quoted statute sets
 * its own headings in the same rows.
 */
const parseEcjDecisionHtml = guardParser(uncheckedParseEcjDecisionHtml);

const row = (marker: string, text: string) =>
  `<table><tr><td valign="top"><p class="count">${marker}</p></td><td valign="top"><p class="normal">${text}</p></td></tr></table>`;

const html = [
  "<html><body>",
  '<p class="C19Centre">JUDGMENT OF THE GENERAL COURT</p>',
  '<p class="C19Centre">1 January 2018</p>',
  '<p class="C71Indicateur">Competition – Agreements</p>',
  '<p class="C02AlineaAltA">In Case T-1/14,</p>',
  '<p class="C75Debutdesmotifs">Judgment</p>',
  row("I.", "Background to the dispute"),
  row("A.", "The applicants"),
  row("1", "The applicants make medicines."),
  row("ii)", "The assessment of the General Court"),
  row(
    "4)",
    "The second limb of the first complaint, alleging that excessive weight was given to the price criterion in the market analysis, and the third complaint, raised in the alternative, alleging that the econometric analysis is flawed",
  ),
  row("–", "The obstacles to potential competition"),
  row("2", "The Commission found that:"),
  row("–", "the patents were weak;"),
  row("–", "the patents were weak and the applicants knew it"),
  // A quoted statute's own heading, set in the same row; the contents do
  // not list it.
  '<p class="normal">„Offences</p>',
  row("I.", "Indecent acts with a young person of the same sex"),
  '<p class="normal">§ 129. The following acts are also punishable.”</p>',
  '<p class="C02AlineaAltA">must be interpreted as meaning that</p>',
  '<p class="C02AlineaAltA">„A quoted passage that ends as a sentence does.”</p>',
  row("3", "That plea fails."),
  '<p class="C41DispositifIntroduction">On those grounds,</p>',
  '<p class="C08Dispositif">1. Dismisses the action;</p>',
  '<div class="signatures"><p class="signatory">Judge A</p></div>',
  '<div class="toc">',
  '<p class="C19Centre"><span>Table of contents</span></p>',
  '<p class="CTOC1"><span>I. Background to the dispute </span><span>2</span></p>',
  '<p class="CTOC2"><span>A. The applicants </span><span>2</span></p>',
  '<p class="CTOC5"><span>ii) The assessment of the General Court </span><span>3</span></p>',
  '<p class="CTOC5"><span>4) The second limb of the first complaint, alleging that excessive weight was given to the price criterion in the market analysis, and the third complaint, raised in the alternative, alleging that the econometric analysis is flawed </span><span>4</span></p>',
  '<p class="CTOC6"><span>– The obstacles to potential competition </span><span>4</span></p>',
  "</div>",
  "</body></html>",
].join("");

const { documentAst } = parseEcjDecisionHtml({
  caseNumber: "T-1/14",
  ecli: undefined,
  court: "General Court",
  decisionDate: undefined,
  decisionType: undefined,
  sourceUrl: undefined,
  language: "en",
  celex: "62014TJ0001",
  html,
});

const blockOf = (text: string) => {
  const block = documentAst.blocks.find(
    (candidate) =>
      candidate.plainText === text || candidate.plainText.endsWith(` ${text}`),
  );
  if (block === undefined) {
    return expect.unreachable(`no block reads ${text}`);
  }
  return block;
};

const shapeOf = (text: string) => {
  const block = blockOf(text);
  return block.type === "paragraph" || block.type === "heading"
    ? { type: block.type, role: block.role }
    : { type: block.type, role: undefined };
};

describe("the Court's older layout", () => {
  test("a heading row the contents list, with an outline marker, is a section heading however long", () => {
    for (const text of [
      "Background to the dispute",
      "The applicants",
      "The assessment of the General Court",
      "The second limb of the first complaint, alleging that excessive weight was given to the price criterion in the market analysis, and the third complaint, raised in the alternative, alleging that the econometric analysis is flawed",
    ]) {
      expect(shapeOf(text), text).toEqual({
        type: "heading",
        role: "section-heading",
      });
    }
  });

  test("a heading row the document's contents do not list stays a paragraph", () => {
    expect(
      shapeOf("Indecent acts with a young person of the same sex").type,
    ).toBe("paragraph");
    expect(
      shapeOf("the patents were weak and the applicants knew it").type,
    ).toBe("paragraph");
  });

  test("a numbered paragraph stays a paragraph", () => {
    expect(shapeOf("The applicants make medicines.").type).toBe("paragraph");
    expect(shapeOf("That plea fails.").type).toBe("paragraph");
  });

  test("a dash row is a heading only as a short bare phrase, never as a quoted list item", () => {
    expect(shapeOf("The obstacles to potential competition").type).toBe(
      "heading",
    );
    expect(shapeOf("the patents were weak;").type).toBe("paragraph");
  });

  test("a plain alinea stays a paragraph, a sentence set over several lines included", () => {
    // Nothing in the markup tells an unmarked sub-heading from a line of a
    // sentence that breaks off, so neither is taken for a heading.
    for (const text of [
      "must be interpreted as meaning that",
      "„A quoted passage that ends as a sentence does.”",
      "In Case T-1/14,",
    ]) {
      expect(shapeOf(text).type, text).toBe("paragraph");
    }
  });

  test("the converter's own marker rows keep a quoted list item that ends without punctuation", () => {
    // The converter numbers the questions referred and quoted provisions in
    // the same two-cell rows; there a bare item is a list item, not a heading.
    const converted = parseEcjDecisionHtml({
      caseNumber: "C-1/18",
      ecli: undefined,
      court: "Court of Justice",
      decisionDate: undefined,
      decisionType: undefined,
      sourceUrl: undefined,
      language: "en",
      celex: "62018CJ0001",
      html: [
        "<html><body>",
        "<p class='coj-sum-title-1'>JUDGMENT OF THE COURT</p>",
        "<table><tr><td><p class='coj-count' id='point1'>1</p></td><td><p class='coj-normal'>The questions referred are:</p></td></tr></table>",
        "<table><tr><td><p class='coj-count'>i)</p></td><td><p class='coj-normal'>the safeguards applied in the third country, or</p></td></tr></table>",
        "<table><tr><td><p class='coj-count'>ii)</p></td><td><p class='coj-normal'>the law of one or more Member States and the rules of the third country</p></td></tr></table>",
        "</body></html>",
      ].join(""),
    });
    const item = converted.documentAst.blocks.find((block) =>
      block.plainText.endsWith("the rules of the third country"),
    );
    expect(item?.type).toBe("paragraph");
  });

  test("the table of contents after the signatures is publisher notes, not the ruling", () => {
    expect(shapeOf("Dismisses the action;").role).toBe("holding");
    for (const text of [
      "Table of contents",
      "I. Background to the dispute 2",
      "A. The applicants 2",
    ]) {
      expect(shapeOf(text), text).toEqual({
        type: "paragraph",
        role: "publisher-note",
      });
    }
  });
});

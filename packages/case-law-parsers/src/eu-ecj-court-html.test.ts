import { describe, expect, test } from "bun:test";
/**
 * The Court's own HTML, which the Office publishes for a translation before
 * (and sometimes instead of) the converter's XHTML.
 *
 * It carries none of the `coj-*` vocabulary the parser keys on, so nothing in
 * it is promoted to a heading or a numbered paragraph. What has to hold is
 * the parser's first rule: every word the Court wrote reaches the stored
 * text, and the response is read as a decision rather than as a page.
 */

import {
  ecjDocumentHtml,
  parseEcjDecisionHtml as uncheckedParseEcjDecisionHtml,
} from "@stll/case-law-parsers/eu-ecj";
import { guardParser } from "@stll/case-law-parsers/parser-reader-guard";
import { load } from "@stll/html";

import { PARSER_FIXTURES_DIR } from "./parser-fixtures-dir";

const parseEcjDecisionHtml = guardParser(uncheckedParseEcjDecisionHtml);

const FIXTURE = new URL(
  "eu-ecj-court-html/62026CO0122.cs.html.gz",
  PARSER_FIXTURES_DIR,
);

const html = new TextDecoder().decode(
  Bun.gunzipSync(await Bun.file(FIXTURE).bytes()),
);

const words = (text: string): string[] =>
  text.split(/[\s ]+/u).filter((word) => word.length > 0);

describe("an order published only as the Court's HTML", () => {
  const parsed = parseEcjDecisionHtml({
    caseNumber: "C-122/26",
    ecli: "ECLI:EU:C:2026:829",
    court: "Court of Justice",
    decisionDate: "2026-10-06",
    decisionType: "order",
    sourceUrl: undefined,
    language: "cs",
    celex: "62026CO0122",
    html,
  });

  test("is read as the decision, with no text lost", () => {
    // The fixture is the markup the crawl now fetches for a variant it
    // could not list before; it must not be the converter's vocabulary, or
    // this asserts nothing about the other layout.
    expect(html).not.toContain("coj-");
    expect(parsed.boundary).not.toBe("page-chrome");
    expect(parsed.validationIssues).not.toContain("CONTENT_LOSS");
    expect(parsed.validationIssues).not.toContain("MISSING_WORDS");
    expect(parsed.documentAst.blocks.length).toBeGreaterThan(50);
  });

  test("opens with the title, not the template's unset label", () => {
    // The Court's HTML prints the empty slot above the title as the word
    // `null`; it is no text of the decision.
    expect(html).toContain("<P>null</P>");
    expect(parsed.fulltext.startsWith("USNESENÍ SOUDNÍHO DVORA")).toBe(true);
    expect(parsed.documentAst.blocks[0]?.plainText).not.toBe("null");
    expect(ecjDocumentHtml(html).html).not.toContain("<P>null</P>");
  });

  test("keeps every word of the body in order", () => {
    const $body = load(html)("body");
    $body.children("p").first().remove();
    const body = $body.text();
    const stored = words(parsed.fulltext);
    const source = words(body);
    let cursor = 0;
    for (const word of source) {
      const found = stored.indexOf(word, cursor);
      expect(found).toBeGreaterThanOrEqual(cursor);
      cursor = found + 1;
    }
    expect(parsed.fulltext).toContain("Ve věci C‑122/26 P");
    expect(parsed.fulltext).toContain(
      "Ve zbývající části se kasační opravný prostředek neuznává přijatelným.",
    );
  });
});

describe("CURIA HTML signature tables and legacy CSS classes", () => {
  test("preserves left-column cells in 3-column signature tables and classifies legacy CURIA blocks", () => {
    const curiaHtml = `<html><body>
      <p class="C19Centre">BESCHLUSS DES PRÄSIDENTEN DES GERICHTS</p>
      <p class="C75Debutdesmotifs"><b>Beschluss</b></p>
      <p class="C04Titre1"><b>Sachverhalt</b></p>
      <p class="C01PointnumeroteAltN"><a name="point1">1</a>&nbsp;&nbsp;Erster Absatz.</p>
      <p class="C08Dispositif">1. <b>Der Antrag wird zurückgewiesen.</b></p>
      <table width="100%"><tr>
        <td width="33%"><p class="C77Signatures">Der Kanzler</p></td>
        <td width="33%">&nbsp;</td>
        <td width="33%"><p class="C77Signatures">Der Präsident</p></td>
      </tr></table>
      <table width="100%"><tr>
        <td width="33%"><p class="C77SignaturesAlinea">A. Registrar</p></td>
        <td width="33%">&nbsp;</td>
        <td width="33%"><p class="C77SignaturesAlinea">B. President</p></td>
      </tr></table>
    </body></html>`;
    const result = parseEcjDecisionHtml({
      html: curiaHtml,
      caseNumber: "T-1/20",
      ecli: "ECLI:EU:T:2020:1",
      court: "General Court",
      decisionDate: "2020-12-31",
      decisionType: "order",
      sourceUrl: "https://example.test/t-1-20",
      language: "de",
      celex: "62020TO0001",
    });
    expect(result.fulltext).toContain("Der Kanzler");
    expect(result.fulltext).toContain("A. Registrar");
    expect(result.fulltext).toContain("Der Präsident");
    expect(result.fulltext).toContain("B. President");
    const blocks = result.documentAst.blocks;
    const first = blocks.at(0);
    expect(first?.type).toBe("heading");
    expect(first?.type === "heading" ? first.role : undefined).toBe(
      "decision-title",
    );
    expect(
      blocks.some(
        (b) =>
          b.type === "heading" &&
          b.role === "section-heading" &&
          b.plainText === "Sachverhalt",
      ),
    ).toBe(true);
    const point1 = blocks.find((b) => b.type === "paragraph" && b.number === 1);
    expect(point1?.plainText).toBe("Erster Absatz.");
    expect(
      blocks.some((b) => b.type === "paragraph" && b.role === "holding"),
    ).toBe(true);
    expect(
      blocks.some(
        (b) =>
          b.type === "paragraph" &&
          b.role === "signature" &&
          b.plainText === "Der Kanzler",
      ),
    ).toBe(true);
  });
});

for (const language of ["ga", "lv"]) {
  test(`Court opinions preserve inline boundaries and numbered headings in ${language}`, async () => {
    const celex = "62025CC0012";
    const file = new URL(
      `eu-ecj-court-html/${celex}.${language}.html.gz`,
      PARSER_FIXTURES_DIR,
    );
    const source = new TextDecoder().decode(
      Bun.gunzipSync(await Bun.file(file).bytes()),
    );
    const parsed = parseEcjDecisionHtml({
      html: source,
      language,
      celex,
      caseNumber: "C-12/25",
      court: "Court of Justice",
      ecli: undefined,
      decisionDate: "2026-10-01",
      decisionType: "opinion",
      sourceUrl: undefined,
    });
    const $ = load(source);
    const headings = $("p[class*='Titrenumerote']").toArray();
    expect(headings.length).toBeGreaterThan(0);
    expect(source).toContain("&sect;");
    expect(parsed.validationIssues).not.toContain("MISSING_WORDS");
    expect(parsed.validationIssues).not.toContain("NO_HEADINGS");
    expect(parsed.fulltext).not.toContain("&sect;");
    expect(parsed.fulltext).toContain("§");
    expect(
      parsed.documentAst.blocks
        .filter((block) => block.type === "heading")
        .map((block) => words(block.plainText)),
    ).toEqual(headings.map((node) => words($(node).text())));
  });
}
test("the published General Court summary has its own heading before the judgment", async () => {
  const celex = "62003TJ0033";
  const file = new URL(
    `eu-ecj-court-html/${celex}.en.html.gz`,
    PARSER_FIXTURES_DIR,
  );
  const source = new TextDecoder().decode(
    Bun.gunzipSync(await Bun.file(file).bytes()),
  );
  const parsed = parseEcjDecisionHtml({
    html: source,
    language: "en",
    celex,
    caseNumber: "T-33/03",
    court: "General Court",
    ecli: undefined,
    decisionDate: "2005-03-09",
    decisionType: "judgment",
    sourceUrl: undefined,
  });
  const $ = load(source);
  const headings = parsed.documentAst.blocks.filter(
    (block) => block.type === "heading",
  );
  expect(headings.at(0)?.plainText).toBe(
    $(".S73Alineacentregras").first().text(),
  );
  expect(headings.at(1)?.plainText).toBe($(".S48Titre").text());
  expect(parsed.fulltext).toContain("There is no likelihood of confusion");
  expect(parsed.validationIssues).not.toContain("MISSING_WORDS");
});

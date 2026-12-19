import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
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

type CourtDocument = {
  file: string;
  celex: string;
  language: string;
  decisionType: string;
  /** The title as the Court prints it, its lines kept apart. */
  title: string;
  keywords: number;
  /** How many ruling lines the operative part has; an opinion has none. */
  rulings: number;
  /** Ruling lines quoted in full, where one is quoted. */
  holdings: readonly string[];
};

/**
 * Every Court HTML document held: three judgments and an order in their
 * latest form, the 2006 judgment that opens with its summary, and an
 * opinion in two languages. The title, the keyword count and the rulings
 * are read off the documents by hand; numbered points and notes are counted
 * in the source.
 */
const COURT_DOCUMENTS: readonly CourtDocument[] = [
  {
    file: "62026CO0122.cs.html.gz",
    celex: "62026CO0122",
    language: "cs",
    decisionType: "order",
    title:
      "USNESENÍ SOUDNÍHO DVORA (senátu rozhodujícího o přijatelnosti kasačních opravných prostředků)\n6. října 2026(*)",
    keywords: 6,
    rulings: 3,
    holdings: [
      "1) Kasační opravný prostředek se uznává přijatelným v rozsahu prvního důvodu, první části druhého důvodu a třetího důvodu, které jako jediné mohou být předmětem kasační odpovědi.",
      "2) Ve zbývající části se kasační opravný prostředek neuznává přijatelným.",
      "3) O nákladech řízení bude rozhodnuto později.",
    ],
  },
  {
    file: "62026TJ0086.en.html.gz",
    celex: "62026TJ0086",
    language: "en",
    decisionType: "judgment",
    title: "JUDGMENT OF THE GENERAL COURT (Ninth Chamber)\n7 October 2026 (*)",
    keywords: 8,
    rulings: 2,
    holdings: ["1. Dismisses the action;"],
  },
  {
    file: "62025CJ0131.en.html.gz",
    celex: "62025CJ0131",
    language: "en",
    decisionType: "judgment",
    title: "JUDGMENT OF THE COURT (Fifth Chamber)\n1 October 2026 (*)",
    keywords: 8,
    rulings: 1,
    holdings: [],
  },
  {
    file: "62004CJ0144.hu.html.gz",
    celex: "62004CJ0144",
    language: "hu",
    decisionType: "judgment",
    title: "A BÍRÓSÁG ÍTÉLETE (nagytanács)\n2005. november 22.(*)",
    keywords: 6,
    rulings: 3,
    holdings: [],
  },
  {
    file: "62025CC0012.lv.html.gz",
    celex: "62025CC0012",
    language: "lv",
    decisionType: "opinion",
    title:
      "ĢENERĀLADVOKĀTES LAILAS MEDINAS\nSECINĀJUMI,\nsniegti 2026. gada 1. oktobrī (1)",
    keywords: 16,
    rulings: 0,
    holdings: [],
  },
  {
    file: "62025CC0012.ga.html.gz",
    celex: "62025CC0012",
    language: "ga",
    decisionType: "opinion",
    title:
      "TUAIRIM AN ABHCÓIDE GHINEARÁLTA\nMEDINA\narna tabhairt an 1 Deireadh Fómhair 2026 (1)",
    keywords: 16,
    rulings: 0,
    holdings: [],
  },
];

describe.each(COURT_DOCUMENTS)(
  "the Court's HTML of $celex ($language)",
  (document) => {
    const source = new TextDecoder().decode(
      Bun.gunzipSync(
        readFileSync(
          new URL(`eu-ecj-court-html/${document.file}`, PARSER_FIXTURES_DIR),
        ),
      ),
    );
    const parsed = parseEcjDecisionHtml({
      html: source,
      language: document.language,
      celex: document.celex,
      caseNumber: "C-1/00",
      court: "Court of Justice",
      ecli: undefined,
      decisionDate: undefined,
      decisionType: document.decisionType,
      sourceUrl: undefined,
    });
    const { blocks } = parsed.documentAst;
    const $ = load(source);

    test("has its title on every line it is printed on, its keywords and no lost text", () => {
      const titles = blocks.filter(
        (block) => block.type === "heading" && block.role === "decision-title",
      );
      expect(titles.map((block) => block.plainText)).toEqual([document.title]);
      expect(parsed.keywords).toHaveLength(document.keywords);
      expect(parsed.keywordChainKeptWhole).toBe(false);
      expect(parsed.validationIssues).toEqual([]);
    });

    test("numbers every point by its printed number, anchored once", () => {
      const points = $("p")
        .toArray()
        .filter((node) =>
          /^C\d{2}Point(?:numerote)?AltN$/u.test($(node).attr("class") ?? ""),
        );
      const numbered = blocks.filter(
        (block) => block.type === "paragraph" && block.number !== undefined,
      );
      expect(numbered).toHaveLength(points.length);
      for (const block of numbered) {
        expect(block.type === "paragraph" ? block.anchorId : "").toBe(
          `point${block.type === "paragraph" ? String(block.number) : ""}`,
        );
      }
      expect(new Set(blocks.map((block) => block.anchorId)).size).toBe(
        blocks.length,
      );
    });

    test("keeps every note, and each call points at its note", () => {
      const noteNames = $("a[name^='Footnote']")
        .toArray()
        .map((node) => $(node).attr("name"));
      const notes = blocks.flatMap((block) =>
        block.type === "paragraph" && block.note !== undefined
          ? [block.note.noteId]
          : [],
      );
      expect(notes).toEqual(noteNames);
      const calls = Array.from(
        JSON.stringify(blocks).matchAll(/"href":"#Footnote[^"]*"/gu),
        ([call]) => call,
      );
      expect(calls.length).toBeGreaterThanOrEqual(noteNames.length);
      const anchors = new Set(blocks.map((block) => block.anchorId));
      for (const call of calls) {
        expect(anchors.has(decodeURIComponent(call.slice(9, -1)))).toBe(true);
      }
    });

    test("reads the ruling after its introduction, which is no ruling", () => {
      const holdings = blocks
        .filter(
          (block) => block.type === "paragraph" && block.role === "holding",
        )
        .map((block) => block.plainText);
      expect(holdings).toHaveLength(document.rulings);
      for (const holding of document.holdings) {
        expect(holdings).toContain(holding);
      }
      const introductions = $("p")
        .toArray()
        .filter((paragraph) =>
          /^C\d{2}DispositifIntroduction$/u.test(
            $(paragraph).attr("class") ?? "",
          ),
        );
      // An opinion has no operative part; a judgment or order has exactly one,
      // read as a heading over the rulings.
      expect(introductions).toHaveLength(document.rulings === 0 ? 0 : 1);
      const introductionHeadings = introductions.filter((paragraph) =>
        blocks.some(
          (block) =>
            block.type === "heading" &&
            words(block.plainText).join(" ") ===
              words($(paragraph).text()).join(" "),
        ),
      );
      expect(introductionHeadings).toHaveLength(introductions.length);
    });
  },
);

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
        .filter(
          (block) =>
            block.type === "heading" && block.role === "section-heading",
        )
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
  const footnote = parsed.documentAst.blocks.find(
    (block) => block.type === "paragraph" && block.note?.noteId === "Footnote1",
  );
  expect(footnote?.type === "paragraph" ? footnote.note : undefined).toEqual({
    type: "footnote",
    label: "1",
    noteId: "Footnote1",
  });
  expect(footnote?.plainText).toContain("Language of the case: German.");
  const titleCall = parsed.documentAst.blocks.find(
    (block) =>
      block.type === "paragraph" &&
      JSON.stringify(block.inlines).includes(`"href":"#Footnote1"`),
  );
  expect(titleCall).toBeDefined();
});

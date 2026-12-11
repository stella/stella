import { describe, expect, test } from "bun:test";

import { parseNssDecisionHtml as uncheckedParseNssDecisionHtml } from "@stll/case-law-parsers/cz-nss";
import type { ParseNssDecisionInput } from "@stll/case-law-parsers/cz-nss";
import { guardParser } from "@stll/case-law-parsers/parser-reader-guard";
import { inlinesToPlainText } from "@stll/case-law-parsers/shared-inlines";
import { hasBlockInlines } from "@stll/legal-ast/document-ast";
import type { Block } from "@stll/legal-ast/document-ast";

import { nssUnitDecisionHtml } from "./cz-nss.test-fixture";

const parseNssDecisionHtml = guardParser(uncheckedParseNssDecisionHtml);

// ── Helpers ─────────────────────────────────────────────────

const baseInput = (
  html: string,
  overrides?: Partial<ParseNssDecisionInput>,
): ParseNssDecisionInput => ({
  caseNumber: "2 As 123/2025",
  ecli: "ECLI:CZ:NSS:2025:2.AS.123.2025.1",
  court: "Nejvyšší správní soud",
  decisionDate: "2025-03-15",
  decisionType: "rozsudek",
  sourceUrl: "https://vyhledavac.nssoud.cz/doc/123",
  html,
  detailMetadata: {},
  ...overrides,
});

const findByRole = (blocks: Block[], role: string) =>
  blocks.find((b) => "role" in b && b.role === role);

const findAllByRole = (blocks: Block[], role: string) =>
  blocks.filter((b) => "role" in b && b.role === role);

const findAllByType = (blocks: Block[], type: string) =>
  blocks.filter((b) => b.type === type);

const bold = (text: string): string =>
  `<p style="text-align:center"><span style="font-weight:bold">${text}</span></p>`;

const TRAILING_PUNCTUATION_RE = /[,:;.!?]$/u;

const splitTrailingPunctuation = (
  sentence: string,
): { body: string; punctuation: string } => {
  const punctuation = TRAILING_PUNCTUATION_RE.exec(sentence)?.[0] ?? "";
  return {
    body: punctuation ? sentence.slice(0, -punctuation.length) : sentence,
    punctuation,
  };
};

/** Render a sentence the way a publisher letter-spaces it for emphasis. */
const letterSpace = (sentence: string, gap: string): string => {
  const { body, punctuation } = splitTrailingPunctuation(sentence);
  const spaced = body
    .split(" ")
    .map((word) => word.split("").join(" "))
    .join(gap);
  return punctuation ? `${spaced} ${punctuation}` : spaced;
};

/** One emphasis wrapper per letter, the shape Aspose exports. */
const perLetterWrappers = (sentence: string, wordGap: () => string): string => {
  const letterGap = `<span style="font-weight:bold">&nbsp;</span>`;
  return sentence
    .split(" ")
    .map((word) =>
      word
        .split("")
        .map((letter) => `<span style="font-weight:bold">${letter}</span>`)
        .join(letterGap),
    )
    .join(wordGap());
};

// ── Minimal decision HTML ───────────────────────────────────

// ── Tests ───────────────────────────────────────────────────

describe("parseNssDecisionHtml", () => {
  describe("basic structure", () => {
    test("parses minimal decision into all sections", () => {
      const input = baseInput(nssUnitDecisionHtml);
      const { documentAst, fulltext } = parseNssDecisionHtml(input);

      // Has blocks
      expect(documentAst.blocks.length).toBeGreaterThan(0);

      // Has case number
      const caseNum = findByRole(documentAst.blocks, "case-number");
      expect(caseNum).toBeDefined();
      expect(caseNum?.plainText).toContain("2 As 123/2025");

      // Has decision title
      const titles = documentAst.blocks.filter(
        (b) =>
          b.type === "heading" && "role" in b && b.role === "decision-title",
      );
      expect(titles.length).toBeGreaterThan(0);

      // Has holdings
      const holdings = findAllByRole(documentAst.blocks, "holding");
      expect(holdings.length).toBe(2);
      expect(holdings[0]?.plainText).toContain("I.");
      expect(holdings[0]?.plainText).toContain("zamítá");

      // Has closing and signature
      const closing = findByRole(documentAst.blocks, "closing");
      expect(closing).toBeDefined();
      expect(closing?.plainText).toContain("V Brně dne");

      const sigs = findAllByRole(documentAst.blocks, "signature");
      expect(sigs.length).toBeGreaterThan(0);

      // Fulltext includes all content
      expect(fulltext).toContain("Kasační stížnost se");
      expect(fulltext).toContain("stěžovatel");
      expect(fulltext).toContain("Krajský soud");
    });

    test("canonicalizes publisher-spaced decision titles as centred headings", () => {
      const html = `<html><body>
        <p style="text-align:center">4 As 3/2008 - 78</p>
        <p style="text-align:center">
          <span style="font-weight:bold">R O Z</span>
          <span style="font-weight:bold">&nbsp;</span>
          <span style="font-weight:bold">S</span>
          <span style="font-weight:bold">&nbsp;</span>
          <span style="font-weight:bold">U D E K</span>
        </p>
        <p style="text-align:center">
          <span style="font-weight:bold">J M É N E M</span>
          <span style="font-weight:bold; -aw-import:spaces">&nbsp;&nbsp;&nbsp;</span>
          <span style="font-weight:bold">R E P U B L I K</span>
          <span style="font-weight:bold">&nbsp;</span>
          <span style="font-weight:bold">Y</span>
        </p>
        <p>Nejvyšší správní soud rozhodl v rozšířeném senátě složeném z předsedy
        senátu a soudců v právní věci žalobkyně proti žalovanému o kasační
        stížnosti proti rozsudku městského soudu a po posouzení věci rozhodl.</p>
      </body></html>`;

      const { documentAst } = parseNssDecisionHtml(baseInput(html));
      const titles = documentAst.blocks.filter(
        (block): block is Extract<Block, { type: "heading" }> =>
          block.type === "heading" && block.role === "decision-title",
      );

      expect(titles.map((title) => title.plainText)).toEqual(["ROZSUDEK"]);
      expect(titles.map((title) => title.level)).toEqual([1]);
      expect(
        documentAst.blocks.find(
          (block) => block.plainText === "JMÉNEM REPUBLIKY",
        ),
      ).toMatchObject({ type: "paragraph", role: "opening-formula" });
    });
  });

  describe("skip patterns", () => {
    test("skips [OBRÁZEK] lines", () => {
      const input = baseInput(nssUnitDecisionHtml);
      const { documentAst } = parseNssDecisionHtml(input);

      const texts = documentAst.blocks.map((b) => b.plainText);
      expect(texts.some((t) => t.includes("[OBRÁZEK]"))).toBe(false);
    });

    test("skips pokračování lines", () => {
      const html = `<html><body>
        <p style="text-align:center">pokračování</p>
        <p style="text-align:center">2 As 1/2025</p>
        <p style="text-align:center">
          <span style="font-weight:bold">ROZSUDEK</span>
        </p>
        <p style="text-align:center">
          <span style="font-weight:bold">J M É N E M&nbsp;&nbsp;&nbsp;&nbsp;R E P U B L I K Y</span>
        </p>
        <p>Soud rozhodl takto:</p>
        <p style="text-align:center">
          <span style="font-weight:bold">Odůvodnění:</span>
        </p>
        <p>[1] Soud přezkoumal napadený rozsudek.</p>
      </body></html>`;

      const input = baseInput(html);
      const { documentAst } = parseNssDecisionHtml(input);

      const texts = documentAst.blocks.map((b) => b.plainText);
      expect(texts.some((t) => t === "pokračování")).toBe(false);
    });

    /**
     * Aspose sets a page's emblem and running header inside the first
     * paragraph of that page's body rather than as their own paragraph, so a
     * page opening mid-sentence carries the whole of that paragraph behind
     * the furniture. Dropping the chunk for starting with "[OBRÁZEK]" lost
     * every such page: whole reasoning paragraphs absent from the AST while
     * present in the source.
     */
    const pagedHtml = `<html><body>
      <p style="text-align:center">[OBRÁZEK]58 A 65/2012-46</p>
      <p style="text-align:center">
        <span style="font-weight:bold">ROZSUDEK</span>
      </p>
      <p style="text-align:center">
        <span style="font-weight:bold">Odůvodnění:</span>
      </p>
      <p>[OBRÁZEK][OBRÁZEK]pokračování 3 58 A 65/2012 [3] Žalovaný ve svém
      vyjádření k žalobě popřel oprávněnost žaloby.</p>
      <p>[OBRÁZEK][OBRÁZEK]pokračování 4 58 A 65/2012</p>
      <p>[OBRÁZEK][OBRÁZEK]Státní hranici překročil v úkrytu.</p>
      <p>[OBRÁZEK]ČESKÁ REPUBLIKA</p>
    </body></html>`;

    test("keeps body text a page header is glued to", () => {
      const { documentAst, fulltext } = parseNssDecisionHtml(
        baseInput(pagedHtml),
      );
      const texts = documentAst.blocks.map((b) => b.plainText);

      expect(fulltext).toContain("popřel oprávněnost žaloby");
      expect(fulltext).toContain("Státní hranici překročil v úkrytu");
      // The furniture itself is peeled off the text it was glued to.
      expect(texts.some((t) => t.includes("[OBRÁZEK]"))).toBe(false);
      expect(texts.some((t) => t.includes("pokračování"))).toBe(false);
    });

    test("still drops a chunk holding nothing but page furniture", () => {
      const { documentAst } = parseNssDecisionHtml(baseInput(pagedHtml));
      const texts = documentAst.blocks.map((b) => b.plainText);

      expect(texts).not.toContain("pokračování 4 58 A 65/2012");
      expect(texts).not.toContain("ČESKÁ REPUBLIKA");
      // The page-one header carries the case number, which is content.
      expect(texts).toContain("58 A 65/2012-46");
    });

    /**
     * The letter-first registers carry no leading panel number at all
     * (`Konf`, `Nad`), so a running header built around one leaves the header
     * in the AST and hides the numbered-paragraph prefix behind it.
     */
    const letterFirstHtml = `<html><body>
      <p style="text-align:center">
        <span style="font-weight:bold">ROZSUDEK</span>
      </p>
      <p style="text-align:center">
        <span style="font-weight:bold">Odůvodnění:</span>
      </p>
      <p>[OBRÁZEK][OBRÁZEK]pokračování 2 Konf 4/2011 [3] Zvláštní senát rozhodl o kompetenčním sporu.</p>
      <p>[OBRÁZEK][OBRÁZEK]pokračování 3 Nad 224/2014-53 [4] Věc byla přikázána jinému soudu.</p>
      <p>[OBRÁZEK][OBRÁZEK]pokračování 4 Konf 4/2011</p>
    </body></html>`;

    test("peels a running header whose docket is letter-first", () => {
      const { documentAst, fulltext } = parseNssDecisionHtml(
        baseInput(letterFirstHtml),
      );
      const texts = documentAst.blocks.map((b) => b.plainText);

      // Body text survives, and with the header peeled the numbered-paragraph
      // prefix behind it is recognised, so "[3]" becomes the block's number
      // rather than staying in its text.
      expect(fulltext).toContain("Zvláštní senát rozhodl o kompetenčním sporu");
      expect(fulltext).toContain("Věc byla přikázána jinému soudu");
      expect(texts.some((t) => t.includes("pokračování"))).toBe(false);
      expect(texts.some((t) => t.includes("Konf 4/2011"))).toBe(false);
    });

    test("keeps a citation that opens the page behind the header", () => {
      const { documentAst, fulltext } = parseNssDecisionHtml(
        baseInput(`<html><body>
          <p style="text-align:center"><span style="font-weight:bold">ROZSUDEK</span></p>
          <p style="text-align:center"><span style="font-weight:bold">Odůvodnění:</span></p>
          <p>[1] Soud odkázal na rozsudek ze dne 3. 2. 2011, č. j.</p>
          <p>[OBRÁZEK]pokračování 2 1 As 23/2012-45 2 Afs 1/2010-50, podle něhož soud rozhodl.</p>
          <p>[OBRÁZEK]pokračování 3 22 Cdo 4223/2018 22 Cdo 4223/2018-137 [2] Soud uvážil dále.</p>
        </body></html>`),
      );
      const texts = documentAst.blocks.map((b) => b.plainText);

      // A different docket after the header's is the page's text; the same
      // docket repeated with its sheet is the header's.
      expect(fulltext).toContain("2 Afs 1/2010-50, podle něhož soud rozhodl.");
      expect(texts.some((t) => t.includes("pokračování"))).toBe(false);
      expect(texts.some((t) => t.includes("4223/2018"))).toBe(false);
      expect(fulltext).toContain("Soud uvážil dále.");
    });
  });

  describe("section separators", () => {
    test("normalizes spaced t a k t o : to takto:", () => {
      const input = baseInput(nssUnitDecisionHtml);
      const { documentAst } = parseNssDecisionHtml(input);

      const takto = documentAst.blocks.find((b) => b.plainText === "takto:");
      expect(takto).toMatchObject({ type: "paragraph", role: "intro" });
    });

    test("normalizes Odůvodnění to canonical form", () => {
      const input = baseInput(nssUnitDecisionHtml);
      const { documentAst } = parseNssDecisionHtml(input);

      const headings = findAllByType(documentAst.blocks, "heading");
      const oduv = headings.find((h) => h.plainText === "Odůvodnění:");
      expect(oduv).toBeDefined();
    });

    test("normalizes Poučení to canonical form", () => {
      const input = baseInput(nssUnitDecisionHtml);
      const { documentAst } = parseNssDecisionHtml(input);

      const headings = findAllByType(documentAst.blocks, "heading");
      const pouc = headings.find((h) => h.plainText === "Poučení:");
      expect(pouc).toBeDefined();
    });

    test("handles inline Poučení: with text", () => {
      const html = `<html><body>
        <p style="text-align:center">1 As 1/2025</p>
        <p style="text-align:center">
          <span style="font-weight:bold">ROZSUDEK</span>
        </p>
        <p style="text-align:center">
          <span style="font-weight:bold">Odůvodnění:</span>
        </p>
        <p>[1] Text odůvodnění.</p>
        <p><span style="font-weight:bold">Poučení: Proti tomuto rozsudku nejsou opravné prostředky přípustné.</span></p>
      </body></html>`;

      const input = baseInput(html);
      const { documentAst } = parseNssDecisionHtml(input);

      const headings = findAllByType(documentAst.blocks, "heading");
      const pouc = headings.find((h) => h.plainText === "Poučení:");
      expect(pouc).toBeDefined();

      // The rest of the text should be a separate paragraph
      const afterPouc = documentAst.blocks.find(
        (b) =>
          b.type === "paragraph" && b.plainText.includes("opravné prostředky"),
      );
      expect(afterPouc).toBeDefined();
    });
  });

  describe("numbered paragraphs", () => {
    test.each(["  ", "\t", "\u00a0", " \t\u00a0"])(
      "NSS numbered paragraphs preserve rendered text after leading %j",
      (leading) => {
        const { documentAst } = parseNssDecisionHtml(
          baseInput(
            `<html><body><p>Odůvodnění:</p><p>${leading}<b>[1]</b> <b>Body</b>  </p></body></html>`,
          ),
        );
        const block = documentAst.blocks.find(
          (candidate) =>
            candidate.type === "paragraph" && candidate.plainText === "Body",
        );
        expect(block?.plainText).toBe("Body");
        expect(block).toMatchObject({ number: 1 });
        expect(
          block?.type === "paragraph"
            ? inlinesToPlainText(block.inlines)
            : undefined,
        ).toBe("Body");
      },
    );
    test("moves the [N] prefix into the paragraph's number", () => {
      const input = baseInput(nssUnitDecisionHtml);
      const { documentAst } = parseNssDecisionHtml(input);

      // Paragraphs should not start with [1] or [2]
      const numberedParas = documentAst.blocks.filter(
        (b) => b.type === "paragraph" && /^\[\d+\]/u.test(b.plainText),
      );
      expect(numberedParas.length).toBe(0);
      expect(
        documentAst.blocks.flatMap((b) =>
          b.type === "paragraph" && b.number !== undefined ? [b.number] : [],
        ),
      ).toEqual([1, 2]);

      // But the content should be preserved
      const stezovatel = documentAst.blocks.find(
        (b) => b.type === "paragraph" && b.plainText.includes("stěžovatel"),
      );
      expect(stezovatel).toBeDefined();
    });
  });

  describe("ordered list ruling items", () => {
    test("converts <ol> items to holding paragraphs with Roman prefix", () => {
      const input = baseInput(nssUnitDecisionHtml);
      const { documentAst } = parseNssDecisionHtml(input);

      const holdings = findAllByRole(documentAst.blocks, "holding");
      expect(holdings.length).toBeGreaterThanOrEqual(2);
      expect(holdings[0]?.plainText).toMatch(/^I\.\s/u);
      expect(holdings[1]?.plainText).toMatch(/^II\.\s/u);
    });

    test("handles <ol start=N> attribute", () => {
      const html = `<html><body>
        <p style="text-align:center">1 As 1/2025</p>
        <p style="text-align:center">
          <span style="font-weight:bold">ROZSUDEK</span>
        </p>
        <p style="text-align:center">
          <span style="font-weight:bold;letter-spacing:3pt">
            t a k t o :
          </span>
        </p>
        <ol type="I" start="3">
          <li>Třetí výrok.</li>
        </ol>
        <p style="text-align:center">
          <span style="font-weight:bold">Odůvodnění:</span>
        </p>
        <p>[1] Text.</p>
      </body></html>`;

      const input = baseInput(html);
      const { documentAst } = parseNssDecisionHtml(input);

      const holdings = findAllByRole(documentAst.blocks, "holding");
      expect(holdings.length).toBe(1);
      expect(holdings[0]?.plainText).toMatch(/^III\.\s/u);
    });
  });

  test.each([
    ["separate", ""],
    ["joined", "<p>pokračování 2 1 As 23/2012-45</p>"],
    ["joined", "<p>[OBRÁZEK]</p>"],
  ])(
    "unfinished paragraphs stay %s according to page furniture %s",
    (reading, furniture) => {
      const before =
        "Stěžovatel namítá, že výpočet náhrady musí zahrnovat veškeré vynaložené náklady";
      const after = "náklady řízení přitom musí být doloženy.";
      const { documentAst } = parseNssDecisionHtml(
        baseInput(
          `<body>${bold("Odůvodnění:")}<p>${before}</p>${furniture}<p>${after}</p></body>`,
        ),
      );
      const paragraphs = documentAst.blocks.filter(
        (block) => block.type === "paragraph",
      );
      expect(paragraphs.map((block) => block.plainText)).toEqual(
        reading === "joined" ? [`${before} ${after}`] : [before, after],
      );
    },
  );

  test.each([
    ["joined", ""],
    ["joined", "text-indent:0pt;"],
    ["separate", "text-indent:35.4pt;"],
    ["separate", "text-indent:-10pt;"],
  ])("indented paragraph and %s continuation with %s", (reading, indent) => {
    const before =
      "Stěžovatel namítá, že výpočet náhrady musí zahrnovat veškeré vynaložené náklady";
    const after = "náklady řízení přitom musí být doloženy.";
    const { documentAst } = parseNssDecisionHtml(
      baseInput(
        `<body>${bold("Odůvodnění:")}<p style="text-indent:35.4pt;text-align:justify">${before}</p><p style="${indent}text-align:justify">${after}</p></body>`,
      ),
    );
    const paragraphs = documentAst.blocks.filter(
      (block) => block.type === "paragraph",
    );
    expect(paragraphs.map((block) => block.plainText)).toEqual(
      reading === "joined" ? [`${before} ${after}`] : [before, after],
    );
  });

  // The continuation's layout is read as CSS reads its declarations: spacing
  // and case do not matter, the later of two wins, and an indent in a unit
  // the reader cannot measure leaves the paragraph apart.
  test.each([
    ["joined", "text-align: justify"],
    ["joined", "TEXT-INDENT : 0PT ; Text-Align : Justify"],
    ["joined", "text-align: center; text-align: justify"],
    ["separate", "text-indent: 35.4pt; text-align: justify"],
    ["separate", "text-align: justify; text-align: left"],
    ["separate", "text-indent: 1em; text-align: justify"],
  ])("%s continuation styled %p", (reading, style) => {
    const before =
      "Stěžovatel namítá, že výpočet náhrady musí zahrnovat veškeré vynaložené náklady";
    const after = "náklady řízení přitom musí být doloženy.";
    const { documentAst } = parseNssDecisionHtml(
      baseInput(
        `<body>${bold("Odůvodnění:")}<p style="text-indent:35.4pt;text-align:justify">${before}</p><p style="${style}">${after}</p></body>`,
      ),
    );
    const paragraphs = documentAst.blocks.filter(
      (block) => block.type === "paragraph",
    );
    expect(paragraphs.map((block) => block.plainText)).toEqual(
      reading === "joined" ? [`${before} ${after}`] : [before, after],
    );
  });

  describe("unordered list content", () => {
    test.each(["list", "table"])(
      "%s boundaries keep adjacent unfinished reasoning paragraphs apart",
      (kind) => {
        const before =
          "Stěžovatel namítá, že výpočet náhrady musí zahrnovat veškeré vynaložené náklady";
        const item =
          "náklady řízení účelně vynaložené na zastoupení a na opatření všech podkladů";
        const after =
          "následující vyjádření soudu pokračuje samostatným odstavcem.";
        const structural =
          kind === "list"
            ? `<ul><li>${item}</li></ul>`
            : `<table><tr><td>${item}</td><td>Hodnota</td></tr></table>`;
        const expectedItem = kind === "list" ? item : `${item} | Hodnota`;
        const { documentAst } = parseNssDecisionHtml(
          baseInput(
            `<body>${bold("Odůvodnění:")}<p>${before}</p>${structural}<p>${after}</p></body>`,
          ),
        );
        const paragraphs = documentAst.blocks.filter(
          (block) => block.type === "paragraph",
        );
        expect(paragraphs.map((block) => block.plainText)).toEqual([
          before,
          expectedItem,
          after,
        ]);
      },
    );

    /**
     * Aspose renders enumerations in the reasoning (case-file
     * inventories, evidence lists) as <ul type="disc">. The chunk
     * walk matched <ol> but not <ul>, so every bullet was dropped
     * from the AST while remaining in the source.
     */
    const bulletHtml = `<html><body>
      <p style="text-align:center">20 A 12/2016</p>
      <p style="text-align:center">
        <span style="font-weight:bold">ROZSUDEK</span>
      </p>
      <p style="text-align:center">
        <span style="font-weight:bold;letter-spacing:3pt">
          t a k t o :
        </span>
      </p>
      <ol type="I">
        <li>Žaloba se zamítá.</li>
      </ol>
      <p style="text-align:center">
        <span style="font-weight:bold">Odůvodnění:</span>
      </p>
      <p>[1] Součástí správního spisu je následující:</p>
      <ul type="disc">
        <li><span style="font-family:Arial">tiskopis „Oznámení
        přestupku"</span></li>
        <li><span style="font-family:Arial">úřední záznam
        vypracovaný policistou</span></li>
      </ul>
      <p>[2] Krajský soud žalobu zamítl.</p>
    </body></html>`;

    test("keeps <ul> bullet text in the AST", () => {
      const { documentAst, fulltext } = parseNssDecisionHtml(
        baseInput(bulletHtml),
      );

      const text = documentAst.blocks
        .map((block) => block.plainText)
        .join("\n");

      expect(text).toContain("tiskopis");
      expect(text).toContain("Oznámení");
      expect(text).toContain("úřední záznam vypracovaný policistou");
      expect(fulltext).toContain("tiskopis");
    });

    test("does not give <ul> items a Roman numeral prefix", () => {
      const { documentAst } = parseNssDecisionHtml(baseInput(bulletHtml));

      const bullet = documentAst.blocks.find((block) =>
        block.plainText.includes("tiskopis"),
      );

      expect(bullet).toBeDefined();
      expect(bullet?.plainText).not.toMatch(/^[IVX]+\.\s/u);
    });

    test("emits a block-wrapped list item exactly once", () => {
      const wrappedHtml = bulletHtml.replace(
        "<p>[2] Krajský soud žalobu zamítl.</p>",
        `<ul type="disc">
          <li><p>zabalená položka</p></li>
        </ul>
        <ol type="I">
          <li><p>zabalený výrok</p></li>
        </ol>
        <p>[2] Krajský soud žalobu zamítl.</p>`,
      );

      const { documentAst, fulltext } = parseNssDecisionHtml(
        baseInput(wrappedHtml),
      );

      const countIn = (needle: string) =>
        documentAst.blocks.filter((block) => block.plainText.includes(needle))
          .length;

      expect(countIn("zabalená položka")).toBe(1);
      expect(countIn("zabalený výrok")).toBe(1);
      expect(fulltext.split("zabalená položka").length - 1).toBe(1);
    });

    test("emits each bullet exactly once when a list is nested", () => {
      const nestedHtml = bulletHtml.replace(
        "<p>[2] Krajský soud žalobu zamítl.</p>",
        `<ul type="disc">
          <li>vnější položka
            <ul type="circle">
              <li>vnitřní položka</li>
            </ul>
          </li>
        </ul>
        <p>[2] Krajský soud žalobu zamítl.</p>`,
      );

      const { documentAst } = parseNssDecisionHtml(baseInput(nestedHtml));

      const occurrences = documentAst.blocks.filter((block) =>
        block.plainText.includes("vnitřní položka"),
      ).length;

      expect(occurrences).toBe(1);
    });
  });

  describe("section headings in Odůvodnění", () => {
    test("centred italic lettered titles introduce numbered prose", () => {
      const { documentAst } = parseNssDecisionHtml(
        baseInput(`<html><body>
        <p>Odůvodnění:</p>
        ${bold("I. Podání")}
        <p style="text-align:center"><span style="font-style:italic">a)</span> <em>Návrh účastníka</em></p>
        <p>[1] Soud obdržel návrh.</p>
        <p style="text-align:center"><i>b) Vyjádření</i></p>
        <p>[2] Soud obdržel vyjádření.</p>
      </body></html>`),
      );
      const subheadings = documentAst.blocks.flatMap((block) =>
        block.type === "heading" && block.level === 4 ? [block] : [],
      );
      expect(subheadings.map(({ plainText }) => plainText)).toEqual([
        "a) Návrh účastníka",
        "b) Vyjádření",
      ]);
      expect(subheadings.at(0)?.inlines).toContainEqual({
        type: "italic",
        children: [{ type: "text", text: "Návrh účastníka" }],
      });
    });

    test.each([
      [
        "left-aligned emphasis",
        "<p><i>a) Posouzení věci</i></p>",
        "[1] Soud rozhodl.",
      ],
      [
        "plain centred text",
        '<p style="text-align:center">a) Posouzení věci</p>',
        "[1] Soud rozhodl.",
      ],
      [
        "partly italic prose",
        '<p style="text-align:center"><i>a)</i> Posouzení věci</p>',
        "[1] Soud rozhodl.",
      ],
      [
        "a sentence",
        '<p style="text-align:center"><i>a) Soud rozhodl.</i></p>',
        "[1] Soud rozhodl.",
      ],
      [
        "text without numbered prose",
        '<p style="text-align:center"><i>a) Posouzení věci</i></p>',
        "Soud rozhodl.",
      ],
      [
        "a list item",
        '<ol type="a"><li style="text-align:center"><i>a) Posouzení věci</i></li></ol>',
        "[1] Soud rozhodl.",
      ],
    ])("keeps %s out of the subsection outline", (_, markup, following) => {
      const { documentAst } = parseNssDecisionHtml(
        baseInput(`<html><body>
        <p>Odůvodnění:</p>${bold("I. Podání")}${markup}<p>${following}</p>
      </body></html>`),
      );
      expect(
        documentAst.blocks.some(
          (block) => block.type === "heading" && block.level === 4,
        ),
      ).toBe(false);
    });

    test("detects Roman numeral section headings", () => {
      const html = `<html><body>
        <p style="text-align:center">1 As 1/2025</p>
        <p style="text-align:center">
          <span style="font-weight:bold">ROZSUDEK</span>
        </p>
        <p style="text-align:center">
          <span style="font-weight:bold">Odůvodnění:</span>
        </p>
        <p style="text-align:center">
          <span style="font-weight:bold">
            III. Posouzení Nejvyšším správním soudem
          </span>
        </p>
        <p>[1] Text odůvodnění.</p>
      </body></html>`;

      const input = baseInput(html);
      const { documentAst } = parseNssDecisionHtml(input);

      const h3s = documentAst.blocks.filter(
        (b) => b.type === "heading" && "level" in b && b.level === 3,
      );
      expect(h3s.length).toBeGreaterThan(0);
      expect(h3s[0]?.plainText).toContain("Posouzení");
    });
  });

  describe("closing and signature", () => {
    test("classifies V Brně dne as closing", () => {
      const input = baseInput(nssUnitDecisionHtml);
      const { documentAst } = parseNssDecisionHtml(input);

      const closing = findByRole(documentAst.blocks, "closing");
      expect(closing).toBeDefined();
      expect(closing?.plainText).toContain("V Brně dne");
    });

    test("classifies předseda senátu as signature", () => {
      const input = baseInput(nssUnitDecisionHtml);
      const { documentAst } = parseNssDecisionHtml(input);

      const sigs = findAllByRole(documentAst.blocks, "signature");
      expect(sigs.length).toBeGreaterThan(0);
      const predseda = sigs.find((s) =>
        s.plainText.includes("předseda senátu"),
      );
      expect(predseda).toBeDefined();
    });
  });

  describe("bold formatting", () => {
    test("preserves bold spans in inlines", () => {
      const input = baseInput(nssUnitDecisionHtml);
      const { documentAst } = parseNssDecisionHtml(input);

      // The ruling items contain bold "zamítá"
      const holdings = findAllByRole(documentAst.blocks, "holding");
      expect(holdings.length).toBeGreaterThan(0);

      // Check that bold inlines exist somewhere
      const hasBold = holdings.some(
        (h) =>
          hasBlockInlines(h) &&
          h.inlines.some(
            (i) =>
              i.type === "bold" ||
              ("children" in i && i.children.some((c) => c.type === "bold")),
          ),
      );
      expect(hasBold).toBe(true);
    });
  });

  describe("metadata", () => {
    test("populates DocumentAst metadata correctly", () => {
      const input = baseInput(nssUnitDecisionHtml);
      const { documentAst } = parseNssDecisionHtml(input);

      expect(documentAst.version).toBe(1);
      expect(documentAst.source.system).toBe("nssoud.cz");
      expect(documentAst.metadata.caseNumber).toBe("2 As 123/2025");
      expect(documentAst.metadata.ecli).toBe(
        "ECLI:CZ:NSS:2025:2.AS.123.2025.1",
      );
      expect(documentAst.metadata.court).toBe("Nejvyšší správní soud");
    });
  });

  describe("edge cases", () => {
    test("handles decision with no ruling items", () => {
      const html = `<html><body>
        <p style="text-align:center">1 As 1/2025</p>
        <p style="text-align:center">
          <span style="font-weight:bold">USNESENÍ</span>
        </p>
        <p style="text-align:center">
          <span style="font-weight:bold">Odůvodnění:</span>
        </p>
        <p>[1] Soud přezkoumal.</p>
        <p>V Brně dne 1. ledna 2025</p>
      </body></html>`;

      const input = baseInput(html);
      const { documentAst } = parseNssDecisionHtml(input);

      const holdings = findAllByRole(documentAst.blocks, "holding");
      expect(holdings.length).toBe(0);
      expect(documentAst.blocks.length).toBeGreaterThan(0);
    });

    test("handles spaced Odůvodnění variant", () => {
      const html = `<html><body>
        <p style="text-align:center">1 As 1/2025</p>
        <p style="text-align:center">
          <span style="font-weight:bold">ROZSUDEK</span>
        </p>
        <p style="text-align:center">
          <span style="font-weight:bold;letter-spacing:3pt">
            O d ů v o d n ě n í :
          </span>
        </p>
        <p>[1] Text.</p>
      </body></html>`;

      const input = baseInput(html);
      const { documentAst } = parseNssDecisionHtml(input);

      const headings = findAllByType(documentAst.blocks, "heading");
      const oduv = headings.find((h) => h.plainText === "Odůvodnění:");
      expect(oduv).toBeDefined();
    });

    test("Aspose spacer spans are skipped", () => {
      const html = `<html><body>
        <p style="text-align:center">1 As 1/2025</p>
        <p style="text-align:center">
          <span style="font-weight:bold">ROZSUDEK</span>
        </p>
        <p style="text-align:center">
          <span style="font-weight:bold">Odůvodnění:</span>
        </p>
        <p>
          <span style="-aw-import:ignore">   </span>
          <span>Skutečný text paragrafu.</span>
        </p>
      </body></html>`;

      const input = baseInput(html);
      const { documentAst } = parseNssDecisionHtml(input);

      const para = documentAst.blocks.find(
        (b) => b.type === "paragraph" && b.plainText.includes("Skutečný text"),
      );
      expect(para).toBeDefined();
      // The spacer span text should not appear
      expect(para?.plainText).not.toMatch(/^\s{3}/u);
    });

    test("preserves words inside Aspose spacer spans (old exports)", () => {
      const html = `<html><body>
        <p style="text-align:center">5 Azs 250/2004</p>
        <p style="text-align:center">
          <span style="font-weight:bold">ROZSUDEK</span>
        </p>
        <p style="text-align:center">
          <span style="font-weight:bold">Odůvodnění:</span>
        </p>
        <p>
          <span style="-aw-import:spaces">písemnou smlouvu</span>
          <span> opatřenou podpisy obou stran.</span>
        </p>
        <p>
          <span>Žalobce předložil </span>
          <span style="display:inline-block; width:36pt">důkaz</span>
          <span> o doručení.</span>
        </p>
      </body></html>`;

      const input = baseInput(html, { caseNumber: "5 Azs 250/2004" });
      const { fulltext } = parseNssDecisionHtml(input);

      // Words inside -aw-import:spaces must be preserved
      expect(fulltext).toContain("písemnou smlouvu");
      // Words inside display:inline-block must be preserved
      expect(fulltext).toContain("důkaz");
    });

    test("handles ČESKÁ REPUBLIKA skip", () => {
      const html = `<html><body>
        <p style="text-align:center">ČESKÁ REPUBLIKA</p>
        <p style="text-align:center">1 As 1/2025</p>
        <p style="text-align:center">
          <span style="font-weight:bold">ROZSUDEK</span>
        </p>
        <p style="text-align:center">
          <span style="font-weight:bold">Odůvodnění:</span>
        </p>
        <p>[1] Text.</p>
      </body></html>`;

      const input = baseInput(html);
      const { documentAst } = parseNssDecisionHtml(input);

      const texts = documentAst.blocks.map((b) => b.plainText);
      expect(texts).not.toContain("ČESKÁ REPUBLIKA");
    });
  });

  describe("Aspose document structure", () => {
    test("keeps an unnumbered ruling readable and preserves linked footnotes", () => {
      const html = `<html><body>
        <p style="text-align:center">
          <span style="font-weight:bold">ROZSUDEK</span>
        </p>
        <p style="text-align:center">
          <span style="font-weight:bold">J M É N E M&nbsp;&nbsp;&nbsp;&nbsp;R E P U B L I K Y</span>
        </p>
        <p style="text-align:center">
          <span style="font-weight:bold">t a k t o :</span>
        </p>
        <p>
          Usnesení soudu
          <span style="font-weight:bold">s</span>
          <span style="font-weight:bold">&nbsp;</span>
          <span style="font-weight:bold">e</span>
          <span style="font-weight:bold">&nbsp;&nbsp;&nbsp;&nbsp;</span>
          <span style="font-weight:bold">z</span>
          <span style="font-weight:bold">&nbsp;</span>
          <span style="font-weight:bold">r</span>
          <span style="font-weight:bold">&nbsp;</span>
          <span style="font-weight:bold">u</span>
          <span style="font-weight:bold">&nbsp;</span>
          <span style="font-weight:bold">š</span>
          <span style="font-weight:bold">&nbsp;</span>
          <span style="font-weight:bold">u</span>
          <span style="font-weight:bold">&nbsp;</span>
          <span style="font-weight:bold">j</span>
          <span style="font-weight:bold">&nbsp;</span>
          <span style="font-weight:bold">e</span>.
        </p>
        <p style="text-align:center">
          <span style="font-weight:bold">Odůvodnění:</span>
        </p>
        <p>
          Historický text<a id="_ftnref1" href="#_ftn1">[1]</a> pokračuje.
        </p>
        <hr style="-aw-footnote-type:0" />
        <div id="_ftn1" style="-aw-footnote-isauto:1">
          <p>
            <a href="#_ftnref1">[1]</a>
            <span style="font-style:italic">Poznámka pod čarou.</span>
          </p>
        </div>
      </body></html>`;

      const { documentAst } = parseNssDecisionHtml(
        baseInput(html, { caseNumber: "4 As 3/2008" }),
      );
      const holding = documentAst.blocks.find(
        (block): block is Extract<Block, { type: "paragraph" }> =>
          block.type === "paragraph" && block.role === "holding",
      );
      const republicTitle = documentAst.blocks.find(
        (block) => block.plainText === "JMÉNEM REPUBLIKY",
      );
      const reference = documentAst.blocks.find((block) =>
        block.plainText.includes("Historický text"),
      );
      const footnote = documentAst.blocks.find(
        (block) =>
          block.type === "paragraph" && block.note?.type === "footnote",
      );

      expect(republicTitle).toMatchObject({
        type: "paragraph",
        role: "opening-formula",
      });
      expect(holding?.plainText).toContain("se zrušuje");
      expect(holding?.inlines).toContainEqual({
        type: "bold",
        children: [{ type: "text", text: "se zrušuje" }],
      });
      expect(
        reference?.type === "paragraph" ? reference.inlines : [],
      ).toContainEqual({
        type: "link",
        href: "#_ftn1",
        children: [{ type: "text", text: "[1]" }],
      });
      expect(footnote).toMatchObject({
        anchorId: "_ftn1",
        note: { type: "footnote", label: "1" },
        plainText: "[1] Poznámka pod čarou.",
      });
    });

    test("keeps inline takto prose and marks its ordered ruling as a holding", () => {
      const html = `<html><body>
        <p>Soud rozhodl takto:</p>
        <ol type="I"><li>Kasační stížnost se zamítá.</li></ol>
        <p>Odůvodnění:</p>
      </body></html>`;

      const { documentAst } = parseNssDecisionHtml(baseInput(html));
      const inlineIntro = documentAst.blocks.find(
        (block) => block.plainText === "Soud rozhodl takto:",
      );
      const holding = documentAst.blocks.find(
        (block) => block.type === "paragraph" && block.role === "holding",
      );

      expect(documentAst.blocks.map((block) => block.plainText)).toContain(
        "Soud rozhodl takto:",
      );
      expect(inlineIntro).toMatchObject({ type: "paragraph" });
      expect(holding).toMatchObject({
        plainText: "I. Kasační stížnost se zamítá.",
      });
    });

    test("does not reopen holdings for takto text quoted in reasoning", () => {
      const html = `<html><body>
        <p>Soud rozhodl takto:</p>
        <p>Kasační stížnost se zamítá.</p>
        <p>Odůvodnění:</p>
        <p>Napadený soud rozhodl takto:</p>
        <p>[1] Citované rozhodnutí soud přezkoumal.</p>
        <p>Další část odůvodnění.</p>
      </body></html>`;

      const { documentAst } = parseNssDecisionHtml(baseInput(html));
      const holdings = findAllByRole(documentAst.blocks, "holding");

      expect(holdings.map((holding) => holding.plainText)).toEqual([
        "Kasační stížnost se zamítá.",
      ]);
      expect(documentAst.blocks.map((block) => block.plainText)).toContain(
        "Napadený soud rozhodl takto:",
      );
      expect(documentAst.blocks.map((block) => block.plainText)).toContain(
        "Citované rozhodnutí soud přezkoumal.",
      );
    });

    test("uses a numbered paragraph to end a holding with no separator", () => {
      const html = `<html><body>
        <p>Soud rozhodl takto:</p>
        <p>Kasační stížnost se zamítá.</p>
        <p>[1] Soud přezkoumal napadené rozhodnutí.</p>
        <p>Další část odůvodnění.</p>
      </body></html>`;

      const { documentAst } = parseNssDecisionHtml(baseInput(html));
      const holdings = findAllByRole(documentAst.blocks, "holding");

      expect(holdings.map((holding) => holding.plainText)).toEqual([
        "Kasační stížnost se zamítá.",
      ]);
      expect(documentAst.blocks.map((block) => block.plainText)).toContain(
        "Soud přezkoumal napadené rozhodnutí.",
      );
      expect(documentAst.blocks.map((block) => block.plainText)).toContain(
        "Další část odůvodnění.",
      );
    });

    test("groups the paragraphs of one publisher footnote under its container id", () => {
      const html = `<html><body>
        <p>Text<a href="#_ftn1">[1]</a>.</p>
        <div id="_ftn1">
          <p><a href="#_ftnref1">[1]</a> První odstavec.</p>
          <p>Druhý odstavec.</p>
        </div>
        <div id="_ftn2">
          <p><a href="#_ftnref2">[2]</a> Jiná poznámka.</p>
        </div>
      </body></html>`;

      const { documentAst } = parseNssDecisionHtml(baseInput(html));
      const notes = documentAst.blocks.flatMap((block) =>
        block.type === "paragraph" && block.note?.type === "footnote"
          ? [block.note]
          : [],
      );

      expect(notes).toEqual([
        { type: "footnote", label: "1", noteId: "_ftn1" },
        { type: "footnote", label: "1", noteId: "_ftn1" },
        { type: "footnote", label: "2", noteId: "_ftn2" },
      ]);
    });

    test("gives every paragraph in one publisher footnote a unique anchor", () => {
      const html = `<html><body>
        <p>Text<a href="#_ftn1">[1]</a>.</p>
        <div id="_ftn1">
          <p><a href="#_ftnref1">[1]</a> První odstavec.</p>
          <p>Druhý odstavec.</p>
        </div>
      </body></html>`;

      const { documentAst } = parseNssDecisionHtml(baseInput(html));
      const footnotes = documentAst.blocks.filter(
        (block): block is Extract<Block, { type: "paragraph" }> =>
          block.type === "paragraph" && block.note?.type === "footnote",
      );

      expect(footnotes.map((footnote) => footnote.anchorId)).toEqual([
        "_ftn1",
        "_ftn1-2",
      ]);
      expect(new Set(footnotes.map((footnote) => footnote.anchorId)).size).toBe(
        footnotes.length,
      );
    });
  });

  // ── Letter-spaced emphasis ──────────────────────────────

  describe("letter-spaced emphasis", () => {
    const rulingOf = (verdictHtml: string): string => {
      const html = `<html><body><p style="text-align:center">10 A 46/2015 - 66</p>${bold("ROZSUDEK")}${bold("JMÉNEM REPUBLIKY")}<p>Krajský soud v Českých Budějovicích rozhodl v senátě ve věci žalobce proti žalovanému o žalobě proti rozhodnutí žalovaného ze dne 1. 1. 2015,</p><p style="text-align:center"><span style="font-weight:bold;letter-spacing:3pt">t a k t o :</span></p>${verdictHtml}${bold("Odůvodnění:")}<p>[1] Krajský soud přezkoumal napadené rozhodnutí.</p></body></html>`;

      const { documentAst } = parseNssDecisionHtml(
        baseInput(html, { caseNumber: "10 A 46/2015" }),
      );
      // The verdict is whatever follows the "takto:" separator, so the
      // locator stays independent of the sentence under test.
      const taktoIndex = documentAst.blocks.findIndex(
        (block) => block.plainText === "takto:",
      );
      return documentAst.blocks.at(taktoIndex + 1)?.plainText ?? "";
    };

    // The reported defect: KSČB 10 A 46/2015 - 66 rendered
    // "Žaloba sez amítá." because the word gap between two emphasized
    // runs was an Aspose spacer span, which the walker dropped. With the
    // gap gone the run stopped looking letter-spaced, and the fallback
    // collapse re-cut the word boundaries one letter off.
    test("collapses a verdict whose word gaps are Aspose spacer spans", () => {
      const spacer = `<span style="font-weight:bold; -aw-import:spaces">&nbsp;&nbsp;&nbsp;</span>`;
      const verdict = `<p><span style="font-weight:bold">Ž a l o b a</span>${spacer}<span style="font-weight:bold">s e</span>${spacer}<span style="font-weight:bold">z a m í t á .</span></p>`;

      expect(rulingOf(verdict)).toBe("Žaloba se zamítá.");
    });

    test.each([
      [
        "-aw-import:spaces",
        `<span style="font-weight:bold; -aw-import:spaces">&nbsp;&nbsp;&nbsp;</span>`,
      ],
      [
        "-aw-import:ignore",
        `<span style="font-weight:bold; -aw-import:ignore">   </span>`,
      ],
      [
        "display:inline-block",
        `<span style="font-weight:bold; display:inline-block; width:12pt">&nbsp;</span>`,
      ],
      [
        "empty inline-block",
        `<span style="font-weight:bold; display:inline-block; width:12pt"></span>`,
      ],
    ])("treats a %s spacer span as a word boundary", (_style, spacer) => {
      const verdict = `<p><span style="font-weight:bold">Ž a l o b a</span>${spacer}<span style="font-weight:bold">s e</span>${spacer}<span style="font-weight:bold">z a m í t á .</span></p>`;

      expect(rulingOf(verdict)).toBe("Žaloba se zamítá.");
    });

    test("collapses per-letter wrappers separated by a spacer span", () => {
      const verdict = `<p>${perLetterWrappers("Žaloba se zamítá", () => `<span style="font-weight:bold; -aw-import:spaces">&nbsp;&nbsp;</span>`)}<span style="font-weight:bold">.</span></p>`;

      expect(rulingOf(verdict)).toBe("Žaloba se zamítá.");
    });

    // A word gap split across two adjacent inlines: the spacer span
    // lands beside the ordinary letter separator rather than replacing
    // it, so neither node carries the whole boundary on its own.
    test("collapses a word gap split across adjacent inlines", () => {
      const gap = `<span style="font-weight:bold; -aw-import:spaces">&nbsp;</span><span style="font-weight:bold">&nbsp;</span>`;
      const verdict = `<p>${perLetterWrappers("Žaloba se zamítá", () => gap)}<span style="font-weight:bold">.</span></p>`;

      expect(rulingOf(verdict)).toBe("Žaloba se zamítá.");
    });

    // Indentation between two wrappers is source formatting: HTML
    // collapses it, so it must not widen a letter separator into a word
    // boundary.
    test("ignores pretty-printer indentation between wrappers", () => {
      const verdict = `<p>\n  ${perLetterWrappers("Žaloba se zamítá", () => `<span style="font-weight:bold">&nbsp;&nbsp;&nbsp;&nbsp;</span>`).replaceAll("</span><span", "</span>\n  <span")}.\n</p>`;

      expect(rulingOf(verdict)).toBe("Žaloba se zamítá.");
    });

    // Round trip: letter-space a sentence with every gap width the
    // publisher emits, in every markup shape, and require the original
    // sentence back verbatim. The parser may join the letter-spacing and
    // nothing else — the reader never rewrites court text.
    describe("round trip", () => {
      const sentences = [
        "Žaloba se zamítá.",
        "Kasační stížnost se zamítá.",
        "Rozsudek krajského soudu se zrušuje.",
        "Věc se vrací žalovanému k dalšímu řízení.",
        "Žádný z účastníků nemá právo na náhradu nákladů řízení.",
      ] as const;

      const gaps = {
        "two spaces": "  ",
        "three spaces": "   ",
        "two non-breaking spaces": "\u00a0\u00a0",
        "four non-breaking spaces": "\u00a0\u00a0\u00a0\u00a0",
        "mixed space and non-breaking space": " \u00a0",
      } as const;

      for (const sentence of sentences) {
        for (const [gapName, gap] of Object.entries(gaps)) {
          test(`one wrapper, ${gapName}: ${sentence}`, () => {
            const verdict = `<p><span style="font-weight:bold;letter-spacing:3pt">${letterSpace(sentence, gap)}</span></p>`;

            expect(rulingOf(verdict)).toBe(sentence);
          });
        }

        test(`spacer-span gaps: ${sentence}`, () => {
          const spacer = `<span style="font-weight:bold; -aw-import:spaces">&nbsp;&nbsp;&nbsp;</span>`;
          const { body, punctuation } = splitTrailingPunctuation(sentence);
          const verdict = `<p>${body
            .split(" ")
            .map(
              (word) =>
                `<span style="font-weight:bold">${word.split("").join(" ")}</span>`,
            )
            .join(
              spacer,
            )}<span style="font-weight:bold"> ${punctuation}</span></p>`;

          expect(rulingOf(verdict)).toBe(sentence);
        });

        test(`per-letter wrappers: ${sentence}`, () => {
          const { body, punctuation } = splitTrailingPunctuation(sentence);
          const verdict = `<p>${perLetterWrappers(
            body,
            () =>
              `<span style="font-weight:bold; -aw-import:spaces">&nbsp;&nbsp;</span>`,
          )}<span style="font-weight:bold">${punctuation}</span></p>`;

          expect(rulingOf(verdict)).toBe(sentence);
        });
      }
    });
  });

  // ── Content retention ───────────────────────────────────

  describe("content retention", () => {
    test("fulltext contains meaningful content from all sections", () => {
      const input = baseInput(nssUnitDecisionHtml);
      const { fulltext } = parseNssDecisionHtml(input);

      // Ruling
      expect(fulltext).toContain("zamítá");
      expect(fulltext).toContain("náhradu nákladů");

      // Reasoning
      expect(fulltext).toContain("stěžovatel");
      expect(fulltext).toContain("Krajský soud");
      expect(fulltext).toContain("114/1992 Sb.");

      // Poučení
      expect(fulltext).toContain("opravné prostředky");
    });
  });
});

test("keeps every mixed body and list text once in source order", () => {
  const markers = [
    "bodyStart",
    "headingOne",
    "quoteText",
    "divStart",
    "paragraphText",
    "divEnd",
    "listStart",
    "itemText",
    "listEnd",
    "cellText",
    "bodyEnd",
  ];
  const { fulltext } = parseNssDecisionHtml(
    baseInput(
      `<body>bodyStart<h1>headingOne</h1><blockquote>quoteText</blockquote><div>divStart<p>paragraphText</p>divEnd</div><ul>listStart<li>itemText</li>listEnd</ul><table><tr><td><p>cellText</p></td></tr></table>bodyEnd</body>`,
    ),
  );
  let previous = -1;
  for (const marker of markers) {
    expect(fulltext.split(marker)).toHaveLength(2);
    const position = fulltext.indexOf(marker);
    expect(position).toBeGreaterThan(previous);
    previous = position;
  }
});

test("preserves inline spacing around unknown wrappers and every heading", () => {
  const { fulltext } = parseNssDecisionHtml(
    baseInput(
      `<body>Before <span>inline</span> after<unknown>Loose <i>formatted</i> text<p>Child paragraph</p>Tail text</unknown>${[1, 2, 3, 4, 5, 6].map((level) => `<h${level}>Heading ${level}</h${level}>`).join("")}</body>`,
    ),
  );
  for (const text of [
    "Before inline after",
    "Loose formatted text",
    "Child paragraph",
    "Tail text",
    ...[1, 2, 3, 4, 5, 6].map((level) => `Heading ${level}`),
  ]) {
    expect(fulltext.split(text)).toHaveLength(2);
  }
});

describe("layout read from inline style", () => {
  type SectionStyles = { centred: string; weight: string };

  // A section set as a list item, and one the court renumbered by hand as a
  // centred paragraph whose bold run prints its own numeral.
  const withSections = ({ centred, weight }: SectionStyles): string =>
    nssUnitDecisionHtml.replace(
      "<p>[2] Krajský soud",
      () =>
        `<ol><li style="${centred};${weight}">Vymezení věci</li></ol><p style="${centred}"><span style="${weight}">2. Posouzení věci</span></p><p>[2] Krajský soud`,
    );

  const sectionTypes = (styles: SectionStyles) =>
    parseNssDecisionHtml(baseInput(withSections(styles)))
      .documentAst.blocks.filter((block) =>
        /Vymezení věci|Posouzení věci/u.test(block.plainText),
      )
      .map((block) => [block.type, block.plainText]);

  // Declarations are read as CSS reads them, whatever their spacing, case or
  // order: a centred bold numbered line is a section heading however the
  // court's editor wrote its style.
  test.each([
    { centred: "text-align:center", weight: "font-weight:bold" },
    { centred: "text-align: center", weight: "font-weight: bold" },
    { centred: "TEXT-ALIGN : Center ", weight: " Font-Weight : 700 " },
    {
      centred: "text-align: left; text-align: center",
      weight: "font-weight: normal; font-weight: bold",
    },
    {
      centred: "text-align: center !important; text-align: left",
      weight: "font-weight: bold !important; font-weight: normal",
    },
  ])("reads section headings from style %p", (styles) => {
    expect(sectionTypes(styles)).toEqual([
      ["heading", "1. Vymezení věci"],
      ["heading", "2. Posouzení věci"],
    ]);
  });

  test("a later declaration that is not centred wins over an earlier one", () => {
    expect(
      sectionTypes({
        centred: "text-align: center; text-align: left",
        weight: "font-weight: bold",
      }).map(([type]) => type),
    ).toEqual(["paragraph", "paragraph"]);
  });

  // A paragraph can carry its weight itself rather than through a span; a
  // span inside it that sets the text back to normal undoes it.
  const ownWeightSection = (paragraph: string) =>
    parseNssDecisionHtml(
      baseInput(
        nssUnitDecisionHtml.replace(
          "<p>[2] Krajský soud",
          () => `${paragraph}<p>[2] Krajský soud`,
        ),
      ),
    )
      .documentAst.blocks.filter((block) =>
        block.plainText.includes("Posouzení věci"),
      )
      .map((block) => [block.type, block.plainText]);

  test.each([
    `<p style="text-align:center;font-weight:bold">2. Posouzení věci</p>`,
    `<p style="text-align: center; font-weight: bold">2. Posouzení věci</p>`,
  ])("a paragraph bold by its own style is a section heading: %s", (html) => {
    expect(ownWeightSection(html)).toEqual([["heading", "2. Posouzení věci"]]);
  });

  test("a bold paragraph whose text a span sets back to normal is not a heading", () => {
    expect(
      ownWeightSection(
        `<p style="text-align: center; font-weight: bold"><span style="font-weight: normal">2. Posouzení věci</span></p>`,
      ).map(([type]) => type),
    ).toEqual(["paragraph"]);
  });

  // Weight is inherited: text inside a normal span is normal, however bold
  // the span around it.
  test.each([
    [
      `<p style="text-align:center"><span style="font-weight:bold">2. <span style="font-weight:normal">Posouzení věci</span></span></p>`,
      "paragraph",
    ],
    [
      `<p style="text-align:center"><span style="font-weight:bold">2. Posouzení <span style="font-weight:normal">věci</span></span></p>`,
      "heading",
    ],
    [
      `<p style="text-align:center"><span style="font-weight:normal"><span style="font-weight:bold">2. Posouzení věci</span></span></p>`,
      "heading",
    ],
  ])("reads each text's inherited weight: %s", (html, type) => {
    expect(ownWeightSection(html).map(([blockType]) => blockType)).toEqual([
      type,
    ]);
  });

  // A block with no visible character is no block, so it is never a bold
  // heading; a bold run of spaces beside normal text is not bold text.
  test.each([
    `<p style="text-align:center;font-weight:bold"> </p>`,
    `<p style="text-align:center;font-weight:bold">&nbsp;&nbsp;</p>`,
    `<p style="text-align:center"><span style="font-weight:bold">&nbsp;</span></p>`,
  ])("a centred bold block of spaces adds no block: %s", (html) => {
    const withBlank = parseNssDecisionHtml(
      baseInput(
        nssUnitDecisionHtml.replace(
          "<p>[2] Krajský soud",
          () => `${html}<p>[2] Krajský soud`,
        ),
      ),
    ).documentAst.blocks;
    const without = parseNssDecisionHtml(baseInput(nssUnitDecisionHtml))
      .documentAst.blocks;
    expect(withBlank.map((block) => [block.type, block.plainText])).toEqual(
      without.map((block) => [block.type, block.plainText]),
    );
  });

  test.each([
    [
      `<p style="text-align:center"><strong>2. Posouzení věci</strong></p>`,
      "heading",
    ],
    [`<p style="text-align:center"><b>2. Posouzení věci</b></p>`, "heading"],
    [
      `<p style="text-align:center;font-weight:normal;font-weight:1200">2. Posouzení věci</p>`,
      "paragraph",
    ],
    [
      `<p style="text-align:center">2. Posouzení věci<span style="font-weight:bold">${"\u00ad".repeat(20)}</span></p>`,
      "paragraph",
    ],
  ])("reads bold the way it prints: %s", (html, type) => {
    expect(ownWeightSection(html).map(([blockType]) => blockType)).toEqual([
      type,
    ]);
  });

  test("a bold list item whose text a span sets back to normal is not a heading", () => {
    const blocks = parseNssDecisionHtml(
      baseInput(
        nssUnitDecisionHtml.replace(
          "<p>[2] Krajský soud",
          () =>
            `<ol><li style="text-align:center;font-weight:bold"><span style="font-weight:normal">Vymezení věci</span></li></ol><p>[2] Krajský soud`,
        ),
      ),
    ).documentAst.blocks.filter((block) =>
      block.plainText.includes("Vymezení věci"),
    );
    expect(blocks.map((block) => block.type)).toEqual(["paragraph"]);
  });

  test("bold spaces beside normal text do not make it bold", () => {
    expect(
      ownWeightSection(
        `<p style="text-align:center"><span style="font-weight:bold">&nbsp;&nbsp;&nbsp;</span>2. Posouzení věci</p>`,
      ).map(([type]) => type),
    ).toEqual(["paragraph"]);
  });
});

describe("table caption retention", () => {
  test("keeps caption text once before its row in source order", () => {
    const { documentAst } = parseNssDecisionHtml(
      baseInput(
        `<html><body><p>Before.</p><table><caption><b>Source caption</b> tail.</caption><tr><td>Row value.</td></tr></table><p>After.</p></body></html>`,
      ),
    );
    expect(documentAst.blocks.map((block) => block.plainText)).toEqual([
      "Before.",
      "Source caption tail.",
      "Row value.",
      "After.",
    ]);
  });

  test("keeps a caption even when its table has no rows", () => {
    const { documentAst } = parseNssDecisionHtml(
      baseInput(`<table><caption>Caption without rows.</caption></table>`),
    );
    expect(documentAst.blocks.map((block) => block.plainText)).toEqual([
      "Caption without rows.",
    ]);
  });
});

test("retains nested table text once and excludes non-content cell tags", () => {
  const parsed = parseNssDecisionHtml(
    baseInput(
      "<table><tr><td>Outer<table><tr><td>qzmarkerInner<script>scriptqzexcluded</script><style>styleqzexcluded</style></td></tr></table></td></tr></table>",
    ),
  );
  expect(parsed.fulltext.split("qzmarkerInner").length - 1).toBe(1);
  expect(parsed.fulltext).not.toContain("scriptqzexcluded");
  expect(parsed.fulltext).not.toContain("styleqzexcluded");
});

for (const tag of ["script", "style"]) {
  test(`ignores ${tag} text when measuring bold instruction headings`, () => {
    const clean = `<html><body><p>Odůvodnění:</p>
      <p><span style="font-weight:bold">Poučení:</span> Proti tomuto rozhodnutí nejsou opravné prostředky přípustné.</p>
    </body></html>`;
    const injected = clean.replace(
      "Poučení:</span>",
      () => `Poučení:<${tag}>${"qzHidden".repeat(20)}</${tag}></span>`,
    );
    expect(injected).not.toBe(clean);
    expect(parseNssDecisionHtml(baseInput(injected))).toEqual(
      parseNssDecisionHtml(baseInput(clean)),
    );
  });
}

test("a closing inside a closed quotation cannot arm a separate opinion", () => {
  const { documentAst } = parseNssDecisionHtml(
    baseInput(`<html><body>
    <p>Odůvodnění:</p>
    <p>[1] Soud cituje rozhodnutí: „Citace začíná.</p>
    <p>V Brně dne 1. ledna 2025</p>
    <p>Odlišné stanovisko soudce Jana Nováka</p>
    <p>Citace končí.“</p>
    <p>[2] Soud pokračuje v odůvodnění.</p>
  </body></html>`),
  );
  expect(
    documentAst.blocks.filter(
      (block) =>
        "role" in block &&
        (block.role === "dissent" || block.role === "closing"),
    ),
  ).toEqual([]);
  expect(
    documentAst.blocks.some(
      (block) =>
        block.plainText === "Odlišné stanovisko soudce Jana Nováka" &&
        block.type === "paragraph",
    ),
  ).toBe(true);
});

test("a header-shaped prefix remains prose without a layout boundary", () => {
  const text = "Pokračování 2 1 As 23/2012-45 soud uvedl v citovaném podání.";
  const { documentAst } = parseNssDecisionHtml(
    baseInput(`<html><body><p>Odůvodnění:</p><p>${text}</p></body></html>`),
  );
  expect(documentAst.blocks.map((block) => block.plainText)).toContain(text);
});

test("a copied reasoning heading cannot reset the quotation surrounding a closing", () => {
  const { documentAst } = parseNssDecisionHtml(
    baseInput(`<html><body>
    <p>Odůvodnění:</p><p>[1] Soud cituje: „Začátek citace.</p>
    <p>Odůvodnění:</p><p>V Brně dne 1. ledna 2025</p>
    <p>Odlišné stanovisko soudce Jana Nováka</p><p>Konec citace.“</p>
    <p>[2] Soud pokračuje v odůvodnění.</p>
  </body></html>`),
  );
  expect(
    documentAst.blocks.filter(
      (block) =>
        "role" in block &&
        (block.role === "dissent" || block.role === "closing"),
    ),
  ).toEqual([]);
  expect(
    documentAst.blocks.filter(
      (block) => block.type === "heading" && block.plainText === "Odůvodnění:",
    ),
  ).toHaveLength(1);
});

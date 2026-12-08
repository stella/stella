import { describe, expect, test } from "bun:test";

import { parseRegionalDecision as uncheckedParseRegionalDecision } from "@stll/case-law-parsers/cz-regional";
import type { ParseRegionalInput } from "@stll/case-law-parsers/cz-regional";
import { guardParser } from "@stll/case-law-parsers/parser-reader-guard";
import type { Block, ParagraphBlock } from "@stll/legal-ast/document-ast";

import { PROCESSED_FIELD_EVIDENCE_READERS } from "@/api/tests/helpers/processed-field-evidence";

const parseRegionalDecision = guardParser(uncheckedParseRegionalDecision);

// ── Helpers ─────────────────────────────────────────────────

const makeStyle = (
  localId: number,
  overrides?: { bold?: boolean; italic?: boolean },
) => ({
  localId,
  alignment: "left",
  hasSpaceBefore: false,
  hasSpaceAfter: false,
  bold: overrides?.bold ?? false,
  italic: overrides?.italic ?? false,
});

const makePara = (text: string, styleId = 1, anonStyle = "NORMAL") => ({
  texts: [{ text, anonStyle }],
  styleLocalId: styleId,
  tableCellInfo: null,
});

const baseInput = (
  overrides?: Partial<ParseRegionalInput>,
): ParseRegionalInput => ({
  caseNumber: "10 C 123/2025",
  ecli: "ECLI:CZ:OSPH:2025:10.C.123.2025.1",
  court: "Obvodní soud pro Prahu 1",
  decisionDate: "2025-01-15",
  decisionType: "rozsudek",
  sourceUrl: "https://rozhodnuti.justice.cz/detail/123",
  header: [],
  verdict: [],
  justification: [],
  information: [],
  styles: [makeStyle(1), makeStyle(2, { bold: true })],
  verdictText: "",
  justificationText: "",
  ...overrides,
});

const collectPlainTexts = (blocks: Block[]): string[] =>
  blocks.map((b) => b.plainText);

const findByRole = (blocks: Block[], role: string) =>
  blocks.find((b) => "role" in b && b.role === role);

const findAllByType = (blocks: Block[], type: string) =>
  blocks.filter((b) => b.type === type);

const isParagraph = (b: Block): b is ParagraphBlock => b.type === "paragraph";

// ── Basic structure ─────────────────────────────────────────

describe("parseRegionalDecision", () => {
  describe("decision title", () => {
    test("synthesizes ROZSUDEK heading from decisionType", () => {
      const input = baseInput({
        header: [makePara("Obvodní soud pro Prahu 1")],
      });

      const { documentAst } = parseRegionalDecision(input);

      const title = findByRole(documentAst.blocks, "decision-title");
      expect(title).toBeDefined();
      expect(title?.plainText).toBe("ROZSUDEK");
      expect(title?.type).toBe("heading");
    });

    test("synthesizes USNESENÍ heading", () => {
      const input = baseInput({
        decisionType: "usnesení",
        header: [makePara("Soud")],
      });

      const { documentAst } = parseRegionalDecision(input);

      const title = findByRole(documentAst.blocks, "decision-title");
      expect(title?.plainText).toBe("USNESENÍ");
    });

    test("synthesizes TRESTNÍ PŘÍKAZ heading", () => {
      const input = baseInput({
        decisionType: "trestní příkaz",
        header: [makePara("Soud")],
      });

      const { documentAst } = parseRegionalDecision(input);

      const title = findByRole(documentAst.blocks, "decision-title");
      expect(title?.plainText).toBe("TRESTNÍ PŘÍKAZ");
    });

    test("omits title for unknown decisionType", () => {
      const input = baseInput({
        decisionType: "jiné",
        header: [makePara("Soud")],
      });

      const { documentAst } = parseRegionalDecision(input);

      const title = findByRole(documentAst.blocks, "decision-title");
      expect(title).toBeUndefined();
    });

    test("omits title when decisionType is undefined", () => {
      const input = baseInput({
        decisionType: undefined,
        header: [makePara("Soud")],
      });

      const { documentAst } = parseRegionalDecision(input);

      const title = findByRole(documentAst.blocks, "decision-title");
      expect(title).toBeUndefined();
    });
  });

  // ── Section mapping ─────────────────────────────────────

  describe("section mapping", () => {
    test("maps header paragraphs to intro role", () => {
      const input = baseInput({
        header: [
          makePara("Obvodní soud pro Prahu 1"),
          makePara("rozhodl v senátě složeném z..."),
        ],
      });

      const { documentAst } = parseRegionalDecision(input);

      const introBlocks = documentAst.blocks.filter(
        (b) => "role" in b && b.role === "intro",
      );
      expect(introBlocks.length).toBe(2);
    });

    test("maps the state and the formula in the header to the opening formula", () => {
      const input = baseInput({
        header: [
          makePara("ČESKÁ REPUBLIKA"),
          makePara("ROZSUDEK"),
          makePara("JMÉNEM REPUBLIKY"),
          makePara("Obvodní soud pro Prahu 1 rozhodl samosoudcem"),
        ],
      });

      const { documentAst } = parseRegionalDecision(input);

      expect(
        documentAst.blocks.map((block) => [
          block.type,
          "role" in block ? block.role : undefined,
          block.plainText,
        ]),
      ).toEqual([
        ["paragraph", "opening-formula", "ČESKÁ REPUBLIKA"],
        ["heading", "decision-title", "ROZSUDEK"],
        ["paragraph", "opening-formula", "JMÉNEM REPUBLIKY"],
        ["paragraph", "intro", "Obvodní soud pro Prahu 1 rozhodl samosoudcem"],
      ]);
    });

    test("adds the takto: lead-in before verdict", () => {
      const input = baseInput({
        verdict: [makePara("Žaloba se zamítá.")],
      });

      const { documentAst } = parseRegionalDecision(input);

      const texts = collectPlainTexts(documentAst.blocks);
      expect(texts).toContain("takto:");
      expect(findAllByType(documentAst.blocks, "heading")).not.toContainEqual(
        expect.objectContaining({ plainText: "takto:" }),
      );
    });

    test("maps verdict paragraphs to holding role", () => {
      const input = baseInput({
        verdict: [
          makePara("I. Žaloba se zamítá."),
          makePara("II. Žádný z účastníků nemá právo na náhradu."),
        ],
      });

      const { documentAst } = parseRegionalDecision(input);

      const holdings = documentAst.blocks.filter(
        (b) => "role" in b && b.role === "holding",
      );
      expect(holdings.length).toBe(2);
    });

    test("adds Odůvodnění: heading before justification", () => {
      const input = baseInput({
        justification: [makePara("Soud provedl dokazování a zjistil...")],
      });

      const { documentAst } = parseRegionalDecision(input);

      const texts = collectPlainTexts(documentAst.blocks);
      expect(texts).toContain("Odůvodnění:");
    });

    test("adds Poučení: heading before information", () => {
      const input = baseInput({
        information: [makePara("Proti tomuto rozsudku lze podat odvolání.")],
      });

      const { documentAst } = parseRegionalDecision(input);

      const texts = collectPlainTexts(documentAst.blocks);
      expect(texts).toContain("Poučení:");
    });

    const instructionTexts = (
      information: ParseRegionalInput["information"],
    ) => {
      const { documentAst, fulltext } = parseRegionalDecision(
        baseInput({ information }),
      );
      const texts = collectPlainTexts(documentAst.blocks);
      return {
        fulltext,
        texts: texts.slice(texts.indexOf("Poučení:")),
      };
    };

    test.each([
      ["inline", "Poučení: Proti tomuto rozsudku lze podat odvolání."],
      [
        "letter-spaced",
        "P o u č e n í : Proti tomuto rozsudku lze podat odvolání.",
      ],
      ["without a space", "Poučení:Proti tomuto rozsudku lze podat odvolání."],
    ])("prints the court's %s Poučení label once", (_label, paragraph) => {
      const { fulltext, texts } = instructionTexts([
        makePara(paragraph),
        makePara("Odvolání se podává u podepsaného soudu."),
      ]);

      expect(texts).toEqual([
        "Poučení:",
        "Proti tomuto rozsudku lze podat odvolání.",
        "Odvolání se podává u podepsaného soudu.",
      ]);
      expect(fulltext.match(/P\s*o\s*u\s*č\s*e\s*n\s*í/gu)).toHaveLength(1);
    });

    test("drops the court's label printed alone in its paragraph", () => {
      const { texts } = instructionTexts([
        makePara("Poučení:"),
        makePara("Proti tomuto rozsudku lze podat odvolání."),
      ]);

      expect(texts).toEqual([
        "Poučení:",
        "Proti tomuto rozsudku lze podat odvolání.",
      ]);
    });

    test("keeps the instruction's own styling after the label", () => {
      const { documentAst } = parseRegionalDecision(
        baseInput({
          information: [
            {
              texts: [
                { text: "Poučení: ", anonStyle: "NORMAL" },
                { text: "Proti tomuto rozsudku", anonStyle: "NORMAL" },
                { text: " lze podat odvolání.", anonStyle: "NORMAL" },
              ],
              styleLocalId: 1,
              tableCellInfo: null,
            },
          ],
        }),
      );

      const instruction = documentAst.blocks.at(-1);
      expect(instruction?.plainText).toBe(
        "Proti tomuto rozsudku lze podat odvolání.",
      );
    });

    test("keeps a first instruction that only starts with the word", () => {
      const { texts } = instructionTexts([
        makePara("Poučení o odvolání se nepoužije."),
      ]);

      expect(texts).toEqual(["Poučení:", "Poučení o odvolání se nepoužije."]);
    });

    test("keeps a later paragraph that opens with the label", () => {
      const { texts } = instructionTexts([
        makePara("Proti tomuto rozsudku lze podat odvolání."),
        makePara("Poučení: lhůta běží od doručení."),
      ]);

      expect(texts).toEqual([
        "Poučení:",
        "Proti tomuto rozsudku lze podat odvolání.",
        "Poučení: lhůta běží od doručení.",
      ]);
    });
  });

  // ── Full decision structure ───────────────────────────────

  describe("full decision structure", () => {
    test("produces all sections in correct order", () => {
      const input = baseInput({
        header: [
          makePara("Obvodní soud pro Prahu 1"),
          makePara("rozhodl v senátě"),
        ],
        verdict: [makePara("Žaloba se zamítá.")],
        justification: [
          makePara("1. Žalobce podal žalobu dne 1. 1. 2025."),
          makePara("V Praze dne 15. ledna 2025"),
          makePara("JUDr. Jan Novák předseda senátu"),
        ],
        information: [makePara("Proti tomuto rozsudku lze podat odvolání.")],
        verdictText: "Žaloba se zamítá.",
        justificationText:
          "Žalobce podal žalobu dne 1. 1. 2025. " +
          "V Praze dne 15. ledna 2025 " +
          "JUDr. Jan Novák předseda senátu",
      });

      const { documentAst, fulltext } = parseRegionalDecision(input);

      // Verify section order
      const headings = findAllByType(documentAst.blocks, "heading");
      const headingTexts = headings.map((h) => h.plainText);
      expect(headingTexts).toContain("ROZSUDEK");
      expect(headingTexts).toContain("Odůvodnění:");
      expect(headingTexts).toContain("Poučení:");

      // Verify order: title < takto < oduvodneni < pouceni
      const titleIdx = headingTexts.indexOf("ROZSUDEK");
      const taktoIdx = documentAst.blocks.findIndex(
        (b) => b.plainText === "takto:",
      );
      const titleBlockIdx = documentAst.blocks.findIndex(
        (b) => b.plainText === "ROZSUDEK",
      );
      const oduvBlockIdx = documentAst.blocks.findIndex(
        (b) => b.plainText === "Odůvodnění:",
      );
      const oduvIdx = headingTexts.indexOf("Odůvodnění:");
      const poucIdx = headingTexts.indexOf("Poučení:");
      expect(titleIdx).toBeGreaterThanOrEqual(0);
      expect(titleBlockIdx).toBeLessThan(taktoIdx);
      expect(taktoIdx).toBeLessThan(oduvBlockIdx);
      expect(oduvIdx).toBeLessThan(poucIdx);

      // Fulltext includes all content
      expect(fulltext).toContain("Obvodní soud pro Prahu 1");
      expect(fulltext).toContain("Žaloba se zamítá.");
      expect(fulltext).toContain("Žalobce podal žalobu");
    });
  });

  // ── Inline formatting ─────────────────────────────────────

  describe("inline formatting", () => {
    test("preserves bold styling from style map", () => {
      const input = baseInput({
        styles: [makeStyle(1), makeStyle(2, { bold: true })],
        header: [makePara("Bold text", 2)],
      });

      const { documentAst } = parseRegionalDecision(input);

      const headerBlock = documentAst.blocks
        .filter(isParagraph)
        .find((b) => b.role === "intro");
      expect(headerBlock).toBeDefined();
      const firstInline = headerBlock?.inlines.at(0);
      expect(firstInline?.type).toBe("bold");
    });

    test("preserves italic styling", () => {
      const input = baseInput({
        styles: [makeStyle(1), makeStyle(3, { italic: true })],
        header: [makePara("Italic text", 3)],
      });

      const { documentAst } = parseRegionalDecision(input);

      const headerBlock = documentAst.blocks
        .filter(isParagraph)
        .find((b) => b.role === "intro");
      const firstInline = headerBlock?.inlines.at(0);
      expect(firstInline?.type).toBe("italic");
    });

    test("wraps bold+italic correctly", () => {
      const input = baseInput({
        styles: [makeStyle(1), makeStyle(4, { bold: true, italic: true })],
        header: [makePara("Bold italic", 4)],
      });

      const { documentAst } = parseRegionalDecision(input);

      const headerBlock = documentAst.blocks
        .filter(isParagraph)
        .find((b) => b.role === "intro");
      const firstInline = headerBlock?.inlines.at(0);
      expect(firstInline?.type).toBe("bold");
      if (firstInline?.type === "bold") {
        expect(firstInline.children.at(0)?.type).toBe("italic");
      }
    });

    test("preserves anonymized spans", () => {
      const input = baseInput({
        header: [
          {
            texts: [
              { text: "Žalobce ", anonStyle: "NORMAL" },
              { text: "J. N.", anonStyle: "ANON" },
              { text: " podal žalobu.", anonStyle: "NORMAL" },
            ],
            styleLocalId: 1,
            tableCellInfo: null,
          },
        ],
      });

      const { documentAst } = parseRegionalDecision(input);

      const intro = documentAst.blocks
        .filter(isParagraph)
        .find((b) => b.role === "intro");
      expect(intro).toBeDefined();
      const anonInline = intro?.inlines.find(
        (i) => i.type === "text" && i.anonymized === true,
      );
      expect(anonInline).toBeDefined();
      if (anonInline?.type === "text") {
        expect(anonInline.text).toBe("J. N.");
      }
    });
  });

  // ── Justification classification ──────────────────────────

  describe("justification paragraph classification", () => {
    test("moves the court's numbers into the paragraphs' number", () => {
      const input = baseInput({
        justification: [
          makePara("1. Žalobce podal žalobu dne 1. 1. 2025."),
          makePara("2. Žalovaný se nevyjádřil."),
        ],
        justificationText:
          "1. Žalobce podal žalobu dne 1. 1. 2025. 2. Žalovaný se nevyjádřil.",
      });

      const { documentAst } = parseRegionalDecision(input);

      const justBlocks = documentAst.blocks.filter(
        (b) => b.type === "paragraph" && !("role" in b && b.role),
      );
      expect(
        justBlocks.map((b) => [
          b.type === "paragraph" ? b.number : undefined,
          b.plainText,
        ]),
      ).toEqual([
        [1, "Žalobce podal žalobu dne 1. 1. 2025."],
        [2, "Žalovaný se nevyjádřil."],
      ]);
    });

    test("a numbered paragraph naming the judge is the court's paragraph, not a signature", () => {
      const input = baseInput({
        justification: [
          makePara("1. Žalobce podal žalobu dne 1. 1. 2025."),
          makePara("2. Žalovaný se nevyjádřil."),
          makePara("3. Věc projednala samosoudkyně."),
          makePara("4. Žaloba je důvodná."),
          makePara("Mgr. Jana Nová samosoudkyně"),
        ],
      });

      const { documentAst } = parseRegionalDecision(input);

      expect(
        documentAst.blocks
          .filter(isParagraph)
          .filter((b) => b.number !== undefined || b.role === "signature")
          .map((b) => [b.number ?? null, b.role ?? null, b.plainText]),
      ).toEqual([
        [1, null, "Žalobce podal žalobu dne 1. 1. 2025."],
        [2, null, "Žalovaný se nevyjádřil."],
        [3, null, "Věc projednala samosoudkyně."],
        [4, null, "Žaloba je důvodná."],
        [null, "signature", "Mgr. Jana Nová samosoudkyně"],
      ]);
    });

    test("a lone '1.' is a list item, not a numbering, and stays as printed", () => {
      const input = baseInput({
        justification: [makePara("1. Žalobce podal žalobu dne 1. 1. 2025.")],
        justificationText: "1. Žalobce podal žalobu dne 1. 1. 2025.",
      });

      const { documentAst } = parseRegionalDecision(input);

      expect(
        documentAst.blocks.find((b) => b.plainText.includes("Žalobce")),
      ).toMatchObject({ plainText: "1. Žalobce podal žalobu dne 1. 1. 2025." });
    });

    test("classifies closing formula", () => {
      const input = baseInput({
        justification: [makePara("V Praze dne 15. ledna 2025")],
        justificationText: "V Praze dne 15. ledna 2025",
      });

      const { documentAst } = parseRegionalDecision(input);

      const closing = findByRole(documentAst.blocks, "closing");
      expect(closing).toBeDefined();
      expect(closing?.plainText).toContain("V Praze dne");
    });

    test("classifies signature line", () => {
      const input = baseInput({
        justification: [makePara("JUDr. Jan Novák předseda senátu")],
        justificationText: "JUDr. Jan Novák předseda senátu",
      });

      const { documentAst } = parseRegionalDecision(input);

      const sig = findByRole(documentAst.blocks, "signature");
      expect(sig).toBeDefined();
      expect(sig?.plainText).toContain("předseda senátu");
    });

    test("classifies samosoudce signature", () => {
      const input = baseInput({
        justification: [makePara("Mgr. Jana Nová samosoudkyně")],
        justificationText: "Mgr. Jana Nová samosoudkyně",
      });

      const { documentAst } = parseRegionalDecision(input);

      const sig = findByRole(documentAst.blocks, "signature");
      expect(sig).toBeDefined();
    });

    test("does not classify long text as signature", () => {
      const longText =
        "Soudce zpravodaj konstatoval, že žalobce podal " +
        "žalobu řádně a včas, přičemž žalovaný se k žalobě " +
        "nevyjádřil ve lhůtě stanovené soudem.";
      const input = baseInput({
        justification: [makePara(longText)],
        justificationText: longText,
      });

      const { documentAst } = parseRegionalDecision(input);

      const sig = findByRole(documentAst.blocks, "signature");
      expect(sig).toBeUndefined();
    });
  });

  // ── Edge cases ────────────────────────────────────────────

  describe("edge cases", () => {
    test("skips empty paragraphs", () => {
      const input = baseInput({
        header: [
          makePara("Text"),
          makePara(""),
          makePara("   "),
          makePara("More text"),
        ],
      });

      const { documentAst } = parseRegionalDecision(input);

      const introBlocks = documentAst.blocks.filter(
        (b) => "role" in b && b.role === "intro",
      );
      expect(introBlocks.length).toBe(2);
    });

    test("handles empty sections", () => {
      const input = baseInput({
        header: [],
        verdict: [],
        justification: [],
        information: [],
      });

      const { documentAst } = parseRegionalDecision(input);

      // Only the title heading (ROZSUDEK)
      expect(documentAst.blocks.length).toBe(1);
    });

    test("handles multiple spans in a paragraph", () => {
      const input = baseInput({
        header: [
          {
            texts: [
              { text: "Obvodní soud ", anonStyle: "NORMAL" },
              { text: "pro Prahu 1", anonStyle: "NORMAL" },
            ],
            styleLocalId: 1,
            tableCellInfo: null,
          },
        ],
      });

      const { documentAst } = parseRegionalDecision(input);

      const intro = findByRole(documentAst.blocks, "intro");
      expect(intro?.plainText).toBe("Obvodní soud pro Prahu 1");
    });

    test("handles currency amounts in text", () => {
      const input = baseInput({
        verdict: [
          makePara(
            "Žalovaný je povinen zaplatit žalobci " +
              "částku 150 000 Kč s příslušenstvím.",
          ),
        ],
        verdictText:
          "Žalovaný je povinen zaplatit žalobci " +
          "částku 150 000 Kč s příslušenstvím.",
      });

      const { documentAst } = parseRegionalDecision(input);

      const holding = findByRole(documentAst.blocks, "holding");
      expect(holding?.plainText).toContain("150 000 Kč");
    });
  });

  // ── Metadata ──────────────────────────────────────────────

  describe("metadata", () => {
    test("populates DocumentAst metadata", () => {
      const input = baseInput();

      const { documentAst } = parseRegionalDecision(input);

      expect(documentAst.version).toBe(1);
      expect(documentAst.source.system).toBe("justice.cz");
      expect(documentAst.source.documentId).toBe("10 C 123/2025");
      expect(documentAst.metadata.caseNumber).toBe("10 C 123/2025");
      expect(documentAst.metadata.ecli).toBe(
        "ECLI:CZ:OSPH:2025:10.C.123.2025.1",
      );
      expect(documentAst.metadata.court).toBe("Obvodní soud pro Prahu 1");
      expect(documentAst.metadata.decisionDate).toBe("2025-01-15");
      expect(documentAst.metadata.decisionType).toBe("rozsudek");
    });

    test("handles null optional metadata", () => {
      const input = baseInput({
        ecli: undefined,
        decisionDate: undefined,
        decisionType: undefined,
        sourceUrl: undefined,
      });

      const { documentAst } = parseRegionalDecision(input);

      expect(documentAst.metadata.ecli).toBeNull();
      expect(documentAst.metadata.decisionDate).toBeNull();
      expect(documentAst.metadata.decisionType).toBeNull();
      expect(documentAst.source.webUrl).toBe("");
    });
  });

  // ── Fulltext generation ───────────────────────────────────

  describe("fulltext", () => {
    test("joins all block plainTexts with double newlines", () => {
      const input = baseInput({
        header: [makePara("Header text")],
        verdict: [makePara("Verdict text")],
      });

      const { fulltext } = parseRegionalDecision(input);

      expect(fulltext).toContain("Header text");
      expect(fulltext).toContain("Verdict text");
      expect(fulltext).toContain("ROZSUDEK");
    });
  });
});

describe("section text fallback", () => {
  test("keeps each flat section when its structured section is absent or textless", () => {
    for (const empty of [[], [makePara("  ")]]) {
      for (const absentSection of ["verdict", "justification"]) {
        const { fulltext, documentAst } = parseRegionalDecision(
          baseInput({
            header: [makePara("Intro text")],
            verdict:
              absentSection === "verdict"
                ? empty
                : [makePara("Structured verdict")],
            justification:
              absentSection === "justification"
                ? empty
                : [makePara("Structured reasoning")],
            verdictText: "Flat verdict",
            justificationText: "Flat reasoning",
            information: [makePara("Closing information")],
          }),
        );
        const verdict =
          absentSection === "verdict" ? "Flat verdict" : "Structured verdict";
        const reasoning =
          absentSection === "justification"
            ? "Flat reasoning"
            : "Structured reasoning";
        expect(fulltext.split(verdict)).toHaveLength(2);
        expect(fulltext.split(reasoning)).toHaveLength(2);
        expect(fulltext.indexOf(verdict)).toBeLessThan(
          fulltext.indexOf(reasoning),
        );
        expect(fulltext.indexOf(reasoning)).toBeLessThan(
          fulltext.indexOf("Closing information"),
        );
        expect(
          documentAst.blocks.some(
            (block) =>
              block.plainText === verdict &&
              "role" in block &&
              block.role === "holding",
          ),
        ).toBe(true);
        expect(fulltext).not.toContain(
          absentSection === "verdict" ? "Flat reasoning" : "Flat verdict",
        );
      }
    }
  });

  test("keeps both flat sections in the AST when only the header is structured", () => {
    const { fulltext, documentAst } = parseRegionalDecision(
      baseInput({
        header: [makePara("Intro text")],
        verdictText: "Flat verdict",
        justificationText: "Flat reasoning",
      }),
    );
    expect(fulltext).toContain("Flat verdict");
    expect(fulltext).toContain("Flat reasoning");
    expect(documentAst.blocks.map((block) => block.plainText)).toContain(
      "Flat reasoning",
    );
  });
});

test("a fallback cannot reintroduce a removed running header", () => {
  const header = "pokračování -2- sp. zn. 9 C 191/2025";
  const { documentAst, fulltext } = parseRegionalDecision(
    baseInput({
      verdict: [makePara(header)],
      verdictText: header,
      justification: [makePara(header)],
      justificationText: header,
    }),
  );
  expect(
    documentAst.blocks.some((block) => block.plainText.includes(header)),
  ).toBe(false);
  expect(fulltext).not.toContain(header);
});

test("quote repair preserves the publisher span owning every surviving character", () => {
  const { documentAst } = parseRegionalDecision(
    baseInput({
      header: [
        {
          texts: [
            { text: "též„", anonStyle: "NORMAL" },
            { text: " J. N.", anonStyle: "ANON" },
          ],
          styleLocalId: 1,
          tableCellInfo: null,
        },
      ],
    }),
  );
  const intro = documentAst.blocks
    .filter(isParagraph)
    .find((block) => block.role === "intro");
  expect(intro?.plainText).toBe("též „J. N.");
  expect(intro?.inlines).toEqual([
    { type: "text", text: "též" },
    { type: "text", text: " ", anonymized: true },
    { type: "text", text: "„" },
    { type: "text", text: "J. N.", anonymized: true },
  ]);
});

describe("the court's paragraph numbers", () => {
  test("136 C 2/2019: a gapless run among quoted evidence and list items is numbered", async () => {
    const [decision] = await PROCESSED_FIELD_EVIDENCE_READERS["cz-regional"](
      "src/handlers/case-law/ingestion/parsers/__fixtures__/cz-regional-136-c-2-2019.finaldoc.json.gz",
    );
    const body = (decision?.ast.blocks ?? []).filter(
      (block): block is ParagraphBlock =>
        block.type === "paragraph" && block.role === undefined,
    );
    expect(
      body.flatMap((block) =>
        block.number === undefined ? [] : [block.number],
      ),
    ).toEqual(Array.from({ length: 22 }, (_, index) => index + 1));
    const first = body.find((block) => block.number === 1);
    expect(first?.plainText).toStartWith("Žalobce se svou žalobou");
    expect(body.find((block) => block.number === 10)?.plainText).toStartWith(
      "Po provedeném dokazování",
    );
    // The evidence and the list items between the numbers stay unnumbered,
    // and no printed label is left in the text.
    expect(body.filter((block) => block.number === undefined).length).toBe(
      body.length - 22,
    );
    expect(
      body
        .map(({ plainText }) => plainText)
        .filter((text) => /^\d+\.\s/u.test(text)),
    ).toEqual([]);
  });
});

describe("a line break typed inside a paragraph", () => {
  test("12 C 183/2022: the citation the publisher's entries split reads as one paragraph", async () => {
    const [decision] = await PROCESSED_FIELD_EVIDENCE_READERS["cz-regional"](
      "src/handlers/case-law/ingestion/parsers/__fixtures__/cz-regional-12-c-183-2022.finaldoc.json.gz",
    );
    const texts = (decision?.ast.blocks ?? []).flatMap((block) =>
      block.type === "paragraph" ? [block.plainText] : [],
    );
    expect(texts.filter((text) => text.startsWith("č. 351/2013 Sb."))).toEqual(
      [],
    );
    expect(
      texts.some((text) =>
        /s\snařízením vlády č\. 351\/2013 Sb\., je její nárok/u.test(text),
      ),
    ).toBe(true);
  });

  test.each([
    [
      "a carriage return joins the entries",
      "Žalobce uplatnil nárok podle\rzákona.\nSoud žalobě vyhověl.",
      2,
    ],
    [
      "a newline keeps them apart",
      "Žalobce uplatnil nárok podle\nzákona.\nSoud žalobě vyhověl.",
      3,
    ],
    ["texts that do not line up keep them apart", "Jiný text.\rZcela.", 3],
  ])("%s", (_, justificationText, count) => {
    const { documentAst } = parseRegionalDecision(
      baseInput({
        justification: [
          makePara("Žalobce uplatnil nárok podle"),
          makePara("zákona."),
          makePara("Soud žalobě vyhověl."),
        ],
        justificationText,
      }),
    );
    const texts = documentAst.blocks
      .filter(isParagraph)
      .map((block) => block.plainText);
    expect(texts).toHaveLength(count);
    expect(texts.join(" ")).toContain("podle zákona.");
  });
});

describe("Word's hyphen codes", () => {
  const NON_BREAKING = String.fromCodePoint(0x1e);
  const OPTIONAL = String.fromCodePoint(0x1f);

  test("read as a non-breaking hyphen and as nothing in structured text", () => {
    const { fulltext, documentAst } = parseRegionalDecision(
      baseInput({
        header: [makePara("Obvodní soud pro Prahu 1")],
        justification: [
          makePara(
            `Návrh se zamítá, a to i tehdy, není${NON_BREAKING}li dlužník roz${OPTIONAL}hodnut.`,
          ),
        ],
      }),
    );

    expect(fulltext).toContain("není‑li dlužník rozhodnut.");
    const texts = collectPlainTexts(documentAst.blocks).join("\n");
    expect(texts).toContain("není‑li");
    for (const code of [NON_BREAKING, OPTIONAL]) {
      expect(`${fulltext}${texts}`).not.toContain(code);
    }
  });

  test("read the same way in the section's flat text", () => {
    const { fulltext } = parseRegionalDecision(
      baseInput({
        header: [makePara("Obvodní soud pro Prahu 1")],
        justificationText: `Není${NON_BREAKING}li návrh roz${OPTIONAL}hodnut.`,
      }),
    );

    expect(fulltext).toContain("Není‑li návrh rozhodnut.");
    for (const code of [NON_BREAKING, OPTIONAL]) {
      expect(fulltext).not.toContain(code);
    }
  });
});

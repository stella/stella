/**
 * Roles of recorded ÚOHS decisions, read by the decision's own parts: the
 * head matter up to the lead-in introduces the ruling, the operative part
 * after it holds it, the reasons start at their heading, the barcode is the
 * filing system's, the head of the Office signs under its office, and the
 * title, the reasons, their Roman sections and the instruction are headings.
 */

import { describe, expect, test } from "bun:test";

import { guardParser } from "@stll/case-law-parsers/parser-reader-guard";
import { structureFidelityIn } from "@stll/case-law-parsers/structure-fidelity";
import type { Block, ParagraphBlock } from "@stll/legal-ast/document-ast";

import {
  czUohsDocumentAst,
  parseCzUohsDocument as uncheckedParseCzUohsDocumentPdf,
} from "@/api/handlers/case-law/ingestion/adapters/cz-uohs";

const parseCzUohsDocument = guardParser(uncheckedParseCzUohsDocumentPdf);

const FIXTURES = new URL("__fixtures__/", import.meta.url);

const blocksOf = async (name: string): Promise<Block[]> =>
  (
    await parseCzUohsDocument(await Bun.file(new URL(name, FIXTURES)).bytes(), {
      caseNumber: name,
      sourceUrl: `https://uohs.gov.cz/${name}`,
    })
  ).blocks;

const body = (blocks: readonly Block[]): ParagraphBlock[] =>
  blocks.filter(
    (block): block is ParagraphBlock =>
      block.type === "paragraph" && block.note === undefined,
  );

const withRole = (
  blocks: readonly Block[],
  role: ParagraphBlock["role"],
): string[] =>
  body(blocks)
    .filter((block) => block.role === role)
    .map((block) => block.plainText);

const headings = (blocks: readonly Block[]): string[] =>
  blocks.flatMap((block) =>
    block.type === "heading"
      ? [`${block.level} ${block.role ?? "-"} ${block.plainText}`]
      : [],
  );

const roleFindings = (blocks: readonly Block[]): string[] =>
  structureFidelityIn(blocks, "cs")
    .filter(({ rule }) =>
      [
        "signature-as-holding",
        "holding-after-reasons",
        "holding-after-signature",
      ].includes(rule),
    )
    .map(({ rule, anchorId }) => `${rule} ${anchorId}`);

describe("ÚOHS decisions read by their parts", () => {
  test("the publisher's repeated reasoning subheadings precede the same numbered prose", async () => {
    const blocks = await blocksOf("cz-uohs-2018-R0003.pdf");
    const expected = new Map([
      ["Nepřezkoumatelnost výroku rozhodnutí", [6, 61]],
      ["Dokazování", [11, 89]],
    ]);
    const actual = new Map<string, number[]>();
    for (const [index, block] of blocks.entries()) {
      if (
        block.type !== "heading" ||
        block.level !== 4 ||
        !expected.has(block.plainText)
      ) {
        continue;
      }
      expect(block.role).toBe("section-heading");
      const after = blocks[index + 1];
      if (after?.type === "paragraph" && after.number !== undefined) {
        actual.set(block.plainText, [
          ...(actual.get(block.plainText) ?? []),
          after.number,
        ]);
      }
    }
    expect(actual).toEqual(expected);
  });

  test("requires a repeated cross-section title with a fully bold occurrence", () => {
    const text = (value: string, bold = false) => [{ text: value, bold }];
    const partial = (rest: string) => [
      { text: "Společná ", bold: true },
      { text: rest, bold: false },
    ];
    const { blocks } = czUohsDocumentAst({
      caseNumber: "fixture",
      court: "Úřad",
      sourceUrl: "https://example.test/",
      decisionDate: undefined,
      decisionType: undefined,
      documentUrl: undefined,
      notes: [],
      paragraphs: [
        text("Odůvodnění"),
        text("I. Podání"),
        text("1. Úřad obdržel návrh."),
        text("Společná otázka", true),
        text("2. Úřad rozhodl."),
        text("Samostatný nadpis", true),
        text("3. Úřad obdržel žádost."),
        partial("poznámka"),
        text("4. Úřad odpověděl."),
        text("Samostatný nadpis", true),
        text("5. Úřad doplnil odpověď."),
        text("***", true),
        text("6. Úřad připojil stanovisko."),
        text("a)", true),
        text("7. Úřad stanovisko přečetl."),
        text("II. Přezkum"),
        text("8. Úřad zahájil přezkum."),
        partial("otázka"),
        text("9. Úřad znovu rozhodl."),
        partial("poznámka"),
        text("10. Úřad uzavřel věc."),
        text("***", true),
        text("11. Úřad připojil závěr."),
        text("a)", true),
        text("12. Úřad závěr podepsal."),
      ],
    });
    expect(
      headings(blocks).filter((heading) => heading.startsWith("4 ")),
    ).toEqual([
      "4 section-heading Společná otázka",
      "4 section-heading Společná otázka",
    ]);
    expect(
      body(blocks)
        .filter((block) => block.number !== undefined)
        .map(({ number }) => number),
    ).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  });

  test("R0003/2018: the head matter introduces the ruling the President states after rozhodl takto:", async () => {
    const blocks = await blocksOf("cz-uohs-2018-R0003.pdf");

    expect(withRole(blocks, "apparatus")).toEqual(["UOHSX00BKPME"]);
    expect(withRole(blocks, "intro")).toEqual([
      "PŘEDSEDA ÚŘADU PRO OCHRANU HOSPODÁŘSKÉ SOUTĚŽE",
      "Č. j.: ÚOHS-R0003/2018/HS-31751/310/MHf Brno 1. listopadu 2018",
      expect.stringMatching(/^V řízení o rozkladu/u),
      "rozhodl takto:",
    ]);
    expect(withRole(blocks, "holding")).toEqual([
      expect.stringContaining("potvrzuji a podaný rozklad zamítám."),
    ]);
    expect(withRole(blocks, "signature")).toEqual([
      "Ing. Petr Rafaj předseda Úřadu pro ochranu hospodářské soutěže",
    ]);
    const allHeadings = headings(blocks);
    expect(
      allHeadings.filter((heading) => heading.startsWith("4 section-heading ")),
    ).toHaveLength(16);
    expect(
      allHeadings.filter(
        (heading) => !heading.startsWith("4 section-heading "),
      ),
    ).toEqual([
      "1 decision-title ROZHODNUTÍ",
      "2 section-heading ODŮVODNĚNÍ",
      "3 - I. NAPADENÉ ROZHODNUTÍ",
      "3 - II. ROZKLAD",
      "3 - III. ŘÍZENÍ O ROZKLADU",
      "3 - IV. PŘEZKUM NAPADENÉHO ROZHODNUTÍ",
      "3 - V. ZÁVĚR",
      "2 section-heading POUČENÍ",
    ]);
    expect(roleFindings(blocks)).toEqual([]);
  });

  test("S0569/2015: the ruling after ROZHODNUTÍ: holds its four points, and the Vice-Chairman signs", async () => {
    const blocks = await blocksOf("cz-uohs-2015-S0569.pdf");
    const holdings = withRole(blocks, "holding");

    expect(withRole(blocks, "intro").at(-1)).toBe("ROZHODNUTÍ:");
    expect(holdings.filter((text) => /^[IV]+\.$/u.test(text))).toEqual([
      "I.",
      "II.",
      "III.",
      "IV.",
    ]);
    expect(holdings.at(-1)).toBe(
      "Náklady řízení jsou splatné do 15 dnů ode dne právní moci tohoto rozhodnutí.",
    );
    expect(holdings).not.toContain("ODŮVODNĚNÍ");
    expect(withRole(blocks, "signature")).toEqual([
      "JUDr. Hynek Brom",
      "I. místopředseda Úřadu",
    ]);
    // The signature after the instruction is no section of the reasons.
    expect(headings(blocks).at(-1)).toBe("2 section-heading POUČENÍ");
    expect(roleFindings(blocks)).toEqual([]);
  });
});

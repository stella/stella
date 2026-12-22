import { describe, expect, test } from "bun:test";

import { guardParser } from "@stll/case-law-parsers/parser-reader-guard";
import {
  buildSkDecisionPdfBlocks,
  parseSkDecisionPdf as uncheckedParseSkDecisionPdf,
} from "@stll/case-law-parsers/sk-courts";
import {
  validateAst,
  type ValidationResult,
} from "@stll/case-law-parsers/validate-ast";
import { PdfFixture } from "@stll/pdf-engine/test-fixture";

import { RETENTION_PROJECTION_FAILURE } from "@/api/handlers/case-law/ingestion/retention/retention-policy";
import {
  decisionTextLines,
  projectSkCourtsDocument,
} from "@/api/handlers/case-law/ingestion/retention/sources/sk-courts-document";

const parseSkDecisionPdf = guardParser(uncheckedParseSkDecisionPdf);

const CASE_NUMBER = "8C/12/2025";
const COURT = "Okresný súd Bratislava I";
const ECLI = "ECLI:SK:OSBA1:2025:1234567890.1";

const stored = {
  court: COURT,
  caseNumber: CASE_NUMBER,
  identifikacneCislo: "1234567890",
  decisionDate: "2025-03-03",
  judge: "TEST",
  ecli: ECLI,
};

const court = `Súd: ${COURT}`;
const docket = `Spisová značka: ${CASE_NUMBER}`;
const end = `ECLI: ${ECLI}`;
const table = [
  court,
  docket,
  `Identifikačné číslo súdneho spisu: ${stored.identifikacneCislo}`,
  "Dátum vydania rozhodnutia: 3. 03. 2025",
  `Meno a priezvisko sudcu, VSÚ: ${stored.judge}`,
  end,
];
const body = ["Súd rozhodol o návrhu pre neprípustnosť."];
const title = "ROZSUDOK";

const parseLines = (texts: string[]) => {
  let omittedMetadataRows: readonly string[] = [];
  const blocks = buildSkDecisionPdfBlocks({
    lines: texts.map((text) => ({
      text,
      segments: [{ text }],
      bold: false,
      fontSize: text === title ? 16 : 10,
      pageIndex: 0,
    })),
    metadata: stored,
    onOmittedMetadataRows: (rows) => {
      omittedMetadataRows = rows;
    },
  });
  return { blocks, omittedMetadataRows };
};

/** A two-page decision laid out as the court's PDFs are, header on each page. */
const PAGES: readonly (readonly { text: string; bold?: boolean }[])[] = [
  [
    { text: `Súd: ${COURT}` },
    { text: `Spisová znacka: ${CASE_NUMBER}` },
    { text: `ECLI: ${ECLI}` },
    { text: "Rozsudok", bold: true },
    { text: "Okresný súd Bratislava I v konaní o zaplatenie sumy takto" },
    { text: "r o z h o d o l :", bold: true },
    { text: "I. Súd žalobe vyhovuje a žalovanému ukladá zaplatit istinu." },
    { text: "II. Žalobcovi priznáva náhradu trov konania v plnom rozsahu." },
  ],
  [
    { text: `Súd: ${COURT}` },
    { text: `Spisová znacka: ${CASE_NUMBER}` },
    { text: `ECLI: ${ECLI}` },
    { text: "o d ô v o d n e n i e :", bold: true },
    {
      text: "1. Žalobca sa žalobou domáhal zaplatenia dlžnej sumy z kúpnej zmluvy, ktorú",
    },
    {
      text: "žalovaný napriek výzve neuhradil ani po uplynutí lehoty splatnosti.",
    },
    {
      text: "2. Súd vykonal dokazovanie listinami a dospel k záveru, že nárok je dôvodný.",
    },
    { text: "V Bratislave 3. marca 2025" },
    { text: "Mgr. Jana Nováková" },
  ],
];

const decisionPdf = async (): Promise<Uint8Array> => {
  const pdf = new PdfFixture();
  for (const lines of PAGES) {
    const page = pdf.addPage({ size: "a4" });
    for (const [index, line] of lines.entries()) {
      page.drawText(line.text, {
        x: 56,
        y: 780 - index * 18,
        size: 10,
        font: line.bold === true ? "Helvetica-Bold" : "Helvetica",
      });
    }
  }
  return pdf.bytes();
};

const parsed = async (
  pdfBytes: Uint8Array,
  onOmittedMetadataRows: (rows: readonly string[]) => void,
) =>
  await parseSkDecisionPdf({
    pdfBytes,
    onOmittedMetadataRows,
    caseNumber: CASE_NUMBER,
    ecli: ECLI,
    court: COURT,
    decisionDate: undefined,
    decisionType: "rozsudok",
  });

const retention = async (
  pdfBytes: Uint8Array,
  dropLongest = false,
): Promise<ValidationResult> => {
  let omittedMetadataRows: readonly string[] = [];
  const { documentAst } = await parsed(pdfBytes, (rows) => {
    omittedMetadataRows = rows;
  });
  const projection = await projectSkCourtsDocument(pdfBytes, {
    omittedMetadataRows,
    decision: stored,
  });
  if (projection.type !== "source") {
    throw new Error(`projection answered ${projection.type}`);
  }
  const longest = documentAst.blocks
    .toSorted((left, right) => right.plainText.length - left.plainText.length)
    .at(0);
  return validateAst(
    projection.source,
    dropLongest
      ? documentAst.blocks.filter((block) => block !== longest)
      : documentAst.blocks,
    projection.options,
  );
};

describe("sk-courts document retention projection", () => {
  test("the parsed decision keeps the text of its PDF", async () => {
    const result = await retention(await decisionPdf());
    expect(
      result.ok,
      `retained ${result.stats.retainedPct.toFixed(1)}%, missing ${result.stats.missingWords.join(", ")}`,
    ).toBe(true);
  });

  test("a document that lost a paragraph reads as lost text", async () => {
    expect((await retention(await decisionPdf(), true)).ok).toBe(false);
  });

  test("every header layout preserves the body and reports body loss above the shared tolerance", () => {
    const { blocks, omittedMetadataRows } = parseLines([...table, ...body]);
    expect(omittedMetadataRows).toEqual(table);
    const lost = parseLines([...table, "Súd rozhodol o návrhu pre."]).blocks;
    let layouts: string[][] = [[]];
    for (const row of table) {
      const colon = row.indexOf(":") + 1;
      layouts = layouts.flatMap((lines) => [
        [...lines, row],
        [...lines, row.slice(0, colon), row.slice(colon).trim()],
      ]);
    }
    for (const header of layouts) {
      const paragraphs = decisionTextLines([...header, ...body], {
        omittedMetadataRows,
        decision: stored,
      });
      expect(paragraphs).toEqual(body);
      const source = { type: "paragraphs", paragraphs } as const;
      expect(validateAst(source, blocks).ok).toBe(true);
      const result = validateAst(source, lost);
      expect(result.ok).toBe(false);
      expect(result.issues.map(({ code }) => code)).toContain("CONTENT_LOSS");
      expect(result.stats.missingWords).toContain("neprípustnosť");
    }
  });

  test("one missing word within the shared tolerance appears in the statistics without an issue", () => {
    const text =
      "Súd preskúmal predložené listiny a vyjadrenia účastníkov konania. " +
      "Po posúdení všetkých okolností súd konštatoval neprípustnosť návrhu. " +
      "O náhrade trov konania rozhodne samostatným uznesením po právoplatnosti rozhodnutia.";
    const lines = [...table, title, text];
    const { blocks, omittedMetadataRows } = parseLines([
      ...table,
      title,
      text.replace(" neprípustnosť", ""),
    ]);
    const paragraphs = decisionTextLines(lines, {
      omittedMetadataRows,
      decision: stored,
    });
    const result = validateAst({ type: "paragraphs", paragraphs }, blocks);
    expect(result.stats.missingWords).toEqual(["neprípustnosť"]);
    expect(result.issues).toEqual([]);
    expect(result.ok).toBe(true);
  });

  test("the short table ends at the ECLI, even before another labelled line", () => {
    const header = [court, docket, end];
    const lines = [...header, docket, ...body];
    const { omittedMetadataRows } = parseLines(lines);
    expect(
      decisionTextLines(lines, { omittedMetadataRows, decision: stored }),
    ).toEqual([docket, ...body]);
  });

  test("an unverified header counts toward loss on a short decision", () => {
    const lines = [...table, ...body];
    const { blocks, omittedMetadataRows } = parseLines(lines);
    for (const field of Object.keys(stored)) {
      for (const value of [null, "other"]) {
        const paragraphs = decisionTextLines(lines, {
          omittedMetadataRows,
          decision: { ...stored, [field]: value },
        });
        expect(paragraphs).toEqual(lines);
        const result = validateAst({ type: "paragraphs", paragraphs }, blocks);
        expect(result.ok).toBe(false);
        expect(result.issues.map(({ code }) => code)).toContain("CONTENT_LOSS");
      }
    }
  });

  test("an incomplete, empty, unknown or displaced table supplies no exemption", () => {
    for (const lines of [
      [court, docket, ...body],
      [court, docket, "Identifikačné číslo súdneho spisu:", end, ...body],
      [court, docket, "Iné: 42", end, ...body],
      [...body, ...table],
    ]) {
      const { omittedMetadataRows } = parseLines(lines);
      expect(omittedMetadataRows).toEqual([]);
      expect(
        decisionTextLines(lines, { omittedMetadataRows, decision: stored }),
      ).toEqual(lines);
    }
  });

  test("the independent read must match the entire header up to a line boundary", () => {
    for (const lines of [
      [...body, ...table],
      [court, docket, ...body, ...table.slice(2)],
      [...table.slice(0, -1), `${end} Rozsudok`, ...body],
      [...table.slice(1), ...body],
    ]) {
      expect(
        decisionTextLines(lines, {
          omittedMetadataRows: table,
          decision: stored,
        }),
      ).toEqual(lines);
    }
  });

  test("bytes no PDF opens from are an unreadable document", async () => {
    expect(
      await projectSkCourtsDocument(new TextEncoder().encode("not a pdf"), {
        omittedMetadataRows: [],
        decision: stored,
      }),
    ).toEqual({
      type: "unreadable",
      reason: RETENTION_PROJECTION_FAILURE.UNREADABLE_DOCUMENT,
    });
  });
});

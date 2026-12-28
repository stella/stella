import { describe, expect, test } from "bun:test";

import { guardParser } from "@stll/case-law-parsers/parser-reader-guard";
import {
  buildSkDecisionPdfBlocks,
  NO_SK_OMITTED_LINES,
  parseSkDecisionPdf as uncheckedParseSkDecisionPdf,
  type SkOmittedLines,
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
  withoutPageHeaders,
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
  let omittedLines = NO_SK_OMITTED_LINES;
  const blocks = buildSkDecisionPdfBlocks({
    lines: texts.map((text) => ({
      text,
      segments: [{ text }],
      bold: false,
      fontSize: text === title ? 16 : 10,
      pageIndex: 0,
    })),
    metadata: stored,
    onOmittedLines: (omitted) => {
      omittedLines = omitted;
    },
  });
  return { blocks, omittedLines };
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
  onOmittedLines: (omitted: SkOmittedLines) => void,
) =>
  await parseSkDecisionPdf({
    pdfBytes,
    onOmittedLines,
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
  let omittedLines = NO_SK_OMITTED_LINES;
  const { documentAst } = await parsed(pdfBytes, (omitted) => {
    omittedLines = omitted;
  });
  const projection = await projectSkCourtsDocument(pdfBytes, {
    omittedLines,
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
    const { blocks, omittedLines } = parseLines([...table, ...body]);
    expect(omittedLines.metadataRows).toEqual(table);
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
        omittedLines,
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
    const { blocks, omittedLines } = parseLines([
      ...table,
      title,
      text.replace(" neprípustnosť", ""),
    ]);
    const paragraphs = decisionTextLines(lines, {
      omittedLines,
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
    const { omittedLines } = parseLines(lines);
    expect(
      decisionTextLines(lines, { omittedLines, decision: stored }),
    ).toEqual([docket, ...body]);
  });

  test("an unverified header counts toward loss on a short decision", () => {
    const lines = [...table, ...body];
    const { blocks, omittedLines } = parseLines(lines);
    for (const field of Object.keys(stored)) {
      for (const value of [null, "other"]) {
        const paragraphs = decisionTextLines(lines, {
          omittedLines,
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
      const { omittedLines } = parseLines(lines);
      expect(omittedLines.metadataRows).toEqual([]);
      expect(
        decisionTextLines(lines, { omittedLines, decision: stored }),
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
          omittedLines: { ...NO_SK_OMITTED_LINES, metadataRows: table },
          decision: stored,
        }),
      ).toEqual(lines);
    }
  });

  test("bytes no PDF opens from are an unreadable document", async () => {
    expect(
      await projectSkCourtsDocument(new TextEncoder().encode("not a pdf"), {
        omittedLines: NO_SK_OMITTED_LINES,
        decision: stored,
      }),
    ).toEqual({
      type: "unreadable",
      reason: RETENTION_PROJECTION_FAILURE.UNREADABLE_DOCUMENT,
    });
  });

  describe("running headers", () => {
    const first = "Žalobca sa domáhal zaplatenia dlžnej sumy, ktorú";
    const second = "žalovaný neuhradil ani po uplynutí lehoty splatnosti.";
    const headerFor = (page: number, docketText = stored.caseNumber) => ({
      pageNumber: page,
      text: `${String(page)} ${docketText}`,
    });
    const evidence = (pageHeaders: SkOmittedLines["pageHeaders"]) => ({
      omittedLines: { ...NO_SK_OMITTED_LINES, pageHeaders },
      decision: stored,
    });

    test("exactly the reported headers leave the comparison, each once", () => {
      const lines = [
        first,
        headerFor(2).text,
        second,
        headerFor(3).text,
        headerFor(3).text,
        first,
      ];
      expect(
        withoutPageHeaders(lines, evidence([headerFor(2), headerFor(3)])),
      ).toEqual({
        lines: [first, second, headerFor(3).text, first],
        unaccountedHeaders: 0,
      });
      expect(withoutPageHeaders(lines, evidence([]))).toEqual({
        lines,
        unaccountedHeaders: 0,
      });
    });

    test("a header read as two lines leaves whole", () => {
      const lines = [first, "2", stored.caseNumber, second];
      expect(withoutPageHeaders(lines, evidence([headerFor(2)]))).toEqual({
        lines: [first, second],
        unaccountedHeaders: 0,
      });
    });

    test("another senate's docket that begins with the page number stays", () => {
      const glued = `2${stored.caseNumber}`;
      expect(
        withoutPageHeaders(
          [glued, first, headerFor(2).text, second],
          evidence([headerFor(2)]),
        ),
      ).toEqual({ lines: [glued, first, second], unaccountedHeaders: 0 });
      expect(
        withoutPageHeaders([glued, first], evidence([headerFor(2)])),
      ).toEqual({ lines: [glued, first], unaccountedHeaders: 1 });
    });

    test("a reported line that is no header of the stored docket stays", () => {
      const reported = [
        headerFor(1),
        headerFor(2, "9X/9/2099"),
        { pageNumber: 2, text: first },
        { pageNumber: 4, text: headerFor(3).text },
        { pageNumber: 2, text: `2${stored.caseNumber}` },
      ];
      const lines = reported.map(({ text }) => text);
      for (const header of reported) {
        expect(withoutPageHeaders(lines, evidence([header]))).toEqual({
          lines,
          unaccountedHeaders: 1,
        });
      }
    });

    test("each page has one header, in page order", () => {
      const lines = [headerFor(2).text, headerFor(2).text, headerFor(3).text];
      expect(
        withoutPageHeaders(lines, evidence([headerFor(2), headerFor(2)])),
      ).toEqual({ lines: lines.slice(1), unaccountedHeaders: 1 });
      expect(
        withoutPageHeaders(lines, evidence([headerFor(3), headerFor(2)])),
      ).toEqual({ lines: lines.slice(0, 2), unaccountedHeaders: 1 });
    });

    test("a paragraph lost beside a header still reads as lost text", async () => {
      const pdf = new PdfFixture();
      const pages = PAGES.map((page, index) =>
        page.filter(({ text }) => index === 0 || !text.includes(": ")),
      );
      for (const [index, lines] of pages.entries()) {
        const page = pdf.addPage({ size: "a4" });
        const printed =
          index === 0 ? lines : [{ text: `2 ${CASE_NUMBER}` }, ...lines];
        for (const [row, line] of printed.entries()) {
          page.drawText(line.text, { x: 56, y: 780 - row * 18, size: 10 });
        }
      }
      const pdfBytes = pdf.bytes();
      let headers: SkOmittedLines["pageHeaders"] = [];
      await parsed(pdfBytes, ({ pageHeaders }) => {
        headers = pageHeaders;
      });
      expect(headers).toEqual([headerFor(2, CASE_NUMBER)]);
      expect((await retention(pdfBytes)).ok).toBe(true);
      expect((await retention(pdfBytes, true)).ok).toBe(false);
    });
  });
});

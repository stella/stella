/**
 * Generated property guard over HTML/XHTML case-law parsers:
 * a table placed inside a decision body must appear both in `fulltext` and in
 * `visibleDecisionBlocks(documentAst)` (what the reader displays).
 */
import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import { parseBrTjdftDocument as uncheckedParseBrTjdftDocument } from "@stll/case-law-parsers/br-tjdft";
import { parseBrTstHtml as uncheckedParseBrTstHtml } from "@stll/case-law-parsers/br-tst";
import { parseNsDecisionHtml as uncheckedParseNsDecisionHtml } from "@stll/case-law-parsers/cz-ns";
import { parseNssDecisionHtml as uncheckedParseNssDecisionHtml } from "@stll/case-law-parsers/cz-nss";
import { parseUsDecisionHtml as uncheckedParseUsDecisionHtml } from "@stll/case-law-parsers/cz-us";
import { parseEcjDecisionHtml as uncheckedParseEcjDecisionHtml } from "@stll/case-law-parsers/eu-ecj";
import { guardParser } from "@stll/case-law-parsers/parser-reader-guard";
import { parsePlCommonCourtDecision as uncheckedParsePlCommonCourtDecision } from "@stll/case-law-parsers/pl-courts";
import { parsePlKisDocumentHtml as uncheckedParsePlKisDocumentHtml } from "@stll/case-law-parsers/pl-kis";
import { parsePlNsaDecision as uncheckedParsePlNsaDecision } from "@stll/case-law-parsers/pl-nsa";
import { parseSkUsDocumentXhtml as uncheckedParseSkUsDocumentXhtml } from "@stll/case-law-parsers/sk-us";
import { visibleDecisionBlocks } from "@stll/legal-ast/case-law-reader";
import type { Block, DocumentAst } from "@stll/legal-ast/document-ast";
import { assertProperty, propertyTestTimeout } from "@stll/property-testing";

const parseNsDecisionHtml = guardParser(uncheckedParseNsDecisionHtml);
const parseNssDecisionHtml = guardParser(uncheckedParseNssDecisionHtml);
const parseUsDecisionHtml = guardParser(uncheckedParseUsDecisionHtml);
const parsePlCommonCourtDecision = guardParser(
  uncheckedParsePlCommonCourtDecision,
);
const parsePlNsaDecision = guardParser(uncheckedParsePlNsaDecision);
const parsePlKisDocumentHtml = guardParser(uncheckedParsePlKisDocumentHtml);
const parseBrTjdftDocument = guardParser(uncheckedParseBrTjdftDocument);
const parseBrTstHtml = guardParser(uncheckedParseBrTstHtml);
const parseEcjDecisionHtml = guardParser(uncheckedParseEcjDecisionHtml);
const parseSkUsDocumentXhtml = guardParser(uncheckedParseSkUsDocumentXhtml);

type TableCells = {
  readonly h1: string;
  readonly h2: string;
  readonly c1: string;
  readonly c2: string;
};

const tokenArb = (prefix: string): fc.Arbitrary<string> =>
  fc.stringMatching(/^[a-z]{5,9}$/u).map((suffix) => `${prefix}${suffix}`);

const tableCellsArb: fc.Arbitrary<TableCells> = fc.record({
  h1: tokenArb("hdrone"),
  h2: tokenArb("hdrtwo"),
  c1: tokenArb("cellone"),
  c2: tokenArb("celltwo"),
});

const renderBodyTable = ({ h1, h2, c1, c2 }: TableCells): string =>
  `<table><tr><th>${h1}</th><th>${h2}</th></tr><tr><td>${c1}</td><td>${c2}</td></tr></table>`;

const blockVisibleText = (block: Block): string => {
  switch (block.type) {
    case "heading":
    case "paragraph":
      return block.plainText;
    case "table":
      return block.rows
        .flatMap((row) => row.map((cell) => cell.plainText))
        .join(" ");
    case "image":
      return "";
  }
};

type AdapterTableCase = {
  readonly name: string;
  readonly parse: (tableHtml: string) => {
    readonly fulltext: string | null;
    readonly documentAst: DocumentAst;
  };
};

const ADAPTER_TABLE_CASES: readonly AdapterTableCase[] = [
  {
    name: "cz-ns",
    parse: (tableHtml) => {
      const parsed = parseNsDecisionHtml({
        documentId: "body-table-fixture",
        webUrl: "https://example.invalid/ns/detail",
        printUrl: "https://example.invalid/ns/print",
        webHtml: "",
        printHtml: `<html><body><table id="box-table-a"><tr><td>Soud:</td><td>Nejvyšší soud</td></tr></table><p align="center">ROZSUDEK</p><p>Nejvyšší soud rozhodl takto: Návrh se zamítá.</p><p>Odůvodnění: Přehled částek.</p>${tableHtml}<p>Závěrečný odstavec rozhodnutí.</p></body></html>`,
      });
      return { fulltext: parsed.fulltext, documentAst: parsed.documentAst };
    },
  },
  {
    name: "cz-nss",
    parse: (tableHtml) => {
      const parsed = parseNssDecisionHtml({
        html: `<html><body><p>ROZSUDEK</p><p>Nejvyšší správní soud rozhodl takto:</p>${tableHtml}<p>Odůvodnění rozhodnutí.</p></body></html>`,
        sourceUrl: "https://example.invalid/nss/1",
        caseNumber: "1 As 10/2024-1",
        ecli: undefined,
        court: "Nejvyšší správní soud",
        decisionDate: "2024-05-01",
        decisionType: "judgment",
        detailMetadata: {},
      });
      return { fulltext: parsed.fulltext, documentAst: parsed.documentAst };
    },
  },
  {
    name: "cz-us",
    parse: (tableHtml) => {
      const parsed = parseUsDecisionHtml({
        html: `<html><body><div class="DocContent"><p>NÁLEZ</p><p>Ústavní soud rozhodl takto:</p>${tableHtml}<p>Odůvodnění nálezu.</p></div></body></html>`,
        caseNumber: "I. ÚS 10/24",
        ecli: undefined,
        court: "Ústavní soud",
        decisionDate: "2024-05-01",
        decisionType: "judgment",
      });
      return { fulltext: parsed.fulltext, documentAst: parsed.documentAst };
    },
  },
  {
    name: "pl-courts",
    parse: (tableHtml) => {
      const parsed = parsePlCommonCourtDecision(
        {
          content: `<html><body><p>WYROK</p><p>Sąd Okręgowy po rozpoznaniu sprawy orzeka:</p>${tableHtml}<p>Uzasadnienie wyroku sądu.</p></body></html>`,
          documentId: "pl-courts-1",
          caseNumber: "I C 10/2024",
          ecli: undefined,
          court: "Sąd Okręgowy w Warszawie",
          decisionDate: "2024-05-01",
          decisionType: "judgment",
          sourceUrl: "https://example.invalid/pl/1",
          documentUrl: "https://example.invalid/pl/1",
          keywords: [],
          statutes: [],
        },
        "pl-courts",
      );
      return { fulltext: parsed.fulltext, documentAst: parsed.documentAst };
    },
  },
  {
    name: "pl-nsa",
    parse: (tableHtml) => {
      const parsed = parsePlNsaDecision({
        sections: {
          thesis: "",
          sentence:
            "<p>Naczelny Sąd Administracyjny oddala skargę kasacyjną.</p>",
          reasons: `<p>Uzasadnienie rozstrzygnięcia.</p>${tableHtml}<p>Dalsze rozważania sądu.</p>`,
          dissent: "",
        },
        reference: null,
        caseNumber: "I FSK 10/24",
        court: "Naczelny Sąd Administracyjny",
        decisionDate: "2024-05-01",
        decisionType: "judgment",
        title: undefined,
        documentId: "pl-nsa-1",
        sourceUrl: "https://example.invalid/pl-nsa/1",
        keywords: [],
        statutes: [],
      });
      if (parsed.documentAst === null) {
        throw new TypeError("Expected pl-nsa parser to emit a DocumentAst");
      }
      return {
        fulltext: parsed.fulltext ?? null,
        documentAst: parsed.documentAst,
      };
    },
  },
  {
    name: "pl-kis",
    parse: (tableHtml) => {
      const parsed = parsePlKisDocumentHtml({
        html: `<html><body><p>Interpretacja indywidualna.</p>${tableHtml}<p>Uzasadnienie stanowiska organu.</p></body></html>`,
        caseNumber: "0111-KDIB1-1.4010.1.2024.1",
        court: "Dyrektor Krajowej Informacji Skarbowej",
        decisionDate: "2024-05-01",
        decisionType: "ruling",
        sourceUrl: "https://example.invalid/pl-kis/1",
        documentUrl: "https://example.invalid/pl-kis/1",
        documentId: "pl-kis-1",
        keywords: [],
        statutes: [],
      });
      return { fulltext: parsed.fulltext, documentAst: parsed.documentAst };
    },
  },
  {
    name: "br-tjdft",
    parse: (tableHtml) => {
      const parsed = parseBrTjdftDocument({
        content: {
          type: "html",
          text: `<html><body><p>ACÓRDÃO</p><p>Relatório do processo em julgamento.</p>${tableHtml}<p>Voto do relator pelo desprovimento.</p></body></html>`,
        },
        documentId: "br-tjdft-1",
        caseNumber: "0700001-01.2024.8.07.0001",
        court: "TJDFT",
        decisionDate: "2024-05-01",
        decisionType: "judgment",
        sourceUrl: "https://example.invalid/br-tjdft/1",
      });
      return { fulltext: parsed.fulltext, documentAst: parsed.documentAst };
    },
  },
  {
    name: "br-tst",
    parse: (tableHtml) => {
      const parsed = parseBrTstHtml(
        `<html><body><p>ACÓRDÃO</p><p>Relatório do recurso de revista.</p>${tableHtml}<p>Conclusão do acórdão.</p></body></html>`,
        {
          sourceDocumentId: "br-tst-1",
          caseNumber: "RR-100-10.2024.5.01.0001",
          court: "Tribunal Superior do Trabalho",
          decisionDate: "2024-05-01",
          decisionType: "judgment",
        },
      ).unwrap();
      return { fulltext: parsed.fulltext, documentAst: parsed.documentAst };
    },
  },
  {
    name: "eu-ecj",
    parse: (tableHtml) => {
      const parsed = parseEcjDecisionHtml({
        html: `<html><body><p>JUDGMENT OF THE COURT</p><p>1. This reference for a preliminary ruling concerns the interpretation of Union law.</p>${tableHtml}<p>2. On those grounds, the Court hereby rules.</p></body></html>`,
        celex: "62024CJ0001",
        ecli: undefined,
        language: "en",
        caseNumber: "C-1/24",
        court: "Court of Justice",
        decisionDate: "2024-05-01",
        decisionType: "judgment",
        sourceUrl: "https://example.invalid/ecj/1",
      });
      return { fulltext: parsed.fulltext, documentAst: parsed.documentAst };
    },
  },
  {
    name: "sk-us",
    parse: (tableHtml) => {
      const parsed = parseSkUsDocumentXhtml({
        xhtml: `<?xml version="1.0" encoding="UTF-8"?><html xmlns="http://www.w3.org/1999/xhtml"><body><p>NÁLEZ</p><p>Ústavný súd Slovenskej republiky rozhodol takto:</p>${tableHtml}<p>Odôvodnenie nálezu.</p></body></html>`,
        caseNumber: "I. ÚS 10/2024-1",
        ecli: "ECLI:SK:USSR:2024:I.US.10.2024.1",
        court: "Ústavný súd Slovenskej republiky",
        decisionDate: "2024-05-01",
        decisionType: "judgment",
        documentUrl: "https://example.invalid/sk-us/1",
      });
      return { fulltext: parsed.fulltext, documentAst: parsed.documentAst };
    },
  },
];

describe("body tables visibility across case-law parsers", () => {
  for (const adapter of ADAPTER_TABLE_CASES) {
    test(
      `${adapter.name}: a table inside the decision body stays in fulltext and visibleDecisionBlocks`,
      () => {
        assertProperty(
          `body-table-visible:${adapter.name}`,
          fc.property(tableCellsArb, (cells) => {
            const { fulltext, documentAst } = adapter.parse(
              renderBodyTable(cells),
            );
            const visible = visibleDecisionBlocks(documentAst);
            const visibleText = visible.map(blockVisibleText).join("\n");
            for (const token of [cells.h1, cells.h2, cells.c1, cells.c2]) {
              if (fulltext !== null) {
                expect(fulltext).toContain(token);
              }
              expect(visibleText).toContain(token);
            }
          }),
          { numRuns: 10 },
        );
      },
      propertyTestTimeout(15_000),
    );
  }

  test("cz-ns keeps role related-proceedings only on the metadata table, never on a body table", () => {
    const parsed = parseNsDecisionHtml({
      documentId: "cz-ns-both-tables",
      webUrl: "https://example.invalid/ns/detail",
      printUrl: "https://example.invalid/ns/print",
      webHtml: "",
      printHtml: [
        "<html><body>",
        '<table id="box-table-a">',
        "<tr><td>Soud:</td><td>Nejvyšší soud</td></tr>",
        '<tr><td colspan="2"><b>ústavní stížnost</b><table><tr><td>datum podání</td><td>spisová značka</td></tr><tr><td>01.02.2024</td><td>I. ÚS 10/24</td></tr></table></td></tr>',
        "</table>",
        '<p align="center">ROZSUDEK</p>',
        "<p>Odůvodnění: Soud shrnuje výpočet.</p>",
        "<table><tr><th>Položka</th><th>Částka</th></tr><tr><td>Jistina</td><td>10000 Kč</td></tr></table>",
        "</body></html>",
      ].join(""),
    });

    const tables = parsed.documentAst.blocks.filter((b) => b.type === "table");
    expect(tables).toHaveLength(2);
    expect(tables[0]?.role).toBe("related-proceedings");
    expect(tables[1]?.role).toBeUndefined();

    const visibleText = visibleDecisionBlocks(parsed.documentAst)
      .map(blockVisibleText)
      .join("\n");
    expect(visibleText).toContain("Jistina");
    expect(visibleText).toContain("10000 Kč");
    expect(visibleText).not.toContain("I. ÚS 10/24");
  });
});

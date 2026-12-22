import { describe, expect, test } from "bun:test";

import { parsePlKisDocumentPdf } from "@stll/case-law-parsers/pl-kis";
import { PdfFixture } from "@stll/pdf-engine/test-fixture";

type Drawn = { text: string; x: number; y: number; size: number };

const buildPdf = async (pages: readonly (readonly Drawn[])[]) => {
  const pdf = new PdfFixture();
  for (const drawn of pages) {
    const page = pdf.addPage({ size: "letter" });
    for (const { text, x, y, size } of drawn) {
      page.drawText(text, { x, y, size });
    }
  }
  return pdf.bytes();
};

describe("parsePlKisDocumentPdf", () => {
  test("drops repeated headers, footers, and page numbers while keeping body numbers and footnotes", async () => {
    const pdfBytes = await buildPdf([
      [
        { text: "Krajowa Informacja Skarbowa", x: 72, y: 760, size: 9 },
        { text: "INTERPRETACJA INDYWIDUALNA", x: 72, y: 700, size: 12 },
        {
          text: "Stanowisko przedstawione we wniosku w zakresie art. 1 ust. 2 ustawy",
          x: 72,
          y: 650,
          size: 12,
        },
        {
          text: "o podatku od towarow i uslug jest prawidlowe.",
          x: 72,
          y: 634,
          size: 12,
        },
        {
          text: "1) Przypis dotyczacy wyjatku przejsciowego zachowany w tresci.",
          x: 72,
          y: 120,
          size: 9,
        },
        { text: "Strona 1 z 3", x: 260, y: 40, size: 9 },
      ],
      [
        { text: "Krajowa Informacja Skarbowa", x: 72, y: 760, size: 9 },
        { text: "UZASADNIENIE", x: 72, y: 700, size: 12 },
        {
          text: "Organ wyjasnia ze ponizsze rozstrzygniecie odnosi sie do stanu",
          x: 72,
          y: 650,
          size: 12,
        },
        {
          text: "faktycznego opisanego w punkcie 2 wniosku.",
          x: 72,
          y: 634,
          size: 12,
        },
        { text: "Strona 2 z 3", x: 260, y: 40, size: 9 },
      ],
      [
        { text: "Krajowa Informacja Skarbowa", x: 72, y: 760, size: 9 },
        {
          text: "Pouczenie o prawie wniesienia skargi do sadu administracyjnego.",
          x: 72,
          y: 650,
          size: 12,
        },
        { text: "Strona 3 z 3", x: 260, y: 40, size: 9 },
      ],
    ]);

    const parsed = await parsePlKisDocumentPdf({
      caseNumber: "0111-KDIB1-1.4010.1.2026.1.AB",
      court: "Dyrektor Krajowej Informacji Skarbowej",
      decisionDate: "2026-01-15",
      decisionType: "Interpretacja indywidualna",
      sourceUrl: "https://eureka.mf.gov.pl/informacje/podglad/1",
      documentUrl: "https://eureka.mf.gov.pl/informacje/podglad/1",
      documentId: "0111-KDIB1-1.4010.1.2026.1.AB",
      keywords: [],
      statutes: [],
      pdfBytes,
    });

    expect(parsed.fulltext).toContain("art. 1 ust. 2 ustawy");
    expect(parsed.fulltext).toContain("punkcie 2 wniosku");
    expect(parsed.fulltext).toContain("Przypis dotyczacy wyjatku");
    expect(parsed.fulltext).not.toContain("Krajowa Informacja Skarbowa");
    expect(parsed.fulltext).not.toContain("Strona 1 z 3");
    expect(parsed.fulltext).not.toContain("Strona 2 z 3");
    expect(parsed.fulltext).not.toContain("Strona 3 z 3");
  });
});

import { czUohsDocumentAst } from "@/api/handlers/case-law/ingestion/adapters/cz-uohs";

export const uohsCaption = () => {
  const paragraphs = [
    "Úřad pro ochranu hospodářské soutěže třída Kpt. Jaroše 7, 604 55 Brno",
    "UOHSX001MSSZ",
    "Usnesení",
    "Č. j. ÚOHS-S45/2010/VZ-3657/2010/510/MCh V Brně dne 17. března 2010",
    "Úřad pro ochranu hospodářské soutěže příslušný podle § 112 zákona č. 137/2006 Sb., ... vydává toto usnesení:",
    "Správní řízení se podle § 66 odst. 2 zákona č. 500/2004 Sb., správní řád, ve znění pozdějších předpisů, zastavuje.",
    "Odůvodnění",
  ];
  return czUohsDocumentAst({
    paragraphs: paragraphs.map((text) => [{ text, bold: false }]),
    notes: [],
    court: "Úřad pro ochranu hospodářské soutěže",
    caseNumber: "ÚOHS-S45/2010/VZ-3657/2010/510/MCh",
    decisionDate: "2010-03-17",
    decisionType: "Usnesení",
    sourceUrl: "https://example.test/decision",
    documentUrl: undefined,
  });
};

import {
  type DocumentAst,
  type Inline,
  withProjectedPlainText,
} from "@stll/legal-ast/document-ast";

const text = (value: string): Inline => ({ type: "text", text: value });
const raised = (value: string): Inline => ({
  type: "superscript",
  children: [text(value)],
});
const note: Inline = {
  type: "superscript",
  role: "note-mark",
  children: [text("3)")],
};
const cell = (...inlines: Inline[]) => ({ inlines, plainText: "" });

export const scriptAct: DocumentAst = withProjectedPlainText({
  version: 1,
  source: {
    system: "sbirka",
    documentId: "radiation",
    webUrl: "https://sbirka.test/akt",
    printUrl: "https://sbirka.test/tisk",
  },
  metadata: {
    caseNumber: null,
    court: null,
    decisionDate: null,
    decisionType: null,
    ecli: null,
    keywords: [],
    statutes: [],
  },
  blocks: [
    {
      id: "par_5a",
      anchorId: "par_5a",
      type: "heading",
      level: 1,
      ...cell(text("§ 5a")),
    },
    {
      id: "limits",
      anchorId: "par_5a-odst_1",
      type: "paragraph",
      ...cell(
        text("Aktivita 10"),
        raised("−6"),
        text(" Bq při 10"),
        raised("x−1"),
        text(" (dále jen „mez aktivity“)."),
      ),
    },
    {
      id: "annex",
      anchorId: "par_5a-table",
      type: "table",
      plainText: "",
      rows: [
        [
          cell(text("10"), raised("6")),
          cell(raised("222"), text("Rn")),
          cell(text("10"), raised("−6")),
          cell(text("10"), raised("2,6")),
        ],
      ],
    },
    {
      id: "gas",
      anchorId: "par_5a-odst_2",
      type: "paragraph",
      ...cell(
        text("CO"),
        { type: "subscript", children: [text("2")] },
        text(" plyn"),
        note,
        text(" 2026"),
        note,
      ),
    },
    {
      id: "article",
      anchorId: "cl_18",
      type: "heading",
      level: 1,
      ...cell(text("Čl. 18"), raised("3a")),
    },
  ],
});

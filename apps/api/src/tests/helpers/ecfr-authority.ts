import type { DocumentAst } from "@stll/legal-ast/document-ast";

// Excerpt of render-17-240.10b-5.html. The section-authority paragraph
// follows the rule and precedes the source citation in the publisher's HTML.
const heading = "§ 240.10b-5 Employment of manipulative and deceptive devices.";
const body = "in connection with the purchase or sale of any security.";
const authority = "(Sec. 10; 48 Stat. 891; 15 U.S.C. 78j)";
export const ecfrAuthority = {
  version: 1,
  source: {
    system: "us-ecfr",
    documentId: "17-240.10b-5",
    webUrl: "https://www.ecfr.gov/on/2026-10-01/title-17/section-240.10b-5",
    printUrl: "",
  },
  metadata: {
    caseNumber: null,
    ecli: null,
    court: null,
    decisionDate: null,
    decisionType: null,
    keywords: [],
    statutes: [],
  },
  blocks: [
    {
      type: "heading",
      role: "decision-title",
      level: 1,
      id: "title",
      anchorId: "title",
      plainText: heading,
      inlines: [{ type: "text", text: heading }],
    },
    {
      type: "paragraph",
      id: "rule",
      anchorId: "rule",
      plainText: body,
      inlines: [{ type: "text", text: body }],
    },
    {
      type: "paragraph",
      role: "apparatus",
      id: "authority",
      anchorId: "authority",
      plainText: authority,
      inlines: [{ type: "text", text: authority }],
    },
  ],
} satisfies DocumentAst;

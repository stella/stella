import { panic, Result } from "better-result";
import { expect, test } from "bun:test";

import type { DocumentAst } from "@stll/legal-ast/document-ast";

import { readDecision } from "./case-law";
import { plainTextBlocks, readerBlocks } from "./decision-document";
import { decisionPage } from "./decision-page";

const note = "Publisher 📖 headnote: § 1 applies.";
const judgment = "The judgment cites 2 Cdo 2/2020.";
const ast = (body: boolean): DocumentAst => ({
  version: 1,
  source: {
    system: "fixture",
    documentId: "fixture",
    webUrl: "https://example.test/decision",
    printUrl: "",
  },
  metadata: {
    caseNumber: "1 Cdo 1/2026",
    court: "Nejvyšší soud",
    ecli: null,
    decisionDate: null,
    decisionType: null,
    keywords: [],
    statutes: [],
  },
  blocks: [
    {
      type: "paragraph",
      role: "headnotes",
      id: "publisher-note",
      anchorId: "publisher-note",
      plainText: note,
      inlines: [{ type: "text", text: note }],
    },
    ...(body
      ? [
          {
            type: "paragraph" as const,
            id: "judgment",
            anchorId: "judgment",
            plainText: judgment,
            inlines: [{ type: "text" as const, text: judgment }],
          },
        ]
      : []),
  ],
});
const labels = {
  headnote: "Headnote",
  openSource: "Source",
  textUnavailable: "Body unavailable",
};
const scenarios = [
  { name: "top matter", ast: ast(false), fulltext: null, available: false },
  { name: "plaintext", ast: null, fulltext: judgment, available: true },
  {
    name: "top matter and plaintext",
    ast: ast(false),
    fulltext: judgment,
    available: true,
  },
  {
    name: "structured body and plaintext",
    ast: ast(true),
    fulltext: judgment,
    available: true,
  },
  { name: "neither", ast: null, fulltext: null, available: false },
] as const;

test.each(scenarios)(
  "mobile public response → page: $name",
  async (scenario) => {
    const response = {
      id: "00000000-0000-7000-8000-000000000001",
      caseNumber: "1 Cdo 1/2026",
      caseNumberType: "case-number",
      court: "Nejvyšší soud",
      country: "CZE",
      language: "cs",
      sourceUrl: "https://example.test/decision",
      documentAst: scenario.ast,
      fulltext: scenario.fulltext,
    };
    const result = await readDecision({
      decisionId: response.id,
      serverUrl: "https://example.test",
      fetch: async () => await Promise.resolve(Response.json(response)),
    });
    if (Result.isError(result)) {
      panic("Expected the public mobile response to parse");
    }
    const page = decisionPage({
      decision: result.value,
      decided: null,
      labels,
    });
    expect(page.bodyUnavailable).toBe(!scenario.available);
    expect(JSON.stringify(page.blocks).includes(judgment)).toBe(
      scenario.available,
    );
    const oldBlocks =
      scenario.ast === null
        ? plainTextBlocks(scenario.fulltext ?? "")
        : readerBlocks(scenario.ast.blocks, response.sourceUrl);
    if (
      scenario.ast === null ||
      scenario.name === "structured body and plaintext"
    ) {
      expect(page.blocks).toEqual(oldBlocks);
    } else {
      expect(page.blocks.slice(0, oldBlocks.length)).toEqual(oldBlocks);
      expect(JSON.stringify(page.blocks)).toContain(note);
    }
  },
);

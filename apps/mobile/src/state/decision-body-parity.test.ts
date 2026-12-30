import { panic, Result } from "better-result";
import { expect, test } from "bun:test";

import { DECISION_BODY_UNAVAILABLE_REASON } from "@stll/api-contract/case-law-text-field";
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
  courtSentencesReadFailed: "Sentences unreadable",
  openSource: "Source",
  textUnavailable: "Body unavailable",
};
const lateCaption = ast(true);
lateCaption.blocks.reverse();

const scenarios = [
  ...[null, "Fallback copy"].map((fulltext) => ({
    name: "late publisher paragraph",
    ast: lateCaption,
    fulltext,
    available: true,
  })),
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
    expect(page.blocks.length === 0).toBe(scenario.name === "neither");
    expect(JSON.stringify(page.blocks).includes(judgment)).toBe(
      scenario.available,
    );
    const oldBlocks =
      scenario.ast === null
        ? plainTextBlocks(scenario.fulltext ?? "")
        : readerBlocks(scenario.ast.blocks, response.sourceUrl);
    if (
      scenario.ast === null ||
      scenario.name === "structured body and plaintext" ||
      scenario.name === "late publisher paragraph"
    ) {
      expect(page.blocks).toEqual(oldBlocks);
    } else {
      expect(page.blocks.slice(0, oldBlocks.length)).toEqual(oldBlocks);
      expect(JSON.stringify(page.blocks)).toContain(note);
    }
  },
);

const legacyBlocks = [
  {
    type: "paragraph",
    id: "legacy-publisher-note",
    role: "headnotes",
    inlines: [{ type: "text", text: note }],
  },
  {
    type: "paragraph",
    id: "legacy-body",
    inlines: [{ type: "text", text: judgment }],
  },
];

test.each([
  { name: "loose body", blocks: legacyBlocks },
  { name: "loose headnote", blocks: legacyBlocks.slice(0, 1) },
  { name: "empty loose envelope", blocks: [] },
  { name: "unsupported loose blocks", blocks: [{ type: "unsupported" }] },
])("mobile preserves the accepted envelope: $name", async ({ blocks }) => {
  const response = {
    id: "00000000-0000-7000-8000-000000000001",
    caseNumber: "1 Cdo 1/2026",
    court: "Nejvyšší soud",
    country: "CZE",
    sourceUrl: "https://example.test/decision",
    documentAst: { blocks },
    fulltext: "An alternative plaintext body.",
  };
  const result = await readDecision({
    decisionId: response.id,
    serverUrl: "https://example.test",
    fetch: async () => await Promise.resolve(Response.json(response)),
  });
  if (Result.isError(result)) {
    panic("Expected the previously accepted envelope to parse");
  }
  expect(result.value.documentAst).toBeNull();
  const page = decisionPage({ decision: result.value, decided: null, labels });
  const previous = readerBlocks(blocks, response.sourceUrl);
  expect(page.blocks).toEqual(
    previous.length > 0 ? previous : plainTextBlocks(response.fulltext),
  );
  expect(page.blocks.length).toBeGreaterThan(0);
});

test.each([
  { reason: DECISION_BODY_UNAVAILABLE_REASON.pending, message: "Body pending" },
  {
    reason: DECISION_BODY_UNAVAILABLE_REASON.readFailed,
    message: "Body read failed",
  },
  {
    reason: DECISION_BODY_UNAVAILABLE_REASON.unavailable,
    message: labels.textUnavailable,
  },
  {
    reason: DECISION_BODY_UNAVAILABLE_REASON.withheld,
    message: "Body kept back by the source's terms",
  },
  {
    reason: DECISION_BODY_UNAVAILABLE_REASON.leftCorpus,
    message: "Decision no longer here",
  },
])(
  "mobile consumes optional typed availability: $reason",
  async ({ reason, message }) => {
    const result = await readDecision({
      decisionId: "availability",
      serverUrl: "https://example.test",
      fetch: async () =>
        Response.json({
          id: "availability",
          caseNumber: "1 Cdo 1/2026",
          court: "Synthetic Court",
          country: "CZE",
          documentAst: null,
          fulltext: null,
          bodyUnavailableReason: reason,
        }),
    });
    if (Result.isError(result)) {
      panic("Expected the null document envelope to parse");
    }
    const page = decisionPage({
      decision: result.value,
      decided: null,
      labels: {
        ...labels,
        textPending: "Body pending",
        textReadFailed: "Body read failed",
        textWithheld: "Body kept back by the source's terms",
        textLeftCorpus: "Decision no longer here",
      },
    });
    expect(page.bodyUnavailableReason).toBe(reason);
    expect(page.unavailable).toBe(message);
    expect(page.blocks).toEqual([]);
  },
);

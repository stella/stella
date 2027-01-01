import { panic, Result } from "better-result";
import { afterAll, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import type { SelectedFields } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pglite";
import * as v from "valibot";

import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import { decisionReaderTextPieces } from "@stll/decision-reader/reader-text-pieces.logic";
import {
  type DocumentAst,
  parseDocumentAst,
} from "@stll/legal-ast/document-ast";
import { placeReaderMarks } from "@stll/legal-ast/reader-text-quote";
import { createTestState } from "@stll/test-state";

import { envBase } from "@/api/env-base";
import type { SafeId } from "@/api/lib/branded-types";
import type { CaseLawPublicReadTransaction } from "@/api/lib/case-law-public-read-db";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";
import { mobilePageOf } from "@/api/tests/helpers/decision-mobile-response";

// The shared preload disables corpus reads; this file reads through the
// corpus. No response or storage helper is mocked.
const testState = createTestState({ file: import.meta.path, config: envBase });
testState.setConfig("CORPUS_STORAGE_MODE", "dual-write");
const { databaseRelations } = await import("@/api/db/database-relations");
const { caseLawDecisions, caseLawSources, caseLawDecisionMassime } =
  await import("@/api/db/schema");
const { resolvedDecisionBodyOf } =
  await import("@/api/lib/case-law/decision-body-payload");
const { readDecisionHandler } =
  await import("@/api/handlers/case-law/decisions/get");
const { decisionDocumentState, readGatedDecisionWithDocument } =
  await import("@/api/handlers/case-law/decisions/get-deferred-document");
const { withTransientDocument } =
  await import("@/api/handlers/case-law/decisions/transient-document");
const { projectDecisionReader, readDecisionSuccessResponseSchema } =
  await import("@/api/handlers/case-law/decisions/read-response");
const { createSafeId } = await import("@/api/lib/branded-types");
const { caseLawPublicReadDb } =
  await import("@/api/lib/case-law-public-read-db");
const { withRedistributableSubject } =
  await import("@/api/lib/case-law/public-subject");
const { READ_CASE_LAW_DECISION_PROJECTION } =
  await import("@/api/lib/chat/projections");
const { writeCorpusDocument } =
  await import("@/api/lib/legal-search/corpus-storage");
const { STELLA_TOOL_SET } = await import("@/api/mcp/stella-tools");
const { caseLawSourceRow } =
  await import("@/api/tests/helpers/case-law-source-row");
const { startFakeS3 } = await import("@/api/tests/helpers/fake-s3");
const { mcpToolHandler } = await import("@/api/tests/helpers/mcp-tool-args");
const { asTestRaw } = await import("@/api/tests/helpers/test-tool-set");
const { createTestPglite, withPublicLawReaderRole } =
  await import("@/api/tests/pglite-test-db");

// The web app's own rule for a page that may be kept. Imported by URL, as only
// the runtime resolves its `@/` imports; its shape is checked where it loads.
const webAnswer: unknown = await import(
  new URL(
    "../../../../../web/src/features/case-law/decision-answer.logic.ts",
    import.meta.url,
  ).href
);
const isFunction = (value: unknown): value is (input: unknown) => unknown =>
  typeof value === "function";
/** What the web page makes of a decision as it arrives over HTTP. */
const webDocumentAnswer = async (
  response: ReturnType<typeof projectDecisionReader>,
) => {
  if (
    typeof webAnswer !== "object" ||
    webAnswer === null ||
    !("decisionDocumentAnswer" in webAnswer) ||
    !isFunction(webAnswer.decisionDocumentAnswer)
  ) {
    return panic("The web app no longer exports decisionDocumentAnswer");
  }
  return webAnswer.decisionDocumentAnswer(await Response.json(response).json());
};

const sourceId = createSafeId<"caseLawSource">();
const headnote = "Publisher 📖 headnote: § 1 applies.";
const judgment = "The court gives its reasons in this judgment.";
const ast = (body: boolean): DocumentAst => ({
  version: 1,
  source: {
    system: "fixture",
    documentId: "publisher-document",
    webUrl: "",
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
      plainText: headnote,
      inlines: [{ type: "text", text: headnote }],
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

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof makeDb>;
let store: ReturnType<typeof startFakeS3>;
const makeDb = (connection: Awaited<ReturnType<typeof createTestPglite>>) =>
  drizzle({ client: connection, relations: databaseRelations });
const readPublic = async <T>(
  read: (tx: CaseLawPublicReadTransaction) => Promise<T>,
) =>
  await withPublicLawReaderRole(
    db,
    async (tx) => await read(asTestRaw<CaseLawPublicReadTransaction>(tx)),
  );
const caseLawDb = Object.assign(readPublic, caseLawPublicReadDb);
const read = async (id: SafeId<"caseLawDecision">) => {
  const response = await withRedistributableSubject(
    caseLawDb,
    "pages",
    { kind: "id", id },
    async (subject) => await readDecisionHandler({ subject }),
  );
  if (response === null || !("bodySource" in response)) {
    return panic("Expected a public decision response");
  }
  expect(
    v.safeParse(
      readDecisionSuccessResponseSchema,
      projectDecisionReader(response),
    ).success,
  ).toBe(true);
  return response;
};

// timeout: constructing the embedded database and its role policies is bounded setup, not a request wait.
testState.beforeAll(async () => {
  client = await createTestPglite();
  db = makeDb(client);
  store = startFakeS3();
  await db
    .insert(caseLawSources)
    .values(caseLawSourceRow({ id: sourceId, adapterKey: ADAPTER_KEYS.CZ_NS }));
}, 120_000);
afterAll(async () => {
  store.stop();
  await client.close();
});

test("metadata headnote remains visible when no document body was published", async () => {
  const id = createSafeId<"caseLawDecision">();
  await db.insert(caseLawDecisions).values({
    id,
    sourceId,
    caseNumber: "1 Cdo 1/2026",
    court: "Synthetic Court",
    country: "CZE",
    language: "cs",
    metadata: { legalSentence: headnote },
  });
  const response = await read(id);
  expect(response.hasDocument).toBe(false);
  expect(response.bodyUnavailableReason).toBe("absent");
  expect(decisionDocumentState(response, false)).toBe("unavailable");
  expect(
    decisionReaderTextPieces(response).some((piece) => piece.text === headnote),
  ).toBe(true);
  const mobile = await mobilePageOf(projectDecisionReader(response));
  expect(mobile.page.headnote?.text).toBe(headnote);
  expect(mobile.page.bodyUnavailableReason).toBe("absent");
});

const cases = [
  { shape: "top matter", ast: ast(false), text: "", reason: "emptyPayload" },
  { shape: "plaintext", ast: {}, text: judgment, reason: null },
  {
    shape: "unreadable plaintext alone",
    ast: {},
    text: judgment,
    reason: "readFailed",
  },
  {
    shape: "top matter and plaintext",
    ast: ast(false),
    text: judgment,
    reason: null,
  },
  {
    shape: "top matter with unreadable plaintext",
    ast: ast(false),
    text: "",
    reason: "readFailed",
  },
  {
    shape: "structured body and plaintext",
    ast: ast(true),
    text: judgment,
    reason: undefined,
  },
  { shape: "neither", ast: null, text: null, reason: "absent" },
  { shape: "unreadable", ast: null, text: null, reason: "readFailed" },
] as const;

test.each(cases)(
  "real response and reader projection: $shape",
  async (scenario) => {
    const id = createSafeId<"caseLawDecision">();
    let pointers:
      | {
          textS3Key: string;
          normalizedS3Key: string;
          astS3Key: string;
          contentHash: string;
        }
      | undefined;
    if (scenario.ast !== null) {
      const stored = await writeCorpusDocument({
        documentId: id,
        jurisdiction: "CZE",
        text: scenario.text,
        sections: [],
        ast: scenario.ast,
        stored: null,
      });
      if (Result.isError(stored) || stored.value.type !== "written") {
        panic("Expected a stored fixture document");
      }
      const { written } = stored.value;
      pointers = {
        textS3Key: written.textKey,
        normalizedS3Key: written.sectionsKey,
        astS3Key: written.astKey,
        contentHash: written.contentHash,
      };
      if (
        scenario.shape === "top matter with unreadable plaintext" ||
        scenario.shape === "unreadable plaintext alone"
      ) {
        pointers.textS3Key = `${id}/unreadable-text.zst`;
      }
    } else if (scenario.shape === "unreadable") {
      pointers = {
        textS3Key: `${id}/text.zst`,
        normalizedS3Key: `${id}/sections.zst`,
        astS3Key: `${id}/ast.zst`,
        contentHash: "a".repeat(64),
      };
    }
    await db.insert(caseLawDecisions).values({
      id,
      sourceId,
      caseNumber: "1 Cdo 1/2026",
      court: "Nejvyšší soud",
      country: "CZE",
      language: "cs",
      documentUrl:
        scenario.shape === "neither"
          ? null
          : "https://example.test/decision.pdf",
      ...pointers,
    });
    const before = store.requests.length;
    const response = await read(id);
    // Every baseline fixture retains its selected structured paragraphs,
    // including formal anchors and publisher text, before any body addition.
    expect(parseDocumentAst(response.documentAst)?.blocks ?? null).toEqual(
      parseDocumentAst(scenario.ast)?.blocks ?? null,
    );
    if (scenario.shape === "structured body and plaintext") {
      expect(response.fulltext).toBeNull();
    }
    expect(resolvedDecisionBodyOf(response)).toBeDefined();
    expect(response.bodyUnavailableReason).toBe(scenario.reason);
    // Pointer-based legacy presence is deliberately independent of rendered truth.
    expect(response.hasDocument).toBe(scenario.shape !== "neither");
    expect(response.documentUnavailable).toBe(false);
    const nothingRead =
      scenario.shape === "unreadable" ||
      scenario.shape === "unreadable plaintext alone";
    expect(response.documentPending).toBe(nothingRead);
    expect(response.documentReadFailed).toBe(nothingRead);
    expect(await webDocumentAnswer(projectDecisionReader(response))).toBe(
      scenario.reason === "readFailed" ? "degraded" : "complete",
    );
    const mobile = await mobilePageOf(projectDecisionReader(response));
    expect(mobile.page.bodyUnavailableReason).toBe(scenario.reason);
    expect(JSON.stringify(mobile.page.blocks).includes(judgment)).toBe(
      scenario.reason === null || scenario.reason === undefined,
    );
    if (
      scenario.shape === "plaintext" ||
      scenario.shape === "structured body and plaintext"
    ) {
      expect(mobile.page.blocks).toEqual(mobile.previousBlocks);
    } else {
      expect(mobile.page.blocks.slice(0, mobile.previousBlocks.length)).toEqual(
        mobile.previousBlocks,
      );
    }
    const pieces = decisionReaderTextPieces(response);
    expect(pieces.some(({ text }) => text === judgment)).toBe(
      scenario.reason === null || scenario.reason === undefined,
    );
    if (
      scenario.shape === "plaintext" ||
      scenario.shape === "structured body and plaintext"
    ) {
      expect(pieces).toEqual(
        decisionReaderTextPieces({
          ...response,
          documentAst: scenario.ast,
          fulltext: scenario.shape === "plaintext" ? scenario.text : null,
        }),
      );
    }
    expect(pieces.some(({ text }) => text === headnote)).toBe(
      scenario.ast !== null && "blocks" in scenario.ast,
    );
    const storedPointers = pointers;
    if (
      storedPointers !== undefined &&
      scenario.ast !== null &&
      "blocks" in scenario.ast
    ) {
      const requests = store.requests.slice(before);
      expect(
        requests.filter(
          ({ method, key }) =>
            method === "GET" && key === storedPointers.textS3Key,
        ),
      ).toHaveLength(
        scenario.shape === "structured body and plaintext" ? 0 : 1,
      );
      expect(
        requests.filter(
          ({ method, key }) =>
            method === "GET" && key === storedPointers.normalizedS3Key,
        ),
      ).toHaveLength(0);
    }
    const hasBody = scenario.reason === null || scenario.reason === undefined;
    expect(decisionDocumentState(response, false)).toBe(
      hasBody ? "available" : "unavailable",
    );

    const result = await mcpToolHandler(
      STELLA_TOOL_SET,
      "read_case_law_decision",
    )({
      args: { decision_ids: [id], include: [] },
      context: asTestRaw<AuthorizedMcpRequestContext>({
        testDependencies: {
          readGatedDecisionWithDocument: async (
            options: Parameters<typeof readGatedDecisionWithDocument>[0],
          ) => {
            const selected = await readGatedDecisionWithDocument({
              ...options,
              caseLawDb,
            });
            if (selected !== null && "caseNumber" in selected) {
              expect(resolvedDecisionBodyOf(selected)).toBeDefined();
            }
            return selected;
          },
          readsSharedPublicLawCorpus: () => false,
        },
      }),
    });
    expect("status" in result && result.status).toBe("success");
    if (!("status" in result) || result.status !== "success") {
      panic("Expected a real MCP projection");
    }
    const item = v.parse(READ_CASE_LAW_DECISION_PROJECTION, result.data)
      .items[0];
    expect(item).toHaveProperty("decision");
    if (!hasBody) {
      expect(item).toHaveProperty(
        "decision.bodyUnavailableReason",
        scenario.reason,
      );
      expect(JSON.stringify(item)).toContain("textUnavailableReason");
    } else {
      expect(JSON.stringify(item)).toContain(judgment);
      expect(JSON.stringify(item)).not.toContain("textUnavailableReason");
      if (scenario.reason === undefined) {
        expect(item).not.toHaveProperty("decision.bodyUnavailableReason");
      }
    }
  },
);

test.each(
  cases.filter(
    ({ shape }) =>
      shape !== "unreadable" &&
      shape !== "unreadable plaintext alone" &&
      shape !== "top matter with unreadable plaintext",
  ),
)("hydrated response and reader projection: $shape", async (scenario) => {
  const id = createSafeId<"caseLawDecision">();
  await db.insert(caseLawDecisions).values({
    id,
    sourceId,
    caseNumber: "1 Cdo 1/2026",
    court: "Nejvyšší soud",
    country: "CZE",
    language: "cs",
  });
  const stored = await read(id);
  const hydrated = await withTransientDocument(stored, {
    documentAst: scenario.ast,
    fulltext: scenario.text,
  });
  expect(
    v.safeParse(
      readDecisionSuccessResponseSchema,
      projectDecisionReader(hydrated),
    ).success,
  ).toBe(true);
  const legacyHydration =
    scenario.shape === "plaintext" ||
    scenario.shape === "structured body and plaintext";
  const hasBody = scenario.reason === null || scenario.reason === undefined;
  if (legacyHydration) {
    expect(hydrated).not.toHaveProperty("bodyUnavailableReason");
    expect(decisionReaderTextPieces(hydrated)).toEqual(
      decisionReaderTextPieces({
        ...hydrated,
        documentAst: scenario.ast,
        fulltext: scenario.shape === "plaintext" ? scenario.text : null,
      }),
    );
  } else {
    expect(hydrated.bodyUnavailableReason).toBe(
      hasBody ? null : "emptyPayload",
    );
  }
  expect(hydrated.hasDocument).toBe(true);
  expect(hydrated.documentPending).toBe(false);
  expect(hydrated.documentReadFailed).toBe(stored.documentReadFailed);
  expect(hydrated.documentUnavailable).toBe(stored.documentUnavailable);
  expect(
    decisionReaderTextPieces(hydrated).some(({ text }) => text === judgment),
  ).toBe(hasBody);
  expect(decisionDocumentState(hydrated, false)).toBe(
    hasBody ? "available" : "unavailable",
  );
});

test("hydration retains plaintext and a saved host headnote selector", async () => {
  const id = createSafeId<"caseLawDecision">();
  await db.insert(caseLawDecisions).values({
    id,
    sourceId,
    caseNumber: "1 Cdo 1/2026",
    court: "Nejvyšší soud",
    country: "CZE",
    language: "cs",
    documentAst: ast(false),
  });
  const stored = await read(id);
  const selector = Object.freeze({
    blockAnchorId: "publisher-note",
    startOffset: headnote.indexOf("§ 1"),
    endOffset: headnote.indexOf("§ 1") + "§ 1".length,
    quote: "§ 1",
    quotePrefix: headnote.slice(0, headnote.indexOf("§ 1")),
    quoteSuffix: headnote.slice(headnote.indexOf("§ 1") + "§ 1".length),
  });
  const before = placeReaderMarks([selector], decisionReaderTextPieces(stored));
  const hydrated = await withTransientDocument(stored, {
    documentAst: ast(false),
    fulltext: judgment,
  });
  const after = placeReaderMarks(
    [selector],
    decisionReaderTextPieces(hydrated),
  );
  expect(hydrated.fulltext).toBe(judgment);
  expect(hydrated.hasDocument).toBe(true);
  expect(hydrated.bodyUnavailableReason).toBeNull();
  expect(after).toEqual(before);
  expect(after.placed).toEqual([selector]);
  const piece = decisionReaderTextPieces(hydrated).find(
    ({ anchorId }) => anchorId === selector.blockAnchorId,
  );
  expect(piece?.text.slice(selector.startOffset, selector.endOffset)).toBe(
    "§ 1",
  );
});

test("hydration never replaces an already selected nonempty document's publisher paragraphs", async () => {
  const id = createSafeId<"caseLawDecision">();
  await db.insert(caseLawDecisions).values({
    id,
    sourceId,
    caseNumber: "1 Cdo 1/2026",
    court: "Nejvyšší soud",
    country: "CZE",
    language: "cs",
    documentAst: ast(false),
  });
  const stored = await read(id);
  const selected = ast(true);
  selected.blocks[0] = {
    type: "paragraph",
    role: "headnotes",
    id: "selected-note",
    anchorId: "publisher-note",
    plainText: "Previously selected publisher note.",
    inlines: [{ type: "text", text: "Previously selected publisher note." }],
  };
  const hydrated = await withTransientDocument(stored, {
    documentAst: selected,
    fulltext: "An unused plaintext copy.",
  });
  expect(decisionReaderTextPieces(hydrated)).toEqual(
    decisionReaderTextPieces({
      ...hydrated,
      documentAst: selected,
      fulltext: null,
    }),
  );
  expect(hydrated.fulltext).toBeNull();
});

test("a reserved publisher identity retains its stored and hydrated host output", async () => {
  const id = createSafeId<"caseLawDecision">();
  const raw = ast(false);
  raw.blocks = raw.blocks.map((block) => ({
    ...block,
    id: "fulltext:0",
    anchorId: "fulltext:0",
  }));
  await db.insert(caseLawDecisions).values({
    id,
    sourceId,
    caseNumber: "1 Cdo 1/2026",
    court: "Nejvyšší soud",
    country: "CZE",
    language: "cs",
    documentAst: raw,
    fulltext: judgment,
  });
  const stored = await read(id);
  const hydrated = await withTransientDocument(stored, {
    documentAst: raw,
    fulltext: judgment,
  });
  for (const response of [stored, hydrated]) {
    expect(response.hasDocument).toBe(true);
    expect(response.documentReadFailed).toBe(false);
    expect(response.fulltext).toBeNull();
    expect(parseDocumentAst(response.documentAst)?.blocks).toEqual(raw.blocks);
    expect(decisionReaderTextPieces(response)).toEqual(
      raw.blocks.map(({ anchorId, plainText }) => ({
        // A headnote is a mark on the legal sentence or the summary field.
        kind: {
          fields: ["supplement-legal-sentence", "supplement-summary"],
        },
        anchorId,
        text: plainText,
      })),
    );
  }
});

test("an empty stored AST retains a publisher summary without inventing a judgment", async () => {
  const id = createSafeId<"caseLawDecision">();
  await db.insert(caseLawDecisions).values({
    id,
    sourceId,
    caseNumber: "1 Cdo 1/2026",
    court: "Synthetic Court",
    country: "CZE",
    language: "cs",
    documentAst: {},
    metadata: { summary: headnote },
  });
  const response = await read(id);
  expect(response.documentAst).toBeNull();
  expect(response.bodyUnavailableReason).toBe("unavailable");
  expect(response.fulltext).toBeNull();
  const mobile = await mobilePageOf(projectDecisionReader(response));
  expect(mobile.page.headnote?.text).toBe(headnote);
  expect(mobile.page.blocks).toEqual([]);
  expect(mobile.page.bodyUnavailableReason).toBe("unavailable");
});

const provisionTool = () => {
  const context = asTestRaw<AuthorizedMcpRequestContext>({
    testDependencies: {
      readGatedDecisionWithDocument: async (
        options: Parameters<typeof readGatedDecisionWithDocument>[0],
      ) => await readGatedDecisionWithDocument({ ...options, caseLawDb }),
      readsSharedPublicLawCorpus: () => false,
    },
  });
  const tool = mcpToolHandler(STELLA_TOOL_SET, "read_case_law_decision");
  return { tool, context };
};
const expectBothProjections = async (
  id: SafeId<"caseLawDecision">,
  expected: unknown,
) => {
  const { tool, context } = provisionTool();
  const response = await tool({
    args: { decision_ids: [id], include: ["metadata"] },
    context,
  });
  if (!("status" in response) || response.status !== "success") {
    return panic("Missing MCP response");
  }
  const item = v.parse(READ_CASE_LAW_DECISION_PROJECTION, response.data)
    .items[0];
  expect(item).toMatchObject({
    decision: { provisionQuotations: expected },
  });
  const result = await withRedistributableSubject(
    caseLawDb,
    "pages",
    { kind: "id", id },
    async (subject) =>
      await readDecisionHandler({ subject, provisionDemand: "reader" }),
  );
  if (!result || !("bodySource" in result)) {
    return panic("Missing reader response");
  }
  expect(projectDecisionReader(result)).toMatchObject({
    provisionQuotations: expected,
  });
  return result;
};

test("the decision handler projects only citation storage keys before reader and MCP paging", async () => {
  const id = createSafeId<"caseLawDecision">();
  const span = { type: "unverified", leadStart: 3, clauseEnd: 9 };
  const stored = await writeCorpusDocument({
    documentId: id,
    jurisdiction: "CZE",
    text: "😀 Art. 2 written outside the AST",
    sections: [],
    ast: ast(true),
    stored: null,
  });
  if (Result.isError(stored) || stored.value.type !== "written") {
    panic("Expected stored decision");
  }
  const { written } = stored.value;
  await db.insert(caseLawDecisions).values({
    id,
    sourceId,
    caseNumber: "2 Cdo 2/2026",
    court: "Nejvyšší soud",
    country: "CZE",
    language: "cs",
    textS3Key: written.textKey,
    normalizedS3Key: written.sectionsKey,
    astS3Key: written.astKey,
    contentHash: written.contentHash,
    metadata: {
      provisionCitations: [span],
      archive: {
        year: 2026,
        provisionMentions: ["raw root"],
        decision: { year: 2025, provisionMentions: ["raw mentions"] },
        massime: [
          {
            massimaId: "m1",
            provisionMentions: ["raw child"],
            provisionCitations: [],
          },
        ],
      },
      italianArchive: {
        massimaCitationCount: 7,
        decision: { provisionMentions: ["hidden"] },
      },
    },
  });
  await db.insert(caseLawDecisionMassime).values({
    decisionId: id,
    massimaId: "1",
    payload: {
      testo: { text: "😀 Art. 7 private tail" },
      position: 0,
      provisionCitations: [
        span,
        { type: "parsed", text: "Art. 8" },
        span,
        { ...span, leadStart: 10 },
        { ...span, clauseEnd: 70_000 },
        span,
      ],
    },
  });
  const expected = {
    metadata: {
      archive: {
        year: 2026,
        provisionMentions: ["raw root"],
        decision: { year: 2025, provisionMentions: ["raw mentions"] },
        massime: [{ massimaId: "m1", provisionMentions: ["raw child"] }],
      },
      italianArchive: { decision: { provisionMentions: ["hidden"] } },
    },
    provisionQuotations: {
      items: [{ target: "decision", quotation: "Art. 2" }],
      quoted: 1,
      omitted: 0,
      unavailable: 7,
    },
  };
  const { tool, context } = provisionTool();
  const textGets = () =>
    store.requests.filter(
      ({ method, key }) => method === "GET" && key === written.textKey,
    ).length;
  const before = textGets();
  const args = { decision_ids: [id], max_chars: 5 };
  expect(await tool({ args: { ...args, include: [] }, context })).toMatchObject(
    { status: "success" },
  );
  expect(await tool({ args: { ...args, page: 2 }, context })).toMatchObject({
    status: "success",
  });
  expect(textGets()).toBe(before);
  const response = await tool({
    args: { ...args, page: 2, include: ["metadata"] },
    context,
  });
  if (!("status" in response) || response.status !== "success") {
    panic("Expected a paged MCP decision");
  }
  const item = v.parse(READ_CASE_LAW_DECISION_PROJECTION, response.data)
    .items[0];
  expect(item).toMatchObject({ decision: { page: 2, ...expected } });
  expect(JSON.stringify(item)).not.toContain("private tail");
  expect(JSON.stringify(item)).not.toContain("provisionCitations");
  expect(JSON.stringify(item)).not.toContain("leadStart");
  expect(textGets()).toBe(before + 1);
  const result = await withRedistributableSubject(
    caseLawDb,
    "pages",
    { kind: "id", id },
    async (subject) =>
      await readDecisionHandler({ subject, provisionDemand: "reader" }),
  );
  if (!result || !("bodySource" in result)) {
    panic("Expected a reader decision");
  }
  expect(result.fulltext).toBeNull();
  const projected = projectDecisionReader(result);
  expect(projected).toMatchObject(expected);
  expect(JSON.stringify(projected)).not.toContain("provisionCitations");
  expect(JSON.stringify(projected)).not.toContain("private tail");
  const privileges = await client.query(
    "SELECT has_any_column_privilege('stella_public_law_reader', 'case_law_decision_massime', 'SELECT') AS readable",
  );
  expect(privileges.rows).toEqual([{ readable: false }]);
});

test.each([false, true])(
  "a failed optional plaintext statement leaves the read transaction usable with AST body %s",
  async (hasBody) => {
    const id = createSafeId<"caseLawDecision">();
    await db.insert(caseLawDecisions).values({
      id,
      sourceId,
      caseNumber: "1 Cdo 1/2026",
      court: "Nejvyšší soud",
      country: "CZE",
      language: "cs",
      documentAst: ast(hasBody),
      metadata: {
        provisionCitations: [
          { type: "unverified", leadStart: 0, clauseEnd: 4 },
        ],
      },
    });
    let textAttempts = 0;
    let statementsAfterFailure = 0;
    // The plaintext column read fails with a real statement error.
    const failingPlaintext = (executor: CaseLawPublicReadTransaction) =>
      new Proxy(executor, {
        get: (target, property) => {
          if (property === "select") {
            return (fields: SelectedFields | undefined) => {
              if (fields === undefined) {
                return target.select();
              }
              if (Object.keys(fields).join(",") !== "fulltext") {
                return target.select(fields);
              }
              return {
                from: () => ({
                  where: () => ({
                    limit: async () => {
                      textAttempts++;
                      await target.execute(sql`select 1 / 0`);
                      return [];
                    },
                  }),
                }),
              };
            };
          }
          const value: unknown = Reflect.get(target, property, target);
          return value;
        },
      });
    const failingSupplement = Object.assign(
      async <T>(
        fn: (tx: CaseLawPublicReadTransaction) => Promise<T>,
      ): Promise<T> =>
        await readPublic(async (tx) => {
          const result = await fn(failingPlaintext(tx));
          // An aborted outer transaction would refuse this statement.
          await tx.execute(sql`select 1`);
          statementsAfterFailure += 1;
          return result;
        }),
      caseLawPublicReadDb,
    );
    const response = await withRedistributableSubject(
      failingSupplement,
      "pages",
      { kind: "id", id },
      async (subject) =>
        await readDecisionHandler({ subject, provisionDemand: "reader" }),
    );
    expect(textAttempts).toBe(1);
    expect(response).toMatchObject({
      provisionQuotations: { items: [], unavailable: 1 },
    });
    expect(statementsAfterFailure).toBe(1);
    expect(response !== null && "bodySource" in response).toBe(true);
  },
);

test("an unavailable collection clears the host before resolving decision offsets", async () => {
  const id = createSafeId<"caseLawDecision">();
  const collectionId = createSafeId<"caseLawSource">();
  await db.insert(caseLawSources).values(
    caseLawSourceRow({
      id: collectionId,
      adapterKey: ADAPTER_KEYS.CZ_NS_SBIRKA,
    }),
  );
  await db.insert(caseLawDecisions).values({
    id,
    sourceId: collectionId,
    caseNumber: "3 Cdo 3/2026",
    court: "Nejvyšší soud",
    country: "CZE",
    language: "cs",
    fulltext: "Suppressed host",
    sourceUrl: null,
    metadata: {
      provisionCitations: [{ type: "unverified", leadStart: 0, clauseEnd: 10 }],
    },
  });
  const result = await expectBothProjections(id, {
    items: [],
    quoted: 0,
    omitted: 0,
    unavailable: 1,
  });
  expect(result.fulltext).toBeNull();
  expect(JSON.stringify(result)).not.toContain("Suppressed");
});

test("readable host plaintext owns offsets even when the AST lookup fails", async () => {
  const id = createSafeId<"caseLawDecision">();
  const text = "Art. 2";
  await db.insert(caseLawDecisions).values({
    id,
    sourceId,
    caseNumber: "4 Cdo 4/2026",
    court: "Nejvyšší soud",
    country: "CZE",
    language: "cs",
    astS3Key: `${id}/absent-ast.zst`,
    contentHash: "a".repeat(64),
    fulltext: text,
    metadata: {
      publisherBlocked: Object.fromEntries(
        Array.from({ length: 32 }, (_, i) => [String(i), i]),
      ),
      provisionCitations: [
        { type: "unverified", leadStart: 0, clauseEnd: text.length },
      ],
    },
  });
  const result = await expectBothProjections(id, {
    items: [{ target: "decision", quotation: text }],
    quoted: 1,
    omitted: 0,
    unavailable: 0,
  });
  expect(result.fulltext).toBe(text);
  expect(
    store.requests.some(
      ({ key, method }) => method === "GET" && key === `${id}/absent-ast.zst`,
    ),
  ).toBe(true);
});

test("both projections reject split surrogate pairs before and after the quotation cap", async () => {
  const id = createSafeId<"caseLawDecision">();
  const whole = { type: "unverified", leadStart: 0, clauseEnd: 2 };
  await db.insert(caseLawDecisions).values({
    id,
    sourceId,
    caseNumber: "5 Cdo 5/2026",
    court: "Nejvyšší soud",
    country: "CZE",
    language: "cs",
    fulltext: "😀",
    metadata: {
      provisionCitations: [
        { ...whole, clauseEnd: 1 },
        whole,
        whole,
        whole,
        whole,
        { ...whole, leadStart: 1 },
        whole,
      ],
    },
  });
  await expectBothProjections(id, {
    items: Array.from({ length: 4 }, () => ({
      target: "decision",
      quotation: "😀",
    })),
    quoted: 4,
    omitted: 1,
    unavailable: 2,
  });
});

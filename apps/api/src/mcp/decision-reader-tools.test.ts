import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import type { DecisionBodySource } from "@stll/api-contract/case-law-body-source";
import { noDecisionReviewFound } from "@stll/api-contract/case-law-reviews";
import { PROVISION_LINK_STATUS_TYPES } from "@stll/api-contract/provision-link-status";
import type { SourceAttribution } from "@stll/api-contract/source-attribution";
import { blockSchema } from "@stll/legal-ast/document-ast";
import type { DocumentAst } from "@stll/legal-ast/document-ast";

import { status } from "@/api/http/status";
import {
  provisionMiss,
  structureMiss,
} from "@/api/lib/legal-search/legal-answer-basis";
import {
  brandPersistedCaseLawDecisionId,
  brandPersistedLegislationDocumentId,
} from "@/api/lib/safe-id-boundaries";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";
import {
  mcpToolHandler,
  type McpToolSetInput,
} from "@/api/tests/helpers/mcp-tool-args";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

import { APP_DECISION_BLOCKS_SCHEMA } from "./app-browser-contracts";
import {
  blocksDecisionOutput,
  openDecisionOutput,
  provisionPreviewOutput,
  READER_PAGE_MAX_CHARS,
} from "./decision-reader-contract";
import { DECISION_READER_TOOL_SET } from "./decision-reader-tools";
import { decodeReaderCursor } from "./decision-reader.logic";
import type { ReaderSource } from "./decision-reader.logic";
import { withDeprecatedOutputAliases } from "./deprecated-aliases";
import { getStaticMcpToolOutputContract } from "./static-tool-definitions";
import type { McpToolResponse } from "./tool-types";
import { serializeToolResult } from "./tool-utils";

const id = "af6c7d89-41ab-42ba-814e-b657703584eb";
const otherId = "af6c7d89-41ab-42ba-814e-b657703584ec";
/** The day the cited provision is read for. */
const AS_OF = "2026-06-01";
const documentId = brandPersistedLegislationDocumentId(
  "cc6c7d89-41ab-42ba-814e-b657703584eb",
);
const astOf = (count = 8): DocumentAst => ({
  version: 1,
  source: {
    system: "test",
    documentId: id,
    webUrl: "https://example.test/decision",
    printUrl: "",
  },
  metadata: {
    caseNumber: "1 Test 2026",
    ecli: null,
    court: "Test court",
    decisionDate: "2026-01-01",
    decisionType: null,
    keywords: [],
    statutes: [],
  },
  blocks: Array.from({ length: count }, (_, index) => ({
    type: "paragraph",
    id: `block-${index}`,
    anchorId: `court-${index}`,
    number: index + 48,
    inlines: [
      { type: "text", text: `Paragraph ${index + 48} ${"text ".repeat(600)}` },
    ],
    plainText: `Paragraph ${index + 48} ${"text ".repeat(600)}`,
  })),
});
const sourceOf = (
  ast = astOf(),
  textAccess: "readable" | "withheld" = "readable",
) =>
  ({
    status: "read",
    decision: {
      appealReviews: noDecisionReviewFound(),
      extractionWarnings: [],
      bodySource: { textSource: "host" },
      id: brandPersistedCaseLawDecisionId(id),
      caseNumberType: "case-number",
      courtAbbreviation: "ÚS",
      courtTier: "constitutional",
      caseNumber: "1 Test 2026",
      court: "Test court",
      country: "CZE",
      decisionDate: "2026-01-01",
      ecli: null,
      language: "cs",
      languageAlternates: [],
      slug: null,
    },
    textAccess,
    ast: textAccess === "readable" ? ast : null,
    citationAnchors: [
      {
        pieceId: "block-0",
        start: 0,
        end: 8,
        citationId: "citation",
        decisionId: otherId,
        url: "https://example.test/law/cze/cases/test/cited",
      },
    ],
    provisionStatus: { type: "pending" },
    provisionAnchors: [
      {
        pieceId: "block-0",
        start: 10,
        end: 16,
        url: "https://example.test/law/cze/statutes/fixture/v/2026-01-01#par_1-odst_1",
        provision: {
          document_id: documentId,
          anchor: "par_1",
          cited_anchor: "par_1-odst_1",
          as_of: AS_OF,
        },
      },
    ],
    referenceNextCursor: null,
  }) satisfies ReaderSource;
const contextWith = (
  testDependencies: NonNullable<
    AuthorizedMcpRequestContext["testDependencies"]
  >,
) => asTestRaw<AuthorizedMcpRequestContext>({ testDependencies });

type ReaderCall<TName extends string> = {
  args: McpToolSetInput<typeof DECISION_READER_TOOL_SET, TName>;
  context: AuthorizedMcpRequestContext;
};

// Registry handlers erase their data type; parsing through the published
// output schema restores it and asserts the contract on every call.
const typedResponse = async <TSchema extends v.GenericSchema>(
  pending: McpToolResponse | Promise<McpToolResponse>,
  output: TSchema,
) => {
  const response = await pending;
  if ("egress" in response) {
    throw new Error("Decision reader tools return data, not egress plans");
  }
  return response.status === "success"
    ? { status: "success" as const, data: v.parse(output, response.data) }
    : response;
};

const open = async (call: ReaderCall<"open_case_law_decision">) =>
  await typedResponse(
    mcpToolHandler(DECISION_READER_TOOL_SET, "open_case_law_decision")(call),
    openDecisionOutput,
  );
const blocks = async (call: ReaderCall<"read_case_law_decision_blocks">) =>
  await typedResponse(
    mcpToolHandler(
      DECISION_READER_TOOL_SET,
      "read_case_law_decision_blocks",
    )(call),
    blocksDecisionOutput,
  );
const preview = async (call: ReaderCall<"preview_cited_provision">) =>
  await typedResponse(
    mcpToolHandler(DECISION_READER_TOOL_SET, "preview_cited_provision")(call),
    provisionPreviewOutput,
  );

describe("decision reader tool contracts", () => {
  test("reader pages stay within one edition and the opening uses only the primary", async () => {
    const source = astOf(3);
    const otherBlocks = source.blocks.slice(1);
    const ast = {
      ...source,
      blocks: source.blocks.slice(0, 1),
      furtherEditions: [{ sourceRowId: "22", blocks: otherBlocks }],
    } satisfies DocumentAst;
    const context = contextWith({
      readDecisionReaderSource: async () => sourceOf(ast),
    });
    const args = { decision_id: id };
    const opened = await open({ args, context });
    expect(opened).toMatchObject({
      status: "success",
      data: { window: [{ anchorId: "court-0" }], truncated: true },
    });
    const first = await blocks({ args, context });
    if (
      first.status !== "success" ||
      first.data.content.status !== "available" ||
      !first.data.content.nextCursor
    ) {
      panic("Expected a second page");
    }
    expect(first.data.content.items).toEqual(ast.blocks);
    expect(first.data.content.otherEdition).toBeUndefined();
    const next = await blocks({
      args: { ...args, cursor: first.data.content.nextCursor },
      context,
    });
    expect(next).toMatchObject({
      status: "success",
      data: { content: { otherEdition: "22", items: otherBlocks } },
    });
  });
  test("reader outputs keep the decision's link as their one publisher link", async () => {
    const collection = {
      id: "af6c7d89-41ab-42ba-814e-b657703584ed",
      name: "Test collection",
      adapterKey: "cz-ns-sbirka",
      allowsDerivedAi: true,
    };
    const bodySource = {
      textSource: "collection",
      source: collection,
      sourceUrl: "https://example.test/collection",
      retrievedAt: "2026-01-01T00:00:00.000Z",
      extent: "complete",
      provenance: {
        coverage: "all",
        totalCount: 1,
        omittedCount: 0,
        records: [
          {
            extent: "complete",
            source: collection,
            sourceDocumentId: "post-1",
            sourceUrl: "https://example.test/collection/post-1",
            retrievedAt: null,
            contribution: "body",
          },
        ],
      },
    } satisfies DecisionBodySource;
    const base = sourceOf();
    const context = contextWith({
      readDecisionReaderSource: async () =>
        await Promise.resolve({
          ...base,
          decision: { ...base.decision, bodySource },
        }),
    });
    for (const result of [
      await open({ args: { decision_id: id }, context }),
      await blocks({ args: { decision_id: id }, context }),
    ]) {
      if (result.status !== "success") {
        throw new Error("Expected a reader output");
      }
      const serialized = JSON.stringify(result.data);
      expect(serialized).toContain('"bodySource"');
      expect(serialized).not.toContain('"sourceUrl"');
    }
  });
  test("the opening retains attribution across text access outcomes", async () => {
    const sourceAttribution = {
      publisher: "Landesarchiv",
      licence: "CC-BY-SA-4.0",
      adaptation: { type: "adapted" },
      exceptionNote: "Annexes excluded",
    } as const satisfies SourceAttribution;
    for (const base of [sourceOf(), sourceOf(astOf(), "withheld")]) {
      const context = contextWith({
        readDecisionReaderSource: async () => ({
          ...base,
          decision: { ...base.decision, sourceAttribution },
        }),
      });
      const result = await open({ args: { decision_id: id }, context });
      if (result.status !== "success") {
        panic("Expected a reader opening");
      }
      expect(result.data.metadata.sourceAttribution).toEqual(sourceAttribution);
      const page = await blocks({ args: { decision_id: id }, context });
      if (page.status !== "success") {
        panic("Expected a reader page");
      }
      expect(page.data.metadata).not.toHaveProperty("sourceAttribution");
    }
  });
  test("reader output schemas remain within the host schema budget", () => {
    const HOST_SCHEMA_MAX_CHARS = 4000;
    for (const output of Object.values(DECISION_READER_TOOL_SET.outputs)) {
      expect(JSON.stringify(output.outputSchema).length).toBeLessThan(
        HOST_SCHEMA_MAX_CHARS,
      );
    }
  });
  test("anchor page offsets reset across reference cursors and phase transitions", async () => {
    const source = sourceOf(astOf(1));
    const citationPages = [80, 7].map((count, page) =>
      Array.from({ length: count }, (_, index) => ({
        pieceId: `piece-${"x".repeat(800)}`,
        start: 0,
        end: 8,
        citationId: `citation-${page}-${index}`,
        decisionId: otherId,
        url: "https://example.test/law/cze/cases/test/cited",
      })),
    );
    const provisionPages = [3, 2].map((count, page) =>
      Array.from({ length: count }, (_, index) => ({
        pieceId: `provision-${page}-${index}`,
        start: 0,
        end: 8,
        url: "https://example.test/law/cze/statutes/fixture/v/2026-01-01#par_1-odst_1",
        provision: {
          document_id: documentId,
          anchor: `par_${page}_${index}`,
          cited_anchor: `par_${page}_${index}`,
          as_of: AS_OF,
        },
      })),
    );
    const reads = new Set<string>();
    const context = contextWith({
      readDecisionReaderSource: async ({ phase, referenceCursor }) => {
        reads.add(`${phase}:${referenceCursor ?? "first"}`);
        const page = referenceCursor === undefined ? 0 : 1;
        return {
          ...source,
          citationAnchors:
            phase === "citations" ? (citationPages.at(page) ?? []) : [],
          provisionAnchors:
            phase === "provisions" ? (provisionPages.at(page) ?? []) : [],
          referenceNextCursor:
            phase === "blocks" || page === 1 ? null : `${phase}-next`,
        };
      },
    });
    const citations: string[] = [];
    const provisions: string[] = [];
    const cursors = new Set<string>();
    let cursor: string | undefined;
    let completed = false;
    for (let page = 0; page < 30; page += 1) {
      const result = await blocks({
        args: { decision_id: id, ...(cursor === undefined ? {} : { cursor }) },
        context,
      });
      if (
        result.status !== "success" ||
        result.data.content.status !== "available"
      ) {
        throw new Error("Expected a bounded anchor page");
      }
      expect(JSON.stringify(result.data).length).toBeLessThanOrEqual(
        READER_PAGE_MAX_CHARS,
      );
      expect(v.safeParse(blocksDecisionOutput, result.data).success).toBe(true);
      // The reader parses what is actually sent: the serialized page as it
      // leaves the dispatcher, still inside the page bound.
      const served = withDeprecatedOutputAliases(
        "read_case_law_decision_blocks",
        serializeToolResult(
          result,
          getStaticMcpToolOutputContract(
            "read_case_law_decision_blocks",
            "advanced",
          ),
        ),
      );
      const sent = v.safeParse(
        APP_DECISION_BLOCKS_SCHEMA,
        served.structuredContent,
      );
      expect(sent.success).toBe(true);
      expect(
        JSON.stringify(served.structuredContent).length,
      ).toBeLessThanOrEqual(READER_PAGE_MAX_CHARS);
      citations.push(
        ...result.data.content.citationAnchors.map(
          (anchor) => anchor.citationId,
        ),
      );
      provisions.push(
        ...result.data.content.provisionAnchors.map(
          (anchor) => anchor.provision.anchor,
        ),
      );
      if (result.data.content.nextCursor === null) {
        completed = true;
        break;
      }
      expect(cursors.has(result.data.content.nextCursor)).toBe(false);
      cursors.add(result.data.content.nextCursor);
      cursor = result.data.content.nextCursor;
    }
    expect(completed).toBe(true);
    expect(citations).toEqual(
      citationPages.flat().map((anchor) => anchor.citationId),
    );
    expect(provisions).toEqual(
      provisionPages.flat().map((anchor) => anchor.provision.anchor),
    );
    expect([...reads]).toEqual([
      "blocks:first",
      "citations:first",
      "citations:citations-next",
      "provisions:first",
      "provisions:provisions-next",
    ]);
  });
  test("opening uses court numbers and a canonical web fragment with a small schema-valid result", async () => {
    const context = contextWith({
      readDecisionReaderSource: async () => sourceOf(),
    });
    const result = await open({
      args: { decision_id: id, paragraphs: "48–49" },
      context,
    });
    expect(result.status).toBe("success");
    if (result.status !== "success") {
      throw new Error("Expected a decision opening result");
    }
    expect(v.safeParse(openDecisionOutput, result.data).success).toBe(true);
    if (result.data.status !== "available") {
      throw new Error("Expected an available decision");
    }
    expect(result.data.window.map((item) => item.anchorId)).toEqual([
      "court-0",
      "court-1",
    ]);
    expect(result.data.metadata.url).toEndWith("#par=48-49");
    expect(JSON.stringify(result.data).length).toBeLessThan(12_000);
    expect(result.data).not.toHaveProperty("items");
  });
  test("all range and identifier rejections are typed before reading", async () => {
    let reads = 0;
    const context = contextWith({
      readDecisionReaderSource: async () => {
        reads += 1;
        return sourceOf();
      },
    });
    for (const args of [
      { decision_id: "invalid" },
      { decision_id: id, paragraphs: "49-48" },
      { decision_id: id, paragraphs: "1-501" },
    ]) {
      const result = await open({ args, context });
      expect(result.status).toBe("error");
      if (result.status === "error" && result.error.type === "structured") {
        expect(result.error.code).toBe("validation_error");
      }
    }
    expect(reads).toBe(0);
    const absent = await open({
      args: { decision_id: id, paragraphs: "1" },
      context,
    });
    expect(absent.status).toBe("error");
    if (absent.status === "error" && absent.error.type === "structured") {
      expect(absent.error.code).toBe("not_found");
      expect(absent.error.legalAnswer?.basis.read).toBe("document");
    }
  });
  test("whole decision pagination emits blocks and each anchor stream exactly once", async () => {
    const ast = astOf(80);
    const source = sourceOf(ast);
    let calls = 0;
    const phases: string[] = [];
    const context = contextWith({
      readDecisionReaderSource: async ({ phase }) => {
        calls += 1;
        phases.push(phase);
        return source;
      },
    });
    const ids: string[] = [];
    const citationIds: string[] = [];
    const provisionIds: string[] = [];
    const cursors = new Set<string>();
    let cursor: string | undefined;
    for (;;) {
      const result = await blocks({
        args: { decision_id: id, ...(cursor === undefined ? {} : { cursor }) },
        context,
      });
      expect(result.status).toBe("success");
      if (
        result.status !== "success" ||
        result.data.content.status !== "available"
      ) {
        throw new Error("Expected an available block page");
      }
      expect(v.safeParse(blocksDecisionOutput, result.data).success).toBe(true);
      expect(JSON.stringify(result.data).length).toBeLessThanOrEqual(
        READER_PAGE_MAX_CHARS,
      );
      ids.push(...result.data.content.items.map((block) => block.id));
      citationIds.push(
        ...result.data.content.citationAnchors.map(
          (anchor) => anchor.citationId,
        ),
      );
      provisionIds.push(
        ...result.data.content.provisionAnchors.map(
          (anchor) => anchor.provision.document_id,
        ),
      );
      if (result.data.content.nextCursor === null) {
        break;
      }
      expect(cursors.has(result.data.content.nextCursor)).toBe(false);
      cursors.add(result.data.content.nextCursor);
      cursor = result.data.content.nextCursor;
    }
    expect(ids).toEqual(ast.blocks.map((block) => block.id));
    expect(new Set(ids).size).toBe(80);
    expect(citationIds).toEqual(["citation"]);
    expect(provisionIds).toEqual([documentId]);
    expect(phases.at(-2)).toBe("citations");
    expect(phases.at(-1)).toBe("provisions");
    expect(calls).toBeLessThan(30);
  });
  test("oversized AST blocks reassemble losslessly across bounded Unicode fragments", async () => {
    const ast = astOf(3);
    const large = ast.blocks.at(1);
    if (large?.type !== "paragraph") {
      throw new Error("Expected the paragraph fixture");
    }
    large.plainText = '"\\\n😀'.repeat(20_000);
    large.inlines = [{ type: "text", text: large.plainText }];
    const source = sourceOf(ast);
    const context = contextWith({
      readDecisionReaderSource: async () => source,
    });
    const read: DocumentAst["blocks"] = [];
    let fragmentText = "";
    let cursor: string | undefined;
    for (;;) {
      const result = await blocks({
        args: { decision_id: id, ...(cursor === undefined ? {} : { cursor }) },
        context,
      });
      if (
        result.status !== "success" ||
        result.data.content.status !== "available"
      ) {
        throw new Error("Expected the fragment page");
      }
      expect(v.safeParse(blocksDecisionOutput, result.data).success).toBe(true);
      expect(JSON.stringify(result.data).length).toBeLessThanOrEqual(
        READER_PAGE_MAX_CHARS,
      );
      read.push(...result.data.content.items);
      for (const fragment of result.data.content.blockFragments) {
        expect(fragment.blockId).toBe(large.id);
        expect(fragment.offset).toBe(fragmentText.length);
        fragmentText += fragment.json;
        if (fragmentText.length === fragment.totalChars) {
          read.push(v.parse(blockSchema, JSON.parse(fragmentText)));
          fragmentText = "";
        }
      }
      if (result.data.content.nextCursor === null) {
        break;
      }
      cursor = result.data.content.nextCursor;
    }
    expect(fragmentText).toBe("");
    expect(read).toEqual(ast.blocks);
    expect(new Set(read.map((block) => block.id)).size).toBe(3);
  });
  test("cursors reject cross-decision reuse and AST revisions", async () => {
    let source = sourceOf(astOf(20));
    const context = contextWith({
      readDecisionReaderSource: async () => source,
    });
    const first = await blocks({ args: { decision_id: id }, context });
    if (
      first.status !== "success" ||
      first.data.content.status !== "available" ||
      first.data.content.nextCursor === null
    ) {
      throw new Error("Expected a cursor for the multi-page fixture");
    }
    const cross = await blocks({
      args: { decision_id: otherId, cursor: first.data.content.nextCursor },
      context,
    });
    expect(cross.status).toBe("error");
    if (cross.status === "error" && cross.error.type === "structured") {
      expect(cross.error.code).toBe("validation_error");
    }
    source = sourceOf(astOf(21));
    const changed = await blocks({
      args: { decision_id: id, cursor: first.data.content.nextCursor },
      context,
    });
    expect(changed.status).toBe("error");
    if (changed.status === "error" && changed.error.type === "structured") {
      expect(changed.error.code).toBe("conflict");
    }
  });
  test("an anchor batch revision between pages of one batch is a typed conflict", async () => {
    const citationsOf = (target: string) =>
      Array.from({ length: 80 }, (_, index) => ({
        pieceId: `piece-${"x".repeat(800)}`,
        start: 0,
        end: 8,
        citationId: `citation-${index}`,
        decisionId: target,
        url: null,
      }));
    let citationAnchors = citationsOf(otherId);
    const source = sourceOf(astOf(1));
    const context = contextWith({
      readDecisionReaderSource: async ({ phase }) => ({
        ...source,
        citationAnchors: phase === "citations" ? citationAnchors : [],
        provisionAnchors: [],
        provisionStatus: null,
        referenceNextCursor: null,
      }),
    });
    let cursor: string | undefined;
    let midBatch: string | null = null;
    for (let page = 0; page < 10 && midBatch === null; page += 1) {
      const result = await blocks({
        args: { decision_id: id, ...(cursor === undefined ? {} : { cursor }) },
        context,
      });
      if (
        result.status !== "success" ||
        result.data.content.status !== "available" ||
        result.data.content.nextCursor === null
      ) {
        throw new Error("Expected a continuation inside the citation batch");
      }
      cursor = result.data.content.nextCursor;
      const position = decodeReaderCursor(cursor);
      if (position?.phase === "citations" && position.offset > 0) {
        midBatch = cursor;
      }
    }
    if (midBatch === null) {
      throw new Error("Expected the citation batch to span several pages");
    }
    const unchanged = await blocks({
      args: { decision_id: id, cursor: midBatch },
      context,
    });
    expect(unchanged.status).toBe("success");

    citationAnchors = citationsOf(id);
    const revised = await blocks({
      args: { decision_id: id, cursor: midBatch },
      context,
    });
    expect(revised).toMatchObject({
      status: "error",
      error: { type: "structured", code: "conflict" },
    });
  });
  test("each tool reads for its audience and renders only readable text", async () => {
    const audiences: string[] = [];
    let appText: "readable" | "withheld" = "readable";
    const context = contextWith({
      readDecisionReaderSource: async ({ audience }) => {
        audiences.push(audience);
        return sourceOf(astOf(), audience === "app" ? appText : "withheld");
      },
    });
    const model = await open({
      args: { decision_id: id, paragraphs: "48-49" },
      context,
    });
    if (model.status !== "success" || model.data.status !== "withheld") {
      throw new Error("Expected a withheld opening");
    }
    expect(JSON.stringify(model.data)).not.toContain("Paragraph 48");
    expect(model.data.metadata.url).toEndWith("#par=48-49");

    const shown = await blocks({ args: { decision_id: id }, context });
    if (
      shown.status !== "success" ||
      shown.data.content.status !== "available"
    ) {
      throw new Error("Expected the app reader to show readable text");
    }
    expect(JSON.stringify(shown.data.content.items)).toContain("Paragraph 48");

    appText = "withheld";
    const withheld = await blocks({ args: { decision_id: id }, context });
    if (withheld.status !== "success") {
      throw new Error("Expected withheld metadata");
    }
    expect(withheld.data.content).toEqual({
      status: "withheld",
      withheldReason: expect.objectContaining({ code: "source_licence" }),
    });
    expect(JSON.stringify(withheld.data)).not.toContain("Paragraph 48");
    expect(audiences).toEqual(["model", "app", "app"]);
  });
  test("an opening without decision text still links to the requested range", async () => {
    const result = await open({
      args: { decision_id: id, paragraphs: "48-49" },
      context: contextWith({
        readDecisionReaderSource: async () => ({ ...sourceOf(), ast: null }),
      }),
    });
    expect(result.status).toBe("success");
    if (result.status !== "success") {
      throw new Error("Expected opening metadata");
    }
    expect(result.data.status).toBe("unavailable");
    expect(result.data.metadata.url).toEndWith("#par=48-49");
  });
  test("missing or gated decisions are typed not-found and expose no source data", async () => {
    const context = contextWith({ readDecisionReaderSource: async () => null });
    for (const tool of [open, blocks]) {
      const result = await tool({ args: { decision_id: id }, context });
      expect(result.status).toBe("error");
      if (result.status === "error" && result.error.type === "structured") {
        expect(result.error.code).toBe("not_found");
      }
    }
  });
  test.each(["unreadable", "no-blocks"] as const)(
    "a cited provision in a wording with %s structure is unchecked, not missing",
    async (structure) => {
      const miss = structureMiss(documentId, structure);
      const result = await preview({
        args: {
          provision: {
            document_id: documentId,
            anchor: "par_1",
            cited_anchor: "par_1-odst_1",
            as_of: AS_OF,
          },
        },
        context: contextWith({
          readProvisionPreviewHandler: async (read) =>
            status(404, structureMiss(read.documentId, structure)),
        }),
      });
      expect(result).toMatchObject({
        status: "error",
        error: {
          message: miss.message,
          legalAnswer: { reason: miss.reason, basis: miss.basis },
        },
      });
    },
  );
  test("the provision tool reuses the exact consolidated web preview service", async () => {
    let reads = 0;
    const context = contextWith({
      readProvisionPreviewHandler: async ({
        documentId: receivedId,
        anchor,
        citedAnchor,
        asOf,
      }) => {
        reads += 1;
        expect(asOf).toBe(AS_OF);
        expect(receivedId).toBe(documentId);
        expect(anchor).toBe("par_1");
        expect(citedAnchor).toBe("par_1-odst_1");
        return {
          country: "CZE",
          url: "https://example.test/law/cze/statutes/fixture/v/2026-01-01#par_1-odst_1",
          documentId,
          language: "cs",
          anchorId: anchor,
          citedAnchorId: citedAnchor ?? null,
          wordingOnDay: { status: "undated" },
          headings: [],
          heading: null,
          blocks: [
            {
              id: "block",
              anchorId: "par_1-odst_1",
              text: "Provision wording",
            },
          ],
        };
      },
    });
    const result = await preview({
      args: {
        provision: {
          document_id: documentId,
          anchor: "par_1",
          cited_anchor: "par_1-odst_1",
          as_of: AS_OF,
        },
      },
      context,
    });
    expect(result.status).toBe("success");
    if (result.status !== "success") {
      throw new Error("Expected a provision preview");
    }
    const previous = v.omit(provisionPreviewOutput, ["windowEnd"]);
    const recorded = v.parse(previous, result.data);
    expect(v.parse(provisionPreviewOutput, recorded)).toEqual(result.data);
    expect(result.data.url).toBe(
      "https://example.test/law/cze/statutes/fixture/v/2026-01-01#par_1-odst_1",
    );
    expect(reads).toBe(1);
    const absent = await preview({
      args: {
        provision: { document_id: documentId, anchor: "par_1", as_of: AS_OF },
      },
      context: contextWith({
        readProvisionPreviewHandler: async (read) =>
          status(
            404,
            provisionMiss(read.documentId, read.anchor, {
              type: "absent",
              gaps: [],
            }),
          ),
      }),
    });
    expect(absent.status).toBe("error");
    if (absent.status === "error" && absent.error.type === "structured") {
      expect(absent.error.code).toBe("not_found");
      expect(absent.error.legalAnswer?.basis.read).toBe("provision");
    }
  });
});

test.each(PROVISION_LINK_STATUS_TYPES)(
  "returns %s status for empty provision anchors",
  async (type) => {
    const source = sourceOf(astOf(1));
    const context = contextWith({
      readDecisionReaderSource: async ({ phase }) => ({
        ...source,
        citationAnchors: [],
        provisionAnchors: [],
        provisionStatus: phase === "provisions" ? { type } : null,
      }),
    });
    let cursor: string | undefined;
    for (let index = 0; index < 3; index += 1) {
      const result = await blocks({
        args: { decision_id: id, ...(cursor === undefined ? {} : { cursor }) },
        context,
      });
      if (
        result.status !== "success" ||
        result.data.content.status !== "available"
      ) {
        throw new Error("Expected an available reader page");
      }
      const content = result.data.content;
      if (content.phase === "provisions") {
        expect(content.provisionAnchors).toEqual([]);
        expect(content.provisionStatus).toEqual({ type });
        expect(content.nextCursor).toBeNull();
        return;
      }
      cursor = content.nextCursor ?? undefined;
    }
    throw new Error("Expected a provision page");
  },
);

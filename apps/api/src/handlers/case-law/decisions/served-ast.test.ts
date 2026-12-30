import { describe, expect, test } from "bun:test";

import { headingPathsByAnchor } from "@stll/legal-ast";
import type {
  DecisionDocumentAst,
  DocumentAst,
} from "@stll/legal-ast/document-ast";
import { isDocumentAst, parseDocumentAst } from "@stll/legal-ast/document-ast";
import { projectionDigest } from "@stll/legal-ast/projection-digest";
import { rejectionOf } from "@stll/property-testing/rejection";

import {
  readServedDecisionAst,
  transientDecisionAstProjection,
} from "@/api/handlers/case-law/decisions/served-ast";
import { czUohsDocumentAst } from "@/api/handlers/case-law/ingestion/adapters/cz-uohs";
import { createSafeId } from "@/api/lib/branded-types";
import { runWithQueryCounter } from "@/api/lib/db-query-counter";
import { CorpusPayloadUnavailableError } from "@/api/lib/errors/tagged-errors";
import { caseLawIndexText } from "@/api/lib/legal-search/case-law-index-text";
import { currentReadWork } from "@/api/lib/observability/request-work";
import { decisionOutline } from "@/api/mcp/case-law-decision-outline";

const ast = (text: string): DecisionDocumentAst => ({
  version: 1,
  source: {
    system: "test",
    documentId: "decision",
    webUrl: "https://example.test/decision",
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
      id: "paragraph-1",
      anchorId: "p-1",
      type: "paragraph",
      inlines: [{ type: "text", text }],
      plainText: text,
    },
  ],
});

const decisionId = createSafeId<"caseLawDecision">();

test("the decision reader and index retain a stored ÚOHS caption after the address", async () => {
  const paragraphs = [
    "Úřad pro ochranu hospodářské soutěže třída Kpt. Jaroše 7, 604 55 Brno",
    "UOHSX001MSSZ",
    "Usnesení",
    "Č. j. ÚOHS-S45/2010/VZ-3657/2010/510/MCh V Brně dne 17. března 2010",
    "Úřad pro ochranu hospodářské soutěže příslušný podle § 112 zákona č. 137/2006 Sb., ... vydává toto usnesení:",
    "Správní řízení se podle § 66 odst. 2 zákona č. 500/2004 Sb., správní řád, ve znění pozdějších předpisů, zastavuje.",
    "Odůvodnění",
  ];
  const stored = czUohsDocumentAst({
    paragraphs: paragraphs.map((text) => [{ text, bold: false }]),
    notes: [],
    court: "Úřad pro ochranu hospodářské soutěže",
    caseNumber: "ÚOHS-S45/2010/VZ-3657/2010/510/MCh",
    decisionDate: "2010-03-17",
    decisionType: "Usnesení",
    sourceUrl: "https://example.test/decision",
    documentUrl: undefined,
  });
  expect(stored.blocks.at(1)).toMatchObject({
    role: "apparatus",
    plainText: "UOHSX001MSSZ",
  });
  expect(isDocumentAst(stored)).toBe(false);
  const served = await readServedDecisionAst({
    availability: { redactedAt: null, textWithdrawnAt: null },
    astS3Key: "ast-key",
    contentHash: "content-hash",
    pgAst: null,
    decisionId,
    corpusReadEnabled: true,
    readStore: async () => stored,
  });
  const { chunks } = caseLawIndexText({ ast: stored, text: "" });
  expect([
    served.source,
    chunks.some(
      (chunk) => chunk.anchorId !== null && chunk.text.includes("UOHSX001MSSZ"),
    ),
  ]).toEqual(["store", true]);
  expect(served.payload).toEqual(stored);
  expect(served.projectionDigest).toBe(await projectionDigest(stored));
});

describe("served decision AST projection", () => {
  test("store wins over a disagreeing row and hashes the served content", async () => {
    const stored = ast("store text");
    const row = ast("row text");
    const served = await readServedDecisionAst({
      availability: { redactedAt: null, textWithdrawnAt: null },
      astS3Key: "ast-key",
      contentHash: "content-hash",
      pgAst: row,
      decisionId,
      corpusReadEnabled: true,
      readStore: async () => stored,
    });

    expect(served.source).toBe("store");
    expect(served.payload).toEqual(stored);
    expect(served.projectionDigest).toBe(await projectionDigest(stored));
    expect(served.projectionDigest).not.toBe(await projectionDigest(row));
  });

  test("a failed store read reports the row that served instead", async () => {
    const row = ast("row text");
    const served = await readServedDecisionAst({
      availability: { redactedAt: null, textWithdrawnAt: null },
      astS3Key: "ast-key",
      contentHash: "content-hash",
      pgAst: row,
      decisionId,
      corpusReadEnabled: true,
      readStore: async () => {
        throw new Error("store unavailable");
      },
    });

    expect(served.source).toBe("row");
    expect(served.payload).toEqual(row);
    expect(served.projectionDigest).toBe(await projectionDigest(row));
  });

  test.each([
    { name: "null", pgAst: null },
    { name: "placeholder", pgAst: {} },
    { name: "zero blocks", pgAst: { ...ast(""), blocks: [] } },
  ])(
    "an unreadable stored AST with $name in the row remains unavailable",
    async ({ pgAst }) => {
      const read = readServedDecisionAst({
        availability: { redactedAt: null, textWithdrawnAt: null },
        astS3Key: "ast-key",
        contentHash: "content-hash",
        pgAst,
        decisionId,
        corpusReadEnabled: true,
        readStore: async () =>
          await Promise.reject(
            new CorpusPayloadUnavailableError({
              message: "Fixture object unavailable",
              documentId: decisionId,
              key: "ast-key",
            }),
          ),
      });
      expect(await rejectionOf(read)).toBeInstanceOf(
        CorpusPayloadUnavailableError,
      );
    },
  );

  test("promotes legacy section titles before serving outlines and paths", async () => {
    const row = ast("O d ů v o d n ě n í :");
    row.blocks = [
      {
        id: "paragraph-1",
        anchorId: "p-1",
        type: "heading",
        level: 2,
        inlines: [{ type: "text", text: "O d ů v o d n ě n í :" }],
        plainText: "O d ů v o d n ě n í :",
      },
      {
        id: "section",
        anchorId: "section",
        type: "paragraph",
        inlines: [{ type: "text", text: "VIII. Vlastní přezkum" }],
        plainText: "VIII. Vlastní přezkum",
      },
      {
        id: "body",
        anchorId: "body",
        type: "paragraph",
        inlines: [{ type: "text", text: "Text odůvodnění." }],
        plainText: "Text odůvodnění.",
      },
    ];
    const served = await readServedDecisionAst({
      availability: { redactedAt: null, textWithdrawnAt: null },
      astS3Key: null,
      contentHash: null,
      pgAst: row,
      decisionId,
      corpusReadEnabled: false,
      readStore: async () => null,
    });
    if (served.payload === null || !("blocks" in served.payload)) {
      throw new Error("Expected a served document AST");
    }

    expect(served.payload.blocks.map(({ type }) => type)).toEqual([
      "heading",
      "heading",
      "paragraph",
    ]);
    expect(
      decisionOutline({
        blocks: served.payload.blocks,
        text: served.payload.blocks
          .map(({ plainText }) => plainText)
          .join("\n"),
      }).entries.map(({ title }) => title),
    ).toEqual(["O d ů v o d n ě n í :", "VIII. Vlastní přezkum"]);
    expect(headingPathsByAnchor(served.payload.blocks).get("body")).toEqual([
      { anchorId: "p-1", title: "O d ů v o d n ě n í :" },
      { anchorId: "section", title: "VIII. Vlastní přezkum" },
    ]);
  });

  test("a missing AST has no digest or source", async () => {
    const served = await readServedDecisionAst({
      availability: { redactedAt: null, textWithdrawnAt: null },
      astS3Key: null,
      contentHash: null,
      pgAst: null,
      decisionId,
      corpusReadEnabled: true,
      readStore: async () => ast("not read"),
    });

    expect(served).toEqual({
      payload: null,
      source: null,
      projectionDigest: null,
    });
  });

  test("changes outside projected pieces keep the digest stable", async () => {
    const row = ast("same text");
    const changed = {
      ...row,
      metadata: { ...row.metadata, caseNumber: "Another label" },
      blocks: row.blocks.map((block) =>
        block.type === "paragraph"
          ? { ...block, plainText: "stale cache" }
          : block,
      ),
    } satisfies DocumentAst;
    const serve = async (pgAst: DocumentAst) =>
      await readServedDecisionAst({
        availability: { redactedAt: null, textWithdrawnAt: null },
        astS3Key: null,
        contentHash: null,
        pgAst,
        decisionId,
        corpusReadEnabled: false,
        readStore: async () => null,
      });

    expect((await serve(changed)).projectionDigest).toBe(
      (await serve(row)).projectionDigest,
    );
  });

  test("a replacement AST describes the final wire AST", async () => {
    const resolvedAst = ast("newly fetched text");
    const projected = await transientDecisionAstProjection(resolvedAst);
    if (projected.documentAst === null) {
      throw new Error("Replacement AST was empty after normalization");
    }
    const reparsed = parseDocumentAst(JSON.stringify(projected.documentAst));
    if (reparsed === null) {
      throw new Error("Replacement AST failed to parse from the response");
    }

    expect(projected.documentAst.blocks.at(0)).not.toHaveProperty("plainText");
    expect(projected.projectionDigest).toBe(
      await projectionDigest(resolvedAst),
    );
    expect(projected.projectionDigest).toBe(await projectionDigest(reparsed));
    expect(projected.documentAstSource).toBeNull();
  });
});

test("reader phases share one normalization and digest per immutable payload", async () => {
  const stored = ast("canonical body ".repeat(4000));
  const read = async () =>
    await readServedDecisionAst({
      availability: { redactedAt: null, textWithdrawnAt: null },
      astS3Key: "immutable-key",
      contentHash: "version",
      pgAst: null,
      decisionId,
      corpusReadEnabled: true,
      readStore: async () => stored,
    });
  const first = await runWithQueryCounter(async () => {
    const result = await read();
    expect(currentReadWork()?.astParses).toBe(1);
    return result;
  });
  const second = await runWithQueryCounter(async () => {
    const result = await read();
    expect(currentReadWork()?.astParses).toBe(0);
    expect(currentReadWork()?.cacheHits).toBeGreaterThan(0);
    return result;
  });
  expect(second.payload).toBe(first.payload);
  expect(second.projectionDigest).toBe(first.projectionDigest);
});

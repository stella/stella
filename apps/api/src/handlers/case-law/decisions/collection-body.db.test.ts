import { panic, Result } from "better-result";
import { afterAll, expect, spyOn, test } from "bun:test";
import { and, eq, inArray } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import * as v from "valibot";

import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import {
  encodeSourceRawEnvelope,
  SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
} from "@stll/case-law-ingestion-core/source-raw-envelope";
import { decisionReaderTextPieces } from "@stll/decision-reader/reader-text-pieces.logic";
import { locateCitationSpans } from "@stll/legal-ast/citation-passage";
import { parseDocumentAst } from "@stll/legal-ast/document-ast";
import type { DocumentAst } from "@stll/legal-ast/document-ast";
import { placeReaderMarks } from "@stll/legal-ast/reader-text-quote";
import { sha256Hex } from "@stll/sha256/bun";
import { createTestState } from "@stll/test-state";

import { corpusStorageMode, envBase } from "@/api/env-base";
import type { CaseLawPublicReadTransaction } from "@/api/lib/case-law-public-read-db";
import type { CollectionDocumentPart } from "@/api/lib/legal-search/collection-document-part";
import type { CorpusPayload } from "@/api/lib/legal-search/corpus-content-hash";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";

import type { ReaderSourceOptions } from "./reader";

// The failure/preservation regression requires real corpus reads against
// the hermetic object server, not the preload's column-only default.
const testState = createTestState({ file: import.meta.path, config: envBase });
testState.setConfig("CORPUS_STORAGE_MODE", "dual-write");
const { databaseRelations } = await import("@/api/db/database-relations");
const {
  CASE_LAW_DECISION_ALIAS_PAIR_KIND,
  caseLawDecisionAliases,
  caseLawDecisions,
  caseLawHeldDecisionAttachments,
  caseLawSources,
} = await import("@/api/db/schema");
const { createSafeId } = await import("@/api/lib/branded-types");
const { caseLawPublicReadDb } =
  await import("@/api/lib/case-law-public-read-db");
const { withRedistributableSubject } =
  await import("@/api/lib/case-law/public-subject");
const { COLLECTION_DOCUMENT_BODY_CONTENT_TYPE, encodeCollectionDocumentBody } =
  await import("@/api/lib/legal-search/collection-document-part");
const { HELD_DECISION_MATCH_BASIS } =
  await import("@/api/lib/legal-search/held-decision-attachment-values");
const { RAW_SOURCE_FAMILY, rawDocumentPayloadKey } =
  await import("@/api/lib/legal-search/raw-source-storage");
const { DECISION_READER_TOOL_SET } =
  await import("@/api/mcp/decision-reader-tools");
const { caseLawSourceRow } =
  await import("@/api/tests/helpers/case-law-source-row");
const { readCompatDecision } = await import("@/api/mcp/compat-corpus");
const { verifyDecisionQuotation } =
  await import("@/api/handlers/case-law/decisions/quotes/verification");
const { startFakeS3 } = await import("@/api/tests/helpers/fake-s3");
const { mcpToolHandler } = await import("@/api/tests/helpers/mcp-tool-args");
const { asTestRaw } = await import("@/api/tests/helpers/test-tool-set");
const { createTestPglite, withPublicLawReaderRole } =
  await import("@/api/tests/pglite-test-db");
const {
  COLLECTION_BODY_COMPOSITION_CONFLICT_EVENT,
  COLLECTION_EMPTY_EVIDENCE_KIND,
  readCollectionBody,
  readCollectionPublications,
} = await import("./collection-body");
const { logger } = await import("@/api/lib/observability/logger");
const { resolveAnnotationTarget } =
  await import("@/api/handlers/legal-reader/annotations/document-blocks");
const { readDecisionHandler } = await import("./get");
const { projectDecisionReader, readDecisionSuccessResponseSchema } =
  await import("./read-response");
const { readDecisionReaderSource } = await import("./reader");
const { czNsSbirkaRecordedPage } =
  await import("@/api/tests/helpers/case-law-enrolled-fixtures");

const sourceId = createSafeId<"caseLawSource">();
const collectionSourceId = createSafeId<"caseLawSource">();
const polishSourceId = createSafeId<"caseLawSource">();
const decisionId = createSafeId<"caseLawDecision">();
const observedAt = "2026-10-09T12:00:00.000Z";
const collectionText = "The official collection supplies the court's reasons.";
const hostText = "The host's later complete decision takes precedence.";
const detail = `<table class="content-table"><tr><td></td><td><h2 class="detail-section__table-heading">Sbírkový text rozhodnutí</h2><p>${collectionText}</p></td></tr></table>`;
const envelope = encodeSourceRawEnvelope({
  listing: JSON.stringify({ postId: "123" }),
  detail,
});
const key = rawDocumentPayloadKey(
  { family: RAW_SOURCE_FAMILY.CASE_LAW, sourceId, documentId: decisionId },
  sha256Hex(envelope),
);
let client: Awaited<ReturnType<typeof createTestPglite>>;
let store: ReturnType<typeof startFakeS3>;
let fixture: Awaited<ReturnType<typeof createFixture>>;
const createFixture = (
  databaseClient: Awaited<ReturnType<typeof createTestPglite>>,
) => ({
  db: drizzle({ client: databaseClient, relations: databaseRelations }),
});
const readPublic = async <T>(
  read: (tx: CaseLawPublicReadTransaction) => Promise<T>,
) =>
  await withPublicLawReaderRole(
    fixture.db,
    async (tx) => await read(asTestRaw<CaseLawPublicReadTransaction>(tx)),
  );
const caseLawDb = Object.assign(readPublic, caseLawPublicReadDb);
const readApi = async (id = decisionId) => {
  const read = await withRedistributableSubject(
    caseLawDb,
    "pages",
    { kind: "id", id },
    async (subject) => await readDecisionHandler({ subject }),
  );
  if (read === null || !("bodySource" in read)) {
    return panic("Expected visible decision");
  }
  expect(
    v.safeParse(readDecisionSuccessResponseSchema, projectDecisionReader(read))
      .success,
  ).toBe(true);
  return read;
};
const blocks = async (id = decisionId) =>
  await mcpToolHandler(
    DECISION_READER_TOOL_SET,
    "read_case_law_decision_blocks",
  )({
    args: { decision_id: id },
    context: asTestRaw<AuthorizedMcpRequestContext>({
      testDependencies: {
        readDecisionReaderSource: async (options: ReaderSourceOptions) =>
          await readDecisionReaderSource({ ...options, caseLawDb }),
      },
    }),
  });

/** The text an agent's listing places saved marks in. */
const annotationText = async (id = decisionId) => {
  const target = await resolveAnnotationTarget(
    { targetId: id, targetType: "decision" },
    { caseLawDb },
  );
  return target.status === "available"
    ? await target.readTextPieces()
    : panic("Expected a decision open to an agent");
};

// timeout: constructing the embedded database and its role policies is bounded setup, not a request wait.
testState.beforeAll(async () => {
  client = await createTestPglite();
  fixture = createFixture(client);
  store = startFakeS3();
  await fixture.db.insert(caseLawSources).values([
    caseLawSourceRow({ id: sourceId, adapterKey: ADAPTER_KEYS.CZ_NS }),
    caseLawSourceRow({
      id: collectionSourceId,
      adapterKey: ADAPTER_KEYS.CZ_NS_SBIRKA,
    }),
    caseLawSourceRow({
      id: polishSourceId,
      adapterKey: ADAPTER_KEYS.PL_COURTS,
    }),
  ]);
  await fixture.db.insert(caseLawDecisions).values({
    id: decisionId,
    sourceId,
    caseNumber: "1 Cdo 1/2026",
    court: "Nejvyšší soud",
    country: "CZE",
    language: "cs",
    fulltext: "",
  });
}, 120_000);
afterAll(async () => {
  store.stop();
  await client.close();
});

/** The attachment of the first test; others attach theirs to the same source. */
const ownAttachment = and(
  eq(caseLawHeldDecisionAttachments.sourceId, collectionSourceId),
  eq(caseLawHeldDecisionAttachments.sourceDocumentId, "123"),
);

test("public API and MCP blocks share attachment-to-host body selection and provenance", async () => {
  const hostNote = "Publisher 📖 headnote: § 1 applies.";
  const hostAst = {
    version: 1,
    source: { system: "fixture", documentId: "host", webUrl: "", printUrl: "" },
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
        role: "case-number",
        id: "host-identity",
        anchorId: "host-identity",
        plainText: "1 Cdo 1/2026",
        inlines: [{ type: "text", text: "1 Cdo 1/2026" }],
      },
      {
        type: "paragraph",
        role: "headnotes",
        id: "host-note",
        anchorId: "p-1",
        plainText: hostNote,
        inlines: [{ type: "text", text: hostNote }],
      },
    ],
  } satisfies DocumentAst;
  await fixture.db
    .update(caseLawDecisions)
    .set({ documentAst: hostAst })
    .where(eq(caseLawDecisions.id, decisionId));
  const beforeFallback = await readApi();
  const saved = Object.freeze({
    blockAnchorId: "p-1",
    startOffset: hostNote.indexOf("§ 1"),
    endOffset: hostNote.indexOf("§ 1") + 3,
    quote: "§ 1",
    quotePrefix: hostNote.slice(0, hostNote.indexOf("§ 1")),
    quoteSuffix: hostNote.slice(hostNote.indexOf("§ 1") + 3),
  });
  expect(
    placeReaderMarks([saved], decisionReaderTextPieces(beforeFallback)).placed,
  ).toEqual([saved]);
  expect((await readApi()).bodySource).toEqual({ textSource: "host" });
  expect(JSON.stringify(await blocks())).not.toContain(collectionText);
  store.put(envBase.S3_BUCKET, key, envelope, SOURCE_RAW_ENVELOPE_CONTENT_TYPE);
  await fixture.db.insert(caseLawHeldDecisionAttachments).values({
    sourceId: collectionSourceId,
    sourceDocumentId: "123",
    hostDecisionId: decisionId,
    matchBasis: HELD_DECISION_MATCH_BASIS.COURT_DOCKET_DATE,
    sourceUrl: "https://sbirka.nsoud.cz/sbirka/123/",
    sourceHash: sha256Hex(envelope),
    sourceRawS3Key: key,
    sourceRawContentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
    observedAt: new Date(observedAt),
    observationOrder: 1n,
  });
  const collected = await readApi();
  const preservedAst = parseDocumentAst(collected.documentAst);
  expect(preservedAst?.blocks.slice(0, hostAst.blocks.length)).toEqual(
    hostAst.blocks,
  );
  const afterFallback = decisionReaderTextPieces(collected);
  expect(placeReaderMarks([saved], afterFallback)).toEqual({
    placed: [saved],
    orphaned: [],
  });
  const savedPiece = afterFallback.find(
    ({ anchorId }) => anchorId === saved.blockAnchorId,
  );
  expect(savedPiece?.text.slice(saved.startOffset, saved.endOffset)).toBe(
    saved.quote,
  );
  expect(new Set(afterFallback.map(({ anchorId }) => anchorId)).size).toBe(
    afterFallback.length,
  );
  expect(savedPiece?.text).toBe(hostNote);
  expect(collected.fulltext).toContain(collectionText);
  expect(collected.documentAst).toHaveProperty("blocks");
  expect(collected.bodySource).toMatchObject({
    textSource: "collection",
    retrievedAt: observedAt,
  });
  const selected = JSON.stringify(await blocks());
  expect(selected).toContain(collectionText);
  expect(selected).toContain('"textSource":"collection"');
  // The listing does not read the collection, so it claims nothing about it.
  expect(await annotationText()).toEqual({ type: "unreadable" });
  await fixture.db
    .update(caseLawDecisions)
    .set({ fulltext: hostText })
    .where(eq(caseLawDecisions.id, decisionId));
  const before = store.requests.length;
  expect((await readApi()).bodySource).toEqual({ textSource: "host" });
  const replaced = JSON.stringify(await blocks());
  expect(replaced).toContain(hostText);
  expect(replaced).not.toContain(collectionText);
  expect(JSON.stringify(await annotationText())).toContain(hostText);
  expect(store.requests.length).toBe(before);
  // An unreadable stored object is not an empty publisher response.
  await fixture.db
    .update(caseLawDecisions)
    .set({ fulltext: "", documentAst: null })
    .where(eq(caseLawDecisions.id, decisionId));
  store.objects.delete(`${envBase.S3_BUCKET}/${key}`);
  const failed = await readApi();
  expect(failed.documentReadFailed).toBe(true);
  expect(failed.documentUnavailable).toBe(false);
  store.put(envBase.S3_BUCKET, key, envelope, SOURCE_RAW_ENVELOPE_CONTENT_TYPE);
  await fixture.db
    .update(caseLawSources)
    .set({
      descriptor: {
        license: "permitted-redistribution",
        attribution: null,
        allowsRedistribution: true,
        allowsDerivedAi: false,
      },
    })
    .where(eq(caseLawSources.id, collectionSourceId));
  const barred = await readApi();
  expect(barred.fulltext).toContain(collectionText);
  expect(barred.aiUse).toEqual({ text: false, publisherFields: true });
  expect(JSON.stringify(await blocks())).toContain(collectionText);
  const denied = await readDecisionReaderSource({
    caseLawDb,
    decisionId,
    phase: "blocks",
    audience: "model",
    surface: "search",
  });
  expect(denied?.status).toBe("read");
  if (denied?.status !== "read") {
    panic("Expected visible collection reader source");
  }
  expect(denied.textAccess).toBe("withheld");
  expect(denied.ast).toBeNull();
  // Nor does any other answer a model reads carry the text.
  const quoted = verifyDecisionQuotation({
    read: barred,
    quote: collectionText,
    readSharedCorpus: () => false,
  });
  expect(quoted).toMatchObject({
    status: "cannot_verify",
    textState: "withheld",
  });
  const fetched = await readCompatDecision({
    decisionId,
    context: asTestRaw<AuthorizedMcpRequestContext>({
      testDependencies: {
        readGatedDecisionWithDocument: async () => barred,
        readsSharedPublicLawCorpus: () => false,
      },
    }),
  });
  expect(fetched.type).toBe("withheld");
  expect(JSON.stringify([quoted, fetched])).not.toContain(collectionText);

  const retiredId = createSafeId<"caseLawDecision">();
  const retiredKey = rawDocumentPayloadKey(
    { family: RAW_SOURCE_FAMILY.CASE_LAW, sourceId, documentId: retiredId },
    sha256Hex(envelope),
  );
  await fixture.db.insert(caseLawDecisions).values({
    id: retiredId,
    sourceId,
    caseNumber: "1 Cdo 2/2026",
    court: "Nejvyšší soud",
    country: "CZE",
    language: "cs",
  });
  await fixture.db.insert(caseLawDecisionAliases).values({
    retiredDecisionId: retiredId,
    canonicalDecisionId: decisionId,
    pairKind: CASE_LAW_DECISION_ALIAS_PAIR_KIND.republished,
  });
  await fixture.db
    .delete(caseLawDecisions)
    .where(eq(caseLawDecisions.id, retiredId));
  await fixture.db
    .update(caseLawHeldDecisionAttachments)
    .set({ hostDecisionId: retiredId, sourceRawS3Key: retiredKey })
    .where(ownAttachment);
  store.put(
    envBase.S3_BUCKET,
    retiredKey,
    envelope,
    SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
  );
  expect((await readApi()).fulltext).toContain(collectionText);

  const wrongEntry = encodeSourceRawEnvelope({
    listing: JSON.stringify({ postId: "456" }),
    detail,
  });
  const wrongEntryKey = rawDocumentPayloadKey(
    { family: RAW_SOURCE_FAMILY.CASE_LAW, sourceId, documentId: retiredId },
    sha256Hex(wrongEntry),
  );
  store.put(
    envBase.S3_BUCKET,
    wrongEntryKey,
    wrongEntry,
    SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
  );
  await fixture.db
    .update(caseLawHeldDecisionAttachments)
    .set({ sourceRawS3Key: wrongEntryKey })
    .where(ownAttachment);
  expect((await readApi()).documentReadFailed).toBe(true);

  const requestsBeforeForeignKey = store.requests.length;
  await fixture.db
    .update(caseLawHeldDecisionAttachments)
    .set({ sourceRawS3Key: key })
    .where(ownAttachment);
  expect((await readApi()).documentReadFailed).toBe(true);
  expect(store.requests.length).toBe(requestsBeforeForeignKey);
  await fixture.db
    .update(caseLawHeldDecisionAttachments)
    .set({
      sourceRawS3Key: null,
      metadata: null,
      hostWithdrawnAt: new Date(observedAt),
    })
    .where(ownAttachment);
  const withdrawn = await readApi();
  expect(withdrawn.bodySource).toEqual({ textSource: "host" });
  expect(withdrawn.fulltext).not.toContain(collectionText);
});

test("retained Polish publication parts compose through public readers and yield to a later host body", async () => {
  const ownId = createSafeId<"caseLawDecision">();
  const canonicalId = createSafeId<"caseLawDecision">();
  const collectionId = polishSourceId;
  const identity = {
    caseNumber: "III CZP 1/2025",
    court: "Sąd Najwyższy",
    decisionDate: "2025-01-02",
    ecli: null,
    decisionType: "decision",
  };
  const payload = (postId: string, texts: readonly string[]) =>
    ({
      text: texts.join("\n\n"),
      sections: [],
      ast: {
        version: 1,
        source: {
          system: "pl-courts",
          documentId: postId,
          webUrl: `https://example.test/collection/${postId}`,
          printUrl: "",
        },
        metadata: { ...identity, keywords: [], statutes: [] },
        blocks: texts.map((text, index) => ({
          type: "paragraph",
          id: `block-${index}`,
          anchorId: `block-${index}`,
          plainText: text,
          inlines: text
            .split("\n")
            .flatMap((line, lineIndex) => [
              ...(lineIndex === 0 ? [] : [{ type: "line-break" as const }]),
              { type: "text" as const, text: line },
            ]),
        })),
      },
    }) satisfies CorpusPayload;
  const opening = "1. Shared long item\n2. Another item";
  const firstTexts = [opening, "Section one", "Common closing"];
  await fixture.db.insert(caseLawDecisions).values({
    id: ownId,
    sourceId: collectionId,
    sourceDocumentId: "part-1",
    ...identity,
    country: "POL",
    language: "pl",
    sourceUrl: "https://example.test/collection/part-1",
    sourceObservedAt: new Date(observedAt),
    documentAst: payload("part-1", firstTexts).ast,
    fulltext: firstTexts.join("\n\n"),
  });
  const retain = async (
    postId: string,
    documentPart: CollectionDocumentPart,
    texts: readonly string[],
  ) => {
    const encoded = encodeCollectionDocumentBody(payload(postId, texts));
    if (Result.isError(encoded)) {
      return panic("Expected bounded collection fixture");
    }
    const hash = sha256Hex(encoded.value);
    const bodyKey = rawDocumentPayloadKey(
      {
        family: RAW_SOURCE_FAMILY.CASE_LAW,
        sourceId: collectionId,
        documentId: ownId,
      },
      hash,
    );
    store.put(
      envBase.S3_BUCKET,
      bodyKey,
      encoded.value,
      COLLECTION_DOCUMENT_BODY_CONTENT_TYPE,
    );
    await fixture.db.insert(caseLawHeldDecisionAttachments).values({
      sourceId: collectionId,
      sourceDocumentId: postId,
      hostDecisionId: ownId,
      matchBasis: HELD_DECISION_MATCH_BASIS.COURT_DOCKET_DATE,
      matchEvidence: {
        status: "matched",
        basis: HELD_DECISION_MATCH_BASIS.COURT_DOCKET_DATE,
        ecliDiscrepancy: null,
      },
      documentPart,
      documentBodyS3Key: bodyKey,
      documentBodySha256: hash,
      sourceUrl: `https://example.test/collection/${postId}`,
      sourceHash: hash,
      observedAt: new Date(observedAt),
      observationOrder: 1n,
    });
    return bodyKey;
  };
  const part = (sectionNumber: number) =>
    ({
      extent: "section",
      sectionNumber,
      firstBlock: 1,
      afterLastBlock: 2,
      collectionLabel: "Printed collection",
      legalSentence: null,
      keywords: [],
    }) satisfies CollectionDocumentPart;
  await retain("part-1", part(1), firstTexts);
  await retain("part-2", part(2), [
    "1. Shared\nlong item\n2. Another item",
    "Section two",
    "Common closing",
  ]);
  const composed = await readApi(ownId);
  expect(composed.fulltext).toBe(
    `${opening}\n\nSection one\n\nSection two\n\nCommon closing`,
  );
  expect(composed.bodySource).toMatchObject({
    textSource: "collection",
    extent: "section",
    provenance: {
      totalCount: 2,
      omittedCount: 0,
      records: expect.arrayContaining([
        expect.objectContaining({
          sourceDocumentId: "part-2",
          contextLayout: {
            representation: "alternate-wrapping",
            sha256: expect.stringMatching(/^[0-9a-f]{64}$/u),
          },
        }),
      ]),
    },
  });
  expect(JSON.stringify(composed.documentAst)).toContain("Section two");
  const publicBlocks = JSON.stringify(await blocks(ownId));
  expect(publicBlocks).toContain("Section one");
  expect(publicBlocks).toContain("Section two");
  expect(publicBlocks).toContain("alternate-wrapping");
  // The decision's own link is the MCP reader's one publisher link.
  expect(publicBlocks).not.toContain("https://example.test/collection/part-1");
  expect(publicBlocks).not.toContain("https://example.test/collection/part-2");
  const completeKey = await retain(
    "complete",
    { extent: "complete", legalSentence: null, keywords: [] },
    ["Whole published edition", "Section one", "Section two"],
  );
  const requestsBeforeComplete = store.requests.length;
  const complete = await readApi(ownId);
  expect(complete.bodySource).toMatchObject({
    textSource: "collection",
    extent: "complete",
    sourceUrl: "https://example.test/collection/complete",
    provenance: { totalCount: 3 },
  });
  expect(complete.fulltext).toContain("Whole published edition");
  expect(
    store.requests
      .slice(requestsBeforeComplete)
      .filter(({ key: requestedKey }) => requestedKey === completeKey),
  ).toHaveLength(1);
  await fixture.db.insert(caseLawDecisions).values({
    id: canonicalId,
    sourceId: collectionId,
    sourceDocumentId: "official",
    ...identity,
    country: "POL",
    language: "pl",
    fulltext: "",
  });
  await fixture.db.insert(caseLawDecisionAliases).values({
    retiredDecisionId: ownId,
    canonicalDecisionId: canonicalId,
    pairKind: CASE_LAW_DECISION_ALIAS_PAIR_KIND.republished,
  });
  await fixture.db
    .delete(caseLawDecisions)
    .where(eq(caseLawDecisions.id, ownId));
  expect((await readApi(canonicalId)).fulltext).toContain(
    "Whole published edition",
  );
  const retainedRows = await fixture.db
    .select({
      hostId: caseLawHeldDecisionAttachments.hostDecisionId,
      observedAt: caseLawHeldDecisionAttachments.observedAt,
    })
    .from(caseLawHeldDecisionAttachments)
    .where(
      and(
        eq(caseLawHeldDecisionAttachments.sourceId, collectionId),
        inArray(caseLawHeldDecisionAttachments.sourceDocumentId, [
          "part-1",
          "part-2",
          "complete",
        ]),
      ),
    );
  expect(retainedRows).toHaveLength(3);
  expect(
    retainedRows.every(
      (row) =>
        row.hostId === ownId && row.observedAt.toISOString() === observedAt,
    ),
  ).toBe(true);
  await fixture.db
    .update(caseLawDecisions)
    .set({
      fulltext: "Later complete host body",
      updatedAt: new Date("2026-10-10T12:00:00.000Z"),
    })
    .where(eq(caseLawDecisions.id, canonicalId));
  const requestsBeforeHost = store.requests.length;
  const host = await readApi(canonicalId);
  expect(host.bodySource).toEqual({ textSource: "host" });
  expect(host.fulltext).toBe("Later complete host body");
  expect(JSON.stringify(await blocks(canonicalId))).toContain(
    "Later complete host body",
  );
  expect(store.requests.length).toBe(requestsBeforeHost);
  await fixture.db
    .update(caseLawDecisions)
    .set({
      fulltext: null,
      documentUrl: "https://example.test/official/document",
      documentAst: payload("official", ["Later complete host AST"]).ast,
      updatedAt: new Date("2026-10-11T12:00:00.000Z"),
    })
    .where(eq(caseLawDecisions.id, canonicalId));
  const hostAst = await readApi(canonicalId);
  expect(hostAst.documentPending).toBe(false);
  expect(hostAst.documentUnavailable).toBe(false);
  expect(JSON.stringify(hostAst.documentAst)).toContain(
    "Later complete host AST",
  );
  expect(JSON.stringify(await blocks(canonicalId))).toContain(
    "Later complete host AST",
  );
  expect(store.requests.length).toBe(requestsBeforeHost);
});

const attachCollection = async ({
  id,
  text,
  legalSentence,
  ast = null,
}: {
  id: typeof decisionId;
  text: string;
  legalSentence: string | null;
  ast?: DocumentAst | null;
}) => {
  const encoded = encodeCollectionDocumentBody({
    text,
    sections: [],
    ast,
  });
  if (Result.isError(encoded)) {
    panic("Expected bounded related fixture");
  }
  const hash = sha256Hex(encoded.value);
  const bodyKey = rawDocumentPayloadKey(
    {
      family: RAW_SOURCE_FAMILY.CASE_LAW,
      sourceId: collectionSourceId,
      documentId: id,
    },
    hash,
  );
  store.put(
    envBase.S3_BUCKET,
    bodyKey,
    encoded.value,
    COLLECTION_DOCUMENT_BODY_CONTENT_TYPE,
  );
  await fixture.db.insert(caseLawHeldDecisionAttachments).values({
    sourceId: collectionSourceId,
    sourceDocumentId: `related-${id}`,
    hostDecisionId: id,
    matchBasis: HELD_DECISION_MATCH_BASIS.COURT_DOCKET_DATE,
    matchEvidence: {
      status: "matched",
      basis: HELD_DECISION_MATCH_BASIS.COURT_DOCKET_DATE,
      ecliDiscrepancy: null,
    },
    documentPart: {
      extent: "unclassified",
      legalSentence,
      keywords: [],
    },
    documentBodyS3Key: bodyKey,
    documentBodySha256: hash,
    sourceHash: hash,
    sourceUrl: `https://example.test/collection/related-${id}`,
    observedAt: new Date(observedAt),
    observationOrder: 1n,
  });
};

test("legacy collection-owned rows retain their observed time or explicit unknown extent and time", async () => {
  for (const observation of [new Date(observedAt), null]) {
    const id = createSafeId<"caseLawDecision">();
    await fixture.db.insert(caseLawDecisions).values({
      id,
      sourceId: collectionSourceId,
      sourceDocumentId: `legacy-${id}`,
      caseNumber: `Legacy ${id}`,
      court: "Nejvyšší soud",
      country: "CZE",
      language: "cs",
      sourceUrl: `https://example.test/collection/${id}`,
      sourceObservedAt: observation,
      updatedAt: new Date("2026-10-20T12:00:00.000Z"),
      fulltext: "Retained legacy publication text",
    });
    await attachCollection({
      id,
      text: "Unclassified related publication text",
      legalSentence: "Actual related headnote",
    });
    const beforeRead = store.requests.length;
    const result = await readApi(id);
    expect(result.fulltext).toBe("Retained legacy publication text");
    expect(store.requests.length).toBe(beforeRead);
    expect(JSON.stringify(result.bodySource)).not.toContain(
      "Actual related headnote",
    );
    expect(result.bodySource).toMatchObject({
      textSource: "collection",
      extent: "unclassified",
      retrievedAt: observation?.toISOString() ?? null,
      provenance: { totalCount: 2 },
    });
    expect(JSON.stringify(result.bodySource)).not.toContain("2026-10-20");
  }
});

test("an empty retained snapshot does not attest an empty publisher page", async () => {
  const id = createSafeId<"caseLawDecision">();
  const postId = `empty-${id}`;
  const identity = {
    caseNumber: "4 Cdo 1/2026",
    court: "Nejvyšší soud",
    ecli: undefined,
    decisionDate: undefined,
    decisionType: undefined,
  };
  await fixture.db.insert(caseLawDecisions).values({
    id,
    sourceId,
    country: "CZE",
    language: "cs",
    caseNumber: identity.caseNumber,
    court: identity.court,
    fulltext: "",
  });
  const encoded = encodeCollectionDocumentBody({
    text: "",
    sections: [],
    ast: null,
  });
  if (Result.isError(encoded)) {
    panic("Expected bounded empty fixture");
  }
  const hash = sha256Hex(encoded.value);
  const bodyKey = rawDocumentPayloadKey(
    { family: RAW_SOURCE_FAMILY.CASE_LAW, sourceId, documentId: id },
    hash,
  );
  store.put(
    envBase.S3_BUCKET,
    bodyKey,
    encoded.value,
    COLLECTION_DOCUMENT_BODY_CONTENT_TYPE,
  );
  await fixture.db.insert(caseLawHeldDecisionAttachments).values({
    sourceId: collectionSourceId,
    sourceDocumentId: postId,
    hostDecisionId: id,
    matchBasis: HELD_DECISION_MATCH_BASIS.COURT_DOCKET_DATE,
    matchEvidence: {
      status: "matched",
      basis: HELD_DECISION_MATCH_BASIS.COURT_DOCKET_DATE,
      ecliDiscrepancy: null,
    },
    documentPart: {
      extent: "unclassified",
      legalSentence: null,
      keywords: [],
    },
    documentBodyS3Key: bodyKey,
    documentBodySha256: hash,
    sourceHash: hash,
    sourceUrl: `https://example.test/collection/${postId}`,
    observedAt: new Date(observedAt),
    observationOrder: 1n,
  });
  const snapshot = await readPublic(
    async (tx) =>
      await readCollectionBody({
        decisionId: id,
        identity,
        selection: await readCollectionPublications({ tx, decisionId: id }),
      }),
  );
  expect(snapshot).toMatchObject({
    status: "empty",
    evidence: {
      kind: COLLECTION_EMPTY_EVIDENCE_KIND.SNAPSHOT,
      rawKey: bodyKey,
      rawSha256: hash,
    },
  });
  const beforeMismatchedRead = store.requests.length;
  const unrelated = await readPublic(async (tx) => {
    const selection = await readCollectionPublications({ tx, decisionId: id });
    expect(selection.rows).toHaveLength(1);
    return await readCollectionBody({
      decisionId: createSafeId<"caseLawDecision">(),
      identity,
      selection,
    });
  });
  expect(unrelated).toEqual({ status: "unavailable" });
  expect(store.requests).toHaveLength(beforeMismatchedRead);
  const emptyPage = encodeSourceRawEnvelope({
    listing: JSON.stringify({ postId }),
    detail:
      '<table class="content-table"><tr><td></td><td><h2 class="detail-section__table-heading">Sbírkový text rozhodnutí</h2></td></tr></table>',
  });
  const rawKey = rawDocumentPayloadKey(
    { family: RAW_SOURCE_FAMILY.CASE_LAW, sourceId, documentId: id },
    sha256Hex(emptyPage),
  );
  store.put(
    envBase.S3_BUCKET,
    rawKey,
    emptyPage,
    SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
  );
  await fixture.db
    .update(caseLawHeldDecisionAttachments)
    .set({
      documentPart: null,
      documentBodyS3Key: null,
      documentBodySha256: null,
      sourceRawS3Key: rawKey,
      sourceRawContentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
    })
    .where(eq(caseLawHeldDecisionAttachments.sourceDocumentId, postId));
  const publisher = await readPublic(
    async (tx) =>
      await readCollectionBody({
        decisionId: id,
        identity,
        selection: await readCollectionPublications({ tx, decisionId: id }),
      }),
  );
  expect(publisher).toMatchObject({
    status: "empty",
    evidence: {
      kind: COLLECTION_EMPTY_EVIDENCE_KIND.PUBLISHER_PAGE,
      rawKey,
      rawSha256: sha256Hex(emptyPage),
    },
  });
  await fixture.db
    .update(caseLawHeldDecisionAttachments)
    .set({ matchEvidence: { status: "ambiguous", completeness: "complete" } })
    .where(eq(caseLawHeldDecisionAttachments.sourceDocumentId, postId));
  const beforeParkedRead = store.requests.length;
  const parked = await readPublic(
    async (tx) =>
      await readCollectionBody({
        decisionId: id,
        identity,
        selection: await readCollectionPublications({ tx, decisionId: id }),
      }),
  );
  expect(parked).toEqual({ status: "absent" });
  expect(store.requests.length).toBe(beforeParkedRead);
});

test("already preferred collection keeps every paragraph, anchor and citation offset", async () => {
  expect(corpusStorageMode()).toBe("dual-write");
  const id = createSafeId<"caseLawDecision">();
  const source = polishSourceId;
  const identity = {
    caseNumber: "III CZP 2/2026",
    court: "Sąd Najwyższy",
    ecli: null,
    decisionDate: "2026-01-02",
    decisionType: "decision",
  };
  const note = "Collection 📖 headnote: § 1 applies.";
  const bodyText = "Judgment 📖 cites 2 Cdo 2/2020.";
  const collectionAst: DocumentAst = {
    version: 1,
    source: {
      system: "fixture",
      documentId: "edition",
      webUrl: "https://example.test/edition",
      printUrl: "",
    },
    metadata: { ...identity, keywords: [], statutes: [] },
    blocks: [
      {
        type: "paragraph",
        role: "headnotes",
        id: "collection-note",
        anchorId: "collection-note",
        plainText: note,
        inlines: [{ type: "text", text: note }],
      },
      {
        type: "paragraph",
        role: "summary",
        id: "collection-abstract",
        anchorId: "collection-abstract",
        plainText: "Collection abstract.",
        inlines: [{ type: "text", text: "Collection abstract." }],
      },
      {
        type: "paragraph",
        id: "collection-body",
        anchorId: "collection-body",
        plainText: bodyText,
        inlines: [{ type: "text", text: bodyText }],
      },
    ],
  };
  await fixture.db.insert(caseLawDecisions).values({
    id,
    sourceId: source,
    sourceDocumentId: "excerpt",
    ...identity,
    country: "POL",
    language: "pl",
    sourceUrl: "https://example.test/excerpt",
  });
  const retain = async (
    postId: string,
    documentPart: CollectionDocumentPart,
  ) => {
    const encoded = encodeCollectionDocumentBody({
      text: collectionAst.blocks.map(({ plainText }) => plainText).join("\n\n"),
      sections: [],
      ast: collectionAst,
    });
    if (Result.isError(encoded)) {
      panic("Expected a collection snapshot");
    }
    const hash = sha256Hex(encoded.value);
    const bodyKey = rawDocumentPayloadKey(
      { family: RAW_SOURCE_FAMILY.CASE_LAW, sourceId: source, documentId: id },
      hash,
    );
    store.put(
      envBase.S3_BUCKET,
      bodyKey,
      encoded.value,
      COLLECTION_DOCUMENT_BODY_CONTENT_TYPE,
    );
    await fixture.db.insert(caseLawHeldDecisionAttachments).values({
      sourceId: source,
      sourceDocumentId: postId,
      hostDecisionId: id,
      matchBasis: HELD_DECISION_MATCH_BASIS.COURT_DOCKET_DATE,
      matchEvidence: {
        status: "matched",
        basis: HELD_DECISION_MATCH_BASIS.COURT_DOCKET_DATE,
        ecliDiscrepancy: null,
      },
      documentPart,
      documentBodyS3Key: bodyKey,
      documentBodySha256: hash,
      sourceHash: hash,
      sourceUrl: `https://example.test/${postId}`,
      observedAt: new Date(observedAt),
      observationOrder: 1n,
    });
  };
  await retain("excerpt", {
    extent: "unclassified",
    legalSentence: null,
    keywords: [],
  });
  await retain("edition", {
    extent: "complete",
    legalSentence: null,
    keywords: [],
  });
  const baseline = await readPublic(
    async (tx) =>
      await readCollectionBody({
        decisionId: id,
        identity: { ...identity, ecli: undefined },
        selection: await readCollectionPublications({ tx, decisionId: id }),
      }),
  );
  if (baseline.status !== "present") {
    panic("Expected the pre-existing preferred collection");
  }
  const baselineAst = parseDocumentAst(baseline.documentAst);
  if (baselineAst === null) {
    panic("Expected structured collection paragraphs");
  }
  const bodyBlock =
    baselineAst.blocks.find(({ plainText }) => plainText === bodyText) ??
    panic("Missing collection body");
  const hostNote = {
    type: "paragraph" as const,
    role: "headnotes" as const,
    id: bodyBlock.id,
    anchorId: bodyBlock.anchorId,
    plainText: "Different host headnote.",
    inlines: [{ type: "text" as const, text: "Different host headnote." }],
  };
  for (const [index, hostAst] of [
    null,
    { ...collectionAst, blocks: [hostNote] },
    {
      ...collectionAst,
      blocks: [
        hostNote,
        {
          ...bodyBlock,
          id: "host-body",
          anchorId: "host-body",
          plainText: "Existing host body.",
          inlines: [{ type: "text" as const, text: "Existing host body." }],
        },
      ],
    },
    { ...collectionAst, blocks: [hostNote] },
  ].entries()) {
    await fixture.db
      .update(caseLawDecisions)
      .set({
        documentAst: hostAst,
        fulltext: null,
        textS3Key: index === 3 ? `${id}/unreadable-host-text.zst` : null,
        contentHash: index === 3 ? "a".repeat(64) : null,
        metadata: {
          legalSentence: "Host field headnote.",
          abstract: "Host field abstract.",
        },
      })
      .where(eq(caseLawDecisions.id, id));
    const requestsBefore = store.requests.length;
    const actual = await readApi(id);
    expect(
      store.requests
        .slice(requestsBefore)
        .filter(
          ({ key: requestedKey }) =>
            requestedKey === `${id}/unreadable-host-text.zst`,
        ),
    ).toHaveLength(0);
    expect({
      hasDocument: actual.hasDocument,
      documentPending: actual.documentPending,
      documentReadFailed: actual.documentReadFailed,
      documentUnavailable: actual.documentUnavailable,
    }).toEqual({
      hasDocument: true,
      documentPending: false,
      documentReadFailed: false,
      documentUnavailable: false,
    });
    expect(actual.bodySource).toMatchObject({
      textSource: "collection",
      extent: "complete",
    });
    // The reader shows the collection even where the host has a judgment.
    expect(await annotationText(id)).toEqual({ type: "unreadable" });
    const expectedPieces = decisionReaderTextPieces({
      ...actual,
      documentAst: baseline.documentAst,
      fulltext: baseline.fulltext,
    });
    const actualPieces = decisionReaderTextPieces(actual);
    expect(actualPieces).toEqual(expectedPieces);
    const notePiece =
      expectedPieces.find(({ text }) => text === note) ??
      panic("Missing collection headnote");
    const saved = Object.freeze({
      blockAnchorId: notePiece.anchorId,
      startOffset: note.indexOf("§ 1"),
      endOffset: note.indexOf("§ 1") + 3,
      quote: "§ 1",
      quotePrefix: note.slice(0, note.indexOf("§ 1")),
      quoteSuffix: note.slice(note.indexOf("§ 1") + 3),
    });
    expect(placeReaderMarks([saved], actualPieces)).toEqual({
      placed: [saved],
      orphaned: [],
    });
    const actualAst =
      parseDocumentAst(actual.documentAst) ??
      panic("Missing returned collection");
    const citationText = "2 Cdo 2/2020";
    const citations = [{ citationText }];
    const expectedSpans = locateCitationSpans({
      blocks: baselineAst.blocks,
      citations,
    });
    const actualSpans = locateCitationSpans({
      blocks: actualAst.blocks,
      citations,
    });
    expect(actualSpans).toEqual(expectedSpans);
    const span =
      actualSpans[bodyBlock.id]?.[0] ?? panic("Missing citation occurrence");
    expect(bodyText.slice(span.start, span.end)).toBe(citationText);
  }
});

test("a collection repeating only the host headnote leaves the baseline response intact", async () => {
  const id = createSafeId<"caseLawDecision">();
  const note = "The notice was timely.";
  const caseNumber = "2 Cdo 2/2026";
  const court = "Nejvyšší soud";
  await fixture.db.insert(caseLawDecisions).values({
    id,
    sourceId,
    caseNumber,
    court,
    country: "CZE",
    language: "cs",
    fulltext: "",
    documentAst: {
      version: 1,
      source: { system: "fixture", documentId: id, webUrl: "", printUrl: "" },
      metadata: {
        caseNumber,
        court,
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
          id: "note",
          anchorId: "note",
          plainText: note,
          inlines: [{ type: "text", text: note }],
        },
      ],
    },
  });
  const baseline = await readApi(id);
  await attachCollection({ id, text: note, legalSentence: null });
  const result = await readApi(id);
  expect(result.bodySource).toEqual({ textSource: "host" });
  expect(result.fulltext).toEqual(baseline.fulltext);
  expect(result.hasDocument).toEqual(baseline.hasDocument);
  expect(baseline.bodyUnavailableReason).toBe("absent");
  expect(result.bodyUnavailableReason).toBe(baseline.bodyUnavailableReason);
  expect(result.documentUnavailable).toEqual(baseline.documentUnavailable);
  expect(result.documentAst).toEqual(baseline.documentAst);
});

test("a host without text keeps its field over a late collection headnote", async () => {
  const field = "The notice was timely.";
  const ruling = "The appeal is dismissed.";
  const comment = "The collection adds a comment.";
  for (const { late, shown } of [
    { late: comment, shown: [field, ruling, comment] },
    { late: field, shown: [ruling, field] },
  ]) {
    const id = createSafeId<"caseLawDecision">();
    const caseNumber = "3 Cdo 3/2026";
    const court = "Nejvyšší soud";
    await fixture.db.insert(caseLawDecisions).values({
      id,
      sourceId,
      sourceDocumentId: `host-field-${id}`,
      caseNumber,
      court,
      country: "CZE",
      language: "cs",
      fulltext: "",
      metadata: { legalSentence: field },
    });
    await attachCollection({
      id,
      text: `${ruling}\n\n${late}`,
      legalSentence: null,
      ast: {
        version: 1,
        source: { system: "fixture", documentId: id, webUrl: "", printUrl: "" },
        metadata: {
          caseNumber,
          court,
          ecli: null,
          decisionDate: null,
          decisionType: null,
          keywords: [],
          statutes: [],
        },
        blocks: [
          {
            type: "paragraph",
            role: "argumentation",
            id: "ruling",
            anchorId: "ruling",
            plainText: ruling,
            inlines: [{ type: "text", text: ruling }],
          },
          {
            type: "paragraph",
            role: "headnotes",
            id: "late",
            anchorId: "late",
            plainText: late,
            inlines: [{ type: "text", text: late }],
          },
        ],
      },
    });
    const result = await readApi(id);
    expect(result.bodySource.textSource).toBe("collection");
    expect(decisionReaderTextPieces(result).map(({ text }) => text)).toEqual(
      shown,
    );
  }
});

test("a legacy attachment without document_part serves the exact pre-split body byte for byte", async () => {
  const id = createSafeId<"caseLawDecision">();
  const postId = "14085";
  const recordedDetail = czNsSbirkaRecordedPage(postId);
  const rawEnvelope = encodeSourceRawEnvelope({
    listing: JSON.stringify({ postId }),
    detail: recordedDetail,
  });
  const rawKey = rawDocumentPayloadKey(
    { family: RAW_SOURCE_FAMILY.CASE_LAW, sourceId, documentId: id },
    sha256Hex(rawEnvelope),
  );
  store.put(
    envBase.S3_BUCKET,
    rawKey,
    rawEnvelope,
    SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
  );
  await fixture.db.insert(caseLawDecisions).values({
    id,
    sourceId,
    sourceDocumentId: `legacy-sbirka-${postId}`,
    caseNumber: "16 Co 468/2003",
    court: "Městský soud v Praze",
    country: "CZE",
    language: "cs",
    fulltext: "",
  });
  await fixture.db.insert(caseLawHeldDecisionAttachments).values({
    sourceId: collectionSourceId,
    sourceDocumentId: postId,
    hostDecisionId: id,
    matchBasis: HELD_DECISION_MATCH_BASIS.COURT_DOCKET_DATE,
    sourceUrl: `https://sbirka.nsoud.cz/sbirka/${postId}/`,
    sourceHash: sha256Hex(rawEnvelope),
    sourceRawS3Key: rawKey,
    sourceRawContentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
    documentPart: null,
    observedAt: new Date(observedAt),
    observationOrder: 99n,
  });
  const result = await readApi(id);
  expect(result.bodySource.textSource).toBe("collection");
  const ast = parseDocumentAst(result.documentAst);
  if (ast === null) {
    panic("Expected parsed collection AST");
  }
  expect(ast.blocks).toHaveLength(7);
  expect(ast.blocks.find(({ anchorId }) => anchorId === "p-6")?.plainText).toBe(
    "Z odůvodnění:",
  );
  expect(sha256Hex(JSON.stringify(ast.blocks))).toBe(
    "5266240cd6b0695f1cffbdbb07e44107a4c9efe41aff56379dcaae2d11403972",
  );

  // Two heading text rows on a legacy attachment without document_part: the
  // last heading row wins in either order, matching pre-split read behavior.
  const extraHeadingRow = `<tr><td></td><td><div class="detail-section__table-heading"><span>Druhy</span></div><p>Text B.</p></td></tr>`;
  const expectedRecordedText = result.fulltext;
  for (const [label, detailHtml, expectedText] of [
    [
      "appended",
      recordedDetail.replace("</tbody>", () => `${extraHeadingRow}</tbody>`),
      "Druhy\n\nText B.",
    ],
    [
      "prepended",
      recordedDetail.replace("<tbody>", () => `<tbody>${extraHeadingRow}`),
      expectedRecordedText,
    ],
  ] as const) {
    const rowId = createSafeId<"caseLawDecision">();
    const rowPostId = `${postId}-${label}`;
    const envelopeWithExtra = encodeSourceRawEnvelope({
      listing: JSON.stringify({ postId: rowPostId }),
      detail: detailHtml,
    });
    const extraKey = rawDocumentPayloadKey(
      { family: RAW_SOURCE_FAMILY.CASE_LAW, sourceId, documentId: rowId },
      sha256Hex(envelopeWithExtra),
    );
    store.put(
      envBase.S3_BUCKET,
      extraKey,
      envelopeWithExtra,
      SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
    );
    await fixture.db.insert(caseLawDecisions).values({
      id: rowId,
      sourceId,
      sourceDocumentId: `legacy-sbirka-${rowPostId}`,
      caseNumber: `16 Co 468/2003-${label}`,
      court: "Městský soud v Praze",
      country: "CZE",
      language: "cs",
      fulltext: "",
    });
    await fixture.db.insert(caseLawHeldDecisionAttachments).values({
      sourceId: collectionSourceId,
      sourceDocumentId: rowPostId,
      hostDecisionId: rowId,
      matchBasis: HELD_DECISION_MATCH_BASIS.COURT_DOCKET_DATE,
      sourceUrl: `https://sbirka.nsoud.cz/sbirka/${rowPostId}/`,
      sourceHash: sha256Hex(envelopeWithExtra),
      sourceRawS3Key: extraKey,
      sourceRawContentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
      documentPart: null,
      observedAt: new Date(observedAt),
      observationOrder: 100n,
    });
    const extraResult = await readApi(rowId);
    expect(extraResult.bodySource.textSource).toBe("collection");
    expect(extraResult.fulltext).toBe(expectedText);
  }
});

test("Condition 4: composition conflict names itself in logs and keeps the decision readable instead of unavailable", async () => {
  const makeFixture = async (
    label: string,
    parts: readonly {
      postId: string;
      sectionNumber: number;
      observedAt: string;
      texts: readonly string[];
    }[],
  ) => {
    const id = createSafeId<"caseLawDecision">();
    await fixture.db.insert(caseLawDecisions).values({
      id,
      sourceId,
      sourceDocumentId: `conflict-host-${label}`,
      caseNumber: `1 Ts ${label}/2026`,
      court: "Nejvyšší soud",
      country: "CZE",
      language: "cs",
      fulltext: "",
    });
    for (const part of parts) {
      const payload: CorpusPayload = {
        text: part.texts.join("\n\n"),
        sections: [],
        ast: {
          version: 1,
          source: {
            system: "sbirka.nsoud.cz",
            documentId: part.postId,
            webUrl: `https://sbirka.nsoud.cz/sbirka/${part.postId}/`,
            printUrl: "",
          },
          metadata: {
            caseNumber: `1 Ts ${label}/2026`,
            court: "Nejvyšší soud",
            ecli: null,
            decisionDate: "2026-01-01",
            decisionType: "rozhodnutí",
            keywords: [],
            statutes: [],
          },
          blocks: part.texts.map((text, index) => ({
            type: "paragraph",
            id: `b-${index}`,
            anchorId: `p-${index + 1}`,
            plainText: text,
            inlines: [{ type: "text", text }],
          })),
        },
      };
      const encoded = encodeCollectionDocumentBody(payload).unwrap();
      const hash = sha256Hex(encoded);
      const bodyKey = rawDocumentPayloadKey(
        { family: RAW_SOURCE_FAMILY.CASE_LAW, sourceId, documentId: id },
        hash,
      );
      store.put(
        envBase.S3_BUCKET,
        bodyKey,
        encoded,
        COLLECTION_DOCUMENT_BODY_CONTENT_TYPE,
      );
      await fixture.db.insert(caseLawHeldDecisionAttachments).values({
        sourceId: collectionSourceId,
        sourceDocumentId: part.postId,
        hostDecisionId: id,
        matchBasis: HELD_DECISION_MATCH_BASIS.COURT_DOCKET_DATE,
        matchEvidence: {
          status: "matched",
          basis: HELD_DECISION_MATCH_BASIS.COURT_DOCKET_DATE,
          ecliDiscrepancy: null,
        },
        documentPart: {
          extent: "section",
          sectionNumber: part.sectionNumber,
          firstBlock: 1,
          afterLastBlock: 2,
          collectionLabel: "Č. 5",
          legalSentence: null,
          keywords: [],
        },
        documentBodyS3Key: bodyKey,
        documentBodySha256: hash,
        sourceUrl: `https://sbirka.nsoud.cz/sbirka/${part.postId}/`,
        sourceHash: hash,
        observedAt: new Date(part.observedAt),
        observationOrder: 1n,
      });
    }
    return id;
  };

  // 1. Shared-context word conflict across 3 parts (2 agree, 1 conflicts):
  //    serves the coherent 2-part text, never unavailable, logs the named conflict,
  //    and keeps the conflicting post visible as related provenance.
  const contextConflictId = await makeFixture("ctx", [
    {
      postId: "ctx-1",
      sectionNumber: 1,
      observedAt: "2026-01-01T12:00:00.000Z",
      texts: ["Společný úvod.", "První oddíl.", "Společný závěr."],
    },
    {
      postId: "ctx-2",
      sectionNumber: 2,
      observedAt: "2026-01-01T12:00:00.000Z",
      texts: ["Společný úvod.", "Druhý oddíl.", "Společný závěr."],
    },
    {
      postId: "ctx-3",
      sectionNumber: 3,
      observedAt: "2027-01-01T12:00:00.000Z",
      texts: ["Odlišný úvod.", "Třetí oddíl.", "Společný závěr."],
    },
  ]);

  // 2. Same-section word conflict across 2 parts: serves the already-served post,
  //    never unavailable, and names section-conflict in the log.
  const sectionConflictId = await makeFixture("sec", [
    {
      postId: "sec-1",
      sectionNumber: 1,
      observedAt: "2026-01-01T12:00:00.000Z",
      texts: ["Společný úvod.", "Původní znění oddílu.", "Společný závěr."],
    },
    {
      postId: "sec-2",
      sectionNumber: 1,
      observedAt: "2027-01-01T12:00:00.000Z",
      texts: ["Společný úvod.", "Pozměněné znění oddílu.", "Společný závěr."],
    },
  ]);

  const warnLog = spyOn(logger, "warn").mockImplementation(() => undefined);
  try {
    const ctxRead = await readApi(contextConflictId);
    expect(ctxRead.documentReadFailed).toBe(false);
    expect(ctxRead.documentUnavailable).toBe(false);
    expect(ctxRead.bodySource.textSource).toBe("collection");
    expect(ctxRead.fulltext).toContain("První oddíl.");
    expect(ctxRead.fulltext).toContain("Druhý oddíl.");
    if (ctxRead.bodySource.textSource !== "collection") {
      return panic("Expected collection bodySource");
    }
    expect(
      ctxRead.bodySource.provenance.records.map(
        ({ sourceDocumentId, contribution }) => [
          sourceDocumentId,
          contribution,
        ],
      ),
    ).toEqual([
      ["ctx-1", "body"],
      ["ctx-2", "body"],
      ["ctx-3", "related"],
    ]);
    expect(warnLog).toHaveBeenCalledWith(
      COLLECTION_BODY_COMPOSITION_CONFLICT_EVENT,
      expect.objectContaining({
        decisionId: contextConflictId,
        reason: "common-context-conflict",
        omittedSourceDocumentIds: ["ctx-3"],
      }),
    );

    const secRead = await readApi(sectionConflictId);
    expect(secRead.documentReadFailed).toBe(false);
    expect(secRead.documentUnavailable).toBe(false);
    expect(secRead.bodySource.textSource).toBe("collection");
    expect(secRead.fulltext).toContain("Původní znění oddílu.");
    if (secRead.bodySource.textSource !== "collection") {
      return panic("Expected collection bodySource");
    }
    expect(
      secRead.bodySource.provenance.records.map(
        ({ sourceDocumentId, contribution }) => [
          sourceDocumentId,
          contribution,
        ],
      ),
    ).toEqual([
      ["sec-1", "body"],
      ["sec-2", "related"],
    ]);
    expect(warnLog).toHaveBeenCalledWith(
      COLLECTION_BODY_COMPOSITION_CONFLICT_EVENT,
      expect.objectContaining({
        decisionId: sectionConflictId,
        reason: "section-conflict",
        omittedSourceDocumentIds: ["sec-2"],
      }),
    );
  } finally {
    warnLog.mockRestore();
  }
  return undefined;
});

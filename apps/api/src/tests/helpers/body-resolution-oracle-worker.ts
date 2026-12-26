import { panic, Result } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { mkdir } from "node:fs/promises";
import path from "node:path";

import type { ReadDecisionTextFields } from "@stll/api-contract/case-law-text-field";
import type { DocumentAst, ParagraphBlock } from "@stll/legal-ast/document-ast";
import type { DecisionSection } from "@stll/legal-ast/document-types";
import { sha256Hex } from "@stll/sha256/bun";
import { withTestConfig } from "@stll/test-state";

import { corpusStorageMode, envBase } from "@/api/env-base";
import type { CaseLawPublicReadTransaction } from "@/api/lib/case-law-public-read-db";

import { readFullOutputReference } from "./body-resolution-full-reference";
import {
  BODY_ORACLE_SHARD_COUNT,
  BODY_ORACLE_SHARD_ENV,
  bodyOracleShardOf,
  canonicalOracleJson,
  oracleResultDirectory,
} from "./body-resolution-oracle-snapshot";
import {
  BODY_RESOLUTION_REVIEW_CASES,
  PRINTED_CASE_NUMBER,
} from "./body-resolution-review-cases";
import { mcpPageOf } from "./decision-mcp-response";
import { mobileCaptureOf } from "./decision-mobile-response";
import { webViewsOf } from "./decision-web-response";

const fullReference = await readFullOutputReference();

const { databaseRelations } = await import("@/api/db/database-relations");
const { caseLawDecisions, caseLawSources, caseLawHeldDecisionAttachments } =
  await import("@/api/db/schema");
const { caseLawPublicReadDb } =
  await import("@/api/lib/case-law-public-read-db");
const { toSafeId } = await import("@/api/lib/branded-types");
const { caseLawSourceRow } =
  await import("@/api/tests/helpers/case-law-source-row");
const { asTestRaw } = await import("@/api/tests/helpers/test-tool-set");
const { createTestPglite, withPublicLawReaderRole } =
  await import("@/api/tests/pglite-test-db");
const { startFakeS3 } = await import("@/api/tests/helpers/fake-s3");
const { corpusKeys, corpusContentHash } =
  await import("@/api/lib/legal-search/corpus-storage");
const { corpusPayloadFrames } =
  await import("@/api/lib/legal-search/corpus-payload-frames");
const { encodeCollectionDocumentBody, COLLECTION_DOCUMENT_BODY_CONTENT_TYPE } =
  await import("@/api/lib/legal-search/collection-document-part");
const { rawDocumentPayloadKey, RAW_SOURCE_FAMILY } =
  await import("@/api/lib/legal-search/raw-source-storage");
const { HELD_DECISION_MATCH_BASIS } =
  await import("@/api/lib/legal-search/held-decision-attachment-values");
const owner =
  await import("@/api/handlers/case-law/decisions/get-deferred-document");
const { isDeferredDocumentFetchable } =
  await import("@/api/handlers/case-law/decisions/document-demand");
const { withTransientDocument } =
  await import("@/api/handlers/case-law/decisions/transient-document");
const { withRedistributableSubject } =
  await import("@/api/lib/case-law/public-subject");
const collectionOwner =
  await import("@/api/handlers/case-law/decisions/collection-body");
const publicationGate = await import("@/api/lib/case-law/public-subject");
const reader = await import("@stll/decision-reader/reader-text-pieces.logic");
const {
  absentDecisionTextFields,
  presentTextField,
  TEXT_ABSENCE_REASON,
  DECISION_TEXT_FIELD,
} = await import("@stll/case-law-ingestion-core/decision-text");
const { readDecisionReaderSource } =
  await import("@/api/handlers/case-law/decisions/reader");
const { projectDecisionReader } =
  await import("@/api/handlers/case-law/decisions/read-response");
const { parseDocumentAst } = await import("@stll/legal-ast/document-ast");
const { visibleDecisionBlocks, readerSelectionMatches } =
  await import("@stll/legal-ast/case-law-reader");
const { resolvedDecisionBodyOf } =
  await import("@/api/handlers/case-law/decisions/body-payload");
const { locateCitationSpans } =
  await import("@stll/legal-ast/citation-passage");

const CITE = "2 Cdo 2/2020";
const NOTE = `Publisher 📖 headnote cites ${CITE}.`;
const BODY = `Host judgment 📖 cites ${CITE}.`;
const PLAIN = `Plain judgment 📖 cites ${CITE}.`;
const FETCHED = `Fetched judgment 📖 cites ${CITE}.`;
const paragraph = (
  id: string,
  text: string,
  role?: ParagraphBlock["role"],
): ParagraphBlock => ({
  type: "paragraph",
  id,
  anchorId: id === "publisher-note" ? "saved-note" : id,
  ...(role === undefined ? {} : { role }),
  plainText: text,
  inlines: [{ type: "text", text }],
});
const astOf = (
  label: string,
  body: "none" | "top" | "body",
  headnote = NOTE,
): DocumentAst => ({
  version: 1,
  source: {
    system: label,
    documentId: label,
    webUrl: "https://example.test/source",
    printUrl: "",
  },
  metadata: {
    caseNumber: "1 Cdo 1/2026",
    court: "Synthetic Court",
    ecli: null,
    decisionDate: null,
    decisionType: null,
    keywords: [],
    statutes: [],
  },
  blocks:
    body === "none"
      ? []
      : [
          paragraph("publisher-note", headnote, "headnotes"),
          paragraph("publisher-abstract", "Publisher abstract.", "summary"),
          ...(body === "body" ? [paragraph("body", BODY)] : []),
        ],
});
type FetchedPayload = {
  documentAst: DocumentAst | null;
  fulltext: string | null;
  sections: DecisionSection[];
};
const defaultFetched = (): FetchedPayload => ({
  documentAst: {
    ...astOf("fetched", "none"),
    blocks: [paragraph("publisher-note", FETCHED)],
  },
  fulltext: FETCHED,
  sections: [],
});

type Cell = {
  key: string;
  family: "matrix" | "existing" | "identity" | "generated";
  host: "none" | "top" | "body";
  plaintext: "none" | "present" | "unreadable" | "empty";
  collection: "none" | "partial" | "preferred-complete" | "top-only";
  pointers: boolean;
  deferred: boolean;
  redacted: boolean;
  metadataHeadnotes?: boolean;
  singleHeadnote?: boolean;
  collectionSnapshot?: "missing" | "corrupt";
  withdrawal?: "before-read" | "during-fetch";
  ordinarySingleBody?: boolean;
  printedCaseNumber?: string;
  noDocumentUrl?: boolean;
  allObjectsUnreadable?: boolean;
  fetched?: ReturnType<typeof defaultFetched>;
  identity?: "fulltext" | "arbitrary";
  publisherRoles?: ParagraphBlock["role"][];
  publisherField?: "legalSentence" | "abstract" | "summary";
  sectionsOnly?: boolean;
  generatedCollision?: {
    family: string;
    kind: "field" | "plaintext" | "collection";
    id: string;
    anchorId: string;
    role: ParagraphBlock["role"];
    field?: keyof ReadDecisionTextFields;
    collision: "both" | "id" | "anchor";
  };
};
const cells: Cell[] = [];
for (const host of ["none", "top", "body"] as const) {
  for (const plaintext of ["none", "present", "unreadable"] as const) {
    for (const collection of [
      "none",
      "partial",
      "preferred-complete",
    ] as const) {
      for (const pointers of [false, true]) {
        for (const deferred of [false, true]) {
          for (const redacted of [false, true]) {
            cells.push({
              key: `h=${host};p=${plaintext};c=${collection};ptr=${Number(pointers)};defer=${Number(deferred)};red=${Number(redacted)}`,
              family: "matrix",
              host,
              plaintext,
              collection,
              pointers,
              deferred,
              redacted,
            });
          }
        }
      }
    }
  }
}
const named = (key: string, overrides: Partial<Cell>): Cell => ({
  key,
  family: "existing",
  host: "none",
  plaintext: "none",
  collection: "none",
  pointers: false,
  deferred: true,
  redacted: false,
  ...overrides,
});
cells.push(
  named("stored top matter", {
    host: "top",
    plaintext: "empty",
    pointers: true,
  }),
  named("stored plaintext", { plaintext: "present", pointers: true }),
  named("stored top matter and plaintext", {
    host: "top",
    plaintext: "present",
    pointers: true,
  }),
  named("stored top matter unreadable plaintext", {
    host: "top",
    plaintext: "unreadable",
    pointers: true,
  }),
  named("stored structured body and plaintext", {
    host: "body",
    plaintext: "present",
    pointers: true,
  }),
  named("stored neither", { noDocumentUrl: true }),
  named("stored all objects unreadable", {
    pointers: true,
    plaintext: "unreadable",
    allObjectsUnreadable: true,
  }),
  named("hydrated top matter", {
    fetched: {
      documentAst: astOf("fetched", "top"),
      fulltext: null,
      sections: [],
    },
  }),
  named("hydrated plaintext", {
    fetched: { documentAst: null, fulltext: FETCHED, sections: [] },
  }),
  named("hydrated top matter and plaintext", {
    fetched: {
      documentAst: astOf("fetched", "top"),
      fulltext: FETCHED,
      sections: [],
    },
  }),
  named("hydrated structured body and plaintext", {
    fetched: {
      documentAst: astOf("fetched", "body"),
      fulltext: FETCHED,
      sections: [],
    },
  }),
  named("hydrated neither", {
    fetched: { documentAst: null, fulltext: null, sections: [] },
  }),
  named("saved host note newly eligible transition", { host: "top" }),
  named("old inline source never hydrated", { host: "top", deferred: false }),
  named("preferred collection unreadable host plaintext", {
    host: "top",
    plaintext: "unreadable",
    pointers: true,
    collection: "preferred-complete",
  }),
  named("preferred collection with host field headnotes", {
    collection: "preferred-complete",
    metadataHeadnotes: true,
  }),
  named("headnote-only retained collection", {
    collection: "top-only",
    host: "top",
  }),
  named("empty plaintext without pointers", {
    host: "top",
    plaintext: "empty",
  }),
);

// Append-only coordinates: the original reference inputs retain their indices.
for (const identity of ["fulltext", "arbitrary"] as const) {
  for (const role of ["headnotes", "syllabus", "summary"] as const) {
    for (const sectionsOnly of [false, true]) {
      for (const plaintext of ["none", "present"] as const) {
        cells.push(
          named(
            `identity=${identity};role=${role};sections=${Number(sectionsOnly)};p=${plaintext}`,
            {
              family: "identity",
              host: "top",
              deferred: false,
              plaintext,
              identity,
              publisherRoles: [role],
              sectionsOnly,
            },
          ),
        );
      }
    }
  }
  for (const publisherRoles of [
    ["headnotes", "syllabus", "summary"],
    ["headnotes", "summary", "syllabus"],
    ["syllabus", "headnotes", "summary"],
    ["syllabus", "summary", "headnotes"],
    ["summary", "headnotes", "syllabus"],
    ["summary", "syllabus", "headnotes"],
  ] as const) {
    for (const sectionsOnly of [false, true]) {
      cells.push(
        named(
          `identity=${identity};roles=${publisherRoles.join(",")};sections=${Number(sectionsOnly)};fields=1`,
          {
            family: "identity",
            host: "top",
            deferred: false,
            plaintext: "present",
            identity,
            publisherRoles: [...publisherRoles],
            sectionsOnly,
            metadataHeadnotes: true,
          },
        ),
      );
    }
  }
}
for (const publisherField of [
  "legalSentence",
  "abstract",
  "summary",
] as const) {
  for (const sectionsOnly of [false, true]) {
    for (const plaintext of ["none", "present"] as const) {
      cells.push(
        named(
          `field=${publisherField};sections=${Number(sectionsOnly)};p=${plaintext}`,
          {
            family: "identity",
            deferred: false,
            plaintext,
            publisherField,
            sectionsOnly,
          },
        ),
      );
    }
  }
}

const partialCollectionAst = (): DocumentAst => ({
  ...astOf("partial", "none"),
  blocks: [
    paragraph(
      "collection-note",
      `Collection 📖 note cites ${CITE}.`,
      "headnotes",
    ),
    paragraph("section-one", `Partial judgment 📖 cites ${CITE}.`),
    paragraph("closing", "Common closing."),
  ],
});

const collectionCollisionFixtures = () => {
  const base = partialCollectionAst();
  const context = base.blocks[0];
  const firstBody = base.blocks[1];
  if (context?.type !== "paragraph" || firstBody?.type !== "paragraph") {
    panic("Missing the collection fixture's context or first body block");
  }
  const secondBody: ParagraphBlock = {
    ...firstBody,
    id: `next:${firstBody.id}`,
    anchorId: `next:${firstBody.anchorId}`,
  };
  const commonContext: ParagraphBlock = {
    ...context,
    plainText: "Same sentence.",
    inlines: [{ type: "text", text: "Same sentence." }],
  };
  return {
    firstGenerated: firstBody,
    publications: [
      {
        sectionNumber: 1,
        ast: {
          ...base,
          blocks: [commonContext, ...base.blocks.slice(1)],
        },
      },
      {
        sectionNumber: 2,
        ast: {
          ...base,
          blocks: [commonContext, secondBody, ...base.blocks.slice(2)],
        },
      },
    ],
  };
};

const hostAstOf = (cell: Cell): DocumentAst | null => {
  if (cell.ordinarySingleBody) {
    return {
      ...astOf("ordinary", "none"),
      blocks: [paragraph("ordinary-only", "Ordinary judgment.")],
    };
  }
  if (cell.generatedCollision !== undefined) {
    const collision = cell.generatedCollision;
    const block = paragraph(
      collision.collision === "anchor" ? "publisher-host-id" : collision.id,
      "Same sentence.",
      collision.role,
    );
    return {
      ...astOf("host", "none"),
      blocks: [
        {
          ...block,
          anchorId:
            collision.collision === "id"
              ? "publisher-host-anchor"
              : collision.anchorId,
        },
      ],
    };
  }
  if (cell.host === "none") {
    return null;
  }
  const ast = astOf("host", cell.host);
  if (cell.printedCaseNumber !== undefined) {
    return {
      ...ast,
      blocks: [
        paragraph("printed-number", cell.printedCaseNumber, "case-number"),
        ...ast.blocks,
      ],
    };
  }
  if (cell.publisherRoles === undefined) {
    return ast;
  }
  return {
    ...ast,
    blocks: cell.publisherRoles.map((role, index) => {
      const id =
        cell.identity === "fulltext"
          ? `fulltext:${String(index)}`
          : `publisher/custom:${String(index + 41)}`;
      return paragraph(id, `Publisher ${String(role)} 📖 cites ${CITE}.`, role);
    }),
  };
};
const sectionsOf = (cell: Cell): DecisionSection[] =>
  cell.sectionsOnly
    ? [
        {
          index: 0,
          type: "ruling",
          title: "Publisher ruling",
          text: `Section-only judgment cites ${CITE}.`,
        },
      ]
    : [];

let client: Awaited<ReturnType<typeof createTestPglite>>;
const makeDb = (database: Awaited<ReturnType<typeof createTestPglite>>) =>
  drizzle({ client: database, relations: databaseRelations });
let db: ReturnType<typeof makeDb>;
let identityIndex = 1000;
const uuid = (n: number) =>
  `00000000-0000-7000-8000-${n.toString(16).padStart(12, "0")}`;
let store: ReturnType<typeof startFakeS3>;
const sourceIds = {
  deferred: toSafeId<"caseLawSource">(uuid(1)),
  inline: toSafeId<"caseLawSource">(uuid(2)),
};
// timeout: constructs one fresh embedded database and synthetic object server.
beforeAll(async () => {
  client = await createTestPglite();
  db = makeDb(client);
  store = startFakeS3();
  await db.insert(caseLawSources).values([
    {
      ...caseLawSourceRow({ id: sourceIds.deferred, adapterKey: "sk-courts" }),
      createdAt: new Date("2026-01-01T00:00:00Z"),
      updatedAt: new Date("2026-01-01T00:00:00Z"),
    },
    {
      ...caseLawSourceRow({ id: sourceIds.inline, adapterKey: "cz-ns" }),
      createdAt: new Date("2026-01-01T00:00:00Z"),
      updatedAt: new Date("2026-01-01T00:00:00Z"),
    },
  ]);
}, 120_000);
afterAll(async () => {
  store.stop();
  await client.close();
});

const retain = async (
  id: string,
  sourceId: string,
  postId: string,
  documentPart: unknown,
  ast: DocumentAst,
  text: string,
  snapshotStatus?: Cell["collectionSnapshot"],
) => {
  const encoded = encodeCollectionDocumentBody({ ast, text, sections: [] });
  if (Result.isError(encoded)) {
    panic("Invalid synthetic retained fixture");
  }
  const digest = sha256Hex(encoded.value);
  const objectKey = rawDocumentPayloadKey(
    {
      family: RAW_SOURCE_FAMILY.CASE_LAW,
      sourceId: asTestRaw(sourceId),
      documentId: asTestRaw(id),
    },
    digest,
  );
  if (snapshotStatus !== "missing") {
    store.put(
      envBase.S3_BUCKET,
      objectKey,
      snapshotStatus === "corrupt"
        ? "Synthetic corrupt snapshot"
        : encoded.value,
      COLLECTION_DOCUMENT_BODY_CONTENT_TYPE,
    );
  }
  await db.insert(caseLawHeldDecisionAttachments).values({
    sourceId: asTestRaw(sourceId),
    sourceDocumentId: postId,
    hostDecisionId: asTestRaw(id),
    matchBasis: HELD_DECISION_MATCH_BASIS.COURT_DOCKET_DATE,
    matchEvidence: {
      status: "matched",
      basis: HELD_DECISION_MATCH_BASIS.COURT_DOCKET_DATE,
      ecliDiscrepancy: null,
    },
    documentPart: asTestRaw(documentPart),
    documentBodyS3Key: objectKey,
    documentBodySha256: digest,
    sourceHash: digest,
    sourceUrl: `https://example.test/${postId}`,
    observedAt: new Date("2026-01-01T00:00:00Z"),
    observationOrder: 1n,
  });
};

const seedHostPointers = async (
  cell: Cell,
  id: ReturnType<typeof toSafeId<"caseLawDecision">>,
  ast: ReturnType<typeof astOf> | null,
  fulltext: string | null,
) => {
  if (cell.pointers) {
    // Real codec/key owners seed historical readable triples, including
    // empty triples the current writer correctly declines to create.
    const payload = {
      text: fulltext,
      ast: ast ?? {},
      sections: sectionsOf(cell),
    };
    const contentHash = corpusContentHash(asTestRaw(payload));
    const receipt = {
      ...corpusKeys({
        documentId: id,
        jurisdiction: cell.deferred ? "SVK" : "CZE",
        contentHash,
      }),
      contentHash,
    };
    const frames = await corpusPayloadFrames(asTestRaw(payload));
    const bucket = envBase.LEGAL_CORPUS_S3_BUCKET ?? envBase.S3_BUCKET;
    store.put(bucket, receipt.textKey, frames.text, "application/zstd");
    store.put(bucket, receipt.sectionsKey, frames.sections, "application/zstd");
    store.put(bucket, receipt.astKey, frames.ast, "application/zstd");
    return {
      contentHash: receipt.contentHash,
      astS3Key: cell.allObjectsUnreadable
        ? `${id}/unreadable-ast.zst`
        : receipt.astKey,
      textS3Key:
        cell.plaintext === "unreadable"
          ? `${id}/unreadable-text.zst`
          : receipt.textKey,
      normalizedS3Key: receipt.sectionsKey,
    };
  }
  return {};
};

const retainCellCollection = async (
  cell: Cell,
  id: ReturnType<typeof toSafeId<"caseLawDecision">>,
  sourceId: ReturnType<typeof toSafeId<"caseLawSource">>,
  sourceDocumentId: string,
) => {
  if (
    cell.collection === "preferred-complete" ||
    cell.collection === "top-only"
  ) {
    const collectionAst = astOf(
      "collection-edition",
      cell.collection === "top-only" ? "top" : "body",
      `Collection 📖 headnote cites ${CITE}.`,
    );
    await retain(
      id,
      sourceId,
      sourceDocumentId,
      { extent: "unclassified", legalSentence: null, keywords: [] },
      collectionAst,
      "",
    );
    await retain(
      id,
      sourceId,
      `edition-${id}`,
      { extent: "complete", legalSentence: null, keywords: [] },
      collectionAst,
      cell.collection === "top-only" ? "" : "Complete collected judgment.",
    );
  } else if (cell.collection === "partial") {
    const publications =
      cell.generatedCollision?.kind === "collection"
        ? collectionCollisionFixtures().publications
        : [{ sectionNumber: 1, ast: partialCollectionAst() }];
    for (const [index, publication] of publications.entries()) {
      await retain(
        id,
        sourceId,
        index === 0 ? sourceDocumentId : `edition-${id}`,
        {
          extent: "section",
          sectionNumber: publication.sectionNumber,
          firstBlock: 1,
          afterLastBlock: 2,
          collectionLabel: "Synthetic collection",
          legalSentence: null,
          keywords: [],
        },
        publication.ast,
        "Partial judgment.",
        cell.collectionSnapshot,
      );
    }
  }
};

const cellDerivedInputs = (cell: Cell) => {
  const schemaConstrained =
    cell.redacted &&
    (cell.host !== "none" || cell.plaintext === "present" || cell.pointers);
  const normalizationKey = JSON.stringify({
    host: cell.redacted ? "erased" : cell.host,
    plaintext: cell.redacted ? "erased" : cell.plaintext,
    collection: cell.collection,
    pointers: cell.redacted ? false : cell.pointers,
    deferred: cell.deferred,
    redacted: cell.redacted,
    noDocumentUrl: cell.noDocumentUrl ?? false,
    metadataHeadnotes: cell.redacted
      ? false
      : (cell.metadataHeadnotes ?? false),
    ...(cell.family === "identity"
      ? {
          identity: cell.identity ?? null,
          publisherRoles: cell.publisherRoles ?? null,
          publisherField: cell.publisherField ?? null,
          sections: sectionsOf(cell),
        }
      : {}),
    ...(cell.generatedCollision === undefined
      ? {}
      : { generatedCollision: cell.generatedCollision }),
    fetched:
      !cell.redacted && cell.deferred
        ? (cell.fetched ?? defaultFetched())
        : null,
  });
  return { schemaConstrained, normalizationKey };
};

const withdrawSource = async (
  sourceId: ReturnType<typeof toSafeId<"caseLawSource">>,
) => {
  await db
    .update(caseLawSources)
    .set({
      descriptor: {
        license: "restricted",
        attribution: null,
        allowsRedistribution: false,
        allowsDerivedAi: false,
      },
    })
    .where(eq(caseLawSources.id, sourceId));
};

const createCell = async (cell: Cell) => {
  const id = toSafeId<"caseLawDecision">(uuid(identityIndex++));
  const sourceId = cell.deferred ? sourceIds.deferred : sourceIds.inline;
  const withdraw = async () => await withdrawSource(sourceId);
  if (cell.withdrawal === "before-read") {
    await withdraw();
  }
  const sourceDocumentId = `own-${id}`;
  const ast = cell.singleHeadnote
    ? {
        ...astOf("headnote", "none"),
        blocks: [paragraph("publisher-note", NOTE, "headnotes")],
      }
    : hostAstOf(cell);
  let fulltext: string | null = null;
  if (cell.plaintext === "present") {
    fulltext = cell.generatedCollision === undefined ? PLAIN : "Judgment.";
  } else if (cell.plaintext === "empty") {
    fulltext = "";
  }
  const pointers = await seedHostPointers(cell, id, ast, fulltext);
  await db.insert(caseLawDecisions).values({
    id,
    sourceId,
    sourceDocumentId,
    caseNumber: "1 Cdo 1/2026",
    court: "Synthetic Court",
    country: cell.deferred ? "SVK" : "CZE",
    language: "sk",
    documentAst: asTestRaw(ast),
    fulltext,
    ...(cell.sectionsOnly ? { sections: sectionsOf(cell) } : {}),
    documentUrl: cell.noDocumentUrl
      ? null
      : `https://example.test/document/${id}`,
    sourceUrl: `https://example.test/source/${id}`,
    metadata: (() => {
      if (cell.generatedCollision?.field !== undefined) {
        return { [cell.generatedCollision.field]: "Same sentence." };
      }
      if (cell.metadataHeadnotes) {
        return {
          legalSentence: "Host field headnote.",
          abstract: "Host field abstract.",
        };
      }
      if (cell.publisherField !== undefined) {
        return {
          [cell.publisherField]: `Publisher field ${cell.publisherField} 📖 cites ${CITE}.`,
        };
      }
      return {};
    })(),
    redactedAt: null,
    ...pointers,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    updatedAt: new Date("2026-01-01T00:00:00Z"),
  });
  await retainCellCollection(cell, id, sourceId, sourceDocumentId);
  // The actual schema forbids a redacted row retaining body/hash. Execute
  // the legitimate post-redaction public-gate control rather than bypass it.
  const { schemaConstrained, normalizationKey } = cellDerivedInputs(cell);
  if (cell.redacted) {
    await db
      .update(caseLawDecisions)
      .set({
        redactedAt: new Date("2026-01-01T00:00:00Z"),
        fulltext: null,
        sections: null,
        documentAst: null,
        contentHash: null,
        textS3Key: null,
        normalizedS3Key: null,
        astS3Key: null,
        sourceRaw: null,
        sourceRawS3Key: null,
        sourceRawContentType: null,
        analysis: null,
        metadata: {},
      })
      .where(eq(caseLawDecisions.id, id));
  }
  const actualPointers = cell.redacted
    ? {
        contentHash: null,
        astS3Key: null,
        textS3Key: null,
        normalizedS3Key: null,
      }
    : pointers;
  let pgTextReads = 0;
  const readPublic = async <T>(
    read: (tx: CaseLawPublicReadTransaction) => Promise<T>,
  ): Promise<T> =>
    await withPublicLawReaderRole(db, async (tx) => {
      const proxy = new Proxy(tx, {
        get(target, key): unknown {
          const value: unknown = Reflect.get(target, key, target);
          if (key === "select" && typeof value === "function") {
            return (fields: Record<string, unknown> | undefined): unknown => {
              if (
                fields !== undefined &&
                Object.keys(fields).length === 1 &&
                "fulltext" in fields
              ) {
                pgTextReads += 1;
                if (!cell.pointers && cell.plaintext === "unreadable") {
                  panic("Synthetic unavailable plaintext column");
                }
              }
              return Reflect.apply(value, target, [fields]);
            };
          }
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      return await read(asTestRaw(proxy));
    });
  const caseLawDb = Object.assign(readPublic, caseLawPublicReadDb);
  const context = await publicationGate.withRedistributableSubject(
    asTestRaw(caseLawDb),
    "pages",
    { kind: "id", id },
    async (subject) => {
      const selection = await collectionOwner.readCollectionPublications({
        tx: subject.tx,
        decisionId: id,
      });
      return collectionOwner.canonicalCollectionBodyContextOf({
        selection,
        source: {
          id: sourceId,
          name: "Fixture",
          adapterKey: cell.deferred ? "sk-courts" : "cz-ns",
          descriptor: null,
        },
        sourceUrl: `https://example.test/source/${id}`,
        sourceObservedAt: null,
      });
    },
  );
  if (cell.collectionSnapshot !== undefined) {
    expect(context).toMatchObject({
      status: "collection",
      selfExtent: "section",
      preferredBody: "collection",
    });
  }
  if (!cell.redacted && cell.collection === "preferred-complete") {
    expect(context?.status).toBe("collection");
    if (context?.status === "collection") {
      expect(context.preferredBody).toBe("collection");
    }
  }
  return {
    id,
    schemaConstrained,
    normalizationKey,
    actualPointers,
    inputReceipt: {
      id,
      sourceId,
      sourceDocumentId,
      hostAst: cell.redacted ? null : ast,
      ...(cell.family === "identity" ? { sections: sectionsOf(cell) } : {}),
      fulltext: cell.redacted ? null : fulltext,
      pointers: actualPointers,
      documentUrl: cell.noDocumentUrl
        ? null
        : `https://example.test/document/${id}`,
      redacted: cell.redacted,
    },
    caseLawDb,
    withdraw,
    pgTextReads: () => pgTextReads,
    preference:
      context === null
        ? { status: "blocked-by-public-gate" }
        : {
            status: context.status,
            ...(context.status === "collection"
              ? {
                  preferredBody: context.preferredBody,
                  selfExtent: context.selfExtent,
                }
              : {}),
          },
    pointers,
  };
};

const canonical = canonicalOracleJson;
const capturePublicSurfaces = async (
  value: Parameters<typeof projectDecisionReader>[0],
  captureFull: boolean,
) => {
  const rawResponse: unknown = await Response.json(value).json();
  const wire = projectDecisionReader(value);
  const wireResponse: unknown = await Response.json(wire).json();
  const views = await webViewsOf(
    wire,
    captureFull
      ? [
          { showReaderControls: false, annotated: false },
          { showReaderControls: false, annotated: true },
          { showReaderControls: true, annotated: false },
          { showReaderControls: true, annotated: true },
        ]
      : [{ showReaderControls: true, annotated: false }],
  );
  const primary =
    views.find((view) => view.showReaderControls && !view.annotated) ??
    panic("Missing primary reader view");
  const capturedMobile = await mobileCaptureOf(wire);
  const mobile = "page" in capturedMobile ? capturedMobile : null;
  const mcp = await mcpPageOf(value, captureFull);
  return {
    status: "read" as const,
    mobile,
    web: { html: primary.html, owners: primary.owners },
    mcp,
    fullOutput: captureFull
      ? {
          kind: "read" as const,
          rawResponse,
          wireResponse,
          documentState: owner.decisionDocumentState(value, false),
          web: views.map(({ showReaderControls, annotated, html }) => ({
            hydrated: showReaderControls,
            annotated,
            html,
          })),
          mobile: mobile === null ? capturedMobile : { page: mobile.page },
          mcp: mcp.raw,
        }
      : null,
  };
};

const snapshot = async (
  read: Awaited<ReturnType<typeof owner.readGatedDecisionWithDocument>>,
  caseLawDb: Awaited<ReturnType<typeof createCell>>["caseLawDb"],
  recordFull: boolean,
) => {
  if (read === null) {
    return {
      status: "not_found" as const,
      fullOutput: { kind: "not_found" as const, rawResponse: null },
      bodyNonempty: false,
      pieces: [],
      paragraphs: [],
      selectors: [],
      citations: [],
      flags: null,
      selected: null,
      mobile: null,
    };
  }
  if (!("documentPending" in read)) {
    return {
      status: "unexpected_response" as const,
      value: canonical(read),
      bodyNonempty: false,
      pieces: [],
      paragraphs: [],
      selectors: [],
      citations: [],
      flags: null,
      selected: null,
      mobile: null,
    };
  }
  const value = read;
  const app = await readDecisionReaderSource({
    caseLawDb,
    decisionId: value.id,
    phase: "blocks",
    audience: "app",
    surface: "pages",
  });
  const ast = parseDocumentAst(value.documentAst);
  const pieces = reader.decisionReaderTextPieces(value);
  const visible = visibleDecisionBlocks(ast, value.fulltext);
  const projection = reader.decisionBodyContent({
    ast,
    fulltext: value.fulltext,
    textFields: value.textFields,
  });
  const bodyNonempty = projection.content.type !== "absent";
  const drawn = reader.decisionDrawnBlocks(projection);
  const paragraphs = (ast?.blocks ?? []).map((block) => ({
    id: block.id,
    anchorId: block.anchorId,
    type: block.type,
    text: block.plainText,
    role: "role" in block ? block.role : null,
    inlines: "inlines" in block ? block.inlines : null,
  }));
  const spans = locateCitationSpans({
    blocks: visible,
    citations: [{ citationText: CITE }],
  });
  const citations = Object.entries(spans).flatMap(([blockId, rows]) =>
    rows.map((span) => ({
      blockId,
      start: span.start,
      end: span.end,
      text: CITE,
    })),
  );
  const selectors = pieces
    .filter((piece) => piece.text.includes(CITE))
    .map((piece) => ({
      anchorId: piece.anchorId,
      start: piece.text.indexOf(CITE),
      end: piece.text.indexOf(CITE) + CITE.length,
      quote: CITE,
      pieceText: piece.text,
    }));
  const flags = {
    hasDocument: value.hasDocument,
    documentPending: value.documentPending,
    documentReadFailed: value.documentReadFailed,
    documentUnavailable: value.documentUnavailable,
  };
  const supplementDiagnostic =
    resolvedDecisionBodyOf(value)?.projection.supplementDiagnostic ??
    projection.supplementDiagnostic ??
    null;
  const captureFull = recordFull || supplementDiagnostic !== null;
  const surfaces = await capturePublicSurfaces(value, captureFull);
  return {
    ...surfaces,
    app:
      app?.status === "read"
        ? {
            textAccess: app.textAccess,
            identities: (app.ast?.blocks ?? []).map(({ id, anchorId }) => ({
              id,
              anchorId,
            })),
            secondPassIdentities:
              reader
                .decisionBodyContent({
                  ast: app.ast,
                  textFields: value.textFields,
                  fulltext: null,
                })
                .ast?.blocks.map(({ id, anchorId }) => ({ id, anchorId })) ??
              [],
          }
        : null,
    bodyNonempty,
    pieces,
    drawnIdentities: [
      ...[
        projection.topMatter.legalSentence,
        projection.topMatter.abstract,
      ].flatMap((source) => (source?.type === "text" ? source.blocks : [])),
      ...drawn,
    ].map(({ id, anchorId }) => ({ id, anchorId })),
    supplementDiagnostic,
    fullSelectionMatches:
      pieces.length === 0 ||
      readerSelectionMatches(
        pieces,
        pieces
          .filter((piece) => piece.text.length > 0)
          .map((piece) => ({
            anchorId: piece.anchorId,
            startOffset: 0,
            endOffset: piece.text.length,
            quote: piece.text,
          })),
      ),
    savedSelectionMatches:
      selectors.length === 0 ||
      readerSelectionMatches(
        pieces,
        selectors.map((selector) => ({
          anchorId: selector.anchorId,
          startOffset: selector.start,
          endOffset: selector.end,
          quote: selector.quote,
        })),
      ),
    paragraphs,
    citations,
    selectors,
    flags,
    bodyUnavailableReason:
      "bodyUnavailableReason" in value
        ? value.bodyUnavailableReason
        : undefined,
    selected: {
      astSource: ast?.source ?? null,
      paragraphs,
      fulltext: value.fulltext,
      bodySource: value.bodySource,
      projectionDigest: value.projectionDigest,
    },
  };
};
const errorSnapshot = (error: unknown) => ({
  status: "error" as const,
  tag:
    error !== null && typeof error === "object" && "_tag" in error
      ? String(error._tag)
      : "unknown",
  message: error instanceof Error ? error.message : String(error),
  bodyNonempty: false,
  pieces: [],
  paragraphs: [],
  citations: [],
  selectors: [],
  flags: null,
  selected: null,
  mobile: null,
});
const runPath = async (
  cell: Cell,
  data: Awaited<ReturnType<typeof createCell>>,
  cellIndex: number,
) => {
  let replacements = 0;
  const query = {
    caseLawDb: data.caseLawDb,
    locator: { kind: "id" as const, id: data.id },
    caller: "anonymous" as const,
    surface: "pages" as const,
  };
  /** The same read, served with another document through the replacement seam. */
  const readWithReplacement = async () => {
    const prepared = await withRedistributableSubject(
      query.caseLawDb,
      query.surface,
      query.locator,
      async (subject) => await owner.prepareDecisionDocumentRead({ subject }),
    );
    return prepared === null
      ? null
      : await owner.completeDecisionDocumentRead({
          prepared,
          caseLawDb: query.caseLawDb,
          caller: query.caller,
          replaceDocument: async (read) => {
            if (
              !isDeferredDocumentFetchable({
                ...read,
                adapterKey: read.source.adapterKey,
              })
            ) {
              return read;
            }
            replacements += 1;
            if (cell.withdrawal === "during-fetch") {
              await data.withdraw();
            }
            return await withTransientDocument(
              read,
              cell.fetched ?? defaultFetched(),
            );
          },
          requestDocument: () =>
            panic("Anonymous oracle must not leave a request"),
        });
  };
  const beforePg = data.pgTextReads();
  const beforeObjects = store.requests.length;
  let stored;
  try {
    process.stderr.write(
      `${JSON.stringify({
        diagnostic: "capture-coordinate",
        key: cell.key,
        readState: "stored",
      })}\n`,
    );
    stored = await snapshot(
      await owner.readGatedDecisionWithDocument(query),
      data.caseLawDb,
      cellIndex >= 303 || fullReference.has(cellIndex, "stored"),
    );
  } catch (error) {
    stored = errorSnapshot(error);
  }
  let hydrated;
  try {
    process.stderr.write(
      `${JSON.stringify({
        diagnostic: "capture-coordinate",
        key: cell.key,
        readState: "hydrated",
      })}\n`,
    );
    hydrated = await snapshot(
      await readWithReplacement(),
      data.caseLawDb,
      cellIndex >= 303 || fullReference.has(cellIndex, "hydrated"),
    );
  } catch (error) {
    hydrated = errorSnapshot(error);
  }
  return {
    stored,
    hydrated,
    replacements,
    pgTextReads: data.pgTextReads() - beforePg,
    objectRequests: store.requests
      .slice(beforeObjects)
      .filter(({ method }) => method === "GET")
      .map(({ key }) => key),
  };
};

export type BodyResolutionOracleRow = {
  index: number;
  coordinates: Cell;
  actualCorpusMode: ReturnType<typeof corpusStorageMode>;
  preference: Awaited<ReturnType<typeof createCell>>["preference"];
  configuredPointerReceipt: Awaited<ReturnType<typeof createCell>>["pointers"];
  actualPointerReceipt: Awaited<
    ReturnType<typeof createCell>
  >["actualPointers"];
  schemaConstrained: boolean;
  normalizationKey: string;
  inputReceipt: Awaited<ReturnType<typeof createCell>>["inputReceipt"];
  result: Awaited<ReturnType<typeof runPath>>;
};

const addGeneratedCollisionCells = async () => {
  const absentFields = absentDecisionTextFields(
    TEXT_ABSENCE_REASON.NOT_PUBLISHED,
  );
  const families: NonNullable<Cell["generatedCollision"]>[] = [];
  for (const field of Object.values(DECISION_TEXT_FIELD)) {
    const fields: ReadDecisionTextFields = {
      ...absentFields,
      [field]: presentTextField("Same sentence."),
    };
    const probe = reader.decisionBodyContent({
      ast: null,
      textFields: fields,
      fulltext: null,
    });
    const source = [
      probe.topMatter.legalSentence,
      probe.topMatter.abstract,
    ].find((item) => item?.type === "text");
    if (source?.type !== "text") {
      continue;
    }
    const first =
      source.blocks[0] ?? panic("Missing the field generator's first block");
    families.push({
      family: source.pieceId,
      kind: "field",
      id: first.id,
      anchorId: first.anchorId,
      field,
      role:
        probe.topMatter.legalSentence?.type === "text"
          ? "summary"
          : "headnotes",
      collision: "both",
    });
  }
  const plaintext =
    reader.decisionBodyContent({
      ast: null,
      textFields: absentFields,
      fulltext: "Judgment.",
    }).fulltextBlocks[0] ??
    panic("Missing the plaintext generator's first block");
  const plainFamily: NonNullable<Cell["generatedCollision"]> = {
    family: "plaintext",
    kind: "plaintext",
    id: plaintext.id,
    anchorId: plaintext.anchorId,
    role: "headnotes",
    collision: "both",
  };
  families.push(plainFamily);
  // The contributor's canonical body identity is distinct from its source
  // context; it collides only when merged with the separate host top matter.
  const firstCollection = collectionCollisionFixtures().firstGenerated;
  families.push({
    family: "collection",
    kind: "collection",
    id: firstCollection.id,
    anchorId: firstCollection.anchorId,
    role: "headnotes",
    collision: "both",
  });
  const variants = [
    ...families,
    ...(["id", "anchor"] as const).map((collision) => ({
      ...plainFamily,
      collision,
    })),
  ];
  for (const generatedCollision of variants) {
    cells.push(
      named(
        `generated=${generatedCollision.family};collision=${generatedCollision.collision}`,
        {
          family: "generated",
          host: "top",
          deferred: false,
          plaintext:
            generatedCollision.kind === "collection" ? "none" : "present",
          collection:
            generatedCollision.kind === "collection" ? "partial" : "none",
          generatedCollision,
        },
      ),
    );
  }
  expect(families).toHaveLength(5);
  expect(variants).toHaveLength(7);
};

const checkSyntheticMatrix = async () => {
  expect(corpusStorageMode()).toBe("dual-write");
  expect(owner.readsSharedPublicLawCorpus()).toBe(false);
  expect(cells.filter((cell) => cell.family === "matrix")).toHaveLength(216);
  await addGeneratedCollisionCells();
  cells.push(
    named("R9 ordinary single body stored", {
      host: "body",
      deferred: false,
      noDocumentUrl: true,
      ordinarySingleBody: true,
    }),
  );
  cells.push(
    named("R9 ordinary single body fetched", {
      host: "none",
      deferred: true,
      fetched: {
        documentAst: {
          ...astOf("ordinary", "none"),
          blocks: [paragraph("ordinary-only", "Ordinary judgment.")],
        },
        fulltext: null,
        sections: [],
      },
    }),
  );
  cells.push(
    ...BODY_RESOLUTION_REVIEW_CASES.map(({ key, ...cell }) => named(key, cell)),
  );
  // Last, so that every recorded coordinate keeps its place.
  cells.push(
    named("a case number the court printed", {
      host: "body",
      deferred: false,
      noDocumentUrl: true,
      printedCaseNumber: PRINTED_CASE_NUMBER,
    }),
  );
  const shard = Number(process.env[BODY_ORACLE_SHARD_ENV]);
  expect(Number.isInteger(shard) && shard >= 0).toBe(true);
  expect(shard).toBeLessThan(BODY_ORACLE_SHARD_COUNT);
  // A withdrawal persists for every later read of its source, so a slice
  // replays the ones that precede its first cell.
  const firstCell = cells.findIndex(
    (_cell, cellIndex) => bodyOracleShardOf(cellIndex) === shard,
  );
  for (const earlier of cells.slice(0, firstCell)) {
    if (earlier.withdrawal !== undefined) {
      await withdrawSource(
        earlier.deferred ? sourceIds.deferred : sourceIds.inline,
      );
    }
  }
  const rows: BodyResolutionOracleRow[] = [];
  for (const [cellIndex, cell] of cells.entries()) {
    if (bodyOracleShardOf(cellIndex) !== shard) {
      continue;
    }
    // Identities follow the cell's coordinate, not the slice's position.
    identityIndex = 1000 + cellIndex;
    const adapterKey = cell.deferred ? "sk-courts" : "cz-ns";
    const eligibility = {
      adapterKey,
      documentUrl: "https://example.test/document",
      documentPending: true,
      documentReadFailed: false,
    };
    expect(isDeferredDocumentFetchable(eligibility)).toBe(cell.deferred);
    const data = await createCell(cell);
    const result = await runPath(cell, data, cellIndex);
    expect(result.stored.status).not.toBe("unexpected_response");
    expect(result.hydrated.status).not.toBe("unexpected_response");
    if (cell.redacted) {
      expect(result.stored.status).toBe("not_found");
      expect(result.hydrated.status).toBe("not_found");
      expect(result.replacements).toBe(0);
      expect(result.objectRequests).toHaveLength(0);
    }
    rows.push({
      index: cellIndex,
      coordinates: cell,
      actualCorpusMode: corpusStorageMode(),
      preference: data.preference,
      configuredPointerReceipt: data.pointers,
      actualPointerReceipt: data.actualPointers,
      schemaConstrained: data.schemaConstrained,
      normalizationKey: data.normalizationKey,
      inputReceipt: data.inputReceipt,
      result,
    });
  }
  const directory = oracleResultDirectory(process.pid);
  await mkdir(directory, { recursive: true });
  await Bun.write(
    path.join(directory, "results.json"),
    JSON.stringify(
      {
        inputReset:
          "Fresh Bun process, fresh PGLite database, fresh fake objects and all module caches; deterministic identical IDs, timestamps and payloads",
        shard,
        // Every slice reports the whole coordinate list, so each can check the
        // pinned fingerprints and matrix counts without the other slices' rows.
        coordinates: cells.map((cell) => ({
          cell,
          ...cellDerivedInputs(cell),
        })),
        rows,
      },
      null,
      2,
    ),
  );
  process.stdout.write(`ORACLE_CURRENT CELLS ${rows.length} MATRIX 216\n`);
  expect(rows).toHaveLength(
    cells.filter((_cell, cellIndex) => bodyOracleShardOf(cellIndex) === shard)
      .length,
  );
};

// timeout: the synthetic matrix replays embedded database reads and spawns web and mobile renderers.
test("current real resolver and hydration gate over the synthetic matrix", async () => {
  await withTestConfig(envBase, async ({ setConfig }) => {
    setConfig("CORPUS_STORAGE_MODE", "dual-write");
    await checkSyntheticMatrix();
  });
}, 210_000);

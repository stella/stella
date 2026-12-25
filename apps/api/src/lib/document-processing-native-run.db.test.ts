/**
 * A document that carries its own text, on its way through the processing
 * worker: read by the real extraction worker, stored in a real (PGlite)
 * database and indexed for search. Only the queue it hands follow-up work to
 * is absent.
 */

import { panic } from "better-result";
import { Queue } from "bullmq";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import { eq } from "drizzle-orm";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { rejectionOf } from "@stll/property-testing/rejection";
import { sha256Hex } from "@stll/sha256/bun";
import { settledWithin } from "@stll/test-kit";

import { organization } from "@/api/db/auth-schema";
import type { rootDb } from "@/api/db/root";
import {
  documentProcessingRuns,
  entities,
  entityVersions,
  extractedContent,
  fields,
  organizationSettings,
  properties,
  searchDocuments,
  workspaces,
} from "@/api/db/schema";
import type { FieldContent } from "@/api/db/schema-validators";
import { envBase } from "@/api/env-base";
import { createSafeId } from "@/api/lib/branded-types";
import { decryptContent } from "@/api/lib/content-encryption";
import { DOCUMENT_NATIVE_EXTRACTION_PROCESSOR_VERSION } from "@/api/lib/document-processing-contract";
import {
  createDocumentProcessingReconciliationPhases,
  createRepairPassMemo,
  processDocumentProcessingRun,
} from "@/api/lib/document-processing-queue";
import { createFileKey } from "@/api/lib/file-key";
import { indexEntityProjection } from "@/api/lib/search/projection-repair-queue";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { minimalDocx } from "@/api/tests/helpers/minimal-docx";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { executeRowsDatabase } from "@/api/tests/helpers/pglite-rows-scoped-db";
import { startScopedOnlyS3 } from "@/api/tests/helpers/scoped-s3";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const TEXT =
  "Prodávající odevzdá kupujícímu obráběcí stroj a kupující zaplatí kupní cenu do třiceti dnů.";

const organizationId = mintAuthProviderId<"organization">();
let testDb: TestDatabase;
let store: ReturnType<typeof startScopedOnlyS3>;

const seed = async () => {
  await testDb.insert(organization).values({
    id: organizationId,
    name: "Advokátní kancelář Jelínek Souček",
    slug: organizationId,
    createdAt: new Date("2026-11-01T00:00:00Z"),
  });
  await testDb.insert(organizationSettings).values({ organizationId });
};

// timeout: starting the test database initializes the PGlite schema
beforeAll(async () => {
  testDb = await getTestDb();
  // The longer limit is for the database start only.
  await settledWithin(seed(), { description: "the seed data" });
}, 120_000);

beforeEach(() => {
  store = startScopedOnlyS3();
  // These tests have no queue. Refuse at once what a finished run hands over,
  // which it survives, instead of waiting out each hand-over's deadline.
  spyOn(Queue.prototype, "getJob").mockRejectedValue(
    new Error("Connection is closed"),
  );
});

afterEach(() => {
  mock.restore();
  store.stop();
});

afterAll(async () => {
  await deleteOrganizationsForTest(testDb, [organizationId]);
  await releaseTestDb();
});

/** An uploaded Word document, and the queued run that reads it. */
const seedDocument = async () => {
  const bytes = await minimalDocx(
    `<w:p><w:r><w:t xml:space="preserve">${TEXT}</w:t></w:r></w:p>`,
  );
  const workspaceId = createSafeId<"workspace">();
  const propertyId = createSafeId<"property">();
  const entityId = createSafeId<"entity">();
  const entityVersionId = createSafeId<"entityVersion">();
  const fieldId = createSafeId<"field">();
  const runId = createSafeId<"documentProcessingRun">();
  const content: Extract<FieldContent, { type: "file" }> = {
    type: "file",
    version: 1,
    id: Bun.randomUUIDv7(),
    sha256Hex: sha256Hex(bytes),
    fileName: "Kupní smlouva.docx",
    mimeType: DOCX_MIME_TYPE,
    sizeBytes: bytes.byteLength,
    encrypted: false,
    pdfFileId: null,
  };
  await testDb.insert(workspaces).values({
    id: workspaceId,
    organizationId,
    name: "Dodávka strojů",
    reference: workspaceId.slice(-13),
  });
  await testDb.insert(properties).values({
    id: propertyId,
    workspaceId,
    name: "File",
    content: { type: "file", version: 1 },
    tool: { type: "manual-input", version: 1 },
    status: "fresh",
    system: true,
    kinds: ["document"],
  });
  await testDb.insert(entities).values({
    id: entityId,
    workspaceId,
    kind: "document",
    name: content.fileName,
  });
  await testDb
    .insert(entityVersions)
    .values({ id: entityVersionId, entityId, workspaceId, versionNumber: 1 });
  await testDb
    .update(entities)
    .set({ currentVersionId: entityVersionId })
    .where(eq(entities.id, entityId));
  await testDb
    .insert(fields)
    .values({ id: fieldId, workspaceId, entityVersionId, propertyId, content });
  await testDb.insert(documentProcessingRuns).values({
    id: runId,
    organizationId,
    workspaceId,
    entityId,
    entityVersionId,
    fieldId,
    kind: "native-extraction",
    processorVersion: DOCUMENT_NATIVE_EXTRACTION_PROCESSOR_VERSION,
    requestSource: "upload",
    sourceFileId: content.id,
    sourceSha256Hex: content.sha256Hex,
  });
  store.put(
    envBase.S3_BUCKET,
    createFileKey({
      organizationId,
      workspaceId,
      fileId: content.id,
      mimeType: DOCX_MIME_TYPE,
    }),
    bytes,
  );
  return { content, entityId, fieldId, runId };
};

type SeededDocument = Awaited<ReturnType<typeof seedDocument>>;

const deliver = async (
  { runId }: SeededDocument,
  database: typeof rootDb = executeRowsDatabase(testDb),
) => {
  await processDocumentProcessingRun(
    database,
    runId,
    new AbortController().signal,
  );
};

/** The scheduled phase that indexes read documents whose index had failed. */
const sweepFailedIndexes = async () => {
  const database = executeRowsDatabase(testDb);
  const phase =
    createDocumentProcessingReconciliationPhases({
      broadcastWorkspaceResourceUpdated: () => undefined,
      database,
      enqueueDocumentDeadlineScout: async () => undefined,
      enqueueDocumentProcessingRun: async () => undefined,
      indexEntity: async (entityId) => {
        await indexEntityProjection(database, { entityId, lookup: "now" });
      },
      now: () => 0,
      readRepairScanCursor: async () => null,
      readyRepairCursor: async () => undefined,
      repairPassMemo: createRepairPassMemo(),
      writeRepairScanCursor: async () => true,
    }).find(({ name }) => name === "reindex") ??
    panic("The reindex phase is declared");
  await phase.run();
};

const storedRun = async ({ runId }: SeededDocument) =>
  (
    await testDb
      .select()
      .from(documentProcessingRuns)
      .where(eq(documentProcessingRuns.id, runId))
  ).at(0);

const readable = async ({ entityId }: SeededDocument) => {
  const [saved] = await testDb
    .select()
    .from(extractedContent)
    .where(eq(extractedContent.entityId, entityId));
  const [indexed] = await testDb
    .select({ text: searchDocuments.searchableText })
    .from(searchDocuments)
    .where(eq(searchDocuments.entityId, entityId));
  return {
    searchable: indexed?.text.includes(TEXT) ?? false,
    text:
      saved === undefined
        ? null
        : (
            await decryptContent(organizationId, saved.ciphertext, saved.iv)
          ).trim(),
  };
};

test("a document with its own text becomes readable and findable, once, however often it is delivered", async () => {
  const document = await seedDocument();

  await Promise.all([deliver(document), deliver(document)]);
  const reads = store.requests.length;
  await deliver(document);

  expect(reads).toBeGreaterThan(0);
  expect(store.requests).toHaveLength(reads);
  expect(await readable(document)).toEqual({ searchable: true, text: TEXT });
  expect(await storedRun(document)).toMatchObject({
    attemptCount: 1,
    claimedBy: null,
    errorCode: null,
    status: "succeeded",
  });
});

test("a document that could not be indexed is not called done, and the next attempt finishes it", async () => {
  const document = await seedDocument();

  // The index refuses this driver's replies; everything before it accepts them.
  await rejectionOf(deliver(document, asTestRaw<typeof rootDb>(testDb)));

  expect(await readable(document)).toEqual({ searchable: false, text: TEXT });
  const failed = await storedRun(document);
  expect(failed).toMatchObject({
    attemptCount: 1,
    claimedBy: null,
    errorCode: "search_index_failed",
    finishedAt: null,
    status: "failed",
  });
  expect(failed?.nextAttemptAt).not.toBeNull();

  await testDb
    .update(documentProcessingRuns)
    .set({ nextAttemptAt: new Date("2026-11-01T00:00:00Z") })
    .where(eq(documentProcessingRuns.id, document.runId));
  const reads = store.requests.length;
  await sweepFailedIndexes();

  expect(store.requests).toHaveLength(reads);
  expect(await readable(document)).toEqual({ searchable: true, text: TEXT });
  expect(await storedRun(document)).toMatchObject({
    attemptCount: 2,
    errorCode: null,
    status: "succeeded",
  });
});

test("a file replaced before its turn is not read", async () => {
  const document = await seedDocument();
  await testDb
    .update(fields)
    .set({ content: { ...document.content, sha256Hex: "b".repeat(64) } })
    .where(eq(fields.id, document.fieldId));

  await deliver(document);

  expect(store.requests).toEqual([]);
  expect(await readable(document)).toEqual({ searchable: false, text: null });
  expect(await storedRun(document)).toMatchObject({
    errorCode: "source_superseded",
    status: "cancelled",
  });
});

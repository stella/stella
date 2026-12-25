/**
 * Which uploaded files get text recognition nobody asked for: exactly the
 * current, readable PDFs of an organization that turned it on.
 */

import { Queue } from "bullmq";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import { eq } from "drizzle-orm";

import { DOCX_MIME_TYPE, PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { rejectionOf } from "@stll/property-testing/rejection";
import { settledWithin } from "@stll/test-kit";

import type { rootDb } from "@/api/db/root";
import {
  documentProcessingRuns,
  entities,
  entityVersions,
  fields,
  organizationSettings,
} from "@/api/db/schema";
import type { FieldContent } from "@/api/db/schema-validators";
import { createSafeId } from "@/api/lib/branded-types";
import { requestAutomaticDocumentOcr } from "@/api/lib/document-processing-automatic-request";
import { enqueueDocumentProcessingRun } from "@/api/lib/document-processing-enqueue";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const SCAN: Extract<FieldContent, { type: "file" }> = {
  type: "file",
  version: 1,
  id: Bun.randomUUIDv7(),
  sha256Hex: "a".repeat(64),
  fileName: "Kupní smlouva.pdf",
  mimeType: PDF_MIME_TYPE,
  sizeBytes: 4096,
  encrypted: false,
  pdfFileId: null,
};

let testDb: TestDatabase;
let ids: TestIds;

const seed = async () => {
  ids = createTestIds();
  await setupRlsTestData(testDb, ids);
};

// timeout: starting the test database initializes the PGlite schema
beforeAll(async () => {
  testDb = await getTestDb();
  // The longer limit is for the database start only.
  await settledWithin(seed(), { description: "the seed data" });
}, 120_000);

beforeEach(async () => {
  await testDb
    .delete(documentProcessingRuns)
    .where(eq(documentProcessingRuns.organizationId, ids.orgA));
  await storeFile({});
  await setMode("searchable-text");
  await setDocument({ currentVersionId: ids.entityVersionA1, readOnly: false });
  await setVersion({ deletedAt: null });
});

afterAll(async () => {
  await releaseTestDb();
});

const storeFile = async (change: Partial<typeof SCAN>) =>
  await testDb
    .update(fields)
    .set({ content: { ...SCAN, ...change } })
    .where(eq(fields.id, ids.fieldA1));

const setMode = async (documentProcessingMode: "off" | "searchable-text") =>
  await testDb
    .update(organizationSettings)
    .set({ documentProcessingMode })
    .where(eq(organizationSettings.organizationId, ids.orgA));

const setDocument = async (change: Partial<typeof entities.$inferInsert>) =>
  await testDb
    .update(entities)
    .set(change)
    .where(eq(entities.id, ids.entityA1));

const setVersion = async (
  change: Partial<typeof entityVersions.$inferInsert>,
) =>
  await testDb
    .update(entityVersions)
    .set(change)
    .where(eq(entityVersions.id, ids.entityVersionA1));

/** What the extraction asks for once it found no text in `SCAN`. */
const request = async () =>
  await requestAutomaticDocumentOcr({
    db: asTestRaw<typeof rootDb>(testDb),
    entityId: ids.entityA1,
    entityVersionId: ids.entityVersionA1,
    fieldId: ids.fieldA1,
    organizationId: ids.orgA,
    requestSource: "upload",
    sourceFileId: SCAN.id,
    sourceSha256Hex: SCAN.sha256Hex,
    workspaceId: ids.wsA1,
  });

const requestedRuns = async () =>
  await testDb
    .select({
      kind: documentProcessingRuns.kind,
      nextAttemptAt: documentProcessingRuns.nextAttemptAt,
      nextDeliveryAt: documentProcessingRuns.nextDeliveryAt,
      requestSource: documentProcessingRuns.requestSource,
      sourceFileId: documentProcessingRuns.sourceFileId,
      status: documentProcessingRuns.status,
    })
    .from(documentProcessingRuns)
    .where(eq(documentProcessingRuns.organizationId, ids.orgA));

/** Queued without a schedule: the batch dispatcher may take it at once. */
const QUEUED_FOR_THE_BATCH = {
  kind: "ocr",
  nextAttemptAt: null,
  nextDeliveryAt: null,
  requestSource: "upload",
  sourceFileId: SCAN.id,
  status: "queued",
} as const;

describe("text recognition nobody asked for", () => {
  test("waits for its batch: the request hands nothing to the queue", async () => {
    // Every hand-off first asks the queue whether it already holds the job.
    const queue = spyOn(Queue.prototype, "getJob").mockRejectedValue(
      new Error("Connection is closed"),
    );
    try {
      await request();

      expect(await requestedRuns()).toEqual([QUEUED_FOR_THE_BATCH]);
      expect(queue).not.toHaveBeenCalled();

      // The spy does see a hand-off when there is one.
      await rejectionOf(
        enqueueDocumentProcessingRun(createSafeId<"documentProcessingRun">()),
      );
      expect(queue).toHaveBeenCalledTimes(1);
    } finally {
      queue.mockRestore();
    }
  });

  test.each([
    { file: "a PDF", stored: {} },
    {
      file: "a PDF whose upload did not name its type",
      stored: { mimeType: "application/octet-stream" },
    },
  ])(
    "is queued once for $file, however often it is requested",
    async ({ stored }) => {
      await storeFile(stored);

      await request();
      await request();

      expect(await requestedRuns()).toEqual([QUEUED_FOR_THE_BATCH]);
    },
  );

  test.each([
    {
      file: "a Word document",
      change: async () =>
        await storeFile({
          fileName: "Kupní smlouva.docx",
          mimeType: DOCX_MIME_TYPE,
        }),
    },
    {
      file: "a password-protected PDF",
      change: async () => await storeFile({ encrypted: true }),
    },
    {
      file: "a PDF replaced by another file",
      change: async () => await storeFile({ id: Bun.randomUUIDv7() }),
    },
    {
      file: "a PDF whose bytes changed",
      change: async () => await storeFile({ sha256Hex: "b".repeat(64) }),
    },
    {
      file: "a locked document",
      change: async () => await setDocument({ readOnly: true }),
    },
    {
      file: "a version that is no longer current",
      change: async () => await setDocument({ currentVersionId: null }),
    },
    {
      file: "a withdrawn version",
      change: async () =>
        await setVersion({ deletedAt: new Date("2026-11-02T00:00:00Z") }),
    },
    {
      file: "an organization that has it turned off",
      change: async () => await setMode("off"),
    },
  ])("is not queued for $file", async ({ change }) => {
    await change();

    await request();

    expect(await requestedRuns()).toEqual([]);
  });
});

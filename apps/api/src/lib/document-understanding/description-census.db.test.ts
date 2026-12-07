import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { and, eq, inArray } from "drizzle-orm";

import {
  documentProcessingRuns,
  documentUnderstandingRecords,
  fields,
  legalLists,
} from "@/api/db/schema";
import type { RootDatabase } from "@/api/db/types";
import { createSafeId } from "@/api/lib/branded-types";
import { DOCUMENT_OCR_PROCESSOR_VERSION } from "@/api/lib/document-processing-contract";
import { censusDocumentDescriptionPage } from "@/api/lib/document-understanding/description-census";
import {
  composeDocumentStructure,
  DOCUMENT_DESCRIPTION_VERSION,
  fileReading,
} from "@/api/lib/document-understanding/layers";
import { recordDocumentStructure } from "@/api/lib/document-understanding/record-structure";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

let testDb: TestDatabase;
let ids: TestIds;
const SHA = "a".repeat(64);

const rootDb = () => asTestRaw<RootDatabase>(testDb);

/** The structure processing recorded for one fixture file. */
const recordStructureOf = async (tenant: "A" | "B") => {
  const fieldId = tenant === "A" ? ids.fileFieldA1 : ids.fileFieldB1;
  const [field] = await testDb
    .select({ content: fields.content })
    .from(fields)
    .where(eq(fields.id, fieldId));
  if (field?.content.type !== "file") {
    throw new Error("the fixture's file field holds no file");
  }
  // Both organizations hold the very same bytes.
  await testDb
    .update(fields)
    .set({ content: { ...field.content, sha256Hex: SHA } })
    .where(eq(fields.id, fieldId));
  await recordDocumentStructure(rootDb(), {
    source: "native",
    structure: composeDocumentStructure({
      format: "application/pdf",
      maxChars: 1000,
      reading: fileReading("text"),
      text: "A lease.",
      textIsMarkdown: false,
    }),
    target: {
      entityId: tenant === "A" ? ids.entityA1 : ids.entityB1,
      entityVersionId:
        tenant === "A" ? ids.entityVersionA1 : ids.entityVersionB1,
      fieldId,
      organizationId: tenant === "A" ? ids.orgA : ids.orgB,
      sourceFileId: field.content.id,
      sourceSha256Hex: SHA,
      workspaceId: tenant === "A" ? ids.wsA1 : ids.wsB1,
    },
  });
};

const addList = async (
  workspaceId: TestIds["wsA1"],
  options: { sample?: boolean; status?: "active" | "archived" } = {},
) => {
  await testDb.insert(legalLists).values({
    id: createSafeId<"legalList">(),
    workspaceId,
    name: options.sample === true ? "Sample" : "Claims",
    status: options.status ?? "active",
    sampleCase:
      options.sample === true
        ? {
            documentEntityId: ids.entityA1,
            fileFieldId: ids.fileFieldA1,
            factEntityIds: [],
          }
        : null,
  });
};

const descriptionRuns = async () =>
  await testDb
    .select({
      organizationId: documentProcessingRuns.organizationId,
      entityVersionId: documentProcessingRuns.entityVersionId,
      requestedBy: documentProcessingRuns.requestedBy,
      processorVersion: documentProcessingRuns.processorVersion,
      status: documentProcessingRuns.status,
    })
    .from(documentProcessingRuns)
    .where(
      and(
        eq(documentProcessingRuns.kind, "description"),
        inArray(documentProcessingRuns.organizationId, [ids.orgA, ids.orgB]),
      ),
    );

const census = async (
  options: Partial<Parameters<typeof censusDocumentDescriptionPage>[0]> = {},
) =>
  await censusDocumentDescriptionPage({
    afterRecordId: null,
    db: rootDb(),
    size: 50,
    ...options,
  });

// timeout: booting the full PGlite schema can exceed the default hook budget.
beforeAll(async () => {
  testDb = await getTestDb();
  ids = createTestIds();
  await setupRlsTestData(testDb, ids);
  await recordStructureOf("A");
  await recordStructureOf("B");
}, 60_000);

beforeEach(async () => {
  await testDb
    .delete(documentProcessingRuns)
    .where(
      and(
        eq(documentProcessingRuns.kind, "description"),
        inArray(documentProcessingRuns.organizationId, [ids.orgA, ids.orgB]),
      ),
    );
  await testDb
    .delete(legalLists)
    .where(inArray(legalLists.workspaceId, [ids.wsA1, ids.wsB1]));
});

afterAll(releaseTestDb);

describe("the description census", () => {
  test("asks nothing of a matter without an active AVT view", async () => {
    await addList(ids.wsA1, { status: "archived" });
    expect((await census()).runIds).toEqual([]);
    expect(await descriptionRuns()).toEqual([]);
  });

  test("does not let a loaded AVT sample activate a matter", async () => {
    await addList(ids.wsA1, { sample: true });
    expect((await census()).runIds).toEqual([]);
  });

  test("asks once, with no acting member, for each file of an active matter", async () => {
    await addList(ids.wsA1);
    expect((await census()).runIds).toHaveLength(1);
    expect(await descriptionRuns()).toEqual([
      {
        organizationId: ids.orgA,
        entityVersionId: ids.entityVersionA1,
        requestedBy: null,
        processorVersion: DOCUMENT_DESCRIPTION_VERSION,
        status: "queued",
      },
    ]);
    // A second pass finds the version already requested.
    expect((await census()).runIds).toEqual([]);
    expect(await descriptionRuns()).toHaveLength(1);
  });

  test("never describes another organization's file of the same bytes", async () => {
    await addList(ids.wsA1);
    await census();
    expect((await descriptionRuns()).map((run) => run.organizationId)).toEqual([
      ids.orgA,
    ]);
  });

  test("walks in bounded pages and resumes where it stopped", async () => {
    await addList(ids.wsA1);
    await addList(ids.wsB1);
    const first = await census({ size: 1 });
    expect(first.scanned).toBe(1);
    expect(first.runIds).toHaveLength(1);
    const second = await census({ afterRecordId: first.nextCursor, size: 1 });
    expect(second.scanned).toBe(1);
    expect(second.runIds).toHaveLength(1);
    const third = await census({ afterRecordId: second.nextCursor, size: 1 });
    expect(third.scanned).toBe(0);
    expect(
      (await descriptionRuns()).map((run) => run.organizationId).toSorted(),
    ).toEqual([ids.orgA, ids.orgB].toSorted());
  });

  test("asks for one version when its own processing settles", async () => {
    await addList(ids.wsA1);
    await addList(ids.wsB1);
    const page = await census({
      entityVersionId: ids.entityVersionA1,
      workspaceId: ids.wsA1,
    });
    expect(page.runIds).toHaveLength(1);
    expect((await descriptionRuns()).map((run) => run.entityVersionId)).toEqual(
      [ids.entityVersionA1],
    );
  });

  test("waits while the file's text is still being read", async () => {
    await addList(ids.wsA1);
    const [field] = await testDb
      .select({ content: fields.content })
      .from(fields)
      .where(eq(fields.id, ids.fileFieldA1));
    if (field?.content.type !== "file") {
      throw new Error("the fixture's file field holds no file");
    }
    // A scanned PDF whose OCR is still queued holds a structure and no text.
    const ocrRunId = createSafeId<"documentProcessingRun">();
    await testDb.insert(documentProcessingRuns).values({
      entityId: ids.entityA1,
      entityVersionId: ids.entityVersionA1,
      fieldId: ids.fileFieldA1,
      id: ocrRunId,
      kind: "ocr",
      organizationId: ids.orgA,
      processorVersion: DOCUMENT_OCR_PROCESSOR_VERSION,
      requestedBy: null,
      requestSource: "upload",
      sourceFileId: field.content.id,
      sourceSha256Hex: SHA,
      workspaceId: ids.wsA1,
    });
    try {
      expect((await census()).runIds).toEqual([]);
      // Once OCR settles, the census asks for the description.
      await testDb
        .update(documentProcessingRuns)
        .set({
          finishedAt: new Date("2026-12-01T10:00:00Z"),
          status: "succeeded",
        })
        .where(eq(documentProcessingRuns.id, ocrRunId));
      expect((await census()).runIds).toHaveLength(1);
    } finally {
      await testDb
        .delete(documentProcessingRuns)
        .where(eq(documentProcessingRuns.id, ocrRunId));
    }
  });

  test("leaves a record whose description is current", async () => {
    await addList(ids.wsA1);
    await testDb
      .update(documentUnderstandingRecords)
      .set({
        descriptionBuiltAt: new Date("2026-12-01T10:00:00Z"),
        descriptionCiphertext: Buffer.from("sealed"),
        descriptionIv: Buffer.alloc(12),
        descriptionVersion: DOCUMENT_DESCRIPTION_VERSION,
      })
      .where(eq(documentUnderstandingRecords.fieldId, ids.fileFieldA1));
    expect((await census()).runIds).toEqual([]);
    await testDb
      .update(documentUnderstandingRecords)
      .set({
        descriptionBuiltAt: null,
        descriptionCiphertext: null,
        descriptionIv: null,
        descriptionVersion: null,
      })
      .where(eq(documentUnderstandingRecords.fieldId, ids.fileFieldA1));
  });
});

import { panic, Result } from "better-result";
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { DESKTOP_EDIT_FILE_TYPE_CONFIG } from "@stll/api-contract";
import { DOCX_MIME_TYPE, PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { WORKSPACE_STATUS } from "@stll/api-contract/workspace-status";
import { ZipArchive } from "@stll/docx-core/zip";
import { sha256Hex } from "@stll/sha256/node";
import { createTestState } from "@stll/test-state";

import { safeDbFromScoped } from "@/api/db/safe-db";
import type { ScopedDb } from "@/api/db/safe-db";
import {
  documentProcessingRuns,
  entities,
  entityVersions,
  fields,
  owedWork,
  pendingUploads,
  properties,
  searchProjectionRepairQueue,
  workspaces,
} from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import { envBase } from "@/api/env-base";
import { createAuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { injectStamp, stripStamp } from "@/api/lib/docx-stamp";
import { CALLER_AUTHORIZED } from "@/api/lib/entities/buffer-write-authority";
import { createEntityVersionFromBuffer } from "@/api/lib/entity-versions/create-entity-version-from-buffer";
import type { CreateEntityVersionFromBufferDependencies } from "@/api/lib/entity-versions/create-entity-version-from-buffer";
import { writeFileVersion } from "@/api/lib/entity-versions/write-file-version";
import {
  detectFileEncryption,
  serverBuiltFileEncryption,
} from "@/api/lib/files/detect-file-encryption";
import { allocateFileObject } from "@/api/lib/files/file-object-ids";
import { createFileKey } from "@/api/lib/files/utils";
import { readSavedFolioCollabRooms } from "@/api/lib/folio-collab-rooms";
import { oweWork } from "@/api/lib/idempotency/owed-work";
import { FILE_SIZE_LIMIT_BYTES } from "@/api/lib/limits";
import { requestNativeExtractionRun } from "@/api/lib/search/process-extraction";
import { enqueueEntitySearchRepairs } from "@/api/lib/search/projection-repair-queue";
import { changedRows } from "@/api/tests/helpers/changed-rows";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import { installRecordingAnalytics } from "@/api/tests/helpers/recording-telemetry";
import type { RecordingAnalytics } from "@/api/tests/helpers/recording-telemetry";
import { testScannedFile } from "@/api/tests/helpers/scanned-file";
import { createEncryptedPdf } from "@/api/tests/helpers/signed-pdf";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const testState = createTestState({ file: import.meta.path, config: env });
const workerState = testState.forConfig(envBase);

const BYTES = new TextEncoder().encode("filled docx");

let analytics: RecordingAnalytics;
let database: TestDatabase;
let ids: TestIds;
let fake: FakeS3;
/** What the version handed to the background after its commit. */
let started: { work: string; [detail: string]: unknown }[] = [];

// timeout: migrates and seeds the shared test database on a first run.
testState.beforeAll(async () => {
  database = await getTestDb();
}, 120_000);

afterAll(async () => {
  await releaseTestDb();
});

beforeEach(async () => {
  ids = createTestIds();
  await setupRlsTestData(database, ids);
  await database
    .delete(pendingUploads)
    .where(eq(pendingUploads.workspaceId, ids.wsA1));
  analytics = installRecordingAnalytics();
  fake = startFakeS3();
  started = [];
});

afterEach(() => {
  analytics.restore();
  fake.stop();
});

const dependencies: CreateEntityVersionFromBufferDependencies = {
  allocateFileObject,
  broadcast: (workspaceId, message) => {
    started.push({ message, work: "announce", workspaceId });
  },
  createFileKey,
  enqueueEntitySearchRepairs,
  enqueueImageThumbnailOrMarkFailed: async (file) => {
    started.push({ ...file, work: "thumbnail" });
    await Promise.resolve();
  },
  enqueuePdfDerivativeOrMarkFailed: async (file) => {
    started.push({ ...file, work: "pdf" });
    await Promise.resolve();
  },
  flushEntitySearchRepairs: async (entityIds) => {
    started.push({ entityIds, work: "search" });
    return await Promise.resolve({ failed: 0, repaired: 0 });
  },
  oweWork,
  processExtraction: async (entityId, options) => {
    started.push({ entityId, ...options, work: "extraction" });
    await Promise.resolve();
  },
  readSavedFolioCollabRooms,
  requestNativeExtractionRun,
  startOwedWork: (_work, { sourceId }) => {
    started.push({ sourceId, work: "comparison" });
  },
  writeFileVersion,
};

type VersionInput = Parameters<typeof createEntityVersionFromBuffer>[0];

const memberScopedDb = (): ScopedDb =>
  driverScopedDb(createScopedDb(database, [ids.wsA1], ids.orgA, ids.userA1));

/** A new version of the matter's one document. */
const createVersion = async (input: Partial<VersionInput> = {}) =>
  await createEntityVersionFromBuffer({
    authority: CALLER_AUTHORIZED,
    buffer: BYTES,
    dependencies,
    encryption: serverBuiltFileEncryption(),
    entityId: ids.entityA1,
    fileName: "filled.docx",
    mimeType: DOCX_MIME_TYPE,
    organizationId: ids.orgA,
    recordAuditEvent: createAuditRecorder({
      organizationId: ids.orgA,
      request: new Request("https://example.test/documents"),
      server: null,
      userId: ids.userA1,
      workspaceId: ids.wsA1,
    }),
    safeDb: safeDbFromScoped(memberScopedDb()),
    source: null,
    userId: ids.userA1,
    workspaceId: ids.wsA1,
    writePolicy: { type: "replace-current-file" },
    ...input,
  });

/** What the call threw; a refusal it answered with is not a throw. */
const thrownBy = async (
  creating: ReturnType<typeof createVersion>,
): Promise<unknown> => {
  const outcome = await Result.tryPromise({
    try: async () => await creating,
    catch: (cause) => cause,
  });
  return Result.isError(outcome)
    ? outcome.error
    : panic("The version answered instead of failing");
};

const requestedKeys = (method: "DELETE" | "PUT"): string[] =>
  fake.requests
    .filter((request) => request.method === method)
    .map(({ key }) => key);

const uploadedKey = (): string =>
  requestedKeys("PUT").at(-1) ?? panic("No file was uploaded");

const fileIdOf = (key: string): string =>
  key.split("/").at(-1)?.split(".").at(0) ?? panic("No file id");

const storedKeys = (): string[] => [...fake.objects.keys()];

/** The state of every claim, by the file it names. */
const claimsByFile = async () =>
  new Map(
    (
      await database
        .select({
          purposeData: pendingUploads.purposeData,
          status: pendingUploads.status,
        })
        .from(pendingUploads)
        .where(eq(pendingUploads.workspaceId, ids.wsA1))
    ).map(({ purposeData, status }) => [
      purposeData.type === "entity_version" && purposeData.reservedFileId,
      status,
    ]),
  );

const claims = async (): Promise<string[]> => [
  ...(await claimsByFile()).values(),
];

const currentVersionId = async () =>
  (
    await database.query.entities.findFirst({
      where: { id: { eq: ids.entityA1 } },
      columns: { currentVersionId: true },
    })
  )?.currentVersionId;

const fileOf = async (fieldId: SafeId<"field">) =>
  (
    await database.query.fields.findFirst({
      where: { id: { eq: fieldId } },
      columns: { content: true },
    })
  )?.content;

/** A DOCX carrying a document reference, as a stamped download hands it back. */
const stampedDocxBytes = async (): Promise<Uint8Array> => {
  const wordNs = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
  const zip = new ZipArchive();
  zip.set(
    "[Content_Types].xml",
    [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
      '  <Default Extension="xml" ContentType="application/xml"/>',
      `  <Override PartName="/${DESKTOP_EDIT_FILE_TYPE_CONFIG.docx.mainPartPath}" ContentType="${DESKTOP_EDIT_FILE_TYPE_CONFIG.docx.mainPartContentType}"/>`,
      "</Types>",
    ].join("\n"),
  );
  zip.set(
    "word/document.xml",
    [
      '<?xml version="1.0" encoding="UTF-8"?>',
      `<w:document xmlns:w="${wordNs}">`,
      "<w:body><w:p><w:r><w:t>Smlouva</w:t></w:r></w:p><w:sectPr></w:sectPr></w:body>",
      "</w:document>",
    ].join("\n"),
  );
  return new Uint8Array(
    await injectStamp(
      (await zip.generate({ compression: "store" })).buffer,
      "2026/001/015.v3",
      "kx8mq2n4p3",
      "https://stella.legal",
    ),
  );
};

test("a file over the size limit is neither claimed nor uploaded", async () => {
  const { changes, result } = await changedRows(database, {
    act: async () =>
      await createVersion({
        buffer: new Uint8Array(FILE_SIZE_LIMIT_BYTES.document + 1),
      }),
  });

  expect(result).toMatchObject({
    status: "error",
    error: {
      code: "document-too-large",
      message: `Document exceeds the ${FILE_SIZE_LIMIT_BYTES.document}-byte size limit`,
    },
  });
  expect(changes).toEqual({});
  expect(fake.requests).toEqual([]);
});

test("a new version claims its file, stores it and becomes the current one", async () => {
  const put = fake.holdNext({ method: "PUT", keyIncludes: ids.wsA1 });
  const creating = createVersion();
  await put.reached;
  // The clean-up removes what the claim names, so it names this upload: the
  // file's id and the type its key ends with.
  expect([...(await claimsByFile())]).toEqual([
    [fileIdOf(uploadedKey()), "scanning"],
  ]);
  expect(
    await database
      .select({ mimeType: pendingUploads.declaredMime })
      .from(pendingUploads)
      .where(eq(pendingUploads.workspaceId, ids.wsA1)),
  ).toEqual([{ mimeType: DOCX_MIME_TYPE }]);
  expect(await currentVersionId()).toBe(ids.entityVersionA1);
  put.release();

  const version = (await creating).unwrap();
  expect(version).toMatchObject({ entityId: ids.entityA1, versionNumber: 2 });
  expect(await claims()).toEqual(["finalized"]);
  expect(await currentVersionId()).toBe(version.entityVersionId);
  expect(
    await database.$count(
      entityVersions,
      eq(entityVersions.entityId, ids.entityA1),
    ),
  ).toBe(2);
  const content = await fileOf(version.fieldId);
  expect(content).toMatchObject({
    fileName: version.fileName,
    sha256Hex: sha256Hex(BYTES),
    sizeBytes: BYTES.byteLength,
  });
  // What the version names is what the store holds.
  expect(content?.type === "file" && content.id).toBe(fileIdOf(uploadedKey()));
  expect([...fake.objects.values()]).toEqual([
    { bytes: BYTES, contentType: DOCX_MIME_TYPE },
  ]);
  expect(requestedKeys("DELETE")).toEqual([]);
});

test("a version of a document's second file is read from that file", async () => {
  const propertyId = createSafeId<"property">();
  const openedFieldId = createSafeId<"field">();
  await database.insert(properties).values({
    id: propertyId,
    workspaceId: ids.wsA1,
    name: "Exhibit",
    content: { version: 1, type: "file" },
    tool: { version: 1, type: "manual-input" },
    status: "fresh",
  });
  await database.insert(fields).values({
    id: openedFieldId,
    workspaceId: ids.wsA1,
    propertyId,
    entityVersionId: ids.entityVersionA1,
    content: {
      version: 1,
      type: "file",
      id: allocateFileObject(),
      fileName: "exhibit.docx",
      mimeType: DOCX_MIME_TYPE,
      sizeBytes: 1024,
      encrypted: false,
      sha256Hex: "b".repeat(64),
      pdfFileId: null,
    },
  });

  const { entityVersionId, fieldId } = (
    await createVersion({
      writePolicy: { type: "replace-opened-file", openedFieldId },
    })
  ).unwrap();

  expect(
    await database
      .select({ fieldId: documentProcessingRuns.fieldId })
      .from(documentProcessingRuns)
      .where(eq(documentProcessingRuns.entityVersionId, entityVersionId)),
  ).toEqual([{ fieldId }]);
  const file = {
    encrypted: false,
    entityId: ids.entityA1,
    fieldId,
    mimeType: DOCX_MIME_TYPE,
    organizationId: ids.orgA,
    userId: ids.userA1,
    workspaceId: ids.wsA1,
  };
  expect(started).toEqual([
    { entityId: ids.entityA1, filePropertyId: propertyId, work: "extraction" },
    { entityIds: [ids.entityA1], work: "search" },
    { ...file, work: "pdf" },
    { ...file, work: "thumbnail" },
    { sourceId: entityVersionId, work: "comparison" },
    {
      message: {
        resource: { id: ids.entityA1, type: "entity" },
        type: "resource.updated",
      },
      work: "announce",
      workspaceId: ids.wsA1,
    },
  ]);
});

test.each([
  { limits: false, failure: { name: "AccessDenied" } },
  { limits: true, failure: { reason: "storage_unavailable" } },
])(
  "a failed upload makes no version and keeps its claim for the clean-up (limits: $limits)",
  async ({ limits, failure }) => {
    testState.setConfig("FEATURE_FILE_USAGE_LIMITS", limits);
    workerState.setConfig("FEATURE_FILE_USAGE_LIMITS", false);
    fake.failNext({ method: "PUT", code: "AccessDenied", status: 403 });

    const { changes, result } = await changedRows(database, {
      // With limits the refusal is an answer, without them it is thrown.
      act: async () =>
        limits
          ? await createVersion()
          : Result.err(await thrownBy(createVersion())),
    });

    expect(result).toMatchObject({ status: "error", error: failure });
    expect(Object.keys(changes)).toEqual(["pending_uploads"]);
    // The upload may still land, so the claim outlives this first removal.
    expect(await claims()).toEqual(["scanning"]);
    expect(requestedKeys("DELETE")).toEqual([uploadedKey()]);
    expect(started).toEqual([]);
  },
);

test("a removal refused after a failed upload is reported with its file", async () => {
  fake.failNext({ method: "PUT", code: "EntityTooLarge", status: 400 });
  fake.failNext({ method: "DELETE", code: "AccessDenied", status: 403 });

  // The person hears why the version failed, not why the removal did.
  expect(await thrownBy(createVersion())).toMatchObject({
    name: "EntityTooLarge",
  });

  expect(await claims()).toEqual(["scanning"]);
  expect(analytics.exceptions().map((event) => event.properties)).toMatchObject(
    [{ entityId: ids.entityA1, objectKey: uploadedKey() }],
  );
});

test("a protected file is recorded as protected, for its previews too", async () => {
  const pdf = new Uint8Array(await createEncryptedPdf()).slice();
  const detection = await detectFileEncryption({
    mimeType: PDF_MIME_TYPE,
    scanned: testScannedFile({ bytes: pdf.buffer, mimeType: PDF_MIME_TYPE }),
  });
  expect(detection.status).toBe("known");

  const version = (
    await createVersion({
      buffer: pdf,
      encryption: detection.encryption,
      fileName: "protected.pdf",
      mimeType: PDF_MIME_TYPE,
    })
  ).unwrap();

  expect(await fileOf(version.fieldId)).toMatchObject({ encrypted: true });
  expect(started).toMatchObject([
    { work: "extraction" },
    { work: "search" },
    { encrypted: true, work: "pdf" },
    { encrypted: true, work: "thumbnail" },
    { work: "comparison" },
    { work: "announce" },
  ]);
});

test("a stamped DOCX sent without its type is stored without its reference", async () => {
  const submitted = await stampedDocxBytes();

  const version = (
    await createVersion({
      buffer: submitted,
      mimeType: "application/octet-stream",
    })
  ).unwrap();

  const stored = [...fake.objects.values()].at(0)?.bytes ?? panic("No file");
  expect(stored).not.toEqual(submitted);
  expect(await stripStamp(stored)).toBeNull();
  // The rest of the document is still there to be opened.
  expect(
    await (await ZipArchive.read(stored)).entry("word/document.xml")?.text(),
  ).toContain("Smlouva");
  // Size and hash describe the stored bytes, not the submitted ones.
  expect(await fileOf(version.fieldId)).toMatchObject({
    sha256Hex: sha256Hex(stored),
    sizeBytes: stored.byteLength,
  });
});

test("a matter archived before the file is claimed is refused and stores nothing", async () => {
  await database
    .update(workspaces)
    .set({ status: WORKSPACE_STATUS.archived })
    .where(eq(workspaces.id, ids.wsA1));

  const { changes, result } = await changedRows(database, {
    act: async () => await createVersion(),
    neighbors: [ids.entityA2],
  });

  expect(result).toMatchObject({
    status: "error",
    error: {
      code: "workspace-not-active",
      message: "The document's matter is archived or unavailable",
    },
  });
  expect(changes).toEqual({});
  expect(fake.requests).toEqual([]);
  expect(started).toEqual([]);
});

test("a document locked while the file is uploaded gets no version", async () => {
  const put = fake.holdNext({ method: "PUT", keyIncludes: ids.wsA1 });
  const { changes, result } = await changedRows(database, {
    act: async () => {
      const creating = createVersion();
      await put.reached;
      await database
        .update(entities)
        .set({ readOnly: true })
        .where(eq(entities.id, ids.entityA1));
      put.release();
      return await creating;
    },
    neighbors: [ids.entityA2],
  });

  expect(result).toMatchObject({
    status: "error",
    error: { code: "entity-read-only", message: "Entity is read-only" },
  });
  expect(Object.keys(changes)).toEqual(["entities", "pending_uploads"]);
  expect(await claims()).toEqual(["rejected"]);
  expect(requestedKeys("DELETE")).toEqual([uploadedKey()]);
  expect(storedKeys()).toEqual([]);
  expect(started).toEqual([]);
});

test("a comparison saved twice keeps its first file and removes the second", async () => {
  const save = async () =>
    await createVersion({
      writePolicy: {
        comparisonVersionId,
        expectedCurrentVersionId: ids.entityVersionA1,
        filePropertyId: ids.filePropertyA1,
        sourceVersionId: ids.entityVersionA1,
        type: "append-derived-file-from-version",
      },
    });
  const comparisonVersionId = createSafeId<"entityVersion">();
  const first = (await save()).unwrap();
  expect(first.entityVersionId).toBe(comparisonVersionId);
  const firstKey = uploadedKey();
  started = [];

  const { changes, result } = await changedRows(database, { act: save });

  expect(result.unwrap()).toEqual(first);
  expect(Object.keys(changes)).toEqual(["pending_uploads"]);
  expect(uploadedKey()).not.toBe(firstKey);
  const byFile = await claimsByFile();
  expect(byFile.size).toBe(2);
  expect(byFile.get(fileIdOf(firstKey))).toBe("finalized");
  expect(byFile.get(fileIdOf(uploadedKey()))).toBe("rejected");
  expect(requestedKeys("DELETE")).toEqual([uploadedKey()]);
  expect(storedKeys()).toEqual([`${envBase.S3_BUCKET}/${firstKey}`]);
  expect(started).toEqual([]);
});

test("a failure after the version was written takes all of it back", async () => {
  const { changes, result } = await changedRows(database, {
    act: async () =>
      await thrownBy(
        createVersion({
          afterWrite: async () =>
            await Promise.reject(new TypeError("The history is refused")),
        }),
      ),
  });

  expect(result).toMatchObject({
    cause: { message: "The history is refused" },
  });
  expect(Object.keys(changes)).toEqual(["pending_uploads"]);
  expect(await claims()).toEqual(["rejected"]);
  expect(requestedKeys("DELETE")).toEqual([uploadedKey()]);
  expect(storedKeys()).toEqual([]);
  expect(started).toEqual([]);
});

test("a lost answer to the commit keeps the version and its file", async () => {
  const scopedDb = memberScopedDb();
  let written = false;

  expect(
    await thrownBy(
      createVersion({
        afterWrite: async () => {
          written = true;
          await Promise.resolve();
        },
        safeDb: safeDbFromScoped(async (run) => {
          const value = await scopedDb(run);
          if (written) {
            throw new TypeError("The connection closed");
          }
          return value;
        }),
      }),
    ),
  ).toMatchObject({ cause: { message: "The connection closed" } });

  const versionId = (await currentVersionId()) ?? panic("No current version");
  expect(versionId).not.toBe(ids.entityVersionA1);
  expect(await claims()).toEqual(["finalized"]);
  expect(requestedKeys("DELETE")).toEqual([]);
  expect(storedKeys()).toEqual([`${envBase.S3_BUCKET}/${uploadedKey()}`]);
  // Nothing starts now, so what makes the version readable, findable and
  // comparable is already on record.
  expect(started).toEqual([]);
  expect(
    await database.$count(
      documentProcessingRuns,
      eq(documentProcessingRuns.entityVersionId, versionId),
    ),
  ).toBe(1);
  expect(
    await database.$count(
      searchProjectionRepairQueue,
      eq(searchProjectionRepairQueue.sourceId, ids.entityA1),
    ),
  ).toBe(1);
  expect(
    await database.$count(owedWork, eq(owedWork.sourceId, versionId)),
  ).toBe(1);
});

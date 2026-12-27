import { Result } from "better-result";
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

import {
  DESKTOP_EDIT_FILE_TYPE_CONFIG,
  REALTIME_EVENT_TYPE,
  RESOURCE_TYPE,
} from "@stll/api-contract";
import { DOCX_MIME_TYPE, PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { ZipArchive } from "@stll/docx-core/zip";
import { sha256Hex as hashSha256Hex } from "@stll/sha256/node";
import { createTestState } from "@stll/test-state";

import type { Transaction } from "@/api/db/root";
import type { SafeDb } from "@/api/db/safe-db";
import { bufferObjectCleanupIntents, workspaces } from "@/api/db/schema";
import { env } from "@/api/env";
import { envBase } from "@/api/env-base";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { toSafeId } from "@/api/lib/branded-types";
import { injectStamp, stripStamp } from "@/api/lib/docx-stamp";
import { CALLER_AUTHORIZED } from "@/api/lib/entities/buffer-write-authority";
import { createEntityVersionFromBuffer } from "@/api/lib/entity-versions/create-entity-version-from-buffer";
import type { CreateEntityVersionFromBufferDependencies } from "@/api/lib/entity-versions/create-entity-version-from-buffer";
import {
  detectFileEncryption,
  serverBuiltFileEncryption,
} from "@/api/lib/files/detect-file-encryption";
import { allocateFileObject } from "@/api/lib/files/file-object-ids";
import { createFileKey } from "@/api/lib/files/utils";
import { FILE_SIZE_LIMIT_BYTES } from "@/api/lib/limits";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3, FakeS3Method } from "@/api/tests/helpers/fake-s3";
import { installRecordingAnalytics } from "@/api/tests/helpers/recording-telemetry";
import type { RecordingAnalytics } from "@/api/tests/helpers/recording-telemetry";
import { testScannedFile } from "@/api/tests/helpers/scanned-file";
import { createEncryptedPdf } from "@/api/tests/helpers/signed-pdf";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { transactionDouble } from "@/api/tests/helpers/test-transaction";

const testState = createTestState({ file: import.meta.path, config: env });
const workerState = testState.forConfig(envBase);

beforeEach(() => {
  broadcastMock.mockReset();
  oweWorkMock.mockReset();
  startOwedWorkMock.mockReset();
  enqueueSearchRepairsMock.mockReset();
  flushSearchRepairsMock.mockReset();
  pdfDerivativeMock.mockReset();
  processExtractionMock.mockReset();
  requestNativeExtractionRunMock.mockReset();
  thumbnailDerivativeMock.mockReset();
  writeFileVersionMock.mockReset();
});

const writeFileVersionMock =
  mock<CreateEntityVersionFromBufferDependencies["writeFileVersion"]>();
const processExtractionMock = mock();
const requestNativeExtractionRunMock = mock();
const enqueueSearchRepairsMock = mock();
const flushSearchRepairsMock = mock();
const pdfDerivativeMock = mock();
const thumbnailDerivativeMock = mock();
const oweWorkMock = mock();
const startOwedWorkMock = mock();
const broadcastMock = mock();
let persistenceEvents: string[] = [];
let intentStatuses: string[] = [];
/**
 * How many objects the store had received when the durable intent row was
 * inserted. The intent is what reclaims an orphaned object, so it must be
 * durable before anything is published.
 */
let putsAtIntentReservation: number[] = [];

/** The key `createFileKey` hands the writer for this input. */
const organizationId = toSafeId<"organization">(
  "22222222-2222-4222-8222-222222222221",
);
const OBJECT_KEY = createFileKey({
  organizationId,
  workspaceId: toSafeId<"workspace">("ws_1"),
  fileId: "file_1",
  mimeType: DOCX_MIME_TYPE,
});
const STORED_OBJECT_ID = `${envBase.S3_BUCKET}/${OBJECT_KEY}`;

/** A DOCX carrying a document reference, as a stamped download hands it back. */
const stampedDocxBytes = async (): Promise<Uint8Array> => {
  const wordNs = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
  const relNs =
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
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
      `<w:document xmlns:w="${wordNs}" xmlns:r="${relNs}">`,
      "<w:body><w:p><w:r><w:t>Smlouva</w:t></w:r></w:p><w:sectPr></w:sectPr></w:body>",
      "</w:document>",
    ].join("\n"),
  );

  const stamped = await injectStamp(
    (await zip.generate({ compression: "store" })).buffer,
    "2026/001/015.v3",
    "kx8mq2n4p3",
    "https://stella.legal",
  );
  return new Uint8Array(stamped);
};

let fake: FakeS3;

const requestedKeys = (method: FakeS3Method): string[] =>
  fake.requests
    .filter((request) => request.method === method)
    .map((request) => request.key);

const createTestTransaction = (): Transaction =>
  transactionDouble({
    delete: (table: unknown) => {
      if (table === bufferObjectCleanupIntents) {
        return { where: async () => undefined };
      }
      throw new Error("Unexpected delete table");
    },
    insert: () => ({
      values: (values: { id: string; status?: string }) => {
        persistenceEvents.push("intent-reserved");
        putsAtIntentReservation.push(requestedKeys("PUT").length);
        if (values.status) {
          intentStatuses.push(values.status);
        }
        return {
          returning: async () => [{ id: values.id }],
        };
      },
    }),
    select: () => ({
      from: (table: unknown) => ({
        where: () => ({
          limit: () => ({
            for: async () =>
              table === workspaces ? [{ status: "active" }] : [],
          }),
        }),
      }),
    }),
    update: () => ({
      set: (values: { status?: string }) => {
        if (values.status) {
          intentStatuses.push(values.status);
        }
        return {
          where: () => ({
            returning: async () => [{ id: "intent_1" }],
          }),
        };
      },
    }),
  });

const safeDb = asTestRaw<SafeDb>(
  async <T>(run: (tx: Transaction) => Promise<T>) =>
    await Result.tryPromise({
      try: async () => await run(createTestTransaction()),
      catch: (cause) => cause,
    }),
);
const recordAuditEvent = asTestRaw<AuditRecorder>(async () => undefined);
const dependencies = {
  allocateFileObject,
  createFileKey: () => OBJECT_KEY,
  readSavedFolioCollabRooms: async () => Result.ok([]),
  writeFileVersion: writeFileVersionMock,
  processExtraction: processExtractionMock,
  requestNativeExtractionRun: requestNativeExtractionRunMock,
  enqueueEntitySearchRepairs: enqueueSearchRepairsMock,
  flushEntitySearchRepairs: flushSearchRepairsMock,
  enqueuePdfDerivativeOrMarkFailed: pdfDerivativeMock,
  enqueueImageThumbnailOrMarkFailed: thumbnailDerivativeMock,
  oweWork: oweWorkMock,
  startOwedWork: (work, start) => {
    void startOwedWorkMock(work, start);
  },
  broadcast: (workspaceId, event) => {
    void broadcastMock(workspaceId, event);
  },
} satisfies CreateEntityVersionFromBufferDependencies;
const baseInput = {
  authority: CALLER_AUTHORIZED,
  safeDb,
  organizationId,
  workspaceId: toSafeId<"workspace">("ws_1"),
  entityId: toSafeId<"entity">("entity_1"),
  userId: toSafeId<"user">("user_1"),
  recordAuditEvent,
  buffer: Buffer.from("filled docx"),
  fileName: "filled.docx",
  mimeType: DOCX_MIME_TYPE,
  encryption: serverBuiltFileEncryption(),
  source: null,
  writePolicy: { type: "replace-current-file" as const },
  dependencies,
};

describe("createEntityVersionFromBuffer", () => {
  let analytics: RecordingAnalytics;

  beforeEach(() => {
    analytics = installRecordingAnalytics();
    fake = startFakeS3();
    for (const fn of [
      writeFileVersionMock,
      processExtractionMock,
      requestNativeExtractionRunMock,
      enqueueSearchRepairsMock,
      flushSearchRepairsMock,
      pdfDerivativeMock,
      thumbnailDerivativeMock,
      oweWorkMock,
      startOwedWorkMock,
      broadcastMock,
    ]) {
      fn.mockReset();
    }
    processExtractionMock.mockResolvedValue(undefined);
    requestNativeExtractionRunMock.mockResolvedValue(null);
    enqueueSearchRepairsMock.mockResolvedValue(undefined);
    flushSearchRepairsMock.mockResolvedValue({ failed: 0, repaired: 0 });
    pdfDerivativeMock.mockResolvedValue(undefined);
    thumbnailDerivativeMock.mockResolvedValue(undefined);
    oweWorkMock.mockResolvedValue(undefined);
    persistenceEvents = [];
    intentStatuses = [];
    putsAtIntentReservation = [];
  });

  afterEach(() => {
    analytics.restore();
    fake.stop();
  });

  test("rejects oversized documents before object storage or the transaction", async () => {
    const result = await createEntityVersionFromBuffer({
      ...baseInput,
      buffer: new Uint8Array(FILE_SIZE_LIMIT_BYTES.document + 1),
    });

    expect(Result.isError(result)).toBe(true);
    if (Result.isError(result)) {
      expect(result.error).toEqual(
        expect.objectContaining({
          code: "document-too-large",
          message: `Document exceeds the ${FILE_SIZE_LIMIT_BYTES.document}-byte size limit`,
        }),
      );
    }
    // Nothing reached object storage: the ceiling is checked before the
    // durable intent and before any request.
    expect(fake.requests).toEqual([]);
    expect(writeFileVersionMock).not.toHaveBeenCalled();
  });

  test("returns file-write failures without publishing a version or abandoning recovery", async () => {
    testState.setConfig("FEATURE_FILE_USAGE_LIMITS", true);
    workerState.setConfig("FEATURE_FILE_USAGE_LIMITS", false);
    fake.failNext({ method: "PUT", code: "AccessDenied", status: 403 });

    const result = await createEntityVersionFromBuffer(baseInput);
    expect(result).toMatchObject({
      status: "error",
      error: { reason: "storage_unavailable" },
    });
    expect(requestedKeys("DELETE")).toEqual([OBJECT_KEY]);
    expect(fake.objects.has(STORED_OBJECT_ID)).toBe(false);
    expect(writeFileVersionMock).not.toHaveBeenCalled();
    expect(intentStatuses).toEqual(["scanning"]);
  });

  test("keeps recovery after deleting an ambiguous initial write", async () => {
    fake.failNext({ method: "PUT", code: "AccessDenied", status: 403 });

    const attempted = await Result.tryPromise({
      try: async () => await createEntityVersionFromBuffer(baseInput),
      catch: (cause) => cause,
    });

    expect(Result.isError(attempted)).toBe(true);
    if (Result.isError(attempted)) {
      // The store's own rejection reaches the caller: it is what tells a
      // retry apart from a refusal.
      expect(attempted.error instanceof Error ? attempted.error.name : "").toBe(
        "AccessDenied",
      );
    }
    // A publication the failure may have raced is deleted, so no orphan
    // survives under the reserved key.
    expect(requestedKeys("DELETE")).toEqual([OBJECT_KEY]);
    expect(fake.objects.has(STORED_OBJECT_ID)).toBe(false);
    expect(writeFileVersionMock).not.toHaveBeenCalled();
    expect(intentStatuses).toEqual(["scanning"]);
  });

  test("keeps the durable intent recoverable when ambiguous-write cleanup fails", async () => {
    fake.failNext({ method: "PUT", code: "AccessDenied", status: 403 });
    fake.failNext({ method: "DELETE", code: "AccessDenied", status: 403 });

    const attempted = await Result.tryPromise({
      try: async () => await createEntityVersionFromBuffer(baseInput),
      catch: (cause) => cause,
    });

    expect(Result.isError(attempted)).toBe(true);
    if (Result.isError(attempted)) {
      // The write failure, not the cleanup's: the caller is told why the
      // version did not happen.
      expect(attempted.error instanceof Error ? attempted.error.name : "").toBe(
        "AccessDenied",
      );
    }
    expect(requestedKeys("DELETE")).toEqual([OBJECT_KEY]);
    // Cleanup was refused, so the intent stays claimable by the sweeper
    // instead of being abandoned with an object possibly still out there.
    expect(intentStatuses).toEqual(["scanning"]);
    // The refused cleanup is reported with the object it could not remove,
    // which is what makes the leaked object findable.
    expect(
      analytics.exceptions().map((event) => event.properties),
    ).toMatchObject([{ entityId: baseInput.entityId, objectKey: OBJECT_KEY }]);
  });

  test("stores bytes and delegates the canonical locked transaction", async () => {
    writeFileVersionMock.mockImplementation(async (input) => {
      const result = {
        status: "ok" as const,
        entityVersionId: input.entityVersionId,
        fieldId: input.fieldId,
        filePropertyId: toSafeId<"property">("property_1"),
        fileName: input.fileName,
        versionNumber: 2,
      };
      await input.afterWrite?.(result);
      return result;
    });

    const result = await createEntityVersionFromBuffer(baseInput);

    expect(Result.isOk(result)).toBe(true);
    // The bytes the caller handed over are what the reserved key now holds,
    // under the document's own media type.
    expect(requestedKeys("PUT")).toEqual([OBJECT_KEY]);
    const stored = fake.objects.get(STORED_OBJECT_ID);
    expect(new TextDecoder().decode(stored?.bytes)).toBe("filled docx");
    expect(stored?.contentType).toBe(DOCX_MIME_TYPE);
    // Ordering: the intent that can reclaim the object is durable before the
    // object exists.
    expect(persistenceEvents).toEqual(["intent-reserved"]);
    expect(putsAtIntentReservation).toEqual([0]);
    expect(writeFileVersionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: "ws_1",
        entityId: "entity_1",
        fileId: expect.any(String),
        fileName: "filled.docx",
        sizeBytes: Buffer.byteLength("filled docx"),
        source: null,
      }),
    );
    expect(requestedKeys("DELETE")).toEqual([]);
    // The durable request is written inside the version transaction, pinned to
    // the same file property the post-commit acceleration resolves.
    expect(requestNativeExtractionRunMock).toHaveBeenCalledWith({
      entityId: "entity_1",
      filePropertyId: "property_1",
      tx: expect.anything(),
    });
    expect(processExtractionMock).toHaveBeenCalledWith("entity_1", {
      filePropertyId: "property_1",
    });
    // The search repair mark commits with the version; the flush runs after.
    expect(enqueueSearchRepairsMock).toHaveBeenCalledWith(expect.anything(), [
      "entity_1",
    ]);
    expect(flushSearchRepairsMock).toHaveBeenCalledWith(["entity_1"]);
    expect(broadcastMock).toHaveBeenCalledWith("ws_1", {
      type: REALTIME_EVENT_TYPE.RESOURCE_UPDATED,
      resource: { type: RESOURCE_TYPE.ENTITY, id: "entity_1" },
    });
  });

  test("records the detected encryption of the new bytes on the version and its derivatives", async () => {
    writeFileVersionMock.mockImplementation(async (input) => {
      const result = {
        status: "ok" as const,
        entityVersionId: input.entityVersionId,
        fieldId: input.fieldId,
        filePropertyId: toSafeId<"property">("property_1"),
        fileName: input.fileName,
        versionNumber: 2,
      };
      await input.afterWrite?.(result);
      return result;
    });
    const pdf = new Uint8Array(await createEncryptedPdf()).slice().buffer;
    const detection = await detectFileEncryption({
      mimeType: PDF_MIME_TYPE,
      scanned: testScannedFile({ bytes: pdf, mimeType: PDF_MIME_TYPE }),
    });
    expect(detection.status).toBe("known");

    const result = await createEntityVersionFromBuffer({
      ...baseInput,
      buffer: new Uint8Array(pdf),
      fileName: "protected.pdf",
      mimeType: PDF_MIME_TYPE,
      encryption: detection.encryption,
    });

    expect(Result.isOk(result)).toBe(true);
    const written = writeFileVersionMock.mock.calls.at(0)?.[0];
    expect(written?.encryption.encrypted).toBe(true);
    expect(pdfDerivativeMock).toHaveBeenCalledWith(
      expect.objectContaining({ encrypted: true }),
    );
    expect(thumbnailDerivativeMock).toHaveBeenCalledWith(
      expect.objectContaining({ encrypted: true }),
    );
  });

  test("stores a stamped DOCX without its reference despite a generic MIME", async () => {
    writeFileVersionMock.mockImplementation(async (input) => {
      const result = {
        status: "ok" as const,
        entityVersionId: input.entityVersionId,
        fieldId: input.fieldId,
        filePropertyId: toSafeId<"property">("property_1"),
        fileName: input.fileName,
        versionNumber: 2,
      };
      await input.afterWrite?.(result);
      return result;
    });
    const submitted = await stampedDocxBytes();

    const result = await createEntityVersionFromBuffer({
      ...baseInput,
      buffer: submitted,
      mimeType: "application/octet-stream",
    });

    expect(Result.isOk(result)).toBe(true);
    const stored =
      fake.objects.get(STORED_OBJECT_ID)?.bytes ?? new Uint8Array();
    // Nothing left to strip: the object holds no reference of the version it
    // was downloaded from.
    expect(await stripStamp(stored)).toBeNull();
    expect(stored).not.toEqual(submitted);
    // Size and hash recorded for the version describe the stored bytes, not
    // the ones the caller handed over.
    expect(writeFileVersionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        sizeBytes: stored.byteLength,
        sha256Hex: hashSha256Hex(stored),
      }),
    );
  });

  test("deletes the object when the target rejects under the lock", async () => {
    writeFileVersionMock.mockResolvedValue({ status: "entity-read-only" });

    const result = await createEntityVersionFromBuffer(baseInput);

    expect(Result.isError(result)).toBe(true);
    if (Result.isError(result)) {
      expect(result.error.code).toBe("entity-read-only");
    }
    // The rejected version leaves no object behind.
    expect(requestedKeys("DELETE")).toEqual([OBJECT_KEY]);
    expect(fake.objects.has(STORED_OBJECT_ID)).toBe(false);
    expect(requestNativeExtractionRunMock).not.toHaveBeenCalled();
    expect(processExtractionMock).not.toHaveBeenCalled();
  });

  test("cleans the newly uploaded object and intent when a comparison save replays", async () => {
    const comparisonVersionId = toSafeId<"entityVersion">("comparison_1");
    const existingFieldId = toSafeId<"field">("existing_field_1");
    writeFileVersionMock.mockResolvedValue({
      status: "replayed",
      entityVersionId: comparisonVersionId,
      fieldId: existingFieldId,
      filePropertyId: toSafeId<"property">("property_1"),
      fileName: "existing-redline.docx",
      versionNumber: 7,
    });

    const result = await createEntityVersionFromBuffer({
      ...baseInput,
      writePolicy: {
        type: "append-derived-file-from-version",
        comparisonVersionId,
        expectedCurrentVersionId: toSafeId<"entityVersion">("current_1"),
        sourceVersionId: toSafeId<"entityVersion">("source_1"),
        filePropertyId: toSafeId<"property">("property_1"),
      },
    });

    expect(Result.isOk(result)).toBe(true);
    if (Result.isOk(result)) {
      expect(result.value).toEqual({
        entityId: baseInput.entityId,
        entityVersionId: comparisonVersionId,
        fieldId: existingFieldId,
        fileName: "existing-redline.docx",
        versionNumber: 7,
      });
    }
    expect(requestedKeys("PUT")).toEqual([OBJECT_KEY]);
    expect(requestedKeys("DELETE")).toEqual([OBJECT_KEY]);
    expect(fake.objects.has(STORED_OBJECT_ID)).toBe(false);
    expect(intentStatuses).toEqual(["scanning", "rejected"]);
    expect(requestNativeExtractionRunMock).not.toHaveBeenCalled();
    expect(processExtractionMock).not.toHaveBeenCalled();
    expect(pdfDerivativeMock).not.toHaveBeenCalled();
    expect(thumbnailDerivativeMock).not.toHaveBeenCalled();
    expect(oweWorkMock).not.toHaveBeenCalled();
    expect(startOwedWorkMock).not.toHaveBeenCalled();
    expect(broadcastMock).not.toHaveBeenCalled();
  });

  test("deletes the object when the transaction callback fails before commit", async () => {
    writeFileVersionMock.mockRejectedValue(new Error("db unavailable"));

    const attempted = await Result.tryPromise({
      try: async () => await createEntityVersionFromBuffer(baseInput),
      catch: (cause) => cause,
    });
    expect(Result.isError(attempted)).toBe(true);
    if (Result.isError(attempted)) {
      expect(attempted.error).toBeInstanceOf(Error);
      if (attempted.error instanceof Error) {
        expect(attempted.error.message).toBe("db unavailable");
      }
    }
    expect(requestedKeys("DELETE")).toEqual([OBJECT_KEY]);
    expect(fake.objects.has(STORED_OBJECT_ID)).toBe(false);
  });

  test("preserves the object when the commit acknowledgement is ambiguous", async () => {
    writeFileVersionMock.mockImplementation(async (input) => {
      const result = {
        status: "ok" as const,
        entityVersionId: input.entityVersionId,
        fieldId: input.fieldId,
        filePropertyId: toSafeId<"property">("property_1"),
        fileName: input.fileName,
        versionNumber: 2,
      };
      await input.afterWrite?.(result);
      return result;
    });
    const commitError = new Error("connection lost after commit");
    let safeDbCall = 0;
    const ambiguousSafeDb = asTestRaw<SafeDb>(
      async <T>(run: (tx: Transaction) => Promise<T>) => {
        safeDbCall += 1;
        const value = await run(createTestTransaction());
        return safeDbCall === 2 ? Result.err(commitError) : Result.ok(value);
      },
    );

    const attempted = await Result.tryPromise({
      try: async () =>
        await createEntityVersionFromBuffer({
          ...baseInput,
          safeDb: ambiguousSafeDb,
        }),
      catch: (cause) => cause,
    });

    expect(Result.isError(attempted)).toBe(true);
    if (Result.isError(attempted)) {
      expect(attempted.error).toBe(commitError);
    }
    // The commit may be durable, so the object a committed row would point at
    // survives untouched.
    expect(requestedKeys("DELETE")).toEqual([]);
    expect(fake.objects.has(STORED_OBJECT_ID)).toBe(true);
    // The extraction request rode along with the version write, so an
    // acknowledgement lost after that commit still leaves a queued run.
    expect(requestNativeExtractionRunMock).toHaveBeenCalledTimes(1);
    expect(enqueueSearchRepairsMock).toHaveBeenCalledTimes(1);
    expect(processExtractionMock).not.toHaveBeenCalled();
    expect(flushSearchRepairsMock).not.toHaveBeenCalled();
  });

  test("rolls back persistence when the in-transaction callback fails", async () => {
    writeFileVersionMock.mockImplementation(async (input) => {
      const result = {
        status: "ok" as const,
        entityVersionId: input.entityVersionId,
        fieldId: input.fieldId,
        filePropertyId: toSafeId<"property">("property_1"),
        fileName: input.fileName,
        versionNumber: 2,
      };
      await input.afterWrite?.(result);
      return result;
    });

    const attempted = await Result.tryPromise({
      try: async () =>
        await createEntityVersionFromBuffer({
          ...baseInput,
          afterWrite: async () => {
            throw new Error("audit failed");
          },
        }),
      catch: (cause) => cause,
    });

    expect(Result.isError(attempted)).toBe(true);
    if (Result.isError(attempted) && attempted.error instanceof Error) {
      expect(attempted.error.message).toBe("audit failed");
    }
    expect(requestedKeys("DELETE")).toEqual([OBJECT_KEY]);
    expect(fake.objects.has(STORED_OBJECT_ID)).toBe(false);
    expect(processExtractionMock).not.toHaveBeenCalled();
  });
});

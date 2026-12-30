import { Result } from "better-result";
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

import { DATA_BOX_MESSAGE_MIME_TYPE } from "@stll/api-contract/data-box";
import { PST_FILE_FORMAT } from "@stll/api-contract/legal-file-formats";
import {
  DOCX_MIME_TYPE,
  EML_MIME_TYPE,
  MSG_MIME_TYPE,
  PDF_MIME_TYPE,
} from "@stll/api-contract/mime-types";
import { ZipArchive } from "@stll/docx-core/zip";
import { rejectionOf } from "@stll/property-testing/rejection";

import type { rootDb } from "@/api/db/root";
import type { FieldContent } from "@/api/db/schema-validators";
import { envBase } from "@/api/env-base";
import { toSafeId } from "@/api/lib/branded-types";
import { decryptContent } from "@/api/lib/content-encryption";
import { pdfReading } from "@/api/lib/document-understanding/layers";
import {
  EXTRACTION_WORKER_ERROR_CODE,
  ExtractionWorkerError,
} from "@/api/lib/errors/tagged-errors";
import { ScannedFile } from "@/api/lib/file-scan/scanned-file";
import type { ZipNameCodePage } from "@/api/lib/files/zip-name-code-page";
import { LIMITS } from "@/api/lib/limits";
import {
  executeNativeExtraction as executeNativeExtractionWithDependencies,
  persistNativeExtractionProjection as persistNativeExtractionProjectionWithDatabase,
  pickExtractionSource,
  processExtraction as processExtractionWithDependencies,
  requiresDurableNativeExtraction,
} from "@/api/lib/search/process-extraction";
import type {
  ExecuteNativeExtractionDependencies,
  NativeExtractionDatabase,
  ProcessExtractionDependencies,
} from "@/api/lib/search/process-extraction";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import { testScannedFile } from "@/api/tests/helpers/scanned-file";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

/** A PDF reading whose pages have the given text layers. */
const pagesReading = (hasText: readonly boolean[]) =>
  pdfReading({
    pageCount: hasText.length,
    pageHasText: (index) => hasText.at(index) === true,
  });

const entityId = toSafeId<"entity">("entity_1");
const entityVersionId = toSafeId<"entityVersion">("entity_version_1");
const fieldId = toSafeId<"field">("field_1");
const propertyId = toSafeId<"property">("property_1");
const organizationId = toSafeId<"organization">("org_1");
const workspaceId = toSafeId<"workspace">("workspace_1");
const runId = toSafeId<"documentProcessingRun">("run_1");
const fileContent = {
  encrypted: false,
  fileName: "readable.pdf",
  id: "file_1",
  mimeType: PDF_MIME_TYPE,
  pdfFileId: null,
  sha256Hex: "a".repeat(64),
  sizeBytes: 128,
  type: "file",
  version: 1,
} satisfies FieldContent;
const extractionEntity: {
  currentVersion: {
    fields: {
      content: FieldContent;
      id: typeof fieldId;
      propertyId: typeof propertyId;
    }[];
    id: typeof entityVersionId;
  };
  id: typeof entityId;
  workspace: { id: typeof workspaceId; organizationId: typeof organizationId };
  workspaceId: typeof workspaceId;
} = {
  currentVersion: {
    fields: [{ content: fileContent, id: fieldId, propertyId }],
    id: entityVersionId,
  },
  id: entityId,
  workspace: { id: workspaceId, organizationId },
  workspaceId,
};
let findFirstResult: typeof extractionEntity | null = null;
const findFirstMock = mock(async () => findFirstResult);
// Lock queries bind the locked id first; echo it so the parents read as live.
const executeRows = async (query: SQL) => [
  {
    id: new PgDialect().sqlToQuery(query).params.at(0),
    entityId,
  },
];
const executeMock = mock(executeRows);
const returningMock = mock(async () => [{ id: runId }]);
const onConflictDoNothingMock = mock(() => ({ returning: returningMock }));
const valuesMock = mock(() => ({
  onConflictDoNothing: onConflictDoNothingMock,
}));
const insertMock = mock(() => ({ values: valuesMock }));
let existingRuns: { id: typeof runId; status: "queued" | "succeeded" }[] = [];
const selectLimitMock = mock(async () => existingRuns);
const selectWhereMock = mock(() => ({ limit: selectLimitMock }));
const selectFromMock = mock(() => ({ where: selectWhereMock }));
const selectMock = mock(() => ({ from: selectFromMock }));
let extractedProjection: { entityId: typeof entityId } | null = null;
const extractedContentFindFirstMock = mock(async () => extractedProjection);
const updateReturningMock = mock(async () => [{ id: runId }]);
const updateWhereMock = mock(() => ({ returning: updateReturningMock }));
const updateSetMock = mock(() => ({ where: updateWhereMock }));
const updateMock = mock(() => ({ set: updateSetMock }));
/** The document has no text yet. */
const selectNoTextMock = mock(() => ({
  from: () => ({ where: () => ({ limit: async () => [] }) }),
}));
const transactionMock = mock(
  async (
    runTransaction: (tx: {
      execute: typeof executeMock;
      select: typeof selectNoTextMock;
      insert: typeof insertMock;
    }) => Promise<unknown>,
  ) =>
    await runTransaction({
      execute: executeMock,
      insert: insertMock,
      select: selectNoTextMock,
    }),
);
const extractFileTextResultMock = mock(
  async (
    _file: ScannedFile,
    _options: Parameters<ExecuteNativeExtractionDependencies["extractText"]>[1],
  ): Promise<Result<string | null, ExtractionWorkerError>> =>
    Result.ok("native text"),
);
const MAILBOX_TEXT = "Mailbox.\n\nMessage 1\nSubject: Spis 23 C 118/2026";
const extractMailboxTextMock = mock(
  async (
    _input: Parameters<
      ExecuteNativeExtractionDependencies["extractMailboxText"]
    >[0],
  ): Promise<Result<string | null, ExtractionWorkerError>> =>
    Result.ok(MAILBOX_TEXT),
);
const requestAutomaticDocumentOcrMock = mock(
  async (
    _input: Parameters<
      ExecuteNativeExtractionDependencies["requestAutomaticOcr"]
    >[0],
  ) => undefined,
);
const restoreManualOcrRunAfterProjectionLossMock = mock(
  async (
    _input: Parameters<
      ExecuteNativeExtractionDependencies["restoreManualOcr"]
    >[0],
  ) => undefined,
);
const enqueueUploadedMailMock = mock(
  async (
    _input: Parameters<
      ExecuteNativeExtractionDependencies["enqueueUploadedMail"]
    >[0],
  ) => undefined,
);
const enqueueDocumentProcessingRunMock = mock(async () => undefined);
const indexEntityMock = mock(async () => undefined);

const database = asTestRaw<
  NonNullable<ProcessExtractionDependencies["database"]>
>({
  query: {
    entities: { findFirst: findFirstMock },
    extractedContent: { findFirst: extractedContentFindFirstMock },
  },
  select: selectMock,
  transaction: transactionMock,
  update: updateMock,
});
const transactionDatabase = asTestRaw<Pick<typeof rootDb, "transaction">>({
  transaction: transactionMock,
});
// The one connection an extraction is handed; every database-backed
// collaborator must receive this object and no other.
const extractionDatabase = asTestRaw<NativeExtractionDatabase>({
  transaction: transactionMock,
  update: updateMock,
});
/** The run's organization practises in Czechia: its code page is 852. */
const readZipNameCodePageMock = mock(
  async (
    ..._args: Parameters<
      ExecuteNativeExtractionDependencies["readZipNameCodePage"]
    >
  ): Promise<ZipNameCodePage> => "ibm852",
);
const recordLanguageMock = mock(
  async (
    ..._args: Parameters<ExecuteNativeExtractionDependencies["recordLanguage"]>
  ) => undefined,
);

const recordSignatureMock = mock(
  async (
    ..._args: Parameters<ExecuteNativeExtractionDependencies["recordSignature"]>
  ) => Result.ok(undefined),
);

const recordPdfCheckMock = mock(
  async (
    ..._args: Parameters<ExecuteNativeExtractionDependencies["recordPdfCheck"]>
  ) => undefined,
);

const readStructureMock = mock(
  async (
    ..._args: Parameters<ExecuteNativeExtractionDependencies["readStructure"]>
  ): ReturnType<ExecuteNativeExtractionDependencies["readStructure"]> =>
    Result.ok(pagesReading([true, false])),
);

const recordStructureMock = mock(
  async (
    ..._args: Parameters<ExecuteNativeExtractionDependencies["recordStructure"]>
  ) => true,
);

const persistNativeExtractionProjection = async (
  options: Parameters<typeof persistNativeExtractionProjectionWithDatabase>[0],
) =>
  await persistNativeExtractionProjectionWithDatabase(
    options,
    transactionDatabase,
  );

const persistProjectionSpy = mock(
  persistNativeExtractionProjectionWithDatabase,
);

const executeDependencies = {
  enqueueUploadedMail: enqueueUploadedMailMock,
  extractText: extractFileTextResultMock,
  extractMailboxText: extractMailboxTextMock,
  persistProjection: persistProjectionSpy,
  recordLanguage: recordLanguageMock,
  readStructure: readStructureMock,
  recordPdfCheck: recordPdfCheckMock,
  recordSignature: recordSignatureMock,
  recordStructure: recordStructureMock,
  requestAutomaticOcr: requestAutomaticDocumentOcrMock,
  restoreManualOcr: restoreManualOcrRunAfterProjectionLossMock,
  readZipNameCodePage: readZipNameCodePageMock,
} satisfies ExecuteNativeExtractionDependencies;

const executeNativeExtraction = async (
  input: Omit<
    Parameters<typeof executeNativeExtractionWithDependencies>[0],
    "database" | "dependencies"
  >,
) =>
  await executeNativeExtractionWithDependencies({
    ...input,
    database: extractionDatabase,
    dependencies: executeDependencies,
  });

const processExtraction: typeof processExtractionWithDependencies = async (
  targetEntityId,
  options,
) =>
  await processExtractionWithDependencies(targetEntityId, options, {
    database,
    enqueueRun: enqueueDocumentProcessingRunMock,
    indexEntity: indexEntityMock,
    recordStructure: async (input) =>
      await recordStructureMock(asTestRaw({}), input),
  });

// The bytes the extraction is expected to hand the extractor, and the keys
// they are stored under. Written out rather than derived through
// `createFileKey`, so the test states the key independently of the code that
// builds it.
const SOURCE_BYTES = "source document bytes";
const WORD_NAMESPACE =
  "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const sourceKey = (extension: string): string =>
  `${organizationId}/${workspaceId}/${fileContent.id}.${extension}`;

let fake: FakeS3;

const seedSource = (extension: string): string => {
  const key = sourceKey(extension);
  fake.put(envBase.S3_BUCKET, key, SOURCE_BYTES, "application/octet-stream");
  return key;
};

const objectReadKeys = (): string[] =>
  fake.requests
    .filter(({ method }) => method === "GET" || method === "HEAD")
    .map(({ key }) => key);

type PersistedProjection = {
  /** What a reader recovers: the bound envelope, decrypted under the org key. */
  text: string;
  ciphertext: Buffer;
  iv: Buffer;
};

/**
 * The projection the write statement carries. The two `bytea` parameters are
 * the ciphertext and IV, in that order; everything else the statement binds is
 * an id, a count or a hash.
 */
const persistedProjection = async (): Promise<PersistedProjection> => {
  const writeQuery = executeMock.mock.calls.at(3)?.[0];
  if (writeQuery === undefined) {
    throw new Error("no projection write statement was executed");
  }
  const buffers = new PgDialect()
    .sqlToQuery(writeQuery)
    .params.filter((param) => Buffer.isBuffer(param));
  const ciphertext = buffers.at(0);
  const iv = buffers.at(1);
  if (ciphertext === undefined || iv === undefined) {
    throw new Error("the projection write bound no ciphertext and IV");
  }
  return {
    text: await decryptContent(organizationId, ciphertext, iv),
    ciphertext,
    iv,
  };
};

beforeEach(() => {
  fake = startFakeS3();
  findFirstResult = null;
  findFirstMock.mockClear();
  executeMock.mockReset();
  executeMock.mockImplementation(executeRows);
  transactionMock.mockClear();
  insertMock.mockClear();
  valuesMock.mockClear();
  onConflictDoNothingMock.mockClear();
  returningMock.mockReset();
  returningMock.mockImplementation(async () => [{ id: runId }]);
  existingRuns = [];
  extractedProjection = null;
  selectMock.mockClear();
  selectNoTextMock.mockClear();
  selectFromMock.mockClear();
  selectWhereMock.mockClear();
  selectLimitMock.mockClear();
  extractedContentFindFirstMock.mockClear();
  updateMock.mockClear();
  updateSetMock.mockClear();
  updateWhereMock.mockClear();
  updateReturningMock.mockReset();
  updateReturningMock.mockImplementation(async () => [{ id: runId }]);
  extractFileTextResultMock.mockReset();
  extractFileTextResultMock.mockImplementation(async () =>
    Result.ok("native text"),
  );
  extractMailboxTextMock.mockClear();
  requestAutomaticDocumentOcrMock.mockClear();
  restoreManualOcrRunAfterProjectionLossMock.mockClear();
  recordLanguageMock.mockClear();
  readZipNameCodePageMock.mockClear();
  recordPdfCheckMock.mockClear();
  recordSignatureMock.mockClear();
  readStructureMock.mockReset();
  readStructureMock.mockImplementation(async () =>
    Result.ok(pagesReading([true, false])),
  );
  recordStructureMock.mockReset();
  recordStructureMock.mockImplementation(async () => true);
  enqueueUploadedMailMock.mockReset();
  enqueueUploadedMailMock.mockImplementation(async () => undefined);
  persistProjectionSpy.mockClear();
  enqueueDocumentProcessingRunMock.mockClear();
  indexEntityMock.mockClear();
});

afterEach(() => {
  fake.stop();
});

describe("processExtraction", () => {
  // Direct parsers do not wait for the PDF preview: extraction reads the
  // original bytes, and a failed preview must not leave the body unindexed.
  // Formats with no parser still wait, because the rendered PDF is their
  // only text layer.
  test("extracts a directly parsed file before its PDF preview exists", () => {
    expect(requiresDurableNativeExtraction(fileContent)).toBe(true);
    expect(
      requiresDurableNativeExtraction({
        ...fileContent,
        fileName: "contract.docx",
        mimeType: DOCX_MIME_TYPE,
      }),
    ).toBe(true);
    expect(
      requiresDurableNativeExtraction({
        ...fileContent,
        fileName: "notes.txt",
        mimeType: "text/plain",
      }),
    ).toBe(true);
    expect(
      requiresDurableNativeExtraction({
        ...fileContent,
        fileName: "notes.txt",
        mimeType: "text/plain; charset=utf-8",
      }),
    ).toBe(true);
    expect(
      requiresDurableNativeExtraction({
        ...fileContent,
        fileName: "sheet.xlsx",
        mimeType:
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      }),
    ).toBe(true);
    expect(
      requiresDurableNativeExtraction({
        ...fileContent,
        fileName: "photo.png",
        mimeType: "image/png",
      }),
    ).toBe(false);
    expect(
      requiresDurableNativeExtraction({
        ...fileContent,
        fileName: "photo.png",
        mimeType: "image/png",
        pdfFileId: "derived_pdf_1",
      }),
    ).toBe(true);
  });

  // The run's unique source is the original file, so the preview finishing
  // later reaches the run extracted at upload instead of starting another.
  test("keeps a parsed file's extraction source when its PDF preview arrives", () => {
    const notes = {
      ...fileContent,
      fileName: "notes.txt",
      mimeType: "text/plain",
    };

    expect(
      pickExtractionSource({ ...notes, pdfFileId: "derived_pdf_1" }),
    ).toEqual(pickExtractionSource({ ...notes, pdfFileId: null }));
    expect(pickExtractionSource(notes).fileId).toBe(fileContent.id);
  });

  test("orders the current version's fields by id, matching readEntityByIdHandler, so 'first file field' selection is deterministic", async () => {
    await processExtraction(entityId);

    expect(findFirstMock).toHaveBeenCalledWith(
      expect.objectContaining({
        with: expect.objectContaining({
          currentVersion: expect.objectContaining({
            with: expect.objectContaining({
              // The `fields` table has no createdAt/position column; `id`
              // is a Bun.randomUUIDv7() primary key (time-ordered), so
              // ordering by it is the only way to get a stable "first
              // field" across repeated reads. `readEntityByIdHandler`
              // (handlers/entities/get.ts) MUST request the exact same
              // ordering on the same relation, or `findExtractionFileField`
              // could resolve to a different "first" field there than it
              // does here.
              fields: expect.objectContaining({
                orderBy: { id: "asc" },
              }),
            }),
          }),
        }),
      }),
    );
  });

  test("commits and enqueues a durable native run before extraction", async () => {
    findFirstResult = extractionEntity;

    await processExtraction(entityId);

    expect(valuesMock).toHaveBeenCalledWith([
      expect.objectContaining({
        entityId,
        entityVersionId,
        fieldId,
        kind: "native-extraction",
        sourceFileId: fileContent.id,
      }),
    ]);
    expect(enqueueDocumentProcessingRunMock).toHaveBeenCalledWith(runId);
    expect(extractFileTextResultMock).not.toHaveBeenCalled();
    expect(requestAutomaticDocumentOcrMock).not.toHaveBeenCalled();
    expect(indexEntityMock).not.toHaveBeenCalled();
  });

  test("writes no run once a deletion has removed the organization", async () => {
    findFirstResult = extractionEntity;
    executeMock.mockResolvedValueOnce([]);

    await processExtraction(entityId);

    expect(transactionMock).toHaveBeenCalledTimes(1);
    expect(insertMock).not.toHaveBeenCalled();
    expect(enqueueDocumentProcessingRunMock).not.toHaveBeenCalled();
  });

  test("records why an encrypted or unparsed file is not read", async () => {
    const files: FieldContent[] = [
      { ...fileContent, encrypted: true },
      {
        ...fileContent,
        fileName: "photo.png",
        mimeType: "image/png",
        pdfFileId: null,
      },
    ];
    for (const content of files) {
      findFirstResult = {
        ...extractionEntity,
        currentVersion: {
          ...extractionEntity.currentVersion,
          fields: [{ content, id: fieldId, propertyId }],
        },
      };
      await processExtraction(entityId);
    }

    expect(valuesMock).not.toHaveBeenCalled();
    expect(
      recordStructureMock.mock.calls.map(([, input]) => ({
        source: input.source,
        units: input.structure.units,
        target: input.target,
      })),
    ).toEqual(
      (["encrypted", "unsupported"] as const).map((readability) => ({
        source: "none",
        units: [{ kind: "file", readability }],
        target: {
          entityId,
          entityVersionId,
          fieldId,
          organizationId,
          sourceFileId: fileContent.id,
          sourceSha256Hex: fileContent.sha256Hex,
          workspaceId,
        },
      })),
    );
    expect(indexEntityMock).toHaveBeenCalledTimes(2);
  });

  test("requeues a succeeded native run when rollback removed its projection", async () => {
    findFirstResult = extractionEntity;
    returningMock.mockImplementationOnce(async () => []);
    existingRuns = [{ id: runId, status: "succeeded" }];

    await processExtraction(entityId);

    expect(extractedContentFindFirstMock).toHaveBeenCalled();
    expect(updateSetMock).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "queued",
        finishedAt: null,
        attemptCount: 0,
        errorMessage: null,
        nextDeliveryAt: null,
      }),
    );
    expect(enqueueDocumentProcessingRunMock).toHaveBeenCalledWith(runId);
    expect(indexEntityMock).not.toHaveBeenCalled();
  });

  test("reindexes a succeeded native projection without repeating extraction", async () => {
    findFirstResult = extractionEntity;
    returningMock.mockImplementationOnce(async () => []);
    existingRuns = [{ id: runId, status: "succeeded" }];
    extractedProjection = { entityId };

    await processExtraction(entityId);

    expect(indexEntityMock).toHaveBeenCalledWith(entityId);
    expect(updateMock).not.toHaveBeenCalled();
    expect(enqueueDocumentProcessingRunMock).not.toHaveBeenCalled();
  });

  test("keeps a sandbox failure distinct from a valid empty document", async () => {
    const workerError = new ExtractionWorkerError({
      code: EXTRACTION_WORKER_ERROR_CODE.parser,
      exitCode: 1,
      message: "sandbox crashed",
      mimeType: fileContent.mimeType,
      sizeBytes: fileContent.sizeBytes,
      termination: null,
      workerErrorClass: null,
    });
    extractFileTextResultMock.mockImplementationOnce(async () =>
      Result.err(workerError),
    );
    const lifecycleSignal = new AbortController().signal;
    const key = seedSource("pdf");

    const rejection: unknown = await rejectionOf(
      executeNativeExtraction({
        fileField: fileContent,
        lifecycleSignal,
        run: {
          entityId,
          entityVersionId,
          fieldId,
          organizationId,
          sourceFileId: fileContent.id,
          sourceSha256Hex: fileContent.sha256Hex,
          workspaceId,
        },
      }),
    );

    expect(rejection).toBe(workerError);
    // The extractor is handed the object the run's file identity names, read
    // from storage rather than handed in by the test.
    expect(objectReadKeys()).toEqual([key]);
    expect(extractFileTextResultMock).toHaveBeenCalledWith(expect.anything(), {
      onPdfCheck: expect.any(Function),
      onUnreadPages: expect.any(Function),
      signal: lifecycleSignal,
      timeoutMs: LIMITS.documentProcessingExtractionTimeoutMs, // timeout: asserted call argument, not a deadline
      zipNameCodePage: "ibm852",
    });
    // The code page is the run's organization's, read on the extraction's
    // own connection.
    expect(readZipNameCodePageMock.mock.calls).toEqual([
      [extractionDatabase, organizationId],
    ]);
    const extracted = extractFileTextResultMock.mock.calls.at(0)?.[0];
    // The bytes reach the extractor as a stored file under the run's key.
    expect(extracted?.mimeType).toBe(fileContent.mimeType);
    expect(extracted instanceof ScannedFile).toBe(true);
    expect(extracted?.source.type).toBe("stored");
    expect(
      extracted === undefined
        ? null
        : new TextDecoder().decode(extracted.bytes),
    ).toBe(SOURCE_BYTES);
    // A sandbox failure is terminal: nothing is encrypted and nothing is
    // written, so no projection statement runs at all.
    expect(requestAutomaticDocumentOcrMock).not.toHaveBeenCalled();
    expect(executeMock).not.toHaveBeenCalled();
  });

  test("persists a valid empty DOCX as a terminal zero-length projection", async () => {
    const docxContent = {
      ...fileContent,
      fileName: "empty.docx",
      mimeType: DOCX_MIME_TYPE,
    } satisfies FieldContent;
    extractFileTextResultMock.mockImplementationOnce(async () =>
      Result.ok(null),
    );
    const key = seedSource("docx");

    const outcome = await executeNativeExtraction({
      fileField: docxContent,
      lifecycleSignal: new AbortController().signal,
      run: {
        entityId,
        entityVersionId,
        fieldId,
        organizationId,
        sourceFileId: docxContent.id,
        sourceSha256Hex: docxContent.sha256Hex,
        workspaceId,
      },
    });

    expect(outcome).toBe("persisted");
    expect(objectReadKeys()).toEqual([key]);
    // A document with no text still stores an encrypted empty string, not a
    // plaintext one: the column shape is the same as any other projection's.
    const projection = await persistedProjection();
    expect(projection.text).toBe("");
    expect(projection.iv.every((byte) => byte === 0)).toBe(false);
    expect(executeMock).toHaveBeenCalledTimes(4);
    expect(requestAutomaticDocumentOcrMock).not.toHaveBeenCalled();
    expect(restoreManualOcrRunAfterProjectionLossMock).not.toHaveBeenCalled();
  });

  test("streams a mailbox into the worker and never reads it whole", async () => {
    const mailbox = {
      ...fileContent,
      fileName: "spis-23-C-118-2026.mbox",
      id: "file_mbox",
      // Browsers declare a mailbox as bytes; its name says what it is.
      mimeType: "application/octet-stream",
    } satisfies FieldContent;
    const readSource = mock(async ({ mimeType }: { mimeType: string }) =>
      testScannedFile({ bytes: new ArrayBuffer(8), mimeType }),
    );

    const outcome = await executeNativeExtraction({
      fileField: mailbox,
      lifecycleSignal: new AbortController().signal,
      readSource,
      run: {
        entityId,
        entityVersionId,
        fieldId,
        organizationId,
        sourceFileId: mailbox.id,
        sourceSha256Hex: mailbox.sha256Hex,
        workspaceId,
      },
    });

    expect(outcome).toBe("persisted");
    expect(extractMailboxTextMock).toHaveBeenCalledTimes(1);
    expect(extractMailboxTextMock.mock.calls.at(0)?.[0]).toMatchObject({
      fileName: mailbox.fileName,
    });
    expect(readSource).not.toHaveBeenCalled();
    expect(extractFileTextResultMock).not.toHaveBeenCalled();
    expect((await persistedProjection()).text).toBe(MAILBOX_TEXT);
  });

  test("streams an Outlook mailbox into the worker and never reads it whole", async () => {
    const mailbox = {
      ...fileContent,
      fileName: "korespondence.pst",
      id: "file_pst",
      // Browsers declare a mailbox as bytes; its name says what it is.
      mimeType: "application/octet-stream",
    } satisfies FieldContent;
    const readSource = mock(async ({ mimeType }: { mimeType: string }) =>
      testScannedFile({ bytes: new ArrayBuffer(8), mimeType }),
    );

    const outcome = await executeNativeExtraction({
      fileField: mailbox,
      lifecycleSignal: new AbortController().signal,
      readSource,
      run: {
        entityId,
        entityVersionId,
        fieldId,
        organizationId,
        sourceFileId: mailbox.id,
        sourceSha256Hex: mailbox.sha256Hex,
        workspaceId,
      },
    });

    expect(outcome).toBe("persisted");
    expect(extractMailboxTextMock).toHaveBeenCalledTimes(1);
    expect(extractMailboxTextMock.mock.calls.at(0)?.[0]).toMatchObject({
      fileName: mailbox.fileName,
      format: PST_FILE_FORMAT,
    });
    expect(readSource).not.toHaveBeenCalled();
    expect(extractFileTextResultMock).not.toHaveBeenCalled();
    expect((await persistedProjection()).text).toBe(MAILBOX_TEXT);
  });

  test("reads native extraction input through the caller-provided storage scope", async () => {
    const readSource = mock(async ({ mimeType }: { mimeType: string }) =>
      testScannedFile({ bytes: new ArrayBuffer(8), mimeType }),
    );

    await executeNativeExtraction({
      fileField: fileContent,
      lifecycleSignal: new AbortController().signal,
      readSource,
      run: {
        entityId,
        entityVersionId,
        fieldId,
        organizationId,
        sourceFileId: fileContent.id,
        sourceSha256Hex: fileContent.sha256Hex,
        workspaceId,
      },
    });

    expect(readSource).toHaveBeenCalledWith({
      key: `${organizationId}/${workspaceId}/${fileContent.id}.pdf`,
      mimeType: fileContent.mimeType,
      scope: { organizationId, workspaceId },
      signal: expect.any(AbortSignal),
    });
    // The provided scope replaces the default reader outright: the store sees
    // no request at all.
    expect(fake.requests).toEqual([]);
  });

  test("bounds native reads of generated PDF derivatives", async () => {
    const imageWithDerivative = {
      ...fileContent,
      fileName: "scan.png",
      mimeType: "image/png",
      pdfFileId: "derived_pdf_1",
    } satisfies FieldContent;
    const readSource = mock(
      async ({ mimeType }: { mimeType: string; maxBytes?: number }) =>
        testScannedFile({ bytes: new ArrayBuffer(8), mimeType }),
    );

    await executeNativeExtraction({
      fileField: imageWithDerivative,
      lifecycleSignal: new AbortController().signal,
      readSource,
      run: {
        entityId,
        entityVersionId,
        fieldId,
        organizationId,
        sourceFileId: fileContent.id,
        sourceSha256Hex: fileContent.sha256Hex,
        workspaceId,
      },
    });

    expect(readSource).toHaveBeenCalledWith({
      key: `${organizationId}/${workspaceId}/derived_pdf_1.pdf`,
      mimeType: PDF_MIME_TYPE,
      scope: { organizationId, workspaceId },
      signal: expect.any(AbortSignal),
      maxBytes: LIMITS.fileDerivativePdfMaxBytes,
    });
  });

  test("propagates lifecycle cancellation to the caller-provided storage reader", async () => {
    const controller = new AbortController();
    const started = Promise.withResolvers<undefined>();
    const observedSignals: AbortSignal[] = [];
    const readSource = mock(async ({ signal }: { signal: AbortSignal }) => {
      observedSignals.push(signal);
      started.resolve(undefined);
      await new Promise<void>((_resolve, reject) => {
        signal.addEventListener(
          "abort",
          () => reject(new Error("Storage read aborted")),
          {
            once: true,
          },
        );
      });
      return testScannedFile({
        bytes: new ArrayBuffer(0),
        mimeType: fileContent.mimeType,
      });
    });

    const extraction = executeNativeExtraction({
      fileField: fileContent,
      lifecycleSignal: controller.signal,
      readSource,
      run: {
        entityId,
        entityVersionId,
        fieldId,
        organizationId,
        sourceFileId: fileContent.id,
        sourceSha256Hex: fileContent.sha256Hex,
        workspaceId,
      },
    });
    await started.promise;
    controller.abort("test cancellation");
    const rejection = await Promise.allSettled([extraction]).then(
      ([settlement]): unknown =>
        settlement.status === "fulfilled" ? null : settlement.reason,
    );

    expect(observedSignals).toHaveLength(1);
    expect(observedSignals.at(0)?.aborted).toBe(true);
    expect(rejection).not.toBeNull();
    expect(fake.requests).toEqual([]);
    // A cancelled read never reaches encryption or the projection write.
    expect(executeMock).not.toHaveBeenCalled();
  });

  test("restores manual OCR after native PDF extraction without automatic eligibility", async () => {
    const key = seedSource("pdf");

    const outcome = await executeNativeExtraction({
      fileField: fileContent,
      lifecycleSignal: new AbortController().signal,
      run: {
        entityId,
        entityVersionId,
        fieldId,
        organizationId,
        sourceFileId: fileContent.id,
        sourceSha256Hex: fileContent.sha256Hex,
        workspaceId,
      },
    });

    expect(outcome).toBe("persisted");
    expect(objectReadKeys()).toEqual([key]);
    // The extracted text reaches the projection as ciphertext only a reader
    // holding the organization's key can turn back into the document: the
    // stored bytes are not the text, and the IV is not the plaintext envelope.
    const projection = await persistedProjection();
    expect(projection.text).toBe("native text");
    expect(projection.ciphertext.toString("utf-8")).not.toBe("native text");
    expect(projection.iv.every((byte) => byte === 0)).toBe(false);
    expect(restoreManualOcrRunAfterProjectionLossMock).toHaveBeenCalledWith(
      expect.objectContaining({
        entityId,
        fieldId,
        sourceFileId: fileContent.id,
      }),
    );
    expect(requestAutomaticDocumentOcrMock).not.toHaveBeenCalled();
  });

  test("requests OCR for a textless extension-resolved PDF", async () => {
    const extensionResolvedPdf = {
      ...fileContent,
      fileName: "scan.pdf",
      mimeType: "application/octet-stream",
    } satisfies FieldContent;
    extractFileTextResultMock.mockImplementationOnce(async () =>
      Result.ok(null),
    );
    // Stored under the declared generic type; only the extraction type is
    // resolved from the filename.
    const key = seedSource("bin");

    const outcome = await executeNativeExtraction({
      fileField: extensionResolvedPdf,
      lifecycleSignal: new AbortController().signal,
      run: {
        entityId,
        entityVersionId,
        fieldId,
        organizationId,
        sourceFileId: extensionResolvedPdf.id,
        sourceSha256Hex: extensionResolvedPdf.sha256Hex,
        workspaceId,
      },
    });

    expect(outcome).toBe("persisted");
    expect(objectReadKeys()).toEqual([key]);
    expect(restoreManualOcrRunAfterProjectionLossMock).toHaveBeenCalled();
    expect(requestAutomaticDocumentOcrMock).toHaveBeenCalledWith(
      expect.objectContaining({
        entityId,
        fieldId,
        sourceFileId: extensionResolvedPdf.id,
      }),
    );
  });

  test("serializes native persistence and fences a current manual OCR selection", async () => {
    const sourceVersionId = toSafeId<"entityVersion">(
      "019864b8-48d0-7f37-94d5-948e3bcf3f45",
    );
    const sourceFieldId = toSafeId<"field">(
      "019864b8-48d0-7f37-94d5-948e3bcf3f46",
    );
    const sourceFileId = "019864b8-48d0-7f37-94d5-948e3bcf3f44";
    const sourceSha256Hex = "a".repeat(64);

    const persisted = await persistNativeExtractionProjection({
      charCount: 14,
      unreadPages: null,
      ciphertext: Buffer.from("ciphertext"),
      entityId: toSafeId<"entity">("entity_1"),
      entityVersionId: sourceVersionId,
      fieldId: sourceFieldId,
      iv: Buffer.from("iv"),
      organizationId: toSafeId<"organization">("org_1"),
      sourceFileId,
      sourceSha256Hex,
      workspaceId: toSafeId<"workspace">("workspace_1"),
    });

    expect(persisted).toBe("persisted");
    const lockQuery = executeMock.mock.calls.at(2)?.[0];
    const writeQuery = executeMock.mock.calls.at(3)?.[0];
    expect(lockQuery).toBeDefined();
    expect(writeQuery).toBeDefined();
    if (!(lockQuery && writeQuery)) {
      return;
    }
    const compiledLock = new PgDialect().sqlToQuery(lockQuery);
    expect(compiledLock.sql).toContain("e.current_version_id =");
    expect(compiledLock.sql).toContain("f.entity_version_id =");
    expect(compiledLock.sql).toContain("f.content->>'id' =");
    expect(compiledLock.sql).toContain("f.content->>'sha256Hex' =");
    expect(compiledLock.sql).toContain("FOR UPDATE OF e");
    const compiledWrite = new PgDialect().sqlToQuery(writeQuery);
    expect(compiledWrite.sql).toContain(
      "WITH manual_projection_ownership AS MATERIALIZED",
    );
    expect(compiledWrite.sql).toContain("manual_run.entity_version_id =");
    expect(compiledWrite.sql).toContain(
      "manual_run.status IN ('queued', 'running')",
    );
    expect(compiledWrite.sql).toContain(
      "selected_projection.source_entity_version_id = manual_run.entity_version_id",
    );
    expect(compiledWrite.sql).toContain(
      "selected_projection.source_field_id = manual_run.field_id",
    );
    expect(compiledWrite.sql).toContain(
      "selected_projection.source_file_id = manual_run.source_file_id",
    );
    expect(compiledWrite.sql).toContain(
      "selected_projection.source_sha256_hex = manual_run.source_sha256_hex",
    );
    expect(compiledWrite.sql).toContain("manual_run.status = 'succeeded'");
    expect(compiledWrite.sql).toContain(
      "manual_run.error_code = 'search_index_failed'",
    );
    expect(
      compiledWrite.sql.match(/manual_projection_ownership/gu),
    ).toHaveLength(3);
    expect(compiledWrite.params).toContain(sourceVersionId);
    expect(compiledWrite.params).toContain(sourceFieldId);
    expect(compiledWrite.params).toContain(sourceFileId);
    expect(compiledWrite.params).toContain(sourceSha256Hex);
  });

  test("does not overwrite a newer projection after its source is replaced", async () => {
    executeMock.mockResolvedValueOnce([{ id: organizationId, entityId }]);
    executeMock.mockResolvedValueOnce([{ id: workspaceId, entityId }]);
    executeMock.mockResolvedValueOnce([]);

    const persisted = await persistNativeExtractionProjection({
      charCount: 14,
      unreadPages: null,
      ciphertext: Buffer.from("stale ciphertext"),
      entityId: toSafeId<"entity">("entity_1"),
      entityVersionId: toSafeId<"entityVersion">(
        "019864b8-48d0-7f37-94d5-948e3bcf3f45",
      ),
      fieldId: toSafeId<"field">("019864b8-48d0-7f37-94d5-948e3bcf3f46"),
      iv: Buffer.from("stale iv"),
      organizationId: toSafeId<"organization">("org_1"),
      sourceFileId: "019864b8-48d0-7f37-94d5-948e3bcf3f44",
      sourceSha256Hex: "a".repeat(64),
      workspaceId: toSafeId<"workspace">("workspace_1"),
    });

    expect(persisted).toBe("source_cancelled");
    expect(executeMock).toHaveBeenCalledTimes(3);
  });

  test("reports that the ownership-fenced native projection was not persisted", async () => {
    executeMock
      .mockResolvedValueOnce([{ id: organizationId, entityId }])
      .mockResolvedValueOnce([{ id: workspaceId, entityId }])
      .mockResolvedValueOnce([{ id: entityId, entityId }])
      .mockResolvedValueOnce([]);

    const persisted = await persistNativeExtractionProjection({
      charCount: 14,
      unreadPages: null,
      ciphertext: Buffer.from("native ciphertext"),
      entityId: toSafeId<"entity">("entity_1"),
      entityVersionId: toSafeId<"entityVersion">(
        "019864b8-48d0-7f37-94d5-948e3bcf3f45",
      ),
      fieldId: toSafeId<"field">("019864b8-48d0-7f37-94d5-948e3bcf3f46"),
      iv: Buffer.from("native iv"),
      organizationId: toSafeId<"organization">("org_1"),
      sourceFileId: "019864b8-48d0-7f37-94d5-948e3bcf3f44",
      sourceSha256Hex: "a".repeat(64),
      workspaceId: toSafeId<"workspace">("workspace_1"),
    });

    expect(persisted).toBe("preserved");
    expect(executeMock).toHaveBeenCalledTimes(4);
  });

  test("surfaces preserved manual OCR ownership and skips automatic fallback", async () => {
    executeMock
      .mockResolvedValueOnce([{ id: organizationId, entityId }])
      .mockResolvedValueOnce([{ id: workspaceId, entityId }])
      .mockResolvedValueOnce([{ id: entityId, entityId }])
      .mockResolvedValueOnce([]);
    extractFileTextResultMock.mockImplementationOnce(async () =>
      Result.ok(null),
    );
    seedSource("pdf");

    const outcome = await executeNativeExtraction({
      fileField: fileContent,
      lifecycleSignal: new AbortController().signal,
      run: {
        entityId,
        entityVersionId,
        fieldId,
        organizationId,
        sourceFileId: fileContent.id,
        sourceSha256Hex: fileContent.sha256Hex,
        workspaceId,
      },
    });

    expect(outcome).toBe("preserved");
    expect(restoreManualOcrRunAfterProjectionLossMock).toHaveBeenCalledWith(
      expect.objectContaining({
        entityId,
        fieldId,
        sourceFileId: fileContent.id,
      }),
    );
    expect(requestAutomaticDocumentOcrMock).not.toHaveBeenCalled();
  });
});

describe("the extraction's database", () => {
  const run = {
    entityId,
    entityVersionId,
    fieldId,
    organizationId,
    sourceFileId: fileContent.id,
    sourceSha256Hex: fileContent.sha256Hex,
    workspaceId,
  };

  // A textless PDF reaches every write the worker owns: the projection, the
  // manual-OCR restore, and the automatic OCR request.
  test("reaches the projection and both OCR collaborators", async () => {
    extractFileTextResultMock.mockImplementationOnce(async () =>
      Result.ok(null),
    );
    seedSource("pdf");

    const outcome = await executeNativeExtraction({
      fileField: fileContent,
      lifecycleSignal: new AbortController().signal,
      run,
    });

    expect(outcome).toBe("persisted");
    expect(persistProjectionSpy.mock.calls.map(([, handed]) => handed)).toEqual(
      [extractionDatabase],
    );
    expect(transactionMock).toHaveBeenCalledTimes(1);
    expect(
      restoreManualOcrRunAfterProjectionLossMock.mock.calls.map(
        ([input]) => input.db,
      ),
    ).toEqual([extractionDatabase]);
    expect(
      requestAutomaticDocumentOcrMock.mock.calls.map(([input]) => input.db),
    ).toEqual([extractionDatabase]);
    // A textless PDF has nothing to compare.
    expect(recordSignatureMock).not.toHaveBeenCalled();
  });

  test("hands the extracted text to the signature recorder on the same connection", async () => {
    seedSource("pdf");

    const outcome = await executeNativeExtraction({
      fileField: fileContent,
      lifecycleSignal: new AbortController().signal,
      run,
    });

    expect(outcome).toBe("persisted");
    expect(recordSignatureMock.mock.calls).toEqual([
      [
        extractionDatabase,
        {
          entityId,
          entityVersionId,
          organizationId,
          workspaceId,
          text: "native text",
        },
      ],
    ]);
  });

  test("hands what the PDF check found to its recorder on the same connection", async () => {
    seedSource("pdf");
    extractFileTextResultMock.mockImplementationOnce(
      async (_file, { onPdfCheck }) => {
        onPdfCheck?.({ status: "refused", reason: "too_complex" });
        return await Promise.resolve(Result.ok("native text"));
      },
    );

    const outcome = await executeNativeExtraction({
      fileField: fileContent,
      lifecycleSignal: new AbortController().signal,
      run,
    });

    expect(outcome).toBe("persisted");
    expect(recordPdfCheckMock.mock.calls).toEqual([
      [
        extractionDatabase,
        {
          check: { status: "refused", reason: "too_complex" },
          entityId,
          entityVersionId,
          organizationId,
          sourceSha256Hex: run.sourceSha256Hex,
          workspaceId,
        },
      ],
    ]);
  });

  test("records the file's structure from the worker reading and the text", async () => {
    seedSource("pdf");

    const outcome = await executeNativeExtraction({
      fileField: fileContent,
      lifecycleSignal: new AbortController().signal,
      run,
    });

    expect(outcome).toBe("persisted");
    expect(
      readStructureMock.mock.calls.map(([input]) => input.mimeType),
    ).toEqual([PDF_MIME_TYPE]);
    expect(recordStructureMock.mock.calls).toEqual([
      [
        extractionDatabase,
        {
          source: "native",
          structure: {
            ...pagesReading([true, false]),
            format: PDF_MIME_TYPE,
            textCharCount: "native text".length,
            textTruncated: false,
          },
          target: run,
        },
      ],
    ]);
  });

  test("falls back to the text's structure when the worker cannot read it", async () => {
    readStructureMock.mockImplementationOnce(async () =>
      Result.err(
        new ExtractionWorkerError({
          code: EXTRACTION_WORKER_ERROR_CODE.parser,
          exitCode: 1,
          message: "unreadable structure",
          mimeType: PDF_MIME_TYPE,
          sizeBytes: fileContent.sizeBytes,
          termination: null,
          workerErrorClass: null,
        }),
      ),
    );
    seedSource("pdf");

    await executeNativeExtraction({
      fileField: fileContent,
      lifecycleSignal: new AbortController().signal,
      run,
    });

    expect(
      recordStructureMock.mock.calls.map(([, input]) => input.structure.units),
    ).toEqual([[{ kind: "file", readability: "text" }]]);
  });

  test("fails the attempt when the structure worker was killed from outside", async () => {
    const killed = new ExtractionWorkerError({
      code: EXTRACTION_WORKER_ERROR_CODE.external,
      exitCode: null,
      message: "killed",
      mimeType: PDF_MIME_TYPE,
      sizeBytes: fileContent.sizeBytes,
      termination: { reason: "external", signalCode: "SIGKILL" },
      workerErrorClass: null,
    });
    readStructureMock.mockImplementationOnce(async () => Result.err(killed));
    seedSource("pdf");

    expect(
      await rejectionOf(
        executeNativeExtraction({
          fileField: fileContent,
          lifecycleSignal: new AbortController().signal,
          run,
        }),
      ),
    ).toBe(killed);
    expect(recordStructureMock).not.toHaveBeenCalled();
  });

  test("stamps a DOCX-declared language on the same connection", async () => {
    const zip = new ZipArchive();
    zip.set(
      "word/document.xml",
      `<w:document xmlns:w="${WORD_NAMESPACE}"><w:body><w:p><w:r><w:t>Text</w:t></w:r></w:p></w:body></w:document>`,
    );
    zip.set(
      "word/styles.xml",
      `<w:styles xmlns:w="${WORD_NAMESPACE}"><w:docDefaults><w:rPrDefault><w:rPr><w:lang w:val="cs-CZ"/></w:rPr></w:rPrDefault></w:docDefaults></w:styles>`,
    );
    fake.put(
      envBase.S3_BUCKET,
      sourceKey("docx"),
      new Uint8Array((await zip.generate({ compression: "store" })).buffer),
      DOCX_MIME_TYPE,
    );
    const docxContent = {
      ...fileContent,
      fileName: "memo.docx",
      mimeType: DOCX_MIME_TYPE,
    } satisfies FieldContent;

    const outcome = await executeNativeExtraction({
      fileField: docxContent,
      lifecycleSignal: new AbortController().signal,
      run,
    });

    expect(outcome).toBe("persisted");
    expect(recordLanguageMock.mock.calls).toEqual([
      [
        extractionDatabase,
        { entityId, entityVersionId, workspaceId, language: "CS" },
      ],
    ]);
    // A DOCX needs no OCR, so the language stamp is its only other write.
    expect(restoreManualOcrRunAfterProjectionLossMock).not.toHaveBeenCalled();
    expect(requestAutomaticDocumentOcrMock).not.toHaveBeenCalled();
  });

  test("stops at a cancelled source before any other collaborator runs", async () => {
    executeMock.mockResolvedValueOnce([]);
    seedSource("pdf");

    const outcome = await executeNativeExtraction({
      fileField: fileContent,
      lifecycleSignal: new AbortController().signal,
      run,
    });

    expect(outcome).toBe("source_cancelled");
    expect(persistProjectionSpy).toHaveBeenCalledTimes(1);
    expect(recordLanguageMock).not.toHaveBeenCalled();
    expect(recordSignatureMock).not.toHaveBeenCalled();
    expect(enqueueUploadedMailMock).not.toHaveBeenCalled();
    expect(restoreManualOcrRunAfterProjectionLossMock).not.toHaveBeenCalled();
    expect(requestAutomaticDocumentOcrMock).not.toHaveBeenCalled();
  });

  test.each([
    ["pdf", PDF_MIME_TYPE],
    ["eml", EML_MIME_TYPE],
    ["msg", MSG_MIME_TYPE],
    ["zfo", DATA_BOX_MESSAGE_MIME_TYPE],
  ])(
    "hands every projected %s generation to correspondence reconciliation",
    async (extension, mimeType) => {
      seedSource(extension);
      const outcome = await executeNativeExtraction({
        fileField: {
          ...fileContent,
          fileName: `letter.${extension}`,
          mimeType,
        },
        lifecycleSignal: new AbortController().signal,
        run,
      });
      expect(outcome).toBe("persisted");
      expect(enqueueUploadedMailMock.mock.calls).toEqual([
        [
          {
            file: {
              sourceFileId: fileContent.id,
              storageMimeType: mimeType,
              mimeType,
            },
            scope: { organizationId, workspaceId, entityId },
          },
        ],
      ]);
    },
  );

  test("a PDF derivative reconciles the original current file generation", async () => {
    seedSource("pdf");
    const originalFileId = "original-image";
    const outcome = await executeNativeExtraction({
      fileField: {
        ...fileContent,
        id: originalFileId,
        fileName: "scan.png",
        mimeType: "image/png",
        pdfFileId: fileContent.id,
      },
      lifecycleSignal: new AbortController().signal,
      run: { ...run, sourceFileId: originalFileId },
    });
    expect(outcome).toBe("persisted");
    expect(enqueueUploadedMailMock.mock.calls.at(0)?.[0].file).toEqual({
      sourceFileId: originalFileId,
      storageMimeType: PDF_MIME_TYPE,
      mimeType: PDF_MIME_TYPE,
    });
  });

  test("a failed hand-off leaves the document indexed", async () => {
    seedSource("eml");
    enqueueUploadedMailMock.mockImplementationOnce(async () => {
      throw new Error("queue unavailable");
    });

    const outcome = await executeNativeExtraction({
      fileField: {
        ...fileContent,
        fileName: "letter.eml",
        mimeType: EML_MIME_TYPE,
      },
      lifecycleSignal: new AbortController().signal,
      run,
    });

    expect(outcome).toBe("persisted");
    expect(enqueueUploadedMailMock).toHaveBeenCalledTimes(1);
  });
});

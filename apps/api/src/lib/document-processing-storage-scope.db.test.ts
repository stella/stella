import { panic, Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { eq } from "drizzle-orm";

import { MBOX_FILE_FORMAT } from "@stll/api-contract/legal-file-formats";
import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { PdfFixture } from "@stll/pdf-engine/test-fixture";
import { rejectionOf } from "@stll/property-testing/rejection";
import { sha256Hex } from "@stll/sha256/bun";
import { createTestClock } from "@stll/test-kit";
import { createTestState } from "@stll/test-state";

import { organization } from "@/api/db/auth-schema";
import type { rootDb } from "@/api/db/root";
import {
  documentProcessingRuns,
  entities,
  entityVersions,
  extractedContent,
  fields,
  organizationFileObjects,
  organizationSettings,
  properties,
  workspaces,
} from "@/api/db/schema";
import type { FieldContent } from "@/api/db/schema-validators";
import { envBase } from "@/api/env-base";
import { envDocumentProcessingWorker } from "@/api/env-document-processing-worker";
import { createSafeId } from "@/api/lib/branded-types";
import { decryptContent } from "@/api/lib/content-encryption";
import {
  DOCUMENT_NATIVE_EXTRACTION_PROCESSOR_VERSION,
  DOCUMENT_OCR_PROCESSOR_VERSION,
  DOCUMENT_SOURCE_FAILURE_CODE,
} from "@/api/lib/document-processing-contract";
import { assembleDocumentOcrResult } from "@/api/lib/document-processing-ocr-result";
import { processDocumentProcessingRun } from "@/api/lib/document-processing-queue";
import { SEARCHABLE_PDF_FAILURE_CODE } from "@/api/lib/document-processing-queue-policy";
import {
  DOCUMENT_STRUCTURE_VERSION,
  fileReading,
} from "@/api/lib/document-understanding/layers";
import { recordDocumentStructure } from "@/api/lib/document-understanding/record-structure";
import { executeStructureRun } from "@/api/lib/document-understanding/structure-run";
import {
  EXTRACTION_WORKER_ERROR_CODE,
  ExtractionWorkerError,
} from "@/api/lib/errors/tagged-errors";
import {
  createFileKey,
  createOcrSearchablePdfKey,
  type FileKey,
} from "@/api/lib/file-key";
import { readTenantStoredFile } from "@/api/lib/file-scan/stored-file";
import { readTenantMailboxText } from "@/api/lib/files/mailbox-stream-text";
import {
  reserveOrganizationFileBytes,
  writeTenantOrganizationFile,
} from "@/api/lib/files/organization-file-usage";
import { LIMITS } from "@/api/lib/limits";
import { recognizePdfTextLocally } from "@/api/lib/ocr-local/recognize-local";
import { setScopedS3ClientFactoryForTesting } from "@/api/lib/s3-presign";
import {
  EXECUTE_NATIVE_EXTRACTION_DEPENDENCIES,
  executeNativeExtraction,
  type ExecuteNativeExtractionDependencies,
} from "@/api/lib/search/process-extraction";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { installRecordingLogger } from "@/api/tests/helpers/recording-telemetry";
import type { RecordingLogger } from "@/api/tests/helpers/recording-telemetry";
import { startScopedOnlyS3 } from "@/api/tests/helpers/scoped-s3";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const MAILBOX_TEXT = [
  "From podatelna@kancelar.example Mon Nov 23 09:00:00 2026",
  "From: Podatelna <podatelna@kancelar.example>",
  "To: Spis <spis@kancelar.example>",
  "Subject: Predzalobni vyzva",
  "Date: Mon, 23 Nov 2026 09:00:00 +0100",
  "",
  "Vyzva k uhrade dluzne castky.",
  "",
].join("\n");

const NATIVE_TEXT = "Smlouva o nájmu bytu";

const SOURCES = {
  original: {
    kind: "native-extraction",
    fileName: "Kupní smlouva.pdf",
    mimeType: PDF_MIME_TYPE,
    readsPreview: false,
  },
  preview: {
    kind: "native-extraction",
    fileName: "Předávací protokol.png",
    mimeType: "image/png",
    readsPreview: true,
  },
  mailbox: {
    kind: "native-extraction",
    fileName: "Korespondence.mbox",
    mimeType: MBOX_FILE_FORMAT.mimeType,
    readsPreview: false,
  },
  structure: {
    kind: "structure",
    fileName: "Kupní smlouva.pdf",
    mimeType: PDF_MIME_TYPE,
    readsPreview: false,
  },
  ocr: {
    kind: "ocr",
    fileName: "Kupní smlouva.pdf",
    mimeType: PDF_MIME_TYPE,
    readsPreview: false,
  },
} as const;
type SourceName = keyof typeof SOURCES;
const SOURCE_NAMES = [
  "original",
  "preview",
  "mailbox",
  "structure",
  "ocr",
] as const satisfies readonly SourceName[];

/**
 * How a run whose file was read ends here: recognition has no models, and the
 * search index needs a driver PGlite does not match. Both come after every
 * storage read, and neither is a storage failure.
 */
const STAGE_AFTER_STORAGE = {
  "native-extraction": "search_index_failed",
  ocr: "request_failed",
  structure: null,
} as const;

const PROCESSOR_VERSION = {
  "native-extraction": DOCUMENT_NATIVE_EXTRACTION_PROCESSOR_VERSION,
  ocr: DOCUMENT_OCR_PROCESSOR_VERSION,
  structure: DOCUMENT_STRUCTURE_VERSION,
} as const;

let db: TestDatabase;
let database: typeof rootDb;
let store: ReturnType<typeof startScopedOnlyS3>;
let logs: RecordingLogger;
const organizationId = mintAuthProviderId<"organization">();
let fileSequence = 0;
const workerConfig = createTestState({
  file: import.meta.path,
  config: envDocumentProcessingWorker,
});

const seedWorkspace = async (name: string) => {
  const workspaceId = createSafeId<"workspace">();
  const propertyId = createSafeId<"property">();
  await db.insert(workspaces).values({
    id: workspaceId,
    organizationId,
    name,
    reference: workspaceId.slice(0, 13),
  });
  await db.insert(properties).values({
    id: propertyId,
    workspaceId,
    name: "File",
    content: { type: "file", version: 1 },
    tool: { type: "manual-input", version: 1 },
    status: "fresh",
    system: true,
    kinds: ["document"],
  });
  return { propertyId, workspaceId };
};

/** A queued run of one kind of read, and the key it has to read. */
const seedRun = async (name: SourceName) => {
  const source = SOURCES[name];
  const { propertyId, workspaceId } = await seedWorkspace("Nájem Karlín");
  const entityId = createSafeId<"entity">();
  const entityVersionId = createSafeId<"entityVersion">();
  const fieldId = createSafeId<"field">();
  const runId = createSafeId<"documentProcessingRun">();
  const pdfFileId = source.readsPreview ? Bun.randomUUIDv7() : null;
  const content: Extract<FieldContent, { type: "file" }> = {
    type: "file",
    version: 1,
    id: Bun.randomUUIDv7(),
    sha256Hex: (++fileSequence).toString(16).padStart(64, "b"),
    fileName: source.fileName,
    mimeType: source.mimeType,
    sizeBytes: 4096,
    encrypted: false,
    pdfFileId,
  };
  await db.insert(entities).values({
    id: entityId,
    workspaceId,
    kind: "document",
    name: source.fileName,
  });
  await db.insert(entityVersions).values({
    id: entityVersionId,
    entityId,
    workspaceId,
    versionNumber: 1,
  });
  await db
    .update(entities)
    .set({ currentVersionId: entityVersionId })
    .where(eq(entities.id, entityId));
  await db
    .insert(fields)
    .values({ id: fieldId, workspaceId, entityVersionId, propertyId, content });
  await db.insert(documentProcessingRuns).values({
    id: runId,
    organizationId,
    workspaceId,
    entityId,
    entityVersionId,
    fieldId,
    kind: source.kind,
    processorVersion: PROCESSOR_VERSION[source.kind],
    requestSource: "upload",
    sourceFileId: content.id,
    sourceSha256Hex: content.sha256Hex,
  });
  return {
    key: createFileKey({
      organizationId,
      workspaceId,
      fileId: pdfFileId ?? content.id,
      mimeType: pdfFileId === null ? source.mimeType : PDF_MIME_TYPE,
    }),
    runId,
    workspaceId,
  };
};

const storedRun = async (runId: Awaited<ReturnType<typeof seedRun>>["runId"]) =>
  (
    await db
      .select()
      .from(documentProcessingRuns)
      .where(eq(documentProcessingRuns.id, runId))
  ).at(0) ?? panic("The run disappeared");

const usageDb = () =>
  asTestRaw<NonNullable<Parameters<typeof reserveOrganizationFileBytes>[1]>>(
    db,
  );

type ReadText = ExecuteNativeExtractionDependencies["extractText"];

type RecognizePdfText = NonNullable<
  Parameters<typeof processDocumentProcessingRun>[3]
>["recognizePdfText"];

type ProcessOptions = {
  extractText?: ReadText;
  recognizePdfText?: RecognizePdfText;
  /** Ask the run's readers for this key in place of the run's own. */
  redirectTo?: FileKey;
};

/**
 * Exercise the queue's storage reads and projection writes. Replace the
 * text parser and the hand-offs to other queues.
 */
const processRun = async (
  runId: Awaited<ReturnType<typeof seedRun>>["runId"],
  {
    extractText = async () => Result.ok(NATIVE_TEXT),
    recognizePdfText = recognizePdfTextLocally,
    redirectTo,
  }: ProcessOptions = {},
) => {
  await processDocumentProcessingRun(
    database,
    runId,
    new AbortController().signal,
    {
      recognizePdfText,
      writeMeteredDerivative: async (input) =>
        await writeTenantOrganizationFile({ ...input, db: usageDb() }),
      executeNativeExtraction: async (input) =>
        await executeNativeExtraction({
          ...input,
          ...(redirectTo === undefined
            ? {}
            : {
                readSource: async (read) =>
                  await readTenantStoredFile({ ...read, key: redirectTo }),
              }),
          dependencies: {
            ...EXECUTE_NATIVE_EXTRACTION_DEPENDENCIES,
            enqueueUploadedMail: async () => undefined,
            extractText,
            ...(redirectTo === undefined
              ? {}
              : {
                  extractMailboxText: async (read) =>
                    await readTenantMailboxText({ ...read, key: redirectTo }),
                }),
            requestAutomaticOcr: async () => undefined,
          },
        }),
      ...(redirectTo === undefined
        ? {}
        : {
            executeStructureRun: async (input) =>
              await executeStructureRun({
                ...input,
                dependencies: {
                  readSource: async (read) =>
                    await readTenantStoredFile({ ...read, key: redirectTo }),
                  readStructure: async () => Result.ok(fileReading("text")),
                  recordStructure: recordDocumentStructure,
                },
              }),
          }),
    },
  );
};

const terminalFailures = (runId: string) =>
  logs
    .at("ERROR")
    .filter(
      ({ attributes, message }) =>
        message === "document_processing.run_failed" &&
        attributes?.["runId"] === runId,
    );

const parserError = (
  code: (typeof EXTRACTION_WORKER_ERROR_CODE)["parser" | "unobserved"],
) =>
  new ExtractionWorkerError({
    code,
    message: "The worker could not read the document",
    exitCode: code === EXTRACTION_WORKER_ERROR_CODE.parser ? 1 : null,
    mimeType: PDF_MIME_TYPE,
    sizeBytes: 4096,
    termination: null,
    workerErrorClass: null,
  });

workerConfig.beforeAll(async () => {
  db = await getTestDb();
  database = asTestRaw<typeof rootDb>(db);
  await db.insert(organization).values({
    id: organizationId,
    name: "Advokátní kancelář Doležal Šimek",
    slug: organizationId,
    createdAt: new Date("2026-11-01T00:00:00Z"),
  });
  await db
    .insert(organizationSettings)
    .values({ organizationId, documentProcessingMode: "searchable-text" });
});

beforeEach(() => {
  store = startScopedOnlyS3();
  logs = installRecordingLogger();
  // An empty directory: the run reads its source, and recognition then fails.
  workerConfig.setConfig("DOCUMENT_OCR_MODEL_DIR", import.meta.dir);
});

afterEach(() => {
  logs.restore();
  store.stop();
});

afterAll(async () => {
  await deleteOrganizationsForTest(db, [organizationId]);
  await releaseTestDb();
});

describe("document processing storage scope", () => {
  test.each(SOURCE_NAMES)(
    "the %s read goes only through the run's own workspace session",
    async (name) => {
      const { key, runId } = await seedRun(name);
      store.put(envBase.S3_BUCKET, key, MAILBOX_TEXT);

      await Result.tryPromise(async () => await processRun(runId));

      expect(store.requests.map(({ key: read }) => read)).toContain(key);
      expect(store.ownerRequests()).toEqual([]);
      const run = await storedRun(runId);
      expect(run.errorCode).toBe(STAGE_AFTER_STORAGE[SOURCES[name].kind]);
      if (name === "original" || name === "preview") {
        const [saved] = await db
          .select()
          .from(extractedContent)
          .where(eq(extractedContent.entityId, run.entityId));
        if (!saved) {
          panic("Missing native projection after source read");
        }
        expect(saved).toMatchObject({
          organizationId,
          workspaceId: run.workspaceId,
          sourceEntityVersionId: run.entityVersionId,
          sourceFieldId: run.fieldId,
          sourceFileId: run.sourceFileId,
          sourceSha256Hex: run.sourceSha256Hex,
        });
        expect(
          await decryptContent(organizationId, saved.ciphertext, saved.iv),
        ).toBe(NATIVE_TEXT);
      }
    },
  );

  test.each(SOURCE_NAMES)(
    "a %s the store refuses or lacks ends its run at once, reported once",
    async (name) => {
      const { key, runId } = await seedRun(name);

      await rejectionOf(processRun(runId));

      expect(store.requests.map(({ key: read }) => read)).toContain(key);
      expect(store.ownerRequests()).toEqual([]);
      expect(await storedRun(runId)).toMatchObject({
        attemptCount: 1,
        errorCode: DOCUMENT_SOURCE_FAILURE_CODE.accessDeniedOrFileMissing,
        nextAttemptAt: null,
        status: "failed",
      });
      expect(terminalFailures(runId)).toHaveLength(1);

      // Nothing is left to claim: a second delivery reads and reports nothing.
      const reads = store.requests.length;
      await processRun(runId);
      expect(store.requests).toHaveLength(reads);
      expect(terminalFailures(runId)).toHaveLength(1);
    },
  );

  test.each(SOURCE_NAMES)(
    "a %s whose session is refused ends its run at once, reported once",
    async (name) => {
      const { runId } = await seedRun(name);
      setScopedS3ClientFactoryForTesting(
        async () =>
          await Promise.reject(
            Object.assign(new Error("Not authorized to assume the role"), {
              name: "AccessDenied",
              $metadata: { httpStatusCode: 403 },
            }),
          ),
      );

      await rejectionOf(processRun(runId));

      expect(store.requests).toEqual([]);
      expect(await storedRun(runId)).toMatchObject({
        attemptCount: 1,
        errorCode: DOCUMENT_SOURCE_FAILURE_CODE.accessDenied,
        nextAttemptAt: null,
        status: "failed",
      });
      expect(terminalFailures(runId)).toHaveLength(1);
    },
  );

  test.each(
    SOURCE_NAMES.flatMap((name) => [
      { code: "InternalError", name, status: 500 },
      { code: "ExpiredToken", name, status: 403 },
      { code: "TokenRefreshRequired", name, status: 403 },
    ]),
  )(
    "a $name read that keeps failing with $code is attempted again",
    async ({ code, name, status }) => {
      const { key, runId } = await seedRun(name);
      store.put(envBase.S3_BUCKET, key, MAILBOX_TEXT);
      store.failNext({
        method: "GET",
        code,
        status,
        key,
        times: 10,
      });

      await rejectionOf(processRun(runId));

      const run = await storedRun(runId);
      expect(run.status).toBe("failed");
      expect(run.nextAttemptAt).not.toBeNull();
      expect(terminalFailures(runId)).toEqual([]);
    },
  );

  test("a refused parse is final, a worker that never reported is not", async () => {
    const refused = await seedRun("original");
    const unobserved = await seedRun("original");
    for (const { key } of [refused, unobserved]) {
      store.put(envBase.S3_BUCKET, key, "%PDF-1.7");
    }

    await rejectionOf(
      processRun(refused.runId, {
        extractText: async () =>
          Result.err(parserError(EXTRACTION_WORKER_ERROR_CODE.parser)),
      }),
    );
    await rejectionOf(
      processRun(unobserved.runId, {
        extractText: async () =>
          Result.err(parserError(EXTRACTION_WORKER_ERROR_CODE.unobserved)),
      }),
    );

    expect(await storedRun(refused.runId)).toMatchObject({
      attemptCount: 1,
      errorCode: DOCUMENT_SOURCE_FAILURE_CODE.parserFailed,
      nextAttemptAt: null,
    });
    expect(terminalFailures(refused.runId)).toHaveLength(1);
    expect((await storedRun(unobserved.runId)).nextAttemptAt).not.toBeNull();
    expect(terminalFailures(unobserved.runId)).toEqual([]);
  });

  test.each(["original", "preview", "mailbox", "structure"] as const)(
    "a %s read pointed at another workspace's file never reaches it",
    async (name) => {
      const own = await seedRun(name);
      const other = await seedRun(name);
      store.put(envBase.S3_BUCKET, other.key, MAILBOX_TEXT);

      const failure = await rejectionOf(
        processRun(own.runId, { redirectTo: other.key }),
      );

      expect(failure).toMatchObject({
        message: "S3 key is outside the requested signing scope",
      });
      // Refused before the store was asked.
      expect(store.requests).toEqual([]);
      expect((await storedRun(own.runId)).status).toBe("failed");
    },
  );
});

describe("an OCR source's length", () => {
  test("credentials that expire before it is known leave the run to another attempt", async () => {
    const { key, runId } = await seedRun("ocr");
    store.put(envBase.S3_BUCKET, key, "%PDF-1.7");
    for (const method of ["HEAD", "GET"] as const) {
      store.failNext({
        code: "ExpiredToken",
        key,
        method,
        status: 403,
        times: 10,
      });
    }

    await rejectionOf(processRun(runId));

    const run = await storedRun(runId);
    expect(run).toMatchObject({
      attemptCount: 1,
      errorCode: "request_failed",
      status: "failed",
    });
    expect(run.nextAttemptAt).not.toBeNull();
    expect(terminalFailures(runId)).toEqual([]);
  });

  test("over the limit ends the run as too large", async () => {
    const { key, runId } = await seedRun("ocr");
    store.put(
      envBase.S3_BUCKET,
      key,
      new Uint8Array(LIMITS.documentOcrSourceMaxBytes + 1),
    );

    await rejectionOf(processRun(runId));

    expect(await storedRun(runId)).toMatchObject({
      attemptCount: 1,
      errorCode: "response_too_large",
      nextAttemptAt: null,
      status: "failed",
    });
  });
});

describe("a searchable PDF the store does not take or give", () => {
  /** A run whose source is a real page, and the key of its derivative. */
  const seedRecognizedRun = async () => {
    const seeded = await seedRun("ocr");
    const source = new PdfFixture();
    source.addPage({ width: 600, height: 800 });
    store.put(envBase.S3_BUCKET, seeded.key, source.bytes());
    return {
      ...seeded,
      derivativeKey: createOcrSearchablePdfKey({
        organizationId,
        workspaceId: seeded.workspaceId,
        runId: seeded.runId,
      }),
    };
  };

  const recognizePdfText: RecognizePdfText = async () =>
    await Promise.resolve(
      Result.ok(
        assembleDocumentOcrResult([
          {
            width: 1200,
            height: 1600,
            lines: [
              {
                box: [80, 160, 680, 240],
                confidence: 0.99,
                text: "Nájemní smlouva",
              },
            ],
          },
        ]),
      ),
    );

  const ANSWERS = [
    { answer: "refused", code: "AccessDenied", status: 403 },
    { answer: "vanished", code: "NoSuchKey", status: 404 },
  ] as const;

  /** The source was read and stays readable: only the derivative failed. */
  const expectDerivativeRetry = async (
    runId: Awaited<ReturnType<typeof seedRun>>["runId"],
  ) => {
    const run = await storedRun(runId);
    expect(run).toMatchObject({
      attemptCount: 1,
      errorCode: SEARCHABLE_PDF_FAILURE_CODE,
      status: "failed",
    });
    expect(run.nextAttemptAt).not.toBeNull();
    expect(terminalFailures(runId)).toEqual([]);
  };

  test("stores the derivative when the store takes it", async () => {
    const { derivativeKey, runId } = await seedRecognizedRun();

    await rejectionOf(processRun(runId, { recognizePdfText }));

    expect(store.objects.has(`${envBase.S3_BUCKET}/${derivativeKey}`)).toBe(
      true,
    );
    expect((await storedRun(runId)).errorCode).toBe("search_index_failed");
  });

  test.each(ANSWERS)(
    "a $answer write keeps the derivative's code and its retries",
    async ({ code, status }) => {
      const { derivativeKey, runId } = await seedRecognizedRun();
      store.failNext({
        code,
        key: derivativeKey,
        method: "PUT",
        status,
        times: 10,
      });

      await rejectionOf(processRun(runId, { recognizePdfText }));

      expect(store.requests).toContainEqual(
        expect.objectContaining({ key: derivativeKey, method: "PUT" }),
      );
      await expectDerivativeRetry(runId);
    },
  );

  test.each(ANSWERS)(
    "an earlier derivative $answer during recovery keeps the code and the retries",
    async ({ code, status }) => {
      const { derivativeKey, runId } = await seedRecognizedRun();
      workerConfig
        .forConfig(envBase)
        .setConfig("FEATURE_FILE_USAGE_LIMITS", true);
      const reservedAt = new Date(createTestClock().now());
      store.put(
        envBase.S3_BUCKET,
        derivativeKey,
        "four",
        PDF_MIME_TYPE,
        reservedAt,
      );
      const held = await reserveOrganizationFileBytes(
        {
          contentSha256Hex: sha256Hex("four"),
          objectKey: derivativeKey,
          organizationId,
          sizeBytes: 4,
        },
        usageDb(),
      );
      expect(Result.isOk(held)).toBe(true);
      await db
        .update(organizationFileObjects)
        .set({ reservationStartedAt: reservedAt })
        .where(eq(organizationFileObjects.objectKey, derivativeKey));
      store.failNext({
        code,
        key: derivativeKey,
        method: "GET",
        status,
        times: 10,
      });

      await rejectionOf(processRun(runId, { recognizePdfText }));

      expect(store.requests).toContainEqual(
        expect.objectContaining({ key: derivativeKey, method: "GET" }),
      );
      await expectDerivativeRetry(runId);
    },
  );

  test.each(ANSWERS)(
    "a source $answer by the time the derivative is built ends the run",
    async ({ answer, code, status }) => {
      const { key, runId } = await seedRecognizedRun();
      store.failNext({ code, key, method: "GET", status, times: 10 });

      await rejectionOf(processRun(runId, { recognizePdfText }));

      expect(await storedRun(runId)).toMatchObject({
        attemptCount: 1,
        errorCode:
          answer === "refused"
            ? DOCUMENT_SOURCE_FAILURE_CODE.accessDeniedOrFileMissing
            : DOCUMENT_SOURCE_FAILURE_CODE.fileMissing,
        nextAttemptAt: null,
        status: "failed",
      });
      expect(terminalFailures(runId)).toHaveLength(1);
    },
  );
});

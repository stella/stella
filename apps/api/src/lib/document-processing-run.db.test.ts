/**
 * One scanned document's way through the processing worker, on a real (PGlite)
 * database and an object store that serves only the matter's own session.
 * Only the text recognizer is replaced. It is also the point where a test lets
 * something else happen: the document is withdrawn, the worker stops, another
 * worker takes the run over.
 */

import { panic, Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  jest,
  test,
} from "bun:test";
import { and, eq, sql } from "drizzle-orm";

import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { PdfFixture } from "@stll/pdf-engine/test-fixture";
import { rejectionOf } from "@stll/property-testing/rejection";
import { createTestState } from "@stll/test-state";

import { organization, user } from "@/api/db/auth-schema";
import type { rootDb } from "@/api/db/root";
import {
  bufferObjectCleanupIntents,
  documentProcessingRuns,
  entities,
  entityVersionMinhashSignatures,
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
import { envDocumentProcessingWorker } from "@/api/env-document-processing-worker";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { decryptContent, encryptContent } from "@/api/lib/content-encryption";
import {
  DOCUMENT_NATIVE_EXTRACTION_PROCESSOR_VERSION,
  DOCUMENT_OCR_PROCESSOR_VERSION,
} from "@/api/lib/document-processing-contract";
import {
  assembleDocumentOcrResult,
  DocumentOcrError,
  OCR_PAGE_SEPARATOR,
} from "@/api/lib/document-processing-ocr-result";
import {
  createDocumentProcessingReconciliationPhases,
  createRepairPassMemo,
  dispatchQueuedDocumentProcessingRuns,
  handleDocumentProcessingFailure,
  processDocumentProcessingRun,
  recoverDocumentDeadlineScoutDispatches,
} from "@/api/lib/document-processing-queue";
import type { DocumentProcessingReconciliationDependencies } from "@/api/lib/document-processing-queue";
import { DocumentProcessingRunSettledError } from "@/api/lib/document-processing-queue-attempt";
import { persistManualOcrRun } from "@/api/lib/document-processing-request";
import { createFileKey, createOcrSearchablePdfKey } from "@/api/lib/file-key";
import { recognizePdfTextLocally } from "@/api/lib/ocr-local/recognize-local";
import {
  loadMissingTextPages,
  loadUnreadPages,
} from "@/api/lib/search/missing-text";
import { persistNativeExtractionProjection } from "@/api/lib/search/process-extraction";
import { indexEntityProjection } from "@/api/lib/search/projection-repair-queue";
import { unreadPagesMarkOf } from "@/api/lib/search/unread-pages";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { executeRowsDatabase } from "@/api/tests/helpers/pglite-rows-scoped-db";
import { installRecordingLogger } from "@/api/tests/helpers/recording-telemetry";
import type { RecordingLogger } from "@/api/tests/helpers/recording-telemetry";
import { startScopedOnlyS3 } from "@/api/tests/helpers/scoped-s3";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// Long enough to be compared with other documents.
const RECOGNIZED_TEXT = [
  "Pronajímatel přenechává nájemci k užívání byt ve třetím podlaží domu a nájemce se zavazuje platit za něj sjednané nájemné.",
  "Nájemné je splatné vždy do pátého dne kalendářního měsíce převodem na účet pronajímatele uvedený v záhlaví této smlouvy.",
  "Nájemce složil při podpisu jistotu ve výši dvou měsíčních nájmů, kterou mu pronajímatel vrátí do jednoho měsíce po skončení nájmu.",
].join(" ");
const SUCCESSOR = "successor-worker";
const LEASE_HEARTBEAT_MS = 5 * 60 * 1000;

type Run = typeof documentProcessingRuns.$inferSelect;
type Recognize = NonNullable<
  NonNullable<
    Parameters<typeof processDocumentProcessingRun>[3]
  >["recognizePdfText"]
>;

const testState = createTestState({
  file: import.meta.path,
  config: envDocumentProcessingWorker,
});
const organizationId = mintAuthProviderId<"organization">();
let testDb: TestDatabase;
let database: typeof rootDb;
let store: ReturnType<typeof startScopedOnlyS3>;
let logs: RecordingLogger;

// timeout: starting the test database initializes the PGlite schema
testState.beforeAll(async () => {
  testDb = await getTestDb();
}, 120_000);

testState.beforeAll(async () => {
  database = executeRowsDatabase(testDb);
  await testDb.insert(organization).values({
    id: organizationId,
    name: "Ukázková kancelář",
    slug: organizationId,
    createdAt: new Date("2026-11-01T00:00:00Z"),
  });
  await testDb.insert(organizationSettings).values({ organizationId });
});

beforeEach(async () => {
  store = startScopedOnlyS3();
  logs = installRecordingLogger();
  // Without an address every queue hand-off fails at once; one where nothing
  // listens is tried again until the hand-off's own time limit.
  testState.forConfig(envBase).setConfig("REDIS_URL", undefined);
  await setOcrMode("searchable-text");
});

afterEach(() => {
  logs.restore();
  store.stop();
});

afterAll(async () => {
  await deleteOrganizationsForTest(testDb, [organizationId]);
  await releaseTestDb();
});

const setOcrMode = async (documentProcessingMode: "off" | "searchable-text") =>
  await testDb
    .update(organizationSettings)
    .set({ documentProcessingMode })
    .where(eq(organizationSettings.organizationId, organizationId));

/** A scanned PDF in a matter of its own, and the queued run that reads it. */
const seedScan = async (run: Partial<Run> = {}, bytes?: Uint8Array) => {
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
    sha256Hex: "a".repeat(64),
    fileName: "Nájemní smlouva.pdf",
    mimeType: PDF_MIME_TYPE,
    sizeBytes: 4096,
    encrypted: false,
    pdfFileId: null,
  };
  await testDb.insert(workspaces).values({
    id: workspaceId,
    organizationId,
    name: "Nájem Karlín",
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
    kind: "ocr",
    processorVersion: DOCUMENT_OCR_PROCESSOR_VERSION,
    requestSource: "upload",
    sourceFileId: content.id,
    sourceSha256Hex: content.sha256Hex,
    ...run,
  });
  const pdf = new PdfFixture();
  pdf.addPage({ width: 600, height: 800 });
  store.put(
    envBase.S3_BUCKET,
    createFileKey({
      organizationId,
      workspaceId,
      fileId: content.id,
      mimeType: PDF_MIME_TYPE,
    }),
    bytes ?? pdf.bytes(),
  );
  return {
    content,
    entityId,
    entityVersionId,
    fieldId,
    runId,
    searchablePdfKey: createOcrSearchablePdfKey({
      organizationId,
      workspaceId,
      runId,
    }),
    workspaceId,
  };
};

type Scan = Awaited<ReturnType<typeof seedScan>>;

/** Reads every page as `RECOGNIZED_TEXT`, after `meanwhile` has happened. */
const recognizer = (
  meanwhile: (signal: AbortSignal) => Promise<unknown> = async () => undefined,
) => {
  let reads = 0;
  const recognize: Recognize = async ({ signal }) => {
    reads += 1;
    await meanwhile(signal);
    return Result.ok(
      assembleDocumentOcrResult([
        {
          width: 1200,
          height: 1600,
          lines: [
            {
              box: [80, 160, 680, 240],
              confidence: 0.99,
              text: RECOGNIZED_TEXT,
            },
          ],
        },
      ]),
    );
  };
  return { recognize, reads: () => reads };
};

const deliver = async (
  { runId }: Scan,
  recognize: Recognize = recognizer().recognize,
  signal: AbortSignal = new AbortController().signal,
) => {
  await processDocumentProcessingRun(database, runId, signal, {
    recognizePdfText: recognize,
  });
};

const storedRun = async ({ runId }: Pick<Scan, "runId">) =>
  (
    await testDb
      .select()
      .from(documentProcessingRuns)
      .where(eq(documentProcessingRuns.id, runId))
  ).at(0);

/** What a member could find of the scan's text, wherever it is kept. */
const readable = async ({
  entityId,
  entityVersionId,
  searchablePdfKey,
}: Scan) => {
  const [saved] = await testDb
    .select()
    .from(extractedContent)
    .where(eq(extractedContent.entityId, entityId));
  const [indexed] = await testDb
    .select({ text: searchDocuments.searchableText })
    .from(searchDocuments)
    .where(eq(searchDocuments.entityId, entityId));
  return {
    comparable:
      (await testDb.$count(
        entityVersionMinhashSignatures,
        eq(entityVersionMinhashSignatures.entityVersionId, entityVersionId),
      )) === 1,
    searchable: indexed?.text.includes(RECOGNIZED_TEXT) ?? false,
    searchablePdf: store.objects.has(
      `${envBase.S3_BUCKET}/${searchablePdfKey}`,
    ),
    text:
      saved === undefined
        ? null
        : await decryptContent(organizationId, saved.ciphertext, saved.iv),
  };
};

const NOTHING_READABLE = {
  comparable: false,
  searchable: false,
  searchablePdf: false,
  text: null,
};
const EVERYTHING_READABLE = {
  comparable: true,
  searchable: true,
  searchablePdf: true,
  text: RECOGNIZED_TEXT,
};

/** Cleanup records that still own the scan's searchable PDF. */
const pdfCleanups = async ({ searchablePdfKey }: Scan) =>
  await testDb.$count(
    bufferObjectCleanupIntents,
    eq(bufferObjectCleanupIntents.objectKey, searchablePdfKey),
  );

const takeOver = async ({ runId }: Scan) =>
  await testDb
    .update(documentProcessingRuns)
    .set({ claimedBy: SUCCESSOR })
    .where(eq(documentProcessingRuns.id, runId));

const setMatterStatus = async (
  { workspaceId }: Scan,
  status: "archived" | "deleting",
) =>
  await testDb
    .update(workspaces)
    .set({ status })
    .where(eq(workspaces.id, workspaceId));

/** A second version replaces the scanned one, which is withdrawn. */
const withdrawVersion = async ({
  entityId,
  entityVersionId,
  workspaceId,
}: Scan) => {
  const nextVersionId = createSafeId<"entityVersion">();
  await testDb.insert(entityVersions).values({
    id: nextVersionId,
    entityId,
    workspaceId,
    versionNumber: 2,
  });
  await testDb
    .update(entities)
    .set({ currentVersionId: nextVersionId })
    .where(eq(entities.id, entityId));
  await testDb
    .update(entityVersions)
    .set({ deletedAt: new Date("2026-11-02T00:00:00Z") })
    .where(eq(entityVersions.id, entityVersionId));
};

const replaceFile = async (
  { content, fieldId }: Scan,
  change: Partial<Extract<FieldContent, { type: "file" }>>,
) =>
  await testDb
    .update(fields)
    .set({ content: { ...content, ...change } })
    .where(eq(fields.id, fieldId));

const deleteDocument = async ({ entityId }: Scan) =>
  await testDb.delete(entities).where(eq(entities.id, entityId));

const lockDocument = async ({ entityId }: Scan) =>
  await testDb
    .update(entities)
    .set({ readOnly: true })
    .where(eq(entities.id, entityId));

/** The text native extraction stored for the file before the run. */
const seedNativeText = async (scan: Scan, text: string) => {
  const { ciphertext, iv } = await encryptContent(organizationId, text);
  await testDb.insert(extractedContent).values({
    charCount: text.length,
    ciphertext,
    entityId: scan.entityId,
    iv,
    organizationId,
    sourceEntityVersionId: scan.entityVersionId,
    sourceFieldId: scan.fieldId,
    sourceFileId: scan.content.id,
    sourceSha256Hex: scan.content.sha256Hex,
    workspaceId: scan.workspaceId,
  });
};

/** Native extraction reads the file once more and stores what it found. */
const readNativeAgain = async (
  scan: Scan,
  text: string,
  unreadPages: readonly number[] | null = null,
) => {
  const { ciphertext, iv } = await encryptContent(organizationId, text);
  return await persistNativeExtractionProjection(
    {
      charCount: text.length,
      ciphertext,
      entityId: scan.entityId,
      entityVersionId: scan.entityVersionId,
      fieldId: scan.fieldId,
      iv,
      organizationId,
      sourceFileId: scan.content.id,
      sourceSha256Hex: scan.content.sha256Hex,
      unreadPages,
      workspaceId: scan.workspaceId,
    },
    database,
  );
};

describe("a scan the worker reads", () => {
  test("keeps the text recognition returns for a scanned file", async () => {
    const scan = await seedScan();
    await seedNativeText(scan, "");

    await deliver(scan);

    expect(await readable(scan)).toEqual(EVERYTHING_READABLE);
  });

  test("keeps the native text of a file that has one", async () => {
    const scan = await seedScan();
    await seedNativeText(scan, "The text of the file.");

    await deliver(scan);

    expect(await readable(scan)).toMatchObject({
      searchable: false,
      searchablePdf: false,
      text: "The text of the file.",
    });
  });

  test("an empty native text read again leaves the recognized text", async () => {
    const scan = await seedScan();
    await seedNativeText(scan, "");
    await deliver(scan);

    expect(await readNativeAgain(scan, "")).toBe("preserved");
    expect(await readable(scan)).toEqual(EVERYTHING_READABLE);

    // A text of its own is the better one.
    expect(await readNativeAgain(scan, "The text of the file.")).toBe(
      "persisted",
    );
    expect(await readable(scan)).toMatchObject({
      text: "The text of the file.",
    });
  });

  test.each([{ id: Bun.randomUUIDv7() }, { sha256Hex: "b".repeat(64) }])(
    "an empty native text of another file replaces the recognized text",
    async (change) => {
      const scan = await seedScan();
      await deliver(scan);
      await replaceFile(scan, change);

      const next = { ...scan, content: { ...scan.content, ...change } };
      expect(await readNativeAgain(next, "")).toBe("persisted");
      expect(await readable(scan)).toMatchObject({ text: "" });
    },
  );

  test("an empty native text replaces a recognized text whose field is gone", async () => {
    const scan = await seedScan();
    await deliver(scan);
    await testDb
      .update(extractedContent)
      .set({ sourceFieldId: null })
      .where(eq(extractedContent.entityId, scan.entityId));

    expect(await readNativeAgain(scan, "")).toBe("persisted");
    expect(await readable(scan)).toMatchObject({ text: "" });
  });

  test("a native run after the recognition changes nothing a member finds", async () => {
    const scan = await seedScan();
    await deliver(scan);
    const nativeRunId = createSafeId<"documentProcessingRun">();
    await testDb.insert(documentProcessingRuns).values({
      id: nativeRunId,
      organizationId,
      workspaceId: scan.workspaceId,
      entityId: scan.entityId,
      entityVersionId: scan.entityVersionId,
      fieldId: scan.fieldId,
      kind: "native-extraction",
      processorVersion: DOCUMENT_NATIVE_EXTRACTION_PROCESSOR_VERSION,
      requestSource: "repair",
      sourceFileId: scan.content.id,
      sourceSha256Hex: scan.content.sha256Hex,
    });

    await deliver({ ...scan, runId: nativeRunId });

    expect(await storedRun({ runId: nativeRunId })).toMatchObject({
      status: "succeeded",
    });
    expect(await readable(scan)).toEqual(EVERYTHING_READABLE);
    // The recognition is neither queued again nor joined by a second one.
    const recognitions = await testDb
      .select({
        attemptCount: documentProcessingRuns.attemptCount,
        id: documentProcessingRuns.id,
        status: documentProcessingRuns.status,
      })
      .from(documentProcessingRuns)
      .where(
        and(
          eq(documentProcessingRuns.entityId, scan.entityId),
          eq(documentProcessingRuns.kind, "ocr"),
        ),
      );
    expect(recognitions).toEqual([
      { attemptCount: 1, id: scan.runId, status: "succeeded" },
    ]);
  });

  test("a failed recognition leaves the native text", async () => {
    const scan = await seedScan();
    await seedNativeText(scan, "The text of the file.");

    expect(
      await rejectionOf(
        deliver(scan, async () =>
          Result.err(
            new DocumentOcrError({
              code: "request_failed",
              message: "The recognizer is down",
            }),
          ),
        ),
      ),
    ).toMatchObject({ message: "The recognizer is down" });

    expect(await readable(scan)).toMatchObject({
      text: "The text of the file.",
    });
  });

  test("becomes readable everywhere, once, however often it is delivered", async () => {
    const scan = await seedScan();
    const { reads, recognize } = recognizer();

    await Promise.all([deliver(scan, recognize), deliver(scan, recognize)]);
    await deliver(scan, recognize);

    expect(reads()).toBe(1);
    expect(await readable(scan)).toEqual(EVERYTHING_READABLE);
    expect(await pdfCleanups(scan)).toBe(0);
    expect(await storedRun(scan)).toMatchObject({
      attemptCount: 1,
      claimedAt: null,
      claimedBy: null,
      errorCode: null,
      nextAttemptAt: null,
      progressCompleted: 1,
      progressTotal: 1,
      status: "succeeded",
    });
  });

  test("a manual request is read although the organization keeps automatic reading off", async () => {
    await setOcrMode("off");
    const scan = await seedScan({ requestSource: "manual" });

    await deliver(scan);

    expect((await storedRun(scan))?.status).toBe("succeeded");
    expect(await readable(scan)).toEqual(EVERYTHING_READABLE);
  });

  test("its deadline scan stays owed when the queue is down, and is dispatched later", async () => {
    testState.setConfig("FEATURE_INBOX_DOCUMENT_SCOUTS", true);
    const scan = await seedScan();

    await deliver(scan);

    expect(await storedRun(scan)).toMatchObject({
      deadlineScoutStatus: "pending",
      status: "succeeded",
    });
    expect(
      logs
        .at("ERROR")
        .filter(({ attributes }) => attributes?.["runId"] === scan.runId)
        .map(({ message }) => message),
    ).toEqual(["document_processing.deadline_scout_enqueue_failed"]);

    const dispatched: SafeId<"documentProcessingRun">[] = [];
    await recoverDocumentDeadlineScoutDispatches({
      database,
      enqueueDocumentDeadlineScout: async ({ sourceRunId }) => {
        dispatched.push(sourceRunId);
      },
    });
    expect(dispatched).toContain(scan.runId);
  });
});

/**
 * A page of each kind: its own text, drawing without text, a ruled page and an
 * empty one.
 */
const ownText = (pageNumber: number) => `Clause ${pageNumber} of the contract.`;
const recognizedText = (pageNumber: number) => `Annex page ${pageNumber}`;

const fileOf = (shape: string) => {
  const pdf = new PdfFixture();
  for (const [index, kind] of Array.from(shape).entries()) {
    const page = pdf.addPage({ width: 600, height: 800 });
    switch (kind) {
      case "T":
        page.drawText(ownText(index + 1), { x: 72, y: 700, size: 11 });
        break;
      case "S":
        page.operators("0.3 g 60 60 480 680 re f");
        break;
      case "L":
        page.operators("0 G 60 400 m 540 400 l S");
        break;
      case "B":
        break;
      default:
        panic(`Unknown page kind ${kind}`);
    }
  }
  return pdf.bytes();
};

const seedFile = async (shape: string) =>
  await seedScan(
    {
      kind: "native-extraction",
      processorVersion: DOCUMENT_NATIVE_EXTRACTION_PROCESSOR_VERSION,
      requestSource: "upload",
    },
    fileOf(shape),
  );

const recognitionOf = async (scan: Scan): Promise<Scan | null> => {
  const [run] = await testDb
    .select({ id: documentProcessingRuns.id })
    .from(documentProcessingRuns)
    .where(
      and(
        eq(documentProcessingRuns.entityId, scan.entityId),
        eq(documentProcessingRuns.kind, "ocr"),
      ),
    );
  return run ? { ...scan, runId: run.id } : null;
};

/** The real run; only the process that recognizes a page is replaced. */
const pageRecognizer = (withoutResult: readonly number[] = []) => {
  const asked: number[] = [];
  const recognize: Recognize = async (input) =>
    await recognizePdfTextLocally({
      ...input,
      resolveModelDir: () => "/tmp/ocr-models-test-env",
      runWorker: async ({ args }) => {
        const pageNumbers = (args ?? []).slice(1).map(Number);
        asked.push(...pageNumbers);
        return Result.ok(
          JSON.stringify({
            pages: pageNumbers.map((pageNumber) => ({
              pageNumber,
              width: 600,
              height: 800,
              lines: withoutResult.includes(pageNumber)
                ? []
                : [
                    {
                      box: [60, 60, 540, 90],
                      confidence: 0.9,
                      text: recognizedText(pageNumber),
                    },
                  ],
            })),
          }),
        );
      },
    });
  return { asked, recognize };
};

const storedText = async ({ entityId }: Scan) => {
  const [row] = await testDb
    .select()
    .from(extractedContent)
    .where(eq(extractedContent.entityId, entityId));
  if (!row) {
    return panic("The file has no stored text");
  }
  return {
    row,
    text: await decryptContent(organizationId, row.ciphertext, row.iv),
    unreadPages: unreadPagesMarkOf(row)?.pages ?? null,
  };
};

const expectedText = (shape: string, isRecognized: boolean) => {
  const pages = Array.from(shape, (kind, index) => {
    if (kind === "T") {
      return ownText(index + 1);
    }
    return isRecognized && kind !== "B" ? recognizedText(index + 1) : "";
  });
  return pages.every((text) => text === "")
    ? ""
    : pages.join(OCR_PAGE_SEPARATOR);
};

const unreadOf = (shape: string) =>
  Array.from(shape).flatMap((kind, index) =>
    kind === "S" || kind === "L" ? [index + 1] : [],
  );

describe("a file whose pages differ", () => {
  test.each([
    "TST",
    "TLT",
    "TBT",
    "B",
    "S",
    "BBB",
    `TS${"T".repeat(18)}`,
    `${"T".repeat(9)}S`,
    "BST",
  ])("%s: only the pages without a text are recognized", async (shape) => {
    const unread = unreadOf(shape);
    const scan = await seedFile(shape);
    const { asked, recognize } = pageRecognizer();

    await deliver(scan);
    expect(await storedText(scan)).toMatchObject({
      text: expectedText(shape, false),
      unreadPages: unread,
    });

    const recognition = await recognitionOf(scan);
    expect(recognition !== null).toBe(unread.length > 0);
    if (recognition === null) {
      return;
    }
    // Its hand-off failed with the queue: the run waits to be handed over.
    expect(await storedRun(recognition)).toMatchObject({
      attemptCount: 0,
      status: "queued",
    });
    expect(
      await rejectionOf(
        deliver(recognition, async () =>
          Result.err(
            new DocumentOcrError({
              code: "request_failed",
              message: "The recognizer is down",
            }),
          ),
        ),
      ),
    ).toMatchObject({ message: "The recognizer is down" });
    expect(await storedText(scan)).toMatchObject({
      text: expectedText(shape, false),
      unreadPages: unread,
    });

    await testDb
      .update(documentProcessingRuns)
      .set({ nextAttemptAt: null, status: "queued" })
      .where(eq(documentProcessingRuns.id, recognition.runId));
    await deliver(recognition, recognize);
    expect(asked).toEqual(unread);
    const whole = { text: expectedText(shape, true), unreadPages: [] };
    expect(await storedText(scan)).toMatchObject(whole);

    // The same reader finds the same: the whole text stays.
    expect(
      await readNativeAgain(scan, expectedText(shape, false), unread),
    ).toBe("preserved");
    expect(await storedText(scan)).toMatchObject(whole);
  });

  test("a file read with recognition off keeps its mark and asks for nothing", async () => {
    await setOcrMode("off");
    const scan = await seedFile("TST");

    await deliver(scan);

    expect(await recognitionOf(scan)).toBeNull();
    expect(await storedText(scan)).toMatchObject({
      text: expectedText("TST", false),
      unreadPages: [2],
    });
  });

  test("a recognition of the file before leaves the text of the new one", async () => {
    const scan = await seedFile("TST");
    await deliver(scan);
    const recognition =
      (await recognitionOf(scan)) ?? panic("Recognition was not requested");
    const change = { id: Bun.randomUUIDv7(), sha256Hex: "b".repeat(64) };
    await replaceFile(scan, change);
    const next = { ...scan, content: { ...scan.content, ...change } };
    await readNativeAgain(next, "The new file.", [3]);

    await deliver(recognition, pageRecognizer().recognize);

    expect(await storedText(scan)).toMatchObject({
      text: "The new file.",
      unreadPages: [3],
    });
  });

  test("a search hit names the unread pages of the current version only", async () => {
    await setOcrMode("off");
    const scan = await seedFile("TST");
    await deliver(scan);
    const unread = async () =>
      (
        await loadUnreadPages(testDb, {
          entityIds: [scan.entityId],
          organizationId,
          workspaceIds: [scan.workspaceId],
        })
      ).get(scan.entityId);
    expect(await unread()).toEqual([2]);

    await withdrawVersion(scan);
    expect(await unread()).toBeUndefined();

    // Neither names a version: that says nothing about the text either.
    await testDb
      .update(entities)
      .set({ currentVersionId: null })
      .where(eq(entities.id, scan.entityId));
    await testDb
      .update(extractedContent)
      .set({ sourceEntityVersionId: null })
      .where(eq(extractedContent.entityId, scan.entityId));
    expect(await unread()).toBeUndefined();
  });

  test("names the pages recognition found nothing on", async () => {
    const scan = await seedFile("TSBS");
    await deliver(scan);
    const recognition =
      (await recognitionOf(scan)) ?? panic("Recognition was not requested");
    await deliver(recognition, pageRecognizer([4]).recognize);

    const { row } = await storedText(scan);
    expect(
      await loadMissingTextPages({
        entityVersionId: scan.entityVersionId,
        extracted: row,
        tx: testDb,
        workspaceId: scan.workspaceId,
      }),
    ).toEqual({ unread: [], withoutResult: [4] });
  });

  test("a newer reader replaces the recognized pages, an older one does not", async () => {
    const scan = await seedFile("TST");
    await deliver(scan);
    const recognition =
      (await recognitionOf(scan)) ?? panic("Recognition was not requested");
    await deliver(recognition, pageRecognizer().recognize);
    const setReaderVersion = async (unreadPagesReaderVersion: number) =>
      await testDb
        .update(extractedContent)
        .set({ unreadPagesReaderVersion })
        .where(eq(extractedContent.entityId, scan.entityId));

    await setReaderVersion(DOCUMENT_NATIVE_EXTRACTION_PROCESSOR_VERSION + 1);
    expect(await readNativeAgain(scan, "Older reading.", [2])).toBe(
      "preserved",
    );
    // Its unread pages are recognized once more: the run that read them is
    // queued again.
    await setReaderVersion(DOCUMENT_NATIVE_EXTRACTION_PROCESSOR_VERSION - 1);
    await testDb
      .update(documentProcessingRuns)
      .set({ status: "queued" })
      .where(eq(documentProcessingRuns.id, scan.runId));
    await deliver(scan);
    expect(await storedText(scan)).toMatchObject({
      text: expectedText("TST", false),
      unreadPages: [2],
    });
    expect(await storedRun(recognition)).toMatchObject({ status: "queued" });
    await deliver(recognition, pageRecognizer().recognize);
    expect(await storedText(scan)).toMatchObject({
      text: expectedText("TST", true),
      unreadPages: [],
    });
  });

  /** What the release before stored: recognized, and no word of its pages. */
  const seedRecognizedWithoutMark = async () => {
    const scan = await seedFile("TST");
    await deliver(scan);
    const recognition =
      (await recognitionOf(scan)) ?? panic("Recognition was not requested");
    await deliver(recognition, pageRecognizer().recognize);
    await testDb
      .update(extractedContent)
      .set({
        unreadPages: null,
        unreadPagesExtractedAt: null,
        unreadPagesReaderVersion: null,
      })
      .where(eq(extractedContent.entityId, scan.entityId));
    return { recognition, scan };
  };

  test.each(["off", "failing"] as const)(
    "a recognized text without a mark outlasts a reading that lacks pages, recognition %s",
    async (recognitionState) => {
      const { recognition, scan } = await seedRecognizedWithoutMark();
      if (recognitionState === "off") {
        await setOcrMode("off");
      }
      await testDb
        .update(documentProcessingRuns)
        .set({ status: "queued" })
        .where(eq(documentProcessingRuns.id, scan.runId));
      await deliver(scan);
      if (recognitionState === "failing") {
        await testDb
          .update(documentProcessingRuns)
          .set({ status: "queued" })
          .where(eq(documentProcessingRuns.id, recognition.runId));
        expect(
          await rejectionOf(
            deliver(recognition, async () =>
              Result.err(
                new DocumentOcrError({
                  code: "request_failed",
                  message: "The recognizer is down",
                }),
              ),
            ),
          ),
        ).toMatchObject({ message: "The recognizer is down" });
      }

      expect(await storedText(scan)).toMatchObject({
        row: { ocrRunId: recognition.runId },
        text: expectedText("TST", true),
        unreadPages: null,
      });
    },
  );

  test("a reading with every page replaces a recognized text without a mark", async () => {
    const { scan } = await seedRecognizedWithoutMark();

    expect(await readNativeAgain(scan, "Every page.", [])).toBe("persisted");
    expect(await storedText(scan)).toMatchObject({
      row: { ocrRunId: null },
      text: "Every page.",
      unreadPages: [],
    });
  });

  test("a recognition closed without its pages starts again by hand, a finished one does not", async () => {
    const scan = await seedFile("TST");
    await deliver(scan);
    const recognition =
      (await recognitionOf(scan)) ?? panic("Recognition was not requested");
    // A worker of the release before keeps the partial text and closes the run.
    await testDb
      .update(documentProcessingRuns)
      .set({
        attemptCount: 1,
        claimedAt: null,
        claimedBy: null,
        errorAt: null,
        errorCode: null,
        errorMessage: null,
        finishedAt: new Date("2026-12-29T12:00:00Z"),
        nextAttemptAt: null,
        status: "succeeded",
        updatedAt: new Date("2026-12-29T12:00:00Z"),
      })
      .where(eq(documentProcessingRuns.id, recognition.runId));
    expect(await storedText(scan)).toMatchObject({
      text: expectedText("TST", false),
      unreadPages: [2],
    });

    const userId = mintAuthProviderId<"user">();
    await testDb.insert(user).values({
      id: userId,
      name: "Member",
      email: `${userId}@example.test`,
    });
    const startByHand = async () =>
      await persistManualOcrRun({
        db: database,
        organizationId,
        recordAuditEvent: async () => undefined,
        source: {
          entityId: scan.entityId,
          entityVersionId: scan.entityVersionId,
          fieldId: scan.fieldId,
          sourceFileId: scan.content.id,
          sourceSha256Hex: scan.content.sha256Hex,
        },
        userId,
        workspaceId: scan.workspaceId,
      });
    expect(await startByHand()).toEqual({
      id: recognition.runId,
      status: "queued",
    });
    const { asked, recognize } = pageRecognizer();
    await deliver(recognition, recognize);
    expect(asked).toEqual([2]);
    expect(await storedText(scan)).toMatchObject({
      text: expectedText("TST", true),
      unreadPages: [],
    });
    expect(await startByHand()).toMatchObject({ status: "succeeded" });
  });

  test("a mark does not outlive its text when a writer that knows none replaces it", async () => {
    const scan = await seedFile("TST");
    await deliver(scan);
    const { ciphertext, iv } = await encryptContent(organizationId, "Whole.");
    // The statement of the release before: it names no unread pages.
    await testDb.execute(sql`
      INSERT INTO extracted_content (
        workspace_id, entity_id, organization_id, source_entity_version_id,
        source_field_id, source_file_id, source_sha256_hex,
        ciphertext, iv, char_count, language, extracted_at
      ) VALUES (
        ${scan.workspaceId}, ${scan.entityId}, ${organizationId},
        ${scan.entityVersionId}, ${scan.fieldId}, ${scan.content.id},
        ${scan.content.sha256Hex}, ${ciphertext}, ${iv}, 6, NULL, now()
      )
      ON CONFLICT (entity_id) DO UPDATE SET
        ciphertext = EXCLUDED.ciphertext, iv = EXCLUDED.iv,
        char_count = EXCLUDED.char_count, extracted_at = EXCLUDED.extracted_at
    `);

    const { row, text, unreadPages } = await storedText(scan);
    expect(row.unreadPages).toEqual([2]);
    expect({ text, unreadPages }).toEqual({
      text: "Whole.",
      unreadPages: null,
    });
  });
});

describe("a document nobody may read any more", () => {
  const manual = { requestSource: "manual" } as const;
  const cancelled = (errorCode: string) =>
    ({ errorCode, status: "cancelled" }) as const;
  const waiting = {
    attemptCount: 0,
    errorCode: null,
    status: "queued",
  } as const;

  type ReadCase = {
    state: string;
    change: (scan: Scan) => Promise<unknown>;
    /** The run afterwards; `undefined` when it went with its document. */
    left: ReturnType<typeof cancelled> | typeof waiting | undefined;
    run?: Partial<Run>;
  };

  const BEFORE_READING: ReadCase[] = [
    {
      state: "a withdrawn version",
      change: withdrawVersion,
      left: cancelled("source_superseded"),
    },
    {
      state: "a file replaced in place",
      change: async (scan: Scan) =>
        await replaceFile(scan, { sha256Hex: "b".repeat(64) }),
      left: cancelled("source_superseded"),
    },
    {
      state: "a password-protected file",
      change: async (scan: Scan) =>
        await replaceFile(scan, { encrypted: true }),
      left: cancelled("source_superseded"),
    },
    {
      state: "a locked document",
      change: lockDocument,
      left: cancelled("source_superseded"),
    },
    {
      state: "a deleted document",
      change: deleteDocument,
      left: undefined,
    },
    {
      state: "an archived matter",
      change: async (scan: Scan) => await setMatterStatus(scan, "archived"),
      left: cancelled("workspace_unavailable"),
    },
    {
      state: "a matter being deleted",
      change: async (scan: Scan) => await setMatterStatus(scan, "deleting"),
      left: cancelled("workspace_unavailable"),
    },
    {
      // The deletion can still be undone, so the member's request waits.
      state: "a member's request in a matter being deleted",
      run: manual,
      change: async (scan: Scan) => await setMatterStatus(scan, "deleting"),
      left: waiting,
    },
    {
      state: "an organization that turned automatic reading off",
      change: async () => await setOcrMode("off"),
      left: cancelled("policy_disabled"),
    },
  ];

  test.each(BEFORE_READING)(
    "$state is not fetched or read",
    async ({ change, left, run }) => {
      const scan = await seedScan(run);
      const { reads, recognize } = recognizer();
      await change(scan);

      await deliver(scan, recognize);

      expect(reads()).toBe(0);
      expect(store.requests).toEqual([]);
      expect(await readable(scan)).toEqual(NOTHING_READABLE);
      const stored = await storedRun(scan);
      if (left === undefined) {
        expect(stored).toBeUndefined();
      } else {
        expect(stored).toMatchObject({ ...left, claimedBy: null });
      }
    },
  );

  const WHILE_READING: ReadCase[] = [
    {
      state: "its version was withdrawn",
      change: withdrawVersion,
      left: cancelled("source_superseded"),
    },
    {
      state: "its file was replaced",
      change: async (scan: Scan) =>
        await replaceFile(scan, { sha256Hex: "b".repeat(64) }),
      left: cancelled("source_superseded"),
    },
    {
      state: "its matter was archived",
      change: async (scan: Scan) => await setMatterStatus(scan, "archived"),
      left: cancelled("workspace_unavailable"),
    },
    {
      state: "the document was deleted",
      change: deleteDocument,
      left: undefined,
    },
  ];

  test.each(WHILE_READING)(
    "text read while $state is thrown away",
    async ({ change, left }) => {
      const scan = await seedScan();
      const { reads, recognize } = recognizer(async () => await change(scan));

      await deliver(scan, recognize);

      expect(reads()).toBe(1);
      expect(await readable(scan)).toEqual(NOTHING_READABLE);
      const stored = await storedRun(scan);
      if (left === undefined) {
        expect(stored).toBeUndefined();
      } else {
        expect(stored).toMatchObject({ ...left, claimedBy: null });
      }
    },
  );
});

describe("a run that is not due", () => {
  test.each([
    {
      state: "waits for its next attempt",
      run: { nextAttemptAt: new Date("2099-01-01T00:00:00Z") },
    },
    { state: "has used every attempt", run: { attemptCount: 5 } },
  ])("$state although it was delivered", async ({ run }) => {
    const scan = await seedScan(run);
    const { reads, recognize } = recognizer();

    await deliver(scan, recognize);

    expect(reads()).toBe(0);
    expect(await storedRun(scan)).toEqual(
      expect.objectContaining({ ...run, status: "queued" }),
    );
  });
});

describe("a worker that stops while it reads", () => {
  /** The worker goes down at `stage`; returns what the queue is told. */
  const stopDuring = async (scan: Scan, stage: "reading" | "storing") => {
    const lifecycle = new AbortController();
    const { recognize } = recognizer(async (signal) => {
      if (stage === "reading") {
        lifecycle.abort();
        // The recognizer is told to stop as well.
        signal.throwIfAborted();
      }
    });
    if (stage === "reading") {
      return await rejectionOf(deliver(scan, recognize, lifecycle.signal));
    }
    const hold = store.holdNext({
      method: "PUT",
      keyIncludes: scan.searchablePdfKey,
    });
    const stopped = rejectionOf(deliver(scan, recognize, lifecycle.signal));
    await hold.reached;
    lifecycle.abort();
    hold.release();
    return await stopped;
  };

  test.each(["reading", "storing"] as const)(
    "during %s gives the attempt back, and the next worker finishes",
    async (stage) => {
      const scan = await seedScan();

      const reported = await stopDuring(scan, stage);

      expect(await storedRun(scan)).toMatchObject({
        attemptCount: 0,
        claimedAt: null,
        claimedBy: null,
        errorCode: null,
        finishedAt: null,
        startedAt: null,
        status: "queued",
      });
      // The queue job fails, and nobody is told the document failed.
      expect(reported).toBeInstanceOf(DocumentProcessingRunSettledError);
      handleDocumentProcessingFailure({
        error: reported,
        job: { data: { runId: scan.runId } },
      });
      expect(
        logs.records.filter(
          ({ attributes }) => attributes?.["runId"] === scan.runId,
        ),
      ).toEqual([]);

      await deliver(scan);

      expect(await storedRun(scan)).toMatchObject({
        attemptCount: 1,
        status: "succeeded",
      });
      expect(await readable(scan)).toEqual(EVERYTHING_READABLE);
    },
  );

  test("leaves the run alone once another worker holds it", async () => {
    const scan = await seedScan();
    const lifecycle = new AbortController();
    const { recognize } = recognizer(async (signal) => {
      await takeOver(scan);
      lifecycle.abort();
      signal.throwIfAborted();
    });

    await rejectionOf(deliver(scan, recognize, lifecycle.signal));

    expect(await storedRun(scan)).toMatchObject({
      attemptCount: 1,
      claimedBy: SUCCESSOR,
      status: "running",
    });
  });
});

describe("a worker whose run was taken over", () => {
  const heldBySuccessor = { claimedBy: SUCCESSOR, status: "running" };

  test("stops reading at its next lease renewal", async () => {
    const scan = await seedScan();
    const told = Promise.withResolvers<undefined>();
    const { recognize } = recognizer(async (signal) => {
      await takeOver(scan);
      signal.addEventListener("abort", () => {
        told.resolve(undefined);
      });
      jest.advanceTimersByTime(LEASE_HEARTBEAT_MS);
      await told.promise;
      signal.throwIfAborted();
    });

    jest.useFakeTimers();
    try {
      expect(await rejectionOf(deliver(scan, recognize))).toMatchObject({
        name: "AbortError",
      });
    } finally {
      jest.useRealTimers();
    }

    expect(await storedRun(scan)).toMatchObject(heldBySuccessor);
    expect(await readable(scan)).toEqual(NOTHING_READABLE);
  });

  test("saves nothing it read", async () => {
    const scan = await seedScan();
    const { recognize } = recognizer(async () => await takeOver(scan));

    await deliver(scan, recognize);

    expect(await storedRun(scan)).toMatchObject(heldBySuccessor);
    expect(await readable(scan)).toEqual(NOTHING_READABLE);
  });

  test("records no failure of its own", async () => {
    const scan = await seedScan();
    const failure = new Error("The reader crashed");
    const { recognize } = recognizer(async () => {
      await takeOver(scan);
      throw failure;
    });

    // Unsettled, so the job-level handler is the one to report it.
    expect(await rejectionOf(deliver(scan, recognize))).toBe(failure);

    expect(await storedRun(scan)).toMatchObject({
      ...heldBySuccessor,
      errorCode: null,
    });
  });

  test("stores no PDF once it lost the run", async () => {
    const scan = await seedScan();
    // The recognizer is replaced, so this is the read that starts the PDF.
    const hold = store.holdNext({
      method: "GET",
      keyIncludes: scan.content.id,
    });
    const delivered = deliver(scan);
    await hold.reached;
    await takeOver(scan);
    hold.release();
    await delivered;

    expect(await storedRun(scan)).toMatchObject(heldBySuccessor);
    expect(store.requests.filter(({ method }) => method === "PUT")).toEqual([]);
    expect(await pdfCleanups(scan)).toBe(0);
  });
});

describe("a PDF still being stored", () => {
  test.each([
    { event: "another worker takes the run over", happen: takeOver },
    {
      event: "the matter is being deleted",
      happen: async (scan: Scan) => await setMatterStatus(scan, "deleting"),
    },
  ])("is left to the cleanup when $event", async ({ happen }) => {
    const scan = await seedScan();
    const hold = store.holdNext({
      method: "PUT",
      keyIncludes: scan.searchablePdfKey,
    });
    const delivered = deliver(scan);
    await hold.reached;
    // A worker that dies here leaves the file to the cleanup as well.
    expect(await pdfCleanups(scan)).toBe(1);
    await happen(scan);
    hold.release();
    await delivered;

    expect((await storedRun(scan))?.status).toBe("running");
    expect(await pdfCleanups(scan)).toBe(1);
    expect((await readable(scan)).searchable).toBe(false);
  });
});

describe("a scan whose searchable PDF could not be made", () => {
  test("is retried when its source cannot be fetched a second time", async () => {
    const scan = await seedScan();
    // The recognizer read the file; the store then has an outage.
    const { recognize } = recognizer(async () => {
      store.failNext({
        code: "InternalError",
        method: "GET",
        status: 500,
        times: 10,
      });
      await Promise.resolve();
    });

    const reported = await rejectionOf(deliver(scan, recognize));

    expect(reported).toBeInstanceOf(DocumentProcessingRunSettledError);
    const failed = (await storedRun(scan)) ?? panic("The run is kept");
    expect(failed).toMatchObject({
      attemptCount: 1,
      claimedBy: null,
      errorCode: "searchable_pdf_failed",
      status: "failed",
    });
    expect(failed.nextAttemptAt).not.toBeNull();
    expect((await readable(scan)).searchable).toBe(false);
    // Reported once, as an attempt that will be repeated.
    handleDocumentProcessingFailure({
      error: reported,
      job: { data: { runId: scan.runId } },
    });
    expect(
      logs.records
        .filter(({ attributes }) => attributes?.["runId"] === scan.runId)
        .map(({ attributes, message }) => ({
          attempt: attributes?.["attempt"],
          errorCode: attributes?.["errorCode"],
          message,
        })),
    ).toEqual([
      {
        attempt: "1",
        errorCode: "searchable_pdf_failed",
        message: "document_processing.attempt_failed",
      },
    ]);
  });
});

type Dependencies = DocumentProcessingReconciliationDependencies;

/** One pass of the sweep that finishes runs whose text is stored but not indexed. */
const replayFailedIndexes = async (indexEntity: Dependencies["indexEntity"]) =>
  await (
    createDocumentProcessingReconciliationPhases({
      broadcastWorkspaceResourceUpdated: () => undefined,
      database,
      enqueueDocumentDeadlineScout: async () => undefined,
      enqueueDocumentProcessingRun: async () => undefined,
      indexEntity,
      now: () => 0,
      readRepairScanCursor: async () => null,
      readyRepairCursor: async () => undefined,
      repairPassMemo: createRepairPassMemo(),
      writeRepairScanCursor: async () => true,
    }).find(({ name }) => name === "reindex") ??
    panic("The reindex phase is declared")
  ).run();

describe("a scan that was read but could not be indexed", () => {
  // Replays take the oldest due runs of the whole table.
  beforeEach(async () => {
    await testDb.delete(documentProcessingRuns);
  });

  const setRun = async ({ runId }: Scan, change: Partial<Run>) =>
    await testDb
      .update(documentProcessingRuns)
      .set(change)
      .where(eq(documentProcessingRuns.id, runId));

  const setTextSource = async (
    { entityId }: Scan,
    source: Partial<typeof extractedContent.$inferInsert>,
  ) =>
    await testDb
      .update(extractedContent)
      .set(source)
      .where(eq(extractedContent.entityId, entityId));

  /** Read for real; the search write fails; the retry is due. */
  const seedUnindexed = async () => {
    const scan = await seedScan();
    // Search indexing cannot read its rows through the plain test client.
    await rejectionOf(
      processDocumentProcessingRun(
        asTestRaw<typeof rootDb>(testDb),
        scan.runId,
        new AbortController().signal,
        { recognizePdfText: recognizer().recognize },
      ),
    );
    expect(await storedRun(scan)).toMatchObject({
      attemptCount: 1,
      errorCode: "search_index_failed",
      status: "failed",
    });
    expect(await readable(scan)).toEqual({
      ...EVERYTHING_READABLE,
      searchable: false,
    });
    await setRun(scan, { nextAttemptAt: new Date("2026-11-01T00:00:00Z") });
    return scan;
  };

  const LEGACY_SOURCE = {
    sourceEntityVersionId: null,
    sourceFieldId: null,
    sourceFileId: null,
    sourceSha256Hex: null,
  };

  test("is indexed by the sweep without being read again", async () => {
    const scan = await seedUnindexed();

    const swept = await replayFailedIndexes(async (entityId) => {
      await indexEntityProjection(database, { entityId, lookup: "now" });
    });

    expect(swept).toEqual({ count: 1, hasMore: false });
    expect(await readable(scan)).toEqual(EVERYTHING_READABLE);
    expect(await storedRun(scan)).toMatchObject({
      attemptCount: 2,
      claimedBy: null,
      errorCode: null,
      nextAttemptAt: null,
      status: "succeeded",
    });
  });

  test.each([
    {
      text: "came from another file of the current version",
      change: async (scan: Scan) => {
        const fieldId = createSafeId<"field">();
        const propertyId = createSafeId<"property">();
        const fileId = Bun.randomUUIDv7();
        const sha256Hex = "c".repeat(64);
        await testDb.insert(properties).values({
          id: propertyId,
          workspaceId: scan.workspaceId,
          name: "Příloha",
          content: { type: "file", version: 1 },
          tool: { type: "manual-input", version: 1 },
          status: "fresh",
          kinds: ["document"],
        });
        await testDb.insert(fields).values({
          id: fieldId,
          workspaceId: scan.workspaceId,
          entityVersionId: scan.entityVersionId,
          propertyId,
          content: { ...scan.content, id: fileId, sha256Hex },
        });
        await setTextSource(scan, {
          sourceFieldId: fieldId,
          sourceFileId: fileId,
          sourceSha256Hex: sha256Hex,
        });
      },
    },
    {
      text: "was stored before sources were recorded",
      change: async (scan: Scan) => await setTextSource(scan, LEGACY_SOURCE),
    },
    {
      text: "belongs to a run without a schedule",
      change: async (scan: Scan) => await setRun(scan, { nextAttemptAt: null }),
    },
  ])("is indexed when its text $text", async ({ change }) => {
    const scan = await seedUnindexed();
    await change(scan);
    const indexed: SafeId<"entity">[] = [];

    await replayFailedIndexes(async (entityId) => {
      indexed.push(entityId);
    });

    expect(indexed).toEqual([scan.entityId]);
    expect((await storedRun(scan))?.status).toBe("succeeded");
  });

  test.each([
    {
      reason: "its file was replaced",
      change: async (scan: Scan) =>
        await replaceFile(scan, { sha256Hex: "b".repeat(64) }),
    },
    {
      reason: "its text names no file",
      change: async (scan: Scan) =>
        await setTextSource(scan, { sourceFileId: null }),
    },
    { reason: "a newer version replaced it", change: withdrawVersion },
    {
      reason: "its matter is being deleted",
      change: async (scan: Scan) => await setMatterStatus(scan, "deleting"),
    },
    {
      reason: "every attempt is used",
      change: async (scan: Scan) => await setRun(scan, { attemptCount: 5 }),
    },
    {
      reason: "its retry is not due",
      change: async (scan: Scan) =>
        await setRun(scan, { nextAttemptAt: new Date("2099-01-01T00:00:00Z") }),
    },
  ])("is not indexed when $reason", async ({ change }) => {
    const scan = await seedUnindexed();
    await change(scan);
    const before = await storedRun(scan);
    const indexed: SafeId<"entity">[] = [];

    const swept = await replayFailedIndexes(async (entityId) => {
      indexed.push(entityId);
    });

    expect(swept).toEqual({ count: 0, hasMore: false });
    expect(indexed).toEqual([]);
    expect(await storedRun(scan)).toEqual(before);
  });

  test("goes back to waiting, for longer, when indexing fails again", async () => {
    const scan = await seedUnindexed();
    const failing = async () => {
      await Promise.reject(new TypeError("The index refused the document"));
    };

    const swept = await replayFailedIndexes(failing);

    expect(swept).toEqual({ count: 0, hasMore: true });
    const failed = (await storedRun(scan)) ?? panic("The run is kept");
    expect(failed).toMatchObject({
      attemptCount: 2,
      claimedBy: null,
      errorCode: "search_index_failed",
      errorMessage: "The index refused the document",
      status: "failed",
    });
    expect(failed.nextAttemptAt?.getTime()).toBeGreaterThan(
      failed.errorAt?.getTime() ?? Number.POSITIVE_INFINITY,
    );
    // Not due yet, so the next sweep leaves it alone.
    expect(await replayFailedIndexes(failing)).toEqual({
      count: 0,
      hasMore: false,
    });
  });

  test("waits its turn: a sweep takes four and says there are more", async () => {
    const scans: Scan[] = [];
    for (let index = 0; index < 5; index += 1) {
      scans.push(await seedUnindexed());
    }
    const indexed: SafeId<"entity">[] = [];
    const sweep = async () =>
      await replayFailedIndexes(async (entityId) => {
        indexed.push(entityId);
      });

    expect(await sweep()).toEqual({ count: 4, hasMore: true });
    expect(await sweep()).toEqual({ count: 1, hasMore: false });
    expect(indexed.toSorted()).toEqual(
      scans.map(({ entityId }) => entityId).toSorted(),
    );
  });
});

describe("handing queued runs to the worker", () => {
  test("new scans go before retries, and a run already handed over is not repeated", async () => {
    await testDb.delete(documentProcessingRuns);
    const retry = await seedScan({
      attemptCount: 1,
      createdAt: new Date("2026-11-01T00:00:00Z"),
      nextAttemptAt: new Date("2026-11-01T01:00:00Z"),
    });
    const fresh = await seedScan();
    const handedOver: SafeId<"documentProcessingRun">[] = [];
    const dispatchOne = async () =>
      await dispatchQueuedDocumentProcessingRuns({
        database,
        enqueue: async (runId) => {
          handedOver.push(runId);
        },
        limit: 1,
        selection: { kind: "ocr", scheduledRetriesOnly: false },
      });

    await dispatchOne();
    expect(handedOver).toEqual([fresh.runId]);
    await dispatchOne();
    expect(handedOver).toEqual([fresh.runId, retry.runId]);
    await dispatchOne();
    expect(handedOver).toEqual([fresh.runId, retry.runId]);
  });
});

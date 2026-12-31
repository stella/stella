import { panic, Result } from "better-result";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { DOCUMENT_OCR_AVAILABILITY } from "@stll/api-contract/document-ocr-availability";
import type { DocumentOcrAvailability } from "@stll/api-contract/document-ocr-availability";
import { DOCX_MIME_TYPE, PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { WORKSPACE_STATUS } from "@stll/api-contract/workspace-status";

import type { rootDb } from "@/api/db/root";
import {
  auditLogs,
  documentProcessingRuns,
  entities,
  entityVersions,
  extractedContent,
  fields,
  properties,
  workspaces,
} from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import { requestManualOcrHandler } from "@/api/handlers/entities/ocr/create";
import { createAuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  DOCUMENT_OCR_PROCESSOR_VERSION,
  DOCUMENT_PROCESSING_MAX_ATTEMPTS,
} from "@/api/lib/document-processing-contract";
import { persistManualOcrRun } from "@/api/lib/document-processing-request";
import { changedRows } from "@/api/tests/helpers/changed-rows";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { applicationRoleDatabase } from "@/api/tests/helpers/test-transaction";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

type Run = typeof documentProcessingRuns.$inferInsert;
type FileContent = Extract<
  (typeof fields.$inferSelect)["content"],
  { type: "file" }
>;

const CLAIMED_AT = new Date("2026-08-08T12:00:00.000Z");

let database: TestDatabase;
let ids: TestIds;

// timeout: migrates and seeds the shared test database on a first run.
beforeAll(async () => {
  database = await getTestDb();
}, 120_000);

afterAll(async () => {
  await releaseTestDb();
});

const scan = (change: Partial<FileContent> = {}): FileContent => ({
  encrypted: false,
  fileName: "scan.pdf",
  id: ids.fileObjectA1,
  mimeType: PDF_MIME_TYPE,
  pdfFileId: null,
  sha256Hex: "a".repeat(64),
  sizeBytes: 1024,
  type: "file",
  version: 1,
  ...change,
});

const storeScan = async (change: Partial<FileContent> = {}) => {
  await database
    .update(fields)
    .set({ content: scan(change) })
    .where(eq(fields.id, ids.fileFieldA1));
};

beforeEach(async () => {
  ids = createTestIds();
  await setupRlsTestData(database, ids);
  await database
    .delete(documentProcessingRuns)
    .where(eq(documentProcessingRuns.organizationId, ids.orgA));
  await database
    .delete(extractedContent)
    .where(eq(extractedContent.organizationId, ids.orgA));
  await storeScan();
});

type AskOptions = {
  availability?: DocumentOcrAvailability;
  /** What someone else commits between the check of the file and the request. */
  meanwhile?: () => Promise<unknown>;
};

/** A member asks for the text of the document's scan. */
const ask = async ({
  availability = DOCUMENT_OCR_AVAILABILITY.live,
  meanwhile,
}: AskOptions = {}) =>
  await Result.gen(() =>
    requestManualOcrHandler({
      entityId: ids.entityA1,
      fieldId: ids.fileFieldA1,
      organizationId: ids.orgA,
      persistRun: async (options) => {
        await meanwhile?.();
        return await persistManualOcrRun({
          ...options,
          db: asTestRaw<Pick<typeof rootDb, "transaction">>(database),
        });
      },
      readAvailability: async () => await Promise.resolve(availability),
      recordAuditEvent: createAuditRecorder({
        organizationId: ids.orgA,
        request: new Request("https://example.test/ocr"),
        server: null,
        userId: ids.userA1,
        workspaceId: ids.wsA1,
      }),
      safeDb: createSafeDb(
        applicationRoleDatabase(database),
        [ids.wsA1],
        ids.orgA,
        ids.userA1,
      ),
      userId: ids.userA1,
      workspaceId: ids.wsA1,
    }),
  );

/** A run for the scan; only its request, its state and its claim vary. */
const storeRun = async (
  values: Partial<Run>,
): Promise<SafeId<"documentProcessingRun">> => {
  const id = createSafeId<"documentProcessingRun">();
  await database.insert(documentProcessingRuns).values({
    entityId: ids.entityA1,
    entityVersionId: ids.entityVersionA1,
    fieldId: ids.fileFieldA1,
    id,
    kind: "ocr",
    organizationId: ids.orgA,
    processorVersion: DOCUMENT_OCR_PROCESSOR_VERSION,
    requestSource: "upload",
    sourceFileId: ids.fileObjectA1,
    sourceSha256Hex: "a".repeat(64),
    workspaceId: ids.wsA1,
    ...values,
  });
  return id;
};

const readRuns = async () =>
  await database
    .select({
      attempts: documentProcessingRuns.attemptCount,
      claimedAt: documentProcessingRuns.claimedAt,
      claimedBy: documentProcessingRuns.claimedBy,
      errorCode: documentProcessingRuns.errorCode,
      id: documentProcessingRuns.id,
      nextAttemptAt: documentProcessingRuns.nextAttemptAt,
      requestedBy: documentProcessingRuns.requestedBy,
      source: documentProcessingRuns.requestSource,
      status: documentProcessingRuns.status,
    })
    .from(documentProcessingRuns)
    .where(eq(documentProcessingRuns.organizationId, ids.orgA))
    .orderBy(documentProcessingRuns.id);

const requestsOnRecord = async () =>
  await database
    .select({ metadata: auditLogs.metadata, userId: auditLogs.userId })
    .from(auditLogs)
    .where(eq(auditLogs.resourceId, ids.entityA1));

test.each([DOCUMENT_OCR_AVAILABILITY.live, DOCUMENT_OCR_AVAILABILITY.batched])(
  "a PDF known only by its name is queued and the answer says when it runs ($type)",
  async (availability) => {
    await storeScan({ mimeType: "application/octet-stream" });

    const asked = (await ask({ availability })).unwrap();

    const runs = await readRuns();
    expect(runs).toEqual([
      {
        attempts: 0,
        claimedAt: null,
        claimedBy: null,
        errorCode: null,
        id: asked.runId,
        nextAttemptAt: null,
        requestedBy: ids.userA1,
        source: "manual",
        status: "queued",
      },
    ]);
    expect(asked).toEqual({
      availability,
      outcome: "queued",
      runId: asked.runId,
    });
    expect(await requestsOnRecord()).toEqual([
      {
        metadata: expect.objectContaining({
          fieldId: ids.fileFieldA1,
          operation: "ocr",
          runId: asked.runId,
        }),
        userId: ids.userA1,
      },
    ]);
  },
);

test("nothing is queued where no text recognition runs", async () => {
  const { changes, result } = await changedRows(database, {
    act: async () =>
      await ask({ availability: DOCUMENT_OCR_AVAILABILITY.unconfigured }),
  });

  expect(result).toMatchObject({
    status: "error",
    error: { retryable: true, status: 503 },
  });
  expect(changes).toEqual({});
});

test.each([
  {
    document: "a Word file",
    refusal: { message: "File must be a PDF", status: 400 },
    prepare: async () => {
      await storeScan({ fileName: "contract.docx", mimeType: DOCX_MIME_TYPE });
    },
  },
  {
    document: "a protected PDF",
    refusal: { message: "Encrypted PDFs cannot be processed", status: 400 },
    prepare: async () => {
      await storeScan({ encrypted: true });
    },
  },
  {
    document: "a locked document",
    refusal: { message: "Entity is read-only", status: 409 },
    prepare: async () => {
      await database
        .update(entities)
        .set({ readOnly: true })
        .where(eq(entities.id, ids.entityA1));
    },
  },
  {
    document: "a withdrawn version",
    refusal: { message: "Document file not found", status: 404 },
    prepare: async () => {
      await database
        .update(entityVersions)
        .set({ deletedAt: CLAIMED_AT })
        .where(eq(entityVersions.id, ids.entityVersionA1));
    },
  },
])("$document is refused", async ({ prepare, refusal }) => {
  await prepare();

  const { changes, result } = await changedRows(database, {
    act: async () => await ask(),
  });

  expect(result).toMatchObject({ status: "error", error: refusal });
  expect(changes).toEqual({});
});

const moveToNewVersion = async () => {
  const versionId = createSafeId<"entityVersion">();
  await database.insert(entityVersions).values({
    entityId: ids.entityA1,
    id: versionId,
    versionNumber: 2,
    workspaceId: ids.wsA1,
  });
  await database
    .update(entities)
    .set({ currentVersionId: versionId })
    .where(eq(entities.id, ids.entityA1));
};

test.each([
  {
    change: "its file was replaced",
    meanwhile: async () => {
      await storeScan({ sha256Hex: "b".repeat(64) });
    },
  },
  { change: "a new version was saved", meanwhile: moveToNewVersion },
  {
    change: "it was locked",
    meanwhile: async () => {
      await database
        .update(entities)
        .set({ readOnly: true })
        .where(eq(entities.id, ids.entityA1));
    },
  },
  {
    change: "its matter was archived",
    meanwhile: async () => {
      await database
        .update(workspaces)
        .set({ status: WORKSPACE_STATUS.archived })
        .where(eq(workspaces.id, ids.wsA1));
    },
  },
])(
  "a document is not queued when $change after the check",
  async ({ meanwhile }) => {
    expect(await ask({ meanwhile })).toMatchObject({
      status: "error",
      error: {
        message: "Document version changed; retry the request",
        status: 409,
      },
    });
    expect(await readRuns()).toEqual([]);
    expect(await requestsOnRecord()).toEqual([]);
  },
);

/** The text already stored for the document: none, this scan's or another's. */
type StoredText = "none" | "this file" | "another file";

const storeText = async (text: StoredText, charCount = 10) => {
  if (text === "none") {
    return;
  }
  await database.insert(extractedContent).values({
    charCount,
    ciphertext: Buffer.from("ciphertext"),
    entityId: ids.entityA1,
    extractedAt: CLAIMED_AT,
    iv: Buffer.from("iv"),
    organizationId: ids.orgA,
    sourceEntityVersionId: ids.entityVersionA1,
    sourceFieldId: ids.fileFieldA1,
    sourceFileId: ids.fileObjectA1,
    sourceSha256Hex: (text === "this file" ? "a" : "b").repeat(64),
    workspaceId: ids.wsA1,
  });
};

/** The run goes on as it is, under its worker and with its attempts. */
const KEPT = "kept";
/** The run starts over, with no worker and no attempts used. */
const ANEW = "anew";

type EarlierRun = {
  source: NonNullable<Run["requestSource"]>;
  status: NonNullable<Run["status"]>;
  /** How often it was tried; twice where it makes no difference. */
  attempts?: number;
  /** Why it ended, if it ended badly. */
  errorCode?: string;
  text: StoredText;
  becomes: typeof KEPT | typeof ANEW;
};

const EARLIER_RUNS = (
  [
    ...(["queued", "running"] as const).map(
      (status) =>
        ({ becomes: KEPT, source: "manual", status, text: "none" }) as const,
    ),
    ...(["upload", "repair"] as const).flatMap((source) => [
      { becomes: KEPT, source, status: "queued", text: "none" } as const,
      { becomes: KEPT, source, status: "running", text: "none" } as const,
      { becomes: KEPT, source, status: "running", text: "this file" } as const,
      {
        becomes: ANEW,
        source,
        status: "running",
        text: "another file",
      } as const,
    ]),
    { becomes: ANEW, source: "upload", status: "succeeded", text: "none" },
    {
      becomes: ANEW,
      source: "upload",
      status: "succeeded",
      text: "another file",
    },
    // A failed run starts over however often it was tried before.
    ...(["manual", "upload", "repair"] as const).flatMap((source) =>
      [
        DOCUMENT_PROCESSING_MAX_ATTEMPTS - 1,
        DOCUMENT_PROCESSING_MAX_ATTEMPTS + 1,
      ].map(
        (attempts) =>
          ({
            attempts,
            becomes: ANEW,
            errorCode: "search_index_failed",
            source,
            status: "failed",
            text: "none",
          }) as const,
      ),
    ),
    ...[
      "policy_disabled",
      "manual_selection_superseded",
      "source_superseded",
      "workspace_unavailable",
    ].map(
      (errorCode) =>
        ({
          becomes: ANEW,
          errorCode,
          source: "upload",
          status: "cancelled",
          text: "none",
        }) as const,
    ),
  ] satisfies EarlierRun[]
).map((run: EarlierRun) => ({
  ...run,
  attempts: run.attempts ?? 2,
  state:
    run.errorCode === undefined
      ? run.status
      : `${run.status}, ${run.errorCode}`,
}));

test.each(EARLIER_RUNS)(
  "asked again: a run from $source ($state, $attempts attempts), with text of $text, is $becomes",
  async ({ attempts, becomes, errorCode, source, status, text }) => {
    const errorOf = errorCode ?? null;
    const claimedBy = status === "running" ? "worker_1" : null;
    const id = await storeRun({
      attemptCount: attempts,
      claimedAt: claimedBy === null ? null : CLAIMED_AT,
      claimedBy,
      errorCode: errorOf,
      requestedBy: source === "manual" ? ids.userAdmin : null,
      requestSource: source,
      status,
    });
    await storeText(text);

    expect((await ask()).unwrap()).toEqual({
      availability: DOCUMENT_OCR_AVAILABILITY.live,
      outcome: "queued",
      runId: id,
    });

    const [run, ...others] = await readRuns();
    expect(others).toEqual([]);
    expect(run).toMatchObject(
      becomes === KEPT
        ? { attempts, claimedBy, errorCode: errorOf, status }
        : { attempts: 0, claimedBy: null, errorCode: null, status: "queued" },
    );
    expect(await requestsOnRecord()).toMatchObject([
      { metadata: { runId: id }, userId: ids.userA1 },
    ]);
    expect(run?.source).toBe("manual");
    // A colleague's open request stays theirs; everything else now belongs
    // to the person asking.
    expect(run?.requestedBy).toBe(
      source === "manual" && becomes === KEPT ? ids.userAdmin : ids.userA1,
    );
  },
);

test("a scan whose text is stored is not read again", async () => {
  const id = await storeRun({ attemptCount: 1, status: "succeeded" });
  await storeText("this file");
  const before = await readRuns();

  expect((await ask()).unwrap()).toEqual({
    outcome: "already_processed",
    runId: id,
  });
  expect(await readRuns()).toEqual(before);
});

test("a scan read without a result is read again when its stored text is empty", async () => {
  const id = await storeRun({ attemptCount: 1, status: "succeeded" });
  await storeText("this file", 0);

  expect((await ask()).unwrap()).toMatchObject({
    outcome: "queued",
    runId: id,
  });
});

test("asking for one file ends the other open requests for the version, and no other work", async () => {
  const otherProperty = createSafeId<"property">();
  await database.insert(properties).values({
    content: { type: "file", version: 1 },
    id: otherProperty,
    kinds: ["document"],
    name: "Exhibits",
    status: "fresh",
    system: false,
    tool: { type: "manual-input", version: 1 },
    workspaceId: ids.wsA1,
  });
  const otherField = createSafeId<"field">();
  await database.insert(fields).values({
    content: scan({ id: Bun.randomUUIDv7() }),
    entityVersionId: ids.entityVersionA1,
    id: otherField,
    propertyId: otherProperty,
    workspaceId: ids.wsA1,
  });
  const open = async (values: Partial<Run>) =>
    await storeRun({
      claimedAt: CLAIMED_AT,
      claimedBy: "worker_1",
      fieldId: otherField,
      requestSource: "manual",
      sourceFileId: Bun.randomUUIDv7(),
      status: "running",
      ...values,
    });
  const superseded = [
    await open({}),
    await open({
      claimedAt: null,
      claimedBy: null,
      nextAttemptAt: CLAIMED_AT,
      status: "queued",
    }),
  ];
  const earlierVersion = createSafeId<"entityVersion">();
  await database.insert(entityVersions).values({
    entityId: ids.entityA1,
    id: earlierVersion,
    versionNumber: 2,
    workspaceId: ids.wsA1,
  });
  const untouched = [
    await open({ entityVersionId: earlierVersion }),
    await open({ requestSource: "upload" }),
    await open({ claimedAt: null, claimedBy: null, status: "succeeded" }),
    await open({ kind: "native-extraction" }),
    await open({
      entityId: ids.entityA2,
      entityVersionId: ids.entityVersionA2,
      fieldId: ids.fieldA2,
      workspaceId: ids.wsA2,
    }),
  ];
  const before = await readRuns();

  const { runId } = (await ask()).unwrap();

  const after = new Map((await readRuns()).map((run) => [run.id, run]));
  for (const id of superseded) {
    expect(after.get(id)).toMatchObject({
      claimedAt: null,
      claimedBy: null,
      errorCode: "manual_selection_superseded",
      nextAttemptAt: null,
      status: "cancelled",
    });
  }
  for (const id of untouched) {
    expect(after.get(id)).toEqual(
      before.find((run) => run.id === id) ?? panic("The run was not stored"),
    );
  }
  expect(after.get(runId)?.status).toBe("queued");
  expect(after.size).toBe(before.length + 1);
});

import { Result } from "better-result";
import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { eq } from "drizzle-orm";

import { DOCX_MIME_TYPE, PDF_MIME_TYPE } from "@stll/api-contract/mime-types";

import { organization } from "@/api/db/auth-schema";
import type { rootDb } from "@/api/db/root";
import {
  documentProcessingRuns,
  entities,
  entityVersions,
  fields,
  properties,
  workspaces,
} from "@/api/db/schema";
import type { FieldContent } from "@/api/db/schema-validators";
import { createSafeId } from "@/api/lib/branded-types";
import {
  DOCUMENT_NATIVE_EXTRACTION_PROCESSOR_VERSION,
  DOCUMENT_SOURCE_FAILURE_CODE,
} from "@/api/lib/document-processing-contract";
import {
  fileReading,
  pdfReading,
} from "@/api/lib/document-understanding/layers";
import { recordDocumentStructure } from "@/api/lib/document-understanding/record-structure";
import { censusDocumentStructurePage } from "@/api/lib/document-understanding/structure-census";
import { executeStructureRun } from "@/api/lib/document-understanding/structure-run";
import type { StructureRunDependencies } from "@/api/lib/document-understanding/structure-run";
import {
  EXTRACTION_WORKER_ERROR_CODE,
  ExtractionWorkerError,
  type ExtractionWorkerErrorCode,
} from "@/api/lib/errors/tagged-errors";
import { createFileKey } from "@/api/lib/file-key";
import { LIMITS } from "@/api/lib/limits";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { testScannedFile } from "@/api/tests/helpers/scanned-file";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

let db: TestDatabase;
let database: typeof rootDb;
const organizationId = mintAuthProviderId<"organization">();
const CREATED_AT = new Date("2026-11-20T09:00:00Z");
const FAILED_AT = new Date("2026-11-20T09:05:00Z");
let fileSequence = 0;

const seedDocument = async (
  overrides: Partial<Extract<FieldContent, { type: "file" }>> = {},
) => {
  const workspaceId = createSafeId<"workspace">();
  const propertyId = createSafeId<"property">();
  const entityId = createSafeId<"entity">();
  const entityVersionId = createSafeId<"entityVersion">();
  const fieldId = createSafeId<"field">();
  const content: Extract<FieldContent, { type: "file" }> = {
    type: "file",
    version: 1,
    id: Bun.randomUUIDv7(),
    sha256Hex: (++fileSequence).toString(16).padStart(64, "c"),
    fileName: "Znalecký posudek.pdf",
    mimeType: PDF_MIME_TYPE,
    sizeBytes: 4096,
    encrypted: false,
    pdfFileId: null,
    ...overrides,
  };
  await db.insert(workspaces).values({
    id: workspaceId,
    organizationId,
    name: "Náhrada škody Vršovice",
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
  await db.insert(entities).values({
    id: entityId,
    workspaceId,
    kind: "document",
    name: content.fileName,
  });
  await db.insert(entityVersions).values({
    id: entityVersionId,
    entityId,
    workspaceId,
    versionNumber: 1,
    createdAt: CREATED_AT,
  });
  await db
    .update(entities)
    .set({ currentVersionId: entityVersionId })
    .where(eq(entities.id, entityId));
  await db
    .insert(fields)
    .values({ id: fieldId, workspaceId, entityVersionId, propertyId, content });
  return {
    content,
    run: {
      entityId,
      entityVersionId,
      fieldId,
      organizationId,
      sourceFileId: content.id,
      sourceSha256Hex: content.sha256Hex,
      workspaceId,
    },
  };
};

type Document = Awaited<ReturnType<typeof seedDocument>>;

/** The file's extraction run, failed with `errorCode`. */
const insertFailedExtraction = async (
  { run }: Document,
  {
    errorCode,
    nextAttemptAt,
  }: { errorCode: string; nextAttemptAt: Date | null },
) =>
  await db.insert(documentProcessingRuns).values({
    ...run,
    id: createSafeId<"documentProcessingRun">(),
    attemptCount: 1,
    errorAt: FAILED_AT,
    errorCode,
    finishedAt: nextAttemptAt === null ? FAILED_AT : null,
    kind: "native-extraction",
    nextAttemptAt,
    processorVersion: DOCUMENT_NATIVE_EXTRACTION_PROCESSOR_VERSION,
    requestSource: "upload",
    status: "failed",
  });

const workerError = (code: ExtractionWorkerErrorCode) =>
  new ExtractionWorkerError({
    code,
    message: "The structure could not be read",
    exitCode: code === EXTRACTION_WORKER_ERROR_CODE.parser ? 1 : null,
    mimeType: PDF_MIME_TYPE,
    sizeBytes: 4096,
    termination: null,
    workerErrorClass: null,
  });

const spies = () => {
  const readSource = mock<StructureRunDependencies["readSource"]>(
    async ({ mimeType }) =>
      testScannedFile({
        bytes: new TextEncoder().encode("%PDF-1.7").buffer,
        mimeType,
      }),
  );
  const readStructure = mock<StructureRunDependencies["readStructure"]>(
    async () =>
      Result.ok(pdfReading({ pageCount: 2, pageHasText: () => true })),
  );
  const recordStructure = mock<StructureRunDependencies["recordStructure"]>(
    recordDocumentStructure,
  );
  return { readSource, readStructure, recordStructure };
};

const execute = async (
  { content, run }: Document,
  dependencies: StructureRunDependencies,
) =>
  await executeStructureRun({
    database,
    dependencies,
    lifecycleSignal: new AbortController().signal,
    run,
    source: {
      content,
      currentVersionId: run.entityVersionId,
      entityReadOnly: false,
      fieldEntityVersionId: run.entityVersionId,
      versionDeletedAt: null,
    },
  });

beforeAll(async () => {
  db = await getTestDb();
  database = asTestRaw<typeof rootDb>(db);
  await db.insert(organization).values({
    id: organizationId,
    name: "Advokátní kancelář Hrubý Vaněk",
    slug: organizationId,
    createdAt: new Date("2026-11-01T00:00:00Z"),
  });
});

afterAll(async () => {
  await deleteOrganizationsForTest(db, [organizationId]);
  await releaseTestDb();
});

describe("the source a structure run reads", () => {
  test("is read within the run's organization and workspace", async () => {
    const document = await seedDocument();
    const dependencies = spies();

    expect((await execute(document, dependencies)).unwrap()).toBe("recorded");
    expect(dependencies.readSource.mock.calls).toEqual([
      [
        {
          key: createFileKey({
            organizationId,
            workspaceId: document.run.workspaceId,
            fileId: document.content.id,
            mimeType: PDF_MIME_TYPE,
          }),
          mimeType: PDF_MIME_TYPE,
          scope: { organizationId, workspaceId: document.run.workspaceId },
          signal: expect.any(AbortSignal),
        },
      ],
    ]);
  });

  test("keeps both its scope and its byte limit for a PDF rendition", async () => {
    const pdfFileId = Bun.randomUUIDv7();
    const document = await seedDocument({
      fileName: "Místo nehody.png",
      mimeType: "image/png",
      pdfFileId,
    });
    const dependencies = spies();

    expect((await execute(document, dependencies)).unwrap()).toBe("recorded");
    expect(dependencies.readSource.mock.calls.at(0)?.[0]).toMatchObject({
      key: createFileKey({
        organizationId,
        workspaceId: document.run.workspaceId,
        fileId: pdfFileId,
        mimeType: PDF_MIME_TYPE,
      }),
      maxBytes: LIMITS.fileDerivativePdfMaxBytes,
      scope: { organizationId, workspaceId: document.run.workspaceId },
    });
  });
});

describe("a file its parser refuses", () => {
  test("is recorded unreadable without opening it once its extraction failed for good", async () => {
    const document = await seedDocument();
    await insertFailedExtraction(document, {
      errorCode: DOCUMENT_SOURCE_FAILURE_CODE.parserFailed,
      nextAttemptAt: null,
    });
    const census = async () =>
      await censusDocumentStructurePage({
        afterFieldId: null,
        db: database,
        settledBefore: new Date("2026-11-30T09:00:00Z"),
        size: 10,
        workspaceId: document.run.workspaceId,
      });
    expect((await census()).runIds).toHaveLength(1);

    const dependencies = spies();
    expect((await execute(document, dependencies)).unwrap()).toBe("recorded");

    expect(dependencies.readSource).not.toHaveBeenCalled();
    expect(dependencies.recordStructure.mock.calls.at(0)?.[1]).toMatchObject({
      source: "none",
      structure: fileReading("unreadable"),
    });
    // The record is current: neither the run nor the census asks again.
    expect((await execute(document, dependencies)).unwrap()).toBe("current");
    expect((await census()).runIds).toEqual([]);
  });

  test.each([
    [
      "awaits another attempt",
      "parser_failed",
      new Date("2026-11-20T09:06:00Z"),
    ],
    ["failed for another reason", "processing_failed", null],
  ] as const)(
    "is still read while its extraction %s",
    async (_label, errorCode, nextAttemptAt) => {
      const document = await seedDocument();
      await insertFailedExtraction(document, { errorCode, nextAttemptAt });
      const dependencies = spies();

      expect((await execute(document, dependencies)).unwrap()).toBe("recorded");
      expect(dependencies.readSource).toHaveBeenCalledTimes(1);
    },
  );

  test("is recorded unreadable when only the structure reader refuses it", async () => {
    const document = await seedDocument({
      fileName: "Plná moc.docx",
      mimeType: DOCX_MIME_TYPE,
    });
    const dependencies = spies();
    dependencies.readStructure.mockImplementation(async () =>
      Result.err(workerError(EXTRACTION_WORKER_ERROR_CODE.parser)),
    );

    expect((await execute(document, dependencies)).unwrap()).toBe("recorded");
    expect(
      dependencies.recordStructure.mock.calls.at(0)?.[1].structure,
    ).toMatchObject(fileReading("unreadable"));
  });
});

test.each(
  Object.values(EXTRACTION_WORKER_ERROR_CODE).filter(
    (code) => code !== EXTRACTION_WORKER_ERROR_CODE.parser,
  ),
)(
  "%s says nothing about the file, so the run fails and records nothing",
  async (code) => {
    const document = await seedDocument();
    const dependencies = spies();
    dependencies.readStructure.mockImplementation(async () =>
      Result.err(workerError(code)),
    );

    const outcome = await execute(document, dependencies);

    expect(outcome.isErr() && outcome.error.code).toBe(code);
    expect(dependencies.recordStructure).not.toHaveBeenCalled();
  },
);

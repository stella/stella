import { Result } from "better-result";
import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { and, eq, inArray } from "drizzle-orm";

import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";

import { organization } from "@/api/db/auth-schema";
import type { rootDb } from "@/api/db/root";
import {
  documentProcessingRuns,
  documentUnderstandingRecords,
  entities,
  entityVersions,
  extractedContent,
  fields,
  properties,
  workspaces,
} from "@/api/db/schema";
import type { FieldContent } from "@/api/db/schema-validators";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { encryptContent } from "@/api/lib/content-encryption";
import { DOCUMENT_OCR_PROCESSOR_VERSION } from "@/api/lib/document-processing-contract";
import { pdfReading } from "@/api/lib/document-understanding/layers";
import { recordDocumentStructure } from "@/api/lib/document-understanding/record-structure";
import { censusDocumentStructurePage } from "@/api/lib/document-understanding/structure-census";
import { executeStructureRun } from "@/api/lib/document-understanding/structure-run";
import type { StructureRunDependencies } from "@/api/lib/document-understanding/structure-run";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { testScannedFile } from "@/api/tests/helpers/scanned-file";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

let db: TestDatabase;
const organizationId = mintAuthProviderId<"organization">();
const workspaceId = createSafeId<"workspace">();
const propertyId = createSafeId<"property">();
const CREATED_AT = new Date("2026-11-20T09:00:00Z");
const SETTLED_BEFORE = new Date("2026-11-30T09:00:00Z");
let fileSequence = 0;

type Document = {
  entityId: SafeId<"entity">;
  entityVersionId: SafeId<"entityVersion">;
  fieldId: SafeId<"field">;
  content: Extract<FieldContent, { type: "file" }>;
};

const fileContent = (
  overrides: Partial<Extract<FieldContent, { type: "file" }>> = {},
): Extract<FieldContent, { type: "file" }> => ({
  type: "file",
  version: 1,
  id: Bun.randomUUIDv7(),
  sha256Hex: (++fileSequence).toString(16).padStart(64, "a"),
  fileName: "Kupní smlouva.pdf",
  mimeType: PDF_MIME_TYPE,
  sizeBytes: 4096,
  encrypted: false,
  pdfFileId: null,
  ...overrides,
});

const seedDocument = async (
  content: Extract<FieldContent, { type: "file" }>,
): Promise<Document> => {
  const entityId = createSafeId<"entity">();
  const entityVersionId = createSafeId<"entityVersion">();
  const fieldId = createSafeId<"field">();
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
  await db.insert(fields).values({
    id: fieldId,
    workspaceId,
    entityVersionId,
    propertyId,
    content,
  });
  return { entityId, entityVersionId, fieldId, content };
};

const runOf = (document: Document) => ({
  entityId: document.entityId,
  entityVersionId: document.entityVersionId,
  fieldId: document.fieldId,
  organizationId,
  sourceFileId: document.content.id,
  sourceSha256Hex: document.content.sha256Hex,
  workspaceId,
});

const insertNativeRun = async (
  document: Document,
  status: "queued" | "succeeded",
) =>
  await db.insert(documentProcessingRuns).values({
    ...runOf(document),
    id: createSafeId<"documentProcessingRun">(),
    kind: "native-extraction",
    requestSource: "upload",
    status,
    ...(status === "succeeded" ? { finishedAt: CREATED_AT } : {}),
  });

const recordStructureFor = async (
  document: Document,
  sourceSha256Hex = document.content.sha256Hex,
) =>
  await recordDocumentStructure(
    asTestRaw<Parameters<typeof recordDocumentStructure>[0]>(db),
    {
      source: "native",
      structure: {
        ...pdfReading({ pageCount: 1, pageHasText: () => true }),
        format: PDF_MIME_TYPE,
        textCharCount: 12,
        textTruncated: false,
      },
      target: { ...runOf(document), sourceSha256Hex },
    },
  );

const structureRunsOf = async (documents: readonly Document[]) =>
  await db
    .select({ fieldId: documentProcessingRuns.fieldId })
    .from(documentProcessingRuns)
    .where(
      and(
        eq(documentProcessingRuns.kind, "structure"),
        inArray(
          documentProcessingRuns.fieldId,
          documents.map(({ fieldId }) => fieldId),
        ),
      ),
    );

/** One census pass over this test's matter, page by page. */
const censusAll = async () => {
  const runIds: SafeId<"documentProcessingRun">[] = [];
  let cursor: SafeId<"field"> | null = null;
  for (;;) {
    const page = await censusDocumentStructurePage({
      afterFieldId: cursor,
      db: asTestRaw<Pick<typeof rootDb, "insert" | "select">>(db),
      settledBefore: SETTLED_BEFORE,
      size: 2,
      workspaceId,
    });
    runIds.push(...page.runIds);
    if (page.scanned < 2) {
      return runIds;
    }
    cursor = page.nextCursor;
  }
};

/** Dependencies that record every file read; the structure write is real. */
const spyingDependencies = () => {
  const readSource = mock(async () =>
    testScannedFile({
      bytes: new TextEncoder().encode("%PDF-1.4").buffer,
      mimeType: PDF_MIME_TYPE,
    }),
  );
  const readStructure = mock(async () =>
    Result.ok(pdfReading({ pageCount: 2, pageHasText: () => true })),
  );
  return {
    readSource,
    readStructure,
    dependencies: asTestRaw<StructureRunDependencies>({
      readSource,
      readStructure,
      recordStructure: recordDocumentStructure,
    }),
  };
};

const currentSource = (document: Document) => ({
  content: document.content,
  currentVersionId: document.entityVersionId,
  entityReadOnly: false,
  fieldEntityVersionId: document.entityVersionId,
  versionDeletedAt: null,
});

const execute = async (
  document: Document,
  dependencies: StructureRunDependencies,
) =>
  (
    await executeStructureRun({
      database: asTestRaw<typeof rootDb>(db),
      dependencies,
      lifecycleSignal: new AbortController().signal,
      run: runOf(document),
      source: currentSource(document),
    })
  ).unwrap();

const storedSource = async (document: Document) =>
  (
    await db
      .select({ source: documentUnderstandingRecords.structureSource })
      .from(documentUnderstandingRecords)
      .where(eq(documentUnderstandingRecords.fieldId, document.fieldId))
  ).at(0)?.source;

beforeAll(async () => {
  db = await getTestDb();
  await db.insert(organization).values({
    id: organizationId,
    name: "Advokátní kancelář Doležal Šimek",
    slug: organizationId,
    createdAt: new Date("2026-11-01T00:00:00Z"),
  });
  await db.insert(workspaces).values({
    id: workspaceId,
    organizationId,
    name: "Kupní smlouva Holešovice",
    reference: "KS-2026-031",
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
});

afterAll(async () => {
  await deleteOrganizationsForTest(db, [organizationId]);
  await releaseTestDb();
});

describe("the structure census", () => {
  test("requests one structure run per processed file that has none", async () => {
    const processed = await seedDocument(fileContent());
    await insertNativeRun(processed, "succeeded");
    const encrypted = await seedDocument(fileContent({ encrypted: true }));
    const inFlight = await seedDocument(fileContent());
    await insertNativeRun(inFlight, "queued");

    await censusAll();
    expect(
      (await structureRunsOf([processed, encrypted, inFlight]))
        .map(({ fieldId }) => fieldId)
        .toSorted(),
    ).toEqual([processed.fieldId, encrypted.fieldId].toSorted());

    // A second pass asks for nothing new: the run is the one request.
    expect(await censusAll()).toEqual([]);
  });

  test("a current structure means no run, and a stale one means one", async () => {
    const current = await seedDocument(fileContent());
    await insertNativeRun(current, "succeeded");
    await recordStructureFor(current);
    const otherBytes = await seedDocument(fileContent());
    await insertNativeRun(otherBytes, "succeeded");
    await recordStructureFor(otherBytes, "e".repeat(64));

    await censusAll();
    expect(
      (await structureRunsOf([current, otherBytes])).map(
        ({ fieldId }) => fieldId,
      ),
    ).toEqual([otherBytes.fieldId]);
  });
});

describe("a structure run", () => {
  test("reads nothing when the record is already current", async () => {
    const document = await seedDocument(fileContent());
    await recordStructureFor(document);
    const spy = spyingDependencies();

    expect(await execute(document, spy.dependencies)).toBe("current");
    expect(spy.readSource).not.toHaveBeenCalled();
    expect(spy.readStructure).not.toHaveBeenCalled();
  });

  test("says why an encrypted file is not read, without reading it", async () => {
    const document = await seedDocument(fileContent({ encrypted: true }));
    const spy = spyingDependencies();

    expect(await execute(document, spy.dependencies)).toBe("recorded");
    expect(spy.readSource).not.toHaveBeenCalled();
    expect(await storedSource(document)).toBe("none");
  });

  test("takes a scanned file's pages from its stored OCR, without reading it", async () => {
    const document = await seedDocument(fileContent());
    const text = await encryptContent(
      organizationId,
      "Strana 1\n\n\f\n\nStrana 2",
    );
    const payload = await encryptContent(
      organizationId,
      JSON.stringify({
        version: 1,
        pages: [
          {
            width: 1,
            height: 1,
            lines: [{ box: [0, 0, 1, 1], confidence: 1, text: "Strana 1" }],
          },
          {
            width: 1,
            height: 1,
            lines: [{ box: [0, 0, 1, 1], confidence: 1, text: "Strana 2" }],
          },
        ],
      }),
    );
    const ocrRunId = createSafeId<"documentProcessingRun">();
    await db.insert(documentProcessingRuns).values({
      ...runOf(document),
      id: ocrRunId,
      kind: "ocr",
      processorVersion: DOCUMENT_OCR_PROCESSOR_VERSION,
      requestSource: "upload",
      status: "succeeded",
      finishedAt: CREATED_AT,
    });
    await db.insert(extractedContent).values({
      entityId: document.entityId,
      organizationId,
      workspaceId,
      sourceEntityVersionId: document.entityVersionId,
      sourceFieldId: document.fieldId,
      sourceFileId: document.content.id,
      sourceSha256Hex: document.content.sha256Hex,
      ciphertext: text.ciphertext,
      iv: text.iv,
      ocrRunId,
      ocrProcessorVersion: DOCUMENT_OCR_PROCESSOR_VERSION,
      ocrPayloadCiphertext: payload.ciphertext,
      ocrPayloadIv: payload.iv,
      charCount: 22,
    });
    const spy = spyingDependencies();

    expect(await execute(document, spy.dependencies)).toBe("recorded");
    expect(spy.readSource).not.toHaveBeenCalled();
    expect(await storedSource(document)).toBe("ocr");
  });

  test("reads a native file once and records it", async () => {
    const document = await seedDocument(fileContent());
    const spy = spyingDependencies();

    expect(await execute(document, spy.dependencies)).toBe("recorded");
    expect(spy.readSource).toHaveBeenCalledTimes(1);
    expect(await storedSource(document)).toBe("native");
    // Its record is now current: the next run reads nothing.
    expect(await execute(document, spy.dependencies)).toBe("current");
    expect(spy.readSource).toHaveBeenCalledTimes(1);
  });

  test("stops when the file is no longer the entity's current one", async () => {
    const document = await seedDocument(fileContent());
    const spy = spyingDependencies();

    expect(
      (
        await executeStructureRun({
          database: asTestRaw<typeof rootDb>(db),
          dependencies: spy.dependencies,
          lifecycleSignal: new AbortController().signal,
          run: runOf(document),
          source: {
            ...currentSource(document),
            content: fileContent(),
          },
        })
      ).unwrap(),
    ).toBe("source_superseded");
    expect(spy.readSource).not.toHaveBeenCalled();
  });
});

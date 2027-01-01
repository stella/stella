import { panic, Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { eq } from "drizzle-orm";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { markdownToStellaDocx } from "@stll/docx-authoring/markdown";
import {
  FolioDocxReviewer,
  isFolioAIContentBlock,
} from "@stll/folio-core/server";

import type { SafeDb } from "@/api/db/safe-db";
import {
  chatThreads,
  entities,
  entityVersions,
  fields,
  fileChatThreads,
  properties,
} from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import { envBase } from "@/api/env-base";
import { readFileChatThreadMapping } from "@/api/handlers/chat/file-thread-mapping";
import { createAutoApplySuggestChangesTools } from "@/api/handlers/chat/tools/auto-apply-suggest-changes-tools";
import { SUGGEST_CHANGES_TOOL_NAME } from "@/api/handlers/chat/tools/folio-agent-tools";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { readCurrentFileField } from "@/api/lib/entity-versions/current-file-field";
import { loadEntityVersionDocxBuffer } from "@/api/lib/entity-versions/load-entity-version-file-buffer";
import type { ScanResult } from "@/api/lib/file-scan/types";
import { memberDocumentWriteAccess } from "@/api/tests/helpers/document-write-access";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import { executeRowsSafeDb } from "@/api/tests/helpers/pglite-rows-scoped-db";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// The automatic `suggest_changes` variant is registered with the file field
// id the client says it has open (`activeFile.fileFieldId`). Only the entity
// and its current version are resolved on the server, so the tool itself must
// refuse a field that is not a file of that entity's current version: one
// from another document in the same matter, from another matter of the same
// firm, or from another firm. Each foreign file below exists and its bytes
// sit where a read would find them, so a refusal is the boundary's doing,
// not a missing object's.

const bucket = envBase.S3_BUCKET;
const ORIGINAL_TEXT = "The quick brown fox jumps over the lazy dog.";

let testDb: TestDatabase;
let ids: TestIds;
let safeDb: SafeDb;
let fake: FakeS3;
let docx: ArrayBuffer;

type SeededFile = {
  entityId: SafeId<"entity">;
  fieldId: SafeId<"field">;
  fileId: string;
  versionId: SafeId<"entityVersion">;
  workspaceId: SafeId<"workspace">;
};

const newId = <T extends "entity" | "entityVersion" | "field" | "property">() =>
  toSafeId<T>(Bun.randomUUIDv7());

const seedFile = async ({
  propertyId,
  workspaceId,
}: {
  propertyId: SafeId<"property">;
  workspaceId: SafeId<"workspace">;
}): Promise<SeededFile> => {
  const file = {
    entityId: newId<"entity">(),
    fieldId: newId<"field">(),
    fileId: Bun.randomUUIDv7(),
    versionId: newId<"entityVersion">(),
    workspaceId,
  };
  await testDb.insert(entities).values({
    id: file.entityId,
    kind: "document",
    name: "agreement",
    workspaceId,
  });
  await testDb.insert(entityVersions).values({
    entityId: file.entityId,
    id: file.versionId,
    workspaceId,
  });
  await testDb.insert(fields).values({
    content: {
      encrypted: false,
      fileName: "agreement.docx",
      id: file.fileId,
      mimeType: DOCX_MIME_TYPE,
      pdfFileId: null,
      sha256Hex: "c".repeat(64),
      sizeBytes: docx.byteLength,
      type: "file",
      version: 1,
    },
    entityVersionId: file.versionId,
    id: file.fieldId,
    propertyId,
    workspaceId,
  });
  await testDb
    .update(entities)
    .set({ currentVersionId: file.versionId })
    .where(eq(entities.id, file.entityId));
  return file;
};

const objectKey = ({
  fileId,
  organizationId,
  workspaceId,
}: {
  fileId: string;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
}) => `${organizationId}/${workspaceId}/${fileId}.docx`;

/** The document open in the chat: the file the tool may edit. */
let activeFile: SeededFile;
/** Another document in the same matter. */
let siblingFile: SeededFile;
/** A document in another matter of the same firm, which the caller can open. */
let otherMatterFile: SeededFile;
/** A read-only document in the open matter. */
let readOnlyFile: SeededFile;

beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
  // The caller reaches both of the firm's matters, so only the tool's own
  // check, not matter access, keeps the other matter's file out.
  safeDb = executeRowsSafeDb(
    createSafeDb(testDb, [ids.wsA1, ids.wsA2], ids.orgA, ids.userA1),
  );
  docx = Result.unwrap(await markdownToStellaDocx(ORIGINAL_TEXT));

  const otherMatterPropertyId = newId<"property">();
  await testDb.insert(properties).values({
    content: { type: "file", version: 1 },
    id: otherMatterPropertyId,
    name: "File A2",
    status: "fresh",
    tool: { type: "manual-input", version: 1 },
    workspaceId: ids.wsA2,
  });
  siblingFile = await seedFile({
    propertyId: ids.filePropertyA1,
    workspaceId: ids.wsA1,
  });
  otherMatterFile = await seedFile({
    propertyId: otherMatterPropertyId,
    workspaceId: ids.wsA2,
  });
  readOnlyFile = await seedFile({
    propertyId: ids.filePropertyA1,
    workspaceId: ids.wsA1,
  });
  await testDb
    .update(entities)
    .set({ readOnly: true })
    .where(eq(entities.id, readOnlyFile.entityId));
});

afterAll(async () => {
  await releaseRlsFixture();
});

beforeEach(async () => {
  activeFile = await seedFile({
    propertyId: ids.filePropertyA1,
    workspaceId: ids.wsA1,
  });
  fake = startFakeS3();
  for (const file of [activeFile, siblingFile, otherMatterFile, readOnlyFile]) {
    fake.put(
      bucket,
      objectKey({ ...file, organizationId: ids.orgA }),
      new Uint8Array(docx),
      DOCX_MIME_TYPE,
    );
  }
  fake.put(
    bucket,
    objectKey({
      fileId: ids.fileObjectB1,
      organizationId: ids.orgB,
      workspaceId: ids.wsB1,
    }),
    new Uint8Array(docx),
    DOCX_MIME_TYPE,
  );
});

afterEach(() => {
  fake.stop();
});

const objectReads = () =>
  fake.requests.flatMap((request) =>
    request.method === "GET" ? [request.key] : [],
  );

const automaticEdit = (
  fileFieldId: SafeId<"field">,
  target: Pick<SeededFile, "entityId" | "versionId" | "workspaceId">,
  docxEditRepresentation: "direct" | "tracked-changes",
) => {
  const scanResult: ScanResult = { findings: [], verdict: "pass" };
  const tools = createAutoApplySuggestChangesTools({
    docxEditRepresentation,
    access: memberDocumentWriteAccess({
      type: "new_version",
      workspaceId: target.workspaceId,
      entityId: target.entityId,
    }),
    expectedCurrentVersionId: target.versionId,
    fileFieldId,
    organizationId: ids.orgA,
    recordAuditEvent: async () => undefined,
    safeDb,
    scanFile: async () => Result.ok(scanResult),
    userId: ids.userA1,
  });
  const execute = tools[SUGGEST_CHANGES_TOOL_NAME].execute;
  if (!execute) {
    throw new Error("suggest_changes must be server-executed here");
  }
  return execute;
};

/** Runs the automatic `suggest_changes` against the open document, with the
 *  field id the client sent. */
const suggestChanges = async (
  fileFieldId: SafeId<"field">,
  target: Pick<
    SeededFile,
    "entityId" | "versionId" | "workspaceId"
  > = activeFile,
  edit?: { buffer: ArrayBuffer; find: string; replace: string },
) => {
  const execute = automaticEdit(fileFieldId, target, "direct");
  const reviewer = await FolioDocxReviewer.fromBuffer(edit?.buffer ?? docx);
  const block = reviewer.snapshot().blocks.find(isFolioAIContentBlock);
  if (block === undefined) {
    throw new Error("Expected the fixture DOCX to have a text block");
  }
  const outcome = await Result.tryPromise({
    try: async () =>
      await execute(
        {
          documentVersion: target.versionId,
          operations: [
            {
              blockId: block.id,
              find: edit?.find ?? "quick",
              replace: edit?.replace ?? "slow",
              type: "replaceInBlock",
            },
          ],
        },
        asTestRaw<Parameters<typeof execute>[1]>({}),
      ),
    catch: (error: unknown) => error,
  });
  return {
    outcome,
    reads: objectReads(),
    written: fake.requests.filter(({ method }) => method === "PUT"),
  };
};

describe("automatic suggest_changes with a client-sent file field", () => {
  test("a refused tracked batch leaves the stored version and both paragraphs intact", async () => {
    const { entityId, fieldId, workspaceId, versionId } = activeFile;
    const source = await Bun.file(
      new URL("fixtures/nested-links.docx", import.meta.url),
    ).arrayBuffer();
    const key = objectKey({ ...activeFile, organizationId: ids.orgA });
    fake.put(bucket, key, new Uint8Array(source), DOCX_MIME_TYPE);
    const reviewer = await FolioDocxReviewer.fromBuffer(source);
    const [, linked, plain] = reviewer.getContent();
    if (!linked || !plain) {
      panic("Expected linked and plain paragraphs");
    }
    const execute = automaticEdit(fieldId, activeFile, "tracked-changes");
    const result = await Result.tryPromise({
      try: async () =>
        await execute(
          {
            documentVersion: versionId,
            operations: [
              { id: "linked", type: "deleteBlock", blockId: linked.id },
              {
                id: "plain",
                type: "insertAfterBlock",
                blockId: plain.id,
                text: "New",
              },
            ],
          },
          asTestRaw<Parameters<typeof execute>[1]>({}),
        ),
      catch: (error: unknown) => error,
    });
    expect(Result.isError(result) ? result.error : null).toMatchObject({
      kind: "invalid-input",
      message: expect.stringContaining("No operations could be applied"),
    });
    const message =
      Result.isError(result) && result.error instanceof Error
        ? result.error.message
        : "";
    expect(message).toContain("linked:");
    expect(message).toContain("plain:");
    expect(objectReads()).toContain(key);
    expect(fake.requests.filter(({ method }) => method === "PUT")).toEqual([]);
    expect(
      await testDb
        .select({ id: entityVersions.id })
        .from(entityVersions)
        .where(eq(entityVersions.entityId, entityId)),
    ).toEqual([{ id: versionId }]);
    const reopened = (
      await loadEntityVersionDocxBuffer({
        safeDb,
        organizationId: ids.orgA,
        entityId,
        workspaceId,
        fileFieldId: fieldId,
      })
    ).unwrap();
    expect(reopened.entityVersionId).toBe(versionId);
    expect(new Uint8Array(reopened.buffer)).toEqual(new Uint8Array(source));
  });

  test("a successful automatic edit reopens from the current DOCX and keeps the file chat", async () => {
    const { entityId, fieldId, workspaceId, versionId } = activeFile;
    const chatThreadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
    const owner = { organizationId: ids.orgA, userId: ids.userA1, workspaceId };
    await testDb.insert(chatThreads).values({
      ...owner,
      id: chatThreadId,
      title: "Agreement edits",
    });
    await testDb.insert(fileChatThreads).values({
      ...owner,
      id: toSafeId<"fileChatThread">(Bun.randomUUIDv7()),
      entityId,
      fieldId,
      chatThreadId,
    });

    const { outcome, reads } = await suggestChanges(fieldId);
    expect(reads.at(0)).toBe(
      objectKey({ ...activeFile, organizationId: ids.orgA }),
    );
    const result = outcome.unwrap();
    if (!result.success) {
      panic(result.message);
    }
    expect(result).toMatchObject({
      replacedFieldId: fieldId,
      success: true,
      versionNumber: 2,
      skipped: [],
    });

    // Resolve the current field independently. A tool receipt alone cannot
    // prove the version, object and conversation were committed together.
    const current =
      (
        await safeDb(
          async (tx) =>
            await readCurrentFileField(tx, {
              entityId,
              fieldId,
              workspaceId,
            }),
        )
      ).unwrap() ?? panic("Missing current document field after edit");
    expect(current.fieldId).not.toBe(fieldId);
    expect(current.currentVersionId).not.toBe(versionId);
    expect(result).toMatchObject({
      fieldId: current.fieldId,
      versionId: current.currentVersionId,
    });
    const opened = await safeDb(
      async (tx) =>
        await readFileChatThreadMapping(tx, {
          ...owner,
          entityId,
          fieldId: current.fieldId,
        }),
    );
    expect(opened.unwrap()?.thread?.id).toBe(chatThreadId);

    const reopened = (
      await loadEntityVersionDocxBuffer({
        safeDb,
        organizationId: ids.orgA,
        entityId,
        workspaceId,
        fileFieldId: current.fieldId,
      })
    ).unwrap();
    expect(reopened.entityVersionId).toBe(current.currentVersionId);
    const reviewer = await FolioDocxReviewer.fromBuffer(reopened.buffer);
    expect(reviewer.getContentAsText()).toContain(
      "The slow brown fox jumps over the lazy dog.",
    );
    expect(reviewer.getContentAsText()).not.toContain("quick");
  });

  test("a second proposal on a replaced field needs a fresh snapshot and version", async () => {
    const { entityId, workspaceId, fieldId } = activeFile;
    const first = (await suggestChanges(fieldId)).outcome.unwrap();
    if (!first.success) {
      panic(first.message);
    }
    const before = fake.requests.length;
    const stale = await suggestChanges(fieldId);
    expect(stale.outcome.isErr() ? stale.outcome.error : null).toMatchObject({
      kind: "invalid-input",
      cause: expect.objectContaining({
        status: 409,
        code: "current_version_changed",
      }),
    });
    expect(fake.requests).toHaveLength(before);

    const refreshed = (
      await loadEntityVersionDocxBuffer({
        safeDb,
        organizationId: ids.orgA,
        entityId,
        workspaceId,
        fileFieldId: toSafeId<"field">(first.fieldId),
      })
    ).unwrap();
    const next = await suggestChanges(
      toSafeId<"field">(first.fieldId),
      { entityId, workspaceId, versionId: refreshed.entityVersionId },
      { buffer: refreshed.buffer, find: "slow", replace: "swift" },
    );
    const second = next.outcome.unwrap();
    if (!second.success) {
      panic(second.message);
    }
    expect(second).toMatchObject({
      versionNumber: 3,
      replacedFieldId: first.fieldId,
      skipped: [],
    });
    const saved = (
      await loadEntityVersionDocxBuffer({
        safeDb,
        organizationId: ids.orgA,
        entityId,
        workspaceId,
        fileFieldId: toSafeId<"field">(second.fieldId),
      })
    ).unwrap();
    const reviewer = await FolioDocxReviewer.fromBuffer(saved.buffer);
    expect(reviewer.getContentAsText()).toContain(
      "The swift brown fox jumps over the lazy dog.",
    );
  });

  test.each([
    ["another document in the same matter", () => siblingFile.fieldId],
    ["a document in another matter of the firm", () => otherMatterFile.fieldId],
    ["a document of another organization", () => ids.fileFieldB1],
  ])("refuses a field of %s, reading and writing nothing", async (_, field) => {
    const { outcome, reads, written } = await suggestChanges(field());

    expect(Result.isError(outcome)).toBe(true);
    expect(Result.isError(outcome) ? outcome.error : null).toMatchObject({
      kind: "invalid-input",
      message: "The active file field is not an editable DOCX file",
    });
    expect(reads).toEqual([]);
    expect(written).toEqual([]);
  });

  test("refuses a read-only document, reading and writing nothing", async () => {
    const { outcome, reads, written } = await suggestChanges(
      readOnlyFile.fieldId,
      readOnlyFile,
    );

    expect(Result.isError(outcome) ? outcome.error : null).toMatchObject({
      kind: "invalid-input",
      message: "Entity is read-only",
    });
    expect(reads).toEqual([]);
    expect(written).toEqual([]);
  });
});

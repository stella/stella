import { panic } from "better-result";
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { and, eq, inArray, sql } from "drizzle-orm";

import { CHAT_EDIT_APPLY_MODE } from "@stll/api-contract";
import { DOCX_MIME_TYPE, PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { createTestState } from "@stll/test-state";

import { entities, fields, sharepointFileLinks } from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import { bindActiveFile } from "@/api/handlers/chat/bind-active-file";
import { createBackgroundAuditRecorder } from "@/api/lib/audit-log";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { CALLER_AUTHORIZED } from "@/api/lib/entities/buffer-write-authority";
import { createEntityVersionFromBuffer } from "@/api/lib/entity-versions/create-entity-version-from-buffer";
import type { ReadableShownVersion } from "@/api/lib/entity-versions/shown-version";
import { serverBuiltFileEncryption } from "@/api/lib/files/detect-file-encryption";
import { createFakeGraph } from "@/api/tests/helpers/fake-graph";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { minimalDocx } from "@/api/tests/helpers/minimal-docx";
import { executeRowsSafeDb } from "@/api/tests/helpers/pglite-rows-scoped-db";
import {
  currentDocumentFile,
  importSharepointDocument,
  openCollabRoom,
  openDesktopEditSession,
} from "@/api/tests/helpers/sharepoint-documents";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// timeout: each test imports a document into a migrated embedded PostgreSQL with forced row-level security.
setDefaultTimeout(120_000);

const testState = createTestState({ file: import.meta.path, config: env });
const s3 = startFakeS3();
let testDb: TestDatabase;
let ids: TestIds;
let fixture: { testDb: TestDatabase; ids: TestIds };
const documents: SafeId<"entity">[] = [];

const DRIVE_ID = "b!engagementLetters";
const SNAPSHOT = {
  blocks: [
    { id: "1A2B3C4D", kind: "paragraph" as const, text: "The original." },
  ],
};

testState.beforeAll(async () => {
  fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
});

afterAll(async () => {
  await testDb
    .delete(sharepointFileLinks)
    .where(inArray(sharepointFileLinks.entityId, documents));
  await testDb.delete(entities).where(inArray(entities.id, documents));
  s3.stop();
  await releaseRlsFixture();
});

const safeDb = () =>
  executeRowsSafeDb(createSafeDb(testDb, [ids.wsA1], ids.orgA, ids.userA1));

/** A Word document in matter A1, and the file field of its current version. */
const seedDocument = async () => {
  const graph = createFakeGraph();
  // Each test imports its own item: a second import of one is a no-op.
  const itemId = `01LETTER${documents.length}`;
  graph.put(DRIVE_ID, itemId, {
    eTag: '"{7A3C},1"',
    cTag: '"c:{7A3C},1"',
    bytes: await minimalDocx("<w:p><w:r><w:t>The original.</w:t></w:r></w:p>"),
    fileType: { extension: "docx", mimeType: DOCX_MIME_TYPE },
  });
  const imported = (
    await importSharepointDocument(fixture, {
      graph,
      driveId: DRIVE_ID,
      itemId,
    })
  ).unwrap();
  if (imported.status !== "created") {
    return panic(`Seeding imported nothing: ${JSON.stringify(imported)}`);
  }
  documents.push(imported.entityId);
  return {
    entityId: imported.entityId,
    storedFileName: `${itemId}.docx`,
    ...(await fileField(imported.entityId)),
  };
};

const fileField = async (entityId: SafeId<"entity">) => {
  const { versionId, propertyId } = await currentDocumentFile(
    fixture,
    entityId,
  );
  const field =
    (
      await testDb
        .select({ id: fields.id })
        .from(fields)
        .where(
          and(
            eq(fields.entityVersionId, versionId),
            eq(fields.propertyId, propertyId),
          ),
        )
    ).at(0) ?? panic("The document's version holds no file field");
  return { versionId, fieldId: field.id };
};

/** Another member saving a newer Word file into the document. */
const saveNewerVersion = async (entityId: SafeId<"entity">) => {
  (
    await createEntityVersionFromBuffer({
      authority: CALLER_AUTHORIZED,
      safeDb: safeDb(),
      organizationId: ids.orgA,
      workspaceId: ids.wsA1,
      entityId,
      userId: ids.userA1,
      recordAuditEvent: createBackgroundAuditRecorder({
        organizationId: ids.orgA,
        workspaceId: ids.wsA1,
        userId: ids.userA1,
        execution: {
          performer: { type: "user", id: ids.userA1 },
          trigger: { type: "direct" },
        },
      }),
      buffer: Buffer.from(
        await minimalDocx("<w:p><w:r><w:t>The newer.</w:t></w:r></w:p>"),
      ),
      fileName: "letter.docx",
      mimeType: DOCX_MIME_TYPE,
      encryption: serverBuiltFileEncryption(),
      source: null,
      writePolicy: { type: "replace-current-file" },
    })
  ).unwrap();
};

const bind = async (
  activeFile: Parameters<typeof bindActiveFile>[0]["activeFile"],
  editApplyMode: Parameters<
    typeof bindActiveFile
  >[0]["editApplyMode"] = CHAT_EDIT_APPLY_MODE.auto,
) =>
  (
    await bindActiveFile({
      activeFile,
      editApplyMode,
      safeDb: safeDb(),
      workspaceId: ids.wsA1,
    })
  ).unwrap();

const opened = ({
  entityId,
  fieldId,
}: {
  entityId: SafeId<"entity">;
  fieldId: SafeId<"field">;
}) => ({
  entityId,
  fileFieldId: fieldId,
  fileName: "letter.docx",
  supportsDocxEdits: true,
  docxEditSnapshot: SNAPSHOT,
});

/** The version on screen as the server checked it. */
const shown = (
  {
    entityId,
    fieldId,
    storedFileName,
    versionId,
  }: Awaited<ReturnType<typeof seedDocument>>,
  version: Pick<ReadableShownVersion, "type"> &
    Partial<Pick<ReadableShownVersion, "mimeType">>,
) => ({
  shownVersion: {
    entityId,
    workspaceId: ids.wsA1,
    fieldId,
    versionId,
    versionNumber: 1,
    fileName: storedFileName,
    mimeType: DOCX_MIME_TYPE,
    ...version,
  } satisfies ReadableShownVersion,
});

describe("binding an automatic edit of the active file", () => {
  test("the version the client read, still current, takes the edit", async () => {
    const document = await seedDocument();

    expect(await bind(opened(document))).toEqual({
      ...opened(document),
      ...shown(document, { type: "current" }),
      currentVersionId: document.versionId,
    });
  });

  test.each([
    { session: "desktop", open: openDesktopEditSession },
    { session: "collaboration", open: openCollabRoom },
  ])(
    "an open $session session prevents an automatic edit offer but keeps manual review",
    async ({ open }) => {
      const document = await seedDocument();
      await open(fixture, document.entityId);
      const active = opened(document);
      const version = shown(document, { type: "current" });
      expect(await bind(active)).toEqual({
        ...active,
        ...version,
        supportsDocxEdits: false,
        automaticEditBlock: "edit-session-open",
      });
      expect(await bind(active, CHAT_EDIT_APPLY_MODE.manual)).toEqual({
        ...active,
        ...version,
      });
      const other = await seedDocument();
      expect(await bind(opened(other))).toMatchObject({
        currentVersionId: other.versionId,
      });
    },
  );

  test("a version written since the client read offers no automatic edit and stays the file on screen", async () => {
    const document = await seedDocument();
    await saveNewerVersion(document.entityId);

    expect(await bind(opened(document))).toEqual({
      entityId: document.entityId,
      fileFieldId: document.fieldId,
      fileName: "letter.docx",
      supportsDocxEdits: false,
      ...shown(document, { type: "earlier" }),
    });
  });

  test("a current file that is no Word file offers no automatic edit", async () => {
    const document = await seedDocument();
    await testDb
      .update(fields)
      .set({
        content: sql`jsonb_set(${fields.content}, '{mimeType}', to_jsonb(${PDF_MIME_TYPE}::text))`,
      })
      .where(eq(fields.id, document.fieldId));

    expect(await bind(opened(document))).toEqual({
      entityId: document.entityId,
      fileFieldId: document.fieldId,
      fileName: "letter.docx",
      supportsDocxEdits: false,
      ...shown(document, { type: "current", mimeType: PDF_MIME_TYPE }),
    });
  });

  test("a field that is not the document's offers no automatic edit", async () => {
    const document = await seedDocument();
    const stranger = { ...document, fieldId: createSafeId<"field">() };

    expect(await bind(opened(stranger))).toEqual({
      entityId: document.entityId,
      fileFieldId: stranger.fieldId,
      fileName: "letter.docx",
      supportsDocxEdits: false,
      shownVersion: {
        type: "unavailable",
        entityId: document.entityId,
        workspaceId: ids.wsA1,
      },
    });
  });

  test("a file of another document is not the version on screen", async () => {
    const document = await seedDocument();
    const other = await seedDocument();

    expect(
      await bind(opened({ ...document, fieldId: other.fieldId })),
    ).toMatchObject({
      shownVersion: { type: "unavailable", entityId: document.entityId },
    });
  });

  test("a file of another matter is not the version on screen", async () => {
    const document = await seedDocument();
    const elsewhere = { entityId: ids.entityB1, fieldId: ids.fileFieldB1 };

    for (const named of [
      elsewhere,
      { ...elsewhere, entityId: document.entityId },
    ]) {
      expect(await bind(opened(named))).toMatchObject({
        supportsDocxEdits: false,
        shownVersion: { type: "unavailable", entityId: named.entityId },
      });
    }
  });

  test("a manual edit keeps the client's file as it was sent", async () => {
    const document = await seedDocument();
    await saveNewerVersion(document.entityId);

    expect(await bind(opened(document), CHAT_EDIT_APPLY_MODE.manual)).toEqual({
      ...opened(document),
      ...shown(document, { type: "earlier" }),
    });
  });
});

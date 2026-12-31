import { panic, Result } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { API_VERSION_CONFLICT_ERROR_CODE } from "@stll/api-contract";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { markdownToStellaDocx } from "@stll/docx-authoring/markdown";
import { createTestClock } from "@stll/test-kit";

import type { SafeDb } from "@/api/db/safe-db";
import {
  desktopEditSessions,
  entities,
  entityVersions,
  fields,
} from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import { envBase } from "@/api/env-base";
import { createAuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { DatabaseError, HandlerError } from "@/api/lib/errors/tagged-errors";
import { createFileKey } from "@/api/lib/file-key";
import { getPgErrorCode, PG_ERROR } from "@/api/lib/pg-error";
import { actBeforeStatement } from "@/api/tests/helpers/act-before-statement";
import { changedRows } from "@/api/tests/helpers/changed-rows";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { insertsInto } from "@/api/tests/helpers/intercept-client";
import { applicationRoleDatabase } from "@/api/tests/helpers/test-transaction";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import { openDesktopEditSessionHandler } from "./open-desktop-edit-session";

const clock = createTestClock();

const ids = createTestIds();
let database: TestDatabase;
let store: ReturnType<typeof startFakeS3>;
let documentBytes: Uint8Array;

// timeout: migrates and seeds the shared test database on a first run.
beforeAll(async () => {
  database = await getTestDb();
  await setupRlsTestData(database, ids);
  store = startFakeS3();
  documentBytes = new Uint8Array(
    Result.unwrap(await markdownToStellaDocx("# Lease")),
  );
}, 120_000);

afterAll(async () => {
  store.stop();
  await releaseTestDb();
});

/**
 * Opens a document that is gone while the session is written, and is back once
 * that attempt rolled back. `look` answers the check that follows, if given.
 */
const openWhileDocumentIsGone = async (look?: DatabaseError) => {
  const entityId = createSafeId<"entity">();
  const versionId = createSafeId<"entityVersion">();
  await database.insert(entities).values({
    createdBy: ids.userA1,
    id: entityId,
    kind: "document",
    name: "Retainer.docx",
    workspaceId: ids.wsA1,
  });
  await database.insert(entityVersions).values({
    entityId,
    id: versionId,
    versionNumber: 1,
    workspaceId: ids.wsA1,
  });
  await database
    .update(entities)
    .set({ currentVersionId: versionId })
    .where(eq(entities.id, entityId));
  await database.insert(fields).values({
    content: {
      encrypted: false,
      fileName: "Retainer.docx",
      id: Bun.randomUUIDv7(),
      mimeType: DOCX_MIME_TYPE,
      pdfFileId: null,
      sha256Hex: "a".repeat(64),
      sizeBytes: 1024,
      type: "file",
      version: 1,
    },
    entityVersionId: versionId,
    propertyId: ids.filePropertyA1,
    workspaceId: ids.wsA1,
  });
  const interrupted = actBeforeStatement(database, {
    matches: insertsInto(desktopEditSessions),
    act: async (connection) =>
      await connection.delete(entities).where(eq(entities.id, entityId)),
  });
  const memberDb = createSafeDb(
    applicationRoleDatabase(interrupted.database),
    [ids.wsA1],
    ids.orgA,
    ids.userA1,
  );
  const safeDb: SafeDb = async (run, retry) =>
    look !== undefined && interrupted.acted()
      ? Result.err(look)
      : await memberDb(run, retry);

  const { changes, result } = await changedRows(database, {
    act: async () =>
      await Result.gen(() =>
        openDesktopEditSessionHandler({
          body: { entityId, propertyId: ids.filePropertyA1 },
          organizationId: ids.orgA,
          recordAuditEvent: createAuditRecorder({
            organizationId: ids.orgA,
            request: new Request("https://example.test/desktop-edit"),
            server: null,
            userId: ids.userA1,
            workspaceId: ids.wsA1,
          }),
          safeDb,
          source: { kind: "background", reason: "desktop edit session test" },
          userId: ids.userA1,
          workspaceId: ids.wsA1,
        }),
      ),
  });

  expect(interrupted.acted()).toBe(true);
  expect(changes).toEqual({});
  return Result.isError(result)
    ? result.error
    : panic("The session was opened");
};

// A document that moved away meanwhile is in `copy-source-check.postgres.test.ts`.
test("an opening that fails while its document is still there is not called a changed source", async () => {
  const error = await openWhileDocumentIsGone();

  expect(HandlerError.is(error)).toBe(false);
  expect(getPgErrorCode(error)).toBe(PG_ERROR.FOREIGN_KEY_VIOLATION);
});

test("an opening that cannot look at its document again says that, not that the source changed", async () => {
  const unreachable = new DatabaseError({ message: "The connection was lost" });

  expect(await openWhileDocumentIsGone(unreachable)).toBe(unreachable);
});

type AddVersionOptions = {
  entityId: SafeId<"entity">;
  versionNumber: number;
};

/** Another version of the document, current from now on. */
const addVersion = async ({ entityId, versionNumber }: AddVersionOptions) => {
  const versionId = createSafeId<"entityVersion">();
  const fieldId = createSafeId<"field">();
  const fileId = createSafeId<"userFile">();
  store.put(
    envBase.S3_BUCKET,
    createFileKey({
      fileId,
      mimeType: DOCX_MIME_TYPE,
      organizationId: ids.orgA,
      workspaceId: ids.wsA1,
    }),
    documentBytes,
    DOCX_MIME_TYPE,
  );
  await database.insert(entityVersions).values({
    entityId,
    id: versionId,
    versionNumber,
    workspaceId: ids.wsA1,
  });
  await database.insert(fields).values({
    content: {
      encrypted: false,
      fileName: "Lease.docx",
      id: fileId,
      mimeType: DOCX_MIME_TYPE,
      pdfFileId: null,
      sha256Hex: String(versionNumber).repeat(64),
      sizeBytes: 1024,
      type: "file",
      version: 1,
    },
    entityVersionId: versionId,
    id: fieldId,
    propertyId: ids.filePropertyA1,
    workspaceId: ids.wsA1,
  });
  await database
    .update(entities)
    .set({ currentVersionId: versionId })
    .where(eq(entities.id, entityId));
  return { fieldId, versionId };
};

const documentOfTwoVersions = async () => {
  const entityId = createSafeId<"entity">();
  await database.insert(entities).values({
    createdBy: ids.userA1,
    id: entityId,
    kind: "document",
    name: "Lease.docx",
    workspaceId: ids.wsA1,
  });
  const older = await addVersion({ entityId, versionNumber: 1 });
  const current = await addVersion({ entityId, versionNumber: 2 });
  return { current, entityId, older };
};

type OpenFromOptions = {
  entityId: SafeId<"entity">;
  shownFieldId?: SafeId<"field">;
};

const openFrom = async ({ entityId, shownFieldId }: OpenFromOptions) =>
  await Result.gen(() =>
    openDesktopEditSessionHandler({
      body: {
        entityId,
        onExpiry: "finalize",
        propertyId: ids.filePropertyA1,
        ...(shownFieldId !== undefined && { shownFieldId }),
      },
      organizationId: ids.orgA,
      recordAuditEvent: createAuditRecorder({
        organizationId: ids.orgA,
        request: new Request("https://example.test/desktop-edit"),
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
      source: { kind: "background", reason: "desktop edit session test" },
      userId: ids.userA1,
      workspaceId: ids.wsA1,
    }),
  );

const sessionsOf = async (entityId: SafeId<"entity">) =>
  await database
    .select({
      baseVersionId: desktopEditSessions.baseVersionId,
      status: desktopEditSessions.status,
    })
    .from(desktopEditSessions)
    .where(eq(desktopEditSessions.entityId, entityId));

test("an edit asked for from an older version opens nothing", async () => {
  const { entityId, older } = await documentOfTwoVersions();

  const opened = await openFrom({ entityId, shownFieldId: older.fieldId });

  expect(Result.isError(opened) ? opened.error : opened.value).toMatchObject({
    code: API_VERSION_CONFLICT_ERROR_CODE,
    status: 409,
  });
  expect(await sessionsOf(entityId)).toEqual([]);
});

test("an edit asked for from the current version opens on it", async () => {
  const { current, entityId } = await documentOfTwoVersions();

  const opened = await openFrom({ entityId, shownFieldId: current.fieldId });

  expect(Result.isOk(opened)).toBe(true);
  expect(await sessionsOf(entityId)).toEqual([
    { baseVersionId: current.versionId, status: "open" },
  ]);
});

test("a file of another document opens nothing", async () => {
  const { entityId } = await documentOfTwoVersions();
  const other = await documentOfTwoVersions();

  const opened = await openFrom({
    entityId,
    shownFieldId: other.current.fieldId,
  });

  expect(Result.isError(opened) ? opened.error : opened.value).toMatchObject({
    code: API_VERSION_CONFLICT_ERROR_CODE,
    status: 409,
  });
  expect(await sessionsOf(entityId)).toEqual([]);
});

test("an edit with saved text goes on after someone else saved a version", async () => {
  const { current, entityId } = await documentOfTwoVersions();
  await openFrom({ entityId, shownFieldId: current.fieldId });
  await database
    .update(desktopEditSessions)
    .set({
      checkpointSha256Hex: "c".repeat(64),
      checkpointSizeBytes: 2048,
      checkpointUpdatedAt: new Date(clock.now()),
    })
    .where(eq(desktopEditSessions.entityId, entityId));
  const newest = await addVersion({ entityId, versionNumber: 3 });

  // The page may still show the version the edit began on, or follow already.
  for (const shownFieldId of [current.fieldId, newest.fieldId]) {
    const opened = await openFrom({ entityId, shownFieldId });
    expect(Result.isOk(opened) ? opened.value : opened.error).toMatchObject({
      baseVersionNumber: 2,
      newerVersionNumber: 3,
      resumedFromCheckpoint: true,
    });
  }
  expect(await sessionsOf(entityId)).toEqual([
    { baseVersionId: current.versionId, status: "open" },
  ]);
});

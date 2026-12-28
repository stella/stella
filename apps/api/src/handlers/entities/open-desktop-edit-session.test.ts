import { panic, Result } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import type { SafeDb } from "@/api/db/safe-db";
import {
  desktopEditSessions,
  entities,
  entityVersions,
  fields,
} from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import { createAuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { DatabaseError, HandlerError } from "@/api/lib/errors/tagged-errors";
import { getPgErrorCode, PG_ERROR } from "@/api/lib/pg-error";
import { actBeforeStatement } from "@/api/tests/helpers/act-before-statement";
import { changedRows } from "@/api/tests/helpers/changed-rows";
import { insertsInto } from "@/api/tests/helpers/intercept-client";
import { applicationRoleDatabase } from "@/api/tests/helpers/test-transaction";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import { openDesktopEditSessionHandler } from "./open-desktop-edit-session";

const ids = createTestIds();
let database: TestDatabase;

// timeout: migrates and seeds the shared test database on a first run.
beforeAll(async () => {
  database = await getTestDb();
  await setupRlsTestData(database, ids);
}, 120_000);

afterAll(async () => {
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

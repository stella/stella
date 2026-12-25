/**
 * Documents imported from a fake Graph into the RLS fixture's matters, and
 * the Microsoft connection that reads them, for tests of linked documents.
 */
import { panic } from "better-result";
import { and, count, eq, sql } from "drizzle-orm";

import {
  SHAREPOINT_FILE_LINK_MODE,
  type SharepointFileLinkMode,
} from "@stll/api-contract/sharepoint";
import { Temporal } from "@stll/time";

import {
  desktopEditSessions,
  entities,
  entityVersions,
  fields,
  folioCollabRooms,
  sharepointConnections,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import { importSharepointFile } from "@/api/handlers/sharepoint/import-file";
import { createBackgroundAuditRecorder } from "@/api/lib/audit-log";
import { delegatedReadScopes } from "@/api/lib/auth/microsoft365/capabilities";
import { encryptSharepointSecret } from "@/api/lib/auth/microsoft365/crypto";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { CALLER_AUTHORIZED } from "@/api/lib/entities/buffer-write-authority";
import { createEntityVersionFromBuffer } from "@/api/lib/entity-versions/create-entity-version-from-buffer";
import { serverBuiltFileEncryption } from "@/api/lib/files/detect-file-encryption";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import type { FakeGraph } from "@/api/tests/helpers/fake-graph";
import {
  testGraphAccess,
  withOutboundTestFetch,
} from "@/api/tests/helpers/outbound-test-fetch";
import {
  executeRowsSafeDb,
  executeRowsScopedDb,
} from "@/api/tests/helpers/pglite-rows-scoped-db";
import { testRequestBudget } from "@/api/tests/helpers/request-budget";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

export const SHAREPOINT_TEST_ACCESS_TOKEN = "graph-access-token-a1";

type SharepointDocumentFixture = { testDb: TestDatabase; ids: TestIds };

/** `userId`'s live connection, in organization A unless given. */
export const connectSharepointMember = async (
  { testDb, ids }: SharepointDocumentFixture,
  userId: SafeId<"user">,
  organizationId: SafeId<"organization"> = ids.orgA,
) => {
  const encrypted = await encryptSharepointSecret({
    purpose: "sharepoint_access_token",
    secret: SHAREPOINT_TEST_ACCESS_TOKEN,
    organizationId,
    userId,
  });
  await testDb.insert(sharepointConnections).values({
    id: createSafeId<"sharepointConnection">(),
    organizationId,
    userId,
    accessTokenEncrypted: encrypted.ciphertext,
    accessTokenIv: encrypted.iv,
    // The token store judges expiry by the wall clock.
    expiresAt: new Date(Temporal.Now.instant().epochMilliseconds + 3_600_000),
    status: "connected",
    scope: delegatedReadScopes(["files.read"]),
  });
};

/** Replaces `userId`'s stored access token, as a refresh elsewhere does. */
export const storeSharepointAccessToken = async (
  { testDb, ids }: SharepointDocumentFixture,
  userId: SafeId<"user">,
  secret: string,
) => {
  const encrypted = await encryptSharepointSecret({
    purpose: "sharepoint_access_token",
    secret,
    organizationId: ids.orgA,
    userId,
  });
  await testDb
    .update(sharepointConnections)
    .set({
      accessTokenEncrypted: encrypted.ciphertext,
      accessTokenIv: encrypted.iv,
    })
    .where(
      and(
        eq(sharepointConnections.organizationId, ids.orgA),
        eq(sharepointConnections.userId, userId),
      ),
    );
};

/** A member of one of the fixture's matters. */
export type SharepointDocumentMember = {
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  userId: SafeId<"user">;
};

type ImportSharepointDocumentOptions = {
  graph: FakeGraph;
  driveId: string;
  itemId: string;
  mode?: SharepointFileLinkMode;
  /** Member A1 in matter A1 unless given. */
  member?: SharepointDocumentMember;
};

/**
 * `member` importing one item into their matter as `graph` holds it, as a
 * snapshot unless `mode` says otherwise, with its audit events recorded.
 */
export const importSharepointDocument = async (
  { testDb, ids }: SharepointDocumentFixture,
  {
    graph,
    driveId,
    itemId,
    mode = SHAREPOINT_FILE_LINK_MODE.snapshot,
    member: { organizationId, workspaceId, userId } = {
      organizationId: ids.orgA,
      workspaceId: ids.wsA1,
      userId: ids.userA1,
    },
  }: ImportSharepointDocumentOptions,
) =>
  await withOutboundTestFetch(
    graph.fetch,
    async () =>
      await importSharepointFile({
        budget: testRequestBudget(),
        graphAccess: testGraphAccess(SHAREPOINT_TEST_ACCESS_TOKEN),
        ref: { driveId, itemId },
        target: {
          safeDb: executeRowsSafeDb(
            createSafeDb(testDb, [workspaceId], organizationId, userId),
          ),
          scopedDb: executeRowsScopedDb(
            createScopedDb(testDb, [workspaceId], organizationId, userId),
          ),
          organizationId,
          workspaceId,
          workspace: { id: workspaceId, status: "active" },
          userId,
          memberRole: sessionMemberRole("owner"),
          recordAuditEvent: createBackgroundAuditRecorder({
            organizationId,
            workspaceId,
            userId,
            execution: {
              performer: { type: "user", id: userId },
              trigger: { type: "direct" },
            },
          }),
          parentId: null,
          mode,
        },
      }),
  );

/** Member A1 saving new bytes into the document, outside SharePoint. */
export const writeLocalVersion = async (
  { testDb, ids }: SharepointDocumentFixture,
  entityId: SafeId<"entity">,
) => {
  const { organizationId, workspaceId, userId } = {
    organizationId: ids.orgA,
    workspaceId: ids.wsA1,
    userId: ids.userA1,
  };
  const written = await createEntityVersionFromBuffer({
    authority: CALLER_AUTHORIZED,
    safeDb: executeRowsSafeDb(
      createSafeDb(testDb, [workspaceId], organizationId, userId),
    ),
    organizationId,
    workspaceId,
    entityId,
    userId,
    recordAuditEvent: createBackgroundAuditRecorder({
      organizationId,
      workspaceId,
      userId,
      execution: {
        performer: { type: "user", id: userId },
        trigger: { type: "direct" },
      },
    }),
    buffer: Buffer.from("saved locally"),
    fileName: "local.txt",
    mimeType: "text/plain",
    encryption: serverBuiltFileEncryption(),
    source: null,
    writePolicy: { type: "replace-current-file" },
  });
  return written.unwrap();
};

/** The document's current version and the property holding its file. */
export const currentDocumentFile = async (
  { testDb }: SharepointDocumentFixture,
  entityId: SafeId<"entity">,
) => {
  const rows = await testDb
    .select({
      versionId: entities.currentVersionId,
      propertyId: fields.propertyId,
    })
    .from(entities)
    .innerJoin(fields, eq(fields.entityVersionId, entities.currentVersionId))
    .where(
      and(eq(entities.id, entityId), sql`${fields.content}->>'type' = 'file'`),
    );
  const row = rows.at(0) ?? panic(`Document ${entityId} has no file`);
  return {
    versionId: row.versionId ?? panic(`Document ${entityId} has no version`),
    propertyId: row.propertyId,
  };
};

/** The document's current version, whether or not it holds a file. */
export const currentVersionIdOf = async (
  { testDb }: Pick<SharepointDocumentFixture, "testDb">,
  entityId: SafeId<"entity">,
): Promise<SafeId<"entityVersion">> =>
  (
    await testDb
      .select({ versionId: entities.currentVersionId })
      .from(entities)
      .where(eq(entities.id, entityId))
  ).at(0)?.versionId ?? panic(`Document ${entityId} has no version`);

export const documentVersionCount = async (
  { testDb }: SharepointDocumentFixture,
  entityId: SafeId<"entity">,
) =>
  (
    await testDb
      .select({ versions: count() })
      .from(entityVersions)
      .where(eq(entityVersions.entityId, entityId))
  ).at(0)?.versions;

/** Member A1 editing the document's current file in the desktop app. */
/** A collaboration room on the document's file with activity just now. */
export const openCollabRoom = async (
  fixture: SharepointDocumentFixture,
  entityId: SafeId<"entity">,
) => {
  const { versionId, propertyId } = await currentDocumentFile(
    fixture,
    entityId,
  );
  await fixture.testDb.insert(folioCollabRooms).values({
    id: createSafeId<"folioCollabRoom">(),
    workspaceId: fixture.ids.wsA1,
    entityId,
    propertyId,
    baseVersionId: versionId,
    sourceVersionId: versionId,
    fileName: "edited.docx",
    yjsSnapshotFileId: createSafeId<"userFile">(),
    docxCheckpointFileId: createSafeId<"userFile">(),
    lastActivityAt: sql`now()`,
  });
};

export const openDesktopEditSession = async (
  fixture: SharepointDocumentFixture,
  entityId: SafeId<"entity">,
) => {
  const { versionId, propertyId } = await currentDocumentFile(
    fixture,
    entityId,
  );
  const id = createSafeId<"desktopEditSession">();
  await fixture.testDb.insert(desktopEditSessions).values({
    id,
    workspaceId: fixture.ids.wsA1,
    entityId,
    propertyId,
    baseVersionId: versionId,
    createdBy: fixture.ids.userA1,
    fileType: "docx",
    fileName: "edited.docx",
    checkpointFileId: createSafeId<"userFile">(),
    sessionTokenHash: "d".repeat(64),
    tokenExpiresAt: new Date(
      Temporal.Now.instant().epochMilliseconds + 3_600_000,
    ),
  });
  return id;
};

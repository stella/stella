import { panic, Result } from "better-result";
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { and, eq, inArray } from "drizzle-orm";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { WORKSPACE_STATUS } from "@stll/api-contract/workspace-status";
import { compareCodeUnit } from "@stll/collation";
import { sha256Hex } from "@stll/sha256/node";
import { dbClock } from "@stll/test-kit/db";

import { member, organization, user } from "@/api/db/auth-schema";
import type { SafeDb } from "@/api/db/safe-db";
import {
  BUFFER_OBJECT_CLEANUP_INTENT_STATUS,
  bufferObjectCleanupIntents,
  desktopEditSessions,
  documentProcessingRuns,
  entities,
  entityLinks,
  entityVersions,
  expenses,
  fields,
  folioCollabRoomRecords,
  folioCollabRooms,
  legalHolds,
  ORGANIZATION_ACCESS_STATE,
  organizationAccessStates,
  pdfSigningSessions,
  properties,
  timeEntries,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import { envBase } from "@/api/env-base";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import { AUTH_REJECTION_BODY } from "@/api/lib/auth";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { reconcileBufferObjectCleanupIntents } from "@/api/lib/buffer-intent-reconciliation";
import { editOnDocument } from "@/api/lib/desktop-edit-session-predicates";
import { generateVerificationCode } from "@/api/lib/document-reference";
import { CALLER_AUTHORIZED } from "@/api/lib/entities/buffer-write-authority";
import { writeFileVersion } from "@/api/lib/entity-versions/write-file-version";
import { createFileKey } from "@/api/lib/file-key";
import { deleteOrganizationFileWithSignal } from "@/api/lib/files/delete-organization-file";
import { serverBuiltFileEncryption } from "@/api/lib/files/detect-file-encryption";
import { allocateFileObject } from "@/api/lib/files/file-object-ids";
import { FOLIO_COLLAB_YJS_UPDATE_MIME_TYPE } from "@/api/lib/folio-collab-mime";
import { LIMITS } from "@/api/lib/limits";
import { cents } from "@/api/lib/money";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import {
  scheduleDesktopEditCheckpointCleanup,
  UNLANDED_DESKTOP_CHECKPOINT_RETENTION_MS,
} from "@/api/lib/scheduler/tasks/desktop-edit-session-expiry-cleanup";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import { createCopyToWorkspace } from "./copy";
import { copyFileObjects } from "./copy-utils";
import { eligibleDrafts } from "./recovery-drafts/eligible";
import { readVersionsHandler } from "./versions/list";

const noAudit = async () => undefined;
type FileUsageDb = NonNullable<
  Parameters<typeof copyFileObjects>[0]["fileUsageDb"]
>;
const fileUsageDb: FileUsageDb = {
  transaction: async (run) => await asTestRaw<FileUsageDb>(db).transaction(run),
};
// The copies are reserved as in production, so a transfer takes the locks that
// publishing them needs.
const handler = createCopyToWorkspace({
  copyFileObjects: async (options) =>
    await copyFileObjects({ ...options, fileUsageDb }),
  enqueueDocumentProcessingRun: async () => undefined,
  enqueueEntitySearchRepairs: async () => undefined,
  enqueueImageThumbnailOrMarkFailed: async () => undefined,
  enqueuePdfDerivativeOrMarkFailed: async () => undefined,
  enqueueWorkspaceSearchRepairs: async () => undefined,
  flushEntitySearchRepairs: async () => ({ failed: 0, repaired: 0 }),
  flushWorkspaceSearchRepairs: async () => ({ failed: 0, repaired: 0 }),
  requestNativeExtractionRuns: async () => [],
});
let db: TestDatabase;
const orgIds: SafeId<"organization">[] = [];
const userIds: SafeId<"user">[] = [];
beforeAll(
  async () => {
    db = await getTestDb();
  },
  { timeout: 30_000 },
);
// After every test, so the clean-up does not grow with the number of cases.
afterEach(async () => {
  await deleteOrganizationsForTest(db, orgIds.splice(0));
  await db.delete(user).where(inArray(user.id, userIds.splice(0)));
});
afterAll(async () => {
  await releaseTestDb();
});

/** Which of the two matters is older, and so sorts and locks first. */
type OlderMatter = "source" | "target";

const seed = async (folder: boolean, older: OlderMatter = "source") => {
  const organizationId = mintAuthProviderId<"organization">();
  const userId = mintAuthProviderId<"user">();
  const olderId = createSafeId<"workspace">();
  const newerId = createSafeId<"workspace">();
  expect(olderId < newerId).toBe(true);
  const [sourceWorkspaceId, targetWorkspaceId] =
    older === "source" ? [olderId, newerId] : [newerId, olderId];
  const documentId = createSafeId<"entity">();
  const folderId = createSafeId<"entity">();
  const propertyId = createSafeId<"property">();
  const firstVersionId = createSafeId<"entityVersion">();
  const currentVersionId = createSafeId<"entityVersion">();
  const fieldId = createSafeId<"field">();
  const fileId = allocateFileObject();
  const historicalFileId = allocateFileObject();
  await db.insert(organization).values({
    id: organizationId,
    name: "Transfer checks",
    slug: organizationId,
    createdAt: new Date(),
  });
  orgIds.push(organizationId);
  await db.insert(user).values({
    id: userId,
    name: "Transfer user",
    email: `${userId}@example.test`,
  });
  userIds.push(userId);
  await db.insert(workspaces).values([
    { id: sourceWorkspaceId, organizationId, name: "Source", reference: "SRC" },
    { id: targetWorkspaceId, organizationId, name: "Target", reference: "TGT" },
  ]);
  await db.insert(properties).values([
    {
      id: propertyId,
      workspaceId: sourceWorkspaceId,
      name: "File",
      content: { type: "file", version: 1 },
      tool: { type: "manual-input", version: 1 },
      status: "fresh",
      system: true,
      kinds: ["document"],
    },
    {
      id: createSafeId<"property">(),
      workspaceId: targetWorkspaceId,
      name: "File",
      content: { type: "file", version: 1 },
      tool: { type: "manual-input", version: 1 },
      status: "fresh",
      system: true,
      kinds: ["document"],
    },
  ]);
  if (folder) {
    const versionId = createSafeId<"entityVersion">();
    await db.insert(entities).values({
      id: folderId,
      workspaceId: sourceWorkspaceId,
      kind: "folder",
      name: "Folder",
    });
    await db.insert(entityVersions).values({
      id: versionId,
      entityId: folderId,
      workspaceId: sourceWorkspaceId,
      versionNumber: 1,
    });
    await db
      .update(entities)
      .set({ currentVersionId: versionId })
      .where(eq(entities.id, folderId));
  }
  await db.insert(entities).values({
    id: documentId,
    workspaceId: sourceWorkspaceId,
    kind: "document",
    name: "Original.txt",
    parentId: folder ? folderId : null,
    docSequence: 1,
  });
  await db.insert(entityVersions).values([
    {
      id: firstVersionId,
      entityId: documentId,
      workspaceId: sourceWorkspaceId,
      versionNumber: 1,
    },
    {
      id: currentVersionId,
      entityId: documentId,
      workspaceId: sourceWorkspaceId,
      versionNumber: 2,
    },
  ]);
  const content = {
    type: "file",
    version: 1,
    id: fileId,
    fileName: "Original.txt",
    mimeType: "text/plain",
    sizeBytes: 8,
    encrypted: false,
    sha256Hex: "a".repeat(64),
    pdfFileId: null,
  } as const;
  await db.insert(fields).values([
    {
      id: createSafeId<"field">(),
      entityVersionId: firstVersionId,
      workspaceId: sourceWorkspaceId,
      propertyId,
      content: { ...content, id: historicalFileId },
    },
    {
      id: fieldId,
      entityVersionId: currentVersionId,
      workspaceId: sourceWorkspaceId,
      propertyId,
      content,
    },
  ]);
  await db
    .update(entities)
    .set({ currentVersionId })
    .where(eq(entities.id, documentId));
  const safeDb = asTestRaw<SafeDb>(
    createSafeDb(
      db,
      [sourceWorkspaceId, targetWorkspaceId],
      organizationId,
      userId,
    ),
  );
  const fake = startFakeS3();
  const key = (id: string) =>
    createFileKey({
      organizationId,
      workspaceId: sourceWorkspaceId,
      fileId: id,
      mimeType: "text/plain",
    });
  fake.put(envBase.S3_BUCKET, key(fileId), "original", "text/plain");
  fake.put(envBase.S3_BUCKET, key(historicalFileId), "history", "text/plain");
  const run = async (
    deleteSource: boolean,
    chosen: Partial<
      Pick<
        Parameters<typeof handler.handler>[0]["body"],
        | "confirmedTaskLinks"
        | "sourceFieldId"
        | "targetEntityId"
        | "targetParentId"
      >
    > = {},
    role: "owner" | "member" = "owner",
  ) =>
    handler.handler(
      asTestRaw<Parameters<typeof handler.handler>[0]>({
        workspaceId: sourceWorkspaceId,
        user: { id: userId, email: `${userId}@example.test` },
        session: { activeOrganizationId: organizationId },
        memberRole: sessionMemberRole(role),
        body: {
          entityId: folder ? folderId : documentId,
          targetWorkspaceId,
          targetParentId: null,
          deleteSource,
          ...chosen,
        },
        request: new Request("https://example.test/transfer"),
        route:
          "/v1/entities/:workspaceId/copy-to-workspace" satisfies ApiRoutePath,
        safeDb,
        recordAuditEvent: noAudit,
        createAuditRecorder: () => noAudit,
        getWorkspaceAccess: async () => ({
          id: targetWorkspaceId,
          status: "active",
        }),
      }),
    );
  return {
    organizationId,
    userId,
    sourceWorkspaceId,
    targetWorkspaceId,
    documentId,
    folderId,
    propertyId,
    firstVersionId,
    currentVersionId,
    fieldId,
    fileId,
    content,
    safeDb,
    fake,
    key,
    run,
  };
};
type Fixture = Awaited<ReturnType<typeof seed>>;

const removalBlockers = {
  processing: async (f: Fixture) => {
    const id = createSafeId<"documentProcessingRun">();
    await db.insert(documentProcessingRuns).values({
      id,
      organizationId: f.organizationId,
      workspaceId: f.sourceWorkspaceId,
      entityId: f.documentId,
      entityVersionId: f.currentVersionId,
      fieldId: f.fieldId,
      sourceFileId: f.fileId,
      sourceSha256Hex: f.content.sha256Hex,
      kind: "ocr",
      requestSource: "manual",
      status: "running",
    });
    return async () => {
      await db
        .delete(documentProcessingRuns)
        .where(eq(documentProcessingRuns.id, id));
    };
  },
  desktop: async (f: Fixture) => {
    const id = createSafeId<"desktopEditSession">();
    await db.insert(desktopEditSessions).values({
      id,
      workspaceId: f.sourceWorkspaceId,
      entityId: f.documentId,
      propertyId: f.propertyId,
      baseVersionId: f.currentVersionId,
      createdBy: f.userId,
      fileType: "docx",
      fileName: "Source.docx",
      checkpointFileId: createSafeId<"userFile">(),
      sessionTokenHash: "b".repeat(64),
      tokenExpiresAt: new Date(Date.now() + 60_000),
      status: "open",
    });
    return async () => {
      await db
        .delete(desktopEditSessions)
        .where(eq(desktopEditSessions.id, id));
    };
  },
  collaboration: async (f: Fixture) => {
    const id = createSafeId<"folioCollabRoom">();
    await db.insert(folioCollabRooms).values({
      id,
      workspaceId: f.sourceWorkspaceId,
      entityId: f.documentId,
      propertyId: f.propertyId,
      baseVersionId: f.currentVersionId,
      sourceVersionId: f.currentVersionId,
      fileName: "Source.docx",
      yjsSnapshotFileId: createSafeId<"userFile">(),
      docxCheckpointFileId: createSafeId<"userFile">(),
      lastActivityAt: new Date(),
    });
    return async () => {
      await db.delete(folioCollabRooms).where(eq(folioCollabRooms.id, id));
    };
  },
  signing: async (f: Fixture) => {
    const id = createSafeId<"pdfSigningSession">();
    await db.insert(pdfSigningSessions).values({
      id,
      workspaceId: f.sourceWorkspaceId,
      entityId: f.documentId,
      propertyId: f.propertyId,
      baseVersionId: f.currentVersionId,
      createdBy: f.userId,
      handoffTokenHash: "c".repeat(64),
      handoffExpiresAt: new Date(Date.now() + 60_000),
      tokenExpiresAt: new Date(Date.now() + 60_000),
      status: "open",
    });
    return async () => {
      await db.delete(pdfSigningSessions).where(eq(pdfSigningSessions.id, id));
    };
  },
  time: async (f: Fixture) => {
    const id = createSafeId<"timeEntry">();
    await db.insert(timeEntries).values({
      id,
      organizationId: f.organizationId,
      workspaceId: f.sourceWorkspaceId,
      workItemId: f.documentId,
      dateWorked: "2026-10-02",
      timezoneId: "UTC",
      durationMinutes: 1,
      billedMinutes: 1,
      rateAtEntry: cents(0),
      currency: "EUR",
      narrative: "Source",
      source: "manual",
    });
    return async () => {
      await db.delete(timeEntries).where(eq(timeEntries.id, id));
    };
  },
  expense: async (f: Fixture) => {
    const id = createSafeId<"expense">();
    await db.insert(expenses).values({
      id,
      organizationId: f.organizationId,
      workspaceId: f.sourceWorkspaceId,
      matterId: f.documentId,
      dateIncurred: "2026-10-02",
      amount: cents(1),
      currency: "EUR",
      category: "other",
      description: "Source",
    });
    return async () => {
      await db.delete(expenses).where(eq(expenses.id, id));
    };
  },
};

test.each(Object.entries(removalBlockers))(
  "folder move refuses %s state on a child before copying any object",
  async (kind, addBlocker) => {
    const f = await seed(true);
    const clearBlocker = await addBlocker(f);
    try {
      const before = await sourceState(f);
      const beforeObjects = [...f.fake.objects.entries()];
      const referenced = kind === "time" || kind === "expense";
      expect(await f.run(true)).toMatchObject({
        code: 409,
        response: {
          code: referenced
            ? "entity_transfer_source_referenced"
            : "entity_transfer_source_in_use",
          retryable: !referenced,
        },
      });
      expect(f.fake.requests.filter(({ method }) => method === "COPY")).toEqual(
        [],
      );
      expect([...f.fake.objects.entries()]).toEqual(beforeObjects);
      expect(await sourceState(f)).toEqual(before);
      expect(
        await db.$count(
          entities,
          eq(entities.workspaceId, f.targetWorkspaceId),
        ),
      ).toBe(0);
      // The removal gate applies only to moving; copying carries its ordinary snapshot.
      expect(await f.run(false)).toHaveProperty("entityId");
    } finally {
      await clearBlocker();
      f.fake.stop();
    }
  },
  30_000,
);

const HOUR_AGO = dbClock.fromNow(-3_600_000);
const KEPT_TEXT = "kept text";

/** An edit whose lock has ended while its saved text is in no version. */
const leaveSavedDraft = async (
  f: Fixture,
  chosen: Partial<
    Pick<
      typeof desktopEditSessions.$inferInsert,
      "baseVersionId" | "createdBy" | "onExpiry" | "propertyId" | "status"
    >
  > & { closedAt?: typeof HOUR_AGO } = {},
) => {
  const id = createSafeId<"desktopEditSession">();
  const checkpointFileId = createSafeId<"userFile">();
  await db.insert(desktopEditSessions).values({
    id,
    workspaceId: f.sourceWorkspaceId,
    entityId: f.documentId,
    propertyId: f.propertyId,
    baseVersionId: f.currentVersionId,
    createdBy: f.userId,
    fileType: "docx",
    fileName: "Source.docx",
    checkpointFileId,
    checkpointSha256Hex: sha256Hex(new TextEncoder().encode(KEPT_TEXT)),
    checkpointSizeBytes: KEPT_TEXT.length,
    checkpointUpdatedAt: HOUR_AGO,
    onExpiry: "finalize",
    sessionTokenHash: sha256Hex(new TextEncoder().encode(id)),
    tokenExpiresAt: HOUR_AGO,
    status: "open",
    ...chosen,
  });
  return { id, checkpointFileId };
};

const addColleague = async () => {
  const colleagueId = mintAuthProviderId<"user">();
  await db.insert(user).values({
    id: colleagueId,
    name: "Colleague",
    email: `${colleagueId}@example.test`,
  });
  userIds.push(colleagueId);
  return colleagueId;
};

const addMember = async (f: Fixture, role: "owner" | "member" = "member") => {
  const userId = await addColleague();
  // An organization of several people needs one.
  await db
    .insert(organizationAccessStates)
    .values({
      organizationId: f.organizationId,
      state: ORGANIZATION_ACCESS_STATE.selfManagedKeys,
    })
    .onConflictDoNothing();
  await db.insert(member).values({
    id: mintAuthProviderIdValue(),
    organizationId: f.organizationId,
    userId,
    role,
    createdAt: HOUR_AGO,
  });
  return userId;
};

/** A shared edit nobody has been in for an hour, holding a stored state. */
const leaveSharedEdit = async (
  f: Fixture,
  held: "unsaved" | "saved",
  baseVersionId = f.currentVersionId,
) => {
  const snapshotFileId = createSafeId<"userFile">();
  const wordFileId = createSafeId<"userFile">();
  const scope = {
    organizationId: f.organizationId,
    workspaceId: f.sourceWorkspaceId,
  };
  const snapshotKey = createFileKey({
    ...scope,
    fileId: snapshotFileId,
    mimeType: FOLIO_COLLAB_YJS_UPDATE_MIME_TYPE,
  });
  const wordKey = createFileKey({
    ...scope,
    fileId: wordFileId,
    mimeType: DOCX_MIME_TYPE,
  });
  const state = new TextEncoder().encode("edited together");
  f.fake.put(
    envBase.S3_BUCKET,
    snapshotKey,
    state,
    FOLIO_COLLAB_YJS_UPDATE_MIME_TYPE,
  );
  f.fake.put(envBase.S3_BUCKET, wordKey, state, DOCX_MIME_TYPE);
  await db.insert(folioCollabRooms).values({
    id: createSafeId<"folioCollabRoom">(),
    workspaceId: f.sourceWorkspaceId,
    entityId: f.documentId,
    propertyId: f.propertyId,
    baseVersionId,
    sourceVersionId: baseVersionId,
    fileName: "Source.docx",
    docxCheckpointFileId: wordFileId,
    docxCheckpointUpdatedAt: HOUR_AGO,
    lastActivityAt: HOUR_AGO,
    savedSnapshotCut: {
      versionId: baseVersionId,
      sha256Hex: held === "saved" ? sha256Hex(state) : "e".repeat(64),
    },
    seedClaimedAt: HOUR_AGO,
    seedClaimedBy: f.userId,
    seededAt: HOUR_AGO,
    seedState: "seeded",
    yjsSnapshotFileId: snapshotFileId,
    yjsSnapshotRevision: 1,
    yjsSnapshotSizeBytes: state.byteLength,
    yjsSnapshotUpdatedAt: HOUR_AGO,
  });
  return [snapshotKey, wordKey];
};

/** An idle shared edit whose changes are records, not a stored state. */
const leaveRecordedEdit = async (
  f: Fixture,
  record: { type: "leased" | "sequenced" },
) => {
  const roomId = createSafeId<"folioCollabRoom">();
  await db.insert(folioCollabRooms).values({
    id: roomId,
    workspaceId: f.sourceWorkspaceId,
    entityId: f.documentId,
    propertyId: f.propertyId,
    authorityTerm: 1,
    baseVersionId: f.currentVersionId,
    sourceVersionId: f.currentVersionId,
    fileName: "Source.docx",
    docxCheckpointFileId: createSafeId<"userFile">(),
    lastActivityAt: HOUR_AGO,
    yjsSnapshotFileId: createSafeId<"userFile">(),
  });
  await db.insert(folioCollabRoomRecords).values({
    roomId,
    workspaceId: f.sourceWorkspaceId,
    seq: 0,
    term: 1,
    record,
  });
};

/** Run the clean-up as it will run once everything scheduled is due. */
const cleanUpWhenDue = async (f: Fixture) => {
  await db
    .update(bufferObjectCleanupIntents)
    .set({ nextAttemptAt: HOUR_AGO })
    .where(eq(bufferObjectCleanupIntents.organizationId, f.organizationId));
  // A kept draft is due on the day its period ends, not before.
  await db
    .update(desktopEditSessions)
    .set({ closedAt: dbClock.ago(UNLANDED_DESKTOP_CHECKPOINT_RETENTION_MS) })
    .where(
      and(
        eq(desktopEditSessions.status, "revoked"),
        inArray(desktopEditSessions.workspaceId, [
          f.sourceWorkspaceId,
          f.targetWorkspaceId,
        ]),
      ),
    );
  await reconcileBufferObjectCleanupIntents({
    // The scheduler runs it as the owner of the table, not as a member.
    safeDb: asTestRaw<SafeDb>(async (run: (tx: unknown) => Promise<unknown>) =>
      Result.ok(await db.transaction(run)),
    ),
    limit: 100,
    deleteObject: async (key, signal) =>
      await deleteOrganizationFileWithSignal(key, signal, { fileUsageDb }),
  });
};

const unsavedText = {
  "your draft on the current version": async (f: Fixture) => {
    await leaveSavedDraft(f);
    return named(f, { kind: "own-draft" });
  },
  "your draft on an older version": async (f: Fixture) => {
    await leaveSavedDraft(f, { baseVersionId: f.firstVersionId });
    return named(f, { kind: "own-draft" });
  },
  "your Word edit past its lock": async (f: Fixture) => {
    await leaveSavedDraft(f, { onExpiry: "expire" });
    return named(f, { kind: "own-desktop-edit" });
  },
  "a shared edit kept as records": async (f: Fixture) => {
    await leaveRecordedEdit(f, { type: "sequenced" });
    return { code: "entity_transfer_unavailable" };
  },
  "a colleague's draft": async (f: Fixture) => {
    await leaveSavedDraft(f, { createdBy: await addMember(f) });
    return named(f, { kind: "colleague-draft", editorName: "Colleague" });
  },
  "a draft of someone who is no longer a member": async (f: Fixture) => {
    await leaveSavedDraft(f, { createdBy: await addColleague() });
    return named(f, { kind: "colleague-draft", editorName: null });
  },
  "a shared edit nobody is in": async (f: Fixture) => {
    await leaveSharedEdit(f, "unsaved");
    return named(f, { kind: "shared-edit" });
  },
  "a shared edit of an older version": async (f: Fixture) => {
    await leaveSharedEdit(f, "unsaved", f.firstVersionId);
    return { code: "entity_transfer_unavailable" };
  },
};

const named = (
  f: Fixture,
  text: { kind: string; editorName?: string | null },
) => ({
  code: "entity_transfer_unsaved_text",
  unsavedText: {
    ...text,
    documentName: "Original.txt",
    entityId: f.documentId,
  },
});

test.each(
  Object.entries(unsavedText).flatMap(([text, leave]) =>
    ([false, true] as const).map((folder) => ({
      folder,
      leave,
      moved: folder ? "folder" : "document",
      text,
    })),
  ),
)(
  "a $moved stays whole where it is while $text holds text that is in no version",
  async ({ folder, leave }) => {
    const f = await seed(folder);
    try {
      const response = await leave(f);
      const before = await sourceState(f);
      expect(await f.run(true)).toMatchObject({ code: 409, response });
      expect(await sourceState(f)).toEqual(before);
      expect(f.fake.requests.filter(({ method }) => method === "COPY")).toEqual(
        [],
      );
      expect(
        await db.$count(
          entities,
          eq(entities.workspaceId, f.targetWorkspaceId),
        ),
      ).toBe(0);
      expect(await f.run(false)).toHaveProperty("entityId");
    } finally {
      f.fake.stop();
    }
  },
);

test("a document moves once its shared edit is saved in a version, and what the edit stored is cleaned up", async () => {
  const f = await seed(false);
  try {
    const storedKeys = await leaveSharedEdit(f, "saved");
    expect(await f.run(true)).toHaveProperty("entityId");
    expect(
      await db.$count(
        folioCollabRooms,
        eq(folioCollabRooms.workspaceId, f.sourceWorkspaceId),
      ),
    ).toBe(0);
    const cleanups = await db
      .select({
        objectKey: bufferObjectCleanupIntents.objectKey,
        status: bufferObjectCleanupIntents.status,
      })
      .from(bufferObjectCleanupIntents)
      .where(eq(bufferObjectCleanupIntents.organizationId, f.organizationId));
    expect(
      cleanups.toSorted((a, b) => compareCodeUnit(a.objectKey, b.objectKey)),
    ).toEqual(
      storedKeys.toSorted(compareCodeUnit).map((objectKey) => ({
        objectKey,
        status: BUFFER_OBJECT_CLEANUP_INTENT_STATUS.ORPHANED,
      })),
    );
    await cleanUpWhenDue(f);
    expect(
      [...f.fake.objects.keys()].filter((key) =>
        key.includes(f.sourceWorkspaceId),
      ),
    ).toEqual([]);
  } finally {
    f.fake.stop();
  }
});

test("a document moves when its shared edit only reserved ids", async () => {
  const f = await seed(false);
  try {
    await leaveRecordedEdit(f, { type: "leased" });
    expect(await f.run(true)).toHaveProperty("entityId");
  } finally {
    f.fake.stop();
  }
});

test.each([
  { folder: false, deleteSource: true },
  { folder: true, deleteSource: true },
  { folder: false, deleteSource: false },
])(
  "nothing without files goes into a matter archived since the request (folder: $folder, move: $deleteSource)",
  async ({ folder, deleteSource }) => {
    const f = await seed(folder);
    try {
      await db
        .delete(fields)
        .where(eq(fields.workspaceId, f.sourceWorkspaceId));
      await db
        .update(workspaces)
        .set({ status: WORKSPACE_STATUS.archived })
        .where(eq(workspaces.id, f.targetWorkspaceId));
      const before = await sourceState(f);
      expect(await f.run(deleteSource)).toMatchObject({
        code: 404,
        response: { message: "Target workspace not found" },
      });
      expect(await sourceState(f)).toEqual(before);
      expect(
        await db.$count(
          entities,
          eq(entities.workspaceId, f.targetWorkspaceId),
        ),
      ).toBe(0);
    } finally {
      f.fake.stop();
    }
  },
);

const archiveSource = async (f: Fixture) => {
  await db
    .update(workspaces)
    .set({ status: WORKSPACE_STATUS.archived })
    .where(eq(workspaces.id, f.sourceWorkspaceId));
};

/** What the matter's own gate answers before a request reaches the move. */
const MATTER_NOT_FOUND = {
  code: 404,
  response: AUTH_REJECTION_BODY[404],
};

test.each([
  { files: "without files", folder: false },
  { files: "with files", folder: false },
  { files: "with files", folder: true },
])(
  "a move $files out of a matter already archived is refused as the matter's gate does (folder: $folder)",
  async ({ files, folder }) => {
    const f = await seed(folder);
    try {
      if (files === "without files") {
        await db
          .delete(fields)
          .where(eq(fields.workspaceId, f.sourceWorkspaceId));
      }
      await archiveSource(f);
      const before = await sourceState(f);
      expect(await f.run(true)).toMatchObject(MATTER_NOT_FOUND);
      expect(await sourceState(f)).toEqual(before);
    } finally {
      f.fake.stop();
    }
  },
);

test("a matter archived while the files are copied keeps its document", async () => {
  const f = await seed(false);
  const hold = f.fake.holdNext({
    method: "COPY",
    keyIncludes: f.targetWorkspaceId,
  });
  const moving = f.run(true);
  try {
    await Promise.race([
      hold.reached,
      moving.then(() => {
        throw new TypeError("Transfer settled before storage barrier");
      }),
    ]);
    await archiveSource(f);
    const before = await sourceState(f);
    hold.release();
    expect(await moving).toMatchObject(MATTER_NOT_FOUND);
    expect(await sourceState(f)).toEqual(before);
    expect(
      await db.$count(entities, eq(entities.workspaceId, f.targetWorkspaceId)),
    ).toBe(0);
    expect(
      [...f.fake.objects.keys()].filter((key) =>
        key.includes(f.targetWorkspaceId),
      ),
    ).toEqual([]);
  } finally {
    hold.release();
    await moving;
    f.fake.stop();
  }
});

test("text saved while the files are copied keeps the document where it is", async () => {
  const f = await seed(false);
  const hold = f.fake.holdNext({
    method: "COPY",
    keyIncludes: f.targetWorkspaceId,
  });
  const moving = f.run(true);
  try {
    await Promise.race([
      hold.reached,
      moving.then(() => {
        throw new TypeError("Transfer settled before storage barrier");
      }),
    ]);
    const draft = await leaveSavedDraft(f);
    const before = await sourceState(f);
    hold.release();
    expect(await moving).toMatchObject({
      code: 409,
      response: { code: "entity_transfer_unsaved_text" },
    });
    expect(await sourceState(f)).toEqual(before);
    expect(
      await db.$count(
        desktopEditSessions,
        eq(desktopEditSessions.id, draft.id),
      ),
    ).toBe(1);
    expect(
      [...f.fake.objects.keys()].filter((key) =>
        key.includes(f.targetWorkspaceId),
      ),
    ).toEqual([]);
  } finally {
    hold.release();
    await moving;
    f.fake.stop();
  }
});

const addTask = async (
  f: Fixture,
  parentId: SafeId<"entity"> | null = null,
) => {
  const taskId = createSafeId<"entity">();
  const versionId = createSafeId<"entityVersion">();
  await db.insert(entities).values({
    id: taskId,
    workspaceId: f.sourceWorkspaceId,
    kind: "task",
    name: "Review",
    parentId,
  });
  await db.insert(entityVersions).values({
    id: versionId,
    entityId: taskId,
    workspaceId: f.sourceWorkspaceId,
    versionNumber: 1,
  });
  await db
    .update(entities)
    .set({ currentVersionId: versionId })
    .where(eq(entities.id, taskId));
  return taskId;
};

const link = async (
  f: Fixture,
  sourceEntityId: SafeId<"entity">,
  targetEntityId: SafeId<"entity">,
) => {
  await db.insert(entityLinks).values({
    workspaceId: f.sourceWorkspaceId,
    sourceEntityId,
    targetEntityId,
  });
};

const taskLinksOf = async (f: Fixture) =>
  await db.query.entityLinks.findMany({
    where: { workspaceId: { eq: f.sourceWorkspaceId } },
    orderBy: { id: "asc" },
    limit: 100,
  });

const dropsTaskLinks = (count: number) => ({
  code: 409,
  response: {
    code: "entity_transfer_drops_task_links",
    retryable: false,
    taskLinks: { count },
    // Agents and the command line read the number from the text.
    message: expect.stringContaining(String(count)),
    hint: expect.stringContaining(`confirmedTaskLinks: ${count}`),
  },
});

test.each([false, true])(
  "a move names the task links it would drop and waits for that number (folder: %p)",
  async (folder) => {
    const f = await seed(folder);
    try {
      const outside = await addTask(f);
      // In a folder this task moves too: one link with both ends in the move.
      const beside = await addTask(f, folder ? f.folderId : null);
      await link(f, outside, f.documentId);
      await link(f, f.documentId, beside);
      // Neither end of this one moves.
      await link(f, outside, await addTask(f));
      const before = await sourceState(f);
      const linksBefore = await taskLinksOf(f);

      for (const confirmed of [{}, { confirmedTaskLinks: 1 }]) {
        expect(await f.run(true, confirmed)).toMatchObject(dropsTaskLinks(2));
      }
      expect(await sourceState(f)).toEqual(before);
      expect(await taskLinksOf(f)).toEqual(linksBefore);
      expect(f.fake.requests.filter(({ method }) => method === "COPY")).toEqual(
        [],
      );

      // A copy leaves the original and its links alone.
      expect(await f.run(false)).toHaveProperty("entityId");
      expect(await taskLinksOf(f)).toEqual(linksBefore);

      expect(await f.run(true, { confirmedTaskLinks: 2 })).toHaveProperty(
        "entityId",
      );
      expect(await taskLinksOf(f)).toHaveLength(1);
    } finally {
      f.fake.stop();
    }
  },
);

test.each([
  {
    obstacle: "into something that is not a folder",
    arrange: async (f: Fixture) => {
      const targetParentId = createSafeId<"entity">();
      await db.insert(entities).values({
        id: targetParentId,
        workspaceId: f.targetWorkspaceId,
        kind: "document",
        name: "Not a folder",
      });
      return { targetParentId };
    },
    refusal: {
      code: 400,
      response: { message: "Target parent must be a folder" },
    },
  },
  {
    obstacle: "of a document on legal hold",
    arrange: async (f: Fixture) => {
      await db.insert(legalHolds).values({
        id: createSafeId<"legalHold">(),
        organizationId: f.organizationId,
        scopeType: "entity",
        entityId: f.documentId,
        reason: "Litigation",
        placedBy: "counsel",
      });
      return {};
    },
    refusal: { code: 409, response: { code: "legal_hold_active" } },
  },
])(
  "a move $obstacle is refused before it asks about task links",
  async ({ arrange, refusal }) => {
    const f = await seed(false);
    try {
      await link(f, await addTask(f), f.documentId);
      const chosen = await arrange(f);

      expect(await f.run(true, chosen)).toMatchObject(refusal);
      expect(f.fake.requests.filter(({ method }) => method === "COPY")).toEqual(
        [],
      );
    } finally {
      await db
        .delete(legalHolds)
        .where(eq(legalHolds.organizationId, f.organizationId));
      f.fake.stop();
    }
  },
);

test("a task linked while the files are copied asks again with the new number", async () => {
  const f = await seed(false);
  await link(f, await addTask(f), f.documentId);
  const later = await addTask(f);
  const hold = f.fake.holdNext({
    method: "COPY",
    keyIncludes: f.targetWorkspaceId,
  });
  const moving = f.run(true, { confirmedTaskLinks: 1 });
  try {
    await Promise.race([
      hold.reached,
      moving.then(() => {
        throw new TypeError("Transfer settled before storage barrier");
      }),
    ]);
    await link(f, later, f.documentId);
    const before = await sourceState(f);
    hold.release();
    expect(await moving).toMatchObject(dropsTaskLinks(2));
    expect(await sourceState(f)).toEqual(before);
    expect(await taskLinksOf(f)).toHaveLength(2);
    expect(
      [...f.fake.objects.keys()].filter((key) =>
        key.includes(f.targetWorkspaceId),
      ),
    ).toEqual([]);
  } finally {
    hold.release();
    await moving;
    f.fake.stop();
  }
});

/** A colleague lost access an hour ago; their saved text is kept for recovery. */
const keepRecoveryDraft = async (
  f: Fixture,
  propertyId: SafeId<"property"> = f.propertyId,
) => {
  const draft = await leaveSavedDraft(f, {
    closedAt: HOUR_AGO,
    createdBy: await addColleague(),
    propertyId,
    status: "revoked",
  });
  const [stored] = await db
    .select({ closedAt: desktopEditSessions.closedAt })
    .from(desktopEditSessions)
    .where(eq(desktopEditSessions.id, draft.id));
  const closedAt = stored?.closedAt ?? panic("The kept draft is not closed");
  const objectKey = createFileKey({
    fileId: draft.checkpointFileId,
    mimeType: DOCX_MIME_TYPE,
    organizationId: f.organizationId,
    workspaceId: f.sourceWorkspaceId,
  });
  f.fake.put(envBase.S3_BUCKET, objectKey, KEPT_TEXT, DOCX_MIME_TYPE);
  await db.transaction(async (tx) => {
    await scheduleDesktopEditCheckpointCleanup(testTransaction(tx), {
      now: closedAt,
      sessions: [
        {
          checkpointFileId: draft.checkpointFileId,
          checkpointSizeBytes: KEPT_TEXT.length,
          fileType: "docx",
          organizationId: f.organizationId,
          workspaceId: f.sourceWorkspaceId,
        },
      ],
    });
  });
  return { ...draft, closedAt, objectKey };
};

test.each([
  {
    meanwhile: "an edit is saved and ended",
    before: async () => undefined,
    during: async (f: Fixture) => {
      await keepRecoveryDraft(f);
    },
  },
  {
    meanwhile: "a kept draft gets another file",
    before: async (f: Fixture) => {
      await keepRecoveryDraft(f);
    },
    during: async (f: Fixture) => {
      const checkpointFileId = createSafeId<"userFile">();
      const objectKey = createFileKey({
        fileId: checkpointFileId,
        mimeType: DOCX_MIME_TYPE,
        organizationId: f.organizationId,
        workspaceId: f.sourceWorkspaceId,
      });
      f.fake.put(envBase.S3_BUCKET, objectKey, KEPT_TEXT, DOCX_MIME_TYPE);
      await db
        .update(desktopEditSessions)
        .set({ checkpointFileId })
        .where(eq(desktopEditSessions.workspaceId, f.sourceWorkspaceId));
    },
  },
])(
  "a move starts over when $meanwhile while the files are copied, and then takes that text along",
  async ({ before, during }) => {
    const f = await seed(false);
    await before(f);
    const hold = f.fake.holdNext({
      method: "COPY",
      keyIncludes: f.targetWorkspaceId,
    });
    const moving = f.run(true);
    try {
      await Promise.race([
        hold.reached,
        moving.then(() => panic("The move ended before its files were copied")),
      ]);
      await during(f);
      hold.release();
      expect(await moving).toMatchObject({
        code: 409,
        response: { code: "entity_transfer_source_changed", retryable: true },
      });

      expect(await f.run(true)).toHaveProperty("entityId");
      const [carried] = await db
        .select({ fileId: desktopEditSessions.checkpointFileId })
        .from(desktopEditSessions)
        .where(eq(desktopEditSessions.workspaceId, f.targetWorkspaceId));
      const key = createFileKey({
        fileId: carried?.fileId ?? panic("The kept draft did not travel"),
        mimeType: DOCX_MIME_TYPE,
        organizationId: f.organizationId,
        workspaceId: f.targetWorkspaceId,
      });
      expect(f.fake.objects.has(`${envBase.S3_BUCKET}/${key}`)).toBe(true);
    } finally {
      hold.release();
      await moving;
      f.fake.stop();
    }
  },
);

test.each([false, true])(
  "a draft kept for recovery travels with its document and ends on the same day (folder: %p)",
  async (folder) => {
    const f = await seed(folder);
    try {
      const draft = await keepRecoveryDraft(f);
      const moved = await f.run(true);
      expect(moved).toHaveProperty("entityId");
      const [carried] = await db
        .select()
        .from(desktopEditSessions)
        .where(eq(desktopEditSessions.id, draft.id));
      expect(carried).toEqual(
        expect.objectContaining({
          workspaceId: f.targetWorkspaceId,
          status: "revoked",
          closedAt: draft.closedAt,
        }),
      );
      const { checkpointFileId, propertyId, ...onto } =
        carried ?? panic("The draft was removed");
      const { baseVersionId, entityId } =
        editOnDocument(onto) ?? panic("The draft lost its document");
      expect(
        await db
          .select({ name: entities.name })
          .from(entities)
          .innerJoin(entityVersions, eq(entityVersions.entityId, entities.id))
          .innerJoin(fields, eq(fields.entityVersionId, entityVersions.id))
          .where(
            and(
              eq(entities.id, entityId),
              eq(entityVersions.id, baseVersionId),
              eq(entityVersions.versionNumber, 2),
              eq(fields.propertyId, propertyId),
            ),
          ),
      ).toEqual([{ name: "Original.txt" }]);

      const copiedKey = createFileKey({
        fileId: checkpointFileId,
        mimeType: DOCX_MIME_TYPE,
        organizationId: f.organizationId,
        workspaceId: f.targetWorkspaceId,
      });
      const copied =
        f.fake.objects.get(`${envBase.S3_BUCKET}/${copiedKey}`) ??
        panic("The kept text was not copied");
      expect(sha256Hex(copied.bytes)).toBe(
        carried?.checkpointSha256Hex ?? "no digest",
      );
      const cleanups = await db
        .select({
          objectKey: bufferObjectCleanupIntents.objectKey,
          nextAttemptAt: bufferObjectCleanupIntents.nextAttemptAt,
          status: bufferObjectCleanupIntents.status,
        })
        .from(bufferObjectCleanupIntents)
        .where(eq(bufferObjectCleanupIntents.organizationId, f.organizationId));
      const end = {
        nextAttemptAt: new Date(
          draft.closedAt.getTime() + UNLANDED_DESKTOP_CHECKPOINT_RETENTION_MS,
        ),
        status: BUFFER_OBJECT_CLEANUP_INTENT_STATUS.ORPHANED,
      };
      expect(
        cleanups.toSorted((a, b) => compareCodeUnit(a.objectKey, b.objectKey)),
      ).toEqual(
        [draft.objectKey, copiedKey]
          .toSorted(compareCodeUnit)
          .map((objectKey) => ({ objectKey, ...end })),
      );
      await cleanUpWhenDue(f);
      const left = [...f.fake.objects.keys()];
      expect(
        [draft.objectKey, copiedKey].filter((objectKey) =>
          left.some((key) => key.endsWith(objectKey)),
        ),
      ).toEqual([]);
    } finally {
      f.fake.stop();
    }
  },
);

test("a draft kept from a withdrawn version travels with that version", async () => {
  const f = await seed(false);
  try {
    const draft = await keepRecoveryDraft(f);
    const [withdrawn] = await db
      .update(entityVersions)
      .set({ deletedAt: HOUR_AGO, deletedBy: f.userId })
      .where(
        and(
          eq(entityVersions.entityId, f.documentId),
          eq(entityVersions.versionNumber, 1),
        ),
      )
      .returning({
        id: entityVersions.id,
        withdrawnAt: entityVersions.deletedAt,
      });
    await db
      .update(desktopEditSessions)
      .set({
        baseVersionId: withdrawn?.id ?? panic("The first version is missing"),
        closeReason: "version_withdrawn",
      })
      .where(eq(desktopEditSessions.id, draft.id));

    expect(await f.run(true)).toHaveProperty("entityId");

    expect(
      await db
        .select({
          workspaceId: desktopEditSessions.workspaceId,
          closeReason: desktopEditSessions.closeReason,
          versionNumber: entityVersions.versionNumber,
          withdrawnAt: entityVersions.deletedAt,
        })
        .from(desktopEditSessions)
        .innerJoin(
          entityVersions,
          eq(entityVersions.id, desktopEditSessions.baseVersionId),
        )
        .where(eq(desktopEditSessions.id, draft.id)),
    ).toEqual([
      {
        workspaceId: f.targetWorkspaceId,
        closeReason: "version_withdrawn",
        versionNumber: 1,
        withdrawnAt: withdrawn?.withdrawnAt ?? panic("Nothing was withdrawn"),
      },
    ]);
  } finally {
    f.fake.stop();
  }
});

test("the target matter alone decides who may recover a draft that travelled", async () => {
  const f = await seed(false);
  try {
    const draft = await keepRecoveryDraft(f);
    const join = async (
      role: "owner" | "member",
      workspaceId: SafeId<"workspace">,
    ) => {
      const userId = await addMember(f, role);
      await db.insert(workspaceMembers).values({ workspaceId, userId });
      return userId;
    };
    const sourceOwner = await join("owner", f.sourceWorkspaceId);
    const targetOwner = await join("owner", f.targetWorkspaceId);
    const targetMember = await join("member", f.targetWorkspaceId);
    const recoverable = async (
      userId: SafeId<"user">,
      workspaceId: SafeId<"workspace">,
      entityId: SafeId<"entity">,
    ) =>
      await db.transaction(async (tx) =>
        (
          await eligibleDrafts(testTransaction(tx), {
            entityId,
            memberRole: sessionMemberRole("owner"),
            organizationId: f.organizationId,
            userId,
            workspaceId,
          })
        ).map(({ id }) => id),
      );
    const before = [f.sourceWorkspaceId, f.documentId] as const;
    expect(await recoverable(sourceOwner, ...before)).toEqual([draft.id]);
    expect(await recoverable(targetOwner, ...before)).toEqual([]);

    expect(await f.run(true)).toHaveProperty("entityId");
    const [carried] = await db
      .select({ entityId: desktopEditSessions.entityId })
      .from(desktopEditSessions)
      .where(eq(desktopEditSessions.id, draft.id));
    const after = [
      f.targetWorkspaceId,
      carried?.entityId ?? panic("The draft was removed"),
    ] as const;
    expect(await recoverable(targetOwner, ...after)).toEqual([draft.id]);
    expect(await recoverable(sourceOwner, ...after)).toEqual([]);
    expect(await recoverable(targetMember, ...after)).toEqual([]);
    expect(await recoverable(sourceOwner, ...before)).toEqual([]);
  } finally {
    f.fake.stop();
  }
});

test.each([
  { role: "owner" as const, code: "entity_transfer_unsaved_text" },
  { role: "member" as const, code: "entity_transfer_unavailable" },
])(
  "only someone who may recover drafts learns that one has no column to go to ($role)",
  async ({ role, code }) => {
    const f = await seed(false);
    try {
      const propertyId = createSafeId<"property">();
      await db.insert(properties).values({
        id: propertyId,
        workspaceId: f.sourceWorkspaceId,
        name: "Signed copy",
        content: { type: "file", version: 1 },
        tool: { type: "manual-input", version: 1 },
        status: "fresh",
        kinds: ["document"],
      });
      const { id } = await keepRecoveryDraft(f, propertyId);
      const before = await sourceState(f);
      const refused = await f.run(true, {}, role);
      expect(refused).toMatchObject({ code: 409, response: { code } });
      expect(JSON.stringify(refused).includes("Signed copy")).toBe(
        role === "owner",
      );
      expect(JSON.stringify(refused).includes("draft")).toBe(role === "owner");
      expect(await sourceState(f)).toEqual(before);
      expect(
        await db.$count(desktopEditSessions, eq(desktopEditSessions.id, id)),
      ).toBe(1);
    } finally {
      f.fake.stop();
    }
  },
);

test.each(["desktop", "signing"] as const)(
  "folder move allows an expired open %s session on a child",
  async (kind) => {
    const f = await seed(true);
    const clearSession = await removalBlockers[kind](f);
    // A fixed old timestamp keeps this a liveness test, independent of how
    // long the handler takes to reach either removal-state check.
    const tokenExpiresAt = new Date("2020-01-01T00:00:00.000Z");
    try {
      switch (kind) {
        case "desktop": {
          const expired = await db
            .update(desktopEditSessions)
            .set({ tokenExpiresAt })
            .where(eq(desktopEditSessions.entityId, f.documentId))
            .returning({
              status: desktopEditSessions.status,
              tokenExpiresAt: desktopEditSessions.tokenExpiresAt,
            });
          expect(expired).toEqual([{ status: "open", tokenExpiresAt }]);
          break;
        }
        case "signing": {
          const expired = await db
            .update(pdfSigningSessions)
            .set({ tokenExpiresAt })
            .where(eq(pdfSigningSessions.entityId, f.documentId))
            .returning({
              status: pdfSigningSessions.status,
              tokenExpiresAt: pdfSigningSessions.tokenExpiresAt,
            });
          expect(expired).toEqual([{ status: "open", tokenExpiresAt }]);
          break;
        }
        default: {
          const exhaustive: never = kind;
          throw new TypeError("Unexpected session kind", { cause: exhaustive });
        }
      }
      expect(await f.run(true)).toHaveProperty("entityId");
      expect(
        await db.$count(
          entities,
          eq(entities.workspaceId, f.sourceWorkspaceId),
        ),
      ).toBe(0);
      expect(
        await db.$count(
          entities,
          eq(entities.workspaceId, f.targetWorkspaceId),
        ),
      ).toBe(2);
      expect(
        f.fake.requests.filter(({ method }) => method === "COPY"),
      ).toHaveLength(2);
      expect(f.fake.objects.size).toBe(2);
      expect(
        [...f.fake.objects.keys()].every((key) =>
          key.includes(f.targetWorkspaceId),
        ),
      ).toBe(true);
    } finally {
      await clearSession();
      f.fake.stop();
    }
  },
  30_000,
);

test("move refuses a source beyond the version read limit without suggesting retry or copying objects", async () => {
  const f = await seed(false);
  try {
    await db.insert(entityVersions).values(
      Array.from({ length: LIMITS.versionsPerEntity - 1 }, (_, index) => ({
        id: createSafeId<"entityVersion">(),
        entityId: f.documentId,
        workspaceId: f.sourceWorkspaceId,
        versionNumber: index + 3,
      })),
    );
    const objects = [...f.fake.objects.entries()];
    expect(await f.run(true)).toMatchObject({
      code: 409,
      response: { code: "entity_transfer_source_limit", retryable: false },
    });
    expect(f.fake.requests.filter(({ method }) => method === "COPY")).toEqual(
      [],
    );
    expect([...f.fake.objects.entries()]).toEqual(objects);
    expect(
      await db.$count(
        entityVersions,
        eq(entityVersions.workspaceId, f.sourceWorkspaceId),
      ),
    ).toBe(LIMITS.versionsPerEntity + 1);
    expect(
      await db.$count(entities, eq(entities.workspaceId, f.targetWorkspaceId)),
    ).toBe(0);
  } finally {
    f.fake.stop();
  }
}, 30_000);

const sourceState = async ({ sourceWorkspaceId }: Fixture) => ({
  entities: await db.query.entities.findMany({
    where: { workspaceId: { eq: sourceWorkspaceId } },
    orderBy: { id: "asc" },
    limit: 100,
  }),
  versions: await db.query.entityVersions.findMany({
    where: { workspaceId: { eq: sourceWorkspaceId } },
    orderBy: { id: "asc" },
    limit: 100,
  }),
  fields: await db.query.fields.findMany({
    where: { workspaceId: { eq: sourceWorkspaceId } },
    orderBy: { id: "asc" },
    limit: 100,
  }),
});
const cases = [
  "new version",
  "restored version",
  "deleted historical version",
  "rename",
  "field edit",
  "version metadata",
  "reparent",
  "read-only",
  "added child",
  "deleted child",
] as const;
test.each(cases)(
  "move refuses a committed %s change without changing source rows or storage",
  async (change) => {
    const f = await seed(
      change === "added child" ||
        change === "deleted child" ||
        change === "reparent",
    );
    const hold = f.fake.holdNext({
      method: "COPY",
      keyIncludes: f.targetWorkspaceId,
    });
    const moving = f.run(true);
    try {
      await Promise.race([
        hold.reached,
        moving.then(() => {
          throw new TypeError("Transfer settled before storage barrier");
        }),
      ]);
      const before = await sourceState(f);
      switch (change) {
        case "new version": {
          const fileId = allocateFileObject();
          f.fake.put(
            envBase.S3_BUCKET,
            f.key(fileId),
            "new file",
            "text/plain",
          );
          const outcome = await f.safeDb(
            async (tx) =>
              await writeFileVersion({
                authority: CALLER_AUTHORIZED,
                tx,
                organizationId: f.organizationId,
                workspaceId: f.sourceWorkspaceId,
                entityId: f.documentId,
                userId: f.userId,
                recordAuditEvent: noAudit,
                entityVersionId: createSafeId<"entityVersion">(),
                fieldId: createSafeId<"field">(),
                fileId,
                fileName: "New.txt",
                mimeType: "text/plain",
                encryption: serverBuiltFileEncryption(),
                sizeBytes: 8,
                sha256Hex: "b".repeat(64),
                source: null,
                savedRooms: [],
                writePolicy: { type: "replace-current-file" },
              }),
          );
          expect(Result.isOk(outcome)).toBe(true);
          if (Result.isError(outcome)) {
            throw outcome.error;
          }
          expect(outcome.value.status).toBe("ok");
          break;
        }
        case "restored version": {
          const restored = createSafeId<"entityVersion">();
          await db.insert(entityVersions).values({
            id: restored,
            entityId: f.documentId,
            workspaceId: f.sourceWorkspaceId,
            versionNumber: 3,
          });
          const oldFields = await db.query.fields.findMany({
            where: { entityVersionId: { eq: f.firstVersionId } },
            limit: 100,
          });
          await db.insert(fields).values(
            oldFields.map(({ content, propertyId }) => ({
              id: createSafeId<"field">(),
              entityVersionId: restored,
              workspaceId: f.sourceWorkspaceId,
              propertyId,
              content,
            })),
          );
          await db
            .update(entities)
            .set({ currentVersionId: restored })
            .where(eq(entities.id, f.documentId));
          break;
        }
        case "deleted historical version":
          await db
            .update(entityVersions)
            .set({ deletedAt: new Date() })
            .where(eq(entityVersions.id, f.firstVersionId));
          break;
        case "rename":
          await db
            .update(entities)
            .set({ name: "Renamed.txt" })
            .where(eq(entities.id, f.documentId));
          break;
        case "field edit":
          await db
            .update(fields)
            .set({ content: { ...f.content, fileName: "Changed.txt" } })
            .where(eq(fields.id, f.fieldId));
          break;
        case "read-only":
          await db
            .update(entities)
            .set({ readOnly: true })
            .where(eq(entities.id, f.documentId));
          break;
        case "reparent":
          await db
            .update(entities)
            .set({ parentId: null })
            .where(eq(entities.id, f.documentId));
          break;
        case "version metadata":
          await db
            .update(entityVersions)
            .set({ label: "Revised" })
            .where(eq(entityVersions.id, f.firstVersionId));
          break;
        case "added child": {
          const childId = createSafeId<"entity">();
          const versionId = createSafeId<"entityVersion">();
          await db.insert(entities).values({
            id: childId,
            kind: "folder",
            name: "Added",
            parentId: f.folderId,
            workspaceId: f.sourceWorkspaceId,
          });
          await db.insert(entityVersions).values({
            id: versionId,
            entityId: childId,
            workspaceId: f.sourceWorkspaceId,
            versionNumber: 1,
          });
          await db
            .update(entities)
            .set({ currentVersionId: versionId })
            .where(eq(entities.id, childId));
          break;
        }
        case "deleted child":
          await db.delete(entities).where(eq(entities.id, f.documentId));
          break;
      }
      const edited = await sourceState(f);
      expect(edited).not.toEqual(before);
      const sourceObjects = [...f.fake.objects.entries()].filter(([key]) =>
        key.includes(f.sourceWorkspaceId),
      );
      hold.release();
      expect(await moving).toMatchObject({ code: 409 });
      expect(await sourceState(f)).toEqual(edited);
      expect(
        await db.$count(
          entities,
          eq(entities.workspaceId, f.targetWorkspaceId),
        ),
      ).toBe(0);
      expect(
        await db.$count(
          entityVersions,
          eq(entityVersions.workspaceId, f.targetWorkspaceId),
        ),
      ).toBe(0);
      expect(
        await db.$count(fields, eq(fields.workspaceId, f.targetWorkspaceId)),
      ).toBe(0);
      expect([...f.fake.objects.entries()]).toEqual(sourceObjects);
    } finally {
      hold.release();
      await moving;
      f.fake.stop();
    }
  },
  30_000,
);

test.each([
  { moved: "document", older: "source", documents: 1, versions: 2 },
  { moved: "document", older: "target", documents: 1, versions: 2 },
  { moved: "folder", older: "source", documents: 2, versions: 3 },
  { moved: "folder", older: "target", documents: 2, versions: 3 },
] as const)(
  "an unchanged $moved move carries its whole history and removes source objects when the $older matter is older",
  async ({ moved, older, documents, versions }) => {
    const f = await seed(moved === "folder", older);
    try {
      expect(await f.run(true)).toHaveProperty("entityId");
      expect(
        await db.$count(
          entities,
          eq(entities.workspaceId, f.sourceWorkspaceId),
        ),
      ).toBe(0);
      expect(
        await db.$count(
          entities,
          eq(entities.workspaceId, f.targetWorkspaceId),
        ),
      ).toBe(documents);
      expect(
        await db.$count(
          entityVersions,
          eq(entityVersions.workspaceId, f.targetWorkspaceId),
        ),
      ).toBe(versions);
      expect(
        [...f.fake.objects.keys()].every((key) =>
          key.includes(f.targetWorkspaceId),
        ),
      ).toBe(true);
      expect(f.fake.objects.size).toBe(2);
      expect(
        [...f.fake.objects.values()]
          .map(({ bytes }) => new TextDecoder().decode(bytes))
          .toSorted(),
      ).toEqual(["history", "original"]);
    } finally {
      f.fake.stop();
    }
  },
  30_000,
);

/** Mark the seeded first version deleted, as the version delete handler does. */
const tombstoneFirstVersion = async (f: Fixture) => {
  const tombstone = {
    deletedAt: new Date("2026-10-01T09:30:00.000Z"),
    deletedBy: f.userId,
    stamp: "SRC/1.v1",
    verificationCode: generateVerificationCode(),
  };
  await db
    .update(entityVersions)
    .set(tombstone)
    .where(eq(entityVersions.id, f.firstVersionId));
  return tombstone;
};

const workspaceVersions = async (workspaceId: SafeId<"workspace">) =>
  await db.query.entityVersions.findMany({
    where: { workspaceId: { eq: workspaceId } },
    orderBy: { versionNumber: "asc" },
    with: { fields: { columns: { content: true }, limit: 10 } },
    limit: 100,
  });

const fileIdOf = (
  version: Awaited<ReturnType<typeof workspaceVersions>>[number] | undefined,
) => {
  const content = version?.fields.at(0)?.content;
  return content?.type === "file" && content.id
    ? content.id
    : panic("Version has no file");
};

// timeout: a full transfer over the in-process database and fake storage, like the other transfers here.
test("a move carries a deleted version with its tombstone and object, still hidden from reads", async () => {
  const f = await seed(false);
  try {
    const tombstone = await tombstoneFirstVersion(f);

    expect(await f.run(true)).toHaveProperty("entityId");

    expect(
      await db.$count(entities, eq(entities.workspaceId, f.sourceWorkspaceId)),
    ).toBe(0);
    expect(
      await db.$count(
        entityVersions,
        eq(entityVersions.workspaceId, f.sourceWorkspaceId),
      ),
    ).toBe(0);
    const [moved, current, ...rest] = await workspaceVersions(
      f.targetWorkspaceId,
    );
    expect(rest).toEqual([]);
    expect(moved).toEqual(
      expect.objectContaining({ versionNumber: 1, ...tombstone }),
    );
    expect(current).toMatchObject({
      versionNumber: 2,
      deletedAt: null,
      deletedBy: null,
    });

    // The tombstone's object was copied under the target matter and is the
    // one its field references; nothing is left under the source matter.
    const movedObject = f.fake.objects.get(
      `${envBase.S3_BUCKET}/${createFileKey({
        organizationId: f.organizationId,
        workspaceId: f.targetWorkspaceId,
        fileId: fileIdOf(moved),
        mimeType: "text/plain",
      })}`,
    );
    expect(new TextDecoder().decode(movedObject?.bytes)).toBe("history");
    expect(
      [...f.fake.objects.keys()].every((key) =>
        key.includes(f.targetWorkspaceId),
      ),
    ).toBe(true);

    const currentVersion = current ?? panic("Moved document has no version");
    const listed = await Result.gen(() =>
      readVersionsHandler({
        safeDb: f.safeDb,
        workspaceId: f.targetWorkspaceId,
        entityId: currentVersion.entityId,
        before: undefined,
        filePropertyId: undefined,
      }),
    );
    if (Result.isError(listed)) {
      throw listed.error;
    }
    expect(listed.value.versions.map(({ id }) => id)).toEqual([
      currentVersion.id,
    ]);
  } finally {
    f.fake.stop();
  }
}, 30_000);

// timeout: a full transfer over the in-process database and fake storage, like the other transfers here.
test("a plain copy is a new document: only the current version, no tombstones", async () => {
  const f = await seed(false);
  try {
    await tombstoneFirstVersion(f);
    const before = await sourceState(f);

    expect(await f.run(false)).toHaveProperty("entityId");

    const copied = await workspaceVersions(f.targetWorkspaceId);
    expect(copied).toHaveLength(1);
    expect(copied[0]).toMatchObject({
      versionNumber: 1,
      deletedAt: null,
      deletedBy: null,
    });
    expect(
      f.fake.requests.filter(({ method }) => method === "COPY"),
    ).toHaveLength(1);
    expect(
      new TextDecoder().decode(
        f.fake.objects.get(
          `${envBase.S3_BUCKET}/${createFileKey({
            organizationId: f.organizationId,
            workspaceId: f.targetWorkspaceId,
            fileId: fileIdOf(copied[0]),
            mimeType: "text/plain",
          })}`,
        )?.bytes,
      ),
    ).toBe("original");
    expect(await sourceState(f)).toEqual(before);
  } finally {
    f.fake.stop();
  }
}, 30_000);

test("plain copy retains its snapshot when source name changes during storage copy", async () => {
  const f = await seed(false);
  const hold = f.fake.holdNext({
    method: "COPY",
    keyIncludes: f.targetWorkspaceId,
  });
  const copying = f.run(false);
  try {
    await Promise.race([
      hold.reached,
      copying.then(() => {
        throw new TypeError("Copy settled before storage barrier");
      }),
    ]);
    await db
      .update(entities)
      .set({ name: "Later.txt" })
      .where(eq(entities.id, f.documentId));
    const edited = await sourceState(f);
    hold.release();
    expect(await copying).toHaveProperty("entityId");
    expect(await sourceState(f)).toEqual(edited);
    const target = await db.query.entities.findFirst({
      where: { workspaceId: { eq: f.targetWorkspaceId } },
    });
    expect(target?.name).toBe("Original.txt");
    expect(
      await db.$count(
        entityVersions,
        eq(entityVersions.workspaceId, f.targetWorkspaceId),
      ),
    ).toBe(1);
    expect(f.fake.objects.size).toBe(3);
  } finally {
    hold.release();
    await copying;
    f.fake.stop();
  }
}, 30_000);

// timeout: three transfers over the in-process database and fake storage.
test.each([
  { shape: "document", folder: false },
  { shape: "folder", folder: true },
] as const)(
  "repeating a $shape copy under the same target id returns the first copy",
  async ({ folder }) => {
    const f = await seed(folder);
    const targetEntityId = createSafeId<"entity">();
    const chosen = {
      targetEntityId,
      ...(folder ? {} : { sourceFieldId: f.fieldId }),
    };
    const copies = async () =>
      await db.$count(entities, eq(entities.workspaceId, f.targetWorkspaceId));
    const hold = f.fake.holdNext({
      method: "COPY",
      keyIncludes: f.targetWorkspaceId,
    });
    const first = f.run(false, chosen);
    try {
      await Promise.race([
        hold.reached,
        first.then(() => {
          throw new TypeError("Copy settled before storage barrier");
        }),
      ]);
      // The first request is still copying its file when the repeat arrives.
      const overlapping = await f.run(false, chosen);
      hold.release();
      const expected = {
        entityId: targetEntityId,
        entityIds: folder
          ? [targetEntityId, expect.any(String)]
          : [targetEntityId],
        field: folder
          ? null
          : {
              sourceEntityId: f.documentId,
              sourceFieldId: f.fieldId,
              entityId: targetEntityId,
              fieldId: expect.any(String),
            },
        droppedColumns: [],
        droppedFiles: { count: 0, files: [] },
      };
      expect(overlapping).toEqual(expected);
      expect(await first).toEqual(overlapping);
      expect(await f.run(false, chosen)).toEqual(overlapping);
      expect(await copies()).toBe(folder ? 2 : 1);
    } finally {
      hold.release();
      await first;
      f.fake.stop();
    }
  },
);

test("a copy under an id another item has is refused and leaves nothing", async () => {
  const f = await seed(false);
  try {
    const objectsBefore = [...f.fake.objects.keys()].toSorted();
    expect(await f.run(false, { targetEntityId: f.documentId })).toMatchObject({
      code: 409,
      response: {
        code: "copy_target_id_in_use",
        message: "targetEntityId is already in use.",
        hint: "Send a new targetEntityId, or omit it.",
      },
    });
    expect(
      await db.$count(entities, eq(entities.workspaceId, f.targetWorkspaceId)),
    ).toBe(0);
    expect([...f.fake.objects.keys()].toSorted()).toEqual(objectsBefore);
  } finally {
    f.fake.stop();
  }
});

test("a move refuses a chosen target id", async () => {
  const f = await seed(false);
  try {
    expect(
      await f.run(true, { targetEntityId: createSafeId<"entity">() }),
    ).toMatchObject({ code: 400 });
    expect(
      await db.$count(entities, eq(entities.workspaceId, f.targetWorkspaceId)),
    ).toBe(0);
  } finally {
    f.fake.stop();
  }
});

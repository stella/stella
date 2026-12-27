import { panic, Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { and, eq, inArray } from "drizzle-orm";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { dbClock } from "@stll/test-kit/db";

import { member, organization, user } from "@/api/db/auth-schema";
import type { SafeDb } from "@/api/db/safe-db";
import {
  bufferObjectCleanupIntents,
  desktopEditSessions,
  entities,
  entityVersions,
  fields,
  notifications,
  properties,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import { deleteEntitiesHandler } from "@/api/handlers/entities/delete";
import listDrafts from "@/api/handlers/entities/recovery-drafts/list";
import listMatterDrafts from "@/api/handlers/entities/recovery-drafts/matter/list";
import { deleteEntityVersionHandler } from "@/api/handlers/entities/versions/delete";
import { removeWorkspaceMemberHandler } from "@/api/handlers/workspaces/members/remove";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { hashDesktopEditSessionToken } from "@/api/lib/desktop-edit-sessions";
import { createFileKey } from "@/api/lib/file-key";
import { drainOwedWork } from "@/api/lib/idempotency/owed-work";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { UNLANDED_DESKTOP_CHECKPOINT_RETENTION_MS } from "@/api/lib/scheduler/tasks/desktop-edit-session-expiry-cleanup";
import { OWED_WORKS } from "@/api/lib/scheduler/tasks/owed-work";
import { recordNewOrganizationAccessState } from "@/api/lib/usage/organization-access-state";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import {
  createTestHandlerContext,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { executeRowsDatabase } from "@/api/tests/helpers/pglite-rows-scoped-db";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// Text a person saved in an edit is kept for a while when somebody else ends
// that edit by deleting the document or withdrawing the version it began on.

let db: TestDatabase;
const orgIds: SafeId<"organization">[] = [];
const userIds: SafeId<"user">[] = [];

// timeout: Boot the shared PGlite engine and complete schema before assertions.
beforeAll(
  async () => {
    db = await getTestDb();
  },
  { timeout: 30_000 },
);

afterEach(async () => {
  await deleteOrganizationsForTest(db, orgIds.splice(0));
  await db.delete(user).where(inArray(user.id, userIds.splice(0)));
});

afterAll(async () => {
  await releaseTestDb();
});

/** One folder holding one document with two versions, edited by its author. */
const seed = async () => {
  const organizationId = mintAuthProviderId<"organization">();
  const actors = {
    owner: mintAuthProviderId<"user">(),
    author: mintAuthProviderId<"user">(),
    colleague: mintAuthProviderId<"user">(),
  };
  const workspaceId = createSafeId<"workspace">();
  const folderId = createSafeId<"entity">();
  const documentId = createSafeId<"entity">();
  const propertyId = createSafeId<"property">();
  const first = createSafeId<"entityVersion">();
  const current = createSafeId<"entityVersion">();
  const [created] = await db
    .insert(organization)
    .values({
      id: organizationId,
      name: "Kept drafts",
      slug: organizationId,
      createdAt: dbClock.now(),
    })
    .returning({ now: organization.createdAt });
  const now = created?.now ?? panic("Expected the seeded organization");
  orgIds.push(organizationId);
  await db.insert(user).values(
    Object.entries(actors).map(([name, id]) => ({
      id,
      name,
      email: `${id}@example.test`,
    })),
  );
  userIds.push(...Object.values(actors));
  await recordNewOrganizationAccessState(db, { organizationId, now });
  await db.insert(member).values(
    Object.values(actors).map((userId) => ({
      id: mintAuthProviderIdValue(),
      userId,
      organizationId,
      role: userId === actors.owner ? "owner" : "member",
      createdAt: now,
    })),
  );
  await db.insert(workspaces).values({
    id: workspaceId,
    organizationId,
    name: "Matter",
    reference: "M",
  });
  await db
    .insert(workspaceMembers)
    .values(Object.values(actors).map((userId) => ({ workspaceId, userId })));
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
  await db.insert(entities).values([
    { id: folderId, workspaceId, kind: "folder", name: "Folder" },
    {
      id: documentId,
      workspaceId,
      kind: "document",
      name: "Agreement.docx",
      parentId: folderId,
    },
  ]);
  await db.insert(entityVersions).values(
    [first, current].map((id, index) => ({
      id,
      entityId: documentId,
      workspaceId,
      versionNumber: index + 1,
    })),
  );
  await db.insert(fields).values(
    [first, current].map((entityVersionId) => ({
      id: createSafeId<"field">(),
      entityVersionId,
      workspaceId,
      propertyId,
      content: {
        type: "file" as const,
        version: 1 as const,
        id: createSafeId<"userFile">(),
        fileName: "Agreement.docx",
        mimeType: DOCX_MIME_TYPE,
        sizeBytes: 8,
        encrypted: false,
        sha256Hex: "a".repeat(64),
        pdfFileId: null,
      },
    })),
  );
  await db
    .update(entities)
    .set({ currentVersionId: current })
    .where(eq(entities.id, documentId));

  const safeDbFor = (userId: SafeId<"user">) =>
    asTestRaw<SafeDb>(createSafeDb(db, [workspaceId], organizationId, userId));

  const edit = async (text: "saved" | "nothing-saved") => {
    const id = createSafeId<"desktopEditSession">();
    const checkpointFileId = createSafeId<"userFile">();
    await db.insert(desktopEditSessions).values({
      id,
      workspaceId,
      entityId: documentId,
      propertyId,
      baseVersionId: current,
      createdBy: actors.author,
      fileType: "docx",
      fileName: "Agreement.docx",
      checkpointFileId,
      ...(text === "saved"
        ? {
            checkpointSha256Hex: "b".repeat(64),
            checkpointSizeBytes: 8,
            checkpointUpdatedAt: now,
          }
        : {}),
      sessionTokenHash: hashDesktopEditSessionToken(id),
      tokenExpiresAt: new Date(now.getTime() + 3_600_000),
      onExpiry: "finalize",
    });
    return { id, checkpointFileId };
  };

  const remove = async (
    entityId: SafeId<"entity">,
    by: keyof typeof actors = "owner",
  ) => {
    const removed = await Result.gen(() =>
      deleteEntitiesHandler({
        body: { entityIds: [entityId] },
        enqueueCleanup: async () => undefined,
        flushSearchRepairs: async () => ({ failed: 0, repaired: 0 }),
        organizationId,
        recordAuditEvent: async () => undefined,
        safeDb: safeDbFor(actors[by]),
        deletedByUserId: actors[by],
        workspaceId,
      }),
    );
    Result.unwrap(removed);
  };

  return {
    actors,
    documentId,
    edit,
    organizationId,
    workspaceId,
    removeDocument: async (by: keyof typeof actors) =>
      await remove(documentId, by),
    /** Each one fails the test when it is refused. */
    end: {
      "deleting the document": async () => await remove(documentId),
      "deleting its folder": async () => await remove(folderId),
      "withdrawing the version": async () => {
        const withdrawn = await Result.gen(() =>
          deleteEntityVersionHandler({
            safeDb: safeDbFor(actors.owner),
            workspaceId,
            entityId: documentId,
            versionId: current,
            deletedByUserId: actors.owner,
            recordAuditEvent: async () => undefined,
            processPromotedVersion: async () => undefined,
          }),
        );
        Result.unwrap(withdrawn);
      },
    },
    /** The author leaves the matter themselves. */
    leave: async () =>
      Result.unwrap(
        await Result.gen(() =>
          removeWorkspaceMemberHandler({
            safeDb: safeDbFor(actors.author),
            workspaceId,
            userId: actors.author,
            actorUserId: actors.author,
            recordAuditEvent: async () => undefined,
            dependencies: {
              broadcastSessionEvent: () => undefined,
              broadcastWorkspaceResourceSetUpdated: () => undefined,
              closeSessionConnections: () => undefined,
              endRunsWithoutAccessSoon: () => undefined,
              revokeWorkspaceSseAccess: async () => undefined,
            },
          }),
        ),
      ),
    draftsOfMatter: async (actor: keyof typeof actors) => {
      const userId = actors[actor];
      return await listMatterDrafts.handler(
        createTestHandlerContext<
          Parameters<typeof listMatterDrafts.handler>[0]
        >({
          workspaceId,
          memberRole: sessionMemberRole(actor === "owner" ? "owner" : "member"),
          session: { activeOrganizationId: organizationId },
          user: { id: userId, email: `${userId}@example.test` },
          params: { workspaceId },
          safeDb: safeDbFor(userId),
          scopedDb: NO_DB,
          audit: async () => undefined,
        }),
      );
    },
    drafts: async (actor: keyof typeof actors) => {
      const userId = actors[actor];
      return await listDrafts.handler(
        createTestHandlerContext<Parameters<typeof listDrafts.handler>[0]>({
          workspaceId,
          memberRole: sessionMemberRole(actor === "owner" ? "owner" : "member"),
          session: { activeOrganizationId: organizationId },
          user: { id: userId, email: `${userId}@example.test` },
          params: { workspaceId, entityId: documentId },
          safeDb: safeDbFor(userId),
          scopedDb: NO_DB,
          audit: async () => undefined,
        }),
      );
    },
  };
};

type Seeded = Awaited<ReturnType<typeof seed>>;

const readEdit = async (id: SafeId<"desktopEditSession">) =>
  (
    await db
      .select({
        status: desktopEditSessions.status,
        closedAt: desktopEditSessions.closedAt,
        checkpointFileId: desktopEditSessions.checkpointFileId,
        sizeBytes: desktopEditSessions.checkpointSizeBytes,
      })
      .from(desktopEditSessions)
      .where(eq(desktopEditSessions.id, id))
  ).at(0);

const readRemovalOf = async (
  { organizationId, workspaceId }: Seeded,
  fileId: SafeId<"userFile">,
) =>
  await db
    .select({ at: bufferObjectCleanupIntents.nextAttemptAt })
    .from(bufferObjectCleanupIntents)
    .where(
      and(
        eq(bufferObjectCleanupIntents.workspaceId, workspaceId),
        eq(
          bufferObjectCleanupIntents.objectKey,
          createFileKey({
            organizationId,
            workspaceId,
            fileId,
            mimeType: DOCX_MIME_TYPE,
          }),
        ),
      ),
    );

const takeMatterFromAuthor = async ({ actors, workspaceId }: Seeded) => {
  await db
    .delete(workspaceMembers)
    .where(
      and(
        eq(workspaceMembers.workspaceId, workspaceId),
        eq(workspaceMembers.userId, actors.author),
      ),
    );
};

/** Runs the news the matter owes, and reads what reached anybody. */
const tellAuthors = async ({ organizationId }: Seeded) => {
  await drainOwedWork({
    db: executeRowsDatabase(db),
    works: OWED_WORKS,
    limit: 20,
    signal: new AbortController().signal,
  });
  return await db
    .select({
      userId: notifications.userId,
      kind: notifications.kind,
      entityType: notifications.entityType,
      entityId: notifications.entityId,
      workspaceId: notifications.workspaceId,
      metadata: notifications.metadata,
    })
    .from(notifications)
    .where(eq(notifications.organizationId, organizationId));
};

const endings = [
  "deleting the document",
  "deleting its folder",
  "withdrawing the version",
] as const satisfies readonly (keyof Seeded["end"])[];

describe("saved text of an edit somebody else ends", () => {
  test.each(endings)(
    "%s keeps it, and its file goes after the retention period",
    async (ending) => {
      const matter = await seed();
      const { id, checkpointFileId } = await matter.edit("saved");

      await matter.end[ending]();

      const kept = await readEdit(id);
      expect(kept).toEqual({
        status: "revoked",
        closedAt: expect.any(Date),
        checkpointFileId,
        sizeBytes: 8,
      });
      const closedAt = kept?.closedAt ?? panic("A kept draft is closed");
      expect(await readRemovalOf(matter, checkpointFileId)).toEqual([
        {
          at: new Date(
            closedAt.getTime() + UNLANDED_DESKTOP_CHECKPOINT_RETENTION_MS,
          ),
        },
      ]);
    },
  );

  test.each(endings)(
    "%s keeps nothing of an edit that saved nothing",
    async (ending) => {
      const matter = await seed();
      const { id, checkpointFileId } = await matter.edit("nothing-saved");

      await matter.end[ending]();

      expect((await readEdit(id))?.status).not.toBe("open");
      expect((await readEdit(id))?.status).not.toBe("revoked");
      expect(await readRemovalOf(matter, checkpointFileId)).toEqual([]);
    },
  );

  test("its author finds it again after the version was withdrawn", async () => {
    const matter = await seed();
    const { id } = await matter.edit("saved");
    await matter.end["withdrawing the version"]();

    expect(await matter.drafts("author")).toMatchObject({ drafts: [{ id }] });
    expect(await matter.drafts("owner")).toMatchObject({ drafts: [{ id }] });
    expect(await matter.drafts("colleague")).toEqual({ drafts: [] });
  });

  test.each(endings)(
    "%s tells its author who did it and until when it is kept",
    async (ending) => {
      const matter = await seed();
      const { id } = await matter.edit("saved");

      await matter.end[ending]();

      const closedAt =
        (await readEdit(id))?.closedAt ?? panic("A kept draft is closed");
      expect(await tellAuthors(matter)).toEqual([
        {
          userId: matter.actors.author,
          kind: "draft_kept",
          entityType: "recovery_draft",
          entityId: id,
          workspaceId: matter.workspaceId,
          metadata: {
            actorName: "owner",
            keptUntil:
              closedAt.getTime() + UNLANDED_DESKTOP_CHECKPOINT_RETENTION_MS,
          },
        },
      ]);
    },
  );

  test("nobody is told of what they did themselves", async () => {
    const matter = await seed();
    const { id } = await matter.edit("saved");
    await matter.removeDocument("author");

    expect((await readEdit(id))?.status).toBe("revoked");
    expect(await tellAuthors(matter)).toEqual([]);
  });

  test("an author who lost the matter since is not told", async () => {
    const matter = await seed();
    await matter.edit("saved");
    await matter.end["deleting the document"]();
    await takeMatterFromAuthor(matter);

    expect(await tellAuthors(matter)).toEqual([]);
  });

  test("the file of an edit its author left behind goes after the same period", async () => {
    const matter = await seed();
    const { id, checkpointFileId } = await matter.edit("saved");

    expect(await matter.leave()).toHaveProperty("id");

    const left = await readEdit(id);
    expect(left?.status).toBe("cancelled");
    const closedAt = left?.closedAt ?? panic("A left edit is closed");
    expect(await readRemovalOf(matter, checkpointFileId)).toEqual([
      {
        at: new Date(
          closedAt.getTime() + UNLANDED_DESKTOP_CHECKPOINT_RETENTION_MS,
        ),
      },
    ]);
  });

  test("the author of a deleted document's draft finds it in the matter", async () => {
    const matter = await seed();
    const { id } = await matter.edit("saved");
    await matter.end["deleting the document"]();

    expect(await matter.drafts("author")).toMatchObject({ code: 404 });
    expect(await matter.draftsOfMatter("author")).toMatchObject({
      drafts: [{ id, startedFromVersion: null }],
    });
    expect(await matter.draftsOfMatter("owner")).toMatchObject({
      drafts: [{ id }],
    });
    expect(await matter.draftsOfMatter("colleague")).toEqual({ drafts: [] });
  });

  test("a draft kept from a withdrawn version outlives the document too", async () => {
    const matter = await seed();
    const { id } = await matter.edit("saved");
    await matter.end["withdrawing the version"]();
    await matter.end["deleting the document"]();

    expect(await matter.draftsOfMatter("author")).toMatchObject({
      drafts: [{ id }],
    });
  });

  test("nothing is offered any more once the period is over", async () => {
    const matter = await seed();
    const { id } = await matter.edit("saved");
    await matter.end["deleting the document"]();
    await db
      .update(desktopEditSessions)
      .set({
        closedAt: dbClock.ago(UNLANDED_DESKTOP_CHECKPOINT_RETENTION_MS),
      })
      .where(eq(desktopEditSessions.id, id));

    expect(await matter.draftsOfMatter("author")).toEqual({ drafts: [] });
  });

  test("an author who lost the matter does not get it back", async () => {
    const matter = await seed();
    await matter.edit("saved");
    await matter.end["withdrawing the version"]();
    await takeMatterFromAuthor(matter);

    expect(await matter.drafts("author")).toEqual({ drafts: [] });
    expect(await matter.draftsOfMatter("author")).toEqual({ drafts: [] });
  });
});

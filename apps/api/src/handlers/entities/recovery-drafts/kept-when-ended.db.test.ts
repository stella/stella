import { panic, Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { and, eq, inArray, sql } from "drizzle-orm";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { dbClock } from "@stll/test-kit/db";

import { member, organization, user } from "@/api/db/auth-schema";
import { safeDbFromScoped } from "@/api/db/safe-db";
import type { SafeDb } from "@/api/db/safe-db";
import {
  BUFFER_OBJECT_CLEANUP_INTENT_STATUS,
  bufferObjectCleanupIntents,
  desktopEditSessions,
  entities,
  entityVersions,
  fields,
  notifications,
  properties,
  unsavedDocumentCopies,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import {
  createMembershipSafeDb,
  createMembershipScopedDb,
  createSafeDb,
} from "@/api/db/scoped";
import { deleteEntitiesHandler } from "@/api/handlers/entities/delete";
import askEndingText from "@/api/handlers/entities/ending-text/get";
import listDrafts from "@/api/handlers/entities/recovery-drafts/list";
import listMatterDrafts from "@/api/handlers/entities/recovery-drafts/matter/list";
import { deleteEntityVersionHandler } from "@/api/handlers/entities/versions/delete";
import { removeWorkspaceMemberHandler } from "@/api/handlers/workspaces/members/remove";
import type { AuditEvent, AuditRecorder } from "@/api/lib/audit-log";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { reconcileBufferObjectCleanupIntents } from "@/api/lib/buffer-intent-reconciliation";
import { hashDesktopEditSessionToken } from "@/api/lib/desktop-edit-sessions";
import { detachKeptDraftsOnTx } from "@/api/lib/entities/end-edits";
import { readEndingText } from "@/api/lib/entities/ending-text";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { createFileKey } from "@/api/lib/file-key";
import { drainOwedWork } from "@/api/lib/idempotency/owed-work";
import {
  type AuthorizedMemberRole,
  authorizedMemberRole,
  sessionMemberRole,
} from "@/api/lib/permission-authorization";
import { UNLANDED_DESKTOP_CHECKPOINT_RETENTION_MS } from "@/api/lib/scheduler/tasks/desktop-edit-session-expiry-cleanup";
import { OWED_WORKS } from "@/api/lib/scheduler/tasks/owed-work";
import { recordNewOrganizationAccessState } from "@/api/lib/usage/organization-access-state";
import { MCP_ALL_RESOURCE_SCOPES } from "@/api/mcp/constants";
import { loadAccessibleMcpWorkspaces } from "@/api/mcp/context";
import { TOOL_CONFIRMATION } from "@/api/mcp/tool-confirmation";
import { handleMcpToolCall } from "@/api/mcp/tools";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";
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
import {
  driverScopedDb,
  transactionScopedDb,
} from "@/api/tests/helpers/test-transaction";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// Text a person saved in an edit is kept for a while when somebody else ends
// that edit by deleting the document or withdrawing the version it began on.

const NO_DRAFTS = { drafts: [], nextCursor: null };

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

  const edit = async (
    text: "saved" | "nothing-saved",
    author: keyof typeof actors = "author",
  ) => {
    const id = createSafeId<"desktopEditSession">();
    const checkpointFileId = createSafeId<"userFile">();
    await db.insert(desktopEditSessions).values({
      id,
      workspaceId,
      entityId: documentId,
      propertyId,
      baseVersionId: current,
      createdBy: actors[author],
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

  /** Drafts of deleted documents, all kept at one moment like a folder's. */
  const keepMany = async (
    count: number,
    author: keyof typeof actors = "author",
  ) => {
    const ids = Array.from({ length: count }, () =>
      createSafeId<"desktopEditSession">(),
    );
    await db.insert(desktopEditSessions).values(
      ids.map((id) => ({
        id,
        workspaceId,
        entityId: null,
        propertyId,
        baseVersionId: null,
        createdBy: actors[author],
        fileType: "docx" as const,
        fileName: "Agreement.docx",
        checkpointFileId: createSafeId<"userFile">(),
        checkpointSha256Hex: "b".repeat(64),
        checkpointSizeBytes: 8,
        checkpointUpdatedAt: now,
        sessionTokenHash: hashDesktopEditSessionToken(id),
        tokenExpiresAt: now,
        status: "revoked" as const,
        closeReason: "document_deleted" as const,
        closedAt: now,
      })),
    );
    return ids;
  };

  const audited: AuditEvent[] = [];
  const recordAuditEvent: AuditRecorder = async (_tx, events) => {
    audited.push(...[events].flat());
  };

  type Attempt = {
    by?: keyof typeof actors;
    /** The value of the question the person said yes to. */
    confirmedUnsavedText?: string | undefined;
  };
  const remove = async (
    entityId: SafeId<"entity">,
    { by = "owner", confirmedUnsavedText }: Attempt,
  ) =>
    await Result.gen(() =>
      deleteEntitiesHandler({
        body: { entityIds: [entityId], confirmedUnsavedText },
        enqueueCleanup: async () => undefined,
        flushSearchRepairs: async () => ({ failed: 0, repaired: 0 }),
        organizationId,
        recordAuditEvent,
        safeDb: safeDbFor(actors[by]),
        deletedByUserId: actors[by],
        workspaceId,
      }),
    );
  /** One request each, with its answer. */
  const attempt = {
    "deleting the document": async (request: Attempt = {}) =>
      await remove(documentId, request),
    "deleting its folder": async (request: Attempt = {}) =>
      await remove(folderId, request),
    "withdrawing the version": async ({
      by = "owner",
      confirmedUnsavedText,
    }: Attempt = {}) =>
      await Result.gen(() =>
        deleteEntityVersionHandler({
          safeDb: safeDbFor(actors[by]),
          workspaceId,
          entityId: documentId,
          versionId: current,
          deletedByUserId: actors[by],
          confirmedUnsavedText,
          recordAuditEvent: async () => undefined,
          processPromotedVersion: async () => undefined,
        }),
      ),
  };
  /** Says yes when it is asked; fails the test when it is refused after that. */
  const confirm = async (
    ending: keyof typeof attempt,
    by: keyof typeof actors = "owner",
  ) => {
    const asked = await attempt[ending]({ by });
    const refusal = asked.isErr() ? asked.error : null;
    if (HandlerError.is(refusal) && refusal.code === "unsaved_text_would_end") {
      const confirmedUnsavedText = refusal.endingText?.confirmation;
      Result.unwrap(await attempt[ending]({ by, confirmedUnsavedText }));
      return;
    }
    Result.unwrap(asked);
  };

  /** The same endings as an agent or the command line asks for them. */
  const callTool = async (args: Record<string, unknown>) => {
    const identity = {
      organizationId,
      serverValidatedWorkspaceIds: [],
      userId: actors.owner,
    };
    const scopedDb = driverScopedDb(createMembershipScopedDb(db, identity));
    const accessible = await loadAccessibleMcpWorkspaces({
      organizationId,
      scopedDb,
    });
    const result = await handleMcpToolCall({
      toolName: "delete_document",
      args: { document_id: documentId, confirm: true, ...args },
      context: asTestRaw<AuthorizedMcpRequestContext>({
        accessibleWorkspaceIds: accessible.map(({ id }) => id),
        accessibleWorkspaceIdSet: new Set(accessible.map(({ id }) => id)),
        accessibleWorkspaceStatusById: new Map(
          accessible.map(({ id, status }) => [id, status]),
        ),
        accessibleWorkspaces: accessible,
        grantedScopes: MCP_ALL_RESOURCE_SCOPES,
        memberRole: "owner",
        organizationId,
        recordAuditEvent,
        safeDb: asTestRaw<SafeDb>(createMembershipSafeDb(db, identity)),
        scopedDb,
        toolConfirmation: TOOL_CONFIRMATION.caller,
        userId: actors.owner,
        userEmail: "owner@example.test",
      }),
    });
    const item = result.content.at(0);
    return {
      failed: result.isError === true,
      text: item?.type === "text" ? item.text : "",
    };
  };

  /** What the dialog asks the server when it opens. */
  const ask = async (
    ending: keyof typeof attempt,
    by: keyof typeof actors = "owner",
    memberRole: AuthorizedMemberRole = sessionMemberRole(
      by === "owner" ? "owner" : "member",
    ),
  ) => {
    const userId = actors[by];
    const targets = {
      "deleting the document": { type: "items", entityIds: [documentId] },
      "deleting its folder": { type: "items", entityIds: [folderId] },
      "withdrawing the version": { type: "version", versionId: current },
    } as const;
    const target = targets[ending];
    // Rights come from the membership, not from a list the test vouches for.
    const scopedDb = createMembershipScopedDb(db, {
      organizationId,
      serverValidatedWorkspaceIds: [],
      userId,
    });
    return await askEndingText.handler(
      createTestHandlerContext<Parameters<typeof askEndingText.handler>[0]>({
        workspaceId,
        memberRole,
        session: { activeOrganizationId: organizationId },
        user: { id: userId, email: `${userId}@example.test` },
        params: { workspaceId },
        body:
          target.type === "items"
            ? { type: target.type, entityIds: [...target.entityIds] }
            : target,
        // The route is declared as one that only reads: any write fails here.
        safeDb: safeDbFromScoped(
          async (run) =>
            await driverScopedDb(scopedDb)(async (tx) => {
              await tx.execute(sql`SET TRANSACTION READ ONLY`);
              return await run(tx);
            }),
        ),
        scopedDb: NO_DB,
        audit: async () => panic("A question records nothing"),
      }),
    );
  };

  /** Text the author's browser kept because the editor could not save it. */
  const keepCopy = async (author: keyof typeof actors = "author") => {
    const id = createSafeId<"unsavedDocumentCopy">();
    await db.insert(unsavedDocumentCopies).values({
      id,
      workspaceId,
      entityId: documentId,
      sessionId: createSafeId<"desktopEditSession">(),
      propertyId,
      createdBy: actors[author],
      fileName: "Agreement.docx",
      revision: 1,
      format: "docx",
      fileId: createSafeId<"userFile">(),
      sizeBytes: 8,
      sha256Hex: "c".repeat(64),
    });
    return id;
  };

  const isThere = async () => {
    const [document] = await db
      .select({ currentVersionId: entities.currentVersionId })
      .from(entities)
      .where(eq(entities.id, documentId));
    return document?.currentVersionId === current;
  };

  return {
    actors,
    ask,
    attempt,
    audited,
    callTool,
    current,
    documentId,
    edit,
    folderId,
    /** Whether the document still stands with the version that was current. */
    isThere,
    keepCopy,
    keepMany,
    organizationId,
    workspaceId,
    removeDocument: async (by: keyof typeof actors) =>
      await confirm("deleting the document", by),
    end: {
      "deleting the document": async () =>
        await confirm("deleting the document"),
      "deleting its folder": async () => await confirm("deleting its folder"),
      "withdrawing the version": async () =>
        await confirm("withdrawing the version"),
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
    draftsOfMatter: async (
      actor: keyof typeof actors,
      {
        cursor,
        memberRole = sessionMemberRole(actor === "owner" ? "owner" : "member"),
      }: { cursor?: string; memberRole?: AuthorizedMemberRole } = {},
    ) => {
      const userId = actors[actor];
      return await listMatterDrafts.handler(
        createTestHandlerContext<
          Parameters<typeof listMatterDrafts.handler>[0]
        >({
          workspaceId,
          memberRole,
          session: { activeOrganizationId: organizationId },
          user: { id: userId, email: `${userId}@example.test` },
          params: { workspaceId },
          query: cursor === undefined ? {} : { cursor },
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
          query: {},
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

/** What a request is refused with, or null when it went through. */
const questionOf = (
  answer: Awaited<ReturnType<Seeded["attempt"][(typeof endings)[number]]>>,
) => {
  if (answer.isOk()) {
    return null;
  }
  const { error } = answer;
  if (!HandlerError.is(error)) {
    return panic("The request failed instead of answering", error);
  }
  return { status: error.status, code: error.code, ...error.endingText };
};

const NOBODY = { own: false, names: [], others: 0 };

describe("before saved text ends", () => {
  test.each(endings)(
    "%s asks, names the author, and leaves everything as it is",
    async (ending) => {
      const matter = await seed();
      const { id } = await matter.edit("saved");

      const question = questionOf(await matter.attempt[ending]());

      expect(question).toEqual({
        status: 409,
        code: "unsaved_text_would_end",
        confirmation: expect.any(String),
        documents: 1,
        kept: { own: false, names: ["author"], others: 0 },
        keptDays: 30,
        lost: NOBODY,
      });
      expect(await matter.isThere()).toBe(true);
      expect((await readEdit(id))?.status).toBe("open");
      expect(await tellAuthors(matter)).toEqual([]);
    },
  );

  test.each(endings)("%s goes ahead with the answer", async (ending) => {
    const matter = await seed();
    const { id } = await matter.edit("saved");
    const question = questionOf(await matter.attempt[ending]());

    const answer = await matter.attempt[ending]({
      confirmedUnsavedText: question?.confirmation,
    });

    expect(questionOf(answer)).toBeNull();
    expect(await matter.isThere()).toBe(false);
    expect((await readEdit(id))?.status).toBe("revoked");
  });

  test.each(endings)(
    "%s asks nothing when no text is saved",
    async (ending) => {
      const matter = await seed();
      await matter.edit("nothing-saved");

      expect(questionOf(await matter.attempt[ending]())).toBeNull();
      expect(await matter.isThere()).toBe(false);
    },
  );

  test.each(endings)(
    "%s is refused when an edit saves its first text after the question found none",
    async (ending) => {
      const matter = await seed();
      const { id } = await matter.edit("nothing-saved");
      expect(await matter.ask(ending)).toEqual({ endingText: null });
      await db
        .update(desktopEditSessions)
        .set({
          checkpointSha256Hex: "b".repeat(64),
          checkpointSizeBytes: 8,
          checkpointUpdatedAt: dbClock.now(),
        })
        .where(eq(desktopEditSessions.id, id));

      expect(questionOf(await matter.attempt[ending]())).toMatchObject({
        status: 409,
        code: "unsaved_text_would_end",
        kept: { own: false, names: ["author"], others: 0 },
      });
      expect(await matter.isThere()).toBe(true);
      expect((await readEdit(id))?.status).toBe("open");
    },
  );

  test.each(endings)(
    "%s asks again when another person saved text since the question",
    async (ending) => {
      const matter = await seed();
      await matter.edit("saved");
      const first = questionOf(await matter.attempt[ending]());
      const later = await matter.edit("saved", "colleague");

      const second = questionOf(
        await matter.attempt[ending]({
          confirmedUnsavedText: first?.confirmation,
        }),
      );

      expect(second).toMatchObject({
        code: "unsaved_text_would_end",
        kept: { own: false, names: ["author", "colleague"], others: 0 },
      });
      expect(second?.confirmation).not.toBe(first?.confirmation);
      expect(await matter.isThere()).toBe(true);
      expect((await readEdit(later.id))?.status).toBe("open");
    },
  );

  test.each(endings)(
    "%s does not ask again for newer text of an edit it named",
    async (ending) => {
      const matter = await seed();
      const { id } = await matter.edit("saved");
      const question = questionOf(await matter.attempt[ending]());
      await db
        .update(desktopEditSessions)
        .set({
          checkpointSha256Hex: "d".repeat(64),
          checkpointSizeBytes: 9,
          checkpointUpdatedAt: dbClock.now(),
        })
        .where(eq(desktopEditSessions.id, id));

      const answer = await matter.attempt[ending]({
        confirmedUnsavedText: question?.confirmation,
      });

      expect(questionOf(answer)).toBeNull();
      expect(await readEdit(id)).toMatchObject({
        status: "revoked",
        sizeBytes: 9,
      });
    },
  );

  test.each(endings)(
    "the question before %s carries the answer it accepts",
    async (ending) => {
      const matter = await seed();
      expect(await matter.ask(ending)).toEqual({ endingText: null });
      await matter.edit("saved");
      await matter.keepCopy("colleague");

      const asked = await matter.ask(ending);

      const { status, code, ...refused } =
        questionOf(await matter.attempt[ending]()) ?? panic("It asks");
      expect({ status, code }).toEqual({
        status: 409,
        code: "unsaved_text_would_end",
      });
      expect(asked).toMatchObject({ endingText: refused });
    },
  );

  test.each(endings)(
    "the question before %s tells nothing to somebody outside the matter",
    async (ending) => {
      const matter = await seed();
      await matter.edit("saved", "colleague");
      await matter.keepCopy("colleague");
      expect(await matter.ask(ending, "author")).toMatchObject({
        endingText: { kept: { names: ["colleague"] } },
      });

      await takeMatterFromAuthor(matter);

      expect(await matter.ask(ending, "author")).toMatchObject({
        code: 404,
        response: { message: "Not found" },
      });
    },
  );

  test.each(["document", "version"] as const)(
    "a tool deleting the %s needs the value its refusal names, confirm alone is not enough",
    async (target) => {
      const matter = await seed();
      await matter.edit("saved");
      const { confirmation } =
        (await transactionScopedDb(db)(
          async (tx) =>
            await readEndingText({
              tx,
              organizationId: matter.organizationId,
              workspaceId: matter.workspaceId,
              userId: matter.actors.owner,
              ending:
                target === "document"
                  ? { type: "documents", entityIds: [matter.documentId] }
                  : { type: "version", versionId: matter.current },
            }),
        )) ?? panic("There is saved text");
      const args = target === "version" ? { version_id: matter.current } : {};

      const refused = await matter.callTool(args);

      expect(refused.failed).toBe(true);
      expect(refused.text).toContain("Nothing was deleted");
      expect(refused.text).toContain("author");
      // Each caller finds the name as they have to type it.
      expect(refused.text).toContain("--confirmed-unsaved-text in the CLI");
      expect(refused.text).toContain("confirmed_unsaved_text in a tool");
      expect(refused.text).toContain("confirmedUnsavedText over HTTP");
      expect(refused.text).toContain("If the CLI does not know the option");
      expect(refused.text).toContain(confirmation);
      expect(await matter.isThere()).toBe(true);

      const confirmed = await matter.callTool({
        ...args,
        confirmed_unsaved_text: confirmation,
      });
      expect(confirmed).toMatchObject({ failed: false });
    },
  );

  test("the person's own text is told apart from that of others", async () => {
    const matter = await seed();
    await matter.edit("saved", "owner");
    await matter.edit("saved", "author");

    expect(
      questionOf(await matter.attempt["deleting the document"]()),
    ).toMatchObject({ kept: { own: true, names: ["author"], others: 0 } });
  });

  test("an unsaved copy is named as lost, and only where it is lost", async () => {
    const matter = await seed();
    await matter.keepCopy();

    for (const ending of [
      "deleting the document",
      "deleting its folder",
    ] as const) {
      // db-await-in-loop: two requests, one after the other
      expect(questionOf(await matter.attempt[ending]())).toMatchObject({
        code: "unsaved_text_would_end",
        documents: 1,
        kept: NOBODY,
        lost: { own: false, names: ["author"], others: 0 },
      });
    }
    expect(await matter.isThere()).toBe(true);
    // A copy belongs to the document, which stays.
    expect(
      questionOf(await matter.attempt["withdrawing the version"]()),
    ).toBeNull();
  });

  test("a draft that would not outlive its document is named as lost", async () => {
    const matter = await seed();
    const { id } = await matter.edit("saved");
    const endingText = await transactionScopedDb(db)(async (tx) => {
      // The gate is derived by a trigger, which would undo the value.
      await tx.execute(sql`SET LOCAL session_replication_role = replica`);
      await tx
        .update(desktopEditSessions)
        .set({ entityFeatureGate: "legal-lists" })
        .where(eq(desktopEditSessions.id, id));
      return await readEndingText({
        tx,
        organizationId: matter.organizationId,
        workspaceId: matter.workspaceId,
        userId: matter.actors.owner,
        ending: { type: "documents", entityIds: [matter.documentId] },
      });
    });

    expect(endingText).toMatchObject({
      kept: NOBODY,
      lost: { own: false, names: ["author"], others: 0 },
    });
  });

  test.each([
    { gate: "legal-lists", outcome: "goes with its document and is named" },
    { gate: "open", outcome: "outlives its document and asks nothing" },
  ] as const)(
    "a draft kept since an earlier version was withdrawn $outcome",
    async ({ gate }) => {
      const matter = await seed();
      const { id } = await matter.edit("saved");
      await matter.end["withdrawing the version"]();
      expect((await readEdit(id))?.status).toBe("revoked");

      const endingText = await transactionScopedDb(db)(async (tx) => {
        // The gate is derived by a trigger, which would undo the value.
        await tx.execute(sql`SET LOCAL session_replication_role = replica`);
        await tx
          .update(desktopEditSessions)
          .set({ entityFeatureGate: gate })
          .where(eq(desktopEditSessions.id, id));
        return await readEndingText({
          tx,
          organizationId: matter.organizationId,
          workspaceId: matter.workspaceId,
          userId: matter.actors.owner,
          ending: { type: "documents", entityIds: [matter.documentId] },
        });
      });

      if (gate === "open") {
        expect(endingText).toBeNull();
        return;
      }
      expect(endingText).toMatchObject({
        documents: 1,
        kept: NOBODY,
        lost: { own: false, names: ["author"], others: 0 },
      });
    },
  );

  test("a folder's deletion leaves an item the person cannot see, and the question says nothing of it", async () => {
    const matter = await seed();
    const { id } = await matter.edit("saved", "colleague");
    const copyId = await matter.keepCopy("colleague");
    const hiddenId = createSafeId<"entity">();
    await db.insert(entities).values({
      id: hiddenId,
      workspaceId: matter.workspaceId,
      kind: "task",
      // Shown only where the feature is on; it is off for this organization.
      listItemType: "fact",
      name: "Hidden item",
      parentId: matter.folderId,
    });
    const hiddenVersionId = createSafeId<"entityVersion">();
    await db.insert(entityVersions).values({
      id: hiddenVersionId,
      entityId: hiddenId,
      workspaceId: matter.workspaceId,
      versionNumber: 1,
    });
    // No request can put text there; were it there, it would stay unnamed.
    await db
      .update(desktopEditSessions)
      .set({ entityId: hiddenId, baseVersionId: hiddenVersionId })
      .where(eq(desktopEditSessions.id, id));
    await db
      .update(unsavedDocumentCopies)
      .set({ entityId: hiddenId })
      .where(eq(unsavedDocumentCopies.id, copyId));

    expect(await matter.ask("deleting its folder")).toEqual({
      endingText: null,
    });
    expect(
      questionOf(await matter.attempt["deleting its folder"]()),
    ).toBeNull();

    expect(await matter.isThere()).toBe(false);
    expect(
      await db
        .select({ id: entities.id, parentId: entities.parentId })
        .from(entities)
        .where(eq(entities.workspaceId, matter.workspaceId)),
    ).toEqual([{ id: hiddenId, parentId: null }]);
    expect((await readEdit(id))?.status).toBe("open");
    expect(
      await db.$count(
        unsavedDocumentCopies,
        eq(unsavedDocumentCopies.id, copyId),
      ),
    ).toBe(1);
  });

  test("an author the person may not know is only counted", async () => {
    const matter = await seed();
    await matter.edit("saved");
    await matter.keepCopy();
    await db
      .update(user)
      .set({ name: "Ludmila Neznámá" })
      .where(eq(user.id, matter.actors.author));
    // Nobody can read the name of somebody who left the organization.
    await db.delete(member).where(eq(member.userId, matter.actors.author));

    const answer = await matter.attempt["deleting the document"]();

    expect(questionOf(answer)).toMatchObject({
      kept: { own: false, names: [], others: 1 },
      lost: { own: false, names: [], others: 1 },
    });
    const told = JSON.stringify(answer.isErr() ? answer.error : null);
    expect(told).toContain("unsaved_text_would_end");
    expect(told).not.toContain("Ludmila");
    // The address holds the id too.
    expect(told).not.toContain(matter.actors.author);
  });

  const DELETES = {
    "deleting the document": "delete",
    "deleting its folder": "delete",
    "withdrawing the version": "update",
  } as const satisfies Record<(typeof endings)[number], "delete" | "update">;
  const mayOnly = (action: "delete" | "update") =>
    authorizedMemberRole({
      role: "member",
      credential: {
        type: "attenuated",
        permissions: { workspace: ["read"], entity: [action] },
      },
    });

  test.each(endings)("%s is asked about by its own right", async (ending) => {
    const matter = await seed();
    await matter.edit("saved");
    const right = DELETES[ending];

    for (const memberRole of [sessionMemberRole("member"), mayOnly(right)]) {
      // db-await-in-loop: two people ask, one after the other.
      const answer = await matter.ask(ending, "colleague", memberRole);
      expect(answer).toMatchObject({
        endingText: { kept: { names: ["author"] } },
      });
    }
    for (const memberRole of [
      sessionMemberRole("external"),
      sessionMemberRole("intern"),
      mayOnly(right === "delete" ? "update" : "delete"),
    ]) {
      // db-await-in-loop: three people ask, one after the other.
      const answer = await matter.ask(ending, "colleague", memberRole);
      expect(answer).toMatchObject({ code: 403 });
      expect(JSON.stringify(answer)).not.toContain("author");
    }
  });

  test("the answer to one question opens no other deletion", async () => {
    const matter = await seed();
    const other = await seed();
    await matter.edit("saved");
    await other.edit("saved");
    const question = questionOf(await other.attempt["deleting the document"]());

    for (const confirmedUnsavedText of [question?.confirmation, "yes", ""]) {
      expect(
        // db-await-in-loop: three requests, one after the other
        questionOf(
          await matter.attempt["deleting the document"]({
            confirmedUnsavedText,
          }),
        ),
      ).toMatchObject({ code: "unsaved_text_would_end" });
    }
    expect(await matter.isThere()).toBe(true);
  });
});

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
    expect(await matter.drafts("colleague")).toEqual(NO_DRAFTS);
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
    expect(await matter.draftsOfMatter("colleague")).toEqual(NO_DRAFTS);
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

  test("a deletion records the end of an edit and that its draft lost the document", async () => {
    const matter = await seed();
    const { id } = await matter.edit("saved");
    await matter.end["deleting the document"]();

    expect(
      matter.audited.filter(({ resourceId }) => resourceId === id),
    ).toMatchObject([
      { changes: { document: { old: "attached", new: "deleted" } } },
      {
        changes: { status: { old: "open", new: "revoked" } },
        metadata: { reason: "document_deleted", entityId: matter.documentId },
      },
    ]);
  });

  test("a deletion records what it takes from a draft kept before", async () => {
    const matter = await seed();
    const { id } = await matter.edit("saved");
    await matter.end["withdrawing the version"]();
    await matter.end["deleting the document"]();

    expect(
      matter.audited.filter(({ resourceId }) => resourceId === id),
    ).toMatchObject([
      { changes: { document: { old: "attached", new: "deleted" } } },
    ]);
  });

  // Without its document nothing hides a draft any more, so a kind of item
  // that only some people may see, one added later too, keeps its drafts.
  test.each(
    desktopEditSessions.entityFeatureGate.enumValues.filter(
      (gate) => gate !== "pending",
    ),
  )(
    "a draft leaves its document only when the whole matter may see it (%s)",
    async (gate) => {
      const matter = await seed();
      const { id } = await matter.edit("saved");
      await matter.end["withdrawing the version"]();
      await transactionScopedDb(db)(async (tx) => {
        // The gate is derived by a trigger, which would undo the value.
        await tx.execute(sql`SET LOCAL session_replication_role = replica`);
        await tx
          .update(desktopEditSessions)
          .set({ entityFeatureGate: gate })
          .where(eq(desktopEditSessions.id, id));
        await detachKeptDraftsOnTx({
          tx,
          workspaceId: matter.workspaceId,
          entityIds: [matter.documentId],
          recordAuditEvent: async () => undefined,
        });
      });

      const [draft] = await db
        .select({ entityId: desktopEditSessions.entityId })
        .from(desktopEditSessions)
        .where(eq(desktopEditSessions.id, id));
      expect(draft).toEqual({
        entityId: gate === "open" ? null : matter.documentId,
      });
    },
  );

  test("every draft of a large folder is reached, page by page", async () => {
    const matter = await seed();
    const ids = await matter.keepMany(51);
    const reached: string[] = [];
    const pageSizes: number[] = [];
    let cursor: string | null | undefined;
    for (let page = 0; page < 3 && cursor !== null; page++) {
      const listed = await matter.draftsOfMatter(
        "author",
        cursor === undefined ? {} : { cursor },
      );
      if (!("drafts" in listed)) {
        panic("The drafts are listed");
      }
      reached.push(...listed.drafts.map(({ id }) => id));
      pageSizes.push(listed.drafts.length);
      cursor = listed.nextCursor;
    }

    expect(cursor).toBeNull();
    expect(pageSizes).toEqual([50, 1]);
    expect(reached.toSorted()).toEqual([...ids].toSorted());
    expect(
      await matter.draftsOfMatter("author", { cursor: "no cursor" }),
    ).toMatchObject({ code: 400, response: { code: "invalid_cursor" } });
  });

  test("a request without management permission lists the person's own drafts", async () => {
    const matter = await seed();
    const [own] = await matter.keepMany(1, "owner");
    await matter.edit("saved");
    await matter.end["deleting the document"]();

    expect(
      await matter.draftsOfMatter("owner", {
        memberRole: authorizedMemberRole({
          role: "owner",
          credential: {
            type: "attenuated",
            permissions: { workspace: ["read"] },
          },
        }),
      }),
    ).toMatchObject({ drafts: [{ id: own }], nextCursor: null });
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

    expect(await matter.draftsOfMatter("author")).toEqual(NO_DRAFTS);
  });

  test("an author who lost the matter does not get it back", async () => {
    const matter = await seed();
    await matter.edit("saved");
    await matter.end["withdrawing the version"]();
    await takeMatterFromAuthor(matter);

    expect(await matter.drafts("author")).toEqual(NO_DRAFTS);
    expect(await matter.draftsOfMatter("author")).toEqual(NO_DRAFTS);
  });

  test("a deleted document's draft stays for administrators when its author loses the matter", async () => {
    const matter = await seed();
    const { id, checkpointFileId } = await matter.edit("saved");
    await matter.end["deleting the document"]();
    const removal = await readRemovalOf(matter, checkpointFileId);
    await takeMatterFromAuthor(matter);

    expect(await matter.draftsOfMatter("author")).toEqual(NO_DRAFTS);
    expect(await matter.draftsOfMatter("owner")).toMatchObject({
      drafts: [{ id }],
    });
    const closedAt =
      (await readEdit(id))?.closedAt ?? panic("A kept draft is closed");
    expect(removal).toEqual([
      {
        at: new Date(
          closedAt.getTime() + UNLANDED_DESKTOP_CHECKPOINT_RETENTION_MS,
        ),
      },
    ]);
    expect(await readRemovalOf(matter, checkpointFileId)).toEqual(removal);

    await db
      .update(desktopEditSessions)
      .set({
        closedAt: dbClock.ago(UNLANDED_DESKTOP_CHECKPOINT_RETENTION_MS),
      })
      .where(eq(desktopEditSessions.id, id));
    expect(await matter.draftsOfMatter("owner")).toEqual(NO_DRAFTS);
  });
});

describe("a removal that is due while an edit may need its file", () => {
  /** Records the removal of the file, due now, whoever recorded others. */
  const oweRemoval = async (
    { organizationId, workspaceId }: Seeded,
    fileId: SafeId<"userFile">,
    status: (typeof BUFFER_OBJECT_CLEANUP_INTENT_STATUS)[keyof typeof BUFFER_OBJECT_CLEANUP_INTENT_STATUS],
  ) => {
    const objectKey = createFileKey({
      organizationId,
      workspaceId,
      fileId,
      mimeType: DOCX_MIME_TYPE,
    });
    const id = createSafeId<"pendingUpload">();
    await db.insert(bufferObjectCleanupIntents).values({
      id,
      objectKey,
      organizationId,
      workspaceId,
      status,
      nextAttemptAt: new Date(0),
    });
    return { id, objectKey };
  };

  /** Runs the cleanup once, and names what it removed of this matter. */
  const cleanUp = async ({ workspaceId }: Seeded, limit = 100) => {
    const removed: string[] = [];
    await reconcileBufferObjectCleanupIntents({
      safeDb: asTestRaw<SafeDb>(
        async (run: (tx: unknown) => Promise<unknown>) =>
          Result.ok(await db.transaction(async (tx) => await run(tx))),
      ),
      limit,
      deleteObject: async (key) => {
        removed.push(key);
        return await Promise.resolve(Result.ok(undefined));
      },
    });
    return removed.filter((key) => key.includes(workspaceId));
  };

  const isOwed = async (id: SafeId<"pendingUpload">) =>
    (await db.$count(
      bufferObjectCleanupIntents,
      eq(bufferObjectCleanupIntents.id, id),
    )) === 1;

  const makeDue = async (id: SafeId<"pendingUpload">) =>
    await db
      .update(bufferObjectCleanupIntents)
      .set({ nextAttemptAt: new Date(0) })
      .where(eq(bufferObjectCleanupIntents.id, id));

  const statuses = Object.values(BUFFER_OBJECT_CLEANUP_INTENT_STATUS);

  test.each(statuses)(
    "the saved text of an open edit stays, and its removal stays owed (%s)",
    async (status) => {
      const matter = await seed();
      const { checkpointFileId } = await matter.edit("saved");
      const { id } = await oweRemoval(matter, checkpointFileId, status);

      expect(await cleanUp(matter)).toEqual([]);
      expect(await isOwed(id)).toBe(true);
    },
  );

  test("a kept draft stays until its period is over, and then goes", async () => {
    const matter = await seed();
    const edit = await matter.edit("saved");
    await matter.end["deleting the document"]();
    const { id, objectKey } = await oweRemoval(
      matter,
      edit.checkpointFileId,
      BUFFER_OBJECT_CLEANUP_INTENT_STATUS.ORPHANED,
    );

    expect(await cleanUp(matter)).toEqual([]);
    expect(await isOwed(id)).toBe(true);

    await db
      .update(desktopEditSessions)
      .set({ closedAt: dbClock.ago(UNLANDED_DESKTOP_CHECKPOINT_RETENTION_MS) })
      .where(eq(desktopEditSessions.id, edit.id));
    await makeDue(id);
    expect(await cleanUp(matter)).toEqual([objectKey]);
    expect(await isOwed(id)).toBe(false);
  });

  test.each(["finalized", "cancelled", "expired"] as const)(
    "the file of an edit that is %s goes, though the edit still names it",
    async (status) => {
      const matter = await seed();
      const edit = await matter.edit("saved");
      await db
        .update(desktopEditSessions)
        .set({ status, closedAt: dbClock.now() })
        .where(eq(desktopEditSessions.id, edit.id));
      const { id, objectKey } = await oweRemoval(
        matter,
        edit.checkpointFileId,
        BUFFER_OBJECT_CLEANUP_INTENT_STATUS.ORPHANED,
      );

      expect(await cleanUp(matter)).toEqual([objectKey]);
      expect(await isOwed(id)).toBe(false);
      expect(await readEdit(edit.id)).toMatchObject({
        checkpointFileId: edit.checkpointFileId,
        sizeBytes: 8,
      });
    },
  );

  test("a file goes that no saved text of an open edit is in", async () => {
    const matter = await seed();
    const edit = await matter.edit("saved");
    const older = await oweRemoval(
      matter,
      createSafeId<"userFile">(),
      BUFFER_OBJECT_CLEANUP_INTENT_STATUS.ORPHANED,
    );
    expect(await cleanUp(matter)).toEqual([older.objectKey]);

    await db
      .update(desktopEditSessions)
      .set({ checkpointSizeBytes: null, checkpointUpdatedAt: null })
      .where(eq(desktopEditSessions.id, edit.id));
    const unsaved = await oweRemoval(
      matter,
      edit.checkpointFileId,
      BUFFER_OBJECT_CLEANUP_INTENT_STATUS.ORPHANED,
    );
    expect(await cleanUp(matter)).toEqual([unsaved.objectKey]);
  });

  test("a file kept through many rounds goes within a day of the edit's end", async () => {
    const matter = await seed();
    const edit = await matter.edit("saved");
    const { id, objectKey } = await oweRemoval(
      matter,
      edit.checkpointFileId,
      BUFFER_OBJECT_CLEANUP_INTENT_STATUS.ORPHANED,
    );
    await db
      .update(bufferObjectCleanupIntents)
      .set({ attemptCount: 10_000 })
      .where(eq(bufferObjectCleanupIntents.id, id));

    expect(await cleanUp(matter)).toEqual([]);
    const [owed] = await db
      .select({
        status: bufferObjectCleanupIntents.status,
        isWithinADay: sql<boolean>`${bufferObjectCleanupIntents.nextAttemptAt} <= now() + interval '24 hours'`,
      })
      .from(bufferObjectCleanupIntents)
      .where(eq(bufferObjectCleanupIntents.id, id));
    expect(owed).toEqual({
      status: BUFFER_OBJECT_CLEANUP_INTENT_STATUS.ORPHANED,
      isWithinADay: true,
    });

    await db
      .update(desktopEditSessions)
      .set({ status: "finalized", closedAt: dbClock.now() })
      .where(eq(desktopEditSessions.id, edit.id));
    await makeDue(id);
    expect(await cleanUp(matter)).toEqual([objectKey]);
    expect(await isOwed(id)).toBe(false);
  });

  test("kept files that fill a round let the others through in the next", async () => {
    const matter = await seed();
    const { checkpointFileId } = await matter.edit("saved");
    const round = 3;
    const kept = [];
    for (let index = 0; index < round; index += 1) {
      kept.push(
        // db-await-in-loop: a handful of seeded rows
        await oweRemoval(
          matter,
          checkpointFileId,
          BUFFER_OBJECT_CLEANUP_INTENT_STATUS.ORPHANED,
        ),
      );
    }
    const other = await oweRemoval(
      matter,
      createSafeId<"userFile">(),
      BUFFER_OBJECT_CLEANUP_INTENT_STATUS.ORPHANED,
    );
    // Due after all of the kept ones.
    await db
      .update(bufferObjectCleanupIntents)
      .set({ nextAttemptAt: new Date(1) })
      .where(eq(bufferObjectCleanupIntents.id, other.id));

    expect(await cleanUp(matter, round)).toEqual([]);
    expect(await cleanUp(matter, round)).toEqual([other.objectKey]);
    expect(
      await Promise.all(kept.map(async ({ id }) => await isOwed(id))),
    ).toEqual(kept.map(() => true));
  });

  test("another matter's edit keeps nothing here", async () => {
    const matter = await seed();
    const other = await seed();
    const { checkpointFileId } = await other.edit("saved");
    const { objectKey } = await oweRemoval(
      matter,
      checkpointFileId,
      BUFFER_OBJECT_CLEANUP_INTENT_STATUS.ORPHANED,
    );

    expect(await cleanUp(matter)).toEqual([objectKey]);
  });
});

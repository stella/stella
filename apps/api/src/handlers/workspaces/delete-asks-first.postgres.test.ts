/**
 * Deleting a matter ends every draft and unsaved copy in it, so the person is
 * asked first. The deletion runs with the owner's rights, the question with
 * the person's own.
 */
import { panic, Result } from "better-result";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import * as v from "valibot";

import { TIME_ENTRY_ACTIVITY_GROUP } from "@stll/api-contract";
import { MATTER_VISIBILITY } from "@stll/api-contract/matter-visibility";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import type { PermissionInput } from "@stll/permissions";
import { createTestClock } from "@stll/test-kit";
import { dbClock } from "@stll/test-kit/db";

import { member, user } from "@/api/db/auth-schema";
import { rlsDb, rootDb } from "@/api/db/root";
import {
  desktopEditSessions,
  entities,
  entityVersions,
  timeEntries,
  unsavedDocumentCopies,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import {
  createMembershipSafeDb,
  createMembershipScopedDb,
} from "@/api/db/scoped";
import type { Transaction } from "@/api/db/types";
import { resolveToolWorkspaceIds } from "@/api/handlers/chat/tools/authorized-workspace-ids";
import { buildMcpContextFromChat } from "@/api/handlers/chat/tools/registry-adapter/mcp-chat-context";
import { runRegistryWriteTool } from "@/api/handlers/chat/tools/registry-adapter/run-registry-write-tool";
import readEndingText from "@/api/handlers/entities/ending-text/get";
import { isHttpStatusResponse } from "@/api/http/status";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { createChatRefRegistry } from "@/api/lib/chat/ref-registry";
import { executedRows } from "@/api/lib/db/executed-rows";
import { hashDesktopEditSessionToken } from "@/api/lib/desktop-edit-sessions";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { cents } from "@/api/lib/money";
import {
  type AuthorizedMemberRole,
  authorizedMemberRole,
  sessionMemberRole,
} from "@/api/lib/permission-authorization";
import { getPgErrorCode, PG_ERROR } from "@/api/lib/pg-error";
import { executeAuthorizedWorkspaceDeletion } from "@/api/lib/workspace-deletion";
import type { UnpublishedText } from "@/api/lib/workspace-deletion";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { authorizedMcpContextForTest } from "@/api/tests/helpers/authorized-mcp-context";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { storedDocumentConsumerFixture } from "@/api/tests/helpers/stored-document-consumer";

import { deleteWorkspaceHandler } from "./delete";

const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";
const clock = createTestClock();

const COLLEAGUE = "Markéta Dvorská";

/** What the model in a chat reads of a refusal. */
const chatRefusalSchema = v.object({
  error: v.object({ message: v.string(), hint: v.string() }),
});

const prepare = async () => {
  const store = startFakeS3();
  const f = storedDocumentConsumerFixture();
  await f.seed();
  const colleagueId = mintAuthProviderId<"user">();
  await rootDb.insert(user).values({
    id: colleagueId,
    name: COLLEAGUE,
    email: `${colleagueId}@example.test`,
  });
  await rootDb.insert(member).values({
    id: mintAuthProviderIdValue(),
    organizationId: f.organizationId,
    userId: colleagueId,
    role: "member",
    createdAt: new Date(clock.now()),
  });
  await rootDb.insert(workspaceMembers).values({
    id: createSafeId<"workspaceMember">(),
    workspaceId: f.workspaceId,
    userId: colleagueId,
  });
  const { entityId, entityVersionId } = await f.addDocument({
    fileName: "Retainer.docx",
    mimeType: DOCX_MIME_TYPE,
  });
  const propertyId =
    (
      await rootDb.query.properties.findFirst({
        where: { workspaceId: { eq: f.workspaceId } },
      })
    )?.id ?? panic("The matter has no file column");

  const askAs = async (
    memberRole: AuthorizedMemberRole,
    about: "matter" | "document",
  ) => {
    const identity = {
      organizationId: f.organizationId,
      serverValidatedWorkspaceIds: [f.workspaceId],
      userId: f.userId,
    };
    return await readEndingText.handler(
      createTestHandlerContext<Parameters<typeof readEndingText.handler>[0]>({
        scopedDb: createMembershipScopedDb(rlsDb, identity),
        safeDb: createMembershipSafeDb(rlsDb, identity),
        // The question writes nothing, so nothing is recorded either.
        audit: async () => await Promise.resolve(panic("Nothing to record")),
        workspaceId: f.workspaceId,
        memberRole,
        session: { activeOrganizationId: f.organizationId },
        user: { id: f.userId },
        request: new Request("https://example.test/ending-text"),
        body:
          about === "matter"
            ? { type: "matter" }
            : { type: "items", entityIds: [entityId] },
        params: { workspaceId: f.workspaceId },
      }),
    );
  };

  const draftOf = (createdBy: SafeId<"user">) => {
    const id = createSafeId<"desktopEditSession">();
    return {
      id,
      workspaceId: f.workspaceId,
      propertyId,
      createdBy,
      fileType: "docx" as const,
      fileName: "Retainer.docx",
      checkpointFileId: createSafeId<"userFile">(),
      checkpointSha256Hex: "b".repeat(64),
      checkpointSizeBytes: 8,
      checkpointUpdatedAt: new Date(clock.now()),
      sessionTokenHash: hashDesktopEditSessionToken(id),
      tokenExpiresAt: new Date(clock.now() + 3_600_000),
    };
  };

  return {
    f,
    colleagueId,
    openDraft: async () => {
      await rootDb.insert(desktopEditSessions).values({
        ...draftOf(colleagueId),
        entityId,
        baseVersionId: entityVersionId,
        onExpiry: "finalize",
      });
    },
    /** Recorded time, which a matter is kept for. */
    recordTime: async () => {
      await rootDb.insert(timeEntries).values({
        id: createSafeId<"timeEntry">(),
        userId: f.userId,
        organizationId: f.organizationId,
        workspaceId: f.workspaceId,
        activityGroup: TIME_ENTRY_ACTIVITY_GROUP.CLIENT,
        dateWorked: "2026-10-15",
        timezoneId: "UTC",
        durationMinutes: 0,
        billedMinutes: 0,
        rateAtEntry: cents(0),
        currency: "EUR",
        billable: true,
        narrative: "",
        source: "timer",
        timerStartedAt: new Date("2026-10-15T09:00:00Z"),
      });
    },
    /** A draft that stayed for its author when its document was deleted. */
    keptDraft: async () => {
      await rootDb.insert(desktopEditSessions).values({
        ...draftOf(colleagueId),
        entityId: null,
        baseVersionId: null,
        status: "revoked",
        closeReason: "document_deleted",
        // How long a draft is kept is counted on the database's clock.
        closedAt: dbClock.now(),
      });
    },
    /** In an item shown only where a feature is on; it is off here. */
    hiddenDraft: async () => {
      const hiddenId = createSafeId<"entity">();
      const hiddenVersionId = createSafeId<"entityVersion">();
      await rootDb.insert(entities).values({
        id: hiddenId,
        workspaceId: f.workspaceId,
        kind: "task",
        listItemType: "fact",
        name: "Hidden item",
      });
      await rootDb.insert(entityVersions).values({
        id: hiddenVersionId,
        entityId: hiddenId,
        workspaceId: f.workspaceId,
        versionNumber: 1,
      });
      await rootDb.insert(desktopEditSessions).values({
        ...draftOf(colleagueId),
        entityId: hiddenId,
        baseVersionId: hiddenVersionId,
        onExpiry: "finalize",
      });
    },
    drafts: async () =>
      await rootDb.$count(
        desktopEditSessions,
        eq(desktopEditSessions.workspaceId, f.workspaceId),
      ),
    unsavedCopy: async () => {
      await rootDb.insert(unsavedDocumentCopies).values({
        id: createSafeId<"unsavedDocumentCopy">(),
        workspaceId: f.workspaceId,
        entityId,
        sessionId: createSafeId<"desktopEditSession">(),
        propertyId,
        createdBy: colleagueId,
        fileName: "Retainer.docx",
        revision: 1,
        format: "docx",
        fileId: createSafeId<"userFile">(),
        sizeBytes: 8,
        sha256Hex: "c".repeat(64),
      });
    },
    leaveOrganization: async () => {
      await rootDb.delete(member).where(eq(member.userId, colleagueId));
    },
    /** What the person gets: the refusal, or null once the matter is gone. */
    remove: async (confirmedUnsavedText?: string) => {
      const outcome = await Result.gen(() =>
        deleteWorkspaceHandler({
          actorUserId: f.userId,
          organizationId: f.organizationId,
          recordAuditEvent: f.recordAuditEvent,
          workspaceId: f.workspaceId,
          confirmedUnsavedText,
        }),
      );
      if (Result.isOk(outcome)) {
        return null;
      }
      return HandlerError.is(outcome.error)
        ? outcome.error
        : panic("The deletion failed without an answer");
    },
    /** The person reaches the matter by their role alone, not as its member. */
    reachByRole: async (role: "owner" | "admin") => {
      // An organization always keeps an owner.
      await rootDb
        .update(member)
        .set({ role: "owner" })
        .where(eq(member.userId, colleagueId));
      await rootDb
        .update(member)
        .set({ role })
        .where(eq(member.userId, f.userId));
      await rootDb
        .update(workspaces)
        .set({ visibility: MATTER_VISIBILITY.adminsAndAssigned })
        .where(eq(workspaces.id, f.workspaceId));
      await rootDb
        .delete(workspaceMembers)
        .where(eq(workspaceMembers.userId, f.userId));
    },
    /** The question as the dialog asks it, with the rights of a request. */
    ask: async () => {
      const answer = await askAs(sessionMemberRole("owner"), "matter");
      return isHttpStatusResponse(answer)
        ? panic("The question was refused")
        : answer.endingText;
    },
    askAs,
    /** The deletion itself, with whose rights it had before and after. */
    execute: async ({
      before = async () => await Promise.resolve(),
      unpublishedText,
    }: {
      before?: (tx: Transaction) => Promise<void>;
      unpublishedText: UnpublishedText;
    }) => {
      const rights: unknown[] = [];
      const note = async (tx: Transaction) => {
        const now = await tx.execute(
          sql`SELECT current_user AS role, coalesce(current_setting('app.user_id', true), '') AS "user", coalesce(current_setting('app.workspace_ids', true), '') AS matters`,
        );
        rights.push(...executedRows(now));
      };
      const outcome = await executeAuthorizedWorkspaceDeletion(
        {
          actorUserId: f.userId,
          organizationId: f.organizationId,
          recordAuditEvent: f.recordAuditEvent,
          unpublishedText,
          workspaceId: f.workspaceId,
        },
        {
          database: {
            transaction: async (run) =>
              await rootDb.transaction(async (tx) => {
                await note(tx);
                await before(tx);
                try {
                  return await run(tx);
                } finally {
                  await note(tx);
                }
              }),
          },
          enqueueCleanup: async () => await Promise.resolve(),
          flushWorkspaceSearchRepairs: async () =>
            await Promise.resolve({ failed: 0, repaired: 0 }),
        },
      );
      return { outcome, rights };
    },
    /** A deletion as the assistant in a chat asks for it, by its handles. */
    deleteFromChat: async (
      toolName: "delete_document" | "delete_matter",
      args: Record<string, unknown> = {},
    ) => {
      const refRegistry = createChatRefRegistry();
      const target =
        toolName === "delete_matter"
          ? { matter_id: refRegistry.toMatterRef(f.workspaceId) }
          : {
              document_id: refRegistry.toEntityRef({
                entityId,
                workspaceId: f.workspaceId,
              }),
            };
      return await runRegistryWriteTool({
        toolName,
        args: { ...target, confirm: true, ...args },
        context: authorizedMcpContextForTest(
          buildMcpContextFromChat({
            memberRole: sessionMemberRole("owner"),
            organizationId: f.organizationId,
            pinServerValidatedWorkspaceId: () => true,
            recordAuditEvent: f.recordAuditEvent,
            safeDb: f.safeDb,
            scopedDb: f.scopedDb,
            toolWorkspaceIds: resolveToolWorkspaceIds({
              accessibleWorkspaceIds: [f.workspaceId],
              pinnedIds: [],
            }),
            userId: f.userId,
            userEmail: "owner@example.test",
            workspaceStatusById: new Map([[f.workspaceId, "active"]]),
          }),
        ),
        refRegistry,
      });
    },
    documentIsThere: async () =>
      (await rootDb.$count(entities, eq(entities.id, entityId))) === 1,
    isThere: async () =>
      (await rootDb.$count(workspaces, eq(workspaces.id, f.workspaceId))) === 1,
    dispose: async () => {
      try {
        await f.dispose();
        await rootDb.delete(user).where(eq(user.id, colleagueId));
      } finally {
        store.stop();
      }
    },
  };
};

const TEXTS = ["openDraft", "keptDraft", "unsavedCopy"] as const;

describe.skipIf(!enabled)("deleting a matter asks first (PostgreSQL)", () => {
  let matter: Awaited<ReturnType<typeof prepare>>;

  beforeEach(async () => {
    matter = await prepare();
  });
  afterEach(async () => {
    await matter.dispose();
  });

  test("a matter without unpublished text goes at once", async () => {
    expect(await matter.remove()).toBeNull();
    expect(await matter.isThere()).toBe(false);
  });

  test.each(TEXTS)(
    "%s: nothing goes before the person said yes",
    async (text) => {
      await matter[text]();

      const refused = await matter.remove();

      expect(refused).toMatchObject({
        status: 409,
        code: "unsaved_text_would_end",
        endingText: {
          kept: { own: false, names: [], others: 0 },
          lost: { own: false, names: [COLLEAGUE], others: 0 },
        },
      });
      expect(await matter.isThere()).toBe(true);

      expect(await matter.remove(refused?.endingText?.confirmation)).toBeNull();
      expect(await matter.isThere()).toBe(false);
    },
  );

  test("text that arrives after the question asks again", async () => {
    await matter.openDraft();
    const first = await matter.remove();
    await matter.unsavedCopy();

    const second = await matter.remove(first?.endingText?.confirmation);

    expect(second?.code).toBe("unsaved_text_would_end");
    expect(second?.endingText?.confirmation).not.toBe(
      first?.endingText?.confirmation,
    );
    expect(await matter.isThere()).toBe(true);
  });

  test("a name the person cannot read is counted, never told", async () => {
    await matter.unsavedCopy();
    await matter.leaveOrganization();

    const refused = await matter.remove();

    expect(refused?.endingText?.lost).toEqual({
      own: false,
      names: [],
      others: 1,
    });
    expect(refused?.message).not.toContain(COLLEAGUE);
    expect(refused?.hint).not.toContain(COLLEAGUE);
    expect(await matter.isThere()).toBe(true);
  });

  test("the refusal says everything goes and gives every caller a way on", async () => {
    await matter.unsavedCopy();

    const refused = await matter.remove();

    expect(refused?.message).toEndWith(
      "Everything in this matter will be deleted for good, unpublished changes included. This cannot be undone.",
    );
    expect(refused?.hint).toEndWith(
      "If the app or the CLI does not know this, update it or delete the matter in stella on the web.",
    );
  });

  test.each(["delete_document", "delete_matter"] as const)(
    "%s in a chat is refused with the value that a yes then sends",
    async (toolName) => {
      await matter.unsavedCopy();

      const refused = await matter.deleteFromChat(toolName);

      const { error } = v.parse(
        chatRefusalSchema,
        Result.isError(refused)
          ? JSON.parse(refused.error.message)
          : panic("The deletion did not ask"),
      );
      expect(error.message).toContain("Nothing was deleted");
      expect(error.message).toContain(COLLEAGUE);
      expect(await matter.documentIsThere()).toBe(true);

      const value =
        /repeat the request with "(?<value>[^"]+)"/u.exec(error.hint)?.groups?.[
          "value"
        ] ?? panic("The refusal names no value");
      const deleted = await matter.deleteFromChat(toolName, {
        confirmed_unsaved_text: value,
      });

      expect(Result.isOk(deleted)).toBe(true);
      expect(await matter.documentIsThere()).toBe(false);
      expect(await matter.isThere()).toBe(toolName === "delete_document");
    },
  );

  test("a matter kept for its billing records is refused without the question", async () => {
    await matter.unsavedCopy();
    await matter.recordTime();

    const refused = await matter.remove();

    expect(refused?.message).toContain("Archive it");
    expect(refused?.endingText).toBeUndefined();
    expect(await matter.isThere()).toBe(true);
  });

  test("the right to delete a document answers about it, not about the matter", async () => {
    await matter.openDraft();
    const limitedTo = (permissions: PermissionInput) =>
      authorizedMemberRole({
        role: "member",
        credential: { type: "attenuated", permissions },
      });
    const documents = limitedTo({ workspace: ["read"], entity: ["delete"] });
    const matters = limitedTo({ workspace: ["read", "delete"] });

    expect(await matter.askAs(documents, "document")).toMatchObject({
      endingText: { kept: { names: [COLLEAGUE] } },
    });
    expect(await matter.askAs(matters, "matter")).toMatchObject({
      endingText: { lost: { names: [COLLEAGUE] } },
    });
    for (const refused of [
      await matter.askAs(documents, "matter"),
      await matter.askAs(matters, "document"),
      await matter.askAs(sessionMemberRole("external"), "matter"),
    ]) {
      expect(refused).toMatchObject({ code: 403 });
      expect(JSON.stringify(refused)).not.toContain(COLLEAGUE);
    }
  });

  test("the dialog and the deletion ask about the same text", async () => {
    expect(await matter.ask()).toBeNull();
    await matter.openDraft();
    await matter.keptDraft();
    await matter.unsavedCopy();

    const asked = (await matter.ask()) ?? panic("The dialog has a question");
    const refused = await matter.remove();

    expect(asked.lost.names).toEqual([COLLEAGUE]);
    expect(refused?.endingText).toEqual(asked);
    expect(await matter.remove(asked.confirmation)).toBeNull();
    expect(await matter.isThere()).toBe(false);
  });

  test.each(["owner", "admin"] as const)(
    "an %s who is not a member of the matter is asked once, not forever",
    async (role) => {
      await matter.reachByRole(role);
      await matter.openDraft();
      await matter.keptDraft();
      await matter.unsavedCopy();
      await matter.hiddenDraft();

      const asked = (await matter.ask()) ?? panic("The dialog has a question");
      const refused = await matter.remove();

      expect(asked.lost.names).toEqual([COLLEAGUE]);
      expect(refused?.endingText).toEqual(asked);
      expect(await matter.remove(asked.confirmation)).toBeNull();
      expect(await matter.isThere()).toBe(false);
    },
  );

  test("text the person may not know about is not hinted at", async () => {
    await matter.hiddenDraft();

    expect(await matter.drafts()).toBe(1);
    expect(await matter.ask()).toBeNull();
    expect(await matter.remove()).toBeNull();
    expect(await matter.isThere()).toBe(false);
  });

  test("a caller that ends text without asking is not asked", async () => {
    await matter.openDraft();

    const { outcome } = await matter.execute({
      unpublishedText: { type: "endWithoutAsking" },
    });

    expect(outcome).toEqual(Result.ok({ status: "deleted" }));
    expect(await matter.isThere()).toBe(false);
  });

  test("the deletion has its own rights back after the question", async () => {
    await matter.openDraft();

    const { outcome, rights } = await matter.execute({
      unpublishedText: { type: "ask", confirmed: undefined },
    });

    expect(Result.isError(outcome)).toBe(true);
    expect(rights).toHaveLength(2);
    expect(rights[0]).toMatchObject({ user: "", matters: "" });
    expect(rights[1]).toEqual(rights[0]);
  });

  test("a question that cannot be read deletes nothing", async () => {
    await matter.unsavedCopy();

    const { outcome, rights } = await matter.execute({
      // Taken from the person only, and back with the transaction.
      before: async (tx) => {
        await tx.execute(
          sql`REVOKE SELECT ON unsaved_document_copies FROM stella`,
        );
      },
      unpublishedText: { type: "ask", confirmed: undefined },
    });

    expect(Result.isError(outcome) ? getPgErrorCode(outcome.error) : null).toBe(
      PG_ERROR.INSUFFICIENT_PRIVILEGE,
    );
    expect(rights).toHaveLength(2);
    expect(rights[1]).toEqual(rights[0]);
    expect(await matter.isThere()).toBe(true);
    expect((await matter.remove())?.code).toBe("unsaved_text_would_end");
  });
});

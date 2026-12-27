import { panic } from "better-result";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { eq, inArray } from "drizzle-orm";
import type { PgColumn, PgTable } from "drizzle-orm/pg-core";

import { MEMBER_REMOVAL_BUSY_CODE } from "@stll/api-contract";
import { sha256Hex } from "@stll/sha256/node";
import { createTestClock } from "@stll/test-kit";

import {
  aiMemories,
  bufferObjectCleanupIntents,
  chatSubagentRuns,
  chatThreads,
  desktopEditHandoffs,
  desktopEditSessions,
  fileChatThreads,
  folioCollabRooms,
  legalHolds,
  pdfSigningSessions,
  pendingUploads,
  skillBlindTests,
  userFiles,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  deleteChatThreadsAndFileLinks,
  deleteDesktopEditSessionsAndHandoffs,
  deletePdfSigningSessions,
  deletePendingUploads,
  deletePersonalAiMemories,
  deletePersonalRecords,
  deleteUserFiles,
  resetFolioCollabUserState,
} from "@/api/lib/account-deletion-steps";
import { revokeOrganizationMemberAuthArtifacts } from "@/api/lib/auth-artifacts";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { createUserFileKey } from "@/api/lib/file-key";
import {
  lockAccountHoldFences,
  retainedMatterIdsForAccount,
  shareLegalHoldFences,
} from "@/api/lib/workspaces/legal-holds/holds";
import { openAccountDeletion } from "@/api/tests/helpers/account-deletion";
import { skillBlindTestStateFields } from "@/api/tests/helpers/skill-blind-test-state-fields";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type {
  TestDatabase,
  TestDatabaseTransaction,
} from "@/api/tests/security/test-utils";

const clock = createTestClock();
const STILL_VALID = new Date("2099-01-01T00:00:00.000Z");
const SEALED = Buffer.from("sealed");
let database: TestDatabase;
/** Every test owns its organizations, people and matters. */
let ids: TestIds;

// timeout: migrates the shared test database on a first run.
beforeAll(async () => {
  database = await getTestDb();
}, 30_000);

afterAll(async () => {
  await releaseTestDb();
});

beforeEach(async () => {
  ids = createTestIds();
  await setupRlsTestData(database, ids);
  await database.insert(legalHolds).values({
    id: createSafeId<"legalHold">(),
    organizationId: ids.orgA,
    scopeType: "matter",
    workspaceId: ids.wsA1,
    placedBy: ids.userAdmin,
    reason: "Preserve matter evidence",
  });
});

/**
 * Runs an account deletion's steps for a member who has nothing in the held
 * matter when the deletion takes its hold fences, and writes there before the
 * steps run.
 */
const deleteAfterWrite = async (
  write: (writer: TestDatabaseTransaction) => Promise<unknown>,
  steps: (options: {
    tx: Transaction;
    currentUserId: SafeId<"user">;
    s3KeysToDelete: string[];
  }) => Promise<void>,
): Promise<string[]> => {
  const s3KeysToDelete: string[] = [];
  const currentUserId = ids.userAdmin;
  await database.transaction(async (raw) => {
    const tx = testTransaction(raw);
    const account = { tx, organizationIds: [ids.orgA], userId: currentUserId };
    await openAccountDeletion(account);
    expect(await retainedMatterIdsForAccount(account)).toEqual({
      type: "read",
      workspaceIds: [],
    });
    await write(raw);
    await steps({ tx, currentUserId, s3KeysToDelete });
  });
  return s3KeysToDelete;
};
const upload = (workspaceId: SafeId<"workspace">) => ({
  id: createSafeId<"pendingUpload">(),
  organizationId: ids.orgA,
  workspaceId,
  userId: ids.userAdmin,
  declaredName: "Lease",
  declaredMime: "application/pdf",
  declaredSize: 10,
  declaredSha256: "a".repeat(64),
  expiresAt: new Date(clock.now()),
  purpose: "entity_version" as const,
  purposeData: {
    type: "entity_version" as const,
    entityId: ids.entityA1,
    reservedFileId: Bun.randomUUIDv7(),
  },
  status: "scanning" as const,
});

const desktopTarget = () => ({
  workspaceId: ids.wsA1,
  entityId: ids.entityA1,
  propertyId: ids.filePropertyA1,
  createdBy: ids.userAdmin,
});

const handoff = (id: SafeId<"desktopEditHandoff">) => ({
  ...desktopTarget(),
  id,
  tokenHash: Bun.randomUUIDv7(),
  apiBaseUrl: "https://example.test",
  expiresAt: STILL_VALID,
});

/** The handoff is still there, and its token opens nothing any more. */
const expectKeptAndExpired = async (id: SafeId<"desktopEditHandoff">) => {
  const kept = await database
    .select({ expiresAt: desktopEditHandoffs.expiresAt })
    .from(desktopEditHandoffs)
    .where(eq(desktopEditHandoffs.id, id));
  expect(kept.map(({ expiresAt }) => expiresAt < STILL_VALID)).toEqual([true]);
};

/** Where a row is written: its organization, a matter there and a chat. */
type Place = {
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  entityId: SafeId<"entity">;
  propertyId: SafeId<"property">;
  versionId: SafeId<"entityVersion">;
};
type GovernedRow = {
  table: PgTable;
  id: PgColumn;
  /** Writes one row of the person's in the matter and returns its id. */
  write: (writer: TestDatabaseTransaction, place: Place) => Promise<string>;
  step: (options: {
    tx: Transaction;
    currentUserId: SafeId<"user">;
  }) => Promise<void>;
};

const writeThread = async (
  writer: TestDatabaseTransaction,
  { organizationId, workspaceId }: Place,
) => {
  const id = createSafeId<"chatThread">();
  await writer.insert(chatThreads).values({
    id,
    organizationId,
    userId: ids.userAdmin,
    title: "Lease",
    dataWorkspaceIds: [workspaceId],
  });
  return id;
};

const GOVERNED_ROWS = {
  pdfSigningSessions: {
    table: pdfSigningSessions,
    id: pdfSigningSessions.id,
    write: async (writer, { entityId, propertyId, versionId, workspaceId }) => {
      const id = createSafeId<"pdfSigningSession">();
      await writer.insert(pdfSigningSessions).values({
        id,
        workspaceId,
        entityId,
        propertyId,
        createdBy: ids.userAdmin,
        baseVersionId: versionId,
        handoffTokenHash: Bun.randomUUIDv7(),
        handoffExpiresAt: STILL_VALID,
        tokenExpiresAt: STILL_VALID,
      });
      return id;
    },
    step: deletePdfSigningSessions,
  },
  chatSubagentRuns: {
    table: chatSubagentRuns,
    id: chatSubagentRuns.id,
    write: async (writer, { organizationId, workspaceId }) => {
      const id = createSafeId<"chatSubagentRun">();
      await writer.insert(chatSubagentRuns).values({
        id,
        organizationId,
        userId: ids.userAdmin,
        threadId:
          organizationId === ids.orgA
            ? ids.chatThreadGlobalA1
            : ids.chatThreadWorkspaceB1,
        documentScope: "all",
        effort: "standard",
        leaseToken: createSafeId<"chatSubagentRunLease">(),
        readWorkspaceIds: [workspaceId],
        status: "completed",
        transcript: [],
      });
      return id;
    },
    step: deleteChatThreadsAndFileLinks,
  },
  chatThreads: {
    table: chatThreads,
    id: chatThreads.id,
    write: writeThread,
    step: deleteChatThreadsAndFileLinks,
  },
  aiMemories: {
    table: aiMemories,
    id: aiMemories.id,
    write: async (writer, { organizationId, workspaceId }) => {
      const id = createSafeId<"aiMemory">();
      await writer.insert(aiMemories).values({
        id,
        organizationId,
        userId: ids.userAdmin,
        createdBy: ids.userAdmin,
        scope: "user",
        kind: "instruction",
        content: "Cite the lease",
        source: "user",
        dedupKey: sha256Hex(id),
        sourceDataWorkspaceIds: [workspaceId],
      });
      return id;
    },
    step: async ({ tx, currentUserId }) =>
      await deletePersonalAiMemories(tx, currentUserId),
  },
  skillBlindTests: {
    table: skillBlindTests,
    id: skillBlindTests.id,
    write: async (writer, { organizationId, workspaceId }) => {
      const id = createSafeId<"skillBlindTest">();
      await writer.insert(skillBlindTests).values({
        id,
        organizationId,
        workspaceId,
        userId: ids.userAdmin,
        skillContentHash: "0".repeat(64),
        status: "queued",
        ...skillBlindTestStateFields("queued"),
        documentCount: 1,
        promptVersion: 1,
        confirmedUnits: 1,
        packetCiphertext: SEALED,
        packetIv: SEALED,
        outcomeCiphertext: SEALED,
        outcomeIv: SEALED,
        expiresAt: STILL_VALID,
      });
      return id;
    },
    step: async ({ tx, currentUserId }) =>
      await deletePersonalRecords(tx, currentUserId),
  },
} as const satisfies Record<string, GovernedRow>;

const fileIn = (threadId: SafeId<"chatThread">) => {
  const id = createSafeId<"userFile">();
  return {
    id,
    userId: ids.userAdmin,
    fileName: "Lease.pdf",
    mimeType: "application/pdf",
    sizeBytes: 10,
    sha256Hex: "a".repeat(64),
    s3Key: createUserFileKey({
      organizationId: ids.orgA,
      fileId: id,
      mimeType: "application/pdf",
    }),
    threadId,
  };
};

const refusalOf = (error: unknown) =>
  HandlerError.is(error)
    ? { code: error.code, retryable: error.retryable }
    : error;

describe("account deletion reads holds where it deletes", () => {
  test("an upload in a held matter stays with its object, one in another matter goes", async () => {
    const held = upload(ids.wsA1);
    const other = upload(ids.wsA2);
    const keys = await deleteAfterWrite(
      async (writer) =>
        await writer.insert(pendingUploads).values([held, other]),
      deletePendingUploads,
    );
    expect(
      await database
        .select({ id: pendingUploads.id })
        .from(pendingUploads)
        .where(inArray(pendingUploads.id, [held.id, other.id])),
    ).toEqual([{ id: held.id }]);
    expect(keys.join("\n")).toContain(other.purposeData.reservedFileId);
    expect(keys.join("\n")).not.toContain(ids.wsA1);
  });

  test("a desktop edit session in a held matter stays with its checkpoint", async () => {
    const id = createSafeId<"desktopEditSession">();
    const keys = await deleteAfterWrite(
      async (writer) =>
        await writer.insert(desktopEditSessions).values({
          ...desktopTarget(),
          id,
          baseVersionId: ids.entityVersionA1,
          fileName: "Lease",
          fileType: "docx",
          checkpointFileId: createSafeId<"userFile">(),
          checkpointUpdatedAt: new Date(clock.now()),
          sessionTokenHash: Bun.randomUUIDv7(),
          tokenExpiresAt: new Date(clock.now()),
          status: "expired",
        }),
      deleteDesktopEditSessionsAndHandoffs,
    );
    expect(
      await database.$count(
        desktopEditSessions,
        eq(desktopEditSessions.id, id),
      ),
    ).toBe(1);
    expect(keys).toEqual([]);
  });

  test("a desktop edit handoff in a held matter stays with its token expired", async () => {
    const id = createSafeId<"desktopEditHandoff">();
    await deleteAfterWrite(
      async (writer) =>
        await writer.insert(desktopEditHandoffs).values(handoff(id)),
      deleteDesktopEditSessionsAndHandoffs,
    );
    await expectKeptAndExpired(id);
  });

  test("a chat about a held matter's file stays with its link", async () => {
    const threadId = createSafeId<"chatThread">();
    const linkId = createSafeId<"fileChatThread">();
    await deleteAfterWrite(async (writer) => {
      await writer.insert(chatThreads).values({
        id: threadId,
        organizationId: ids.orgA,
        userId: ids.userAdmin,
        title: "About the lease",
      });
      await writer.insert(fileChatThreads).values({
        id: linkId,
        organizationId: ids.orgA,
        workspaceId: ids.wsA1,
        userId: ids.userAdmin,
        entityId: ids.entityA1,
        fieldId: ids.fieldA1,
        chatThreadId: threadId,
      });
    }, deleteChatThreadsAndFileLinks);
    expect(
      await database.$count(chatThreads, eq(chatThreads.id, threadId)),
    ).toBe(1);
    expect(
      await database.$count(fileChatThreads, eq(fileChatThreads.id, linkId)),
    ).toBe(1);
  });

  test("a file in a chat that draws on a held matter stays with its object", async () => {
    let fileId: SafeId<"userFile"> | undefined;
    const keys = await deleteAfterWrite(
      async (writer) => {
        const file = fileIn(
          await writeThread(writer, {
            organizationId: ids.orgA,
            workspaceId: ids.wsA1,
            entityId: ids.entityA1,
            propertyId: ids.filePropertyA1,
            versionId: ids.entityVersionA1,
          }),
        );
        fileId = file.id;
        await writer.insert(userFiles).values(file);
      },
      async (step) => {
        await deleteUserFiles(step);
      },
    );
    expect(
      await database.$count(
        userFiles,
        eq(userFiles.id, fileId ?? panic("The file was written")),
      ),
    ).toBe(1);
    expect(keys).toEqual([]);
  });

  test.each(Object.entries(GOVERNED_ROWS))(
    "a row of %s that a hold reaches stays",
    async (_name, { table, id, write, step }: GovernedRow) => {
      let written = "";
      await deleteAfterWrite(async (writer) => {
        written = await write(writer, {
          organizationId: ids.orgA,
          workspaceId: ids.wsA1,
          entityId: ids.entityA1,
          propertyId: ids.filePropertyA1,
          versionId: ids.entityVersionA1,
        });
      }, step);
      expect(await database.$count(table, eq(id, written))).toBe(1);
    },
  );

  test("an unfinished seed claim in a held matter keeps its snapshot", async () => {
    const id = createSafeId<"folioCollabRoom">();
    const now = new Date(clock.now());
    const room = {
      generation: 4,
      seedState: "claimed" as const,
      seedClaimedAt: now,
      seedClaimedBy: ids.userAdmin,
      yjsSnapshotFileId: createSafeId<"userFile">(),
      yjsSnapshotRevision: 1,
      yjsSnapshotSizeBytes: 10,
      yjsSnapshotUpdatedAt: now,
    };
    await deleteAfterWrite(
      async (writer) =>
        await writer.insert(folioCollabRooms).values({
          ...room,
          id,
          workspaceId: ids.wsA1,
          entityId: ids.entityA1,
          propertyId: ids.filePropertyA1,
          baseVersionId: ids.entityVersionA1,
          sourceVersionId: ids.entityVersionA1,
          fileName: "Lease",
          docxCheckpointFileId: createSafeId<"userFile">(),
        }),
      resetFolioCollabUserState,
    );
    expect(
      (
        await database
          .select()
          .from(folioCollabRooms)
          .where(eq(folioCollabRooms.id, id))
      ).at(0),
    ).toEqual(expect.objectContaining(room));
    expect(
      await database.$count(
        bufferObjectCleanupIntents,
        eq(bufferObjectCleanupIntents.workspaceId, ids.wsA1),
      ),
    ).toBe(0);
  });

  test("the member's handoff in a held matter stays with its token expired when they leave the organization", async () => {
    const id = createSafeId<"desktopEditHandoff">();
    await database.insert(desktopEditHandoffs).values(handoff(id));
    await database.transaction(async (raw) => {
      const tx = testTransaction(raw);
      await shareLegalHoldFences({ tx, organizationIds: [ids.orgA] });
      await revokeOrganizationMemberAuthArtifacts(tx, {
        organizationId: ids.orgA,
        userId: ids.userAdmin,
      });
    });
    await expectKeptAndExpired(id);
  });
});

describe("account deletion deletes only under the hold fence", () => {
  test("a row of an organization the deletion did not fence refuses it, to be retried", async () => {
    const row = {
      ...upload(ids.wsB1),
      organizationId: ids.orgB,
    };
    const refused = deleteAfterWrite(
      async (writer) => await writer.insert(pendingUploads).values(row),
      deletePendingUploads,
    );
    expect(await refused.then(() => null, refusalOf)).toEqual({
      code: MEMBER_REMOVAL_BUSY_CODE,
      retryable: true,
    });
  });

  test.each(Object.entries(GOVERNED_ROWS))(
    "a row of %s in an organization the deletion did not fence refuses it, to be retried",
    async (_name, { write, step }) => {
      const refused = deleteAfterWrite(
        async (writer) =>
          await write(writer, {
            organizationId: ids.orgB,
            workspaceId: ids.wsB1,
            entityId: ids.entityB1,
            propertyId: ids.filePropertyB1,
            versionId: ids.entityVersionB1,
          }),
        step,
      );
      expect(await refused.then(() => null, refusalOf)).toEqual({
        code: MEMBER_REMOVAL_BUSY_CODE,
        retryable: true,
      });
    },
  );

  test.each(["the chat", "its file"] as const)(
    "a chat begun after the deletion took its locks refuses it at %s, to be retried",
    async (reached) => {
      const refused = deleteAfterWrite(
        async (writer) => {
          const threadId = createSafeId<"chatThread">();
          await writer.insert(chatThreads).values({
            id: threadId,
            organizationId: ids.orgA,
            userId: ids.userAdmin,
            title: "Begun late",
          });
          if (reached === "its file") {
            await writer.insert(userFiles).values(fileIn(threadId));
          }
        },
        async (step) => {
          await deleteUserFiles(step);
          await deleteChatThreadsAndFileLinks(step);
        },
      );
      expect(await refused.then(() => null, refusalOf)).toEqual({
        code: MEMBER_REMOVAL_BUSY_CODE,
        retryable: true,
      });
    },
  );

  test("the fences reach every organization a former member left content in", async () => {
    const currentUserId = ids.userAdmin;
    const uploadId = createSafeId<"pendingUpload">();
    const fileId = createSafeId<"userFile">();
    const handoffId = createSafeId<"desktopEditHandoff">();
    // No hold concerns these: only the second organization's fence matters.
    await database.insert(pendingUploads).values({
      ...upload(ids.wsB1),
      id: uploadId,
      organizationId: ids.orgB,
    });
    await database.insert(userFiles).values({
      id: fileId,
      userId: currentUserId,
      fileName: "Lease.pdf",
      mimeType: "application/pdf",
      sizeBytes: 10,
      sha256Hex: "a".repeat(64),
      s3Key: createUserFileKey({
        organizationId: ids.orgB,
        fileId,
        mimeType: "application/pdf",
      }),
      threadId: ids.chatThreadWorkspaceB1,
    });
    await database.insert(desktopEditHandoffs).values({
      ...handoff(handoffId),
      workspaceId: ids.wsB1,
      entityId: ids.entityB1,
      propertyId: ids.filePropertyB1,
    });
    await database.transaction(async (raw) => {
      const tx = testTransaction(raw);
      const step = { tx, currentUserId, s3KeysToDelete: [] };
      await openAccountDeletion({
        tx,
        organizationIds: [],
        userId: currentUserId,
      });
      await deleteDesktopEditSessionsAndHandoffs(step);
      await deletePendingUploads(step);
      await deleteUserFiles(step);
    });
    expect(
      await Promise.all([
        database.$count(pendingUploads, eq(pendingUploads.id, uploadId)),
        database.$count(userFiles, eq(userFiles.id, fileId)),
        database.$count(
          desktopEditHandoffs,
          eq(desktopEditHandoffs.id, handoffId),
        ),
      ]),
    ).toEqual([0, 0, 0]);
  });

  test("the closing read names the matters whose content stayed, and refuses an unfenced organization", async () => {
    const userId = ids.userAdmin;
    await database.transaction(async (raw) => {
      const tx = testTransaction(raw);
      const read = async (organizationIds: SafeId<"organization">[]) =>
        await retainedMatterIdsForAccount({ tx, organizationIds, userId });
      await lockAccountHoldFences({ tx, organizationIds: [ids.orgA], userId });
      expect(await read([ids.orgA])).toEqual({
        type: "read",
        workspaceIds: [],
      });
      await raw.insert(pendingUploads).values(upload(ids.wsA1));
      expect(await read([ids.orgA])).toEqual({
        type: "read",
        workspaceIds: [ids.wsA1],
      });
      expect(await read([ids.orgA, ids.orgB])).toEqual({ type: "unfenced" });
    });
  });
});

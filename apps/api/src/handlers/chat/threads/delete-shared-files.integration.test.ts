import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { CHAT_THREAD_PARTICIPANT_ROLE } from "@stll/api-contract/chat-thread-shares";

import {
  chatThreads,
  chatThreadShares,
  entityDeletionCleanupRequests,
  userFiles,
} from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import deleteThread from "@/api/handlers/chat/threads/delete";
import {
  deleteChatThreadsAndFileLinks,
  deleteUserFiles,
} from "@/api/lib/account-deletion-steps";
import { createAuditRecorder } from "@/api/lib/audit-log";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { createUserFileKey } from "@/api/lib/file-key";
import { getPgErrorCode } from "@/api/lib/pg-error";
import { openAccountDeletion } from "@/api/tests/helpers/account-deletion";
import { actBeforeStatement } from "@/api/tests/helpers/act-before-statement";
import {
  createTestHandlerContext,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { deletesFrom } from "@/api/tests/helpers/intercept-client";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const ids = createTestIds();
let database: TestDatabase;

// timeout: migrates and seeds the shared test database on a first run.
beforeAll(async () => {
  database = await getTestDb();
  await setupRlsTestData(database, ids);
}, 30_000);

afterAll(async () => {
  await releaseTestDb();
});

const fileOf = ({
  threadId,
  userId,
}: {
  threadId: SafeId<"chatThread">;
  userId: SafeId<"user">;
}) => {
  const id = createSafeId<"userFile">();
  return {
    id,
    userId,
    fileName: "exhibit.pdf",
    mimeType: "application/pdf",
    sizeBytes: 10,
    sha256Hex: "e".repeat(64),
    s3Key: createUserFileKey({
      fileId: id,
      mimeType: "application/pdf",
      organizationId: ids.orgA,
    }),
    threadId,
  };
};

/** The owner's thread with one file of theirs and one of a co-worker's. */
const sharedThread = async (owner: SafeId<"user">) => {
  const threadId = createSafeId<"chatThread">();
  await database.insert(chatThreads).values({
    id: threadId,
    organizationId: ids.orgA,
    userId: owner,
    title: "Lease review",
  });
  await database.insert(chatThreadShares).values({
    threadId,
    organizationId: ids.orgA,
    userId: ids.userA2,
    invitedByUserId: owner,
    targetKind: "member",
    role: CHAT_THREAD_PARTICIPANT_ROLE.cowork,
  });
  const files = [owner, ids.userA2].map((userId) =>
    fileOf({ threadId, userId }),
  );
  await database.insert(userFiles).values(files);
  return { threadId, keys: files.map(({ s3Key }) => String(s3Key)).toSorted() };
};

const leftOf = async (threadId: SafeId<"chatThread">) => ({
  threads: await database
    .select({ id: chatThreads.id })
    .from(chatThreads)
    .where(eq(chatThreads.id, threadId)),
  files: await database
    .select({ id: userFiles.id })
    .from(userFiles)
    .where(eq(userFiles.threadId, threadId)),
});

const NOTHING_LEFT = { threads: [], files: [] };

describe("a shared thread that holds a co-worker's file", () => {
  test("goes with every file when its owner deletes it", async () => {
    const { threadId, keys } = await sharedThread(ids.userA1);
    const earlier = await database
      .select({ id: entityDeletionCleanupRequests.id })
      .from(entityDeletionCleanupRequests);
    const request = new Request("https://example.test/thread");
    const result = await deleteThread.handler(
      createTestHandlerContext<Parameters<typeof deleteThread.handler>[0]>({
        audit: createAuditRecorder({
          organizationId: ids.orgA,
          workspaceId: null,
          userId: ids.userA1,
          request,
          server: null,
        }),
        params: { threadId },
        query: {},
        session: { activeOrganizationId: ids.orgA },
        user: { id: ids.userA1 },
        getWorkspaceAccess: async () => null,
        safeDb: createSafeDb(database, [], ids.orgA, ids.userA1),
        scopedDb: NO_DB,
      }),
    );
    expect(result).toEqual({});
    expect(await leftOf(threadId)).toEqual(NOTHING_LEFT);
    const known = new Set(earlier.map(({ id }) => id));
    const requests = await database
      .select({
        id: entityDeletionCleanupRequests.id,
        s3Keys: entityDeletionCleanupRequests.s3Keys,
      })
      .from(entityDeletionCleanupRequests)
      .where(eq(entityDeletionCleanupRequests.organizationId, ids.orgA));
    expect(
      requests
        .filter(({ id }) => !known.has(id))
        .flatMap(({ s3Keys }) => s3Keys)
        .toSorted(),
    ).toEqual(keys);
  });

  test("goes with every file when its owner's account is deleted", async () => {
    const { threadId, keys } = await sharedThread(ids.userAdmin);
    const s3KeysToDelete: string[] = [];
    await database.transaction(async (tx) => {
      const erased = {
        tx: testTransaction(tx),
        currentUserId: ids.userAdmin,
      };
      await openAccountDeletion({
        tx: erased.tx,
        organizationIds: [ids.orgA],
        userId: erased.currentUserId,
      });
      await deleteUserFiles({ ...erased, s3KeysToDelete });
      await deleteChatThreadsAndFileLinks(erased);
    });
    expect(await leftOf(threadId)).toEqual(NOTHING_LEFT);
    expect(s3KeysToDelete).toEqual(expect.arrayContaining(keys));
  });

  test("queues the objects of a file uploaded just before the files are deleted", async () => {
    const { threadId, keys } = await sharedThread(ids.userAdmin);
    const thumbnailFileId = createSafeId<"userFile">();
    const late = {
      ...fileOf({ threadId, userId: ids.userA2 }),
      thumbnailFileId,
    };
    const s3KeysToDelete: string[] = [];
    const raced = actBeforeStatement(database, {
      matches: deletesFrom(userFiles),
      act: async (connection) =>
        await connection.insert(userFiles).values(late),
    });
    await raced.database.transaction(async (tx) => {
      const erased = {
        tx: testTransaction(tx),
        currentUserId: ids.userAdmin,
      };
      await openAccountDeletion({
        tx: erased.tx,
        organizationIds: [ids.orgA],
        userId: erased.currentUserId,
      });
      await deleteUserFiles({ ...erased, s3KeysToDelete });
      await deleteChatThreadsAndFileLinks(erased);
    });
    expect(raced.acted()).toBe(true);
    expect(await leftOf(threadId)).toEqual(NOTHING_LEFT);
    expect(s3KeysToDelete).toEqual(
      expect.arrayContaining([
        ...keys,
        late.s3Key,
        `${ids.orgA}/${thumbnailFileId}.webp`,
      ]),
    );
  });

  test("keeps the account's threads and files when a file is uploaded after the files are deleted", async () => {
    const { threadId } = await sharedThread(ids.userAdmin);
    const before = await leftOf(threadId);
    const erasure = database.transaction(async (tx) => {
      const erased = {
        tx: testTransaction(tx),
        currentUserId: ids.userAdmin,
      };
      await openAccountDeletion({
        tx: erased.tx,
        organizationIds: [ids.orgA],
        userId: erased.currentUserId,
      });
      await deleteUserFiles({ ...erased, s3KeysToDelete: [] });
      await tx
        .insert(userFiles)
        .values(fileOf({ threadId, userId: ids.userA2 }));
      await deleteChatThreadsAndFileLinks(erased);
    });
    // restrict_violation: the thread's file still names it.
    expect(await erasure.then(() => null, getPgErrorCode)).toBe("23001");
    expect(await leftOf(threadId)).toEqual(before);
  });
});

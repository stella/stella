import { panic, Result } from "better-result";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";

import { sha256Hex } from "@stll/sha256/node";
import { createTestClock } from "@stll/test-kit";

import { member, organization, user, verification } from "@/api/db/auth-schema";
import {
  accountDeletionRequests,
  chatSubagentRuns,
  chatThreads,
  chatThreadShares,
  legalHolds,
  outboundActions,
  userFiles,
  workspaces,
} from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { expandThreadDataScopeOnTx } from "@/api/lib/chat/data-scope";
import { createConfirmationOtp } from "@/api/lib/confirmation-otp";
import { verifyAndDeleteUser } from "@/api/lib/delete-account";
import { createUserFileKey } from "@/api/lib/file-key";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import { recordNewOrganizationAccessState } from "@/api/lib/usage/organization-access-state";
import {
  type GatedTestDb,
  withGatedTestClients,
} from "@/api/tests/gated-test-database";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import {
  type GatedTestTransaction,
  isWaiting,
  openWork,
  someoneWaitsFor,
  waitUntilWaitingOrSettled,
} from "@/api/tests/helpers/open-work";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { testTransaction } from "@/api/tests/helpers/test-transaction";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

const clock = createTestClock();

// timeout: each test runs a whole account deletion, some of them twice.
setDefaultTimeout(120_000);

/** A person with a chat, its file, and an action prepared in another chat. */
const fixture = async (db: GatedTestDb) => {
  const organizationId = mintAuthProviderId<"organization">();
  const ownerId = mintAuthProviderId<"user">();
  const leaverId = brandPersistedUserId(mintAuthProviderId<"user">());
  const heldMatterId = createSafeId<"workspace">();
  const chatId = createSafeId<"chatThread">();
  const otherChatId = createSafeId<"chatThread">();
  const fileId = createSafeId<"userFile">();
  const runId = createSafeId<"chatSubagentRun">();
  const email = `${leaverId.toLowerCase()}@erasure.test`;
  const fileKey = createUserFileKey({
    organizationId,
    fileId,
    mimeType: "application/pdf",
  });
  await db.insert(user).values([
    {
      id: ownerId,
      name: "Owner",
      email: `${ownerId.toLowerCase()}@erasure.test`,
    },
    { id: leaverId, name: "Leaver", email },
  ]);
  await db.insert(organization).values({
    id: organizationId,
    name: "Erasure",
    slug: organizationId,
    createdAt: new Date(clock.now()),
  });
  await recordNewOrganizationAccessState(db, {
    organizationId,
    now: new Date(clock.now()),
  });
  await db.insert(member).values([
    {
      id: Bun.randomUUIDv7(),
      organizationId,
      userId: ownerId,
      role: "owner",
      createdAt: new Date(clock.now()),
    },
    {
      id: Bun.randomUUIDv7(),
      organizationId,
      userId: leaverId,
      role: "member",
      createdAt: new Date(clock.now()),
    },
  ]);
  await db.insert(workspaces).values({
    id: heldMatterId,
    organizationId,
    name: "Held matter",
    reference: heldMatterId,
  });
  await db.insert(legalHolds).values({
    id: createSafeId<"legalHold">(),
    organizationId,
    scopeType: "matter",
    workspaceId: heldMatterId,
    placedBy: ownerId,
    reason: "Preserve matter evidence",
  });
  await db.insert(chatThreads).values([
    { id: chatId, organizationId, userId: leaverId, title: "Lease" },
    { id: otherChatId, organizationId, userId: leaverId, title: "Other" },
  ]);
  await db.insert(userFiles).values({
    id: fileId,
    userId: leaverId,
    fileName: "lease.pdf",
    mimeType: "application/pdf",
    sizeBytes: 10,
    sha256Hex: sha256Hex(fileId),
    s3Key: fileKey,
    threadId: chatId,
  });
  await db.insert(outboundActions).values({
    organizationId,
    userId: leaverId,
    chatThreadId: otherChatId,
    kind: "email.send",
    status: "pending",
    previewEncrypted: Buffer.from("preview"),
    previewIv: Buffer.from("iv"),
    previewHash: sha256Hex("preview"),
    expiresAt: new Date(clock.now()),
  });
  const otp = await createConfirmationOtp({ purpose: "delete-account", email });
  if (Result.isError(otp)) {
    throw otp.error;
  }
  /** The stored files the deletion asks to erase. */
  const queuedKeys = async () =>
    (
      await db
        .select({ cleanup: accountDeletionRequests.storageCleanup })
        .from(accountDeletionRequests)
        .where(eq(accountDeletionRequests.userId, leaverId))
    ).flatMap(({ cleanup }) => cleanup.s3Keys);
  return {
    organizationId,
    ownerId,
    leaverId,
    heldMatterId,
    chatId,
    runId,
    erase: async () => await verifyAndDeleteUser(leaverId, email, otp.value),
    queuedKeys,
    /** What is left of the chat and its file, and whether its object goes. */
    left: async () => ({
      chat: await db.$count(chatThreads, eq(chatThreads.id, chatId)),
      file: await db.$count(userFiles, eq(userFiles.id, fileId)),
      objectQueued: (await queuedKeys()).includes(fileKey),
    }),
    cleanUp: async () => {
      await db.delete(userFiles).where(eq(userFiles.id, fileId));
      await db.delete(legalHolds).where(eq(legalHolds.placedBy, ownerId));
      await deleteOrganizationsForTest(db, [organizationId]);
      await db
        .delete(accountDeletionRequests)
        .where(eq(accountDeletionRequests.userId, leaverId));
      await db.delete(user).where(eq(user.id, ownerId));
      await db.delete(user).where(eq(user.id, leaverId));
      await db
        .delete(verification)
        .where(eq(verification.identifier, `delete-account:${email}`));
    },
  };
};

type Fixture = Awaited<ReturnType<typeof fixture>>;
const KEPT = { chat: 1, file: 1, objectQueued: false };

const drawOnHeldMatter = async (tx: GatedTestTransaction, data: Fixture) =>
  await expandThreadDataScopeOnTx({
    threadId: data.chatId,
    newWorkspaceIds: [data.heldMatterId],
    recordAuditEvent: async () => {},
    threadWorkspaceId: null,
    tx: testTransaction(tx),
  });

/**
 * The deletion meets `work` before it commits. It may wait for the work or
 * refuse; a refusal is retried, as the caller would.
 */
const eraseDuring = async (
  { db, workDb }: { db: GatedTestDb; workDb: GatedTestDb },
  {
    data,
    work,
  }: {
    data: Fixture;
    work: (tx: GatedTestTransaction) => Promise<unknown>;
  },
) => {
  const open = openWork(workDb, work);
  try {
    await open.worked;
    const pid = await open.pid;
    const first = data.erase();
    await waitUntilWaitingOrSettled(db, {
      waits: someoneWaitsFor(pid),
      settles: first,
    });
    await open.finish();
    await open.done;
    const met = await first;
    if (Result.isOk(met)) {
      return;
    }
    expect(met.error).toMatchObject({ status: 409, retryable: true });
    expect(Result.isOk(await data.erase())).toBe(true);
  } finally {
    await open.finish();
  }
};

const withFixture = async (
  run: (scope: {
    data: Fixture;
    db: GatedTestDb;
    openDb: () => GatedTestDb;
  }) => Promise<void>,
) => {
  await withGatedTestClients(
    databaseUrl ?? panic("DATABASE_URL is required for Postgres tests"),
    async ({ openClient }) => {
      const { db } = openClient();
      const data = await fixture(db);
      try {
        await run({ data, db, openDb: () => openClient().db });
      } finally {
        await data.cleanUp();
      }
    },
  );
};

describe.skipIf(!runPostgresTests)(
  "account deletion and a chat that is still written (postgres)",
  () => {
    test("a chat that draws on a held matter while the deletion runs stays with its file", async () => {
      await withFixture(async ({ data, db, openDb }) => {
        await eraseDuring(
          { db, workDb: openDb() },
          { data, work: async (tx) => await drawOnHeldMatter(tx, data) },
        );
        expect(await data.left()).toEqual(KEPT);
      });
    });

    test("without a hold a shared chat goes too, and the person's file in a colleague's chat", async () => {
      await withFixture(async ({ data, db }) => {
        const colleagueChatId = createSafeId<"chatThread">();
        await db.insert(chatThreads).values({
          id: colleagueChatId,
          organizationId: data.organizationId,
          userId: data.ownerId,
          title: "The colleague's",
        });
        await db.insert(chatThreadShares).values({
          id: createSafeId<"chatThreadShare">(),
          threadId: data.chatId,
          organizationId: data.organizationId,
          targetKind: "member",
          userId: data.ownerId,
          role: "view",
          invitedByUserId: data.leaverId,
        });
        const [sharedChatFile, colleagueChatFile, colleaguesOwnFile] = [
          createSafeId<"userFile">(),
          createSafeId<"userFile">(),
          createSafeId<"userFile">(),
        ];
        const keyOf = (fileId: SafeId<"userFile">) =>
          createUserFileKey({
            organizationId: data.organizationId,
            fileId,
            mimeType: "application/pdf",
          });
        const file = (
          id: SafeId<"userFile">,
          threadId: SafeId<"chatThread">,
          userId: string,
        ) => ({
          id,
          threadId,
          userId,
          fileName: "notes.pdf",
          mimeType: "application/pdf",
          sizeBytes: 10,
          sha256Hex: sha256Hex(id),
          s3Key: keyOf(id),
        });
        await db
          .insert(userFiles)
          .values([
            file(sharedChatFile, data.chatId, data.ownerId),
            file(colleagueChatFile, colleagueChatId, data.leaverId),
            file(colleaguesOwnFile, colleagueChatId, data.ownerId),
          ]);
        try {
          expect(Result.isOk(await data.erase())).toBe(true);

          expect(await data.left()).toEqual({
            chat: 0,
            file: 0,
            objectQueued: true,
          });
          const queued = await data.queuedKeys();
          expect(queued).toContain(keyOf(sharedChatFile));
          expect(queued).toContain(keyOf(colleagueChatFile));
          expect(queued).not.toContain(keyOf(colleaguesOwnFile));
          expect(
            await db
              .select({ id: userFiles.id })
              .from(userFiles)
              .where(
                inArray(userFiles.id, [
                  sharedChatFile,
                  colleagueChatFile,
                  colleaguesOwnFile,
                ]),
              ),
          ).toEqual([{ id: colleaguesOwnFile }]);
          expect(
            await db.$count(chatThreads, eq(chatThreads.id, colleagueChatId)),
          ).toBe(1);
        } finally {
          await db
            .delete(userFiles)
            .where(
              inArray(userFiles.id, [
                sharedChatFile,
                colleagueChatFile,
                colleaguesOwnFile,
              ]),
            );
        }
      });
    });

    test("the chat stays when the hold already kept other content of the person", async () => {
      await withFixture(async ({ data, db, openDb }) => {
        await db.insert(chatThreads).values({
          id: createSafeId<"chatThread">(),
          organizationId: data.organizationId,
          userId: data.leaverId,
          title: "Already held",
          dataWorkspaceIds: [data.heldMatterId],
        });
        await eraseDuring(
          { db, workDb: openDb() },
          { data, work: async (tx) => await drawOnHeldMatter(tx, data) },
        );
        expect((await data.left()).chat).toBe(1);
      });
    });

    test("a colleague's run that read a held matter while the deletion runs keeps the chat", async () => {
      await withFixture(async ({ data, db, openDb }) => {
        await db.insert(chatSubagentRuns).values({
          id: data.runId,
          organizationId: data.organizationId,
          userId: data.ownerId,
          threadId: data.chatId,
          effort: "quick",
          status: "running",
          documentScope: "all",
          leaseToken: createSafeId<"chatSubagentRunLease">(),
          transcript: [],
        });
        await eraseDuring(
          { db, workDb: openDb() },
          {
            data,
            work: async (tx) =>
              await tx
                .update(chatSubagentRuns)
                .set({ readWorkspaceIds: [data.heldMatterId] })
                .where(eq(chatSubagentRuns.id, data.runId)),
          },
        );
        expect(await data.left()).toEqual(KEPT);
      });
    });

    test("a chat the deletion reached first goes with its file, or stays with it", async () => {
      await withFixture(async ({ data, db, openDb }) => {
        // The deletion removes the person's prepared actions after their
        // files and before their chats: a held row there stops it in between.
        const pause = openWork(openDb(), async (tx) => {
          await tx
            .select({ id: outboundActions.id })
            .from(outboundActions)
            .where(eq(outboundActions.userId, data.leaverId))
            .for("update");
        });
        let turn: ReturnType<typeof openWork> | undefined;
        try {
          await pause.worked;
          const erasure = data.erase();
          await waitUntilWaitingOrSettled(db, {
            waits: someoneWaitsFor(await pause.pid),
            settles: erasure,
          });
          turn = openWork(
            openDb(),
            async (tx) => await drawOnHeldMatter(tx, data),
          );
          const drawn = Promise.allSettled([turn.worked]);
          const finished = turn.finish();
          await waitUntilWaitingOrSettled(db, {
            waits: isWaiting(await turn.pid),
            settles: finished,
          });
          await pause.finish();
          expect(Result.isOk(await erasure)).toBe(true);
          await finished;
          const { chat, file, objectQueued } = await data.left();
          expect({ file, objectQueued }).toEqual({
            file: chat,
            objectQueued: chat === 0,
          });
          // A turn that finds its chat gone fails; one that drew keeps it.
          expect((await drawn).map(({ status }) => status)).toEqual([
            chat === 0 ? "rejected" : "fulfilled",
          ]);
        } finally {
          await pause.finish();
          await turn?.finish();
        }
      });
    });
  },
);

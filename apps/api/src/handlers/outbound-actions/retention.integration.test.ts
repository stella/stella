import { Result } from "better-result";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { and, eq } from "drizzle-orm";

import { MEMBER_REMOVAL_BUSY_CODE } from "@stll/api-contract";
import { LEGAL_HOLD_ACTIVE } from "@stll/api-contract/legal-holds";
import {
  OUTBOUND_ACTION_STATUSES,
  type OutboundActionStatus,
} from "@stll/api-contract/outbound-action";
import { createTestClock } from "@stll/test-kit";

import { member } from "@/api/db/auth-schema";
import type { SafeDb } from "@/api/db/safe-db";
import {
  auditLogs,
  chatThreads,
  legalHolds,
  outboundActions,
  workspaces,
} from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import deleteThread from "@/api/handlers/chat/threads/delete";
import {
  deleteChatThreadsAndFileLinks,
  deleteUserFiles,
} from "@/api/lib/account-deletion-steps";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { removeOrganizationMemberInTransaction } from "@/api/lib/member-assignment-offboarding";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { executeAuthorizedWorkspaceDeletion } from "@/api/lib/workspace-deletion";
import { LegalHoldActiveError } from "@/api/lib/workspaces/legal-holds/errors";
import { retainedMatterIdsForAccount } from "@/api/lib/workspaces/legal-holds/holds";
import { openAccountDeletion } from "@/api/tests/helpers/account-deletion";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import {
  createTestHandlerContext,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { outboundActionInEveryState } from "@/api/tests/helpers/outbound-action-rows";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// timeout: the first case boots the migrated schema.
setDefaultTimeout(60_000);

const clock = createTestClock();
/** What reached a recipient, or may have: the outcome of `sending` is open. */
const SENT: OutboundActionStatus[] = ["sending", "sent"];
const EVERY = OUTBOUND_ACTION_STATUSES.toSorted();

let database: TestDatabase;
/** Every test owns its organizations, people and matters. */
let ids: TestIds;
let holdId: SafeId<"legalHold">;

beforeAll(async () => {
  database = await getTestDb();
});

afterAll(async () => {
  await releaseTestDb();
});

beforeEach(async () => {
  ids = createTestIds();
  await setupRlsTestData(database, ids);
  holdId = createSafeId<"legalHold">();
  await database.insert(legalHolds).values({
    id: holdId,
    organizationId: ids.orgA,
    scopeType: "matter",
    workspaceId: ids.wsA1,
    placedBy: ids.userAdmin,
    reason: "Preserve matter evidence",
  });
});

const releaseHold = async () => {
  await database
    .update(legalHolds)
    .set({
      releasedAt: new Date(clock.now()),
      releasedBy: ids.userAdmin,
      releaseReason: "Dispute settled",
    })
    .where(eq(legalHolds.id, holdId));
};

type ChatSeed = {
  owner: SafeId<"user">;
  drawsOn: SafeId<"workspace">;
  inMatter?: SafeId<"workspace">;
};

/** A chat with an email of the leaver's in every state. */
const seedChat = async ({ owner, drawsOn, inMatter }: ChatSeed) => {
  const id = createSafeId<"chatThread">();
  await database.insert(chatThreads).values({
    id,
    organizationId: ids.orgA,
    userId: owner,
    title: "Lease",
    workspaceId: inMatter ?? null,
    dataWorkspaceIds: [drawsOn],
  });
  await database.insert(outboundActions).values(
    outboundActionInEveryState({
      organizationId: ids.orgA,
      userId: ids.userA1,
      chatThreadId: id,
    }),
  );
  return id;
};

/** The states of the leaver's emails that are left in the chat. */
const left = async (chatThreadId: SafeId<"chatThread">) =>
  (
    await database
      .select({ status: outboundActions.status })
      .from(outboundActions)
      .where(eq(outboundActions.chatThreadId, chatThreadId))
  )
    .map(({ status }) => status)
    .toSorted();

const eraseAccount = async (
  organizationIds: SafeId<"organization">[] = [ids.orgA, ids.orgB],
  late: (tx: TestDatabase) => Promise<unknown> = async () => {},
) =>
  await database.transaction(async (raw) => {
    const tx = testTransaction(raw);
    const account = { tx, organizationIds, userId: ids.userA1 };
    await openAccountDeletion(account);
    await late(asTestRaw<TestDatabase>(raw));
    const step = { tx, currentUserId: ids.userA1, s3KeysToDelete: [] };
    await deleteUserFiles(step);
    await deleteChatThreadsAndFileLinks(step);
    return await retainedMatterIdsForAccount(account);
  });

const actionDeletions = async () =>
  (
    await database
      .select({ metadata: auditLogs.metadata })
      .from(auditLogs)
      .where(
        and(
          eq(auditLogs.organizationId, ids.orgA),
          eq(auditLogs.resourceId, ids.orgA),
        ),
      )
  )
    .map(({ metadata }) => metadata)
    .filter(
      (metadata) => metadata?.["change"] === "account-outbound-actions-deleted",
    );

describe("the emails of a person who deletes their account", () => {
  test("stay with a held chat if they were sent, and go otherwise", async () => {
    const heldOwn = await seedChat({ owner: ids.userA1, drawsOn: ids.wsA1 });
    const heldOther = await seedChat({ owner: ids.userA2, drawsOn: ids.wsA1 });
    const freeOwn = await seedChat({ owner: ids.userA1, drawsOn: ids.wsA2 });
    const freeOther = await seedChat({ owner: ids.userA2, drawsOn: ids.wsA2 });

    expect(await eraseAccount()).toEqual({
      type: "read",
      workspaceIds: [ids.wsA1],
    });
    expect(await left(heldOwn)).toEqual(SENT);
    expect(await left(heldOther)).toEqual(SENT);
    expect(await left(freeOwn)).toEqual([]);
    expect(await left(freeOther)).toEqual([]);
    const gone = 2 * EVERY.length + 2 * (EVERY.length - SENT.length);
    expect(await actionDeletions()).toEqual([
      { change: "account-outbound-actions-deleted", actionCount: gone },
    ]);
  });

  test("name the held matter when nothing else of the person is in the chat", async () => {
    await releaseHold();
    await eraseAccount();
    await database
      .update(legalHolds)
      .set({ releasedAt: null, releasedBy: null, releaseReason: null })
      .where(eq(legalHolds.id, holdId));
    await seedChat({ owner: ids.userA2, drawsOn: ids.wsA1 });
    expect(await eraseAccount()).toEqual({
      type: "read",
      workspaceIds: [ids.wsA1],
    });
  });

  test("go once the hold is released", async () => {
    const chat = await seedChat({ owner: ids.userA2, drawsOn: ids.wsA1 });
    await eraseAccount();
    expect(await left(chat)).toEqual(SENT);
    await releaseHold();
    await eraseAccount();
    expect(await left(chat)).toEqual([]);
  });

  test("follow the holds of an organization the person already left", async () => {
    const held = await seedChat({ owner: ids.userA2, drawsOn: ids.wsA1 });
    const free = await seedChat({ owner: ids.userA2, drawsOn: ids.wsA2 });
    await database
      .delete(member)
      .where(
        and(eq(member.userId, ids.userA1), eq(member.organizationId, ids.orgA)),
      );
    await eraseAccount([ids.orgB]);
    expect(await left(held)).toEqual(SENT);
    expect(await left(free)).toEqual([]);
  });

  test("refuse the deletion, to be retried, in a chat it did not lock", async () => {
    const chat = createSafeId<"chatThread">();
    const refused = eraseAccount(undefined, async (tx) => {
      await tx.insert(chatThreads).values({
        id: chat,
        organizationId: ids.orgA,
        userId: ids.userA2,
        title: "Begun late",
      });
      await tx.insert(outboundActions).values(
        outboundActionInEveryState({
          organizationId: ids.orgA,
          userId: ids.userA1,
          chatThreadId: chat,
        }),
      );
    });
    expect(
      await refused.then(
        () => null,
        (error: unknown) =>
          HandlerError.is(error)
            ? { code: error.code, retryable: error.retryable }
            : error,
      ),
    ).toEqual({ code: MEMBER_REMOVAL_BUSY_CODE, retryable: true });
  });
});

test("the emails of a member who leaves stay with the chat if they were sent, held or not", async () => {
  const held = await seedChat({ owner: ids.userA1, drawsOn: ids.wsA1 });
  const free = await seedChat({ owner: ids.userA2, drawsOn: ids.wsA2 });
  const [membership] = await database
    .select({ id: member.id })
    .from(member)
    .where(
      and(eq(member.userId, ids.userA1), eq(member.organizationId, ids.orgA)),
    );
  await database.transaction(async (raw) => {
    await removeOrganizationMemberInTransaction(testTransaction(raw), {
      organizationId: ids.orgA,
      userId: ids.userA1,
      memberId: membership?.id ?? "",
      actor: { type: "user", userId: ids.userAdmin },
    });
  });
  expect(await left(held)).toEqual(SENT);
  expect(await left(free)).toEqual(SENT);
});

test("a chat its owner deletes keeps every email while a hold retains it, and takes them after", async () => {
  const chat = await seedChat({ owner: ids.userA1, drawsOn: ids.wsA1 });
  const deleteChat = async () =>
    await deleteThread.handler(
      createTestHandlerContext<Parameters<typeof deleteThread.handler>[0]>({
        audit: auditRecorderDouble(() => {}),
        safeDb: asTestRaw<SafeDb>(
          createSafeDb(database, [ids.wsA1], ids.orgA, ids.userA1),
        ),
        scopedDb: NO_DB,
        session: { activeOrganizationId: ids.orgA },
        user: { id: ids.userA1 },
        memberRole: sessionMemberRole("member"),
        params: { threadId: chat },
        query: {},
      }),
    );
  expect(await deleteChat()).toMatchObject({
    code: 409,
    response: { code: LEGAL_HOLD_ACTIVE },
  });
  expect(await left(chat)).toEqual(EVERY);
  await releaseHold();
  expect(await deleteChat()).toEqual({});
  expect(await left(chat)).toEqual([]);
});

test("a matter's deletion is refused while a hold retains its chat, and takes the emails after", async () => {
  const chat = await seedChat({
    owner: ids.userA2,
    drawsOn: ids.wsA1,
    inMatter: ids.wsA2,
  });
  const deleteMatter = async () =>
    await executeAuthorizedWorkspaceDeletion(
      {
        actorUserId: ids.userAdmin,
        organizationId: ids.orgA,
        recordAuditEvent: async () => {},
        unpublishedText: { type: "ask", confirmed: undefined },
        workspaceId: ids.wsA2,
      },
      {
        database: {
          transaction: async (callback) =>
            await database.transaction(
              async (tx) => await callback(testTransaction(tx)),
            ),
        },
        enqueueCleanup: async () => {},
        flushWorkspaceSearchRepairs: async () => ({ failed: 0, repaired: 0 }),
      },
    );
  const refused = await deleteMatter();
  expect(
    Result.isError(refused) && LegalHoldActiveError.is(refused.error),
  ).toBe(true);
  expect(await left(chat)).toEqual(EVERY);
  await releaseHold();
  const deleted = await deleteMatter();
  expect(Result.isError(deleted) ? deleted.error : null).toBeNull();
  expect(await left(chat)).toEqual([]);
  expect(await database.$count(workspaces, eq(workspaces.id, ids.wsA2))).toBe(
    0,
  );
});

import { panic, Result } from "better-result";
import { describe, expect, mock, spyOn, test } from "bun:test";
import { and, eq, inArray, sql } from "drizzle-orm";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import { REALTIME_EVENT_TYPE } from "@stll/api-contract";
import {
  CHAT_QUEUE_COMPUTER_AWAY_HOLD_MS,
  CHAT_QUEUE_ERROR_CODE,
  CHAT_QUEUE_HOLD_REASON,
  CHAT_QUEUE_HOLD_REASONS,
  CHAT_QUEUE_PER_SENDER_LIMIT,
  CHAT_QUEUE_SEND_REFUSAL,
  type ChatQueueHoldReason,
  QUEUED_MESSAGE_FILES_ON_REMOVE,
  type QueuedMessageFilesOnRemove,
} from "@stll/api-contract/chat-queue";
import {
  CHAT_THREAD_SHARE_REFUSAL_CODE,
  type ChatThreadParticipantRole,
} from "@stll/api-contract/chat-thread-shares";
import { waitForExternalState } from "@stll/property-testing/external-state";

import { member, organization, user } from "@/api/db/auth-schema";
import type { SafeDb } from "@/api/db/safe-db";
import {
  auditLogs,
  chatKeptQueuedMessages,
  chatLocalRunStepContents,
  chatMessageRevisions,
  chatMessageRewrites,
  chatMessages,
  chatMessageSearchDocuments,
  chatQueuedMessages,
  chatQueueHolds,
  chatThreads,
  chatThreadShares,
  chatToolGrants,
  chatTurns,
  entityDeletionCleanupRequests,
  legalHolds,
  ORGANIZATION_ACCESS_STATE,
  organizationAccessStates,
  userFiles,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { createMembershipSafeDb, markRlsDatabase } from "@/api/db/scoped";
import {
  createChatAttachmentPart,
  toPersistedChatMessageContentV3,
} from "@/api/handlers/chat/chat-message-parts";
import { createForkThread } from "@/api/handlers/chat/fork/create";
import getChatMessage from "@/api/handlers/chat/messages/get";
import getMessages from "@/api/handlers/chat/messages/list";
import revertMessageRevision from "@/api/handlers/chat/messages/revisions/revert";
import getMessageRewrite from "@/api/handlers/chat/messages/rewrites/get";
import cancelQueuedChatMessage from "@/api/handlers/chat/queue/cancel";
import { lockQueueThreadOnTx } from "@/api/handlers/chat/queue/chat-queue-store";
import enqueueChatMessage from "@/api/handlers/chat/queue/enqueue";
import pauseChatQueue from "@/api/handlers/chat/queue/pause";
import readChatQueue from "@/api/handlers/chat/queue/read";
import replaceQueuedChatMessage from "@/api/handlers/chat/queue/replace";
import resumeChatQueue from "@/api/handlers/chat/queue/resume";
import {
  createSteeredQueue,
  markSteeredQueuedMessageOnTx,
} from "@/api/handlers/chat/queue/steered-message";
import { readThreadValidationState } from "@/api/handlers/chat/send-message-thread";
import leaveChatThread from "@/api/handlers/chat/thread-shares/leave";
import listChatThreadShares from "@/api/handlers/chat/thread-shares/list";
import removeChatThreadMatterShare from "@/api/handlers/chat/thread-shares/matter-share-remove";
import setChatThreadMatterShare from "@/api/handlers/chat/thread-shares/matter-share-set";
import removeChatThreadParticipant from "@/api/handlers/chat/thread-shares/remove";
import {
  keepChatMessageRewriteOnTx,
  sharedRewriteWaitsForOnTx,
} from "@/api/handlers/chat/thread-shares/rewrites";
import changeChatThreadParticipantRole from "@/api/handlers/chat/thread-shares/role";
import shareChatThread from "@/api/handlers/chat/thread-shares/share";
import deleteThread from "@/api/handlers/chat/threads/delete";
import getThreads from "@/api/handlers/chat/threads/list";
import { chatThreadIsListed } from "@/api/handlers/chat/threads/list-visibility";
import updateChatThreadPinState from "@/api/handlers/chat/threads/pin-state/update";
import renameThread from "@/api/handlers/chat/threads/rename";
import answerTurnRequest from "@/api/handlers/chat/turns/answer-request";
import cancelTurn from "@/api/handlers/chat/turns/cancel";
import steerTurn from "@/api/handlers/chat/turns/steer";
import { deleteUploadedChatFiles } from "@/api/handlers/chat/upload-files";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import { AUDIT_ACTION, createAuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { deleteReleasedQueuedMessages } from "@/api/lib/chat/kept-queued-messages";
import {
  PERSONAL_CONTEXT_INPUTS,
  personalContextAllowed,
  type PersonalContextInput,
} from "@/api/lib/chat/thread-context-mode";
import {
  type ChatQueueHoldWrite,
  holdChatQueueOnTx,
  readChatQueueGateOnTx,
} from "@/api/lib/db/chat-queue-gate";
import { executedRows } from "@/api/lib/db/executed-rows";
import { createUserFileKey } from "@/api/lib/file-key";
import { removeOrganizationMemberInTransaction } from "@/api/lib/member-assignment-offboarding";
import { logger } from "@/api/lib/observability/logger";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { DueSlot } from "@/api/lib/scheduler/due-slot";
import { finishAccountDeletions } from "@/api/lib/scheduler/tasks/account-deletion-finish";
import type {
  SchedulerDb,
  SchedulerTaskContext,
} from "@/api/lib/scheduler/types";
import * as sseModule from "@/api/lib/sse";
import { isRecord } from "@/api/lib/type-guards";
import { toUserFileUrl } from "@/api/lib/user-files/types";
import { memberReachableMatterIds } from "@/api/lib/workspaces/authorized-workspace-ids";
import { lockLegalHoldOrganization } from "@/api/lib/workspaces/legal-holds/holds";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { createTestOrgAISettingsGetter } from "@/api/tests/helpers/handler-context";
import { countHeldLockWaiters } from "@/api/tests/helpers/held-lock-waiters";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

// Sharing a chat thread, against the migrated schema and its row policies:
// who can read a shared thread, when that ends, and that every write stays
// the owner's.

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";
const createdAt = new Date("2026-11-02T08:30:00.000Z");
const answeredAt = new Date("2026-11-02T08:31:00.000Z");

const seedFixture = async (db: GatedTestDb) => {
  const organizationId = mintAuthProviderId<"organization">();
  const otherOrganizationId = mintAuthProviderId<"organization">();
  const people = {
    /** Owns every thread here. */
    owner: mintAuthProviderId<"user">(),
    /** On the thread's matter; the colleague threads are shared with. */
    colleague: mintAuthProviderId<"user">(),
    /** In the organization; on the matter only when a test adds them. */
    bystander: mintAuthProviderId<"user">(),
    /** A member of another organization only. */
    outsider: mintAuthProviderId<"user">(),
    /** On the thread's matter; a second colleague for the co-working tests. */
    reader: mintAuthProviderId<"user">(),
  };
  const names = {
    owner: "Olga Dvořáková",
    colleague: "Petr Kalina",
    bystander: "Radek Šindelář",
    outsider: "Eva Hornová",
    reader: "Tomáš Vrba",
  } as const satisfies Record<keyof typeof people, string>;
  const keys = [
    "owner",
    "colleague",
    "bystander",
    "outsider",
    "reader",
  ] as const;
  const matter = createSafeId<"workspace">();
  const otherMatter = createSafeId<"workspace">();
  // One transaction: a seed that fails part way leaves nothing behind for
  // the cleanup that only a committed fixture reaches.
  await db.transaction(async (tx) => {
    await tx.insert(organization).values([
      {
        id: organizationId,
        name: "Dvořáková Kalina advokáti",
        slug: organizationId,
        createdAt,
      },
      {
        id: otherOrganizationId,
        name: "Hornová a partneři",
        slug: otherOrganizationId,
        createdAt,
      },
    ]);
    await tx.insert(organizationAccessStates).values(
      [organizationId, otherOrganizationId].map((id) => ({
        organizationId: id,
        state: ORGANIZATION_ACCESS_STATE.selfManagedKeys,
      })),
    );
    await tx.insert(user).values(
      keys.map((key) => ({
        id: people[key],
        name: names[key],
        email: `${people[key]}@kancelar-dvorakova.example`,
      })),
    );
    await tx.insert(member).values([
      ...[people.owner, people.colleague, people.bystander, people.reader].map(
        (userId) => ({
          id: mintAuthProviderIdValue(),
          organizationId,
          userId,
          role: "member",
          createdAt,
        }),
      ),
      {
        id: mintAuthProviderIdValue(),
        organizationId: otherOrganizationId,
        userId: people.outsider,
        role: "member",
        createdAt,
      },
    ]);
    // Matters reached only by assignment: no client and no visibility, so
    // organization members without an assignment do not reach them.
    await tx.insert(workspaces).values([
      {
        id: matter,
        organizationId,
        name: "Novák v. Stavby Brno",
        reference: `SP-${matter}`,
      },
      {
        id: otherMatter,
        organizationId,
        name: "Kupní smlouva Holešovice",
        reference: `KS-${otherMatter}`,
      },
    ]);
    await tx.insert(workspaceMembers).values([
      { workspaceId: matter, userId: people.owner },
      { workspaceId: matter, userId: people.colleague },
      { workspaceId: matter, userId: people.reader },
      { workspaceId: otherMatter, userId: people.owner },
    ]);
  });
  return {
    db,
    organizationId,
    otherOrganizationId,
    people,
    matter,
    otherMatter,
  };
};

type Fixture = Awaited<ReturnType<typeof seedFixture>>;
type Person = keyof Fixture["people"];

const withFixture = async (run: (fixture: Fixture) => Promise<void>) => {
  if (!databaseUrl) {
    panic("DATABASE_URL required for chat thread share tests");
  }
  await withGatedTestClients(databaseUrl, async ({ openClient }) => {
    // A handler may check a matter's access (`getWorkspaceAccess`, which
    // reads it here through this client) inside its own transaction, as the
    // server does on a connection of its own, so the client holds two.
    const { db } = openClient({ max: 2 });
    const fixture = await seedFixture(db);
    try {
      await run(fixture);
    } finally {
      await db
        .delete(legalHolds)
        .where(eq(legalHolds.organizationId, fixture.organizationId));
      // A chat with files is not deleted.
      await db
        .delete(userFiles)
        .where(inArray(userFiles.userId, Object.values(fixture.people)));
      await db
        .delete(chatThreads)
        .where(eq(chatThreads.organizationId, fixture.organizationId));
      await db
        .delete(workspaces)
        .where(inArray(workspaces.id, [fixture.matter, fixture.otherMatter]));
      await deleteOrganizationsForTest(db, [
        fixture.organizationId,
        fixture.otherOrganizationId,
      ]);
      await db
        .delete(user)
        .where(inArray(user.id, Object.values(fixture.people)));
    }
  });
};

type ThreadSeed = {
  workspaceId: SafeId<"workspace"> | null;
  dataWorkspaceIds: SafeId<"workspace">[];
  title: string;
};

/** A thread of the owner with a question, an answer and one earlier answer. */
const seedThread = async (fixture: Fixture, seed: ThreadSeed) => {
  const threadId = createSafeId<"chatThread">();
  const questionId = createSafeId<"chatMessage">();
  const answerId = createSafeId<"chatMessage">();
  await fixture.db.insert(chatThreads).values({
    id: threadId,
    organizationId: fixture.organizationId,
    userId: fixture.people.owner,
    workspaceId: seed.workspaceId,
    dataWorkspaceIds: seed.dataWorkspaceIds,
    title: seed.title,
  });
  const text = (content: string) =>
    toPersistedChatMessageContentV3({ data: [{ type: "text", content }] });
  await fixture.db.insert(chatMessages).values([
    {
      id: questionId,
      threadId,
      workspaceId: seed.workspaceId,
      userId: fixture.people.owner,
      role: "user",
      content: text("Jaká je promlčecí lhůta u vady díla?"),
      createdAt,
    },
    {
      id: answerId,
      threadId,
      workspaceId: seed.workspaceId,
      userId: fixture.people.owner,
      role: "assistant",
      content: text("Dva roky od předání díla, § 629 občanského zákoníku."),
      revision: 1,
      createdAt: answeredAt,
    },
  ]);
  // Row security is forced on revisions, so the owner writes their own.
  const revised = await safeDbOf(
    fixture,
    "owner",
  )(
    async (tx) =>
      await tx.insert(chatMessageRevisions).values({
        id: createSafeId<"chatMessageRevision">(),
        messageId: answerId,
        threadId,
        workspaceId: seed.workspaceId,
        revision: 0,
        content: text("Dva roky od předání díla."),
        edit: { type: "format", format: "bold", start: 0, end: 4 },
        createdBy: fixture.people.owner,
      }),
  );
  if (Result.isError(revised)) {
    panic("The owner could not record the earlier answer");
  }
  await fixture.db.insert(chatTurns).values({
    id: createSafeId<"chatTurn">(),
    organizationId: fixture.organizationId,
    userId: fixture.people.owner,
    workspaceId: seed.workspaceId,
    threadId,
    userMessageId: questionId,
    timingMessageId: answerId,
    assistantMessageId: answerId,
    status: "completed",
    activeDurationMs: 4000,
    settledAt: answeredAt,
    createdAt,
  });
  await fixture.db.insert(chatToolGrants).values({
    organizationId: fixture.organizationId,
    userId: fixture.people.owner,
    scope: "conversation",
    chatThreadId: threadId,
    toolName: "web_search",
  });
  return { threadId, answerId, ...seed };
};

type Thread = Awaited<ReturnType<typeof seedThread>>;

const listedShares = async (fixture: Fixture, thread: Thread) =>
  await listChatThreadShares.handler(
    asTestRaw<Parameters<typeof listChatThreadShares.handler>[0]>(
      contextOf(fixture, "owner", "/v1/chat/threads/:threadId/shares", {
        params: { threadId: thread.threadId },
      }),
    ),
  );

const matterThread = async (fixture: Fixture) =>
  await seedThread(fixture, {
    workspaceId: fixture.matter,
    dataWorkspaceIds: [fixture.matter],
    title: "Vady díla: promlčení",
  });

const safeDbOf = (fixture: Fixture, person: Person) =>
  createMembershipSafeDb(markRlsDatabase(fixture.db), {
    organizationId: fixture.organizationId,
    serverValidatedWorkspaceIds: [],
    userId: fixture.people[person],
  });

const contextOf = (
  fixture: Fixture,
  person: Person,
  route: ApiRoutePath,
  input: Record<string, unknown>,
) => ({
  ...input,
  getWorkspaceAccess: async (id: SafeId<"workspace">) =>
    (
      await memberReachableMatterIds(fixture.db, {
        organizationId: fixture.organizationId,
        userId: fixture.people[person],
        workspaceIds: [id],
      })
    ).has(id)
      ? { id, status: "active" as const }
      : null,
  memberRole: sessionMemberRole("member"),
  getOrgAISettings: createTestOrgAISettingsGetter(),
  recordAuditEvent: createAuditRecorder({
    organizationId: fixture.organizationId,
    userId: fixture.people[person],
    workspaceId: null,
    request: new Request(`https://api.stella.test${route}`),
    server: null,
  }),
  request: new Request(`https://api.stella.test${route}`),
  route,
  safeDb: safeDbOf(fixture, person),
  session: { activeOrganizationId: fixture.organizationId },
  user: { id: fixture.people[person] },
});

const readThread = async (fixture: Fixture, person: Person, thread: Thread) =>
  await getMessages.handler(
    asTestRaw<Parameters<typeof getMessages.handler>[0]>(
      contextOf(fixture, person, "/v1/chat/threads/:threadId/messages", {
        params: { threadId: thread.threadId },
        query:
          thread.workspaceId === null
            ? {}
            : { workspaceId: thread.workspaceId },
      }),
    ),
  );

/** What the person's own row-scoped transaction sees of the thread. */
const visibleRows = async (
  fixture: Fixture,
  person: Person,
  thread: Thread,
) => {
  const read = await safeDbOf(
    fixture,
    person,
  )(async (tx) => ({
    threads: await tx
      .select({ id: chatThreads.id })
      .from(chatThreads)
      .where(eq(chatThreads.id, thread.threadId)),
    messages: await tx
      .select({ id: chatMessages.id })
      .from(chatMessages)
      .where(eq(chatMessages.threadId, thread.threadId)),
    revisions: await tx
      .select({ id: chatMessageRevisions.id })
      .from(chatMessageRevisions)
      .where(eq(chatMessageRevisions.threadId, thread.threadId)),
    turns: await tx
      .select({ id: chatTurns.id })
      .from(chatTurns)
      .where(eq(chatTurns.threadId, thread.threadId)),
    toolGrants: await tx
      .select({ id: chatToolGrants.id })
      .from(chatToolGrants)
      .where(eq(chatToolGrants.chatThreadId, thread.threadId)),
  }));
  return Result.isError(read)
    ? panic("The visibility probe failed")
    : read.value;
};

const share = async (
  fixture: Fixture,
  thread: Thread,
  invitee: Person,
  role: ChatThreadParticipantRole,
  by: Person = "owner",
) =>
  await shareChatThread.handler(
    asTestRaw<Parameters<typeof shareChatThread.handler>[0]>(
      contextOf(fixture, by, "/v1/chat/threads/:threadId/shares", {
        params: { threadId: thread.threadId },
        body: { userId: fixture.people[invitee], role },
      }),
    ),
  );

const shareWithMatter = async (
  fixture: Fixture,
  thread: Thread,
  role: ChatThreadParticipantRole,
  by: Person = "owner",
) =>
  await setChatThreadMatterShare.handler(
    asTestRaw<Parameters<typeof setChatThreadMatterShare.handler>[0]>(
      contextOf(fixture, by, "/v1/chat/threads/:threadId/shares/matter", {
        params: { threadId: thread.threadId },
        body: { role },
      }),
    ),
  );

const assign = async (
  fixture: Fixture,
  person: Person,
  workspaceId: SafeId<"workspace">,
) =>
  await fixture.db
    .insert(workspaceMembers)
    .values({ workspaceId, userId: fixture.people[person] });

const unassign = async (
  fixture: Fixture,
  person: Person,
  workspaceId: SafeId<"workspace">,
) =>
  await fixture.db
    .delete(workspaceMembers)
    .where(
      and(
        eq(workspaceMembers.workspaceId, workspaceId),
        eq(workspaceMembers.userId, fixture.people[person]),
      ),
    );

const sharesOf = async (fixture: Fixture, thread: Thread) =>
  await fixture.db
    .select({
      targetKind: chatThreadShares.targetKind,
      userId: chatThreadShares.userId,
      role: chatThreadShares.role,
    })
    .from(chatThreadShares)
    .where(eq(chatThreadShares.threadId, thread.threadId));

const refusal = (status: number, code: string) => ({
  code: status,
  response: expect.objectContaining({ code }),
});

const changeRole = async (
  fixture: Fixture,
  thread: Thread,
  participant: Person,
  role: ChatThreadParticipantRole,
) =>
  await changeChatThreadParticipantRole.handler(
    asTestRaw<Parameters<typeof changeChatThreadParticipantRole.handler>[0]>(
      contextOf(
        fixture,
        "owner",
        "/v1/chat/threads/:threadId/shares/members/:userId",
        {
          params: {
            threadId: thread.threadId,
            userId: fixture.people[participant],
          },
          body: { role },
        },
      ),
    ),
  );

/** A message `person` writes into the thread under the author `as`. */
const writeMessage = async (
  fixture: Fixture,
  thread: Thread,
  person: Person,
  as: Person = person,
) =>
  await safeDbOf(
    fixture,
    person,
  )(
    async (tx) =>
      await tx
        .insert(chatMessages)
        .values({
          id: createSafeId<"chatMessage">(),
          threadId: thread.threadId,
          workspaceId: thread.workspaceId,
          userId: fixture.people[as],
          role: "user",
          content: toPersistedChatMessageContentV3({
            data: [{ type: "text", content: "A co doručení výzvy?" }],
          }),
        })
        .returning({ userId: chatMessages.userId }),
  );

/** A message `person` queues in the thread under their own name. */
const queueMessage = async (fixture: Fixture, thread: Thread, person: Person) =>
  await safeDbOf(
    fixture,
    person,
  )(
    async (tx) =>
      await tx
        .insert(chatQueuedMessages)
        .values({
          id: createSafeId<"chatMessage">(),
          organizationId: fixture.organizationId,
          workspaceId: thread.workspaceId,
          userId: fixture.people[person],
          threadId: thread.threadId,
          position: 1,
          request: {},
        })
        .returning({ id: chatQueuedMessages.id }),
  );

const queuedSenders = async (fixture: Fixture, thread: Thread) =>
  (
    await fixture.db
      .select({ userId: chatQueuedMessages.userId })
      .from(chatQueuedMessages)
      .where(eq(chatQueuedMessages.threadId, thread.threadId))
  ).map(({ userId }) => userId);

/** `person` widens the thread's embedded data by `workspaceId`. */
const widenScope = async (
  fixture: Fixture,
  thread: Thread,
  person: Person,
  workspaceId: SafeId<"workspace">,
) =>
  await safeDbOf(
    fixture,
    person,
  )(
    async (tx) =>
      await tx
        .update(chatThreads)
        .set({ dataWorkspaceIds: [...thread.dataWorkspaceIds, workspaceId] })
        .where(eq(chatThreads.id, thread.threadId))
        .returning({ id: chatThreads.id }),
  );

const LOCAL_TARGET = {
  kind: "local",
  harness: "codex",
  model: "gpt-5-codex",
  approvals: "ask",
  reasoningEffort: null,
} as const;

/** Every message and cause a failed write carries, for naming its constraint. */
const failureText = (result: Result<unknown, unknown>): string => {
  if (!Result.isError(result)) {
    return "";
  }
  const texts: string[] = [];
  let current: unknown = result.error;
  while (current instanceof Error) {
    texts.push(current.message, JSON.stringify(current));
    current = current.cause;
  }
  return texts.join("\n");
};

const coworkTests = () => {
  test("a co-worker writes messages and queued messages as themself; a view reader and a forged author cannot", async () => {
    await withFixture(async (fixture) => {
      const thread = await matterThread(fixture);
      await assign(fixture, "bystander", fixture.matter);
      expect(await share(fixture, thread, "colleague", "cowork")).toMatchObject(
        { role: "cowork" },
      );
      expect(await share(fixture, thread, "bystander", "view")).toMatchObject({
        role: "view",
      });
      expect(await readThread(fixture, "colleague", thread)).toMatchObject({
        access: { type: "participant", role: "cowork" },
      });

      const written = await writeMessage(fixture, thread, "colleague");
      expect(Result.isOk(written) ? written.value : written).toEqual([
        { userId: fixture.people.colleague },
      ]);
      expect(
        Result.isError(await writeMessage(fixture, thread, "bystander")),
      ).toBe(true);
      // Only the server names the author: a co-worker cannot write as the owner.
      expect(
        Result.isError(
          await writeMessage(fixture, thread, "colleague", "owner"),
        ),
      ).toBe(true);

      expect(
        Result.isOk(await queueMessage(fixture, thread, "colleague")),
      ).toBe(true);
      expect(
        Result.isError(await queueMessage(fixture, thread, "bystander")),
      ).toBe(true);
      expect(await queuedSenders(fixture, thread)).toEqual([
        fixture.people.colleague,
      ]);
    });
  });

  test("a co-worker cannot rename or delete the thread or manage its shares, but may move its turn state", async () => {
    await withFixture(async (fixture) => {
      const thread = await matterThread(fixture);
      await assign(fixture, "bystander", fixture.matter);
      await share(fixture, thread, "colleague", "cowork");
      const colleague = safeDbOf(fixture, "colleague");

      const renamed = await colleague(
        async (tx) =>
          await tx
            .update(chatThreads)
            .set({ title: "Přejmenováno" })
            .where(eq(chatThreads.id, thread.threadId)),
      );
      expect(failureText(renamed)).toContain(
        "chat_threads_participant_update_guard",
      );
      const touched = await colleague(
        async (tx) =>
          await tx
            .update(chatThreads)
            .set({ updatedAt: answeredAt })
            .where(eq(chatThreads.id, thread.threadId))
            .returning({ id: chatThreads.id }),
      );
      expect(Result.isOk(touched) ? touched.value : touched).toEqual([
        { id: thread.threadId },
      ]);
      const deleted = await colleague(
        async (tx) =>
          await tx
            .delete(chatThreads)
            .where(eq(chatThreads.id, thread.threadId))
            .returning({ id: chatThreads.id }),
      );
      expect(Result.isOk(deleted) ? deleted.value : deleted).toEqual([]);

      expect(
        await share(fixture, thread, "bystander", "view", "colleague"),
      ).toMatchObject(refusal(403, CHAT_THREAD_SHARE_REFUSAL_CODE.ownerOnly));
      expect(
        await shareWithMatter(fixture, thread, "cowork", "colleague"),
      ).toMatchObject(refusal(403, CHAT_THREAD_SHARE_REFUSAL_CODE.ownerOnly));
      const [stored] = await fixture.db
        .select({ title: chatThreads.title })
        .from(chatThreads)
        .where(eq(chatThreads.id, thread.threadId));
      expect(stored?.title).toBe(thread.title);
    });
  });

  test("a shared thread draws only on matters everyone it is shared with can open, and again once the person who cannot is removed", async () => {
    await withFixture(async (fixture) => {
      const thread = await matterThread(fixture);
      // The owner can open the other matter; the colleague cannot.
      await share(fixture, thread, "colleague", "cowork");
      expect(
        failureText(
          await widenScope(fixture, thread, "owner", fixture.otherMatter),
        ),
      ).toContain("chat_threads_shared_scope_lock");

      await removeChatThreadParticipant.handler(
        asTestRaw<Parameters<typeof removeChatThreadParticipant.handler>[0]>(
          contextOf(
            fixture,
            "owner",
            "/v1/chat/threads/:threadId/shares/members/:userId",
            {
              params: {
                threadId: thread.threadId,
                userId: fixture.people.colleague,
              },
            },
          ),
        ),
      );
      const widened = await widenScope(
        fixture,
        thread,
        "owner",
        fixture.otherMatter,
      );
      expect(Result.isOk(widened) ? widened.value : widened).toEqual([
        { id: thread.threadId },
      ]);
    });
  });

  test("a thread that runs on a computer is shared to view only, and a co-worked thread cannot move to a computer", async () => {
    await withFixture(async (fixture) => {
      const local = await matterThread(fixture);
      await fixture.db
        .update(chatThreads)
        .set({ chatLocalRunTarget: LOCAL_TARGET })
        .where(eq(chatThreads.id, local.threadId));
      expect(await share(fixture, local, "colleague", "cowork")).toMatchObject(
        refusal(
          409,
          CHAT_THREAD_SHARE_REFUSAL_CODE.coworkUnavailableForLocalRun,
        ),
      );
      expect(await share(fixture, local, "colleague", "view")).toMatchObject({
        role: "view",
      });

      const cloud = await matterThread(fixture);
      await share(fixture, cloud, "colleague", "cowork");
      const moved = await safeDbOf(
        fixture,
        "owner",
      )(
        async (tx) =>
          await tx
            .update(chatThreads)
            .set({ chatLocalRunTarget: LOCAL_TARGET })
            .where(eq(chatThreads.id, cloud.threadId)),
      );
      expect(failureText(moved)).toContain("chat_threads_cowork_runs_in_cloud");
    });
  });

  test("the stronger of a named and a matter share applies, and taking co-working away removes the person's queued messages", async () => {
    await withFixture(async (fixture) => {
      const thread = await matterThread(fixture);
      await share(fixture, thread, "colleague", "view");
      await shareWithMatter(fixture, thread, "cowork");
      expect(await readThread(fixture, "colleague", thread)).toMatchObject({
        access: { type: "participant", role: "cowork", via: "member" },
      });
      await shareWithMatter(fixture, thread, "view");
      expect(await readThread(fixture, "colleague", thread)).toMatchObject({
        access: { type: "participant", role: "view" },
      });

      expect(await changeRole(fixture, thread, "colleague", "cowork")).toEqual({
        userId: fixture.people.colleague,
        role: "cowork",
      });
      expect(
        Result.isOk(await queueMessage(fixture, thread, "colleague")),
      ).toBe(true);
      expect(await changeRole(fixture, thread, "colleague", "view")).toEqual({
        userId: fixture.people.colleague,
        role: "view",
      });
      expect(await queuedSenders(fixture, thread)).toEqual([]);

      const entries = await fixture.db
        .select({ changes: auditLogs.changes, metadata: auditLogs.metadata })
        .from(auditLogs)
        .where(
          and(
            eq(auditLogs.organizationId, fixture.organizationId),
            eq(auditLogs.resourceId, thread.threadId),
          ),
        )
        .orderBy(auditLogs.createdAt);
      expect(
        entries
          .filter(({ metadata }) => metadata?.["shareEvent"] === "role_changed")
          .map(({ changes, metadata }) => ({
            role: changes?.["participantRole"],
            ended: metadata?.["endedQueuedMessageIds"] ?? [],
          })),
      ).toEqual([
        { role: { old: "cowork", new: "view" }, ended: [] },
        { role: { old: "view", new: "cowork" }, ended: [] },
        { role: { old: "cowork", new: "view" }, ended: [expect.any(String)] },
      ]);
    });
  });
};

type AnyHandler = { handler: (context: never) => Promise<unknown> };

/** One route's handler, called as `person` the way the router calls it. */
const callAs = async (
  fixture: Fixture,
  person: Person,
  route: ApiRoutePath,
  { handler }: AnyHandler,
  input: Record<string, unknown>,
) => await handler(asTestRaw<never>(contextOf(fixture, person, route, input)));

const QUEUE_ROUTE = "/v1/chat/threads/:threadId/queue" as const;
const QUEUED_ROUTE = "/v1/chat/threads/:threadId/queue/:messageId" as const;
const HOLD_ROUTE = "/v1/chat/threads/:threadId/queue/hold" as const;
const REWRITE_ROUTE =
  "/v1/chat/threads/:threadId/messages/:messageId/rewrites/:rewriteId" as const;

const queuedSend = (text: string) => ({
  sendMode: CHAT_SEND_MODE.rawOverride,
  message: {
    id: createSafeId<"chatMessage">(),
    role: "user" as const,
    parts: [{ type: "text" as const, content: text }],
  },
});

/** `person` queues a message through the queue route; its id. */
const enqueueAs = async (
  fixture: Fixture,
  thread: Thread,
  person: Person,
  text: string,
) => {
  const send = queuedSend(text);
  const answer = await callAs(
    fixture,
    person,
    QUEUE_ROUTE,
    enqueueChatMessage,
    {
      params: { threadId: thread.threadId },
      body: { send },
    },
  );
  return { answer, id: send.message.id };
};

/** A thread shared to co-work with the colleague (A) and the bystander (B), and to view with the reader. */
const coworkedThread = async (fixture: Fixture) => {
  const thread = await matterThread(fixture);
  await assign(fixture, "bystander", fixture.matter);
  await share(fixture, thread, "colleague", "cowork");
  await share(fixture, thread, "bystander", "cowork");
  await share(fixture, thread, "reader", "view");
  return thread;
};

/** The thread's turn, made the colleague's and left waiting on their approval. */
const awaitingColleagueTurn = async (fixture: Fixture, thread: Thread) => {
  const [turn] = await fixture.db
    .update(chatTurns)
    .set({
      userId: fixture.people.colleague,
      status: "awaiting-user",
      settledAt: null,
      interactionType: "approval",
      interactionToolCallId: "call-delete-1",
    })
    .where(eq(chatTurns.threadId, thread.threadId))
    .returning({ id: chatTurns.id });
  await fixture.db
    .update(chatMessages)
    .set({ userId: fixture.people.colleague })
    .where(eq(chatMessages.threadId, thread.threadId));
  return turn?.id ?? panic("The fixture thread has no turn");
};

const forkThread = createForkThread({
  flushSearchRepairs: async () => ({ failed: 0, repaired: 0 }),
});

/** What `person`'s next send into the thread may draw on, as the send reads it. */
const contextModeOf = async (
  fixture: Fixture,
  person: Person,
  threadId: SafeId<"chatThread">,
  workspaceId: SafeId<"workspace"> | null,
) => {
  const state = await readThreadValidationState({
    messageId: createSafeId<"chatMessage">(),
    organizationId: fixture.organizationId,
    safeDb: safeDbOf(fixture, person),
    threadId,
    userId: fixture.people[person],
    workspaceId,
  });
  return Result.isOk(state)
    ? state.value.writeAccess.contextMode
    : panic("The send could not read the thread", state.error);
};

/** Every personal input the turn would read in that mode. */
const personalInputsReadIn = (mode: "private" | "shared") =>
  Object.keys(PERSONAL_CONTEXT_INPUTS)
    .filter((input): input is PersonalContextInput =>
      Object.hasOwn(PERSONAL_CONTEXT_INPUTS, input),
    )
    .filter((input) => personalContextAllowed(mode, input));

const contextModeTests = () => {
  test("sharing a private thread turns its owner's personal context off from the next send; a private copy turns it on again", async () => {
    await withFixture(async (fixture) => {
      const thread = await matterThread(fixture);
      const owners = async () =>
        await contextModeOf(
          fixture,
          "owner",
          thread.threadId,
          thread.workspaceId,
        );
      expect(await owners()).toBe("private");
      // Every personal input reads in a private thread.
      expect(personalInputsReadIn("private").length).toBe(
        Object.keys(PERSONAL_CONTEXT_INPUTS).length,
      );

      await share(fixture, thread, "colleague", "view");
      expect(await owners()).toBe("shared");
      expect(personalInputsReadIn("shared")).not.toContain("personalMemory");
      expect(personalInputsReadIn("shared")).not.toContain("secrets");
      expect(personalInputsReadIn("shared")).not.toContain("browser");

      const newThreadId = createSafeId<"chatThread">();
      expect(
        await forkThread.handler(
          asTestRaw<Parameters<typeof forkThread.handler>[0]>(
            contextOf(fixture, "colleague", "/v1/chat/threads/:threadId/fork", {
              params: { threadId: thread.threadId },
              query: { workspaceId: thread.workspaceId },
              body: { newThreadId },
            }),
          ),
        ),
      ).toMatchObject({ threadId: newThreadId });
      expect(
        await contextModeOf(
          fixture,
          "colleague",
          newThreadId,
          thread.workspaceId,
        ),
      ).toBe("private");
      // The shared source stays shared for its owner.
      expect(await owners()).toBe("shared");
    });
  });
};

const turnActionsTests = () => {
  test("only a queued message's sender edits it; the sender or the owner removes it; a second co-worker and a view reader can do neither", async () => {
    await withFixture(async (fixture) => {
      const thread = await coworkedThread(fixture);
      const mine = await enqueueAs(fixture, thread, "colleague", "Smlouva A");
      expect(mine.answer).toMatchObject({ item: { revision: 0 } });
      const edit = async (person: Person, id: SafeId<"chatMessage">) =>
        await callAs(fixture, person, QUEUED_ROUTE, replaceQueuedChatMessage, {
          params: { threadId: thread.threadId, messageId: id },
          body: {
            revision: 0,
            send: {
              ...queuedSend("Upraveno"),
              message: { ...queuedSend("Upraveno").message, id },
            },
          },
        });
      const remove = async (person: Person, id: SafeId<"chatMessage">) =>
        await callAs(fixture, person, QUEUED_ROUTE, cancelQueuedChatMessage, {
          params: { threadId: thread.threadId, messageId: id },
          query: { files: "keep", revision: 0 },
        });

      expect(await edit("bystander", mine.id)).toMatchObject(
        refusal(403, CHAT_THREAD_SHARE_REFUSAL_CODE.notQueuedMessageSender),
      );
      expect(await remove("bystander", mine.id)).toMatchObject(
        refusal(403, CHAT_THREAD_SHARE_REFUSAL_CODE.notQueuedMessageSender),
      );
      expect(await edit("reader", mine.id)).toMatchObject({ code: 404 });
      expect(await remove("reader", mine.id)).toMatchObject({ code: 404 });
      expect(
        await enqueueAs(fixture, thread, "reader", "Čtenář"),
      ).toMatchObject({ answer: { code: 404 } });
      expect(await edit("owner", mine.id)).toMatchObject(
        refusal(403, CHAT_THREAD_SHARE_REFUSAL_CODE.notQueuedMessageSender),
      );
      expect(await queuedSenders(fixture, thread)).toEqual([
        fixture.people.colleague,
      ]);

      expect(await edit("colleague", mine.id)).toMatchObject({
        item: { revision: 1 },
      });
      const second = await enqueueAs(fixture, thread, "colleague", "Druhá");
      expect(
        await callAs(
          fixture,
          "colleague",
          QUEUED_ROUTE,
          cancelQueuedChatMessage,
          {
            params: { threadId: thread.threadId, messageId: mine.id },
            query: { files: "keep", revision: 1 },
          },
        ),
      ).toMatchObject({ message: expect.anything() });
      expect(await remove("owner", second.id)).toMatchObject({
        message: expect.anything(),
      });
      expect(await queuedSenders(fixture, thread)).toEqual([]);
    });
  });

  test("the waiting-message cap is each sender's own: a second co-worker still queues once the first is at it", async () => {
    await withFixture(async (fixture) => {
      const thread = await coworkedThread(fixture);
      for (let index = 0; index < CHAT_QUEUE_PER_SENDER_LIMIT; index += 1) {
        // db-await-in-loop: each enqueue takes the thread lock in turn, as a member's sends do
        expect(
          (await enqueueAs(fixture, thread, "colleague", `Zpráva ${index}`))
            .answer,
        ).toMatchObject({ item: expect.anything() });
      }
      expect(
        (await enqueueAs(fixture, thread, "colleague", "Jedenáctá")).answer,
      ).toMatchObject(refusal(409, CHAT_QUEUE_ERROR_CODE.senderFull));
      expect(
        (await enqueueAs(fixture, thread, "bystander", "Moje první")).answer,
      ).toMatchObject({ item: expect.anything() });
      expect((await queuedSenders(fixture, thread)).toSorted()).toEqual(
        [
          ...Array.from(
            { length: CHAT_QUEUE_PER_SENDER_LIMIT },
            () => fixture.people.colleague,
          ),
          fixture.people.bystander,
        ].toSorted(),
      );
    });
  });

  test("a second co-worker cannot steer or answer the first's turn but can stop it, as the record names; the queue then goes on", async () => {
    await withFixture(async (fixture) => {
      const thread = await coworkedThread(fixture);
      const turnId = await awaitingColleagueTurn(fixture, thread);
      const next = await enqueueAs(fixture, thread, "colleague", "Pokračuj");
      const TURN_ROUTE = {
        steer: "/v1/chat/threads/:threadId/turns/:turnId/steer",
        cancel: "/v1/chat/threads/:threadId/turns/:turnId/cancel",
      } as const satisfies Record<string, ApiRoutePath>;
      const steerAs = async (person: Person) =>
        await callAs(fixture, person, TURN_ROUTE.steer, steerTurn, {
          params: { threadId: thread.threadId, turnId },
          body: {
            inputId: createSafeId<"chatMessage">(),
            text: "Zastav se",
            source: { type: "composer" },
          },
        });
      const answerAs = async (person: Person) =>
        await callAs(
          fixture,
          person,
          "/v1/chat/threads/:threadId/turns/:turnId/requests/:requestId/answer",
          answerTurnRequest,
          {
            params: {
              threadId: thread.threadId,
              turnId,
              requestId: "call-delete-1",
            },
            body: { answer: { type: "approval", approved: true } },
          },
        );
      // The turn's sender passes the turn read both actions share
      // (`readChatTurnView`): their steer reaches the turn, which waits, so
      // is not running.
      expect(await steerAs("colleague")).toEqual({
        steer: { type: "refused", reason: "turn_not_running" },
      });
      for (const person of ["bystander", "reader"] as const) {
        // db-await-in-loop: two callers, each refused on its own
        expect(await steerAs(person)).toMatchObject({
          code: 404,
          response: expect.objectContaining({ message: "Chat turn not found" }),
        });
        expect(await answerAs(person)).toMatchObject({
          code: 404,
          response: expect.objectContaining({ message: "Chat turn not found" }),
        });
      }
      expect(
        await callAs(fixture, "reader", TURN_ROUTE.cancel, cancelTurn, {
          params: { threadId: thread.threadId, turnId },
        }),
      ).toMatchObject({ code: 404 });

      expect(
        await callAs(fixture, "bystander", TURN_ROUTE.cancel, cancelTurn, {
          params: { threadId: thread.threadId, turnId },
        }),
      ).toMatchObject({ turn: { status: "cancelled" } });
      const stops = await fixture.db
        .select({ userId: auditLogs.userId, metadata: auditLogs.metadata })
        .from(auditLogs)
        .where(
          and(
            eq(auditLogs.organizationId, fixture.organizationId),
            eq(auditLogs.resourceId, thread.threadId),
          ),
        );
      expect(
        stops.filter(({ metadata }) => metadata?.["turnStop"] !== undefined),
      ).toEqual([
        {
          userId: fixture.people.bystander,
          metadata: expect.objectContaining({
            turnStop: { turnId, senderUserId: fixture.people.colleague },
          }),
        },
      ]);
      const gate = await safeDbOf(
        fixture,
        "colleague",
      )(
        async (tx) =>
          await readChatQueueGateOnTx({ threadId: thread.threadId, tx }),
      );
      expect(Result.isOk(gate) ? gate.value : gate).toMatchObject({
        type: "due",
        head: { id: next.id },
      });
    });
  });

  test("a co-worker leaving after losing a pinned matter takes their queued messages with them", async () => {
    await withFixture(async (fixture) => {
      const thread = await matterThread(fixture);
      await assign(fixture, "colleague", fixture.otherMatter);
      await fixture.db
        .update(chatThreads)
        .set({ contextMatterIds: [fixture.otherMatter] })
        .where(eq(chatThreads.id, thread.threadId));
      await share(fixture, thread, "colleague", "cowork");
      expect(
        (await enqueueAs(fixture, thread, "colleague", "Než odejdu")).answer,
      ).toMatchObject({ item: expect.anything() });
      await unassign(fixture, "colleague", fixture.otherMatter);
      // They can no longer read the thread, so their own connection could
      // not remove the row.
      expect((await visibleRows(fixture, "colleague", thread)).threads).toEqual(
        [],
      );

      expect(
        await leaveChatThread.handler(
          asTestRaw<Parameters<typeof leaveChatThread.handler>[0]>(
            contextOf(
              fixture,
              "colleague",
              "/v1/chat/threads/:threadId/shares/me",
              {
                params: { threadId: thread.threadId },
              },
            ),
          ),
        ),
      ).toEqual({ left: true });
      expect(await queuedSenders(fixture, thread)).toEqual([]);
    });
  });

  test("a pause or resume by one co-worker reaches everyone who reads the queue, a matter co-worker too, and no view reader", async () => {
    await withFixture(async (fixture) => {
      const thread = await coworkedThread(fixture);
      expect(
        (await enqueueAs(fixture, thread, "colleague", "Počkej na mě")).answer,
      ).toMatchObject({ item: expect.anything() });
      const told: string[] = [];
      spyOn(sseModule, "broadcastToUser").mockImplementation(
        (userId, _organizationId, event) => {
          if (event.type === REALTIME_EVENT_TYPE.CHAT_QUEUE_CHANGED) {
            told.push(userId);
          }
        },
      );
      try {
        const hold = async (person: Person, method: "pause" | "resume") =>
          await callAs(
            fixture,
            person,
            HOLD_ROUTE,
            method === "pause" ? pauseChatQueue : resumeChatQueue,
            { params: { threadId: thread.threadId } },
          );
        const holdSeenBy = async (person: Person) =>
          await callAs(fixture, person, QUEUE_ROUTE, readChatQueue, {
            params: { threadId: thread.threadId },
          });
        const { owner, colleague, bystander, reader } = fixture.people;

        expect(await hold("bystander", "pause")).toEqual({});
        expect(told.splice(0).toSorted()).toEqual(
          [owner, colleague, bystander].toSorted(),
        );
        for (const person of ["owner", "colleague"] as const) {
          // db-await-in-loop: two members read the queue, each on their own connection
          expect(await holdSeenBy(person)).toMatchObject({
            hold: { reason: CHAT_QUEUE_HOLD_REASON.member },
          });
        }
        expect(await holdSeenBy("reader")).toMatchObject({ code: 404 });

        // A matter share to co-work makes the reader, on the matter, a
        // co-worker, and the queue's announcement reaches them too.
        await shareWithMatter(fixture, thread, "cowork");
        expect(await hold("colleague", "resume")).toEqual({});
        expect(told.splice(0).toSorted()).toEqual(
          [owner, colleague, bystander, reader].toSorted(),
        );
        expect(await holdSeenBy("reader")).toMatchObject({ hold: null });

        // The bystander loses the thread's matter: they keep their share but
        // no longer read the queue, and are not told of it.
        await unassign(fixture, "bystander", fixture.matter);
        expect(await hold("colleague", "pause")).toEqual({});
        expect(told.splice(0).toSorted()).toEqual(
          [owner, colleague, reader].toSorted(),
        );
      } finally {
        mock.restore();
      }
    });
  });
};

/** The thread's turn, made the colleague's and left unsettled: running on a live lease, or waiting on their approval. */
const unsettledColleagueTurn = async (
  fixture: Fixture,
  thread: Thread,
  kind: "running" | "awaiting-user",
) => {
  if (kind === "awaiting-user") {
    return await awaitingColleagueTurn(fixture, thread);
  }
  const [turn] = await fixture.db
    .update(chatTurns)
    .set({
      userId: fixture.people.colleague,
      status: "running",
      settledAt: null,
      assistantMessageId: null,
      executionId: Bun.randomUUIDv7(),
      // Far past any run of this test: the lease is live.
      leaseExpiresAt: new Date("2100-01-01T00:00:00.000Z"),
    })
    .where(eq(chatTurns.threadId, thread.threadId))
    .returning({ id: chatTurns.id });
  await fixture.db
    .update(chatMessages)
    .set({ userId: fixture.people.colleague })
    .where(eq(chatMessages.threadId, thread.threadId));
  return turn?.id ?? panic("The fixture thread has no turn");
};

/** How the colleague stops co-working, each through its own route. */
const ENDINGS = {
  leaves: async (fixture: Fixture, thread: Thread) =>
    await leaveChatThread.handler(
      asTestRaw<Parameters<typeof leaveChatThread.handler>[0]>(
        contextOf(
          fixture,
          "colleague",
          "/v1/chat/threads/:threadId/shares/me",
          {
            params: { threadId: thread.threadId },
          },
        ),
      ),
    ),
  "is removed": async (fixture: Fixture, thread: Thread) =>
    await removeChatThreadParticipant.handler(
      asTestRaw<Parameters<typeof removeChatThreadParticipant.handler>[0]>(
        contextOf(
          fixture,
          "owner",
          "/v1/chat/threads/:threadId/shares/members/:userId",
          {
            params: {
              threadId: thread.threadId,
              userId: fixture.people.colleague,
            },
          },
        ),
      ),
    ),
  "is downgraded to view": async (fixture: Fixture, thread: Thread) =>
    await changeRole(fixture, thread, "colleague", "view"),
  "loses a pinned matter, then leaves": async (
    fixture: Fixture,
    thread: Thread,
  ) => {
    await unassign(fixture, "colleague", fixture.otherMatter);
    return await ENDINGS.leaves(fixture, thread);
  },
} as const;

const ENDING_NAMES = [
  "leaves",
  "is removed",
  "is downgraded to view",
  "loses a pinned matter, then leaves",
] as const satisfies readonly (keyof typeof ENDINGS)[];

const endingTests = () => {
  test.each(
    (["running", "awaiting-user"] as const).flatMap((kind) =>
      ENDING_NAMES.map((ending) => [ending, kind] as const),
    ),
  )(
    "a co-worker who %s ends their %s turn and queued message, as the record names, and the owner's queue goes on",
    async (ending, kind) => {
      await withFixture(async (fixture) => {
        const thread = await matterThread(fixture);
        // Pinned to a second matter the colleague reaches, so the last
        // ending can take it from them.
        await assign(fixture, "colleague", fixture.otherMatter);
        await fixture.db
          .update(chatThreads)
          .set({ contextMatterIds: [fixture.otherMatter] })
          .where(eq(chatThreads.id, thread.threadId));
        await share(fixture, thread, "colleague", "cowork");
        const turnId = await unsettledColleagueTurn(fixture, thread, kind);
        const theirs = await enqueueAs(fixture, thread, "colleague", "Moje");
        const owners = await enqueueAs(fixture, thread, "owner", "Vlastníkova");
        expect([theirs.answer, owners.answer]).toMatchObject([
          { item: expect.anything() },
          { item: expect.anything() },
        ]);

        expect(await ENDINGS[ending](fixture, thread)).not.toMatchObject({
          code: expect.any(Number),
        });

        expect(await queuedSenders(fixture, thread)).toEqual([
          fixture.people.owner,
        ]);
        const [after] = await fixture.db
          .select({
            status: chatTurns.status,
            cancelRequestedAt: chatTurns.cancelRequestedAt,
          })
          .from(chatTurns)
          .where(eq(chatTurns.id, turnId));
        // A waiting turn settles at once; a running one is asked to stop,
        // and its run settles it.
        expect(after).toMatchObject(
          kind === "awaiting-user"
            ? { status: "cancelled" }
            : { status: "running", cancelRequestedAt: expect.any(Date) },
        );
        const entries = await fixture.db
          .select({ metadata: auditLogs.metadata })
          .from(auditLogs)
          .where(
            and(
              eq(auditLogs.organizationId, fixture.organizationId),
              eq(auditLogs.resourceId, thread.threadId),
            ),
          );
        expect(
          entries
            .map(({ metadata }) => metadata)
            .filter((metadata) => metadata?.["endedTurn"] !== undefined),
        ).toEqual([
          expect.objectContaining({
            endedQueuedMessageIds: [theirs.id],
            endedTurn: {
              type: kind === "awaiting-user" ? "stopped" : "stop-requested",
              turnId,
            },
          }),
        ]);
        if (kind === "awaiting-user") {
          const gate = await safeDbOf(
            fixture,
            "owner",
          )(
            async (tx) =>
              await readChatQueueGateOnTx({ threadId: thread.threadId, tx }),
          );
          expect(Result.isOk(gate) ? gate.value : gate).toMatchObject({
            type: "due",
            head: { id: owners.id },
          });
        }
      });
    },
  );

  test("a co-worker searches the messages of the thread they work in; someone it is not shared with finds none", async () => {
    await withFixture(async (fixture) => {
      const thread = await matterThread(fixture);
      await share(fixture, thread, "colleague", "cowork");
      const [message] = await fixture.db
        .select({ id: chatMessages.id, role: chatMessages.role })
        .from(chatMessages)
        .where(eq(chatMessages.threadId, thread.threadId))
        .limit(1);
      if (message === undefined) {
        panic("The fixture thread has no message");
      }
      await fixture.db.insert(chatMessageSearchDocuments).values({
        messageId: message.id,
        threadId: thread.threadId,
        role: message.role,
        searchableText: "kupní smlouva",
        createdAt,
      });
      const searchable = async (person: Person) => {
        const read = await safeDbOf(
          fixture,
          person,
        )(
          async (tx) =>
            await tx
              .select({ id: chatMessageSearchDocuments.messageId })
              .from(chatMessageSearchDocuments)
              .where(eq(chatMessageSearchDocuments.threadId, thread.threadId)),
        );
        return Result.isOk(read) ? read.value : read;
      };
      expect(await searchable("colleague")).toEqual([{ id: message.id }]);
      expect(await searchable("bystander")).toEqual([]);
    });
  });
};

const revokedCoworkTests = () => {
  test.each(["is removed", "is downgraded to view"] as const)(
    "a co-worker who %s can no longer send or queue, and their queued message is gone",
    async (ending) => {
      await withFixture(async (fixture) => {
        const thread = await matterThread(fixture);
        await share(fixture, thread, "colleague", "cowork");
        const queued = await enqueueAs(fixture, thread, "colleague", "Moje");
        expect(queued.answer).toMatchObject({ item: expect.anything() });
        expect(
          Result.isOk(await writeMessage(fixture, thread, "colleague")),
        ).toBe(true);

        expect(await ENDINGS[ending](fixture, thread)).not.toMatchObject({
          code: expect.any(Number),
        });

        expect(await queuedSenders(fixture, thread)).toEqual([]);
        // The row policies refuse the former co-worker's message and queued message.
        expect(
          Result.isError(await writeMessage(fixture, thread, "colleague")),
        ).toBe(true);
        expect(
          Result.isError(await queueMessage(fixture, thread, "colleague")),
        ).toBe(true);
        // The queue route no longer finds a thread they may write.
        expect(
          await enqueueAs(fixture, thread, "colleague", "Znovu"),
        ).toMatchObject({ answer: { code: 404 } });
        expect(await queuedSenders(fixture, thread)).toEqual([]);
        // A view reader's send is refused by the send's thread read; a
        // removed one no longer reaches the thread at all.
        const send = await readThreadValidationState({
          messageId: createSafeId<"chatMessage">(),
          organizationId: fixture.organizationId,
          safeDb: safeDbOf(fixture, "colleague"),
          threadId: thread.threadId,
          userId: fixture.people.colleague,
          workspaceId: thread.workspaceId,
        });
        if (ending === "is downgraded to view") {
          expect(Result.isError(send) ? send.error : send).toMatchObject({
            status: 403,
            code: CHAT_THREAD_SHARE_REFUSAL_CODE.viewOnly,
          });
        }
        expect(await readThread(fixture, "colleague", thread)).toMatchObject(
          ending === "is removed"
            ? { code: 404 }
            : { access: { type: "participant", role: "view" } },
        );
      });
    },
  );
};

const rewriteTests = () => {
  test("whoever reads the thread sees who rewrote a message and what it and its answer said before; only a writer records a rewrite, and only as themself", async () => {
    await withFixture(async (fixture) => {
      const thread = await matterThread(fixture);
      await share(fixture, thread, "colleague", "cowork");
      await share(fixture, thread, "reader", "view");
      const stored = await fixture.db
        .select({
          id: chatMessages.id,
          role: chatMessages.role,
          content: chatMessages.content,
          createdAt: chatMessages.createdAt,
        })
        .from(chatMessages)
        .where(eq(chatMessages.threadId, thread.threadId))
        .orderBy(chatMessages.createdAt);
      const question =
        stored.at(0) ?? panic("The fixture thread has no question");
      const answer = stored.at(1) ?? panic("The fixture thread has no answer");
      const keep = async (
        person: Person,
        editor: Person,
        message: (typeof stored)[number],
      ) =>
        await safeDbOf(
          fixture,
          person,
        )(async (tx) => {
          await tx.insert(chatMessageRewrites).values({
            rewriteId: createSafeId<"chatMessageRewrite">(),
            threadId: thread.threadId,
            messageId: message.id,
            fate: "replaced",
            kind: "edit",
            role: message.role,
            authorUserId: fixture.people.owner,
            editorUserId: fixture.people[editor],
            content: message.content,
            messageCreatedAt: message.createdAt,
          });
        });

      // A co-worker cannot name someone else as the editor, and a view
      // reader cannot record one at all.
      expect(Result.isError(await keep("colleague", "owner", question))).toBe(
        true,
      );
      expect(Result.isError(await keep("reader", "reader", question))).toBe(
        true,
      );
      // The co-worker's own rewrite keeps the owner's question and answer,
      // and records that it rewrote someone else's messages.
      const audits: unknown[] = [];
      const kept = await safeDbOf(
        fixture,
        "colleague",
      )(async (tx) => {
        await keepChatMessageRewriteOnTx({
          keeping: { type: "edit-history", held: false },
          editorUserId: fixture.people.colleague,
          kind: "edit",
          recordAuditEvent: async (_tx, event) => {
            audits.push(event);
            await Promise.resolve();
          },
          removedMessageIds: [answer.id],
          replacedMessageId: question.id,
          threadId: thread.threadId,
          tx,
          workspaceId: thread.workspaceId,
        });
      });
      expect(Result.isOk(kept)).toBe(true);
      // Read as the co-worker: the table's own role reads none of it.
      const replaced = await safeDbOf(
        fixture,
        "colleague",
      )(
        async (tx) =>
          await tx
            .select({ rewriteId: chatMessageRewrites.rewriteId })
            .from(chatMessageRewrites)
            .where(eq(chatMessageRewrites.messageId, question.id)),
      );
      const rewriteId =
        (Result.isOk(replaced) ? replaced.value.at(0)?.rewriteId : undefined) ??
        panic("The rewrite was not kept");
      expect(audits).toEqual([
        expect.objectContaining({
          resourceId: question.id,
          metadata: {
            threadId: thread.threadId,
            rewriteId,
            rewriteKind: "edit",
            rewroteMessagesOf: [fixture.people.owner],
          },
        }),
      ]);

      const colleague = {
        type: "member",
        id: fixture.people.colleague,
      };
      const owner = { type: "member", id: fixture.people.owner };
      for (const person of ["reader", "owner", "colleague"] as const) {
        // db-await-in-loop: each person reads the thread on their own connection
        const page = await readThread(fixture, person, thread);
        expect(page).toMatchObject({
          authorship: {
            type: "members",
            authors: expect.arrayContaining([
              expect.objectContaining({
                messageId: question.id,
                author: expect.objectContaining(owner),
                edit: {
                  rewriteId,
                  editor: expect.objectContaining(colleague),
                  editedAt: expect.any(String),
                },
                rewrite: {
                  rewriteId,
                  kind: "edit",
                  editor: expect.objectContaining(colleague),
                  editedAt: expect.any(String),
                },
              }),
              expect.objectContaining({
                messageId: answer.id,
                edit: null,
                rewrite: null,
              }),
            ]),
          },
        });
      }

      const rewriteSeenBy = async (person: Person) =>
        await callAs(fixture, person, REWRITE_ROUTE, getMessageRewrite, {
          params: {
            threadId: thread.threadId,
            messageId: question.id,
            rewriteId,
          },
        });
      expect(await rewriteSeenBy("reader")).toMatchObject({
        rewriteId,
        kind: "edit",
        editor: expect.objectContaining(colleague),
        previousRewriteId: null,
        replaced: {
          author: expect.objectContaining(owner),
          message: { id: question.id, role: "user" },
        },
        removed: [
          {
            author: expect.objectContaining(owner),
            message: { id: answer.id, role: "assistant" },
          },
        ],
      });
      expect(await rewriteSeenBy("bystander")).toMatchObject({ code: 404 });

      // The owner then asks for a new answer to the question: the page names
      // them as its latest rewrite, and the colleague still as the editor of
      // its text; the new rewrite reads back to the colleague's.
      const regenerated = await safeDbOf(
        fixture,
        "owner",
      )(async (tx) => {
        await keepChatMessageRewriteOnTx({
          keeping: { type: "edit-history", held: false },
          editorUserId: fixture.people.owner,
          kind: "regenerate",
          recordAuditEvent: async () => {
            await Promise.resolve();
          },
          removedMessageIds: [],
          replacedMessageId: question.id,
          threadId: thread.threadId,
          tx,
          workspaceId: thread.workspaceId,
        });
        return await tx
          .select({ rewriteId: chatMessageRewrites.rewriteId })
          .from(chatMessageRewrites)
          .where(
            and(
              eq(chatMessageRewrites.messageId, question.id),
              eq(chatMessageRewrites.kind, "regenerate"),
            ),
          );
      });
      const regenerationId =
        (Result.isOk(regenerated)
          ? regenerated.value.at(0)?.rewriteId
          : undefined) ?? panic("The regeneration was not kept");
      expect(await readThread(fixture, "reader", thread)).toMatchObject({
        authorship: {
          authors: expect.arrayContaining([
            expect.objectContaining({
              messageId: question.id,
              edit: expect.objectContaining({
                rewriteId,
                editor: expect.objectContaining(colleague),
              }),
              rewrite: expect.objectContaining({
                rewriteId: regenerationId,
                kind: "regenerate",
                editor: expect.objectContaining(owner),
              }),
            }),
          ]),
        },
      });
      expect(
        await callAs(fixture, "reader", REWRITE_ROUTE, getMessageRewrite, {
          params: {
            threadId: thread.threadId,
            messageId: question.id,
            rewriteId: regenerationId,
          },
        }),
      ).toMatchObject({
        rewriteId: regenerationId,
        kind: "regenerate",
        previousRewriteId: rewriteId,
      });

      // A rewrite kept in an earlier transaction lets the colleague delete
      // nothing of the owner's; one kept in the same transaction does.
      const deleteAnswerAs = async (keepFirst: boolean) =>
        await safeDbOf(
          fixture,
          "colleague",
        )(async (tx) => {
          if (keepFirst) {
            await keepChatMessageRewriteOnTx({
              keeping: { type: "edit-history", held: false },
              editorUserId: fixture.people.colleague,
              kind: "edit",
              recordAuditEvent: async () => {
                await Promise.resolve();
              },
              removedMessageIds: [answer.id],
              replacedMessageId: question.id,
              threadId: thread.threadId,
              tx,
              workspaceId: thread.workspaceId,
            });
          }
          return await tx
            .delete(chatMessages)
            .where(eq(chatMessages.id, answer.id))
            .returning({ id: chatMessages.id });
        });
      expect(await deleteAnswerAs(false)).toEqual(Result.ok([]));
      expect(await deleteAnswerAs(true)).toEqual(
        Result.ok([{ id: answer.id }]),
      );
    });
  });
};

const ANSWER_ROUTE = "/v1/chat/threads/:threadId/messages/:messageId" as const;
const REVERT_ROUTE =
  "/v1/chat/threads/:threadId/messages/:messageId/revisions/:revision/revert" as const;

const answerEditTests = () => {
  test("only the sender of a turn edits its answer or restores a revision of it, a co-worker too; the owner of a thread shared with no one edits every answer", async () => {
    await withFixture(async (fixture) => {
      const thread = await coworkedThread(fixture);
      // The colleague asked for the thread's answer.
      await fixture.db
        .update(chatMessages)
        .set({ userId: fixture.people.colleague })
        .where(eq(chatMessages.threadId, thread.threadId));
      await fixture.db
        .update(chatTurns)
        .set({ userId: fixture.people.colleague })
        .where(eq(chatTurns.threadId, thread.threadId));
      const params = { threadId: thread.threadId, messageId: thread.answerId };
      const readAs = async (person: Person) =>
        await callAs(fixture, person, ANSWER_ROUTE, getChatMessage, {
          params,
        });
      const restoreAs = async (person: Person, baseRevision: number) =>
        await callAs(fixture, person, REVERT_ROUTE, revertMessageRevision, {
          params: { ...params, revision: 0 },
          body: { baseRevision },
        });
      const notSender = refusal(
        403,
        CHAT_THREAD_SHARE_REFUSAL_CODE.notTurnSender,
      );
      const viewOnly = refusal(403, CHAT_THREAD_SHARE_REFUSAL_CODE.viewOnly);

      // The owner and a second co-worker read the thread but edit nothing of
      // the colleague's answer; a view reader edits nothing at all.
      expect(await readAs("owner")).toMatchObject(notSender);
      expect(await restoreAs("owner", 1)).toMatchObject(notSender);
      expect(await restoreAs("bystander", 1)).toMatchObject(notSender);
      expect(await restoreAs("reader", 1)).toMatchObject(viewOnly);
      // Row security holds the same line: the owner writes no revision of
      // the colleague's answer, and the colleague none naming someone else.
      const reviseAs = async (person: Person, writer: Person) =>
        await safeDbOf(
          fixture,
          person,
        )(
          async (tx) =>
            await tx.insert(chatMessageRevisions).values({
              id: createSafeId<"chatMessageRevision">(),
              messageId: thread.answerId,
              threadId: thread.threadId,
              workspaceId: thread.workspaceId,
              revision: 40,
              content: toPersistedChatMessageContentV3({
                data: [{ type: "text", content: "Dva roky." }],
              }),
              edit: { type: "format", format: "bold", start: 0, end: 3 },
              createdBy: fixture.people[writer],
            }),
        );
      expect(Result.isError(await reviseAs("owner", "owner"))).toBe(true);
      expect(Result.isError(await reviseAs("colleague", "owner"))).toBe(true);

      // The colleague edits their own answer, which clears the owner's recap
      // of the thread.
      await fixture.db
        .update(chatThreads)
        .set({ recapText: "Lhůta je dvouletá." })
        .where(eq(chatThreads.id, thread.threadId));
      expect(await readAs("colleague")).toMatchObject({
        id: thread.answerId,
        revision: 1,
      });
      expect(await restoreAs("colleague", 1)).toEqual({
        revision: 2,
        edited: true,
      });
      const [recap] = await fixture.db
        .select({ recapText: chatThreads.recapText })
        .from(chatThreads)
        .where(eq(chatThreads.id, thread.threadId));
      expect(recap).toEqual({ recapText: null });
      // Not once their share is only to view.
      await changeRole(fixture, thread, "colleague", "view");
      expect(await restoreAs("colleague", 2)).toMatchObject(viewOnly);

      // Shared with no one, the thread's answers are all its owner's to edit.
      await fixture.db
        .delete(chatThreadShares)
        .where(eq(chatThreadShares.threadId, thread.threadId));
      expect(await restoreAs("owner", 2)).toEqual({
        revision: 3,
        edited: true,
      });
    });
  });
};

const leaveAs = async (fixture: Fixture, thread: Thread, person: Person) =>
  await callAs(
    fixture,
    person,
    "/v1/chat/threads/:threadId/shares/me",
    leaveChatThread,
    { params: { threadId: thread.threadId } },
  );

const removeFromOrganization = async (fixture: Fixture, person: Person) => {
  const seat = and(
    eq(member.organizationId, fixture.organizationId),
    eq(member.userId, fixture.people[person]),
  );
  const [membership] = await fixture.db
    .select({ id: member.id })
    .from(member)
    .where(seat);
  await fixture.db.transaction(
    async (tx) =>
      await removeOrganizationMemberInTransaction(tx, {
        organizationId: fixture.organizationId,
        userId: fixture.people[person],
        memberId: membership?.id ?? panic("The person is no member"),
        actor: { type: "user", userId: fixture.people.owner },
      }),
  );
};

type AccessEnding = {
  /** How the colleague may write into the thread before. */
  through: "member" | "matter";
  end: (fixture: Fixture, thread: Thread) => Promise<unknown>;
};

/** Every way a colleague loses the right to write into a shared thread. */
const ACCESS_ENDINGS = {
  "they leave the chat": {
    through: "member",
    end: async (fixture, thread) => await leaveAs(fixture, thread, "colleague"),
  },
  "they leave the chat after losing one of its matters": {
    through: "member",
    end: async (fixture, thread) => {
      await fixture.db
        .update(chatThreads)
        .set({ contextMatterIds: [fixture.otherMatter] })
        .where(eq(chatThreads.id, thread.threadId));
      await unassign(fixture, "colleague", fixture.otherMatter);
      const { threads } = await visibleRows(fixture, "colleague", thread);
      if (threads.length > 0) {
        panic("The colleague still reads the chat");
      }
      await leaveAs(fixture, thread, "colleague");
    },
  },
  "the owner takes them off the chat": {
    through: "member",
    end: async (fixture, thread) =>
      await callAs(
        fixture,
        "owner",
        "/v1/chat/threads/:threadId/shares/members/:userId",
        removeChatThreadParticipant,
        {
          params: {
            threadId: thread.threadId,
            userId: fixture.people.colleague,
          },
        },
      ),
  },
  "the owner lets them only read": {
    through: "member",
    end: async (fixture, thread) =>
      await changeRole(fixture, thread, "colleague", "view"),
  },
  "the owner lets the matter only read": {
    through: "matter",
    end: async (fixture, thread) =>
      await shareWithMatter(fixture, thread, "view"),
  },
  "the owner ends the matter share": {
    through: "matter",
    end: async (fixture, thread) =>
      await callAs(
        fixture,
        "owner",
        "/v1/chat/threads/:threadId/shares/matter",
        removeChatThreadMatterShare,
        { params: { threadId: thread.threadId } },
      ),
  },
  "they leave the organization": {
    through: "member",
    end: async (fixture) => await removeFromOrganization(fixture, "colleague"),
  },
} as const satisfies Record<string, AccessEnding>;

const ENDING_CASES = Object.entries<AccessEnding>(ACCESS_ENDINGS).flatMap(
  ([name, ending]) =>
    (["with", "without"] as const).map(
      (hold) =>
        [name, `${hold} a legal hold`, ending, hold === "with"] as const,
    ),
);

const placeHold = async (fixture: Fixture) => {
  const id = createSafeId<"legalHold">();
  await fixture.db.insert(legalHolds).values({
    id,
    organizationId: fixture.organizationId,
    scopeType: "matter",
    workspaceId: fixture.matter,
    placedBy: fixture.people.owner,
    reason: "Preserve matter evidence",
  });
  return id;
};

const releaseHold = async (
  fixture: Fixture,
  id: SafeId<"legalHold">,
  hoursAgo: number,
) =>
  await fixture.db
    .update(legalHolds)
    .set({
      releasedAt: sql`now() - make_interval(hours => ${hoursAgo}::int)`,
      releasedBy: fixture.people.owner,
      releaseReason: "Matter closed",
    })
    .where(eq(legalHolds.id, id));

const storedQueue = async (fixture: Fixture, thread: Thread) =>
  await fixture.db
    .select()
    .from(chatQueuedMessages)
    .where(eq(chatQueuedMessages.threadId, thread.threadId));

/** What is kept of the thread's queue, in the order it had there. */
const keptOfQueue = async (fixture: Fixture, thread: Thread) =>
  await fixture.db
    .select()
    .from(chatKeptQueuedMessages)
    .where(eq(chatKeptQueuedMessages.threadId, thread.threadId))
    .orderBy(chatKeptQueuedMessages.position);

/** The kept row of a queued message: every column as it was, under a key of
 *  its own. */
const asKept = ({ id, ...row }: typeof chatQueuedMessages.$inferSelect) => ({
  ...row,
  filesOnRemove: QUEUED_MESSAGE_FILES_ON_REMOVE.delete,
  id: expect.any(String),
  messageId: id,
  endedAt: expect.any(Date),
});

/** The queue as `person` reads it. */
const queueSeenBy = async (fixture: Fixture, thread: Thread, person: Person) =>
  await callAs(fixture, person, QUEUE_ROUTE, readChatQueue, {
    params: { threadId: thread.threadId },
  });

/** The colleague may write into the thread, whatever ended it before. */
const letColleagueWrite = async (
  fixture: Fixture,
  thread: Thread,
  through: AccessEnding["through"],
) => {
  const { colleague } = fixture.people;
  const seat = and(
    eq(member.organizationId, fixture.organizationId),
    eq(member.userId, colleague),
  );
  if ((await fixture.db.select().from(member).where(seat)).length === 0) {
    await fixture.db.insert(member).values({
      id: mintAuthProviderIdValue(),
      organizationId: fixture.organizationId,
      userId: colleague,
      role: "member",
      createdAt,
    });
  }
  await fixture.db
    .insert(workspaceMembers)
    .values(
      [fixture.matter, fixture.otherMatter].map((workspaceId) => ({
        workspaceId,
        userId: colleague,
      })),
    )
    .onConflictDoNothing();
  if (through === "matter") {
    await shareWithMatter(fixture, thread, "cowork");
    return;
  }
  await fixture.db
    .delete(chatThreadShares)
    .where(
      and(
        eq(chatThreadShares.threadId, thread.threadId),
        eq(chatThreadShares.userId, colleague),
      ),
    );
  await share(fixture, thread, "colleague", "cowork");
};

const storeColleaguesFile = async (fixture: Fixture, thread: Thread) => {
  const fileId = createSafeId<"userFile">();
  const s3Key = createUserFileKey({
    fileId,
    mimeType: "application/pdf",
    organizationId: fixture.organizationId,
  });
  await fixture.db.insert(userFiles).values({
    id: fileId,
    fileName: "Annex.pdf",
    mimeType: "application/pdf",
    s3Key,
    sha256Hex: "0".repeat(64),
    sizeBytes: 1,
    threadId: thread.threadId,
    userId: fixture.people.colleague,
  });
  return { fileId, s3Key };
};

/** A step of a run that shows the file, beside an answer that names none. */
const showInRunStep = async (
  fixture: Fixture,
  { threadId }: Thread,
  userFileId: SafeId<"userFile">,
) => {
  const messageId = createSafeId<"chatMessage">();
  await fixture.db.insert(chatMessages).values({
    id: messageId,
    threadId,
    userId: fixture.people.colleague,
    role: "assistant",
    content: toPersistedChatMessageContentV3({
      data: [{ type: "text", content: "Hotovo." }],
    }),
  });
  await fixture.db.insert(chatLocalRunStepContents).values({
    threadId,
    stepKey: "a".repeat(64),
    runId: Bun.randomUUIDv7(),
    messageId,
    kind: "image",
    outcome: "stored",
    totalBytes: 1,
    storedBytes: 1,
    userFileId,
  });
};

const sweepReleased = async (fixture: Fixture) =>
  await finishAccountDeletions(
    asTestRaw<SchedulerTaskContext>({
      db: fixture.db,
      dueAt: DueSlot.of({ nextRunAt: createdAt }),
      logger,
      runId: createSafeId<"schedulerJobRun">(),
      scheduleContinuation: () => undefined,
      signal: new AbortController().signal,
    }),
  );

const HOLDS_OF_A_QUEUE = {
  member: () => ({ reason: "member" }),
  "usage-limit": () => ({ reason: "usage-limit" }),
  "computer-away": () => ({ reason: "computer-away" }),
  "turn-failed": ({ turnId }) => ({ reason: "turn-failed", turnId }),
  "turn-interrupted": ({ turnId }) => ({ reason: "turn-interrupted", turnId }),
  "send-refused": ({ queuedMessageId }) => ({
    reason: "send-refused",
    queuedMessageId,
    refusalCode: "chat_model_unavailable",
  }),
} as const satisfies Record<
  ChatQueueHoldReason,
  (of: {
    queuedMessageId: SafeId<"chatMessage">;
    turnId: SafeId<"chatTurn">;
  }) => ChatQueueHoldWrite
>;

const gateOf = async (fixture: Fixture, thread: Thread) =>
  await fixture.db.transaction(
    async (tx) =>
      await readChatQueueGateOnTx({ threadId: thread.threadId, tx }),
  );

/** What became of a queued message the colleague handed to a running turn. */
const STEERS = {
  "the turn took": { report: "taken", leaves: true },
  "the turn refused": { report: "refused", leaves: false },
  "was edited since": {
    report: "taken",
    leaves: false,
    before: async (fixture, thread, id) => {
      const edited = queuedSend("Upravené");
      await callAs(
        fixture,
        "colleague",
        QUEUED_ROUTE,
        replaceQueuedChatMessage,
        {
          params: { threadId: thread.threadId, messageId: id },
          body: {
            revision: 0,
            send: { ...edited, message: { ...edited.message, id } },
          },
        },
      );
    },
  },
} as const satisfies Record<
  string,
  {
    report: "taken" | "refused";
    leaves: boolean;
    before?: (
      fixture: Fixture,
      thread: Thread,
      id: SafeId<"chatMessage">,
    ) => Promise<unknown>;
  }
>;

/** The colleague hands their queued message to a turn, as the steer route does. */
const steerQueued = async (
  fixture: Fixture,
  thread: Thread,
  id: SafeId<"chatMessage">,
  settleOn: (safeDb: SafeDb) => SafeDb = (safeDb) => safeDb,
) => {
  const {
    recordAuditEvent,
    safeDb,
    user: sender,
  } = contextOf(fixture, "colleague", QUEUED_ROUTE, {});
  const { organizationId } = fixture;
  const { threadId } = thread;
  const marked = await safeDb(async (tx) => {
    await lockQueueThreadOnTx({
      organizationId,
      threadId,
      tx,
      userId: sender.id,
    });
    return await markSteeredQueuedMessageOnTx({
      id,
      revision: 0,
      threadId,
      tx,
    });
  });
  expect(marked).toEqual(Result.ok("marked"));
  return createSteeredQueue({
    organizationId,
    recordAuditEvent,
    safeDb: settleOn(safeDb),
    threadId,
    userId: sender.id,
  });
};

const queueEntriesOf = async (fixture: Fixture, id: SafeId<"chatMessage">) =>
  (
    await fixture.db
      .select({ action: auditLogs.action, metadata: auditLogs.metadata })
      .from(auditLogs)
      .where(
        and(
          eq(auditLogs.organizationId, fixture.organizationId),
          eq(auditLogs.resourceId, id),
        ),
      )
  ).filter(({ action }) => action !== AUDIT_ACTION.CREATE);

const endedQueueTests = () => {
  test.each(ENDING_CASES)(
    "a queued message ends when %s, %s, and the next one is sent",
    async (_name, _hold, { end, through }, isHeld) => {
      await withFixture(async (fixture) => {
        const thread = await matterThread(fixture);
        await letColleagueWrite(fixture, thread, through);
        const theirs = await enqueueAs(fixture, thread, "colleague", "Moje");
        const owners = await enqueueAs(fixture, thread, "owner", "Další");
        const before = await storedQueue(fixture, thread);
        expect(before).toHaveLength(2);
        const legalHold = isHeld ? await placeHold(fixture) : null;

        await end(fixture, thread);

        const written = before.filter(({ id }) => id === theirs.id);
        expect(await keptOfQueue(fixture, thread)).toEqual(
          isHeld ? written.map(asKept) : [],
        );
        expect(
          (await storedQueue(fixture, thread)).map(({ id }) => id),
        ).toEqual([owners.id]);
        expect(await queueSeenBy(fixture, thread, "owner")).toMatchObject({
          items: [{ id: owners.id, position: 1 }],
          hold: null,
        });
        expect(await gateOf(fixture, thread)).toMatchObject({
          type: "due",
          head: { id: owners.id },
        });

        // Invited again, they find nothing of it, and it takes no place.
        await letColleagueWrite(fixture, thread, through);
        expect(await queueSeenBy(fixture, thread, "colleague")).toMatchObject({
          items: [{ id: owners.id, position: 1 }],
          hold: null,
        });
        const again = [];
        for (let index = 0; index < CHAT_QUEUE_PER_SENDER_LIMIT; index += 1) {
          again.push(await enqueueAs(fixture, thread, "colleague", "Znovu"));
        }
        expect(again.at(-1)?.answer).toMatchObject({
          item: { position: CHAT_QUEUE_PER_SENDER_LIMIT + 1 },
        });
        await fixture.db.delete(chatQueuedMessages).where(
          inArray(
            chatQueuedMessages.id,
            again.map(({ id }) => id),
          ),
        );

        if (legalHold !== null) {
          await sweepReleased(fixture);
          expect(await keptOfQueue(fixture, thread)).toHaveLength(1);
          await releaseHold(fixture, legalHold, 1);
          await sweepReleased(fixture);
          expect(await keptOfQueue(fixture, thread)).toHaveLength(1);
          await releaseHold(fixture, legalHold, 25);
          await sweepReleased(fixture);
        }
        expect(await keptOfQueue(fixture, thread)).toEqual([]);
        expect(
          (await storedQueue(fixture, thread)).map(({ id }) => id),
        ).toEqual([owners.id]);
      });
    },
  );

  test.each(
    CHAT_QUEUE_HOLD_REASONS.flatMap((reason) =>
      (["with", "without"] as const).map(
        (hold) => [reason, `${hold} a legal hold`, hold === "with"] as const,
      ),
    ),
  )(
    "a queue held for %s, %s, waits for nothing once its last message ends",
    async (reason, _hold, isHeld) => {
      await withFixture(async (fixture) => {
        const thread = await matterThread(fixture);
        await letColleagueWrite(fixture, thread, "member");
        const theirs = await enqueueAs(fixture, thread, "colleague", "Moje");
        const [turn] = await fixture.db
          .select({ id: chatTurns.id })
          .from(chatTurns)
          .where(eq(chatTurns.threadId, thread.threadId));
        await fixture.db.transaction(async (tx) => {
          await holdChatQueueOnTx({
            hold: HOLDS_OF_A_QUEUE[reason]({
              queuedMessageId: theirs.id,
              turnId: turn?.id ?? panic("The fixture thread has no turn"),
            }),
            threadId: thread.threadId,
            tx,
          });
        });
        const holds = async () =>
          (
            await fixture.db
              .select({ reason: chatQueueHolds.reason })
              .from(chatQueueHolds)
              .where(eq(chatQueueHolds.threadId, thread.threadId))
          ).map((row) => row.reason);
        expect(await holds()).toEqual([reason]);
        if (isHeld) {
          await placeHold(fixture);
        }

        await leaveAs(fixture, thread, "colleague");
        expect(await holds()).toEqual([]);
        const next = await enqueueAs(fixture, thread, "owner", "Další");
        expect(await gateOf(fixture, thread)).toMatchObject({
          type: "due",
          head: { id: next.id },
        });
      });
    },
  );

  test("an ended message keeps no chat listed, blocks no rewrite, and is not queued again under its id", async () => {
    await withFixture(async (fixture) => {
      const thread = await matterThread(fixture);
      await letColleagueWrite(fixture, thread, "member");
      const theirs = await enqueueAs(fixture, thread, "colleague", "Moje");
      await placeHold(fixture);
      await leaveAs(fixture, thread, "colleague");
      await letColleagueWrite(fixture, thread, "member");

      expect(
        await fixture.db.transaction(
          async (tx) =>
            await sharedRewriteWaitsForOnTx({
              threadId: thread.threadId,
              tx,
              userId: fixture.people.owner,
            }),
        ),
      ).toBe("nothing");
      const send = queuedSend("Moje");
      expect(
        await callAs(fixture, "colleague", QUEUE_ROUTE, enqueueChatMessage, {
          params: { threadId: thread.threadId },
          body: {
            send: { ...send, message: { ...send.message, id: theirs.id } },
          },
        }),
      ).toMatchObject(refusal(404, CHAT_QUEUE_ERROR_CODE.notFound));
      await fixture.db
        .delete(chatTurns)
        .where(eq(chatTurns.threadId, thread.threadId));
      await fixture.db
        .delete(chatMessages)
        .where(eq(chatMessages.threadId, thread.threadId));
      expect(
        await fixture.db
          .select({ id: chatThreads.id })
          .from(chatThreads)
          .where(and(eq(chatThreads.id, thread.threadId), chatThreadIsListed)),
      ).toEqual([]);
    });
  });

  test.each(
    (["colleague", "owner"] as const).flatMap((person) =>
      (["with", "without"] as const).map(
        (hold) => [person, `${hold} a legal hold`, hold === "with"] as const,
      ),
    ),
  )(
    "a queued message the %s takes back, %s, leaves the queue at once",
    async (person, _hold, isHeld) => {
      await withFixture(async (fixture) => {
        const thread = await matterThread(fixture);
        await letColleagueWrite(fixture, thread, "member");
        const theirs = await enqueueAs(fixture, thread, "colleague", "Moje");
        const next = await enqueueAs(fixture, thread, "owner", "Další");
        const before = (await storedQueue(fixture, thread)).filter(
          ({ id }) => id === theirs.id,
        );
        const legalHold = isHeld ? await placeHold(fixture) : null;
        const takeBack = async () =>
          await callAs(fixture, person, QUEUED_ROUTE, cancelQueuedChatMessage, {
            params: { threadId: thread.threadId, messageId: theirs.id },
            query: {
              files: QUEUED_MESSAGE_FILES_ON_REMOVE.delete,
              revision: 0,
            },
          });

        expect(await takeBack()).toMatchObject({
          message: {
            id: theirs.id,
            parts: [{ type: "text", content: "Moje" }],
          },
        });

        const kept = async () => await keptOfQueue(fixture, thread);
        // The files are the sender's to remove, whoever takes the message back.
        const filesOnRemove =
          person === "colleague"
            ? QUEUED_MESSAGE_FILES_ON_REMOVE.delete
            : QUEUED_MESSAGE_FILES_ON_REMOVE.keep;
        expect(await kept()).toEqual(
          isHeld
            ? before.map((row) => ({ ...asKept(row), filesOnRemove }))
            : [],
        );
        expect(await queueSeenBy(fixture, thread, "colleague")).toMatchObject({
          items: [{ id: next.id, position: 1 }],
          hold: null,
        });
        expect(await gateOf(fixture, thread)).toMatchObject({
          type: "due",
          head: { id: next.id },
        });
        expect(await takeBack()).toEqual({ message: null });
        expect(
          (
            await fixture.db
              .select({ action: auditLogs.action })
              .from(auditLogs)
              .where(
                and(
                  eq(auditLogs.organizationId, fixture.organizationId),
                  eq(auditLogs.resourceId, theirs.id),
                ),
              )
          ).filter(({ action }) => action !== AUDIT_ACTION.CREATE),
        ).toEqual([
          { action: isHeld ? AUDIT_ACTION.UPDATE : AUDIT_ACTION.DELETE },
        ]);

        if (legalHold !== null) {
          await releaseHold(fixture, legalHold, 1);
          await sweepReleased(fixture);
          expect(await kept()).toHaveLength(1);
          await releaseHold(fixture, legalHold, 25);
          await sweepReleased(fixture);
          expect(await kept()).toEqual([]);
        }
      });
    },
  );

  test.each(
    Object.entries(STEERS).flatMap(([name, steer]) =>
      (["with", "without"] as const).map(
        (hold) =>
          [name, `${hold} a legal hold`, steer, hold === "with"] as const,
      ),
    ),
  )(
    "a queued message handed to a turn, which %s, %s, leaves the queue only if taken",
    async (_name, _hold, steer, isHeld) => {
      await withFixture(async (fixture) => {
        const thread = await matterThread(fixture);
        await letColleagueWrite(fixture, thread, "member");
        const theirs = await enqueueAs(fixture, thread, "colleague", "Moje");
        const next = await enqueueAs(fixture, thread, "owner", "Další");
        const steered = await steerQueued(fixture, thread, theirs.id);
        if ("before" in steer) {
          await steer.before(fixture, thread, theirs.id);
        }
        const own = async () =>
          (await storedQueue(fixture, thread)).filter(
            ({ id }) => id === theirs.id,
          );
        const [before] = await own();
        const entries = await queueEntriesOf(fixture, theirs.id);
        if (isHeld) {
          await placeHold(fixture);
        }

        expect(await steered.settle(theirs.id, steer.report)).toEqual(
          Result.ok(undefined),
        );

        const written = before ?? panic("The message was not queued");
        expect(await own()).toEqual(
          steer.leaves ? [] : [{ ...written, steeredRevision: null }],
        );
        expect(await keptOfQueue(fixture, thread)).toEqual(
          steer.leaves && isHeld ? [asKept(written)] : [],
        );
        const seen = await queueSeenBy(fixture, thread, "colleague");
        expect(seen).toMatchObject({
          items: (steer.leaves ? [next.id] : [theirs.id, next.id]).map(
            (id, index) => ({ id, position: index + 1 }),
          ),
          hold: null,
        });
        const added = (await queueEntriesOf(fixture, theirs.id)).slice(
          entries.length,
        );
        expect(added).toHaveLength(steer.leaves ? 1 : 0);
        if (steer.leaves) {
          expect(added).toMatchObject([
            {
              action: isHeld ? AUDIT_ACTION.UPDATE : AUDIT_ACTION.DELETE,
              metadata: { steered: true },
            },
          ]);
        }
      });
    },
  );

  test.each([
    ["with", true],
    ["without", false],
  ] as const)(
    "a turn's report on the message of somebody who left the chat, %s a legal hold, changes nothing",
    async (_hold, isHeld) => {
      await withFixture(async (fixture) => {
        const thread = await matterThread(fixture);
        await letColleagueWrite(fixture, thread, "member");
        const theirs = await enqueueAs(fixture, thread, "colleague", "Moje");
        await enqueueAs(fixture, thread, "owner", "Další");
        const steered = await steerQueued(fixture, thread, theirs.id);
        if (isHeld) {
          await placeHold(fixture);
        }
        await leaveAs(fixture, thread, "colleague");
        const left = await storedQueue(fixture, thread);
        const kept = await keptOfQueue(fixture, thread);
        expect(left).toHaveLength(1);
        expect(kept).toHaveLength(isHeld ? 1 : 0);

        expect(await steered.settle(theirs.id, "taken")).toEqual(
          Result.ok(undefined),
        );

        expect(await storedQueue(fixture, thread)).toEqual(left);
        expect(await keptOfQueue(fixture, thread)).toEqual(kept);
      });
    },
  );

  test.each([
    ["with", true],
    ["without", false],
  ] as const)(
    "a refusal of a message that ends goes with it, %s a legal hold, and the next one is sent",
    async (_hold, isHeld) => {
      await withFixture(async (fixture) => {
        const thread = await matterThread(fixture);
        await letColleagueWrite(fixture, thread, "member");
        const theirs = await enqueueAs(fixture, thread, "colleague", "Moje");
        const next = await enqueueAs(fixture, thread, "owner", "Další");
        await fixture.db.transaction(async (tx) => {
          await holdChatQueueOnTx({
            hold: {
              reason: "send-refused",
              queuedMessageId: theirs.id,
              refusalCode: CHAT_QUEUE_SEND_REFUSAL.memberUnavailable,
            },
            threadId: thread.threadId,
            tx,
          });
        });
        if (isHeld) {
          await placeHold(fixture);
        }

        await leaveAs(fixture, thread, "colleague");

        expect(await gateOf(fixture, thread)).toMatchObject({
          type: "due",
          head: { id: next.id },
        });
        expect(await queueSeenBy(fixture, thread, "owner")).toMatchObject({
          items: [{ id: next.id }],
          hold: null,
        });
      });
    },
  );

  test("a message moves with every column it has, and one queued again under its id and ended again is kept beside it", async () => {
    await withFixture(async (fixture) => {
      const thread = await matterThread(fixture);
      await letColleagueWrite(fixture, thread, "member");
      const theirs = await enqueueAs(fixture, thread, "colleague", "Moje");
      // No column is left at its default or empty.
      const [written = panic("The message was not queued")] = await fixture.db
        .update(chatQueuedMessages)
        .set({
          acceptedApprovals: "ask",
          computerWaitEndedAt: new Date(createdAt.getTime() + 60_000),
          computerWaitStartedAt: createdAt,
          createdAt: new Date(createdAt.getTime() - 60_000),
          position: 3,
          revision: 4,
          steeredRevision: 2,
          sweptAt: createdAt,
          updatedAt: new Date(createdAt.getTime() - 30_000),
          uploadedFileIds: [createSafeId<"userFile">()],
        })
        .where(eq(chatQueuedMessages.id, theirs.id))
        .returning();
      expect(
        Object.entries(written).filter(([, value]) => value === null),
      ).toEqual([]);
      await placeHold(fixture);

      await leaveAs(fixture, thread, "colleague");
      expect(await keptOfQueue(fixture, thread)).toEqual([asKept(written)]);

      const again = { ...written, position: 5 };
      await fixture.db.insert(chatQueuedMessages).values(again);
      await letColleagueWrite(fixture, thread, "member");
      await leaveAs(fixture, thread, "colleague");
      expect(await keptOfQueue(fixture, thread)).toEqual(
        [written, again].map(asKept),
      );
      expect(await storedQueue(fixture, thread)).toEqual([]);
    });
  });

  test("a message taken back while a hold is being placed waits for it and is kept", async () => {
    await withFixture(async (fixture) => {
      const thread = await matterThread(fixture);
      await letColleagueWrite(fixture, thread, "member");
      const theirs = await enqueueAs(fixture, thread, "colleague", "Moje");
      const [written = panic("The message was not queued")] = await storedQueue(
        fixture,
        thread,
      );
      const takenBack = await fixture.db.transaction(async (tx) => {
        await lockLegalHoldOrganization({
          tx,
          organizationId: fixture.organizationId,
        });
        await tx.insert(legalHolds).values({
          id: createSafeId<"legalHold">(),
          organizationId: fixture.organizationId,
          scopeType: "matter",
          workspaceId: fixture.matter,
          placedBy: fixture.people.owner,
          reason: "Preserve matter evidence",
        });
        const answer = callAs(
          fixture,
          "colleague",
          QUEUED_ROUTE,
          cancelQueuedChatMessage,
          {
            params: { threadId: thread.threadId, messageId: theirs.id },
            query: {
              files: QUEUED_MESSAGE_FILES_ON_REMOVE.delete,
              revision: 0,
            },
          },
        );
        await waitForExternalState({
          description: "taking the message back waits on the hold",
          read: async () =>
            (await countHeldLockWaiters(
              async (text) => await tx.execute(sql.raw(text)),
              { locktypes: ["advisory"] },
            )) > 0,
        });
        return { answer };
      });

      expect(await takenBack.answer).toMatchObject({
        message: { id: theirs.id },
      });
      expect(await storedQueue(fixture, thread)).toEqual([]);
      expect(await keptOfQueue(fixture, thread)).toEqual([asKept(written)]);
    });
  });

  test("a steered message a turn took ends although a hold is being placed for longer than a statement waits", async () => {
    await withFixture(async (fixture) => {
      const thread = await matterThread(fixture);
      await letColleagueWrite(fixture, thread, "member");
      const theirs = await enqueueAs(fixture, thread, "colleague", "Moje");
      let attempts = 0;
      const steered = await steerQueued(
        fixture,
        thread,
        theirs.id,
        (safeDb) => async (run, retry) =>
          await safeDb(async (tx) => {
            attempts += 1;
            await tx.execute(sql`SET LOCAL lock_timeout = '300ms'`);
            return await run(tx);
          }, retry),
      );
      const settled = await fixture.db.transaction(async (tx) => {
        await lockLegalHoldOrganization({
          tx,
          organizationId: fixture.organizationId,
        });
        await tx.insert(legalHolds).values({
          id: createSafeId<"legalHold">(),
          organizationId: fixture.organizationId,
          scopeType: "matter",
          workspaceId: fixture.matter,
          placedBy: fixture.people.owner,
          reason: "Preserve matter evidence",
        });
        const answer = steered.settle(theirs.id, "taken");
        await waitForExternalState({
          description: "the settlement is tried again",
          read: async () => await Promise.resolve(attempts > 1),
        });
        return { answer };
      });

      expect(await settled.answer).toEqual(Result.ok(undefined));
      expect(await storedQueue(fixture, thread)).toEqual([]);
      expect(await keptOfQueue(fixture, thread)).toHaveLength(1);
    });
  });

  const fileCases: {
    name: string;
    /** What happens to the messages, the first of which has the file. */
    ends: (scope: {
      fixture: Fixture;
      messageIds: readonly SafeId<"chatMessage">[];
      takeBack: (options: {
        files: QueuedMessageFilesOnRemove;
        id: SafeId<"chatMessage"> | undefined;
        person?: Person;
      }) => Promise<void>;
      thread: Thread;
    }) => Promise<unknown>;
    /** How many messages the queue has; each after the first names the file. */
    messages: number;
    alsoNamedBy: "nothing" | "a sent message" | "a step of a run";
    /** Other kept messages of the chat, ended before the last one. */
    keptBefore: number;
    file: "goes" | "stays";
  }[] = [
    {
      name: "a message taken back with its files",
      ends: async ({ messageIds: [id], takeBack }) =>
        await takeBack({ files: "delete", id }),
      messages: 1,
      alsoNamedBy: "nothing",
      keptBefore: 0,
      file: "goes",
    },
    {
      name: "a message of somebody who left the chat",
      ends: async ({ fixture, thread }) =>
        await leaveAs(fixture, thread, "colleague"),
      messages: 1,
      alsoNamedBy: "nothing",
      keptBefore: 0,
      file: "goes",
    },
    {
      name: "a message taken back with files a sent message names",
      ends: async ({ messageIds: [id], takeBack }) =>
        await takeBack({ files: "delete", id }),
      messages: 1,
      alsoNamedBy: "a sent message",
      keptBefore: 0,
      file: "stays",
    },
    {
      name: "a message taken back with files a step of a run shows",
      ends: async ({ messageIds: [id], takeBack }) =>
        await takeBack({ files: "delete", id }),
      messages: 1,
      alsoNamedBy: "a step of a run",
      keptBefore: 0,
      file: "stays",
    },
    {
      name: "a message taken back to be changed",
      ends: async ({ messageIds: [id], takeBack }) =>
        await takeBack({ files: "keep", id }),
      messages: 1,
      alsoNamedBy: "nothing",
      keptBefore: 0,
      file: "stays",
    },
    {
      name: "a colleague's message the chat's owner takes back",
      ends: async ({ messageIds: [id], takeBack }) =>
        await takeBack({ files: "delete", id, person: "owner" }),
      messages: 1,
      alsoNamedBy: "nothing",
      keptBefore: 0,
      file: "stays",
    },
    ...[0, 250].flatMap((keptBefore) => [
      {
        name: `two messages, the later one taken back to be changed, ${keptBefore} others between`,
        ends: async ({ messageIds: [first, second], takeBack }) => {
          await takeBack({ files: "delete", id: first });
          await takeBack({ files: "keep", id: second });
        },
        messages: 2,
        alsoNamedBy: "nothing",
        keptBefore,
        file: "stays",
      } satisfies (typeof fileCases)[number],
      {
        name: `two messages taken back with their files, ${keptBefore} others between`,
        ends: async ({ messageIds: [first, second], takeBack }) => {
          await takeBack({ files: "delete", id: first });
          await takeBack({ files: "delete", id: second });
        },
        messages: 2,
        alsoNamedBy: "nothing",
        keptBefore,
        file: "goes",
      } satisfies (typeof fileCases)[number],
    ]),
  ];

  test.each(fileCases)(
    "once the hold is released, the file of $name $file",
    async ({ alsoNamedBy, ends, file, keptBefore, messages }) => {
      await withFixture(async (fixture) => {
        const thread = await matterThread(fixture);
        const { colleague } = fixture.people;
        await letColleagueWrite(fixture, thread, "member");
        const { fileId, s3Key } = await storeColleaguesFile(fixture, thread);
        const naming = createChatAttachmentPart({
          filename: "Annex.pdf",
          mimeType: "application/pdf",
          url: toUserFileUrl(fileId),
        });
        const messageIds: SafeId<"chatMessage">[] = [];
        for (let index = 0; index < messages; index += 1) {
          const { id } = await enqueueAs(fixture, thread, "colleague", "Moje");
          messageIds.push(id);
          await fixture.db
            .update(chatQueuedMessages)
            .set(
              index === 0
                ? { uploadedFileIds: [fileId] }
                : {
                    request: sql`jsonb_set(${chatQueuedMessages.request}, '{message,parts}', ${JSON.stringify([naming])}::text::jsonb)`,
                  },
            )
            .where(eq(chatQueuedMessages.id, id));
        }
        if (alsoNamedBy === "a sent message") {
          await fixture.db.insert(chatMessages).values({
            threadId: thread.threadId,
            userId: colleague,
            role: "user",
            content: toPersistedChatMessageContentV3({ data: [naming] }),
          });
        }
        if (alsoNamedBy === "a step of a run") {
          await showInRunStep(fixture, thread, fileId);
        }
        const legalHold = await placeHold(fixture);
        await ends({
          fixture,
          messageIds,
          takeBack: async ({ files, id, person = "colleague" }) => {
            await callAs(
              fixture,
              person,
              QUEUED_ROUTE,
              cancelQueuedChatMessage,
              {
                params: {
                  threadId: thread.threadId,
                  messageId: id ?? panic("The message was queued"),
                },
                query: { files, revision: 0 },
              },
            );
          },
          thread,
        });
        const kept = await keptOfQueue(fixture, thread);
        expect(kept).toHaveLength(messages);
        const last = kept.at(-1) ?? panic("A message is kept");
        if (keptBefore > 0) {
          await fixture.db.insert(chatKeptQueuedMessages).values(
            Array.from({ length: keptBefore }, () => ({
              ...last,
              id: Bun.randomUUIDv7(),
              messageId: createSafeId<"chatMessage">(),
              request: {},
              uploadedFileIds: [],
              endedAt: new Date(last.endedAt.getTime() - 1),
            })),
          );
        }
        const found = async () => ({
          kept: await fixture.db.$count(
            chatKeptQueuedMessages,
            eq(chatKeptQueuedMessages.threadId, thread.threadId),
          ),
          files: await fixture.db.$count(userFiles, eq(userFiles.id, fileId)),
          objectsToDelete: (
            await fixture.db
              .select({ s3Keys: entityDeletionCleanupRequests.s3Keys })
              .from(entityDeletionCleanupRequests)
              .where(
                eq(
                  entityDeletionCleanupRequests.organizationId,
                  fixture.organizationId,
                ),
              )
          ).flatMap(({ s3Keys }) => s3Keys),
        });
        const asKeptThen = {
          kept: messages + keptBefore,
          files: 1,
          objectsToDelete: [],
        };
        await sweepReleased(fixture);
        expect(await found()).toEqual(asKeptThen);
        await releaseHold(fixture, legalHold, 1);
        await sweepReleased(fixture);
        expect(await found()).toEqual(asKeptThen);

        // What is kept of one chat goes at once, however much it is.
        await releaseHold(fixture, legalHold, 25);
        await sweepReleased(fixture);
        expect(await found()).toEqual(
          file === "goes"
            ? { kept: 0, files: 0, objectsToDelete: [s3Key] }
            : { kept: 0, files: 1, objectsToDelete: [] },
        );
      });
    },
  );

  test("whoever took a message back with a hold may discard its file once the hold is released", async () => {
    await withFixture(async (fixture) => {
      const thread = await matterThread(fixture);
      await letColleagueWrite(fixture, thread, "member");
      const theirs = await enqueueAs(fixture, thread, "colleague", "Moje");
      const { fileId, s3Key } = await storeColleaguesFile(fixture, thread);
      await fixture.db
        .update(chatQueuedMessages)
        .set({ uploadedFileIds: [fileId] })
        .where(eq(chatQueuedMessages.id, theirs.id));
      const legalHold = await placeHold(fixture);
      await callAs(
        fixture,
        "colleague",
        QUEUED_ROUTE,
        cancelQueuedChatMessage,
        {
          params: { threadId: thread.threadId, messageId: theirs.id },
          query: { files: QUEUED_MESSAGE_FILES_ON_REMOVE.keep, revision: 0 },
        },
      );
      const { recordAuditEvent, safeDb } = contextOf(
        fixture,
        "colleague",
        QUEUED_ROUTE,
        {},
      );
      const discard = async () =>
        Result.isOk(
          await deleteUploadedChatFiles({
            files: [
              {
                id: fileId,
                s3Key,
                thumbnailS3Key: null,
                storedFor: { type: "message", messageId: theirs.id },
              },
            ],
            recordAuditEvent,
            safeDb,
            threadId: thread.threadId,
            userId: fixture.people.colleague,
            workspaceId: fixture.matter,
          }),
        );
      const stored = async () =>
        await fixture.db.$count(userFiles, eq(userFiles.id, fileId));

      expect([await discard(), await stored()]).toEqual([false, 1]);
      await releaseHold(fixture, legalHold, 1);
      expect([await discard(), await stored()]).toEqual([true, 0]);
    });
  });

  test("only whoever may write in the chat finds or adds a kept message, and nobody changes or deletes one", async () => {
    await withFixture(async (fixture) => {
      const thread = await matterThread(fixture);
      await letColleagueWrite(fixture, thread, "member");
      await share(fixture, thread, "reader", "view");
      await enqueueAs(fixture, thread, "colleague", "Moje");
      await placeHold(fixture);
      await leaveAs(fixture, thread, "colleague");
      await letColleagueWrite(fixture, thread, "member");
      const [kept = panic("The message was not kept")] = await keptOfQueue(
        fixture,
        thread,
      );
      const dbOf = (person: Person) =>
        createMembershipSafeDb(markRlsDatabase(fixture.db), {
          organizationId:
            person === "outsider"
              ? fixture.otherOrganizationId
              : fixture.organizationId,
          serverValidatedWorkspaceIds: [],
          userId: fixture.people[person],
        });
      const access = async (person: Person) => {
        const db = dbOf(person);
        const found = await db(
          async (tx) =>
            await tx
              .select({ id: chatKeptQueuedMessages.id })
              .from(chatKeptQueuedMessages)
              .where(eq(chatKeptQueuedMessages.id, kept.id)),
        );
        const added = await db(async (tx) => {
          await tx
            .insert(chatKeptQueuedMessages)
            .values({ ...kept, id: Bun.randomUUIDv7() });
        });
        const changed = await db(async (tx) => {
          await tx
            .update(chatKeptQueuedMessages)
            .set({ position: 9 })
            .where(eq(chatKeptQueuedMessages.id, kept.id));
        });
        const deleted = await db(async (tx) => {
          await tx
            .delete(chatKeptQueuedMessages)
            .where(eq(chatKeptQueuedMessages.id, kept.id));
        });
        return {
          finds: Result.isOk(found) && found.value.length === 1,
          adds: Result.isOk(added),
          changes: Result.isOk(changed),
          deletes: Result.isOk(deleted),
        };
      };
      const writes = {
        finds: true,
        adds: true,
        changes: false,
        deletes: false,
      };
      const nothing = { ...writes, finds: false, adds: false };
      // Under the chat's own organization and matter only.
      for (const other of [
        { organizationId: fixture.otherOrganizationId },
        { workspaceId: fixture.otherMatter },
        { workspaceId: null },
      ]) {
        const added = await dbOf("owner")(async (tx) => {
          await tx
            .insert(chatKeptQueuedMessages)
            .values({ ...kept, ...other, id: Bun.randomUUIDv7() });
        });
        expect(Result.isError(added)).toBe(true);
      }

      expect(await access("owner")).toEqual(writes);
      expect(await access("colleague")).toEqual(writes);
      expect(await access("reader")).toEqual(nothing);
      expect(await access("bystander")).toEqual(nothing);
      expect(await access("outsider")).toEqual(nothing);
      await removeFromOrganization(fixture, "colleague");
      expect(await access("colleague")).toEqual(nothing);
    });
  });

  test("whatever reads the queue finds only what is still to be sent", async () => {
    await withFixture(async (fixture) => {
      const thread = await matterThread(fixture);
      await letColleagueWrite(fixture, thread, "member");
      const leaves = await enqueueAs(fixture, thread, "colleague", "Moje");
      const taken = await enqueueAs(fixture, thread, "owner", "Zpět");
      await placeHold(fixture);
      // The text a server sends that knows the queue's table alone.
      const read = async () => {
        const next = await fixture.db.execute(sql`
          SELECT q.id, q.revision, q.user_id FROM chat_queued_messages q
          WHERE q.id = (
              SELECT n.id FROM chat_queued_messages n
              WHERE n.thread_id = ${thread.threadId}
              ORDER BY COALESCE(
                extract(epoch FROM COALESCE(
                  n.computer_wait_ended_at,
                  (SELECT now() FROM chat_queue_holds h
                   WHERE h.thread_id = n.thread_id AND h.reason = 'computer-away')
                ) - n.computer_wait_started_at) * 1000
                  >= ${CHAT_QUEUE_COMPUTER_AWAY_HOLD_MS}, false), n.position
              LIMIT 1
            )
            AND NOT EXISTS (
              SELECT 1 FROM chat_queue_holds h
              WHERE h.thread_id = ${thread.threadId}
            )
        `);
        const all = await fixture.db.execute(sql`
          SELECT id FROM chat_queued_messages
          WHERE thread_id = ${thread.threadId} ORDER BY position
        `);
        return [next, all].map((rows) =>
          executedRows(rows).map((row) =>
            isRecord(row) ? row["id"] : panic("The queue returned no row"),
          ),
        );
      };
      expect(await read()).toEqual([[leaves.id], [leaves.id, taken.id]]);

      await leaveAs(fixture, thread, "colleague");
      expect(await read()).toEqual([[taken.id], [taken.id]]);
      await callAs(fixture, "owner", QUEUED_ROUTE, cancelQueuedChatMessage, {
        params: { threadId: thread.threadId, messageId: taken.id },
        query: { files: QUEUED_MESSAGE_FILES_ON_REMOVE.delete, revision: 0 },
      });
      expect(await read()).toEqual([[], []]);
      expect(await keptOfQueue(fixture, thread)).toHaveLength(2);
    });
  });

  test("kept messages of a chat in use leave those of other chats to go", async () => {
    await withFixture(async (fixture) => {
      const inUse = await matterThread(fixture);
      const free = await matterThread(fixture);
      const ended = (thread: Thread, count: number, daysAgo: number) =>
        Array.from({ length: count }, (_, index) => {
          const send = queuedSend("Moje");
          return {
            messageId: send.message.id,
            organizationId: fixture.organizationId,
            userId: fixture.people.owner,
            workspaceId: fixture.matter,
            threadId: thread.threadId,
            position: index + 1,
            request: send,
            revision: 0,
            uploadedFileIds: [],
            filesOnRemove: QUEUED_MESSAGE_FILES_ON_REMOVE.delete,
            createdAt,
            updatedAt: createdAt,
            endedAt: sql`now() - make_interval(days => ${daysAgo}::int)`,
          };
        });
      // More than one run deletes of several chats, and all of them older.
      await fixture.db
        .insert(chatKeptQueuedMessages)
        .values(ended(inUse, 201, 2));
      await fixture.db.insert(chatKeptQueuedMessages).values(ended(free, 1, 1));
      const cleanUp = async () =>
        await deleteReleasedQueuedMessages(asTestRaw<SchedulerDb>(fixture.db), {
          source: "test",
        });
      const left = async (thread: Thread) =>
        (await keptOfQueue(fixture, thread)).length;

      await fixture.db.transaction(async (tx) => {
        await tx
          .select({ id: chatThreads.id })
          .from(chatThreads)
          .where(eq(chatThreads.id, inUse.threadId))
          .for("update");
        expect(await cleanUp()).toBe(1);
      });
      expect(await left(inUse)).toBe(201);
      expect(await left(free)).toBe(0);
      // What is kept of one chat goes as a whole, however much it is.
      expect(await cleanUp()).toBe(201);
      expect(await left(inUse)).toBe(0);

      await fixture.db
        .insert(chatKeptQueuedMessages)
        .values([...ended(inUse, 150, 2), ...ended(free, 100, 1)]);
      expect(await cleanUp()).toBe(150);
      expect([await left(inUse), await left(free)]).toEqual([0, 100]);
      expect(await cleanUp()).toBe(100);
    });
  });
};

if (!databaseUrl || !runPostgresTests) {
  describe.skip("chat thread shares (postgres)", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {});
  });
} else {
  describe("chat thread shares (postgres)", () => {
    test("a named colleague reads the thread, its messages and revisions; an organization member on the same matter it is not shared with reads nothing", async () => {
      await withFixture(async (fixture) => {
        const thread = await matterThread(fixture);
        // The bystander can open the matter, so only the share separates them.
        await assign(fixture, "bystander", fixture.matter);

        expect(await share(fixture, thread, "colleague", "view")).toMatchObject(
          { role: "view" },
        );

        expect(await readThread(fixture, "colleague", thread)).toMatchObject({
          access: { type: "participant", role: "view" },
          messages: [
            expect.objectContaining({ role: "user" }),
            expect.objectContaining({ id: thread.answerId, edited: true }),
          ],
        });
        const colleague = await visibleRows(fixture, "colleague", thread);
        expect(colleague.threads).toHaveLength(1);
        expect(colleague.messages).toHaveLength(2);
        expect(colleague.revisions).toHaveLength(1);

        expect(await readThread(fixture, "bystander", thread)).toMatchObject({
          code: 404,
        });
        expect(await visibleRows(fixture, "bystander", thread)).toEqual({
          threads: [],
          messages: [],
          revisions: [],
          turns: [],
          toolGrants: [],
        });

        expect(await readThread(fixture, "owner", thread)).toMatchObject({
          access: { type: "owner" },
        });
      });
    });

    test("the owner's per-person chat state stays invisible to a participant, who follows the thread's turns", async () => {
      await withFixture(async (fixture) => {
        const thread = await matterThread(fixture);
        await share(fixture, thread, "colleague", "view");

        const owner = await visibleRows(fixture, "owner", thread);
        const colleague = await visibleRows(fixture, "colleague", thread);
        // The probe reaches rows that exist: the owner sees both kinds.
        expect(owner.turns).toHaveLength(1);
        expect(owner.toolGrants).toHaveLength(1);
        expect(colleague.messages).toHaveLength(2);
        // Which turn runs is what a reader follows the answer by.
        expect(colleague.turns).toEqual(owner.turns);
        expect(colleague.toolGrants).toEqual([]);
      });
    });

    test("the thread list marks a thread shared with the reader and its role", async () => {
      await withFixture(async (fixture) => {
        const thread = await matterThread(fixture);
        await share(fixture, thread, "colleague", "view");
        const listOf = async (person: Person) => {
          const listed = await getThreads.handler(
            asTestRaw<Parameters<typeof getThreads.handler>[0]>(
              contextOf(fixture, person, "/v1/chat/threads", {
                query: { limit: 50 },
              }),
            ),
          );
          if ("code" in listed) {
            return panic(`The thread list refused: ${String(listed.code)}`);
          }
          return listed.workspaces.flatMap((group) => group.threads);
        };

        expect(await listOf("colleague")).toEqual([
          expect.objectContaining({
            id: thread.threadId,
            access: {
              type: "participant",
              role: "view",
              owner: expect.objectContaining({
                type: "member",
                id: fixture.people.owner,
              }),
              via: "member",
            },
            pinState: "unpinned",
            // The reader's own marker: they have not read its answer yet.
            readState: "unread",
          }),
        ]);
        expect(await listOf("owner")).toEqual([
          expect.objectContaining({
            id: thread.threadId,
            access: { type: "owner", sharing: "shared" },
          }),
        ]);
        expect(await listOf("bystander")).toEqual([]);
      });
    });

    test("leaving the organization deletes the shares naming the person, so rejoining restores none of them", async () => {
      await withFixture(async (fixture) => {
        const thread = await matterThread(fixture);
        await share(fixture, thread, "colleague", "view");
        const membership = async () =>
          (
            await fixture.db
              .select({ id: member.id })
              .from(member)
              .where(
                and(
                  eq(member.organizationId, fixture.organizationId),
                  eq(member.userId, fixture.people.colleague),
                ),
              )
          ).at(0) ?? panic("The colleague's membership was not seeded");
        const { id: memberId } = await membership();

        await fixture.db.transaction(async (tx) => {
          await removeOrganizationMemberInTransaction(tx, {
            organizationId: fixture.organizationId,
            userId: fixture.people.colleague,
            memberId,
            actor: { type: "user", userId: fixture.people.owner },
          });
        });
        expect(await sharesOf(fixture, thread)).toEqual([]);

        // Rejoining, even onto the thread's matter, grants nothing by itself.
        await fixture.db.insert(member).values({
          id: mintAuthProviderIdValue(),
          organizationId: fixture.organizationId,
          userId: fixture.people.colleague,
          role: "member",
          createdAt,
        });
        await assign(fixture, "colleague", fixture.matter);
        expect(await visibleRows(fixture, "colleague", thread)).toMatchObject({
          threads: [],
          messages: [],
          revisions: [],
        });
        expect(await readThread(fixture, "colleague", thread)).toMatchObject({
          code: 404,
        });
        expect(await listedShares(fixture, thread)).toMatchObject({
          participants: [],
          matterShare: null,
        });
      });
    });

    test("a member of another organization cannot be named", async () => {
      await withFixture(async (fixture) => {
        const thread = await matterThread(fixture);
        expect(await share(fixture, thread, "outsider", "view")).toMatchObject(
          refusal(400, CHAT_THREAD_SHARE_REFUSAL_CODE.inviteeNotMember),
        );
        expect(await sharesOf(fixture, thread)).toEqual([]);
      });
    });

    test("a pinned matter is required for sharing and only counted when the owner cannot open it", async () => {
      await withFixture(async (fixture) => {
        const thread = await matterThread(fixture);
        await fixture.db
          .update(chatThreads)
          .set({ contextMatterIds: [fixture.otherMatter] })
          .where(eq(chatThreads.id, thread.threadId));
        expect(await listedShares(fixture, thread)).toMatchObject({
          requiredMatters: {
            visible: [{ id: fixture.matter }, { id: fixture.otherMatter }],
            unavailableCount: 0,
          },
        });
        expect(await share(fixture, thread, "colleague", "view")).toMatchObject(
          refusal(400, CHAT_THREAD_SHARE_REFUSAL_CODE.inviteeLacksMatterAccess),
        );
        await unassign(fixture, "owner", fixture.otherMatter);
        expect(await listedShares(fixture, thread)).toEqual({
          participants: [],
          matterShare: null,
          requiredMatters: {
            visible: [
              { id: fixture.matter, name: "Novák v. Stavby Brno", color: null },
            ],
            unavailableCount: 1,
          },
        });
      });
    });

    test("a share is refused while the colleague cannot open a matter the thread draws on, and names that matter", async () => {
      await withFixture(async (fixture) => {
        const thread = await seedThread(fixture, {
          workspaceId: fixture.matter,
          dataWorkspaceIds: [fixture.matter, fixture.otherMatter],
          title: "Vady díla a kupní smlouva",
        });
        // A past source still counts after it is unpinned. The primary also
        // occurs in the data scope and must appear only once.
        expect(await listedShares(fixture, thread)).toMatchObject({
          requiredMatters: {
            visible: [
              { id: fixture.matter, name: "Novák v. Stavby Brno", color: null },
              {
                id: fixture.otherMatter,
                name: "Kupní smlouva Holešovice",
                color: null,
              },
            ],
            unavailableCount: 0,
          },
        });
        const refused = await share(fixture, thread, "colleague", "view");
        // One matcher: Bun's toMatchObject writes the matchers it used into
        // the received object, so a second look at it would see those.
        expect(refused).toMatchObject({
          code: 400,
          response: {
            code: CHAT_THREAD_SHARE_REFUSAL_CODE.inviteeLacksMatterAccess,
            message: expect.stringContaining("Kupní smlouva Holešovice"),
            // The same matter as data, for the client to word the refusal.
            matters: [
              { id: fixture.otherMatter, name: "Kupní smlouva Holešovice" },
            ],
          },
        });
        expect(await sharesOf(fixture, thread)).toEqual([]);

        await assign(fixture, "colleague", fixture.otherMatter);
        expect(await share(fixture, thread, "colleague", "view")).toMatchObject(
          { role: "view" },
        );
      });
    });

    test("access ends the moment the share is removed, and while the participant cannot open a matter the thread draws on", async () => {
      await withFixture(async (fixture) => {
        const thread = await seedThread(fixture, {
          workspaceId: fixture.matter,
          dataWorkspaceIds: [fixture.matter, fixture.otherMatter],
          title: "Vady díla a kupní smlouva",
        });
        await assign(fixture, "colleague", fixture.otherMatter);
        await share(fixture, thread, "colleague", "view");
        expect(
          (await visibleRows(fixture, "colleague", thread)).messages,
        ).toHaveLength(2);

        // Losing a matter whose content the thread holds hides it at once.
        await unassign(fixture, "colleague", fixture.otherMatter);
        expect(await visibleRows(fixture, "colleague", thread)).toMatchObject({
          threads: [],
          messages: [],
          revisions: [],
        });
        await assign(fixture, "colleague", fixture.otherMatter);
        expect(
          (await visibleRows(fixture, "colleague", thread)).threads,
        ).toHaveLength(1);

        // Losing the thread's own matter hides its messages and revisions
        // too, not only the thread row.
        await unassign(fixture, "colleague", fixture.matter);
        expect(await visibleRows(fixture, "colleague", thread)).toMatchObject({
          threads: [],
          messages: [],
          revisions: [],
        });
        await assign(fixture, "colleague", fixture.matter);

        expect(
          await removeChatThreadParticipant.handler(
            asTestRaw<
              Parameters<typeof removeChatThreadParticipant.handler>[0]
            >(
              contextOf(
                fixture,
                "owner",
                "/v1/chat/threads/:threadId/shares/members/:userId",
                {
                  params: {
                    threadId: thread.threadId,
                    userId: fixture.people.colleague,
                  },
                },
              ),
            ),
          ),
        ).toEqual({ removed: true });
        expect(await visibleRows(fixture, "colleague", thread)).toMatchObject({
          threads: [],
          messages: [],
          revisions: [],
        });
        expect(await readThread(fixture, "colleague", thread)).toMatchObject({
          code: 404,
        });
      });
    });

    test("a participant cannot change the thread: write routes refuse and row policies keep it unchanged", async () => {
      await withFixture(async (fixture) => {
        const thread = await matterThread(fixture);
        await share(fixture, thread, "colleague", "view");
        const params = { threadId: thread.threadId };
        const query = { workspaceId: thread.workspaceId };

        expect(
          await renameThread.handler(
            asTestRaw<Parameters<typeof renameThread.handler>[0]>(
              contextOf(
                fixture,
                "colleague",
                "/v1/chat/threads/:threadId/title",
                {
                  params,
                  query,
                  body: { title: "Přejmenováno" },
                },
              ),
            ),
          ),
        ).toMatchObject({ code: 404 });
        expect(
          await updateChatThreadPinState.handler(
            asTestRaw<Parameters<typeof updateChatThreadPinState.handler>[0]>(
              contextOf(
                fixture,
                "colleague",
                "/v1/chat/threads/:threadId/pin-state",
                { params, query, body: { pinState: "pinned" } },
              ),
            ),
          ),
          // A reader's pin is their own; the owner's stays as it was.
        ).toEqual({ pinState: "pinned" });
        expect(
          (
            await fixture.db
              .select({ pinnedAt: chatThreads.pinnedAt })
              .from(chatThreads)
              .where(eq(chatThreads.id, thread.threadId))
          ).at(0),
        ).toEqual({ pinnedAt: null });
        expect(
          await deleteThread.handler(
            asTestRaw<Parameters<typeof deleteThread.handler>[0]>(
              contextOf(fixture, "colleague", "/v1/chat/threads/:threadId", {
                params,
                query,
              }),
            ),
          ),
        ).toMatchObject(refusal(403, CHAT_THREAD_SHARE_REFUSAL_CODE.ownerOnly));

        const colleagueDb = safeDbOf(fixture, "colleague");
        const updated = await colleagueDb(
          async (tx) =>
            await tx
              .update(chatThreads)
              .set({ title: "Přejmenováno" })
              .where(eq(chatThreads.id, thread.threadId))
              .returning({ id: chatThreads.id }),
        );
        expect(Result.isOk(updated) ? updated.value : "failed").toEqual([]);
        const editedMessages = await colleagueDb(
          async (tx) =>
            await tx
              .update(chatMessages)
              .set({ revision: 7 })
              .where(eq(chatMessages.threadId, thread.threadId))
              .returning({ id: chatMessages.id }),
        );
        expect(
          Result.isOk(editedMessages) ? editedMessages.value : "failed",
        ).toEqual([]);
        const deletedMessages = await colleagueDb(
          async (tx) =>
            await tx
              .delete(chatMessages)
              .where(eq(chatMessages.threadId, thread.threadId))
              .returning({ id: chatMessages.id }),
        );
        expect(
          Result.isOk(deletedMessages) ? deletedMessages.value : "failed",
        ).toEqual([]);
        const sent = await colleagueDb(
          async (tx) =>
            await tx.insert(chatMessages).values({
              threadId: thread.threadId,
              workspaceId: thread.workspaceId,
              userId: fixture.people.colleague,
              role: "user",
              content: toPersistedChatMessageContentV3({
                data: [{ type: "text", content: "Doplňuji dotaz." }],
              }),
            }),
        );
        expect(Result.isError(sent)).toBe(true);
        const revised = await colleagueDb(
          async (tx) =>
            await tx.insert(chatMessageRevisions).values({
              messageId: thread.answerId,
              threadId: thread.threadId,
              workspaceId: thread.workspaceId,
              revision: 1,
              content: toPersistedChatMessageContentV3({
                data: [{ type: "text", content: "Upraveno." }],
              }),
              edit: { type: "format", format: "bold", start: 0, end: 4 },
              createdBy: fixture.people.colleague,
            }),
        );
        expect(Result.isError(revised)).toBe(true);

        const [stored] = await fixture.db
          .select({ title: chatThreads.title, pinnedAt: chatThreads.pinnedAt })
          .from(chatThreads)
          .where(eq(chatThreads.id, thread.threadId));
        expect(stored).toEqual({
          title: "Vady díla: promlčení",
          pinnedAt: null,
        });
        // Revisions force row security on every role, so the owner counts
        // what is stored.
        const storedRows = await visibleRows(fixture, "owner", thread);
        expect(storedRows.messages).toHaveLength(2);
        expect(storedRows.revisions).toHaveLength(1);
      });
    });

    test("the owner-only share routes refuse a participant as owner-only and a stranger as not found", async () => {
      await withFixture(async (fixture) => {
        const thread = await matterThread(fixture);
        await assign(fixture, "bystander", fixture.matter);
        await share(fixture, thread, "colleague", "view");
        const ownerOnly = refusal(
          403,
          CHAT_THREAD_SHARE_REFUSAL_CODE.ownerOnly,
        );
        const params = { threadId: thread.threadId };

        expect(
          await share(fixture, thread, "bystander", "view", "colleague"),
        ).toMatchObject(ownerOnly);
        expect(
          await shareWithMatter(fixture, thread, "view", "colleague"),
        ).toMatchObject(ownerOnly);
        expect(
          await listChatThreadShares.handler(
            asTestRaw<Parameters<typeof listChatThreadShares.handler>[0]>(
              contextOf(
                fixture,
                "colleague",
                "/v1/chat/threads/:threadId/shares",
                {
                  params,
                },
              ),
            ),
          ),
        ).toMatchObject(ownerOnly);
        expect(
          await removeChatThreadMatterShare.handler(
            asTestRaw<
              Parameters<typeof removeChatThreadMatterShare.handler>[0]
            >(
              contextOf(
                fixture,
                "colleague",
                "/v1/chat/threads/:threadId/shares/matter",
                { params },
              ),
            ),
          ),
        ).toMatchObject(ownerOnly);
        expect(
          await listChatThreadShares.handler(
            asTestRaw<Parameters<typeof listChatThreadShares.handler>[0]>(
              contextOf(
                fixture,
                "bystander",
                "/v1/chat/threads/:threadId/shares",
                {
                  params,
                },
              ),
            ),
          ),
        ).toMatchObject({ code: 404 });
        expect(await sharesOf(fixture, thread)).toEqual([
          {
            targetKind: "member",
            userId: fixture.people.colleague,
            role: "view",
          },
        ]);
      });
    });

    test("a matter share covers whoever can open the matter, as they gain or lose it, without rows of its own", async () => {
      await withFixture(async (fixture) => {
        const thread = await matterThread(fixture);
        expect(await shareWithMatter(fixture, thread, "view")).toMatchObject({
          role: "view",
        });

        expect(await readThread(fixture, "colleague", thread)).toMatchObject({
          access: { type: "participant", role: "view" },
        });
        expect(
          (await visibleRows(fixture, "bystander", thread)).threads,
        ).toEqual([]);

        await assign(fixture, "bystander", fixture.matter);
        expect(await readThread(fixture, "bystander", thread)).toMatchObject({
          access: { type: "participant", role: "view" },
        });
        expect(
          (await visibleRows(fixture, "bystander", thread)).messages,
        ).toHaveLength(2);

        await unassign(fixture, "bystander", fixture.matter);
        expect(await visibleRows(fixture, "bystander", thread)).toMatchObject({
          threads: [],
          messages: [],
          revisions: [],
        });
        expect(await sharesOf(fixture, thread)).toEqual([
          { targetKind: "matter", userId: null, role: "view" },
        ]);
      });
    });

    test("the data scope of every matter the thread draws on still applies to each reader of a matter share", async () => {
      await withFixture(async (fixture) => {
        const thread = await seedThread(fixture, {
          workspaceId: fixture.matter,
          dataWorkspaceIds: [fixture.matter, fixture.otherMatter],
          title: "Vady díla a kupní smlouva",
        });
        await shareWithMatter(fixture, thread, "view");
        expect(await visibleRows(fixture, "colleague", thread)).toMatchObject({
          threads: [],
          messages: [],
        });
        await assign(fixture, "colleague", fixture.otherMatter);
        expect(
          (await visibleRows(fixture, "colleague", thread)).messages,
        ).toHaveLength(2);
      });
    });

    test("a person covered by a named share and the matter share reads the thread once with its role, and keeps it through the matter share alone", async () => {
      await withFixture(async (fixture) => {
        const thread = await matterThread(fixture);
        await share(fixture, thread, "colleague", "view");
        await shareWithMatter(fixture, thread, "view");
        expect(await readThread(fixture, "colleague", thread)).toMatchObject({
          access: { type: "participant", role: "view" },
        });

        expect(
          await removeChatThreadParticipant.handler(
            asTestRaw<
              Parameters<typeof removeChatThreadParticipant.handler>[0]
            >(
              contextOf(
                fixture,
                "owner",
                "/v1/chat/threads/:threadId/shares/members/:userId",
                {
                  params: {
                    threadId: thread.threadId,
                    userId: fixture.people.colleague,
                  },
                },
              ),
            ),
          ),
        ).toEqual({ removed: true });
        // The named share is gone; the matter share alone still covers them.
        expect(await sharesOf(fixture, thread)).toEqual([
          { targetKind: "matter", userId: null, role: "view" },
        ]);
        expect(await readThread(fixture, "colleague", thread)).toMatchObject({
          access: { type: "participant", role: "view" },
        });
      });
    });

    test("a reader through a share must reach every matter the owner pinned", async () => {
      await withFixture(async (fixture) => {
        const thread = await matterThread(fixture);
        // Pinned before the thread is shared: once it is, no pin may name a
        // matter someone it is shared with cannot open.
        await assign(fixture, "colleague", fixture.otherMatter);
        await fixture.db
          .update(chatThreads)
          .set({ contextMatterIds: [fixture.otherMatter] })
          .where(eq(chatThreads.id, thread.threadId));
        await share(fixture, thread, "colleague", "view");
        await shareWithMatter(fixture, thread, "view");
        // The colleague loses the pinned matter.
        await unassign(fixture, "colleague", fixture.otherMatter);

        expect(await visibleRows(fixture, "colleague", thread)).toMatchObject({
          threads: [],
          messages: [],
          revisions: [],
        });
        expect(await readThread(fixture, "colleague", thread)).toMatchObject({
          code: 404,
        });
        expect(await readThread(fixture, "owner", thread)).toMatchObject({
          contextMatterIds: [fixture.otherMatter],
        });

        await assign(fixture, "colleague", fixture.otherMatter);
        expect(await readThread(fixture, "colleague", thread)).toMatchObject({
          access: { type: "participant", role: "view" },
          contextMatterIds: [fixture.otherMatter],
        });
      });
    });

    test("a new share must name someone who can open the matters the owner pinned", async () => {
      await withFixture(async (fixture) => {
        const thread = await matterThread(fixture);
        await fixture.db
          .update(chatThreads)
          .set({ contextMatterIds: [fixture.otherMatter] })
          .where(eq(chatThreads.id, thread.threadId));
        expect(await share(fixture, thread, "colleague", "view")).toMatchObject(
          refusal(400, CHAT_THREAD_SHARE_REFUSAL_CODE.inviteeLacksMatterAccess),
        );
        expect(await sharesOf(fixture, thread)).toEqual([]);
      });
    });

    test("a thread outside any matter cannot be shared with one", async () => {
      await withFixture(async (fixture) => {
        const thread = await seedThread(fixture, {
          workspaceId: null,
          dataWorkspaceIds: [],
          title: "Obecný dotaz",
        });
        expect(await shareWithMatter(fixture, thread, "view")).toMatchObject(
          refusal(400, CHAT_THREAD_SHARE_REFUSAL_CODE.threadHasNoMatter),
        );
        expect(await sharesOf(fixture, thread)).toEqual([]);
      });
    });

    test("a named participant can leave; a reader covered only by the matter share cannot", async () => {
      await withFixture(async (fixture) => {
        const thread = await matterThread(fixture);
        await assign(fixture, "bystander", fixture.matter);
        await share(fixture, thread, "colleague", "view");
        await shareWithMatter(fixture, thread, "view");
        const leave = async (person: Person) =>
          await leaveChatThread.handler(
            asTestRaw<Parameters<typeof leaveChatThread.handler>[0]>(
              contextOf(
                fixture,
                person,
                "/v1/chat/threads/:threadId/shares/me",
                {
                  params: { threadId: thread.threadId },
                },
              ),
            ),
          );

        expect(await leave("bystander")).toMatchObject(
          refusal(409, CHAT_THREAD_SHARE_REFUSAL_CODE.matterShareCannotBeLeft),
        );
        expect(await leave("colleague")).toEqual({ left: true });
        expect(await sharesOf(fixture, thread)).toEqual([
          { targetKind: "matter", userId: null, role: "view" },
        ]);
      });
    });

    test("every change to a thread's shares leaves one audit entry naming the change", async () => {
      await withFixture(async (fixture) => {
        const thread = await matterThread(fixture);
        await share(fixture, thread, "colleague", "view");
        await shareWithMatter(fixture, thread, "view");
        await removeChatThreadMatterShare.handler(
          asTestRaw<Parameters<typeof removeChatThreadMatterShare.handler>[0]>(
            contextOf(
              fixture,
              "owner",
              "/v1/chat/threads/:threadId/shares/matter",
              { params: { threadId: thread.threadId } },
            ),
          ),
        );
        await leaveChatThread.handler(
          asTestRaw<Parameters<typeof leaveChatThread.handler>[0]>(
            contextOf(
              fixture,
              "colleague",
              "/v1/chat/threads/:threadId/shares/me",
              { params: { threadId: thread.threadId } },
            ),
          ),
        );

        const entries = await fixture.db
          .select({
            userId: auditLogs.userId,
            changes: auditLogs.changes,
            metadata: auditLogs.metadata,
          })
          .from(auditLogs)
          .where(
            and(
              eq(auditLogs.organizationId, fixture.organizationId),
              eq(auditLogs.resourceId, thread.threadId),
            ),
          )
          .orderBy(auditLogs.createdAt);
        expect(
          entries.map(({ userId, changes, metadata }) => ({
            userId,
            role: changes?.["participantRole"],
            event: metadata?.["shareEvent"],
            target: metadata?.["shareTarget"],
          })),
        ).toEqual([
          {
            userId: fixture.people.owner,
            role: { old: null, new: "view" },
            event: "shared",
            target: "member",
          },
          {
            userId: fixture.people.owner,
            role: { old: null, new: "view" },
            event: "shared",
            target: "matter",
          },
          {
            userId: fixture.people.owner,
            role: { old: "view", new: null },
            event: "removed",
            target: "matter",
          },
          {
            userId: fixture.people.colleague,
            role: { old: "view", new: null },
            event: "left",
            target: "member",
          },
        ]);
      });
    });
  });

  describe("co-working in a shared chat thread (postgres)", coworkTests);
  describe(
    "acting on another co-worker's turn and queued messages (postgres)",
    turnActionsTests,
  );
  describe(
    "what a turn of a shared thread draws on (postgres)",
    contextModeTests,
  );
  describe(
    "ending a co-worker's part of a shared thread (postgres)",
    endingTests,
  );
  describe("a rewritten message of a shared thread (postgres)", rewriteTests);
  describe("editing an answer of a shared thread (postgres)", answerEditTests);
  describe("after co-working is taken away (postgres)", revokedCoworkTests);
  describe(
    "a queued message whose sender may no longer write (postgres)",
    endedQueueTests,
  );
}

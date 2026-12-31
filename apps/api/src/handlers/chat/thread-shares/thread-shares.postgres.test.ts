import { panic, Result } from "better-result";
import { describe, expect, mock, spyOn, test } from "bun:test";
import { and, eq, inArray } from "drizzle-orm";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import { REALTIME_EVENT_TYPE } from "@stll/api-contract";
import {
  CHAT_QUEUE_ERROR_CODE,
  CHAT_QUEUE_HOLD_REASON,
  CHAT_QUEUE_PER_SENDER_LIMIT,
} from "@stll/api-contract/chat-queue";
import {
  CHAT_THREAD_SHARE_REFUSAL_CODE,
  type ChatThreadParticipantRole,
} from "@stll/api-contract/chat-thread-shares";

import { member, organization, user } from "@/api/db/auth-schema";
import {
  auditLogs,
  chatMessageRevisions,
  chatMessageRewrites,
  chatMessages,
  chatMessageSearchDocuments,
  chatQueuedMessages,
  chatThreads,
  chatThreadShares,
  chatToolGrants,
  chatTurns,
  ORGANIZATION_ACCESS_STATE,
  organizationAccessStates,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { createMembershipSafeDb, markRlsDatabase } from "@/api/db/scoped";
import { toPersistedChatMessageContentV3 } from "@/api/handlers/chat/chat-message-parts";
import { createForkThread } from "@/api/handlers/chat/fork/create";
import getChatMessage from "@/api/handlers/chat/messages/get";
import getMessages from "@/api/handlers/chat/messages/list";
import revertMessageRevision from "@/api/handlers/chat/messages/revisions/revert";
import getMessageRewrite from "@/api/handlers/chat/messages/rewrites/get";
import cancelQueuedChatMessage from "@/api/handlers/chat/queue/cancel";
import enqueueChatMessage from "@/api/handlers/chat/queue/enqueue";
import pauseChatQueue from "@/api/handlers/chat/queue/pause";
import readChatQueue from "@/api/handlers/chat/queue/read";
import replaceQueuedChatMessage from "@/api/handlers/chat/queue/replace";
import resumeChatQueue from "@/api/handlers/chat/queue/resume";
import { readThreadValidationState } from "@/api/handlers/chat/send-message-thread";
import leaveChatThread from "@/api/handlers/chat/thread-shares/leave";
import listChatThreadShares from "@/api/handlers/chat/thread-shares/list";
import removeChatThreadMatterShare from "@/api/handlers/chat/thread-shares/matter-share-remove";
import setChatThreadMatterShare from "@/api/handlers/chat/thread-shares/matter-share-set";
import removeChatThreadParticipant from "@/api/handlers/chat/thread-shares/remove";
import { keepChatMessageRewriteOnTx } from "@/api/handlers/chat/thread-shares/rewrites";
import changeChatThreadParticipantRole from "@/api/handlers/chat/thread-shares/role";
import shareChatThread from "@/api/handlers/chat/thread-shares/share";
import deleteThread from "@/api/handlers/chat/threads/delete";
import getThreads from "@/api/handlers/chat/threads/list";
import updateChatThreadPinState from "@/api/handlers/chat/threads/pin-state/update";
import renameThread from "@/api/handlers/chat/threads/rename";
import answerTurnRequest from "@/api/handlers/chat/turns/answer-request";
import cancelTurn from "@/api/handlers/chat/turns/cancel";
import steerTurn from "@/api/handlers/chat/turns/steer";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import { createAuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  PERSONAL_CONTEXT_INPUTS,
  personalContextAllowed,
  type PersonalContextInput,
} from "@/api/lib/chat/thread-context-mode";
import { readChatQueueGateOnTx } from "@/api/lib/db/chat-queue-gate";
import { removeOrganizationMemberInTransaction } from "@/api/lib/member-assignment-offboarding";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import * as sseModule from "@/api/lib/sse";
import { memberReachableMatterIds } from "@/api/lib/workspaces/authorized-workspace-ids";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { createTestOrgAISettingsGetter } from "@/api/tests/helpers/handler-context";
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
  test("a copied message is answered without saying that it is one or who wrote it, to its owner and to whoever the thread is shared with", async () => {
    await withFixture(async (fixture) => {
      const thread = await coworkedThread(fixture);
      const author = fixture.people.bystander;
      const marked = await fixture.db
        .update(chatMessages)
        .set({ origin: "copied", authorUserId: author })
        .where(eq(chatMessages.threadId, thread.threadId))
        .returning({ id: chatMessages.id });
      expect(marked).toHaveLength(2);

      const answers = [
        await callAs(fixture, "owner", ANSWER_ROUTE, getChatMessage, {
          params: { threadId: thread.threadId, messageId: thread.answerId },
        }),
        await readThread(fixture, "owner", thread),
        await readThread(fixture, "colleague", thread),
      ];
      for (const answer of answers) {
        const sent = JSON.stringify(answer);
        expect(sent).toContain(thread.answerId);
        expect(sent).not.toContain(author);
        expect(sent).not.toMatch(/"(?:origin|authorUserId)"/u);
      }
    });
  });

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
}

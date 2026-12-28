import { panic, Result } from "better-result";
import { describe, expect, mock, spyOn, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";
import * as v from "valibot";

import { CHAT_THREAD_NOT_FOUND_ERROR_CODE } from "@stll/api-contract";
import { CHAT_THREAD_SHARE_REFUSAL_CODE } from "@stll/api-contract/chat-thread-shares";
import { LEGAL_HOLD_ACTIVE } from "@stll/api-contract/legal-holds";
import { waitForExternalState } from "@stll/property-testing/external-state";

import { member, organization, user } from "@/api/db/auth-schema";
import {
  auditLogs,
  chatMessages,
  chatThreads,
  chatThreadShares,
  chatTurns,
  commentMentions,
  comments,
  legalHolds,
  notifications,
  ORGANIZATION_ACCESS_STATE,
  organizationAccessStates,
  owedWork,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { createMembershipSafeDb, markRlsDatabase } from "@/api/db/scoped";
import { toPersistedChatMessageContentV3 } from "@/api/handlers/chat/chat-message-parts";
import createThreadComment from "@/api/handlers/chat/comments/create";
import createThreadCommentSharing from "@/api/handlers/chat/comments/create-sharing";
import deleteThreadComment from "@/api/handlers/chat/comments/delete";
import listThreadComments from "@/api/handlers/chat/comments/list";
import listThreadPeople from "@/api/handlers/chat/comments/people";
import updateThreadComment from "@/api/handlers/chat/comments/update";
import setChatThreadMatterShare from "@/api/handlers/chat/thread-shares/matter-share-set";
import removeChatThreadParticipant from "@/api/handlers/chat/thread-shares/remove";
import shareChatThread from "@/api/handlers/chat/thread-shares/share";
import listNotifications from "@/api/handlers/notifications/list";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import { unwrapStatus } from "@/api/http/status";
import { createAuditRecorder } from "@/api/lib/audit-log";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { runReaderWriteOnLockedThreadOnTx } from "@/api/lib/db/chat-reader-write";
import { readChatThreadPeopleOnTx } from "@/api/lib/db/chat-thread-people";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { createRootMembershipScopedDb } from "@/api/lib/root-scoped-db";
import { OWED_WORKS } from "@/api/lib/scheduler/tasks/owed-work";
import type { SchedulerDb } from "@/api/lib/scheduler/types";
import { lockLegalHoldOrganization } from "@/api/lib/workspaces/legal-holds/holds";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { createTestOrgAISettingsGetter } from "@/api/tests/helpers/handler-context";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import {
  getTestDb,
  releaseTestDb,
  withQueryLogger,
} from "@/api/tests/security/test-utils";

// People's comments in a chat, against the schema and its row policies: who
// reads, names, shares and is told, and when that ends. They run on the
// in-process database everywhere, and on the migrated server in CI, where
// writes that wait for each other run too.

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";
const createdAt = new Date("2026-11-02T08:30:00.000Z");

const PEOPLE = {
  /** Owns every chat here. */
  owner: "Olga Dvořáková",
  /** On the first matter. */
  colleague: "Petr Kalina",
  /** On the first matter too. */
  reader: "Tomáš Vrba",
  /** In the organization, on no matter. */
  bystander: "Radek Šindelář",
  /** An outside collaborator on the first matter. */
  external: "Ivana Malá",
  /** In another organization only. */
  outsider: "Eva Hornová",
} as const;
type Person = keyof typeof PEOPLE;

const seedFixture = async (db: GatedTestDb) => {
  const organizationId = mintAuthProviderId<"organization">();
  const otherOrganizationId = mintAuthProviderId<"organization">();
  const people = {
    owner: mintAuthProviderId<"user">(),
    colleague: mintAuthProviderId<"user">(),
    reader: mintAuthProviderId<"user">(),
    bystander: mintAuthProviderId<"user">(),
    external: mintAuthProviderId<"user">(),
    outsider: mintAuthProviderId<"user">(),
  } satisfies Record<Person, SafeId<"user">>;
  const matter = createSafeId<"workspace">();
  const otherMatter = createSafeId<"workspace">();
  await db.transaction(async (tx) => {
    await tx.insert(organization).values(
      [organizationId, otherOrganizationId].map((id) => ({
        id,
        name: "Dvořáková Kalina advokáti",
        slug: id,
        createdAt,
      })),
    );
    await tx.insert(organizationAccessStates).values(
      [organizationId, otherOrganizationId].map((id) => ({
        organizationId: id,
        state: ORGANIZATION_ACCESS_STATE.selfManagedKeys,
      })),
    );
    await tx.insert(user).values(
      Object.entries(people).map(([key, id]) => ({
        id,
        name: Object.entries(PEOPLE).find(([name]) => name === key)?.[1] ?? key,
        email: `${id}@kancelar-dvorakova.example`,
      })),
    );
    await tx.insert(member).values(
      Object.entries(people).map(([key, userId]) => ({
        id: mintAuthProviderIdValue(),
        organizationId:
          key === "outsider" ? otherOrganizationId : organizationId,
        userId,
        role: key === "external" ? "external" : "member",
        createdAt,
      })),
    );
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
      { workspaceId: matter, userId: people.external },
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

type FixtureOptions = {
  /** How long the first change waits for the chat, instead of the default. */
  firstWaitMs?: number;
};

const runOnFixture = async (
  db: GatedTestDb,
  run: (fixture: Fixture) => Promise<void>,
  { firstWaitMs }: FixtureOptions = {},
) => {
  const fixture = await seedFixture(db);
  const waits = firstWaitMs === undefined ? [] : [{ waitMs: firstWaitMs }];
  // The reads a member's connection cannot make run on this database.
  const root = await import("@/api/db/root");
  const peopleRead = spyOn(root, "readChatThreadPeople").mockImplementation(
    async (options) =>
      await db.transaction(
        async (tx) => await readChatThreadPeopleOnTx({ ...options, tx }),
      ),
  );
  const readersRead = spyOn(root, "readChatThreadReaders").mockImplementation(
    async () => await Promise.resolve([]),
  );
  // PostgreSQL alone tells the owner connection from the reader's role.
  const lockedWrite = spyOn(
    root,
    "runReaderWriteOnLockedThread",
  ).mockImplementation(
    async (write) =>
      await db.transaction(
        async (tx) =>
          await runReaderWriteOnLockedThreadOnTx({
            ...write,
            ...waits.shift(),
            tx: testTransaction(tx),
          }),
      ),
  );
  // Work owed is run by hand below, as the scheduler would.
  const startedWork = spyOn(root, "runOwnerOwedWork").mockImplementation(
    asTestRaw<typeof root.runOwnerOwedWork>(
      async () => await Promise.resolve(),
    ),
  );
  try {
    await run(fixture);
  } finally {
    peopleRead.mockRestore();
    readersRead.mockRestore();
    startedWork.mockRestore();
    lockedWrite.mockRestore();
    mock.restore();
    await db
      .delete(legalHolds)
      .where(eq(legalHolds.organizationId, fixture.organizationId));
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
};

const withFixture = async (
  run: (fixture: Fixture) => Promise<void>,
  options?: FixtureOptions,
) => {
  if (!runPostgresTests) {
    const db = await getTestDb();
    try {
      await runOnFixture(asTestRaw<GatedTestDb>(db), run, options);
    } finally {
      await releaseTestDb();
    }
    return;
  }
  if (!databaseUrl) {
    panic("DATABASE_URL required for chat comment tests");
  }
  await withGatedTestClients(databaseUrl, async ({ openClient }) => {
    await runOnFixture(openClient({ max: 6 }).db, run, options);
  });
};

const seedThread = async (
  fixture: Fixture,
  {
    data = [],
    workspaceId,
  }: {
    data?: SafeId<"workspace">[];
    workspaceId: SafeId<"workspace"> | null;
  },
) => {
  const threadId = createSafeId<"chatThread">();
  const questionId = createSafeId<"chatMessage">();
  const answerId = createSafeId<"chatMessage">();
  await fixture.db.insert(chatThreads).values({
    id: threadId,
    organizationId: fixture.organizationId,
    userId: fixture.people.owner,
    workspaceId,
    dataWorkspaceIds: data,
    title: "Vady díla: promlčení",
  });
  await fixture.db.insert(chatMessages).values([
    {
      id: questionId,
      threadId,
      workspaceId,
      userId: fixture.people.owner,
      role: "user",
      content: toPersistedChatMessageContentV3({
        data: [{ type: "text", content: "Jaká je promlčecí lhůta?" }],
      }),
      createdAt,
    },
    {
      id: answerId,
      threadId,
      workspaceId,
      userId: fixture.people.owner,
      role: "assistant",
      content: toPersistedChatMessageContentV3({
        data: [{ type: "text", content: "Dva roky od předání díla." }],
      }),
      createdAt: new Date("2026-11-02T08:31:00.000Z"),
    },
  ]);
  return { threadId, questionId, answerId };
};
type Thread = Awaited<ReturnType<typeof seedThread>>;

const organizationOf = (fixture: Fixture, person: Person) =>
  person === "outsider" ? fixture.otherOrganizationId : fixture.organizationId;

const safeDbOf = (fixture: Fixture, person: Person) =>
  createMembershipSafeDb(markRlsDatabase(fixture.db), {
    organizationId: organizationOf(fixture, person),
    serverValidatedWorkspaceIds: [],
    userId: fixture.people[person],
  });

const call = async (
  handler: { handler: (input: never) => unknown },
  fixture: Fixture,
  person: Person,
  route: ApiRoutePath,
  input: Record<string, unknown>,
) => {
  const organizationId = organizationOf(fixture, person);
  const request = new Request(`https://api.stella.test${route}`);
  const answered = unwrapStatus(
    await handler.handler(
      asTestRaw<never>({
        ...input,
        memberRole: sessionMemberRole(
          person === "external" ? "external" : "member",
        ),
        getOrgAISettings: createTestOrgAISettingsGetter(),
        recordAuditEvent: createAuditRecorder({
          organizationId,
          userId: fixture.people[person],
          workspaceId: null,
          request,
          server: null,
        }),
        request,
        route,
        safeDb: safeDbOf(fixture, person),
        scopedDb: createRootMembershipScopedDb(
          { organizationId, userId: fixture.people[person] },
          markRlsDatabase(fixture.db),
        ),
        session: { activeOrganizationId: organizationId },
        user: { id: fixture.people[person] },
      }),
    ),
  );
  return { status: answered.code ?? 200, value: answered.value };
};

const codeOf = ({ status, value }: { status: number; value: unknown }) => ({
  status,
  code: v.is(v.object({ code: v.string() }), value) ? value.code : null,
});

/** The words that name one person, and whom the write shares the chat with. */
const naming = (fixture: Fixture, named: Person, shareWith: Person[] = []) => {
  const name = PEOPLE[named];
  return {
    body: `Podívej se, @${name}.`,
    mentions: [
      { userId: fixture.people[named], start: 12, end: 13 + name.length },
    ],
    shareWith: shareWith.map((person) => fixture.people[person]),
  };
};
const plain = (body: string) => ({ body, mentions: [], shareWith: [] });

const write = async (
  fixture: Fixture,
  person: Person,
  thread: Thread,
  {
    shareWith,
    ...content
  }: ReturnType<typeof naming> | ReturnType<typeof plain>,
) => {
  const params = { threadId: thread.threadId, messageId: thread.answerId };
  return shareWith.length === 0
    ? await call(
        createThreadComment,
        fixture,
        person,
        "/v1/chat/threads/:threadId/messages/:messageId/comments",
        { params, body: content },
      )
    : await call(
        createThreadCommentSharing,
        fixture,
        person,
        "/v1/chat/threads/:threadId/shares/messages/:messageId/comments",
        { params, body: { ...content, shareWith } },
      );
};

const written = (answer: { status: number; value: unknown }) => {
  expect(answer).toMatchObject({ status: 200 });
  return toSafeId<"comment">(
    v.parse(v.object({ id: v.string() }), answer.value).id,
  );
};

const read = async (fixture: Fixture, person: Person, thread: Thread) => {
  const answer = await call(
    listThreadComments,
    fixture,
    person,
    "/v1/chat/threads/:threadId/comments",
    { params: { threadId: thread.threadId }, query: {} },
  );
  return answer.status === 200
    ? v
        .parse(
          v.object({
            items: v.array(
              v.object({
                body: v.string(),
                messageId: v.nullable(v.string()),
                mine: v.boolean(),
              }),
            ),
          }),
          answer.value,
        )
        .items.map(({ body }) => body)
    : codeOf(answer);
};

const share = async (fixture: Fixture, thread: Thread, person: Person) =>
  await call(
    shareChatThread,
    fixture,
    "owner",
    "/v1/chat/threads/:threadId/shares",
    {
      params: { threadId: thread.threadId },
      body: { userId: fixture.people[person], role: "view" },
    },
  );

const unshare = async (fixture: Fixture, thread: Thread, person: Person) =>
  await call(
    removeChatThreadParticipant,
    fixture,
    "owner",
    "/v1/chat/threads/:threadId/shares/members/:userId",
    {
      params: {
        threadId: thread.threadId,
        userId: fixture.people[person],
      },
    },
  );

/** Does the owed work, as the scheduler does. */
const runOwed = async (fixture: Fixture) => {
  const rows = await fixture.db
    .select()
    .from(owedWork)
    .where(eq(owedWork.organizationId, fixture.organizationId));
  for (const row of rows) {
    const done = await OWED_WORKS[row.kind].attempt(
      row,
      asTestRaw<SchedulerDb>(fixture.db),
    );
    if (done.isErr()) {
      throw done.error;
    }
  }
  await fixture.db
    .delete(owedWork)
    .where(eq(owedWork.organizationId, fixture.organizationId));
};

/** What was filed, for whom. */
const filed = async (fixture: Fixture) => {
  const rows = await fixture.db
    .select({ kind: notifications.kind, userId: notifications.userId })
    .from(notifications)
    .where(eq(notifications.organizationId, fixture.organizationId));
  return rows
    .map(({ kind, userId }) => {
      const person = Object.entries(fixture.people).find(
        ([, id]) => id === userId,
      )?.[0];
      return `${person ?? "?"}:${kind}`;
    })
    .toSorted();
};

/** What the person's own inbox shows: one row per chat, by what it tells of. */
const inbox = async (fixture: Fixture, person: Person) => {
  const answer = await call(
    listNotifications,
    fixture,
    person,
    "/v1/notifications",
    { query: {} },
  );
  const { items, unreadCount } = v.parse(
    v.object({
      items: v.array(v.object({ kind: v.string() })),
      unreadCount: v.number(),
    }),
    answer.value,
  );
  expect(unreadCount).toBe(items.length);
  return items.map(({ kind }) => kind);
};

/** The rows the person's own scoped connection reaches, past any handler. */
const rowsSeen = async (fixture: Fixture, person: Person) => {
  const seen = await safeDbOf(
    fixture,
    person,
  )(async (tx) => ({
    comments: (await tx.select({ id: comments.id }).from(comments)).length,
    mentions: (
      await tx.select({ id: commentMentions.id }).from(commentMentions)
    ).length,
    notifications: (
      await tx.select({ id: notifications.id }).from(notifications)
    ).length,
  }));
  return Result.isError(seen) ? panic("The row probe failed") : seen.value;
};

const stateOf = async (fixture: Fixture, thread: Thread) => ({
  comments: await fixture.db
    .select({ body: comments.body })
    .from(comments)
    .where(eq(comments.threadId, thread.threadId)),
  shares: await fixture.db
    .select({ role: chatThreadShares.role, userId: chatThreadShares.userId })
    .from(chatThreadShares)
    .where(eq(chatThreadShares.threadId, thread.threadId)),
  owed: (
    await fixture.db
      .select({ kind: owedWork.kind })
      .from(owedWork)
      .where(eq(owedWork.organizationId, fixture.organizationId))
  )
    .map(({ kind }) => kind)
    .toSorted(),
  audited: (
    await fixture.db
      .select({ id: auditLogs.id })
      .from(auditLogs)
      .where(eq(auditLogs.resourceId, thread.threadId))
  ).length,
});

const UNTOUCHED = { comments: [], shares: [], owed: [], audited: 0 };
const REFUSED = 403;
const NOT_FOUND = { status: 404, code: "chat_thread_not_found" };
const NONE_SEEN = { comments: 0, mentions: 0, notifications: 0 };

describe("comments in a chat", () => {
  test("a private chat is shared, commented on and its reader told by one write", async () => {
    await withFixture(async (fixture) => {
      const thread = await seedThread(fixture, { workspaceId: fixture.matter });
      expect(await read(fixture, "colleague", thread)).toEqual(NOT_FOUND);

      written(
        await write(
          fixture,
          "owner",
          thread,
          naming(fixture, "colleague", ["colleague"]),
        ),
      );
      const state = await stateOf(fixture, thread);
      expect(state).toMatchObject({
        comments: [{ body: "Podívej se, @Petr Kalina." }],
        shares: [{ role: "view", userId: fixture.people.colleague }],
        owed: ["chat_comment", "chat_comment_mention"],
        audited: 2,
      });

      await runOwed(fixture);
      // Told once, of the mention: not of the share, nor of the comment.
      expect(await filed(fixture)).toEqual(["colleague:mention"]);
      expect(await inbox(fixture, "colleague")).toEqual(["mention"]);
      expect(await read(fixture, "colleague", thread)).toEqual([
        "Podívej se, @Petr Kalina.",
      ]);
    });
  });

  test("nothing is written when the person named cannot have the chat", async () => {
    await withFixture(async (fixture) => {
      const inMatter = await seedThread(fixture, {
        data: [fixture.matter, fixture.otherMatter],
        workspaceId: fixture.matter,
      });
      // Reaches the chat's matter, but not the other one it draws on.
      expect(
        codeOf(
          await write(
            fixture,
            "owner",
            inMatter,
            naming(fixture, "colleague", ["colleague"]),
          ),
        ),
      ).toEqual({
        status: 400,
        code: CHAT_THREAD_SHARE_REFUSAL_CODE.inviteeLacksMatterAccess,
      });
      // Named without the sharing step: never shared silently.
      expect(
        codeOf(
          await write(fixture, "owner", inMatter, naming(fixture, "reader")),
        ),
      ).toEqual({
        status: 400,
        code: "chat_comment_mention_not_reader",
      });
      expect(
        codeOf(
          await write(
            fixture,
            "owner",
            inMatter,
            naming(fixture, "outsider", ["outsider"]),
          ),
        ),
      ).toEqual({
        status: 400,
        code: CHAT_THREAD_SHARE_REFUSAL_CODE.inviteeNotMember,
      });
      expect(await stateOf(fixture, inMatter)).toEqual(UNTOUCHED);
    });
  });

  test("the first share still waits for a running answer", async () => {
    await withFixture(async (fixture) => {
      const thread = await seedThread(fixture, { workspaceId: null });
      await fixture.db.insert(chatTurns).values({
        id: createSafeId<"chatTurn">(),
        organizationId: fixture.organizationId,
        userId: fixture.people.owner,
        threadId: thread.threadId,
        userMessageId: thread.questionId,
        timingMessageId: thread.answerId,
        status: "running",
        executionId: Bun.randomUUIDv7(),
        leaseExpiresAt: new Date(createdAt.getTime() + 60_000),
        createdAt,
      });
      expect(
        codeOf(
          await write(
            fixture,
            "owner",
            thread,
            naming(fixture, "bystander", ["bystander"]),
          ),
        ),
      ).toEqual({
        status: 409,
        code: CHAT_THREAD_SHARE_REFUSAL_CODE.turnRunning,
      });
      expect(await stateOf(fixture, thread)).toEqual(UNTOUCHED);
    });
  });

  test("a view reader comments, but shares with nobody", async () => {
    await withFixture(async (fixture) => {
      const thread = await seedThread(fixture, { workspaceId: fixture.matter });
      await share(fixture, thread, "colleague");
      await runOwed(fixture);
      expect(await filed(fixture)).toEqual(["colleague:chat_shared"]);

      expect(
        codeOf(
          await write(
            fixture,
            "colleague",
            thread,
            naming(fixture, "reader", ["reader"]),
          ),
        ),
      ).toEqual({
        status: 403,
        code: CHAT_THREAD_SHARE_REFUSAL_CODE.ownerOnly,
      });
      expect(
        codeOf(
          await write(fixture, "colleague", thread, naming(fixture, "reader")),
        ),
      ).toEqual({
        status: 400,
        code: "chat_comment_mention_not_reader",
      });
      expect((await stateOf(fixture, thread)).comments).toEqual([]);

      written(
        await write(fixture, "colleague", thread, naming(fixture, "owner")),
      );
      await runOwed(fixture);
      expect(await filed(fixture)).toEqual([
        "colleague:chat_shared",
        "owner:mention",
      ]);
    });
  });

  test("the owner and earlier commenters on the message are told, nobody else and never the author", async () => {
    await withFixture(async (fixture) => {
      const thread = await seedThread(fixture, { workspaceId: fixture.matter });
      await call(
        setChatThreadMatterShare,
        fixture,
        "owner",
        "/v1/chat/threads/:threadId/shares/matter",
        { params: { threadId: thread.threadId }, body: { role: "view" } },
      );
      written(await write(fixture, "colleague", thread, plain("První")));
      await runOwed(fixture);
      // Everyone in the matter reads the chat; only its owner is told.
      expect(await filed(fixture)).toEqual(["owner:chat_comment"]);
      written(await write(fixture, "reader", thread, plain("Druhý")));
      await runOwed(fixture);
      expect(await filed(fixture)).toEqual([
        "colleague:chat_comment",
        "owner:chat_comment",
        "owner:chat_comment",
      ]);
    });
  });

  test("a notification leads to its comment, and goes with it", async () => {
    await withFixture(async (fixture) => {
      const thread = await seedThread(fixture, { workspaceId: fixture.matter });
      await share(fixture, thread, "colleague");
      await runOwed(fixture);
      const answer = await write(fixture, "colleague", thread, plain("Tady"));
      written(answer);
      await runOwed(fixture);
      const { id: commentId } = v.parse(
        v.object({ id: v.string() }),
        answer.value,
      );
      const shown = async () => {
        const { value } = await call(
          listNotifications,
          fixture,
          "owner",
          "/v1/notifications",
          {
            query: {},
          },
        );
        const { items } = v.parse(
          v.object({
            items: v.array(
              v.object({
                commentId: v.nullable(v.string()),
                entityId: v.nullable(v.string()),
              }),
            ),
          }),
          value,
        );
        return items;
      };
      expect(await shown()).toEqual([{ commentId, entityId: thread.threadId }]);
      await call(
        deleteThreadComment,
        fixture,
        "colleague",
        "/v1/chat/threads/:threadId/comments/:commentId",
        { params: { threadId: thread.threadId, commentId } },
      );
      expect(await shown()).toEqual([]);
    });
  });

  test("a former participant is neither told nor shown anything", async () => {
    await withFixture(async (fixture) => {
      const thread = await seedThread(fixture, { workspaceId: fixture.matter });
      await share(fixture, thread, "colleague");
      written(
        await write(fixture, "owner", thread, naming(fixture, "colleague")),
      );
      await runOwed(fixture);
      expect(await filed(fixture)).toEqual([
        "colleague:chat_shared",
        "colleague:mention",
      ]);
      expect(await rowsSeen(fixture, "colleague")).toMatchObject({
        notifications: 2,
      });
      expect(await inbox(fixture, "colleague")).toEqual(["mention"]);
      written(await write(fixture, "colleague", thread, plain("Podívám se.")));

      // Named again, and the share ends before the news goes out.
      written(
        await write(fixture, "owner", thread, naming(fixture, "colleague")),
      );
      expect(await unshare(fixture, thread, "colleague")).toMatchObject({
        status: 200,
      });
      await runOwed(fixture);

      expect(await filed(fixture)).toEqual([
        "colleague:chat_shared",
        "colleague:mention",
        "owner:chat_comment",
      ]);
      expect(await inbox(fixture, "colleague")).toEqual([]);
      expect(await rowsSeen(fixture, "colleague")).toEqual(NONE_SEEN);
      expect(await read(fixture, "colleague", thread)).toEqual(NOT_FOUND);
      expect(
        codeOf(await write(fixture, "colleague", thread, plain("Ještě"))),
      ).toEqual(NOT_FOUND);
      // Their comment stays for the others.
      expect(await read(fixture, "owner", thread)).toHaveLength(3);
    });
  });

  test("a chat names a comment's author through membership, and the comment stays as written", async () => {
    await withFixture(async (fixture) => {
      const { db, people } = fixture;
      const thread = await seedThread(fixture, { workspaceId: fixture.matter });
      await share(fixture, thread, "colleague");
      const image = "https://images.example.test/face.png";
      await db
        .update(user)
        .set({ image })
        .where(inArray(user.id, [people.owner, people.colleague]));
      const question = naming(fixture, "colleague");
      const reply = naming(fixture, "owner");
      written(await write(fixture, "owner", thread, question));
      written(await write(fixture, "colleague", thread, reply));
      // The row policies decide on the reader's own connection.
      const [connection] = (
        await safeDbOf(
          fixture,
          "owner",
        )(
          async (tx) =>
            await tx
              .select({
                role: sql<string>`current_user`,
                secured: sql<boolean>`pg_catalog.row_security_active('"user"'::regclass)`,
              })
              .from(sql`(SELECT 1) AS connection`),
        )
      ).unwrap();
      expect(connection).toEqual({ role: "stella", secured: true });
      const shown = async () =>
        (
          await call(
            listThreadComments,
            fixture,
            "owner",
            "/v1/chat/threads/:threadId/comments",
            { params: { threadId: thread.threadId }, query: {} },
          )
        ).value;
      const theirs = {
        authorId: people.colleague,
        body: reply.body,
        mentions: reply.mentions,
        messageId: thread.answerId,
        mine: false,
      };
      const own = {
        authorId: people.owner,
        authorImage: image,
        authorName: PEOPLE.owner,
        body: question.body,
        mentions: question.mentions,
        mine: true,
      };
      expect(await shown()).toMatchObject({
        items: [
          own,
          { ...theirs, authorImage: image, authorName: PEOPLE.colleague },
        ],
      });

      await db.delete(member).where(eq(member.userId, people.colleague));
      // The account keeps its name; the reader's connection does not read it.
      expect(
        await db
          .select({ name: user.name })
          .from(user)
          .where(eq(user.id, people.colleague)),
      ).toEqual([{ name: PEOPLE.colleague }]);
      const left = { ...theirs, authorImage: null, authorName: null };
      expect(await shown()).toMatchObject({ items: [own, left] });

      // A member of another organization only is not named here either.
      await db.insert(member).values({
        id: mintAuthProviderIdValue(),
        organizationId: fixture.otherOrganizationId,
        userId: people.colleague,
        role: "member",
        createdAt,
      });
      expect(await shown()).toMatchObject({ items: [own, left] });
    });
  });

  test("neither the matter nor the organization is enough to see a private chat's comments", async () => {
    await withFixture(async (fixture) => {
      const inMatter = await seedThread(fixture, {
        workspaceId: fixture.matter,
      });
      const alone = await seedThread(fixture, { workspaceId: null });
      for (const thread of [inMatter, alone]) {
        written(await write(fixture, "owner", thread, plain("Jen pro mě")));
        for (const person of ["colleague", "bystander", "outsider"] as const) {
          expect(await read(fixture, person, thread)).toEqual(NOT_FOUND);
          expect(await rowsSeen(fixture, person)).toEqual(NONE_SEEN);
          expect(
            codeOf(await write(fixture, person, thread, plain("Ahoj"))),
          ).toEqual(NOT_FOUND);
          expect(
            codeOf(
              await call(
                listThreadPeople,
                fixture,
                person,
                "/v1/chat/threads/:threadId/people",
                {
                  params: { threadId: thread.threadId },
                },
              ),
            ),
          ).toEqual(NOT_FOUND);
        }
      }
      expect(await rowsSeen(fixture, "owner")).toMatchObject({ comments: 2 });
    });
  });

  test("the database refuses a comment past the handler: another's chat, another's name, two parents or none", async () => {
    await withFixture(async (fixture) => {
      const thread = await seedThread(fixture, { workspaceId: fixture.matter });
      const row = {
        authorId: fixture.people.owner,
        body: "Vložený",
        messageId: thread.answerId,
        threadId: thread.threadId,
      };
      const insert = async (
        person: Person,
        values: typeof comments.$inferInsert,
      ) =>
        (
          await safeDbOf(
            fixture,
            person,
          )(async (tx) => {
            await tx.insert(comments).values(values);
          })
        ).isErr();
      const id = () => createSafeId<"comment">();
      expect(
        await insert("colleague", {
          ...row,
          id: id(),
          authorId: fixture.people.colleague,
        }),
      ).toBe(true);
      expect(
        await insert("owner", {
          ...row,
          id: id(),
          authorId: fixture.people.colleague,
        }),
      ).toBe(true);
      // Both parents, or neither.
      expect(
        await insert("owner", {
          ...row,
          id: id(),
          workspaceId: fixture.matter,
        }),
      ).toBe(true);
      expect(
        await insert("owner", {
          id: id(),
          authorId: fixture.people.owner,
          body: "Bez rodiče",
        }),
      ).toBe(true);
      // A comment names the message it is on.
      expect(await insert("owner", { ...row, id: id(), messageId: null })).toBe(
        true,
      );
      expect(await insert("owner", { ...row, id: id() })).toBe(false);
    });
  });

  test("past the handler a view reader changes only their own comment, where it stands, while the share lasts", async () => {
    await withFixture(async (fixture) => {
      const thread = await seedThread(fixture, { workspaceId: fixture.matter });
      const alsoShared = await seedThread(fixture, {
        workspaceId: fixture.matter,
      });
      const unshared = await seedThread(fixture, {
        workspaceId: fixture.matter,
      });
      await share(fixture, thread, "colleague");
      await share(fixture, alsoShared, "colleague");
      const own = written(
        await write(fixture, "colleague", thread, plain("Moje")),
      );
      const others = written(
        await write(fixture, "owner", thread, plain("Cizí")),
      );
      await runOwed(fixture);

      /** How many rows the statement reached, or that it was refused. */
      const attempt = async (
        person: Person,
        statement: (
          tx: Parameters<Parameters<ReturnType<typeof safeDbOf>>[0]>[0],
        ) => Promise<unknown[]>,
      ) => {
        const done = await safeDbOf(fixture, person)(statement);
        return done.isErr() ? "refused" : done.value.length;
      };
      const change = async (
        person: Person,
        id: SafeId<"comment">,
        values: Partial<typeof comments.$inferInsert>,
      ) =>
        await attempt(
          person,
          async (tx) =>
            await tx
              .update(comments)
              .set(values)
              .where(eq(comments.id, id))
              .returning({ id: comments.id }),
        );
      const remove = async (person: Person, id: SafeId<"comment">) =>
        await attempt(
          person,
          async (tx) =>
            await tx
              .delete(comments)
              .where(eq(comments.id, id))
              .returning({ id: comments.id }),
        );
      const insert = async (
        values: Partial<typeof comments.$inferInsert> = {},
      ) =>
        await attempt(
          "colleague",
          async (tx) =>
            await tx
              .insert(comments)
              .values({
                id: createSafeId<"comment">(),
                authorId: fixture.people.colleague,
                body: "Vložený",
                messageId: thread.answerId,
                threadId: thread.threadId,
                ...values,
              })
              .returning({ id: comments.id }),
        );
      const stored = async () =>
        await fixture.db
          .select({
            authorId: comments.authorId,
            body: comments.body,
            id: comments.id,
            messageId: comments.messageId,
            threadId: comments.threadId,
          })
          .from(comments)
          .where(inArray(comments.id, [own, others]))
          .orderBy(comments.id);

      expect(await change("colleague", own, { body: "Moje, znovu" })).toBe(1);
      const before = await stored();

      // Another's comment is out of reach, for the chat's owner too.
      expect(await change("colleague", others, { body: "Jiný" })).toBe(0);
      expect(await remove("colleague", others)).toBe(0);
      expect(await change("owner", own, { body: "Jiný" })).toBe(0);
      expect(await remove("owner", own)).toBe(0);
      // Neither its chat, its message nor its author changes.
      for (const { threadId, answerId } of [unshared, alsoShared]) {
        expect(
          await change("colleague", own, { messageId: answerId, threadId }),
        ).toBe("refused");
      }
      expect(
        await change("colleague", own, { messageId: thread.questionId }),
      ).toBe("refused");
      expect(
        await change("colleague", own, { authorId: fixture.people.owner }),
      ).toBe("refused");
      expect(await insert({ authorId: fixture.people.owner })).toBe("refused");
      expect(
        await insert({
          messageId: unshared.answerId,
          threadId: unshared.threadId,
        }),
      ).toBe("refused");
      expect(await stored()).toEqual(before);

      // A person's notifications are theirs alone.
      const markRead = async (person: Person, recipient: Person) =>
        await attempt(
          person,
          async (tx) =>
            await tx
              .update(notifications)
              .set({ readAt: createdAt })
              .where(eq(notifications.userId, fixture.people[recipient]))
              .returning({ id: notifications.id }),
        );
      expect(await markRead("colleague", "owner")).toBe(0);
      // Both chats shared with them, and the owner's comment after their own.
      expect(await markRead("colleague", "colleague")).toBe(3);
      expect(
        await attempt(
          "colleague",
          async (tx) =>
            await tx
              .update(notifications)
              .set({ userId: fixture.people.owner })
              .where(eq(notifications.userId, fixture.people.colleague))
              .returning({ id: notifications.id }),
        ),
      ).toBe("refused");

      await unshare(fixture, thread, "colleague");
      expect(await change("colleague", own, { body: "Po konci" })).toBe(0);
      expect(await remove("colleague", own)).toBe(0);
      expect(await insert()).toBe("refused");
      expect(await stored()).toEqual(before);
      // What is left to mark is the chat still shared.
      expect(await markRead("colleague", "colleague")).toBe(1);
    });
  });

  test("only its author edits or deletes a comment, and a legal hold keeps it", async () => {
    await withFixture(async (fixture) => {
      const thread = await seedThread(fixture, { workspaceId: fixture.matter });
      await share(fixture, thread, "colleague");
      const commentId = written(
        await write(fixture, "colleague", thread, plain("Moje")),
      );
      const at = { params: { threadId: thread.threadId, commentId } };
      const edit = async (person: Person, body: string) =>
        codeOf(
          await call(
            updateThreadComment,
            fixture,
            person,
            "/v1/chat/threads/:threadId/comments/:commentId",
            { ...at, body: { body, mentions: [] } },
          ),
        );
      const remove = async (person: Person) =>
        codeOf(
          await call(
            deleteThreadComment,
            fixture,
            person,
            "/v1/chat/threads/:threadId/comments/:commentId",
            at,
          ),
        );
      const missing = { status: 404, code: "comment_not_found" };
      expect(await edit("owner", "Cizí")).toEqual(missing);
      expect(await remove("owner")).toEqual(missing);
      expect(await edit("colleague", "Upravené")).toMatchObject({
        status: 200,
      });
      expect(await read(fixture, "owner", thread)).toEqual(["Upravené"]);

      await fixture.db.insert(legalHolds).values({
        id: createSafeId<"legalHold">(),
        organizationId: fixture.organizationId,
        scopeType: "matter",
        workspaceId: fixture.matter,
        reason: "Court ordered preservation",
        placedBy: fixture.people.owner,
      });
      const held = { status: 409, code: LEGAL_HOLD_ACTIVE };
      expect(await edit("colleague", "Znovu")).toEqual(held);
      expect(await remove("colleague")).toEqual(held);
      expect(await read(fixture, "owner", thread)).toEqual(["Upravené"]);
      await fixture.db
        .delete(legalHolds)
        .where(eq(legalHolds.organizationId, fixture.organizationId));

      expect(await remove("colleague")).toMatchObject({ status: 200 });
      expect(await read(fixture, "owner", thread)).toEqual([]);
    });
  });

  test("a comment outlives the message it is on, with its mentions and its news, and goes with the chat", async () => {
    await withFixture(async (fixture) => {
      const thread = await seedThread(fixture, { workspaceId: null });
      const left = async () => ({
        comments: await fixture.db
          .select({ messageId: comments.messageId })
          .from(comments)
          .where(eq(comments.threadId, thread.threadId)),
        mentions: (
          await fixture.db
            .select({ id: commentMentions.id })
            .from(commentMentions)
            .where(eq(commentMentions.userId, fixture.people.bystander))
        ).length,
        filed: await filed(fixture),
      });
      written(
        await write(
          fixture,
          "owner",
          thread,
          naming(fixture, "bystander", ["bystander"]),
        ),
      );
      await runOwed(fixture);
      const commentId = written(
        await write(fixture, "bystander", thread, plain("Krátké")),
      );
      // As a retry and an edit remove it: on the sender's own connection.
      const removed = await safeDbOf(
        fixture,
        "owner",
      )(async (tx) => {
        await tx
          .delete(chatMessages)
          .where(eq(chatMessages.id, thread.answerId));
      });
      expect(removed.isOk()).toBe(true);
      // News still owed when the message went is still told.
      await runOwed(fixture);
      const kept = {
        comments: [
          { messageId: thread.answerId },
          { messageId: thread.answerId },
        ],
        mentions: 1,
        filed: ["bystander:mention", "owner:chat_comment"],
      };
      expect(await left()).toEqual(kept);
      expect(await inbox(fixture, "bystander")).toEqual(["mention"]);

      const listed = await call(
        listThreadComments,
        fixture,
        "bystander",
        "/v1/chat/threads/:threadId/comments",
        { params: { threadId: thread.threadId }, query: {} },
      );
      expect(listed.value).toMatchObject({
        items: [
          { messageId: null, afterMessageId: thread.questionId },
          { messageId: null, afterMessageId: thread.questionId },
        ],
      });

      // Its author still changes it; nobody answers a message that is gone.
      const at = { params: { threadId: thread.threadId, commentId } };
      const path = "/v1/chat/threads/:threadId/comments/:commentId";
      expect(
        await call(updateThreadComment, fixture, "bystander", path, {
          ...at,
          body: { body: "Příliš krátké", mentions: [] },
        }),
      ).toMatchObject({ status: 200 });
      expect(
        codeOf(await write(fixture, "bystander", thread, plain("A teď?"))),
      ).toEqual({
        status: 404,
        code: "chat_message_not_found",
      });
      expect(
        await call(deleteThreadComment, fixture, "bystander", path, at),
      ).toMatchObject({
        status: 200,
      });
      expect(await read(fixture, "owner", thread)).toEqual([
        "Podívej se, @Radek Šindelář.",
      ]);

      await fixture.db
        .delete(chatThreads)
        .where(eq(chatThreads.id, thread.threadId));
      expect(await left()).toEqual({ comments: [], mentions: 0, filed: [] });
    });
  });

  test("a comment is written only on a message of its own chat", async () => {
    await withFixture(async (fixture) => {
      const thread = await seedThread(fixture, { workspaceId: null });
      const other = await seedThread(fixture, { workspaceId: null });
      expect(
        codeOf(
          await write(
            fixture,
            "owner",
            { ...thread, answerId: other.answerId },
            plain("Jinam"),
          ),
        ),
      ).toEqual({ status: 404, code: "chat_message_not_found" });
      expect(await stateOf(fixture, thread)).toEqual(UNTOUCHED);
    });
  });

  test("the sharing route is the owner's, also when everyone named has the chat", async () => {
    await withFixture(async (fixture) => {
      const thread = await seedThread(fixture, { workspaceId: fixture.matter });
      await share(fixture, thread, "colleague");
      await share(fixture, thread, "reader");
      expect(
        codeOf(
          await write(
            fixture,
            "colleague",
            thread,
            naming(fixture, "reader", ["reader"]),
          ),
        ),
      ).toEqual({
        status: 403,
        code: CHAT_THREAD_SHARE_REFUSAL_CODE.ownerOnly,
      });
      expect((await stateOf(fixture, thread)).comments).toEqual([]);
      written(
        await write(
          fixture,
          "owner",
          thread,
          naming(fixture, "reader", ["reader"]),
        ),
      );
    });
  });

  // The order the two tests of waiting writers at the end rely on.
  test.skipIf(runPostgresTests)(
    "a sharing comment locks the chat before it is written, and looks its message up after",
    async () => {
      const statements: string[] = [];
      const db = withQueryLogger(await getTestDb(), {
        logQuery: (query) => {
          statements.push(query);
        },
      });
      try {
        await runOnFixture(asTestRaw<GatedTestDb>(db), async (fixture) => {
          const thread = await seedThread(fixture, {
            workspaceId: fixture.matter,
          });
          statements.length = 0;
          written(
            await write(
              fixture,
              "owner",
              thread,
              naming(fixture, "reader", ["reader"]),
            ),
          );
          const inserted = statements.findIndex((query) =>
            query.startsWith('insert into "comments"'),
          );
          expect(inserted).toBeGreaterThan(-1);
          const locks = statements.flatMap((query, index) =>
            /"chat_threads"[\s\S]*\bfor update\b/iu.test(query) ? [index] : [],
          );
          expect(locks).not.toEqual([]);
          expect(locks.every((index) => index < inserted)).toBe(true);
          expect(
            statements
              .slice(inserted)
              .some((query) => query.includes('from "chat_messages"')),
          ).toBe(true);
        });
      } finally {
        await releaseTestDb();
      }
    },
  );

  test("an outside collaborator, who opens no chats, neither reads, comments nor is told", async () => {
    await withFixture(async (fixture) => {
      const thread = await seedThread(fixture, { workspaceId: fixture.matter });
      await call(
        setChatThreadMatterShare,
        fixture,
        "owner",
        "/v1/chat/threads/:threadId/shares/matter",
        { params: { threadId: thread.threadId }, body: { role: "view" } },
      );
      const commentId = createSafeId<"comment">();
      await fixture.db.insert(comments).values({
        id: commentId,
        authorId: fixture.people.external,
        body: "Dřívější",
        messageId: thread.answerId,
        threadId: thread.threadId,
        createdAt,
      });
      const at = { threadId: thread.threadId, commentId };
      const one = "/v1/chat/threads/:threadId/comments/:commentId";
      const answers = [
        await call(
          listThreadPeople,
          fixture,
          "external",
          "/v1/chat/threads/:threadId/people",
          {
            params: { threadId: thread.threadId },
          },
        ),
        await call(
          listThreadComments,
          fixture,
          "external",
          "/v1/chat/threads/:threadId/comments",
          {
            params: { threadId: thread.threadId },
            query: {},
          },
        ),
        await write(fixture, "external", thread, plain("Ahoj")),
        await write(
          fixture,
          "external",
          thread,
          naming(fixture, "reader", ["reader"]),
        ),
        await call(updateThreadComment, fixture, "external", one, {
          params: at,
          body: { body: "Jinak", mentions: [] },
        }),
        await call(deleteThreadComment, fixture, "external", one, {
          params: at,
        }),
      ];
      expect(answers.map(({ status }) => status)).toEqual(
        answers.map(() => REFUSED),
      );
      // An earlier commenter who opens no chats now is not told of another.
      written(await write(fixture, "colleague", thread, plain("Nový")));
      await runOwed(fixture);
      expect(await filed(fixture)).toEqual(["owner:chat_comment"]);
    });
  });

  test("whom a comment can name: readers for a participant, for the owner also those they could share with", async () => {
    await withFixture(async (fixture) => {
      const offered = async (person: Person, thread: Thread) => {
        const { value } = await call(
          listThreadPeople,
          fixture,
          person,
          "/v1/chat/threads/:threadId/people",
          { params: { threadId: thread.threadId } },
        );
        const { people } = v.parse(
          v.object({
            people: v.array(
              v.object({ readsThread: v.boolean(), userId: v.string() }),
            ),
          }),
          value,
        );
        const nameOf = (userId: string) =>
          Object.entries(fixture.people).find(([, id]) => id === userId)?.[0];
        return people
          .map(
            ({ readsThread, userId }) =>
              `${nameOf(userId) ?? "?"}:${readsThread ? "reads" : "share"}`,
          )
          .toSorted();
      };
      const inMatter = await seedThread(fixture, {
        workspaceId: fixture.matter,
      });
      await share(fixture, inMatter, "colleague");
      expect(await offered("owner", inMatter)).toEqual([
        "colleague:reads",
        "owner:reads",
        "reader:share",
      ]);
      expect(await offered("colleague", inMatter)).toEqual([
        "colleague:reads",
        "owner:reads",
      ]);

      const alone = await seedThread(fixture, { workspaceId: null });
      expect(await offered("owner", alone)).toEqual([
        "bystander:share",
        "colleague:share",
        "owner:reads",
        "reader:share",
      ]);
      const drawing = await seedThread(fixture, {
        data: [fixture.otherMatter],
        workspaceId: null,
      });
      expect(await offered("owner", drawing)).toEqual(["owner:reads"]);
    });
  });
});

// Only the server lets one write wait for another.
describe.skipIf(!runPostgresTests)("comments written at once", () => {
  test("two comments that share the chat at once both land", async () => {
    await withFixture(async (fixture) => {
      const thread = await seedThread(fixture, {
        workspaceId: fixture.matter,
      });
      const answers = await Promise.all([
        write(
          fixture,
          "owner",
          thread,
          naming(fixture, "colleague", ["colleague"]),
        ),
        write(fixture, "owner", thread, naming(fixture, "reader", ["reader"])),
      ]);
      expect(answers.map(({ status }) => status)).toEqual([200, 200]);
      expect((await stateOf(fixture, thread)).shares).toHaveLength(2);
    });
  });

  const COMMENT_ROUTE = "/v1/chat/threads/:threadId/comments/:commentId";

  type CommentChange = "edit" | "deletion";
  type CommentPlace = { thread: Thread; commentId: SafeId<"comment"> };

  const changeAsReader = async (
    fixture: Fixture,
    { thread, commentId }: CommentPlace,
    change: CommentChange,
  ) => {
    const at = { params: { threadId: thread.threadId, commentId } };
    return change === "edit"
      ? await call(updateThreadComment, fixture, "reader", COMMENT_ROUTE, {
          ...at,
          body: { body: "Jinak", mentions: [] },
        })
      : await call(deleteThreadComment, fixture, "reader", COMMENT_ROUTE, at);
  };

  /** A comment by a person the chat is shared with to read. */
  const readersComment = async (fixture: Fixture): Promise<CommentPlace> => {
    const thread = await seedThread(fixture, { workspaceId: null });
    await share(fixture, thread, "reader");
    const commentId = written(
      await write(fixture, "reader", thread, plain("Moje")),
    );
    return { thread, commentId };
  };

  /**
   * As a turn does it: the chat's row is locked, then draws on a matter a
   * hold is on. The turn ends when `finish` is called.
   */
  const turnDrawingOnHeldMatter = async (
    fixture: Fixture,
    { threadId }: Thread,
  ) => {
    await fixture.db.insert(legalHolds).values({
      id: createSafeId<"legalHold">(),
      organizationId: fixture.organizationId,
      scopeType: "matter",
      workspaceId: fixture.matter,
      reason: "Court ordered preservation",
      placedBy: fixture.people.owner,
    });
    const drawn = Promise.withResolvers<undefined>();
    const finish = Promise.withResolvers<undefined>();
    const turn = fixture.db.transaction(async (tx) => {
      await tx
        .update(chatThreads)
        .set({ dataWorkspaceIds: [fixture.matter] })
        .where(eq(chatThreads.id, threadId));
      drawn.resolve(undefined);
      await finish.promise;
    });
    await drawn.promise;
    return {
      finish: async () => {
        finish.resolve(undefined);
        await turn;
      },
    };
  };

  const someoneWaits = async (fixture: Fixture) =>
    await waitForExternalState({
      description: "the change waits for the turn, or is over",
      onTimeout: () => false,
      timeoutMs: 4000,
      read: async () => {
        const waiting = await fixture.db.execute(
          sql`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`,
        );
        return waiting.length > 0;
      },
    });

  test.each(["edit", "deletion"] as const)(
    "a view reader's %s waits for a turn under way, and is refused once the chat draws on a held matter",
    async (change) => {
      await withFixture(async (fixture) => {
        const place = await readersComment(fixture);
        const turn = await turnDrawingOnHeldMatter(fixture, place.thread);
        const changed = changeAsReader(fixture, place, change);
        const waited = await someoneWaits(fixture);
        await turn.finish();
        expect(codeOf(await changed)).toEqual({
          status: 409,
          code: LEGAL_HOLD_ACTIVE,
        });
        expect(waited).toBe(true);
        expect(await read(fixture, "owner", place.thread)).toEqual(["Moje"]);
      });
    },
  );

  test.each(["edit", "deletion"] as const)(
    "a view reader's %s does not find the chat once their access ended while it waited, whatever holds it",
    async (change) => {
      await withFixture(async (fixture) => {
        const place = await readersComment(fixture);
        const turn = await turnDrawingOnHeldMatter(fixture, place.thread);
        const changed = changeAsReader(fixture, place, change);
        const waited = await someoneWaits(fixture);
        await fixture.db
          .delete(chatThreadShares)
          .where(eq(chatThreadShares.threadId, place.thread.threadId));
        await turn.finish();
        const answer = await changed;
        expect(codeOf(answer)).toEqual({
          status: 404,
          code: CHAT_THREAD_NOT_FOUND_ERROR_CODE,
        });
        expect(JSON.stringify(answer.value)).not.toMatch(/hold/iu);
        expect(waited).toBe(true);
        expect(await read(fixture, "owner", place.thread)).toEqual(["Moje"]);
      });
    },
  );

  test.each(["the chat's row", "the organization's hold fence"] as const)(
    "a comment's edit is refused, to be tried again, when %s stays locked past its limit",
    async (locked) => {
      await withFixture(
        async (fixture) => {
          const place = await readersComment(fixture);
          const answer = await fixture.db.transaction(async (raw) => {
            await (locked === "the chat's row"
              ? raw
                  .select({ id: chatThreads.id })
                  .from(chatThreads)
                  .where(eq(chatThreads.id, place.thread.threadId))
                  .for("update")
              : lockLegalHoldOrganization({
                  tx: testTransaction(raw),
                  organizationId: fixture.organizationId,
                }));
            return await changeAsReader(fixture, place, "edit");
          });
          expect(answer).toMatchObject({
            status: 409,
            value: { code: "conflict", retryable: true },
          });
          expect(await read(fixture, "owner", place.thread)).toEqual(["Moje"]);
          expect(await changeAsReader(fixture, place, "edit")).toMatchObject({
            status: 200,
          });
          expect(await read(fixture, "owner", place.thread)).toEqual(["Jinak"]);
        },
        { firstWaitMs: 200 },
      );
    },
  );

  test("a comment waits for a retry under way, and is refused once its message is gone", async () => {
    await withFixture(async (fixture) => {
      const thread = await seedThread(fixture, { workspaceId: null });
      const locked = Promise.withResolvers<undefined>();
      const finish = Promise.withResolvers<undefined>();
      // As a retry does it: the chat's row, then the messages it removes.
      const retry = fixture.db.transaction(async (tx) => {
        await tx
          .select({ id: chatThreads.id })
          .from(chatThreads)
          .where(eq(chatThreads.id, thread.threadId))
          .for("update");
        await tx
          .delete(chatMessages)
          .where(eq(chatMessages.id, thread.answerId));
        locked.resolve(undefined);
        await finish.promise;
      });
      await locked.promise;
      const comment = write(fixture, "owner", thread, plain("Pozdě"));
      const waited = await waitForExternalState({
        description: "the comment waits for the retry",
        onTimeout: () => false,
        timeoutMs: 3000,
        read: async () => {
          const waiting = await fixture.db.execute(
            sql`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE '%insert into "comments"%'`,
          );
          return waiting.length > 0;
        },
      });
      finish.resolve(undefined);
      await retry;
      const answered = codeOf(await comment);
      expect(waited).toBe(true);
      expect(answered).toEqual({
        status: 404,
        code: "chat_message_not_found",
      });
      expect((await stateOf(fixture, thread)).comments).toEqual([]);
    });
  });
});

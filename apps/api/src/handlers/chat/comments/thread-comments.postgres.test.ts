import { panic, Result } from "better-result";
import { describe, expect, mock, spyOn, test } from "bun:test";
import { and, eq, inArray } from "drizzle-orm";
import * as v from "valibot";

import { CHAT_THREAD_SHARE_REFUSAL_CODE } from "@stll/api-contract/chat-thread-shares";
import { LEGAL_HOLD_ACTIVE } from "@stll/api-contract/legal-holds";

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
import { readChatThreadPeopleOnTx } from "@/api/lib/db/chat-thread-people";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { OWED_WORKS } from "@/api/lib/scheduler/tasks/owed-work";
import type { SchedulerDb } from "@/api/lib/scheduler/types";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { createTestOrgAISettingsGetter } from "@/api/tests/helpers/handler-context";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

// People's comments in a chat, against the migrated schema and its row
// policies: who reads, names, shares and is told, and when that ends.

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

const withFixture = async (run: (fixture: Fixture) => Promise<void>) => {
  if (!databaseUrl) {
    panic("DATABASE_URL required for chat comment tests");
  }
  await withGatedTestClients(databaseUrl, async ({ openClient }) => {
    const { db } = openClient({ max: 2 });
    const fixture = await seedFixture(db);
    // The reads a member's connection cannot make run on this database.
    const root = await import("@/api/db/root");
    const peopleRead = spyOn(root, "readChatThreadPeople").mockImplementation(
      async (options) =>
        await db.transaction(
          async (tx) =>
            await readChatThreadPeopleOnTx({
              ...options,
              tx,
            }),
        ),
    );
    const audienceRead = spyOn(
      root,
      "readChatQueueAudience",
    ).mockImplementation(async () => await Promise.resolve([]));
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
      audienceRead.mockRestore();
      startedWork.mockRestore();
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

/** What the person's own inbox shows. */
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
const NOT_FOUND = { status: 404, code: "chat_thread_not_found" };
const NONE_SEEN = { comments: 0, mentions: 0, notifications: 0 };

describe.skipIf(!runPostgresTests)("comments in a chat", () => {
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
          { query: {} },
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
      expect(await inbox(fixture, "colleague")).toHaveLength(2);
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

  test("neither the matter nor the organization is enough to see a private chat's comments", async () => {
    await withFixture(async (fixture) => {
      const inMatter = await seedThread(fixture, {
        workspaceId: fixture.matter,
      });
      const alone = await seedThread(fixture, { workspaceId: null });
      for (const thread of [inMatter, alone]) {
        written(await write(fixture, "owner", thread, plain("Jen pro mě")));
        for (const person of [
          "colleague",
          "bystander",
          "external",
          "outsider",
        ] as const) {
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

  test("the database refuses a comment past the handler: another's chat, another's name, a message of another chat", async () => {
    await withFixture(async (fixture) => {
      const thread = await seedThread(fixture, { workspaceId: fixture.matter });
      const other = await seedThread(fixture, { workspaceId: fixture.matter });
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
      expect(
        await insert("owner", {
          ...row,
          id: id(),
          messageId: other.answerId,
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
      // Written on a message, though it may outlive it.
      expect(await insert("owner", { ...row, id: id(), messageId: null })).toBe(
        true,
      );
      expect(await insert("owner", { ...row, id: id() })).toBe(false);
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
      // News still owed when the message went reaches the owner.
      await runOwed(fixture);
      const kept = {
        comments: [{ messageId: null }, { messageId: null }],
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
      ).toEqual({ status: 404, code: "chat_message_not_found" });
      expect(
        await call(deleteThreadComment, fixture, "bystander", path, at),
      ).toMatchObject({ status: 200 });
      expect(await read(fixture, "owner", thread)).toEqual([
        "Podívej se, @Radek Šindelář.",
      ]);

      await fixture.db
        .delete(chatThreads)
        .where(eq(chatThreads.id, thread.threadId));
      expect(await left()).toEqual({ comments: [], mentions: 0, filed: [] });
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
        "external:share",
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
        "external:share",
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

  test("who reads a chat, asked about a member, agrees with the member's own row policy", async () => {
    await withFixture(async (fixture) => {
      const everyone = Object.keys(PEOPLE).filter(
        (person): person is Person =>
          Object.hasOwn(PEOPLE, person) && person !== "outsider",
      );
      const matters = [null, fixture.matter];
      const datas = [[], [fixture.matter], [fixture.otherMatter]];
      const pins = [[], [fixture.otherMatter]];
      const shares = ["none", "member", "matter"] as const;
      for (const workspaceId of matters) {
        for (const data of datas) {
          for (const pinned of pins) {
            for (const shared of shares) {
              if (shared === "matter" && workspaceId === null) {
                continue;
              }
              const thread = await seedThread(fixture, { data, workspaceId });
              await fixture.db
                .update(chatThreads)
                .set({ contextMatterIds: pinned })
                .where(eq(chatThreads.id, thread.threadId));
              if (shared !== "none") {
                const row = {
                  threadId: thread.threadId,
                  organizationId: fixture.organizationId,
                  role: "view" as const,
                  invitedByUserId: fixture.people.owner,
                };
                await fixture.db.insert(chatThreadShares).values(
                  shared === "member"
                    ? [fixture.people.colleague, fixture.people.bystander].map(
                        (userId) => ({
                          ...row,
                          targetKind: "member" as const,
                          userId,
                        }),
                      )
                    : [{ ...row, targetKind: "matter" as const, workspaceId }],
                );
              }
              const listed = await fixture.db.transaction(
                async (tx) =>
                  await readChatThreadPeopleOnTx({
                    organizationId: fixture.organizationId,
                    threadId: thread.threadId,
                    tx,
                    viewerId: fixture.people.owner,
                  }),
              );
              const readers = new Set(
                listed.flatMap(({ readsThread, userId }) =>
                  readsThread ? [userId] : [],
                ),
              );
              const underPolicy = new Set<string>();
              for (const person of everyone) {
                const seen = await safeDbOf(
                  fixture,
                  person,
                )(
                  async (tx) =>
                    await tx
                      .select({ id: chatThreads.id })
                      .from(chatThreads)
                      .where(and(eq(chatThreads.id, thread.threadId))),
                );
                if (seen.isOk() && seen.value.length > 0) {
                  underPolicy.add(fixture.people[person]);
                }
              }
              expect({ data, pinned, readers, shared, workspaceId }).toEqual({
                data,
                pinned,
                readers: underPolicy,
                shared,
                workspaceId,
              });
            }
          }
        }
      }
    });
  });
});

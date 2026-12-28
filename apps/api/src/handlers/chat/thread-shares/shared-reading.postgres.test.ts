import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { and, eq, inArray } from "drizzle-orm";

import { member, organization, user } from "@/api/db/auth-schema";
import {
  auditLogs,
  chatMessages,
  chatThreadReaderStates,
  chatThreads,
  chatThreadShares,
  chatToolGrants,
  chatTurns,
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
import { createLocalRunStepContent } from "@/api/handlers/chat/local-run-step-content";
import { encodeMessagePageCursor } from "@/api/handlers/chat/message-page";
import getMessages from "@/api/handlers/chat/messages/list";
import getOlderMessages from "@/api/handlers/chat/older-messages/list";
import getThreads from "@/api/handlers/chat/threads/list";
import updateChatThreadPinState from "@/api/handlers/chat/threads/pin-state/update";
import updateChatThreadReadState from "@/api/handlers/chat/threads/read-state/update";
import cancelTurn from "@/api/handlers/chat/turns/cancel";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import { createAuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { createUserFileKey } from "@/api/lib/files/utils";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { toUserFileUrl } from "@/api/lib/user-files/types";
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

// Reading a chat thread someone shared: its files, who wrote it, its turns,
// a private copy to continue in, and the reader's own read marker and pin,
// against the migrated schema and its row policies. Each capability holds for
// a named share and for the matter share, is refused to an organization member
// it is not shared with exactly as to a thread that does not exist, ends with
// the share or a contributing matter, and never reaches the owner's writes.

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";
const createdAt = new Date("2026-11-02T08:30:00.000Z");
const answeredAt = new Date("2026-11-02T08:31:00.000Z");
const PLACEHOLDER = "data:image/png;base64,iVBORw0KGgo=";

const seedFixture = async (db: GatedTestDb) => {
  const organizationId = mintAuthProviderId<"organization">();
  const people = {
    /** Owns every thread here. */
    owner: mintAuthProviderId<"user">(),
    /** On the thread's matter; the colleague a thread is shared with. */
    colleague: mintAuthProviderId<"user">(),
    /** On the thread's matter too, but nothing is shared with them by name. */
    bystander: mintAuthProviderId<"user">(),
  };
  const names = {
    owner: "Olga Dvořáková",
    colleague: "Petr Kalina",
    bystander: "Radek Šindelář",
  } as const satisfies Record<keyof typeof people, string>;
  const keys = ["owner", "colleague", "bystander"] as const;
  await db.insert(organization).values({
    id: organizationId,
    name: "Dvořáková Kalina advokáti",
    slug: organizationId,
    createdAt,
  });
  await db.insert(organizationAccessStates).values({
    organizationId,
    state: ORGANIZATION_ACCESS_STATE.selfManagedKeys,
  });
  await db.insert(user).values(
    keys.map((key) => ({
      id: people[key],
      name: names[key],
      email: `${people[key]}@kancelar-dvorakova.example`,
      image: key === "owner" ? "https://avatars.example/olga.png" : null,
    })),
  );
  await db.insert(member).values(
    keys.map((key) => ({
      id: mintAuthProviderIdValue(),
      organizationId,
      userId: people[key],
      role: "member",
      createdAt,
    })),
  );
  const matter = createSafeId<"workspace">();
  const otherMatter = createSafeId<"workspace">();
  await db.insert(workspaces).values([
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
  await db.insert(workspaceMembers).values([
    { workspaceId: matter, userId: people.owner },
    { workspaceId: matter, userId: people.colleague },
    { workspaceId: matter, userId: people.bystander },
    { workspaceId: otherMatter, userId: people.owner },
    { workspaceId: otherMatter, userId: people.colleague },
    { workspaceId: otherMatter, userId: people.bystander },
  ]);
  return { db, organizationId, people, names, matter, otherMatter };
};

type Fixture = Awaited<ReturnType<typeof seedFixture>>;
type Person = keyof Fixture["people"];

const withFixture = async (run: (fixture: Fixture) => Promise<void>) => {
  if (!databaseUrl) {
    panic("DATABASE_URL required for shared chat reading tests");
  }
  await withGatedTestClients(databaseUrl, async ({ openClient }) => {
    const { db } = openClient();
    const fixture = await seedFixture(db);
    try {
      await run(fixture);
    } finally {
      const threads = db
        .select({ id: chatThreads.id })
        .from(chatThreads)
        .where(eq(chatThreads.organizationId, fixture.organizationId));
      await db.delete(userFiles).where(inArray(userFiles.threadId, threads));
      await db
        .delete(chatThreads)
        .where(eq(chatThreads.organizationId, fixture.organizationId));
      await db
        .delete(workspaces)
        .where(inArray(workspaces.id, [fixture.matter, fixture.otherMatter]));
      await deleteOrganizationsForTest(db, [fixture.organizationId]);
      await db
        .delete(user)
        .where(inArray(user.id, Object.values(fixture.people)));
    }
  });
};

/**
 * A thread of the owner in the matter, drawing on the other matter too: a
 * question with an attached image, its answer, a settled turn and the owner's
 * own tool grant.
 */
const seedThread = async (fixture: Fixture) => {
  const threadId = createSafeId<"chatThread">();
  const questionId = createSafeId<"chatMessage">();
  const answerId = createSafeId<"chatMessage">();
  const fileId = createSafeId<"userFile">();
  const workspaceId = fixture.matter;
  await fixture.db.insert(chatThreads).values({
    id: threadId,
    organizationId: fixture.organizationId,
    userId: fixture.people.owner,
    workspaceId,
    dataWorkspaceIds: [fixture.matter, fixture.otherMatter],
    title: "Vady díla: promlčení",
  });
  await fixture.db.insert(userFiles).values({
    id: fileId,
    userId: fixture.people.owner,
    fileName: "predavaci-protokol.png",
    mimeType: "image/png",
    sizeBytes: 2048,
    sha256Hex: "a".repeat(64),
    s3Key: createUserFileKey({
      fileId,
      mimeType: "image/png",
      organizationId: fixture.organizationId,
    }),
    threadId,
    placeholder: PLACEHOLDER,
  });
  await fixture.db.insert(chatMessages).values([
    {
      id: questionId,
      threadId,
      workspaceId,
      userId: fixture.people.owner,
      role: "user",
      content: toPersistedChatMessageContentV3({
        data: [
          { type: "text", content: "Jaká je promlčecí lhůta u vady díla?" },
          createChatAttachmentPart({
            url: toUserFileUrl(fileId),
            mimeType: "image/png",
            filename: "predavaci-protokol.png",
          }),
        ],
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
        data: [
          {
            type: "text",
            content: "Dva roky od předání díla, § 629 občanského zákoníku.",
          },
        ],
      }),
      createdAt: answeredAt,
    },
  ]);
  const turnId = createSafeId<"chatTurn">();
  await fixture.db.insert(chatTurns).values({
    id: turnId,
    organizationId: fixture.organizationId,
    userId: fixture.people.owner,
    workspaceId,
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
  return { threadId, questionId, answerId, fileId, turnId, workspaceId };
};

type Thread = Awaited<ReturnType<typeof seedThread>>;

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
  set: { headers: {}, status: 200 },
  user: { id: fixture.people[person] },
});

/** How a person reaches the thread in a test: by name, or by its matter. */
const SHARES = {
  named: async (fixture: Fixture, thread: Thread) =>
    await fixture.db.insert(chatThreadShares).values({
      id: createSafeId<"chatThreadShare">(),
      threadId: thread.threadId,
      organizationId: fixture.organizationId,
      targetKind: "member",
      userId: fixture.people.colleague,
      role: "view",
      invitedByUserId: fixture.people.owner,
    }),
  matter: async (fixture: Fixture, thread: Thread) =>
    await fixture.db.insert(chatThreadShares).values({
      id: createSafeId<"chatThreadShare">(),
      threadId: thread.threadId,
      organizationId: fixture.organizationId,
      targetKind: "matter",
      workspaceId: fixture.matter,
      role: "view",
      invitedByUserId: fixture.people.owner,
    }),
} as const;

const unshare = async (fixture: Fixture, thread: Thread) =>
  await fixture.db
    .delete(chatThreadShares)
    .where(eq(chatThreadShares.threadId, thread.threadId));

const loseOtherMatter = async (fixture: Fixture, person: Person) =>
  await fixture.db
    .delete(workspaceMembers)
    .where(
      and(
        eq(workspaceMembers.workspaceId, fixture.otherMatter),
        eq(workspaceMembers.userId, fixture.people[person]),
      ),
    );

/** Which of the thread's rows the person's own row-scoped transaction sees. */
const visibleRows = async (
  fixture: Fixture,
  person: Person,
  thread: Thread,
) => {
  const read = await safeDbOf(
    fixture,
    person,
  )(async (tx) => ({
    files: await tx
      .select({ id: userFiles.id })
      .from(userFiles)
      .where(eq(userFiles.threadId, thread.threadId)),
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

const readThread = async (fixture: Fixture, person: Person, thread: Thread) =>
  await getMessages.handler(
    asTestRaw<Parameters<typeof getMessages.handler>[0]>(
      contextOf(fixture, person, "/v1/chat/threads/:threadId/messages", {
        params: { threadId: thread.threadId },
        query: { workspaceId: thread.workspaceId },
      }),
    ),
  );

/** Whose computer is running a turn the test has open. */
const ownersWithOpenRuns = new Set<string>();
const readStep = createLocalRunStepContent({
  control: () => ({
    isStepRunOpen: async ({ owner }) =>
      // The run is the thread owner's, whoever reads its step.
      Result.ok(ownersWithOpenRuns.has(owner.userId)),
  }),
});

const stepContent = async (fixture: Fixture, person: Person, thread: Thread) =>
  await readStep.handler(
    asTestRaw<Parameters<typeof readStep.handler>[0]>(
      contextOf(
        fixture,
        person,
        "/v1/chat/threads/:threadId/local-run-steps/:callId/content",
        {
          params: {
            threadId: thread.threadId,
            callId: `${Bun.randomUUIDv7().replaceAll("-", "")}_step-1`,
          },
          query: {},
        },
      ),
    ),
  );

const forkThread = createForkThread({
  flushSearchRepairs: async () => ({ failed: 0, repaired: 0 }),
});

const copyThread = async (
  fixture: Fixture,
  person: Person,
  thread: Thread,
  newThreadId: SafeId<"chatThread"> = createSafeId<"chatThread">(),
) =>
  await forkThread.handler(
    asTestRaw<Parameters<typeof forkThread.handler>[0]>(
      contextOf(fixture, person, "/v1/chat/threads/:threadId/fork", {
        params: { threadId: thread.threadId },
        query: { workspaceId: thread.workspaceId },
        body: { newThreadId },
      }),
    ),
  );

const markRead = async (
  fixture: Fixture,
  person: Person,
  thread: Thread,
  readState: "read" | "unread",
) =>
  await updateChatThreadReadState.handler(
    asTestRaw<Parameters<typeof updateChatThreadReadState.handler>[0]>(
      contextOf(fixture, person, "/v1/chat/threads/:threadId/read-state", {
        params: { threadId: thread.threadId },
        query: { workspaceId: thread.workspaceId },
        body: { readState },
      }),
    ),
  );

const pin = async (
  fixture: Fixture,
  person: Person,
  thread: Thread,
  pinState: "pinned" | "unpinned",
) =>
  await updateChatThreadPinState.handler(
    asTestRaw<Parameters<typeof updateChatThreadPinState.handler>[0]>(
      contextOf(fixture, person, "/v1/chat/threads/:threadId/pin-state", {
        params: { threadId: thread.threadId },
        query: { workspaceId: thread.workspaceId },
        body: { pinState },
      }),
    ),
  );

const listed = async (
  fixture: Fixture,
  person: Person,
  query: Record<string, unknown> = {},
) => {
  const list = await getThreads.handler(
    asTestRaw<Parameters<typeof getThreads.handler>[0]>(
      contextOf(fixture, person, "/v1/chat/threads", {
        query: { limit: 50, ...query },
      }),
    ),
  );
  if ("code" in list) {
    return panic(`The thread list refused: ${String(list.code)}`);
  }
  return list.workspaces.flatMap((group) => group.threads);
};

const ownerStates = async (fixture: Fixture, thread: Thread) =>
  (
    await fixture.db
      .select({
        lastReadAt: chatThreads.lastReadAt,
        pinnedAt: chatThreads.pinnedAt,
      })
      .from(chatThreads)
      .where(eq(chatThreads.id, thread.threadId))
  ).at(0) ?? panic("The thread is gone");

const notFound = expect.objectContaining({ code: 404 });

if (!databaseUrl || !runPostgresTests) {
  describe.skip("reading a shared chat thread (postgres)", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {});
  });
} else {
  describe("reading a shared chat thread (postgres)", () => {
    for (const [via, shareWith] of Object.entries(SHARES)) {
      test(`shared by ${via}: the reader reads the thread's files, step content and turns, never the owner's grants; it ends with the share and with a contributing matter`, async () => {
        await withFixture(async (fixture) => {
          const thread = await seedThread(fixture);
          // The probe reaches rows that exist: the owner sees them all.
          expect(await visibleRows(fixture, "owner", thread)).toEqual({
            files: [{ id: thread.fileId }],
            turns: [{ id: thread.turnId }],
            toolGrants: [expect.anything()],
          });
          const before = await visibleRows(fixture, "colleague", thread);
          expect(before).toEqual({ files: [], turns: [], toolGrants: [] });
          expect(await stepContent(fixture, "colleague", thread)).toEqual(
            notFound,
          );

          await shareWith(fixture, thread);
          expect(await visibleRows(fixture, "colleague", thread)).toEqual({
            files: [{ id: thread.fileId }],
            turns: [{ id: thread.turnId }],
            toolGrants: [],
          });
          // The attachment is served with its stored placeholder, so the
          // reader's page reads the owner's file row.
          expect(await readThread(fixture, "colleague", thread)).toMatchObject({
            access: {
              type: "participant",
              role: "view",
              owner: {
                type: "member",
                id: fixture.people.owner,
                name: fixture.names.owner,
                image: "https://avatars.example/olga.png",
              },
              via: via === "named" ? "member" : "matter",
            },
            messages: [
              expect.objectContaining({
                parts: expect.arrayContaining([
                  expect.objectContaining({
                    metadata: expect.objectContaining({
                      placeholder: PLACEHOLDER,
                    }),
                  }),
                ]),
              }),
              expect.objectContaining({ id: thread.answerId }),
            ],
          });
          // A step still arriving on the owner's computer reads as arriving.
          ownersWithOpenRuns.add(fixture.people.owner);
          expect(await stepContent(fixture, "colleague", thread)).toEqual({
            state: "arriving",
          });
          ownersWithOpenRuns.clear();

          // The reader cannot change the owner's file.
          const written = await safeDbOf(
            fixture,
            "colleague",
          )(async (tx) => ({
            updated: await tx
              .update(userFiles)
              .set({ fileName: "prepsano.png" })
              .where(eq(userFiles.id, thread.fileId))
              .returning({ id: userFiles.id }),
            deleted: await tx
              .delete(userFiles)
              .where(eq(userFiles.id, thread.fileId))
              .returning({ id: userFiles.id }),
          }));
          expect(written).toMatchObject({
            value: { updated: [], deleted: [] },
          });

          await loseOtherMatter(fixture, "colleague");
          expect(await visibleRows(fixture, "colleague", thread)).toEqual({
            files: [],
            turns: [],
            toolGrants: [],
          });
          expect(await stepContent(fixture, "colleague", thread)).toEqual(
            notFound,
          );
          await fixture.db.insert(workspaceMembers).values({
            workspaceId: fixture.otherMatter,
            userId: fixture.people.colleague,
          });
          expect(
            (await visibleRows(fixture, "colleague", thread)).files,
          ).toHaveLength(1);

          await unshare(fixture, thread);
          expect(await visibleRows(fixture, "colleague", thread)).toEqual({
            files: [],
            turns: [],
            toolGrants: [],
          });
        });
      });
    }

    test("an organization member the thread is not shared with is refused as for a thread that does not exist", async () => {
      await withFixture(async (fixture) => {
        const thread = await seedThread(fixture);
        await SHARES.named(fixture, thread);
        const missing = {
          ...thread,
          threadId: createSafeId<"chatThread">(),
        };
        // The bystander reaches both matters, so only the share separates them.
        expect(await visibleRows(fixture, "bystander", thread)).toEqual({
          files: [],
          turns: [],
          toolGrants: [],
        });
        for (const [shared, absent] of [
          [
            await readThread(fixture, "bystander", thread),
            await readThread(fixture, "bystander", missing),
          ],
          [
            await stepContent(fixture, "bystander", thread),
            await stepContent(fixture, "bystander", missing),
          ],
          [
            await copyThread(fixture, "bystander", thread),
            await copyThread(fixture, "bystander", missing),
          ],
          [
            await markRead(fixture, "bystander", thread, "read"),
            await markRead(fixture, "bystander", missing, "read"),
          ],
          [
            await pin(fixture, "bystander", thread, "pinned"),
            await pin(fixture, "bystander", missing, "pinned"),
          ],
        ]) {
          expect(shared).toMatchObject({ code: 404 });
          expect(shared).toEqual(absent);
        }
        expect(await listed(fixture, "bystander")).toEqual([]);
      });
    });

    test("a shared thread names its owner and each message's author; a private one names no one", async () => {
      await withFixture(async (fixture) => {
        const thread = await seedThread(fixture);
        expect(await readThread(fixture, "owner", thread)).toMatchObject({
          access: { type: "owner", sharing: "private" },
          authorship: { type: "owner" },
        });

        await SHARES.named(fixture, thread);
        const owner = {
          type: "member",
          id: fixture.people.owner,
          name: fixture.names.owner,
          image: "https://avatars.example/olga.png",
        };
        const shared = {
          type: "members",
          owner,
          authors: [
            { messageId: thread.questionId, author: owner },
            { messageId: thread.answerId, author: owner },
          ],
        };
        expect(await readThread(fixture, "colleague", thread)).toMatchObject({
          authorship: shared,
        });
        // The owner of a shared thread sees who wrote it too.
        expect(await readThread(fixture, "owner", thread)).toMatchObject({
          access: { type: "owner", sharing: "shared" },
          authorship: shared,
        });
        // Named and matter-wide at once: the named share is the one that
        // applies, since it is the one the reader can leave.
        await SHARES.matter(fixture, thread);
        expect(await readThread(fixture, "colleague", thread)).toMatchObject({
          access: { type: "participant", via: "member" },
        });
        expect(await listed(fixture, "owner")).toEqual([
          expect.objectContaining({
            id: thread.threadId,
            access: { type: "owner", sharing: "shared" },
          }),
        ]);

        // An older page names its authors the same way.
        const older = await getOlderMessages.handler(
          asTestRaw<Parameters<typeof getOlderMessages.handler>[0]>(
            contextOf(
              fixture,
              "colleague",
              "/v1/chat/threads/:threadId/messages/older",
              {
                params: { threadId: thread.threadId },
                query: {
                  workspaceId: thread.workspaceId,
                  before: encodeMessagePageCursor(thread.answerId),
                },
              },
            ),
          ),
        );
        expect(older).toMatchObject({
          authorship: {
            type: "members",
            owner,
            authors: [{ messageId: thread.questionId, author: owner }],
          },
        });

        // A person who left the organization is named by id alone.
        await fixture.db
          .delete(member)
          .where(
            and(
              eq(member.organizationId, fixture.organizationId),
              eq(member.userId, fixture.people.owner),
            ),
          );
        expect(await readThread(fixture, "colleague", thread)).toMatchObject({
          authorship: {
            type: "members",
            owner: { type: "former_member", id: fixture.people.owner },
          },
        });
      });
    });

    test("a reader cannot stop the owner's turn", async () => {
      await withFixture(async (fixture) => {
        const thread = await seedThread(fixture);
        await fixture.db
          .update(chatTurns)
          .set({
            status: "awaiting-user",
            settledAt: null,
            interactionType: "approval",
            interactionToolCallId: "call-web-search-1",
          })
          .where(eq(chatTurns.id, thread.turnId));
        await SHARES.named(fixture, thread);
        // The reader sees the turn's row: the fixture reaches the boundary.
        expect(
          (await visibleRows(fixture, "colleague", thread)).turns,
        ).toHaveLength(1);
        expect(
          await cancelTurn.handler(
            asTestRaw<Parameters<typeof cancelTurn.handler>[0]>(
              contextOf(
                fixture,
                "colleague",
                "/v1/chat/threads/:threadId/turns/:turnId/cancel",
                {
                  params: { threadId: thread.threadId, turnId: thread.turnId },
                },
              ),
            ),
          ),
        ).toMatchObject({ code: 404 });
        const [turn] = await fixture.db
          .select({ status: chatTurns.status })
          .from(chatTurns)
          .where(eq(chatTurns.id, thread.turnId));
        expect(turn).toEqual({ status: "awaiting-user" });
      });
    });

    for (const [via, shareWith] of Object.entries(SHARES)) {
      test(`shared by ${via}: the reader continues in a private copy of their own, which keeps none of the owner's state and survives the source`, async () => {
        await withFixture(async (fixture) => {
          const thread = await seedThread(fixture);
          await shareWith(fixture, thread);
          const copyId = createSafeId<"chatThread">();
          // No attachment is copied here: the copy's storage path is the
          // owner's fork, covered by its own tests.
          await fixture.db
            .delete(userFiles)
            .where(eq(userFiles.threadId, thread.threadId));

          expect(
            await copyThread(fixture, "colleague", thread, copyId),
          ).toMatchObject({ threadId: copyId });

          const [copy] = await fixture.db
            .select({
              userId: chatThreads.userId,
              workspaceId: chatThreads.workspaceId,
              dataWorkspaceIds: chatThreads.dataWorkspaceIds,
              forkedFromMessageId: chatThreads.forkedFromMessageId,
            })
            .from(chatThreads)
            .where(eq(chatThreads.id, copyId));
          expect(copy).toEqual({
            userId: fixture.people.colleague,
            workspaceId: fixture.matter,
            dataWorkspaceIds: [fixture.matter, fixture.otherMatter],
            // Every answer so far, when no boundary is named.
            forkedFromMessageId: thread.answerId,
          });
          const copied = await fixture.db
            .select({
              userId: chatMessages.userId,
              role: chatMessages.role,
              memoryExtractionEligible: chatMessages.memoryExtractionEligible,
            })
            .from(chatMessages)
            .where(eq(chatMessages.threadId, copyId));
          expect(copied).toHaveLength(2);
          // The owner's words never feed the reader's own memory.
          expect(
            copied.every(
              (row) =>
                row.userId === fixture.people.colleague &&
                !row.memoryExtractionEligible,
            ),
          ).toBe(true);
          // Per-owner state stays with the source: no turns, no grants.
          expect(
            await fixture.db
              .select({ id: chatTurns.id })
              .from(chatTurns)
              .where(eq(chatTurns.threadId, copyId)),
          ).toEqual([]);
          expect(
            await fixture.db
              .select({ id: chatToolGrants.id })
              .from(chatToolGrants)
              .where(eq(chatToolGrants.chatThreadId, copyId)),
          ).toEqual([]);
          const [audit] = await fixture.db
            .select({
              userId: auditLogs.userId,
              metadata: auditLogs.metadata,
            })
            .from(auditLogs)
            .where(
              and(
                eq(auditLogs.resourceId, copyId),
                eq(auditLogs.action, "create"),
              ),
            );
          expect(audit).toMatchObject({
            userId: fixture.people.colleague,
            metadata: {
              parentThreadId: thread.threadId,
              sourceAccess: "participant",
            },
          });

          // The copy is the reader's alone, and survives the source.
          expect(
            (await listed(fixture, "owner")).map((row) => row.id),
          ).not.toContain(copyId);
          await unshare(fixture, thread);
          expect(await copyThread(fixture, "colleague", thread)).toEqual(
            notFound,
          );
          await fixture.db
            .delete(chatThreads)
            .where(eq(chatThreads.id, thread.threadId));
          const readCopy = await getMessages.handler(
            asTestRaw<Parameters<typeof getMessages.handler>[0]>(
              contextOf(
                fixture,
                "colleague",
                "/v1/chat/threads/:threadId/messages",
                {
                  params: { threadId: copyId },
                  query: { workspaceId: fixture.matter },
                },
              ),
            ),
          );
          expect(readCopy).toMatchObject({
            access: { type: "owner" },
            messages: [
              expect.objectContaining({ role: "user" }),
              expect.objectContaining({ role: "assistant" }),
            ],
          });
        });
      });
    }

    test("a reader who loses a contributing matter cannot copy the thread", async () => {
      await withFixture(async (fixture) => {
        const thread = await seedThread(fixture);
        await SHARES.named(fixture, thread);
        await loseOtherMatter(fixture, "colleague");
        expect(await copyThread(fixture, "colleague", thread)).toEqual(
          notFound,
        );
      });
    });

    for (const [via, shareWith] of Object.entries(SHARES)) {
      test(`shared by ${via}: the reader keeps their own read marker and pin, and the owner's stay untouched`, async () => {
        await withFixture(async (fixture) => {
          const thread = await seedThread(fixture);
          await shareWith(fixture, thread);
          const owner = await ownerStates(fixture, thread);
          const colleagueRow = async () =>
            (await listed(fixture, "colleague")).find(
              (row) => row.id === thread.threadId,
            ) ?? panic("The shared thread is not listed for the reader");

          // Never marked: the answer is unread for the reader.
          expect(await colleagueRow()).toMatchObject({
            access: {
              type: "participant",
              role: "view",
              owner: expect.objectContaining({ id: fixture.people.owner }),
              via: via === "named" ? "member" : "matter",
            },
            readState: "unread",
            pinState: "unpinned",
          });
          expect(await markRead(fixture, "colleague", thread, "read")).toEqual({
            readState: "read",
          });
          expect(await pin(fixture, "colleague", thread, "pinned")).toEqual({
            pinState: "pinned",
          });
          expect(await colleagueRow()).toMatchObject({
            readState: "read",
            pinState: "pinned",
          });
          expect(
            (await listed(fixture, "colleague", { pinState: "pinned" })).map(
              (row) => row.id,
            ),
          ).toEqual([thread.threadId]);
          // The owner's own states did not move.
          expect(await ownerStates(fixture, thread)).toEqual(owner);
          expect(
            (await listed(fixture, "owner")).find(
              (row) => row.id === thread.threadId,
            ),
          ).toMatchObject({ pinState: "unpinned" });

          expect(
            await markRead(fixture, "colleague", thread, "unread"),
          ).toEqual({ readState: "unread" });
          expect(await colleagueRow()).toMatchObject({ readState: "unread" });

          // The reader's row is theirs alone.
          const others = await safeDbOf(
            fixture,
            "owner",
          )(
            async (tx) =>
              await tx
                .select({ userId: chatThreadReaderStates.userId })
                .from(chatThreadReaderStates)
                .where(eq(chatThreadReaderStates.threadId, thread.threadId)),
          );
          expect(others).toMatchObject({ value: [] });

          await unshare(fixture, thread);
          expect(
            await markRead(fixture, "colleague", thread, "read"),
          ).toMatchObject({ code: 404 });
          expect(
            await pin(fixture, "colleague", thread, "unpinned"),
          ).toMatchObject({ code: 404 });
          expect(await listed(fixture, "colleague")).toEqual([]);
        });
      });
    }

    test("a reader who loses a contributing matter can no longer mark or pin the thread", async () => {
      await withFixture(async (fixture) => {
        const thread = await seedThread(fixture);
        await SHARES.matter(fixture, thread);
        await loseOtherMatter(fixture, "colleague");
        expect(
          await markRead(fixture, "colleague", thread, "read"),
        ).toMatchObject({ code: 404 });
        expect(await pin(fixture, "colleague", thread, "pinned")).toMatchObject(
          { code: 404 },
        );
      });
    });
  });
}

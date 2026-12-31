import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { asc, eq, inArray, sql } from "drizzle-orm";

import { ZipArchive } from "@stll/docx-core/zip";

import { ACCOUNT_EXPORT_PROJECTIONS } from "@/api/account-export-projections";
import { member, organization, user } from "@/api/db/auth-schema";
import {
  CHAT_TITLE_SOURCE,
  chatMessages,
  chatThreads,
  chatThreadShares,
  ORGANIZATION_ACCESS_STATE,
  organizationAccessStates,
  userFiles,
} from "@/api/db/schema";
import {
  createMembershipSafeDb,
  createScopedDb,
  markRlsDatabase,
} from "@/api/db/scoped";
import { env } from "@/api/env";
import {
  createChatAttachmentPart,
  toPersistedChatMessageContentV3,
} from "@/api/handlers/chat/chat-message-parts";
import { createForkThread } from "@/api/handlers/chat/fork/create";
import { keepChatMessageRewriteOnTx } from "@/api/handlers/chat/thread-shares/rewrites";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import { buildAccountExportArchive } from "@/api/lib/account-export/archive";
import type { AccountExportArchiveDeps } from "@/api/lib/account-export/archive";
import {
  countLeftOutChatContent,
  exportAccountFiles,
  exportAccountRows,
} from "@/api/lib/account-export/pages";
import { createAuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import type { copyOrganizationFile } from "@/api/lib/files/organization-file-usage";
import { createUserFileKey } from "@/api/lib/files/utils";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { toUserFileUrl } from "@/api/lib/user-files/types";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";

// Which words, files and titles of a person's chats without a matter their
// personal file takes: what they wrote there themselves. The chats are copied
// with the real handler and edited through the real rewrite record.

const databaseUrl = process.env["DATABASE_URL"];
const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";
const ROUTE = "/v1/chat/threads/:threadId/fork" satisfies ApiRoutePath;
const askedAt = new Date("2026-11-02T08:30:00.000Z");

const seedPeople = async (db: GatedTestDb) => {
  const organizationId = mintAuthProviderId<"organization">();
  const people = {
    author: mintAuthProviderId<"user">(),
    colleague: mintAuthProviderId<"user">(),
  };
  await db.insert(organization).values({
    id: organizationId,
    name: "Dvořáková Kalina advokáti",
    slug: organizationId,
    createdAt: askedAt,
  });
  await db.insert(organizationAccessStates).values({
    organizationId,
    state: ORGANIZATION_ACCESS_STATE.selfManagedKeys,
  });
  await db.insert(user).values(
    Object.values(people).map((id) => ({
      id,
      name: "Petr Kalina",
      email: `${id}@example.test`,
    })),
  );
  await db.insert(member).values(
    Object.values(people).map((userId) => ({
      id: mintAuthProviderIdValue(),
      organizationId,
      userId,
      role: "member",
      createdAt: askedAt,
    })),
  );
  return { db, organizationId, people };
};

type Fixture = Awaited<ReturnType<typeof seedPeople>>;
type Person = keyof Fixture["people"];

const withPeople = async (run: (fixture: Fixture) => Promise<void>) => {
  if (databaseUrl === undefined) {
    panic("DATABASE_URL required");
  }
  await withGatedTestClients(databaseUrl, async ({ openClient }) => {
    const { db } = openClient();
    const fixture = await seedPeople(db);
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
      await deleteOrganizationsForTest(db, [fixture.organizationId]);
      await db
        .delete(user)
        .where(inArray(user.id, Object.values(fixture.people)));
    }
  });
};

/** Stores a question of `person`, written now unless a time is given. */
const ask = async (
  { db, people }: Fixture,
  {
    at,
    person,
    text,
    threadId,
  }: {
    at?: Date;
    person: Person;
    text: string;
    threadId: SafeId<"chatThread">;
  },
) => {
  const id = createSafeId<"chatMessage">();
  await db.insert(chatMessages).values({
    id,
    threadId,
    userId: people[person],
    role: "user",
    content: toPersistedChatMessageContentV3({
      data: [{ type: "text", content: text }],
    }),
    ...(at === undefined ? {} : { createdAt: at }),
  });
  return id;
};

const addFile = async (
  { db, organizationId, people }: Fixture,
  {
    fileName,
    person,
    threadId,
  }: { fileName: string; person: Person; threadId: SafeId<"chatThread"> },
) => {
  const id = createSafeId<"userFile">();
  const s3Key = createUserFileKey({
    fileId: id,
    mimeType: "image/png",
    organizationId,
  });
  await db.insert(userFiles).values({
    id,
    userId: people[person],
    fileName,
    mimeType: "image/png",
    sizeBytes: 4,
    sha256Hex: "a".repeat(64),
    s3Key,
    threadId,
  });
  return { id, s3Key };
};

/** A titled chat without a matter: one question and its answer. */
const seedChat = async (
  fixture: Fixture,
  { owner, text }: { owner: Person; text: string },
) => {
  const threadId = createSafeId<"chatThread">();
  await fixture.db.insert(chatThreads).values({
    id: threadId,
    organizationId: fixture.organizationId,
    userId: fixture.people[owner],
    title: `Typed by ${owner}`,
    titleSource: CHAT_TITLE_SOURCE.USER,
    createdAt: askedAt,
  });
  const questionId = await ask(fixture, {
    at: askedAt,
    person: owner,
    text,
    threadId,
  });
  await fixture.db.insert(chatMessages).values({
    id: createSafeId<"chatMessage">(),
    threadId,
    userId: fixture.people[owner],
    role: "assistant",
    content: toPersistedChatMessageContentV3({
      data: [{ type: "text", content: "Dva roky od předání." }],
    }),
    createdAt: new Date(askedAt.getTime() + 60_000),
  });
  return { questionId, threadId };
};

const shareWith = async (
  { db, organizationId, people }: Fixture,
  {
    from,
    threadId,
    to,
  }: { from: Person; threadId: SafeId<"chatThread">; to: Person },
) =>
  await db.insert(chatThreadShares).values({
    threadId,
    organizationId,
    targetKind: "member",
    userId: people[to],
    role: "cowork",
    invitedByUserId: people[from],
  });

const copyChat = async (
  { db, organizationId, people }: Fixture,
  { by, threadId }: { by: Person; threadId: SafeId<"chatThread"> },
) => {
  const forkThread = createForkThread({
    fileUsageDb:
      asTestRaw<NonNullable<Parameters<typeof copyOrganizationFile>[0]["db"]>>(
        db,
      ),
    flushSearchRepairs: async () => ({ failed: 0, repaired: 0 }),
  });
  const newThreadId = createSafeId<"chatThread">();
  const request = new Request(`https://api.stella.test${ROUTE}`);
  const answer = await forkThread.handler(
    asTestRaw<Parameters<typeof forkThread.handler>[0]>({
      body: { newThreadId },
      getWorkspaceAccess: async () => await Promise.resolve(null),
      memberRole: sessionMemberRole("member"),
      params: { threadId },
      query: {},
      recordAuditEvent: createAuditRecorder({
        organizationId,
        userId: people[by],
        workspaceId: null,
        request,
        server: null,
      }),
      request,
      route: ROUTE,
      safeDb: createMembershipSafeDb(markRlsDatabase(db), {
        organizationId,
        serverValidatedWorkspaceIds: [],
        userId: people[by],
      }),
      session: { activeOrganizationId: organizationId },
      user: { id: people[by] },
    }),
  );
  expect(answer).toMatchObject({ threadId: newThreadId });
  return newThreadId;
};

/**
 * Changes a message's text in a shared chat and keeps who did it, under the
 * row policies of the person who edits.
 */
const editAs = async (
  { db, organizationId, people }: Fixture,
  {
    by,
    messageId,
    kind = "edit",
    text,
    threadId,
  }: {
    by: Person;
    kind?: "edit" | "regenerate";
    messageId: SafeId<"chatMessage">;
    text: string;
    threadId: SafeId<"chatThread">;
  },
) => {
  const scopedDb = driverScopedDb(
    createScopedDb(markRlsDatabase(db), [], organizationId, people[by]),
  );
  const edited = await scopedDb(async (tx) => {
    await keepChatMessageRewriteOnTx({
      editorUserId: people[by],
      keeping: { type: "edit-history", held: false },
      kind,
      recordAuditEvent: createAuditRecorder({
        organizationId,
        userId: people[by],
        workspaceId: null,
        request: new Request("https://api.stella.test"),
        server: null,
      }),
      removedMessageIds: [],
      replacedMessageId: messageId,
      threadId,
      tx,
      workspaceId: null,
    });
    return await tx
      .update(chatMessages)
      .set({
        content: toPersistedChatMessageContentV3({
          data: [{ type: "text", content: text }],
        }),
      })
      .where(eq(chatMessages.id, messageId))
      .returning({ id: chatMessages.id });
  });
  // A policy that hides the message would change nothing, in silence.
  expect(edited).toEqual([{ id: messageId }]);
};

/** The personal file of `person`, as they would download it. */
const personalFileOf = async ({ db, people }: Fixture, person: Person) => {
  const scopedDatabase = markRlsDatabase(db);
  const published: Uint8Array[] = [];
  await buildAccountExportArchive({
    projections: ACCOUNT_EXPORT_PROJECTIONS,
    db,
    userId: people[person],
    objectKey: "personal-file.zip",
    signal: new AbortController().signal,
    deps: {
      rows: (options) => exportAccountRows({ ...options, scopedDatabase }),
      files: (options) => exportAccountFiles({ ...options, scopedDatabase }),
      leftOut: async (options) =>
        await countLeftOutChatContent({ ...options, scopedDatabase }),
      openObject: async () => ({
        body: new Response("file").body ?? panic("A body required"),
        contentLength: 4,
      }),
      publish: async ({ bytes }) => {
        published.push(new Uint8Array(await bytes.arrayBuffer()));
      },
    } satisfies AccountExportArchiveDeps,
  });
  const archive = await ZipArchive.read(
    published.at(0) ?? panic("Archive publication required"),
  );
  const read = async (name: string) =>
    (await archive.entry(name)?.text()) ?? panic(`${name} required`);
  const messages: { data: { parts: { content: string }[] } }[] = JSON.parse(
    await read("chat_messages.json"),
  );
  const threads: { data: { id: string; title: string | null } }[] = JSON.parse(
    await read("chat_threads.json"),
  );
  const files: { data: { fileName: string } }[] = JSON.parse(
    await read("user_files.json"),
  );
  const manifest: { leftOut: unknown } = JSON.parse(
    await read("manifest.json"),
  );
  return {
    words: messages
      .flatMap(({ data }) => data.parts.map(({ content }) => content))
      .toSorted(),
    titles: new Map(threads.map(({ data }) => [data.id, data.title])),
    files: files.map(({ data }) => data.fileName).toSorted(),
    leftOut: manifest.leftOut,
  };
};

const NOTHING = {
  copiedMessages: 0,
  messagesEditedByOthers: 0,
  copiedFiles: 0,
  copiedChatTitles: 0,
};

describe.skipIf(!enabled)("chats in the personal file", () => {
  test("a copied chat gives what the person wrote there after the copy, not what came with it", async () => {
    await withPeople(async (fixture) => {
      const source = await seedChat(fixture, {
        owner: "colleague",
        text: "Written by the colleague",
      });
      await shareWith(fixture, {
        from: "colleague",
        threadId: source.threadId,
        to: "author",
      });
      const copy = await copyChat(fixture, {
        by: "author",
        threadId: source.threadId,
      });
      await ask(fixture, {
        person: "author",
        text: "Written after the copy",
        threadId: copy,
      });

      const file = await personalFileOf(fixture, "author");
      expect(file.words).toEqual(["Written after the copy"]);
      expect(file.titles).toEqual(new Map([[copy, null]]));
      expect(file.leftOut).toEqual({
        ...NOTHING,
        copiedMessages: 1,
        copiedChatTitles: 1,
      });
      // The colleague's own file is not touched by the copy.
      const colleagues = await personalFileOf(fixture, "colleague");
      expect(colleagues).toMatchObject({
        words: ["Written by the colleague"],
        leftOut: NOTHING,
      });
      expect(colleagues.titles).toEqual(
        new Map([[source.threadId, "Typed by colleague"]]),
      );
    });
  });

  test("a copy of the person's own chat repeats nothing: the words stand once, from the chat they were written in", async () => {
    await withPeople(async (fixture) => {
      const source = await seedChat(fixture, {
        owner: "author",
        text: "Written by the author",
      });
      const copy = await copyChat(fixture, {
        by: "author",
        threadId: source.threadId,
      });
      await ask(fixture, {
        person: "author",
        text: "Written after the copy",
        threadId: copy,
      });

      const file = await personalFileOf(fixture, "author");
      expect(file.words).toEqual([
        "Written after the copy",
        "Written by the author",
      ]);
      expect(file.titles).toEqual(
        new Map([
          [source.threadId, "Typed by author"],
          [copy, null],
        ]),
      );
    });
  });

  test("a message as old as the copy itself came with it, and the next one did not", async () => {
    await withPeople(async (fixture) => {
      const { db } = fixture;
      const source = await seedChat(fixture, {
        owner: "colleague",
        text: "Written in the same moment",
      });
      await shareWith(fixture, {
        from: "colleague",
        threadId: source.threadId,
        to: "author",
      });
      const copy = await copyChat(fixture, {
        by: "author",
        threadId: source.threadId,
      });
      const next = await ask(fixture, {
        person: "author",
        text: "Written a microsecond later",
        threadId: copy,
      });
      const [first] = await db
        .select({ id: chatMessages.id })
        .from(chatMessages)
        .where(eq(chatMessages.threadId, copy))
        .orderBy(asc(chatMessages.createdAt), asc(chatMessages.id))
        .limit(1);
      const copiedAt = sql`(SELECT ${chatThreads.createdAt} FROM ${chatThreads} WHERE ${chatThreads.id} = ${copy})`;
      await db
        .update(chatMessages)
        .set({ createdAt: copiedAt })
        .where(eq(chatMessages.id, first?.id ?? panic("A copy required")));
      await db
        .update(chatMessages)
        .set({ createdAt: sql`${copiedAt} + interval '1 microsecond'` })
        .where(eq(chatMessages.id, next));

      const file = await personalFileOf(fixture, "author");
      expect(file.words).toEqual(["Written a microsecond later"]);
      expect(file.leftOut).toMatchObject({ copiedMessages: 1 });
    });
  });

  test("files that came with the copy stay out, files added to it are in", async () => {
    await withPeople(async (fixture) => {
      const source = await seedChat(fixture, {
        owner: "colleague",
        text: "Written by the colleague",
      });
      const attached = await addFile(fixture, {
        fileName: "came-with-the-copy.png",
        person: "colleague",
        threadId: source.threadId,
      });
      await fixture.db
        .update(chatMessages)
        .set({
          content: toPersistedChatMessageContentV3({
            data: [
              { type: "text", content: "Written by the colleague" },
              createChatAttachmentPart({
                url: toUserFileUrl(attached.id),
                mimeType: "image/png",
                filename: "came-with-the-copy.png",
              }),
            ],
          }),
        })
        .where(eq(chatMessages.id, source.questionId));
      await shareWith(fixture, {
        from: "colleague",
        threadId: source.threadId,
        to: "author",
      });
      const storage = startFakeS3();
      try {
        storage.put(env.S3_BUCKET, attached.s3Key, "file", "image/png");
        const copy = await copyChat(fixture, {
          by: "author",
          threadId: source.threadId,
        });
        expect(
          await fixture.db
            .select({ userId: userFiles.userId })
            .from(userFiles)
            .where(eq(userFiles.threadId, copy)),
        ).toEqual([{ userId: fixture.people.author }]);
        await addFile(fixture, {
          fileName: "added-later.png",
          person: "author",
          threadId: copy,
        });
      } finally {
        storage.stop();
      }

      const file = await personalFileOf(fixture, "author");
      expect(file.files).toEqual(["added-later.png"]);
      expect(file.leftOut).toMatchObject({ copiedFiles: 1 });
    });
  });

  test("the last edit decides whose words a message shows", async () => {
    await withPeople(async (fixture) => {
      const { questionId, threadId } = await seedChat(fixture, {
        owner: "author",
        text: "Written by the author",
      });
      await shareWith(fixture, { from: "author", threadId, to: "colleague" });
      const edit = { messageId: questionId, threadId };

      // Asking for another answer changes no word of the question.
      await editAs(fixture, {
        ...edit,
        by: "colleague",
        kind: "regenerate",
        text: "Written by the author",
      });
      expect(await personalFileOf(fixture, "author")).toMatchObject({
        words: ["Written by the author"],
        leftOut: NOTHING,
      });

      await editAs(fixture, {
        ...edit,
        by: "colleague",
        text: "Edited by the colleague",
      });
      expect(await personalFileOf(fixture, "author")).toMatchObject({
        words: [],
        leftOut: { ...NOTHING, messagesEditedByOthers: 1 },
      });

      await editAs(fixture, {
        ...edit,
        by: "author",
        text: "Edited back by the author",
      });
      expect(await personalFileOf(fixture, "author")).toMatchObject({
        words: ["Edited back by the author"],
        leftOut: NOTHING,
      });
    });
  });

  test("an edit counts for its own message alone, also once the editor's account is gone", async () => {
    await withPeople(async (fixture) => {
      const { db, people } = fixture;
      const first = await seedChat(fixture, {
        owner: "author",
        text: "First question",
      });
      await ask(fixture, {
        person: "author",
        text: "Second question",
        threadId: first.threadId,
      });
      await shareWith(fixture, {
        from: "author",
        threadId: first.threadId,
        to: "colleague",
      });
      await editAs(fixture, {
        by: "colleague",
        messageId: first.questionId,
        text: "Edited by the colleague",
        threadId: first.threadId,
      });
      await db.delete(member).where(eq(member.userId, people.colleague));
      await db.delete(user).where(eq(user.id, people.colleague));

      expect(await personalFileOf(fixture, "author")).toMatchObject({
        words: ["Second question"],
        leftOut: { ...NOTHING, messagesEditedByOthers: 1 },
      });
    });
  });

  test("a copied message edited by a colleague is counted once, and a title nobody typed is not counted", async () => {
    await withPeople(async (fixture) => {
      const { db } = fixture;
      const source = await seedChat(fixture, {
        owner: "author",
        text: "Written by the author",
      });
      await db
        .update(chatThreads)
        .set({ titleSource: CHAT_TITLE_SOURCE.AI })
        .where(eq(chatThreads.id, source.threadId));
      const copy = await copyChat(fixture, {
        by: "author",
        threadId: source.threadId,
      });
      await shareWith(fixture, {
        from: "author",
        threadId: copy,
        to: "colleague",
      });
      const [copied] = await db
        .select({ id: chatMessages.id })
        .from(chatMessages)
        .where(eq(chatMessages.threadId, copy))
        .orderBy(asc(chatMessages.createdAt), asc(chatMessages.id))
        .limit(1);
      await editAs(fixture, {
        by: "colleague",
        messageId: copied?.id ?? panic("A copy required"),
        text: "Edited by the colleague",
        threadId: copy,
      });

      expect(await personalFileOf(fixture, "author")).toMatchObject({
        words: ["Written by the author"],
        leftOut: { ...NOTHING, copiedMessages: 1 },
      });
    });
  });

  test("a title recorded as copied is left out and counted like one the copy took over before", async () => {
    await withPeople(async (fixture) => {
      const source = await seedChat(fixture, {
        owner: "author",
        text: "Written by the author",
      });
      const copy = await copyChat(fixture, {
        by: "author",
        threadId: source.threadId,
      });
      await fixture.db
        .update(chatThreads)
        .set({ titleSource: CHAT_TITLE_SOURCE.COPIED })
        .where(eq(chatThreads.id, copy));

      const file = await personalFileOf(fixture, "author");
      expect(file.titles.get(copy)).toBeNull();
      expect(file.leftOut).toEqual({
        ...NOTHING,
        copiedMessages: 1,
        copiedChatTitles: 1,
      });
    });
  });
});

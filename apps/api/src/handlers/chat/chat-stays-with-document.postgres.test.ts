/**
 * Two members of a matter each have a chat about the same document. Whoever
 * writes the next version, and however, each finds their own chat again in the
 * document's panel and in their chat list.
 */
import { panic } from "better-result";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { and, eq, inArray, sql } from "drizzle-orm";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { waitForExternalState } from "@stll/property-testing/external-state";

import { member, user } from "@/api/db/auth-schema";
import {
  chatMessages,
  chatThreads,
  entities,
  entityVersions,
  fields,
  fileChatThreads,
  properties,
  workspaceMembers,
} from "@/api/db/schema";
import { createMembershipSafeDb, markRlsDatabase } from "@/api/db/scoped";
import { toPersistedChatMessageContentV3 } from "@/api/handlers/chat/chat-message-parts";
import { lockFileChatStart } from "@/api/handlers/chat/file-thread-mapping";
import readFileThread from "@/api/handlers/chat/read-file-thread";
import resolveFileThread from "@/api/handlers/chat/resolve-file-thread";
import getThreads from "@/api/handlers/chat/threads/list";
import { clearLinkedAgentWrite } from "@/api/handlers/sharepoint/sync/agent-write";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { CALLER_AUTHORIZED } from "@/api/lib/entities/buffer-write-authority";
import { createEntityVersionFromBuffer } from "@/api/lib/entity-versions/create-entity-version-from-buffer";
import { serverBuiltFileEncryption } from "@/api/lib/files/detect-file-encryption";
import { allocateFileObject } from "@/api/lib/files/file-object-ids";
import { openGatedTestDatabase } from "@/api/tests/gated-test-database";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { seedDocumentMatter } from "@/api/tests/helpers/document-matter-fixture";
import type { SeededDocumentMatter } from "@/api/tests/helpers/document-matter-fixture";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import {
  createTestHandlerContext,
  NO_AUDIT,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { countHeldLockWaiters } from "@/api/tests/helpers/held-lock-waiters";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";

const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

const PEOPLE = ["editor", "colleague"] as const;
type Person = (typeof PEOPLE)[number];

const noAudit = async () => undefined;

describe.skipIf(!enabled)("a document's chats after a new version", () => {
  const databaseUrl = process.env["DATABASE_URL"] ?? "";
  const { db, cleanUp } = openGatedTestDatabase(databaseUrl, { max: 2 });
  const organizations: SafeId<"organization">[] = [];
  const users: SafeId<"user">[] = [];
  let store: FakeS3;
  let f: SeededDocumentMatter;
  let people: Record<Person, SafeId<"user">>;
  let chats: Record<Person, SafeId<"chatThread">>;

  const writeIn = async (
    threadId: SafeId<"chatThread">,
    userId: SafeId<"user">,
  ) => {
    await db.insert(chatMessages).values({
      id: createSafeId<"chatMessage">(),
      threadId,
      userId,
      workspaceId: f.workspaceId,
      role: "user",
      content: toPersistedChatMessageContentV3({
        data: [{ type: "text", content: "Who bears the repairs?" }],
      }),
    });
  };

  const seedChat = async (
    userId: SafeId<"user">,
    fieldId: SafeId<"field"> = f.currentFieldId,
  ) => {
    const threadId = createSafeId<"chatThread">();
    await db.insert(chatThreads).values({
      id: threadId,
      organizationId: f.organizationId,
      userId,
      title: "Lease",
      workspaceId: f.workspaceId,
      dataWorkspaceIds: [f.workspaceId],
    });
    await db.insert(fileChatThreads).values({
      id: createSafeId<"fileChatThread">(),
      organizationId: f.organizationId,
      workspaceId: f.workspaceId,
      userId,
      entityId: f.entityId,
      fieldId,
      chatThreadId: threadId,
    });
    await writeIn(threadId, userId);
    return threadId;
  };

  /** The document's file as the version before the current one stores it. */
  const earlierFile = async () => {
    const [file] = await db
      .select({ id: fields.id })
      .from(fields)
      .where(eq(fields.entityVersionId, f.earlierVersionId));
    return file?.id ?? panic("The earlier version holds no file");
  };

  const forgetChat = async (person: Person) => {
    await db.delete(chatThreads).where(eq(chatThreads.id, chats[person]));
  };

  beforeEach(async () => {
    store = startFakeS3();
    f = await seedDocumentMatter(db);
    const colleague = mintAuthProviderId<"user">();
    organizations.push(f.organizationId);
    users.push(f.userId, colleague);
    await db.insert(user).values({
      id: colleague,
      name: "Colleague",
      email: `${colleague}@example.test`,
    });
    await db.insert(member).values({
      id: Bun.randomUUIDv7(),
      organizationId: f.organizationId,
      userId: colleague,
      role: "member",
      createdAt: sql`now()`,
    });
    await db.insert(workspaceMembers).values({
      id: createSafeId<"workspaceMember">(),
      workspaceId: f.workspaceId,
      userId: colleague,
    });
    people = { editor: f.userId, colleague };
    chats = {
      editor: await seedChat(people.editor),
      colleague: await seedChat(people.colleague),
    };
  });
  afterEach(() => {
    store.stop();
  });
  cleanUp(async () => {
    // A message keeps its matter from being deleted.
    await db
      .delete(chatThreads)
      .where(inArray(chatThreads.organizationId, organizations));
    await deleteOrganizationsForTest(db, organizations);
    for (const userId of users) {
      await db.delete(user).where(eq(user.id, userId));
    }
  });

  /** No matter is vouched for, so the database decides who reaches it. */
  const requestDb = (person: Person) =>
    createMembershipSafeDb(markRlsDatabase(db), {
      organizationId: f.organizationId,
      serverValidatedWorkspaceIds: [],
      userId: people[person],
    });

  const requestOf = (person: Person) => ({
    safeDb: requestDb(person),
    scopedDb: NO_DB,
    session: { activeOrganizationId: f.organizationId },
    user: { id: people[person] },
    workspaceId: f.workspaceId,
  });

  const newVersion = async (how: "automatic edit" | "ordinary save") => {
    const safeDb = requestDb("editor");
    const buffer = new TextEncoder().encode("Revised lease");
    const writer = {
      safeDb,
      authority: CALLER_AUTHORIZED,
      organizationId: f.organizationId,
      workspaceId: f.workspaceId,
      userId: people.editor,
      recordAuditEvent: noAudit,
    };
    const automaticEdit = async () => ({
      type: "automatic-docx-edit" as const,
      expectedCurrentVersionId: f.currentVersionId,
      filePropertyId: f.propertyId,
      replacedFileFieldId: f.currentFieldId,
      linkedWrite: (
        await clearLinkedAgentWrite({
          writer,
          entityId: f.entityId,
          expectedCurrentVersionId: f.currentVersionId,
          filePropertyId: f.propertyId,
          bytes: buffer,
          now: new Date("2026-10-15T09:00:00Z"),
        })
      ).unwrap(),
    });
    (
      await createEntityVersionFromBuffer({
        ...writer,
        entityId: f.entityId,
        buffer,
        fileName: "lease.docx",
        mimeType: DOCX_MIME_TYPE,
        encryption: serverBuiltFileEncryption(),
        source: null,
        writePolicy:
          how === "automatic edit"
            ? await automaticEdit()
            : { type: "replace-current-file" },
      })
    ).unwrap();
    const [current] = await db
      .select({ fieldId: fields.id })
      .from(entities)
      .innerJoin(fields, eq(fields.entityVersionId, entities.currentVersionId))
      .where(eq(entities.id, f.entityId));
    return current?.fieldId ?? panic("The new version holds no file");
  };

  const openPanel = async (person: Person, fieldId: SafeId<"field">) =>
    await readFileThread.handler(
      createTestHandlerContext<Parameters<typeof readFileThread.handler>[0]>({
        ...requestOf(person),
        audit: NO_AUDIT,
        query: { entityId: f.entityId, fieldId },
      }),
    );

  /** The chat the document's panel opens with, and how much it shows. */
  const panelOf = async (person: Person, fieldId: SafeId<"field">) => {
    const read = await openPanel(person, fieldId);
    return "threadId" in read
      ? { threadId: read.threadId, messages: read.messages.length }
      : panic(`The panel refused: ${JSON.stringify(read)}`);
  };

  /** The chat a first message in the panel goes to. */
  const sendTargetOf = async (person: Person, fieldId: SafeId<"field">) => {
    const resolved = await resolveFileThread.handler(
      createTestHandlerContext<Parameters<typeof resolveFileThread.handler>[0]>(
        {
          ...requestOf(person),
          audit: noAudit,
          body: { entityId: f.entityId, fieldId },
        },
      ),
    );
    return "threadId" in resolved
      ? resolved.threadId
      : panic(`The panel refused: ${JSON.stringify(resolved)}`);
  };

  const listedChatsOf = async (person: Person) => {
    const listed = await getThreads.handler(
      createTestHandlerContext<Parameters<typeof getThreads.handler>[0]>({
        ...requestOf(person),
        audit: NO_AUDIT,
        query: { limit: 50 },
      }),
    );
    return "workspaces" in listed
      ? listed.workspaces.flatMap(({ threads }) => threads.map(({ id }) => id))
      : panic(`The chat list refused: ${JSON.stringify(listed)}`);
  };

  test.each(
    (["automatic edit", "ordinary save"] as const).flatMap((how) =>
      PEOPLE.map((person) => ({ how, person })),
    ),
  )("after an $how the $person keeps their chat", async ({ how, person }) => {
    const earlier = f.currentFieldId;
    const current = await newVersion(how);

    for (const shown of [current, earlier]) {
      expect(await panelOf(person, shown)).toEqual({
        threadId: chats[person],
        messages: 1,
      });
      expect(await sendTargetOf(person, shown)).toBe(chats[person]);
    }
    expect(await listedChatsOf(person)).toEqual([chats[person]]);
  });

  test("before a chat begins every version names the same file column", async () => {
    await forgetChat("editor");
    const earlier = f.currentFieldId;
    const current = await newVersion("ordinary save");

    for (const shown of [earlier, current]) {
      expect(await openPanel("editor", shown)).toMatchObject({
        filePropertyId: f.propertyId,
        threadId: null,
      });
    }
  });

  test("another file of the same document has its own chat", async () => {
    const propertyId = createSafeId<"property">();
    const annex = createSafeId<"field">();
    await db.insert(properties).values({
      id: propertyId,
      workspaceId: f.workspaceId,
      name: "Annex",
      content: { type: "file", version: 1 },
      tool: { type: "manual-input", version: 1 },
      status: "fresh",
      system: false,
      kinds: ["document"],
    });
    await db.insert(fields).values({
      id: annex,
      entityVersionId: f.currentVersionId,
      workspaceId: f.workspaceId,
      propertyId,
      content: {
        type: "file",
        version: 1,
        id: allocateFileObject(),
        fileName: "annex.docx",
        mimeType: DOCX_MIME_TYPE,
        sizeBytes: 10,
        sha256Hex: "b".repeat(64),
        encrypted: false,
        pdfFileId: null,
      },
    });

    expect((await panelOf("editor", annex)).threadId).toBeNull();
    const annexChat = await sendTargetOf("editor", annex);
    expect(annexChat).not.toBe(chats.editor);
    expect((await panelOf("editor", annex)).threadId).toBe(annexChat);
    expect((await panelOf("editor", f.currentFieldId)).threadId).toBe(
      chats.editor,
    );
  });

  test("of two chats on two versions the last written one opens", async () => {
    const earlier = await earlierFile();
    const older = await seedChat(people.editor, earlier);
    const both = [older, chats.editor].toSorted();

    for (const lastWritten of [older, chats.editor, older]) {
      await writeIn(lastWritten, people.editor);
      for (const shown of [earlier, f.currentFieldId]) {
        expect((await panelOf("editor", shown)).threadId).toBe(lastWritten);
        expect(await sendTargetOf("editor", shown)).toBe(lastWritten);
      }
      expect((await listedChatsOf("editor")).toSorted()).toEqual(both);
    }
  });

  /** A chat that also drew on a matter its member is not in. */
  const closeChat = async (threadId: SafeId<"chatThread">) => {
    await db
      .update(chatThreads)
      .set({
        dataWorkspaceIds: [f.workspaceId, createSafeId<"workspace">()],
      })
      .where(eq(chatThreads.id, threadId));
  };

  const setAside = async (threadId: SafeId<"chatThread">) => {
    const [link] = await db
      .select({ detachedAt: fileChatThreads.detachedAt })
      .from(fileChatThreads)
      .where(eq(fileChatThreads.chatThreadId, threadId));
    return link === undefined
      ? panic("The chat lost its file")
      : link.detachedAt !== null;
  };

  test("a chat the member cannot open gives way to one on another version", async () => {
    const earlier = await earlierFile();
    const readable = await seedChat(people.editor, earlier);
    await writeIn(chats.editor, people.editor);
    await closeChat(chats.editor);

    for (const shown of [f.currentFieldId, earlier]) {
      expect((await panelOf("editor", shown)).threadId).toBe(readable);
      expect(await sendTargetOf("editor", shown)).toBe(readable);
    }
    expect(await setAside(chats.editor)).toBe(false);
  });

  test("a chat the member cannot open makes room for one new chat on every version", async () => {
    const earlier = f.currentFieldId;
    const current = await newVersion("ordinary save");
    await closeChat(chats.editor);

    expect((await panelOf("editor", current)).threadId).toBeNull();
    expect(await setAside(chats.editor)).toBe(false);

    const started = await sendTargetOf("editor", current);
    expect(started).not.toBe(chats.editor);
    expect(await setAside(chats.editor)).toBe(true);
    for (const shown of [earlier, current]) {
      expect((await panelOf("editor", shown)).threadId).toBe(started);
      expect(await sendTargetOf("editor", shown)).toBe(started);
    }
  });

  test("a member taken off the matter does not get the chat back", async () => {
    const current = await newVersion("ordinary save");
    await db
      .delete(workspaceMembers)
      .where(
        and(
          eq(workspaceMembers.workspaceId, f.workspaceId),
          eq(workspaceMembers.userId, people.colleague),
        ),
      );

    for (const shown of [current, f.currentFieldId]) {
      expect(await openPanel("colleague", shown)).toEqual({
        code: 404,
        response: { message: "Not found" },
      });
    }
    expect(await listedChatsOf("colleague")).toEqual([]);
  });

  test("a member who may only read documents starts a chat too", async () => {
    await forgetChat("colleague");
    await db
      .update(member)
      .set({ role: "intern" })
      .where(eq(member.userId, people.colleague));

    const started = await sendTargetOf("colleague", f.currentFieldId);
    const current = await newVersion("ordinary save");
    expect(await sendTargetOf("colleague", current)).toBe(started);
  });

  test("the chat outlives the version it began on", async () => {
    const current = await newVersion("ordinary save");
    await db
      .update(entityVersions)
      .set({ deletedAt: sql`now()` })
      .where(eq(entityVersions.id, f.currentVersionId));

    expect((await panelOf("editor", current)).threadId).toBe(chats.editor);
    expect(await sendTargetOf("editor", current)).toBe(chats.editor);
  });

  test("the chat stays in the list when the document is deleted", async () => {
    await db.delete(entities).where(eq(entities.id, f.entityId));

    expect(await listedChatsOf("editor")).toEqual([chats.editor]);
  });

  test("two first messages on two versions go to one chat", async () => {
    await forgetChat("editor");
    const earlier = await earlierFile();
    const first = await db.transaction(async (holder) => {
      await lockFileChatStart(holder, {
        entityId: f.entityId,
        fieldId: earlier,
        userId: people.editor,
        workspaceId: f.workspaceId,
      });
      const waiting = sendTargetOf("editor", f.currentFieldId);
      await waitForExternalState({
        description: "the second first message waits for the first",
        read: async () =>
          (await countHeldLockWaiters(
            async (text) => await holder.execute(sql.raw(text)),
            { locktypes: ["advisory"] },
          )) > 0,
      });
      const threadId = createSafeId<"chatThread">();
      await holder.insert(chatThreads).values({
        id: threadId,
        organizationId: f.organizationId,
        userId: people.editor,
        title: "Lease",
        workspaceId: f.workspaceId,
        dataWorkspaceIds: [f.workspaceId],
      });
      await holder.insert(fileChatThreads).values({
        id: createSafeId<"fileChatThread">(),
        organizationId: f.organizationId,
        workspaceId: f.workspaceId,
        userId: people.editor,
        entityId: f.entityId,
        fieldId: earlier,
        chatThreadId: threadId,
      });
      return { threadId, waiting };
    });

    expect(await first.waiting).toBe(first.threadId);
    expect(
      await db.$count(chatThreads, eq(chatThreads.userId, people.editor)),
    ).toBe(1);
  });
});

/**
 * Two members of a matter each have a chat about the same document. Whoever
 * writes the next version, and however, each finds their own chat again in the
 * document's panel and in their chat list.
 */
import { panic } from "better-result";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import { member, user } from "@/api/db/auth-schema";
import {
  chatMessages,
  chatThreads,
  entities,
  fields,
  fileChatThreads,
  workspaceMembers,
} from "@/api/db/schema";
import { createMembershipSafeDb, markRlsDatabase } from "@/api/db/scoped";
import { toPersistedChatMessageContentV3 } from "@/api/handlers/chat/chat-message-parts";
import readFileThread from "@/api/handlers/chat/read-file-thread";
import resolveFileThread from "@/api/handlers/chat/resolve-file-thread";
import getThreads from "@/api/handlers/chat/threads/list";
import { clearLinkedAgentWrite } from "@/api/handlers/sharepoint/sync/agent-write";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { CALLER_AUTHORIZED } from "@/api/lib/entities/buffer-write-authority";
import { createEntityVersionFromBuffer } from "@/api/lib/entity-versions/create-entity-version-from-buffer";
import { serverBuiltFileEncryption } from "@/api/lib/files/detect-file-encryption";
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

  const seedChat = async (userId: SafeId<"user">) => {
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
      fieldId: f.currentFieldId,
      chatThreadId: threadId,
    });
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
    return threadId;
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

  const requestDb = (person: Person) =>
    createMembershipSafeDb(markRlsDatabase(db), {
      organizationId: f.organizationId,
      serverValidatedWorkspaceIds: [f.workspaceId],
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

  /** The chat the document's panel opens with, and how much it shows. */
  const panelOf = async (person: Person, fieldId: SafeId<"field">) => {
    const read = await readFileThread.handler(
      createTestHandlerContext<Parameters<typeof readFileThread.handler>[0]>({
        ...requestOf(person),
        audit: NO_AUDIT,
        query: { entityId: f.entityId, fieldId },
      }),
    );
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
});

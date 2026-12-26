// Whom a document's comment names is told from the stored file alone: each
// test stores a version, runs what that version owes and reads back who heard.

import { panic } from "better-result";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { sha256Hex } from "@stll/sha256/node";

import { user } from "@/api/db/auth-schema";
import type { SafeDb } from "@/api/db/safe-db";
import {
  desktopEditSessions,
  documentCommentMentions,
  entities,
  entityVersions,
  fields,
  notifications,
  owedWork,
  properties,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import type { CommentMentionIntent } from "@/api/db/schema";
import { createMembershipSafeDb, createScopedDb } from "@/api/db/scoped";
import { envBase } from "@/api/env-base";
import createCommentMentions from "@/api/handlers/entities/comment-mentions/create";
import { unwrapStatus } from "@/api/http/status";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { hashDesktopEditSessionToken } from "@/api/lib/desktop-edit-sessions";
import { documentCommentMentionWork } from "@/api/lib/entities/comments/document-mention-work";
import { oweDocumentCommentMentions } from "@/api/lib/entities/comments/document-mentions";
import { readMentionablePeople } from "@/api/lib/entities/comments/people";
import { createFileKey } from "@/api/lib/file-key";
import { runOwedWork } from "@/api/lib/idempotency/owed-work";
import {
  COMMENT_DATE,
  commentedDocx,
} from "@/api/tests/helpers/commented-docx";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import { grantedFeatureSnapshot } from "@/api/tests/helpers/feature-grants";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withLostCommitEffects } from "@/api/tests/helpers/lost-commit-effects";
import { executeRowsDatabase } from "@/api/tests/helpers/pglite-rows-scoped-db";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const PARA_ID = "5A3B1C2D";
const COMMENT = { id: 7, paraId: PARA_ID, text: "Prosím ověřit, @Bob" };

let testDb: TestDatabase;
let ids: TestIds;
let store: FakeS3;

// timeout: starting the test database initializes the PGlite schema
beforeAll(async () => {
  testDb = await getTestDb();
  store = startFakeS3();
}, 120_000);

beforeEach(async () => {
  ids = createTestIds();
  await setupRlsTestData(testDb, ids);
  await testDb
    .insert(workspaceMembers)
    .values({ workspaceId: ids.wsA1, userId: ids.userA2 });
  await testDb.update(user).set({ name: "Bob" }).where(eq(user.id, ids.userA2));
});

afterAll(async () => {
  store.stop();
  await releaseTestDb();
});

type Document = {
  entityId: SafeId<"entity">;
  propertyId: SafeId<"property">;
};

const createDocument = async (): Promise<Document> => {
  const entityId = createSafeId<"entity">();
  const propertyId = createSafeId<"property">();
  await testDb.insert(entities).values({
    id: entityId,
    workspaceId: ids.wsA1,
    kind: "document",
    name: "Nájemní smlouva",
  });
  await testDb.insert(properties).values({
    id: propertyId,
    workspaceId: ids.wsA1,
    name: "File",
    status: "fresh",
    content: { version: 1, type: "file" },
    tool: { version: 1, type: "manual-input" },
  });
  return { entityId, propertyId };
};

/** Stores a version of the document that holds `comments`. */
const storeVersion = async (
  { entityId, propertyId }: Document,
  versionNumber: number,
  comments: Parameters<typeof commentedDocx>[0],
) => {
  const versionId = createSafeId<"entityVersion">();
  const fileId = createSafeId<"userFile">();
  const bytes = await commentedDocx(comments);
  store.put(
    envBase.S3_BUCKET,
    createFileKey({
      fileId,
      mimeType: DOCX_MIME_TYPE,
      organizationId: ids.orgA,
      workspaceId: ids.wsA1,
    }),
    bytes,
    DOCX_MIME_TYPE,
  );
  await testDb
    .insert(entityVersions)
    .values({ id: versionId, workspaceId: ids.wsA1, entityId, versionNumber });
  await testDb.insert(fields).values({
    id: createSafeId<"field">(),
    entityVersionId: versionId,
    workspaceId: ids.wsA1,
    propertyId,
    content: {
      version: 1,
      type: "file",
      id: fileId,
      fileName: "Nájemní smlouva.docx",
      mimeType: DOCX_MIME_TYPE,
      sizeBytes: bytes.byteLength,
      encrypted: false,
      sha256Hex: sha256Hex(bytes),
      pdfFileId: null,
    },
  });
  await testDb
    .update(entities)
    .set({ currentVersionId: versionId })
    .where(eq(entities.id, entityId));
  return versionId;
};

const run = async (sourceId: string) =>
  await runOwedWork(executeRowsDatabase(testDb), documentCommentMentionWork, {
    sourceId,
  });

/** What a stored version owes, run to its end. */
const tell = async (
  document: Document,
  versionId: SafeId<"entityVersion">,
  intents: CommentMentionIntent[],
  startedFrom?: SafeId<"entityVersion">,
) => {
  const sourceId = Bun.randomUUIDv7();
  const startedFromVersionId =
    startedFrom ?? (await storeVersion(document, 0, []));
  await testDb.transaction(async (tx) => {
    await oweDocumentCommentMentions(testTransaction(tx), {
      ...document,
      intents,
      organizationId: ids.orgA,
      roomId: null,
      sourceId,
      startedFromVersionId,
      versionId,
      workspaceId: ids.wsA1,
    });
  });
  return await run(sourceId);
};

const intent = (
  overrides: Partial<CommentMentionIntent> = {},
): CommentMentionIntent => ({
  id: createSafeId<"documentCommentMention">(),
  authorId: ids.userA1,
  commentId: COMMENT.id,
  label: "@Bob",
  userId: ids.userA2,
  writtenAs: null,
  ...overrides,
});

const told = async ({ entityId }: Document) =>
  await testDb
    .select({
      userId: notifications.userId,
      kind: notifications.kind,
      entityType: notifications.entityType,
      documentComment: notifications.documentComment,
    })
    .from(notifications)
    .where(eq(notifications.entityId, entityId))
    .orderBy(notifications.createdAt, notifications.id);

const leaveMatter = async (userId: SafeId<"user">) => {
  await testDb
    .delete(workspaceMembers)
    .where(
      and(
        eq(workspaceMembers.workspaceId, ids.wsA1),
        eq(workspaceMembers.userId, userId),
      ),
    );
};

const heard = (
  { propertyId }: Document,
  userId: SafeId<"user">,
  date: string | null = COMMENT_DATE,
) => ({
  userId,
  kind: "mention" as const,
  entityType: "document" as const,
  documentComment: { date, paraId: PARA_ID, propertyId },
});

test("a person a stored comment names is told once, at that comment, however often the document is saved", async () => {
  const document = await createDocument();
  const first = await storeVersion(document, 1, [COMMENT]);
  const base = await storeVersion(document, 0, []);
  expect(await tell(document, first, [intent()], base)).toBe("done");
  expect(await told(document)).toEqual([heard(document, ids.userA2)]);

  expect(await tell(document, first, [intent()], base)).toBe("done");
  // The comment keeps its `w14:paraId` in later versions, not its number.
  const second = await storeVersion(document, 2, [{ ...COMMENT, id: 0 }]);
  expect(await tell(document, second, [intent({ commentId: 0 })], base)).toBe(
    "done",
  );
  expect(await told(document)).toEqual([heard(document, ids.userA2)]);
});

test("a new comment that took the key of a deleted one tells of itself, once", async () => {
  const document = await createDocument();
  const later = { ...COMMENT, date: "2026-12-02T09:00:00Z" };
  const empty = await storeVersion(document, 0, []);
  const first = await storeVersion(document, 1, [COMMENT]);
  expect(await tell(document, first, [intent()], empty)).toBe("done");
  // One edit deletes the first comment and writes another.
  const second = await storeVersion(document, 2, [later]);
  expect(await tell(document, second, [intent()], first)).toBe("done");
  const both = [
    heard(document, ids.userA2),
    heard(document, ids.userA2, later.date),
  ];
  expect(await told(document)).toEqual(both);

  const third = await storeVersion(document, 3, [later]);
  expect(await tell(document, third, [intent()], second)).toBe("done");
  expect(await tell(document, third, [intent()], first)).toBe("done");
  expect(await told(document)).toEqual(both);
});

test("a comment without a date is told once", async () => {
  const document = await createDocument();
  const undated = { ...COMMENT, date: null };
  const base = await storeVersion(document, 0, []);
  const first = await storeVersion(document, 1, [undated]);
  expect(await tell(document, first, [intent()], base)).toBe("done");
  const second = await storeVersion(document, 2, [undated]);
  expect(await tell(document, second, [intent()], base)).toBe("done");
  expect(await told(document)).toEqual([heard(document, ids.userA2, null)]);
});

test("a comment the stored version does not hold tells nobody", async () => {
  const document = await createDocument();
  const version = await storeVersion(document, 1, [
    { ...COMMENT, text: "Prosím ověřit" },
  ]);
  expect(
    await tell(document, version, [intent(), intent({ commentId: 8 })]),
  ).toBe("done");
  expect(await told(document)).toEqual([]);
  expect(
    await testDb
      .select()
      .from(documentCommentMentions)
      .where(eq(documentCommentMentions.entityId, document.entityId)),
  ).toEqual([]);
});

test("neither the author nor a person who lost the matter before delivery is told", async () => {
  const document = await createDocument();
  const version = await storeVersion(document, 1, [COMMENT]);
  await leaveMatter(ids.userA2);
  expect(
    await tell(document, version, [intent(), intent({ userId: ids.userA1 })]),
  ).toBe("done");
  expect(await told(document)).toEqual([]);
});

const memberContext = () => {
  const featureAccessSnapshot = grantedFeatureSnapshot(
    { organizationId: ids.orgA, userId: ids.userA1 },
    [],
  );
  return {
    audit: async () => undefined,
    safeDb: asTestRaw<SafeDb>(
      createMembershipSafeDb(testDb, {
        organizationId: ids.orgA,
        userId: ids.userA1,
        serverValidatedWorkspaceIds: [ids.wsA1],
        featureAccessSnapshot,
      }),
    ),
    scopedDb: createScopedDb(testDb, [ids.wsA1], ids.orgA, ids.userA1),
    session: { activeOrganizationId: ids.orgA },
    featureAccessSnapshot,
    user: { id: ids.userA1 },
    workspaceId: ids.wsA1,
  };
};

type Send = Parameters<typeof createCommentMentions.handler>[0];

const send = async (
  sessionId: SafeId<"desktopEditSession">,
  userId: SafeId<"user">,
) =>
  unwrapStatus(
    await withLostCommitEffects(
      async () =>
        await createCommentMentions.handler(
          createTestHandlerContext<Send>({
            ...memberContext(),
            body: {
              commentId: COMMENT.id,
              holder: { type: "session", sessionId },
              userIds: [userId],
            },
          }),
        ),
    ),
  );

const openSession = async (
  { entityId, propertyId }: Document,
  baseVersionId: SafeId<"entityVersion">,
  createdBy: SafeId<"user">,
) => {
  const id = createSafeId<"desktopEditSession">();
  await testDb.insert(desktopEditSessions).values({
    id,
    workspaceId: ids.wsA1,
    entityId,
    propertyId,
    baseVersionId,
    createdBy,
    fileType: "docx",
    fileName: "Nájemní smlouva.docx",
    checkpointFileId: createSafeId<"userFile">(),
    sessionTokenHash: hashDesktopEditSessionToken(id),
    tokenExpiresAt: new Date("2099-01-01T00:00:00Z"),
  });
  return id;
};

const sessionRow = async (id: SafeId<"desktopEditSession">) => {
  const [session] = await testDb
    .select()
    .from(desktopEditSessions)
    .where(eq(desktopEditSessions.id, id));
  return session ?? panic("The edit is gone");
};

test("an open draft keeps whom its author names and tells nobody", async () => {
  const document = await createDocument();
  const base = await storeVersion(document, 1, []);
  const sessionId = await openSession(document, base, ids.userA1);

  expect(await send(sessionId, ids.userB1)).toMatchObject({
    code: 400,
    value: { code: "comment_mention_no_access" },
  });
  expect((await sessionRow(sessionId)).commentMentionIntents).toBeNull();

  await send(sessionId, ids.userA2);
  await send(sessionId, ids.userA2);
  // The name to look for is the person's own, not the sender's word.
  expect((await sessionRow(sessionId)).commentMentionIntents).toEqual([
    { ...intent(), id: expect.any(String) },
  ]);
  expect(await told(document)).toEqual([]);
});

test("a colleague's draft takes no names from anyone else", async () => {
  const document = await createDocument();
  const base = await storeVersion(document, 1, []);
  const sessionId = await openSession(document, base, ids.userA2);
  expect(await send(sessionId, ids.userA2)).toMatchObject({
    code: 409,
    value: { code: "comment_mention_document_closed" },
  });
  expect((await sessionRow(sessionId)).commentMentionIntents).toBeNull();
});

const finishedSession = async (
  document: Document,
  base: SafeId<"entityVersion">,
  saved: SafeId<"entityVersion">,
) => {
  const sessionId = await openSession(document, base, ids.userA1);
  await testDb
    .update(desktopEditSessions)
    .set({
      status: "finalized",
      closedAt: new Date("2026-12-24T00:00:00Z"),
      finalizedVersionId: saved,
    })
    .where(eq(desktopEditSessions.id, sessionId));
  return sessionId;
};

const runOwed = async () => {
  const [owed] = await testDb
    .select({ sourceId: owedWork.sourceId })
    .from(owedWork)
    .where(
      and(
        eq(owedWork.kind, "document_comment_mention"),
        eq(owedWork.organizationId, ids.orgA),
      ),
    );
  return await run((owed ?? panic("Nothing was owed")).sourceId);
};

test("names that arrive after the version was stored are told from it", async () => {
  const document = await createDocument();
  const base = await storeVersion(document, 1, []);
  const saved = await storeVersion(document, 2, [COMMENT]);
  await send(await finishedSession(document, base, saved), ids.userA2);
  expect(await runOwed()).toBe("done");
  expect(await told(document)).toEqual([heard(document, ids.userA2)]);
});

test("a comment that was in the document before the edit tells nobody, asked for late or in time", async () => {
  const document = await createDocument();
  const base = await storeVersion(document, 1, [COMMENT]);
  const saved = await storeVersion(document, 2, [COMMENT]);
  expect(await tell(document, saved, [intent()], base)).toBe("done");
  await send(await finishedSession(document, base, saved), ids.userA2);
  expect(await runOwed()).toBe("done");
  expect(await told(document)).toEqual([]);
});

test("a matter being deleted names nobody", async () => {
  const document = await createDocument();
  const base = await storeVersion(document, 1, []);
  const saved = await storeVersion(document, 2, [COMMENT]);
  await testDb
    .update(workspaces)
    .set({ status: "deleting" })
    .where(eq(workspaces.id, ids.wsA1));
  expect(await tell(document, saved, [intent()], base)).toBe("done");
  expect(await told(document)).toEqual([]);
  const { people } = await readMentionablePeople(executeRowsDatabase(testDb), {
    organizationId: ids.orgA,
    viewerId: ids.userA1,
    workspaceId: ids.wsA1,
  });
  expect(people).toEqual([]);
});

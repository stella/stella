/** What a rejection says about the person's own unfinished draft. */
import { Result } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";

import type { FolioAIEditOperation } from "@stll/folio-core/ai-edits";

import { toSafeDbError } from "@/api/db/safe-db";
import type { SafeDb } from "@/api/db/safe-db";
import {
  desktopEditSessions,
  docxSuggestions,
  entities,
} from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  createTestHandlerContext,
  NO_AUDIT,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import rejectPendingDocxSuggestions from "./reject-pending";
import resolveDocxSuggestion from "./resolve";

let testDb: TestDatabase;
let ids: TestIds;

beforeAll(async () => {
  testDb = await getTestDb();
  ids = createTestIds();
  await setupRlsTestData(testDb, ids);
});

afterAll(async () => {
  await releaseTestDb();
});

const SAVED_AT = new Date("2026-05-01T09:00:00.000Z");
const NEVER_EXPIRES = new Date("9999-01-01T00:00:00.000Z");
const LAPSED = new Date("2026-05-01T10:00:00.000Z");

const ADDED = {
  id: "added",
  type: "insertAfterBlock",
  blockId: "block-1",
  text: "Late payment bears interest.",
} satisfies FolioAIEditOperation;
const CHANGED = {
  id: "changed",
  type: "replaceInBlock",
  blockId: "block-1",
  find: "before",
  replace: "after",
} satisfies FolioAIEditOperation;

const createDocument = async () => {
  const id = createSafeId<"entity">();
  await testDb
    .insert(entities)
    .values({ id, workspaceId: ids.wsA1, name: "Agreement" });
  return id;
};

const suggest = async (
  entityId: SafeId<"entity">,
  opPayload: FolioAIEditOperation,
  createdAt = SAVED_AT,
) => {
  const id = createSafeId<"docxSuggestion">();
  await testDb.insert(docxSuggestions).values({
    id,
    workspaceId: ids.wsA1,
    entityId,
    opPayload,
    severity: "medium",
    area: "body",
    status: "pending",
    createdAt,
  });
  return id;
};

type SessionValues = typeof desktopEditSessions.$inferInsert;

const draft = async (
  entityId: SafeId<"entity">,
  createdBy: SafeId<"user">,
  overrides: Partial<SessionValues> = {},
) => {
  const id = createSafeId<"desktopEditSession">();
  await testDb.insert(desktopEditSessions).values({
    id,
    workspaceId: ids.wsA1,
    entityId,
    propertyId: ids.propertyA1,
    baseVersionId: ids.entityVersionA1,
    createdBy,
    fileType: "docx",
    fileName: "Agreement.docx",
    checkpointFileId: createSafeId<"userFile">(),
    checkpointUpdatedAt: SAVED_AT,
    onExpiry: "finalize",
    sessionTokenHash: id.replaceAll("-", "").padEnd(64, "0"),
    tokenExpiresAt: NEVER_EXPIRES,
    status: "open",
    ...overrides,
  });
};

const safeDbOf = (userId: SafeId<"user">): SafeDb =>
  asTestRaw<SafeDb>(createSafeDb(testDb, [ids.wsA1], ids.orgA, userId));

type RejectOptions = {
  entityId: SafeId<"entity">;
  suggestionIds: SafeId<"docxSuggestion">[];
  userId: SafeId<"user">;
  safeDb?: SafeDb;
};

const contextOf = ({ userId, safeDb = safeDbOf(userId) }: RejectOptions) => ({
  audit: NO_AUDIT,
  scopedDb: NO_DB,
  workspaceId: ids.wsA1,
  session: { activeOrganizationId: ids.orgA },
  user: { id: userId },
  safeDb,
});

/** Each way to reject, and what it answers about the draft. */
const REJECTIONS = {
  "one suggestion": async (options: RejectOptions) => {
    const [suggestionId] = options.suggestionIds;
    return await resolveDocxSuggestion.handler(
      createTestHandlerContext<
        Parameters<typeof resolveDocxSuggestion.handler>[0]
      >({
        ...contextOf(options),
        params: {
          workspaceId: ids.wsA1,
          entityId: options.entityId,
          suggestionId,
        },
        body: { status: "rejected" },
      }),
    );
  },
  "all pending": async (options: RejectOptions) =>
    await rejectPendingDocxSuggestions.handler(
      createTestHandlerContext<
        Parameters<typeof rejectPendingDocxSuggestions.handler>[0]
      >({
        ...contextOf(options),
        params: { workspaceId: ids.wsA1, entityId: options.entityId },
        body: { suggestionIds: options.suggestionIds },
      }),
    ),
};

const statusesOf = async (suggestionIds: SafeId<"docxSuggestion">[]) =>
  (
    await testDb
      .select({ status: docxSuggestions.status })
      .from(docxSuggestions)
      .where(inArray(docxSuggestions.id, suggestionIds))
  ).map(({ status }) => status);

type Case = {
  title: string;
  prepare: (entityId: SafeId<"entity">) => Promise<void>;
  operation: FolioAIEditOperation;
  expected: "possible" | "none";
};

const CASES: Case[] = [
  {
    title: "the person's own saved draft",
    prepare: async (entityId) => await draft(entityId, ids.userA1),
    operation: ADDED,
    expected: "possible",
  },
  {
    title: "the person's own lapsed draft, which can still be opened",
    prepare: async (entityId) =>
      await draft(entityId, ids.userA1, { tokenExpiresAt: LAPSED }),
    operation: ADDED,
    expected: "possible",
  },
  {
    title: "a colleague's draft alone",
    prepare: async (entityId) => await draft(entityId, ids.userA2),
    operation: ADDED,
    expected: "none",
  },
  {
    title: "a draft of the person that was never saved",
    prepare: async (entityId) =>
      await draft(entityId, ids.userA1, { checkpointUpdatedAt: null }),
    operation: ADDED,
    expected: "none",
  },
  {
    title: "a finished draft of the person",
    prepare: async (entityId) =>
      await draft(entityId, ids.userA1, { status: "finalized" }),
    operation: ADDED,
    expected: "none",
  },
  {
    title: "a draft of the person in another document",
    prepare: async () => await draft(await createDocument(), ids.userA1),
    operation: ADDED,
    expected: "none",
  },
  {
    title: "an edit of the person outside the browser",
    prepare: async (entityId) =>
      await draft(entityId, ids.userA1, { onExpiry: "expire" }),
    operation: ADDED,
    expected: "none",
  },
  {
    title: "a suggestion that adds no clause",
    prepare: async (entityId) => await draft(entityId, ids.userA1),
    operation: CHANGED,
    expected: "none",
  },
  {
    title: "no draft",
    prepare: async () => await Promise.resolve(),
    operation: ADDED,
    expected: "none",
  },
];

describe.each(Object.entries(REJECTIONS))("rejecting %s", (_, reject) => {
  test.each(CASES)(
    "says whether the text may be in the draft: $title",
    async ({ prepare, operation, expected }) => {
      const entityId = await createDocument();
      await prepare(entityId);
      const suggestionIds = [await suggest(entityId, operation)];
      expect(
        await reject({ entityId, suggestionIds, userId: ids.userA1 }),
      ).toMatchObject({ ownDraftText: expected });
      expect(await statusesOf(suggestionIds)).toEqual(["rejected"]);
    },
  );

  test.each([
    { save: "a day before the suggestion", minutes: -24 * 60, says: "none" },
    { save: "two hours before it", minutes: -120, says: "none" },
    { save: "just before it", minutes: -1, says: "possible" },
    { save: "after it", minutes: 1, says: "possible" },
    { save: "a day after it", minutes: 24 * 60, says: "possible" },
  ])("says $says of a draft last saved $save", async ({ minutes, says }) => {
    const entityId = await createDocument();
    await draft(entityId, ids.userA1, {
      checkpointUpdatedAt: new Date(SAVED_AT.getTime() + minutes * 60_000),
    });
    const suggestionIds = [await suggest(entityId, ADDED)];
    expect(
      await reject({ entityId, suggestionIds, userId: ids.userA1 }),
    ).toMatchObject({ ownDraftText: says });
  });

  test("does not take the age of a changed text for that of a clause", async () => {
    const entityId = await createDocument();
    await draft(entityId, ids.userA1);
    const nextDay = new Date(SAVED_AT.getTime() + 24 * 60 * 60_000);
    const suggestionIds = [
      await suggest(entityId, ADDED, nextDay),
      await suggest(entityId, CHANGED),
    ];
    expect(
      await reject({ entityId, suggestionIds, userId: ids.userA1 }),
    ).toMatchObject({ ownDraftText: "none" });
  });

  test("tells two people only of their own drafts", async () => {
    const entityId = await createDocument();
    await draft(entityId, ids.userA2);
    const mine = [await suggest(entityId, ADDED)];
    const theirs = [await suggest(entityId, ADDED)];
    expect(
      await reject({
        entityId,
        suggestionIds: mine,
        userId: ids.userA1,
      }),
    ).toMatchObject({ ownDraftText: "none" });
    expect(
      await reject({
        entityId,
        suggestionIds: theirs,
        userId: ids.userA2,
      }),
    ).toMatchObject({ ownDraftText: "possible" });
  });

  test("stands when the draft cannot be looked up", async () => {
    const entityId = await createDocument();
    await draft(entityId, ids.userA1);
    const suggestionIds = [await suggest(entityId, ADDED)];
    const safeDb = safeDbOf(ids.userA1);
    const failsOnceRejected: SafeDb = async (run, retry) =>
      (await statusesOf(suggestionIds)).includes("rejected")
        ? Result.err(toSafeDbError(new TypeError("connection lost")))
        : await safeDb(run, retry);
    expect(
      await reject({
        entityId,
        suggestionIds,
        userId: ids.userA1,
        safeDb: failsOnceRejected,
      }),
    ).toMatchObject({ ownDraftText: "unknown" });
    expect(await statusesOf(suggestionIds)).toEqual(["rejected"]);
  });
});

test("rejecting all answers once, for the clauses among them", async () => {
  const entityId = await createDocument();
  await draft(entityId, ids.userA1);
  const suggestionIds = [
    await suggest(entityId, CHANGED),
    await suggest(entityId, ADDED),
    await suggest(entityId, ADDED),
  ];
  expect(
    await REJECTIONS["all pending"]({
      entityId,
      suggestionIds,
      userId: ids.userA1,
    }),
  ).toMatchObject({ refused: [], ownDraftText: "possible" });
});

test("rejecting all goes by the clause suggested first, an hour included", async () => {
  const entityId = await createDocument();
  await draft(entityId, ids.userA1);
  const suggestedAfter = (hours: number) =>
    new Date(SAVED_AT.getTime() + hours * 60 * 60_000);
  const suggestionIds = [
    await suggest(entityId, ADDED, suggestedAfter(2)),
    await suggest(entityId, ADDED, suggestedAfter(1)),
  ];
  expect(
    await REJECTIONS["all pending"]({
      entityId,
      suggestionIds,
      userId: ids.userA1,
    }),
  ).toMatchObject({ refused: [], ownDraftText: "possible" });
});

test("a refused rejection says nothing of the draft", async () => {
  const entityId = await createDocument();
  await draft(entityId, ids.userA1);
  const decided = await suggest(entityId, ADDED);
  await testDb
    .update(docxSuggestions)
    .set({ status: "rejected", resolvedAt: SAVED_AT })
    .where(eq(docxSuggestions.id, decided));
  const options = {
    entityId,
    suggestionIds: [decided],
    userId: ids.userA1,
  };
  expect(await REJECTIONS["one suggestion"](options)).toEqual({
    updated: false,
    reason: "decided",
  });
  expect(await REJECTIONS["all pending"](options)).toMatchObject({
    rejectedIds: [],
    ownDraftText: "none",
  });
});

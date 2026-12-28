/**
 * Suggested changes to a stored document: each keeps the chat it came from and
 * the matters that chat drew on, and only the chat's owner may name it.
 */

import { panic } from "better-result";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import type { FolioAIEditOperation } from "@stll/folio-core/ai-edits";

import type { SafeDb } from "@/api/db/safe-db";
import {
  chatThreads,
  chatThreadShares,
  docxSuggestions,
} from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import type { SafeId } from "@/api/lib/branded-types";
import { changedRows } from "@/api/tests/helpers/changed-rows";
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

import createDocxSuggestions from "./create";

const REPLACEMENT = {
  id: "suggestion-1",
  type: "replaceInBlock",
  blockId: "block-1",
  find: "before",
  replace: "after",
} satisfies FolioAIEditOperation;

let database: TestDatabase;
let ids: TestIds;

// timeout: migrates and seeds the shared test database on a first run.
beforeAll(async () => {
  database = await getTestDb();
}, 120_000);

beforeEach(async () => {
  ids = createTestIds();
  await setupRlsTestData(database, ids);
});

afterAll(async () => {
  await releaseTestDb();
});

type SuggestOptions = {
  originThreadId?: SafeId<"chatThread"> | undefined;
  opPayload?: unknown;
};

/** A member of both matters suggests one change to the first one's document. */
const suggest = async ({
  originThreadId,
  opPayload = REPLACEMENT,
}: SuggestOptions = {}) => {
  const answer: unknown = await createDocxSuggestions.handler(
    createTestHandlerContext<
      Parameters<typeof createDocxSuggestions.handler>[0]
    >({
      audit: NO_AUDIT,
      body: {
        originThreadId,
        suggestions: [
          { ref: "ref-1", opPayload, severity: "medium", area: "clause" },
        ],
      },
      params: { workspaceId: ids.wsA1, entityId: ids.entityA1 },
      safeDb: asTestRaw<SafeDb>(
        createSafeDb(database, [ids.wsA1, ids.wsA2], ids.orgA, ids.userA1),
      ),
      scopedDb: NO_DB,
      session: { activeOrganizationId: ids.orgA },
      user: { id: ids.userA1 },
      workspaceId: ids.wsA1,
    }),
  );
  return answer;
};

const storedSuggestions = async () =>
  await database
    .select({
      id: docxSuggestions.id,
      workspaceId: docxSuggestions.workspaceId,
      originThreadId: docxSuggestions.originThreadId,
      sourceDataWorkspaceIds: docxSuggestions.sourceDataWorkspaceIds,
      opPayload: docxSuggestions.opPayload,
      status: docxSuggestions.status,
      createdAt: docxSuggestions.createdAt,
    })
    .from(docxSuggestions)
    .where(eq(docxSuggestions.entityId, ids.entityA1));

test.each([
  { from: "a chat keeps that chat and the matters it drew on", chat: true },
  { from: "no chat names no matters", chat: false },
])("a suggestion from $from", async ({ chat }) => {
  await database
    .delete(docxSuggestions)
    .where(eq(docxSuggestions.entityId, ids.entityA1));
  const originThreadId = chat ? ids.chatThreadWorkspaceA1 : undefined;
  const drewOn = [ids.wsA1, ids.wsA2];
  await database
    .update(chatThreads)
    .set({ dataWorkspaceIds: drewOn })
    .where(eq(chatThreads.id, ids.chatThreadWorkspaceA1));

  const answer = await suggest({ originThreadId });

  const stored = await storedSuggestions();
  const suggestion =
    stored.at(0) ?? panic("The suggestion is stored", { cause: answer });
  expect(stored).toEqual([
    {
      id: suggestion.id,
      workspaceId: ids.wsA1,
      originThreadId: originThreadId ?? null,
      sourceDataWorkspaceIds: chat ? drewOn : [],
      opPayload: REPLACEMENT,
      status: "pending",
      createdAt: suggestion.createdAt,
    },
  ]);
  expect(answer).toEqual({
    createdAt: suggestion.createdAt,
    items: [{ ref: "ref-1", id: suggestion.id }],
  });
});

test("a suggestion cannot name a colleague's chat, even one shared for working together, or one of another matter", async () => {
  await database.insert(chatThreadShares).values({
    organizationId: ids.orgA,
    threadId: ids.chatThreadWorkspaceA1UserA2,
    userId: ids.userA1,
    invitedByUserId: ids.userA2,
    targetKind: "member",
    role: "cowork",
  });
  for (const originThreadId of [
    ids.chatThreadWorkspaceA1UserA2,
    ids.chatThreadWorkspaceA2,
  ]) {
    const { changes, result } = await changedRows(database, {
      act: async () => await suggest({ originThreadId }),
    });
    expect(result).toEqual({
      code: 400,
      response: {
        message: "originThreadId does not belong to this workspace.",
      },
    });
    expect(changes).toEqual({});
  }
});

test("a change the editor could not read is not stored", async () => {
  const { changes, result } = await changedRows(database, {
    act: async () => await suggest({ opPayload: { type: "replaceInBlock" } }),
  });
  expect(result).toEqual({
    code: 400,
    response: { message: "Invalid suggestion operation payload." },
  });
  expect(changes).toEqual({});
});

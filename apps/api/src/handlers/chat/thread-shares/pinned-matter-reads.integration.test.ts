import { panic } from "better-result";
import {
  afterAll,
  afterEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";

import { CHAT_THREAD_SHARE_REFUSAL_CODE } from "@stll/api-contract/chat-thread-shares";
import { sha256Hex } from "@stll/sha256/node";
import { createTestState } from "@stll/test-state";

import { user } from "@/api/db/auth-schema";
import { abortableTx } from "@/api/db/safe-db";
import type { SafeDb } from "@/api/db/safe-db";
import { aiMemories, chatThreads } from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import { shareThreadWithMemberOnTx } from "@/api/handlers/chat/thread-shares/share-on-tx";
import { lockOwnedThreadOnTx } from "@/api/handlers/chat/thread-shares/shared";
import { CODE_MODE_EXECUTE_TOOL_NAME } from "@/api/handlers/chat/tools/execute/chat-code-mode";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { AI_MEMORY_FEATURE_ID } from "@/api/lib/feature-access/registry";
import { createApprovalHarness } from "@/api/tests/helpers/chat-approval-harness";
import type { ScriptedTurn } from "@/api/tests/helpers/chat-round-trip";
import { installScriptedProvider } from "@/api/tests/helpers/chat-scripted-provider";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// timeout: each test sends real turns on a migrated embedded PostgreSQL.
setDefaultTimeout(120_000);

// A chat's matters are the ones its content came from. What a turn read of a
// matter stays with the chat once the matter is unpinned; a matter that was
// pinned and never read leaves nothing behind.

const testState = createTestState({ file: import.meta.path, config: env });
let testDb: TestDatabase;
let ids: TestIds;
const threadIds: SafeId<"chatThread">[] = [];

testState.beforeAll(async () => {
  ({ ids, testDb } = await getRlsFixture());
});

afterEach(async () => {
  await testDb
    .delete(chatThreads)
    .where(inArray(chatThreads.id, threadIds.splice(0)));
});

afterAll(async () => {
  await releaseRlsFixture();
});

const ANSWER = {
  finishReason: "stop",
  text: "It is a lease.",
  type: "text",
} as const satisfies ScriptedTurn;

/** The pinned matter is the first one the prompt names. */
const runs = (typescriptCode: string): ScriptedTurn => ({
  type: "tool-call",
  arguments: JSON.stringify({ typescriptCode }),
  toolCallId: "call-read",
  toolName: CODE_MODE_EXECUTE_TOOL_NAME,
});
const LISTS = `return await external_list_documents({ matter_id: "mat_1" });`;
/** The script keeps what it read to itself, so its answer holds no ref. */
const COUNTS = `const { documents } = await external_list_documents({ matter_id: "mat_1" });
return { count: documents.length };`;

const openChat = () => {
  const threadId = createSafeId<"chatThread">();
  threadIds.push(threadId);
  const matters = [ids.wsA1, ids.wsA2];
  const safeDb = asTestRaw<SafeDb>(
    createSafeDb(testDb, matters, ids.orgA, ids.userA1),
  );
  const model = installScriptedProvider({ testState });
  const harness = createApprovalHarness({
    ids,
    model,
    safeDb,
    scopedDb: driverScopedDb(
      createScopedDb(testDb, matters, ids.orgA, ids.userA1),
    ),
    testDb,
  });
  return {
    close: harness.close,
    handedOver: () => model.handedOverTo(threadId),
    send: async (
      contextMatterIds: SafeId<"workspace">[],
      turns: readonly ScriptedTurn[],
      edited?: SafeId<"chatMessage">,
    ) => {
      const id = edited ?? createSafeId<"chatMessage">();
      harness.script(threadId, turns);
      const answer = await harness.send(
        harness.sendContext({
          contextMatterIds,
          edits: edited !== undefined,
          message: {
            id,
            parts: [{ content: "What is in the matter?", type: "text" }],
            role: "user",
          },
          runId: `run-${Bun.randomUUIDv7()}`,
          threadId,
        }),
      );
      return { answer, id };
    },
    /** Shares the chat with a colleague outside `wsA1`. */
    share: async () =>
      await abortableTx(safeDb, async (tx) => {
        const thread = { organizationId: ids.orgA, threadId, tx };
        const owned = await lockOwnedThreadOnTx({
          ...thread,
          userId: ids.userA1,
        });
        return await shareThreadWithMemberOnTx({
          ...thread,
          inviteeId: ids.userA2,
          owned,
          ownerId: ids.userA1,
          recordAuditEvent: async () => {
            await Promise.resolve();
          },
          role: "view",
        });
      }),
    storedMatters: async () =>
      (
        await testDb
          .select({
            pinned: chatThreads.contextMatterIds,
            read: chatThreads.dataWorkspaceIds,
          })
          .from(chatThreads)
          .where(eq(chatThreads.id, threadId))
      ).at(0),
  };
};

describe("a pinned matter and the chat's own matters", () => {
  test.each([
    { how: "its answer names a document", turns: [runs(LISTS), ANSWER] },
    { how: "its answer names nothing", turns: [runs(COUNTS), ANSWER] },
    {
      how: "the turn fails after the read",
      turns: [
        runs(COUNTS),
        { type: "error", message: "The provider failed." } as const,
      ],
    },
  ])("a read stays once the matter is unpinned: $how", async ({ turns }) => {
    const chat = openChat();
    try {
      await chat.send([ids.wsA1], turns);
      expect(await chat.storedMatters()).toEqual({
        pinned: [ids.wsA1],
        read: [ids.wsA1],
      });

      await chat.send([], [ANSWER]);
      expect(await chat.storedMatters()).toEqual({
        pinned: [],
        read: [ids.wsA1],
      });
      expect(await chat.share()).toMatchObject({
        error: {
          code: CHAT_THREAD_SHARE_REFUSAL_CODE.inviteeLacksMatterAccess,
        },
      });
    } finally {
      await chat.close();
    }
  });

  test("a matter that was pinned and never read leaves nothing behind", async () => {
    const chat = openChat();
    try {
      await chat.send([ids.wsA1], [ANSWER]);
      await chat.send([], [ANSWER]);
      expect(await chat.storedMatters()).toEqual({ pinned: [], read: [] });
      expect(await chat.share()).toMatchObject({ value: { type: "shared" } });
    } finally {
      await chat.close();
    }
  });

  test("a matter an earlier turn only named is read by a later one", async () => {
    const chat = openChat();
    try {
      await chat.send([ids.wsA1], [ANSWER]);
      await chat.send([ids.wsA1], [runs(COUNTS), ANSWER]);
      expect(await chat.storedMatters()).toEqual({
        pinned: [ids.wsA1],
        read: [ids.wsA1],
      });
    } finally {
      await chat.close();
    }
  });
});

describe("a pinned matter's memories", () => {
  const FACT = "The hearing bundle uses zebrawood tabs.";

  const OWNERS = {
    firm: { kind: "instruction", scope: "organization", workspaceId: null },
    matter: { kind: "fact", scope: "workspace", workspaceId: () => ids.wsA1 },
    person: { kind: "preference", scope: "user", workspaceId: null },
  } as const;

  const withMemory = async (
    owner: keyof typeof OWNERS,
    run: () => Promise<void>,
  ) => {
    const { kind, scope, workspaceId } = OWNERS[owner];
    const id = createSafeId<"aiMemory">();
    const before =
      (
        await testDb
          .select({
            emailVerified: user.emailVerified,
            memoryInAnswers: user.memoryInAnswers,
          })
          .from(user)
          .where(eq(user.id, ids.userA1))
      ).at(0) ?? panic("The fixture's member is missing");
    testState.setConfig("FEATURE_AI_MEMORY", true);
    testState.setConfig("API_FEATURE_ACCESS_GRANTS", {
      ...env.API_FEATURE_ACCESS_GRANTS,
      [AI_MEMORY_FEATURE_ID]: [
        { type: "organization", organizationId: ids.orgA },
      ],
    });
    await testDb
      .update(user)
      .set({ emailVerified: true, memoryInAnswers: true })
      .where(eq(user.id, ids.userA1));
    await testDb.insert(aiMemories).values({
      id,
      content: FACT,
      createdBy: ids.userA1,
      dedupKey: sha256Hex(id),
      kind,
      organizationId: ids.orgA,
      scope,
      source: "user",
      sourceDataWorkspaceIds: [ids.wsA1],
      userId: scope === "user" ? ids.userA1 : null,
      workspaceId: workspaceId === null ? null : workspaceId(),
    });
    try {
      await run();
    } finally {
      await testDb.delete(aiMemories).where(eq(aiMemories.id, id));
      await testDb.update(user).set(before).where(eq(user.id, ids.userA1));
    }
  };

  test("stay with an answer when a later message is edited", async () => {
    await withMemory("matter", async () => {
      const chat = openChat();
      try {
        await chat.send([ids.wsA1], [ANSWER]);
        const { id } = await chat.send([ids.wsA1], [runs(COUNTS), ANSWER]);
        await chat.send([], [ANSWER], id);
        expect(await chat.storedMatters()).toEqual({
          pinned: [],
          read: [ids.wsA1],
        });
      } finally {
        await chat.close();
      }
    });
  });

  test.each([
    { owner: "matter" } as const,
    { owner: "person" } as const,
    { owner: "firm" } as const,
  ])(
    "stay with the chat once the prompt held them: $owner",
    async ({ owner }) => {
      await withMemory(owner, async () => {
        const chat = openChat();
        try {
          await chat.send([ids.wsA1], [ANSWER]);
          expect(chat.handedOver().join("\n")).toContain(FACT);
          await chat.send([], [ANSWER]);
          expect(await chat.storedMatters()).toEqual({
            pinned: [],
            read: [ids.wsA1],
          });
        } finally {
          await chat.close();
        }
      });
    },
  );

  test.each([
    { refusal: "scope lock", status: 409 },
    { refusal: "fault", status: 500 },
  ])(
    "reach no model when the chat cannot carry them: $refusal",
    async ({ refusal, status }) => {
      await withMemory("matter", async () => {
        const chat = openChat();
        // The chat's matters change between the send's acceptance and its run.
        await testDb.execute(
          sql.raw(`CREATE FUNCTION public.refuse_read_scope() RETURNS trigger
          LANGUAGE plpgsql AS $$ BEGIN
            RAISE EXCEPTION 'refused' USING ${
              refusal === "scope lock"
                ? `ERRCODE = 'check_violation',
                   CONSTRAINT = 'chat_threads_shared_scope_lock',
                   DETAIL = '${ids.wsA1}'`
                : `ERRCODE = 'raise_exception'`
            };
          END $$`),
        );
        await testDb.execute(
          sql.raw(`CREATE TRIGGER refuse_read_scope
          BEFORE UPDATE OF data_workspace_ids ON public.chat_threads
          FOR EACH ROW
          WHEN (NEW.data_workspace_ids IS DISTINCT FROM OLD.data_workspace_ids)
          EXECUTE FUNCTION public.refuse_read_scope()`),
        );
        try {
          const { answer } = await chat.send([ids.wsA1], []);
          expect(answer).toMatchObject({
            rejection: { code: status },
            status: "rejected",
          });
          expect(chat.handedOver()).toEqual([]);
          expect((await chat.storedMatters())?.read).toEqual([]);
        } finally {
          await testDb.execute(
            sql.raw(`DROP FUNCTION public.refuse_read_scope() CASCADE`),
          );
          await chat.close();
        }
      });
    },
  );
});

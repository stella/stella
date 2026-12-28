import { panic, Result } from "better-result";
import { afterAll, describe, expect, test } from "bun:test";
import { and, eq, inArray } from "drizzle-orm";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import { CHAT_THREAD_NOT_FOUND_ERROR_CODE } from "@stll/api-contract";
import { createTestState } from "@stll/test-state";

import type { SafeDb, ScopedDb } from "@/api/db/safe-db";
import {
  chatMessages,
  chatQueuedMessages,
  chatThreads,
  chatTurns,
  usageEvents,
  workspaceMembers,
} from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import { enqueueChatMessageOnTx } from "@/api/handlers/chat/queue/chat-queue-store";
import { compactMessagesForContext } from "@/api/handlers/chat/send-message-compaction";
import deleteThread from "@/api/handlers/chat/threads/delete";
import { SERVER_ANALYTICS_EVENTS } from "@/api/lib/analytics/server-analytics";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { readDrainableChatQueueHeadOnTx } from "@/api/lib/db/chat-queue-gate";
import { actBeforeStatement } from "@/api/tests/helpers/act-before-statement";
import {
  APPROVAL_TOOL_NAME,
  approvalToolArguments,
  type ChatHarness,
  createApprovalHarness,
  pendingApprovalCallOf,
  PLAIN_TOOL_ARGUMENTS,
  PLAIN_TOOL_NAME,
} from "@/api/tests/helpers/chat-approval-harness";
import { installScriptedProvider } from "@/api/tests/helpers/chat-scripted-provider";
import {
  createTestHandlerContext,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { insertsInto } from "@/api/tests/helpers/intercept-client";
import {
  installRecordingAnalytics,
  installRecordingLogger,
} from "@/api/tests/helpers/recording-telemetry";
import {
  driverScopedDb,
  testTransaction,
} from "@/api/tests/helpers/test-transaction";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const testState = createTestState({ file: import.meta.path, config: env });

// A member can end a turn at any point of it. A stop leaves a settled turn
// with the text so far. Deleting the chat takes the turn with it: the run
// ends and stores nothing. Neither is a defect; a refusal of the answer's
// write for any other reason is still reported.

let testDb: TestDatabase;
let ids: TestIds;

testState.beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
});

afterAll(async () => {
  await releaseRlsFixture();
});

const memberDb = (
  database: TestDatabase,
): { safeDb: SafeDb; scopedDb: ScopedDb } => {
  const scopedDb = driverScopedDb(
    createScopedDb(database, [ids.wsA1, ids.wsA2], ids.orgA, ids.userA1),
  );
  return { safeDb: toSafeDbMock(scopedDb), scopedDb };
};

const deleteChat = async (threadId: SafeId<"chatThread">) =>
  await deleteThread.handler(
    createTestHandlerContext<Parameters<typeof deleteThread.handler>[0]>({
      params: { threadId },
      query: {},
      session: { activeOrganizationId: ids.orgA },
      user: { id: ids.userA1 },
      getWorkspaceAccess: async () => null,
      audit: async () => {},
      safeDb: memberDb(testDb).safeDb,
      scopedDb: NO_DB,
    }),
  );

const storedOf = async (threadId: SafeId<"chatThread">) => ({
  threads: await testDb
    .select({ id: chatThreads.id })
    .from(chatThreads)
    .where(eq(chatThreads.id, threadId)),
  messages: await testDb
    .select({ content: chatMessages.content, role: chatMessages.role })
    .from(chatMessages)
    .where(eq(chatMessages.threadId, threadId)),
  turns: await testDb
    .select({ status: chatTurns.status })
    .from(chatTurns)
    .where(eq(chatTurns.threadId, threadId)),
  queued: await testDb
    .select({ id: chatQueuedMessages.id })
    .from(chatQueuedMessages)
    .where(eq(chatQueuedMessages.threadId, threadId)),
});

const NOTHING_STORED = { threads: [], messages: [], turns: [], queued: [] };

/** The member's chat model calls in the usage ledger. */
const chatUsage = async () =>
  await testDb
    .select({ id: usageEvents.id })
    .from(usageEvents)
    .where(
      and(
        eq(usageEvents.userId, ids.userA1),
        eq(usageEvents.actionType, "chat"),
      ),
    );

const queueNextMessage = async (threadId: SafeId<"chatThread">) => {
  const id = toSafeId<"chatMessage">(Bun.randomUUIDv7());
  const queued = await testDb.transaction(
    async (tx) =>
      await enqueueChatMessageOnTx({
        id,
        send: {
          message: {
            id,
            parts: [{ content: "And the annex", type: "text" }],
            role: "user",
          },
          sendMode: CHAT_SEND_MODE.rawOverride,
        },
        senderUserId: ids.userA1,
        threadId,
        tx: testTransaction(tx),
        uploadedFileIds: [],
      }),
  );
  return queued.type;
};

/** Where the turn is when `act` happens. */
const TURN_PHASES = [
  /** The send holds the turn and compacts its history; no run has started. */
  "preparing",
  /** The provider has not answered and stays quiet. */
  "before output",
  /** The provider wrote text, opened a tool call and stays quiet. */
  "tool call open",
  /** The provider goes on writing afterwards. */
  "answering",
  /** The answer is complete and about to be stored. */
  "answer complete",
  /** The turn waits for the member to approve a call; nothing runs. */
  "approval waiting",
  /** The member approved the call; the run that continues has not started. */
  "approval preparing",
  /** The provider goes on writing after the approved call. */
  "approval answered",
] as const;
type TurnPhase = (typeof TURN_PHASES)[number];

type RunTurnOptions = {
  act: (threadId: SafeId<"chatThread">, harness: ChatHarness) => Promise<void>;
  /** What the turn stores its rows through. */
  database?: TestDatabase;
  /** The request that answers the approval loses its admission. */
  losesAdmission?: boolean;
  phase: TurnPhase;
  text: string;
};

/**
 * Runs one turn to its end, with `act` at `phase`. The chat is the caller's
 * once this returns; a turn that fails takes its chat with it.
 */
const runTurn = async ({
  act,
  database = testDb,
  losesAdmission = false,
  phase,
  text,
}: RunTurnOptions) => {
  const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  const logger = installRecordingLogger();
  const analytics = installRecordingAnalytics();
  const model = installScriptedProvider({ testState });
  const reached = Promise.withResolvers<undefined>();
  const acted = Promise.withResolvers<undefined>();
  const actIn = async (here: TurnPhase) => {
    if (here === phase) {
      reached.resolve(undefined);
      await acted.promise;
    }
  };
  let approved = false;
  const harness = createApprovalHarness({
    beforeTurnSettles: async () => await actIn("answer complete"),
    compactMessages: async (options) => {
      await actIn(approved ? "approval preparing" : "preparing");
      return await compactMessagesForContext(options);
    },
    ids,
    model,
    testDb,
    ...memberDb(database),
  });
  const openCall = {
    text,
    toolCalls: [
      {
        arguments: PLAIN_TOOL_ARGUMENTS,
        toolCallId: "call-1",
        toolName: PLAIN_TOOL_NAME,
      },
    ],
    type: "step",
  } as const;
  const askApproval = {
    ...openCall,
    toolCalls: [
      {
        arguments: approvalToolArguments("NDA"),
        toolCallId: "call-approval",
        toolName: APPROVAL_TOOL_NAME,
      },
    ],
  } as const;
  switch (phase) {
    case "preparing":
      break;
    case "before output":
      harness.script(threadId, [{ type: "stall" }]);
      break;
    case "tool call open":
      harness.script(threadId, [
        {
          ...openCall,
          pause: {
            at: "before-tool-end",
            wait: async () => await actIn("tool call open"),
          },
          quietUntilAborted: "before-tool-end",
        },
      ]);
      break;
    case "answering":
      harness.script(threadId, [
        {
          ...openCall,
          pause: {
            at: "before-tool-end",
            wait: async () => await actIn("answering"),
          },
        },
        { finishReason: "stop", text: "Done.", type: "text" },
      ]);
      break;
    case "answer complete":
      harness.script(threadId, [{ finishReason: "stop", text, type: "text" }]);
      break;
    case "approval waiting":
    case "approval preparing":
      harness.script(threadId, [askApproval]);
      break;
    case "approval answered":
      harness.script(
        threadId,
        [askApproval],
        [
          {
            ...openCall,
            pause: {
              at: "before-tool-end",
              wait: async () => await actIn("approval answered"),
            },
          },
          { finishReason: "stop", text: "Done.", type: "text" },
        ],
      );
      break;
    default:
      phase satisfies never;
      panic("Unhandled turn phase");
  }
  const stalled = model.stalled(threadId);
  const usedBefore = new Set((await chatUsage()).map(({ id }) => id));
  // Only an anonymized send compacts before its run starts.
  const sendMode =
    phase === "preparing" || phase === "approval preparing"
      ? CHAT_SEND_MODE.anonymized
      : undefined;
  const deliver = async (ctx: ReturnType<ChatHarness["sendContext"]>) => {
    const answer = await harness.sendUnchecked(ctx);
    return answer instanceof Response ? await answer.text() : answer;
  };
  const play = async () => {
    const runId = `run-${Bun.randomUUIDv7()}`;
    const asked = deliver(
      harness.sendContext({
        message: {
          id: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
          parts: [{ content: "Review the lease", type: "text" }],
          role: "user",
        },
        runId,
        sendMode,
        threadId,
      }),
    );
    const approve = async () => {
      await asked;
      await harness.awaitSettledTurns(threadId);
      const { id, parts } = await harness.lastAssistant(threadId);
      approved = true;
      if (losesAdmission) {
        harness.loseNextAdmission(threadId, "preparing");
      }
      return {
        delivered: deliver(
          harness.approveContext({
            call: pendingApprovalCallOf(parts),
            interruptedRunId: runId,
            messageId: id,
            parts,
            sendMode,
            threadId,
          }),
        ),
      };
    };
    let delivered = asked;
    switch (phase) {
      case "before output":
        await stalled;
        break;
      case "approval waiting":
        await asked;
        await harness.awaitSettledTurns(threadId);
        break;
      case "approval preparing":
      case "approval answered":
        ({ delivered } = await approve());
        await reached.promise;
        break;
      case "preparing":
      case "tool call open":
      case "answering":
      case "answer complete":
        await reached.promise;
        break;
      default:
        phase satisfies never;
        panic("Unhandled turn phase");
    }
    await act(threadId, harness);
    acted.resolve(undefined);
    const answer = await delivered;
    await harness.awaitRunsSettled(threadId);
    return {
      answer,
      defects: [
        ...logger.at("ERROR").map(({ message }) => message),
        ...analytics.exceptions().map(({ properties }) => properties),
      ],
      generations: analytics.events.filter(
        ({ event }) => event === SERVER_ANALYTICS_EVENTS.aiGeneration,
      ).length,
      threadId,
      usage: (await chatUsage()).filter(({ id }) => !usedBefore.has(id)),
    };
  };
  const played = await Result.tryPromise(play);
  acted.resolve(undefined);
  const closed = await Result.tryPromise(async () => await harness.close());
  logger.restore();
  analytics.restore();
  const turn = played.andThen((value) => closed.map(() => value));
  if (Result.isOk(turn)) {
    return turn.value;
  }
  // What failed first is reported, also when the clean-up fails.
  await Result.tryPromise(
    async () =>
      await testDb.delete(chatThreads).where(eq(chatThreads.id, threadId)),
  );
  return await Promise.reject(turn.error.cause);
};

const ANSWERS = [
  { shows: "no matter", textOf: () => "Looking at the lease." },
  {
    shows: "a matter",
    textOf: () => `See [Matter](#stella-workspace=${ids.wsA2}).`,
  },
] as const;

const CASES = TURN_PHASES.flatMap((phase) =>
  ANSWERS.map((answer) => ({ phase, ...answer })),
);

/** Whether the provider wrote the answer's text by the end of `phase`. */
const WROTE_TEXT = {
  preparing: false,
  "before output": false,
  "tool call open": true,
  answering: true,
  "answer complete": true,
  "approval waiting": true,
  "approval preparing": true,
  "approval answered": true,
} as const satisfies Record<TurnPhase, boolean>;

/**
 * The model calls whose use the provider had reported by the end of `phase`.
 * It reports a call's use as the call ends, so a call cut before that reports
 * none, however its turn ended.
 */
const REPORTED_CALLS = {
  preparing: 0,
  "before output": 0,
  "tool call open": 0,
  answering: 0,
  "answer complete": 1,
  "approval waiting": 1,
  "approval preparing": 1,
  "approval answered": 1,
} as const satisfies Record<TurnPhase, number>;

const NOT_FOUND = {
  code: 404,
  response: { code: CHAT_THREAD_NOT_FOUND_ERROR_CODE },
};

describe("deleting a chat while its turn runs", () => {
  test.each(CASES)(
    "ends the run and stores nothing: $phase, showing $shows",
    async ({ phase, textOf }) => {
      const deletions: unknown[] = [];
      const { answer, defects, generations, threadId, usage } = await runTurn({
        act: async (deleted) => {
          expect(await queueNextMessage(deleted)).toBe("queued");
          deletions.push(await deleteChat(deleted));
        },
        phase,
        text: textOf(),
      });

      expect(deletions).toEqual([{}]);
      expect(await storedOf(threadId)).toEqual(NOTHING_STORED);
      expect(defects).toEqual([]);
      expect(usage).toHaveLength(REPORTED_CALLS[phase]);
      // The queued message went with the chat, so nothing is left to send.
      expect(
        await testDb.transaction(
          async (tx) =>
            await readDrainableChatQueueHeadOnTx({
              threadId,
              tx: testTransaction(tx),
            }),
        ),
      ).toEqual({ type: "not-due" });
      if (phase === "preparing" || phase === "approval preparing") {
        expect(answer).toMatchObject(NOT_FOUND);
      } else {
        // The provider call it made is recorded all the same.
        expect(generations).toBeGreaterThan(0);
      }
    },
  );

  test("answers an approval as not found when its request also lost its admission", async () => {
    const { answer, defects, threadId } = await runTurn({
      act: async (deleted) => {
        await deleteChat(deleted);
      },
      losesAdmission: true,
      phase: "approval preparing",
      text: "Looking at the lease.",
    });
    expect(answer).toMatchObject(NOT_FOUND);
    expect(await storedOf(threadId)).toEqual(NOTHING_STORED);
    expect(defects).toEqual([]);
  });
});

describe("stopping a turn", () => {
  test.each(CASES)(
    "settles it with the text so far: $phase, showing $shows",
    async ({ phase, textOf }) => {
      const text = textOf();
      const stops: boolean[] = [];
      const { defects, threadId, usage } = await runTurn({
        act: async (stopped, harness) => {
          const [turn] = await testDb
            .select({ id: chatTurns.id })
            .from(chatTurns)
            .where(
              and(
                eq(chatTurns.threadId, stopped),
                inArray(chatTurns.status, ["running", "awaiting-user"]),
              ),
            );
          const response = await harness.stopTurn({
            threadId: stopped,
            turnId: turn?.id ?? panic("The send must hold a turn"),
          });
          stops.push(response.ok);
        },
        phase,
        text,
      });
      try {
        const stored = await storedOf(threadId);
        expect(stops).toEqual([true]);
        expect(stored.turns).toEqual([{ status: "cancelled" }]);
        expect(defects).toEqual([]);
        expect(usage).toHaveLength(REPORTED_CALLS[phase]);
        const answers = JSON.stringify(
          stored.messages.filter(({ role }) => role === "assistant"),
        );
        expect(answers.includes(text)).toBe(WROTE_TEXT[phase]);
      } finally {
        await testDb.delete(chatThreads).where(eq(chatThreads.id, threadId));
      }
    },
  );
});

test("a refused write of an answer whose chat still exists is reported, and fails the turn", async () => {
  let refusing = false;
  const refused = actBeforeStatement(testDb, {
    // The row policy of another organization's chat refuses this insert.
    act: async (connection) =>
      await connection.insert(chatThreads).values({
        organizationId: ids.orgB,
        title: "Another organization's chat",
        userId: ids.userB1,
      }),
    matches: (statement) => refusing && insertsInto(chatMessages)(statement),
  });
  const { defects, threadId } = await runTurn({
    act: async () => {
      refusing = true;
      await Promise.resolve();
    },
    database: refused.database,
    phase: "answer complete",
    text: "Looking at the lease.",
  });
  try {
    expect(refused.acted()).toBe(true);
    expect(defects).toContain("chat.turn.persist_failed");
    expect((await storedOf(threadId)).turns).toEqual([{ status: "failed" }]);
  } finally {
    await testDb.delete(chatThreads).where(eq(chatThreads.id, threadId));
  }
});

test("a matter closed to the member mid-turn takes the finished answer with it", async () => {
  const membership = and(
    eq(workspaceMembers.workspaceId, ids.wsA2),
    eq(workspaceMembers.userId, ids.userA1),
  );
  const member =
    (await testDb.select().from(workspaceMembers).where(membership)).at(0) ??
    panic("The member must have the matter");
  let threadId: SafeId<"chatThread"> | undefined;
  try {
    const turn = await runTurn({
      act: async () => {
        await testDb.delete(workspaceMembers).where(membership);
      },
      phase: "answer complete",
      text: `See [Matter](#stella-workspace=${ids.wsA2}).`,
    });
    threadId = turn.threadId;
    // The run keeps the matters its request could read, and records the one
    // it shows on the chat, so the member's next request does not see it.
    expect(turn.defects).toEqual([]);
    expect((await storedOf(turn.threadId)).turns).toEqual([
      { status: "completed" },
    ]);
    const nextRequest = driverScopedDb(
      createScopedDb(testDb, [ids.wsA1], ids.orgA, ids.userA1),
    );
    expect(
      await nextRequest(
        async (tx) =>
          await tx
            .select({ id: chatThreads.id })
            .from(chatThreads)
            .where(eq(chatThreads.id, turn.threadId)),
      ),
    ).toEqual([]);
  } finally {
    await testDb.insert(workspaceMembers).values(member).onConflictDoNothing();
    if (threadId !== undefined) {
      await testDb.delete(chatThreads).where(eq(chatThreads.id, threadId));
    }
  }
});

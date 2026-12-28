import { panic } from "better-result";
import { afterAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import { CHAT_THREAD_NOT_FOUND_ERROR_CODE } from "@stll/api-contract";
import { createTestState } from "@stll/test-state";

import type { SafeDb, ScopedDb } from "@/api/db/safe-db";
import { chatMessages, chatThreads, chatTurns } from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import { compactMessagesForContext } from "@/api/handlers/chat/send-message-compaction";
import deleteThread from "@/api/handlers/chat/threads/delete";
import { SERVER_ANALYTICS_EVENTS } from "@/api/lib/analytics/server-analytics";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { actBeforeStatement } from "@/api/tests/helpers/act-before-statement";
import {
  type ChatHarness,
  createApprovalHarness,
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
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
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
});

const NOTHING_STORED = { threads: [], messages: [], turns: [] };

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
] as const;
type TurnPhase = (typeof TURN_PHASES)[number];

type RunTurnOptions = {
  act: (threadId: SafeId<"chatThread">, harness: ChatHarness) => Promise<void>;
  /** What the turn stores its rows through. */
  database?: TestDatabase;
  phase: TurnPhase;
  text: string;
};

/** Runs one turn to its end, with `act` at `phase`. */
const runTurn = async ({
  act,
  database = testDb,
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
  const harness = createApprovalHarness({
    beforeTurnSettles: async () => await actIn("answer complete"),
    compactMessages: async (options) => {
      await actIn("preparing");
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
    default:
      phase satisfies never;
      panic("Unhandled turn phase");
  }
  const stalled = model.stalled(threadId);
  try {
    const sent = harness.sendUnchecked(
      harness.sendContext({
        message: {
          id: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
          parts: [{ content: "Review the lease", type: "text" }],
          role: "user",
        },
        runId: `run-${Bun.randomUUIDv7()}`,
        // Only an anonymized send compacts before its run starts.
        ...(phase === "preparing"
          ? { sendMode: CHAT_SEND_MODE.anonymized }
          : {}),
        threadId,
      }),
    );
    const delivered = sent.then(async (answer) =>
      answer instanceof Response ? await answer.text() : answer,
    );
    await (phase === "before output" ? stalled : reached.promise);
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
    };
  } finally {
    acted.resolve(undefined);
    await harness.close();
    logger.restore();
    analytics.restore();
  }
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
} as const satisfies Record<TurnPhase, boolean>;

describe("deleting a chat while its turn runs", () => {
  test.each(CASES)(
    "ends the run and stores nothing: $phase, showing $shows",
    async ({ phase, textOf }) => {
      const deletions: unknown[] = [];
      const { answer, defects, generations, threadId } = await runTurn({
        act: async (deleted) => {
          deletions.push(await deleteChat(deleted));
        },
        phase,
        text: textOf(),
      });

      expect(deletions).toEqual([{}]);
      expect(await storedOf(threadId)).toEqual(NOTHING_STORED);
      expect(defects).toEqual([]);
      if (phase === "preparing") {
        expect(answer).toMatchObject({
          code: 404,
          response: { code: CHAT_THREAD_NOT_FOUND_ERROR_CODE },
        });
        expect(generations).toBe(0);
      } else {
        // The provider call it made is recorded all the same.
        expect(generations).toBeGreaterThan(0);
      }
    },
  );
});

describe("stopping a turn", () => {
  test.each(CASES)(
    "settles it with the text so far: $phase, showing $shows",
    async ({ phase, textOf }) => {
      const text = textOf();
      const stops: boolean[] = [];
      const { defects, threadId } = await runTurn({
        act: async (stopped, harness) => {
          const [turn] = await testDb
            .select({ id: chatTurns.id })
            .from(chatTurns)
            .where(eq(chatTurns.threadId, stopped));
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

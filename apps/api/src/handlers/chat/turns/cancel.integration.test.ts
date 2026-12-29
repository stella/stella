import { memoryStream, RUN_CANCEL_REASON } from "@tanstack/ai";
import type { StreamChunk } from "@tanstack/ai";
import { panic, Result } from "better-result";
import { afterAll, describe, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";

import {
  CHAT_CONTINUATION_REJECTED_ERROR_CODE,
  CHAT_TURN_NOT_OWNED_ERROR_CODE,
} from "@stll/api-contract";
import { CHAT_TOOL_EXECUTOR_METADATA_KEY } from "@stll/api-contract/chat";
import { engineApprovalId } from "@stll/api-contract/tests/engine-approval-id";
import { createTestState } from "@stll/test-state";

import type { SafeDb, ScopedDb } from "@/api/db/safe-db";
import {
  auditLogs,
  chatMessages,
  chatThreads,
  chatTurns,
} from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import {
  chatMessageContentFromMessage,
  chatMessageFromPersisted,
  toPersistableChatMessage,
  toPersistedChatMessageContentV3,
} from "@/api/handlers/chat/chat-message-parts";
import {
  finalizeAssistantTurn,
  persistFailedChatTurn,
  persistInterruptedChatTurn,
} from "@/api/handlers/chat/chat-message-persistence";
import {
  claimChatTurnForExecution,
  createChatTurnAcceptance,
  insertChatTurnAcceptanceOnTx,
  renewChatTurnExecutionLease,
  settleChatTurnOnTx,
  stopChatTurnOnTx,
} from "@/api/handlers/chat/chat-turn-persistence";
import type { ChatTurnExecution } from "@/api/handlers/chat/chat-turn-persistence";
import { ChatTurnRun } from "@/api/handlers/chat/chat-turn-run";
import { NO_UNSTARTED_APPROVALS } from "@/api/handlers/chat/chat-turn-settlement";
import type { CreateDocumentToolOutput } from "@/api/handlers/chat/tools/create-document-tool";
import { CREATE_DOCUMENT_TOOL_NAME } from "@/api/handlers/chat/tools/native-chat-tool-names";
import cancelTurn from "@/api/handlers/chat/turns/cancel";
import type { ChatPart, ChatTurnOutcome } from "@/api/handlers/chat/types";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import { createBackgroundAuditRecorder } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { withChatRunPings } from "@/api/lib/chat/chat-run-pings";
import { EMPTY_CHAT_THREAD_NAMES_READ } from "@/api/lib/chat/thread-names";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { createApprovalHarness } from "@/api/tests/helpers/chat-approval-harness";
import { CHAT_ORACLE } from "@/api/tests/helpers/chat-oracles";
import { installScriptedProvider } from "@/api/tests/helpers/chat-scripted-provider";
import {
  findOfferedInteractions,
  findTurnOutcomeMismatches,
} from "@/api/tests/helpers/chat-thread-invariants";
import { HELD_TEST_STREAM_BINDING } from "@/api/tests/helpers/sse-stream-binding";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const testState = createTestState({ file: import.meta.path, config: env });

// The Stop endpoint against the stored turn, one status at a time, and the
// owner's settlement once a stop is recorded: whichever way the owner would
// have ended the turn, it ends as the user's stop, and the turn row and its
// message say so together.

let testDb: TestDatabase;
let ids: TestIds;
let scopedDb: ScopedDb;
let safeDb: SafeDb;
let otherUserSafeDb: SafeDb;
const seededThreadIds: SafeId<"chatThread">[] = [];

testState.beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
  scopedDb = driverScopedDb(
    createScopedDb(testDb, [ids.wsA1], ids.orgA, ids.userA1),
  );
  safeDb = toSafeDbMock(scopedDb);
  otherUserSafeDb = toSafeDbMock(
    driverScopedDb(createScopedDb(testDb, [ids.wsA2], ids.orgA, ids.userA2)),
  );
});

afterAll(async () => {
  if (seededThreadIds.length > 0) {
    await testDb
      .delete(chatThreads)
      .where(inArray(chatThreads.id, seededThreadIds));
  }
  await releaseRlsFixture();
});

const unwrap = <T>(result: Result<T, unknown>): T =>
  Result.isError(result)
    ? panic("Unexpected failure", result.error)
    : result.value;

const USER_STOP = { reason: "user-stop", type: "cancelled" } as const;
/** An answer that adds nothing to what its thread holds. */
const NOTHING_SHOWN = {
  matters: { newWorkspaceIds: [] },
  names: {
    added: { refBindings: [], toolCallIds: [] },
    read: EMPTY_CHAT_THREAD_NAMES_READ,
  },
};

const seedAcceptedTurn = async () => {
  const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  const userMessageId = toSafeId<"chatMessage">(Bun.randomUUIDv7());
  seededThreadIds.push(threadId);
  await testDb.insert(chatThreads).values({
    id: threadId,
    organizationId: ids.orgA,
    title: "Stop test",
    userId: ids.userA1,
    workspaceId: ids.wsA1,
  });
  const acceptance = createChatTurnAcceptance({
    source: { type: "member" },
    organizationId: ids.orgA,
    threadId,
    userId: ids.userA1,
    userMessageId,
    workspaceId: ids.wsA1,
  });
  unwrap(
    await withChatRunPings(
      async (pings) =>
        await safeDb(async (tx) => {
          await tx.insert(chatMessages).values({
            content: toPersistedChatMessageContentV3({
              data: [{ content: "Draft it", type: "text" }],
            }),
            id: userMessageId,
            role: "user",
            threadId,
            userId: ids.userA1,
            workspaceId: ids.wsA1,
          });
          expect(
            await insertChatTurnAcceptanceOnTx({ pings, acceptance, tx }),
          ).toEqual({
            superseded: undefined,
            type: "accepted",
          });
        }),
    ),
  );
  return { threadId, turnId: acceptance.id, userMessageId };
};

const seedRunningTurn = async () => {
  const seeded = await seedAcceptedTurn();
  const execution = unwrap(
    await claimChatTurnForExecution({
      acceptedTurnId: seeded.turnId,
      incomingMessageId: seeded.userMessageId,
      incomingMessageRole: "user",
      organizationId: ids.orgA,
      safeDb,
      threadId: seeded.threadId,
      userId: ids.userA1,
      workspaceId: ids.wsA1,
    }),
  );
  return {
    ...seeded,
    execution: execution ?? panic("Expected the accepted turn to be claimed"),
  };
};

const TEXT_PART = {
  content: "Here is the draft.",
  type: "text",
} satisfies ChatPart;
const COMPLETED_CALL = {
  arguments: "{}",
  id: "call-listed",
  input: {},
  name: "list_templates",
  output: { templates: [] },
  state: "complete",
  type: "tool-call",
  metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "server" },
} satisfies ChatPart;
const CLIENT_CALL = {
  arguments: JSON.stringify({ name: "NDA", source: "@title NDA" }),
  id: "call-draft",
  input: { name: "NDA", source: "@title NDA" },
  name: "create-document",
  state: "input-complete",
  type: "tool-call",
  metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "client" },
} satisfies ChatPart;
const APPROVAL_CALL = {
  approval: { id: engineApprovalId("call-delete"), needsApproval: true },
  arguments: JSON.stringify({ name: "NDA" }),
  id: "call-delete",
  input: { name: "NDA" },
  name: "mcp__external__delete",
  state: "approval-requested",
  type: "tool-call",
  metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "server" },
} satisfies ChatPart;

const seedAwaitingTurn = async () => {
  const seeded = await seedRunningTurn();
  const assistantMessageId = toSafeId<"chatMessage">(Bun.randomUUIDv7());
  const interaction = {
    toolCallId: CLIENT_CALL.id,
    type: "client-tool",
  } as const;
  const message = toPersistableChatMessage({
    id: assistantMessageId,
    metadata: { turnOutcome: { interaction, type: "awaiting-user" } },
    parts: [TEXT_PART, COMPLETED_CALL, CLIENT_CALL],
    role: "assistant",
  });
  unwrap(
    await withChatRunPings(
      async (pings) =>
        await safeDb(async (tx) => {
          await tx.insert(chatMessages).values({
            content: chatMessageContentFromMessage(message),
            id: assistantMessageId,
            role: "assistant",
            threadId: seeded.threadId,
            userId: ids.userA1,
            workspaceId: ids.wsA1,
          });
          expect(
            await settleChatTurnOnTx({
              pings,
              assistantMessageId,
              execution: seeded.execution,
              outcome: { interaction, type: "awaiting-user" },
              tx,
            }),
          ).toBe("settled");
        }),
    ),
  );
  return { ...seeded, assistantMessageId };
};

type CancelCtx = Parameters<typeof cancelTurn.handler>[0];

/** The Stop route as the page calls it: the status and body it answers. */
const stop = async ({
  as = safeDb,
  threadId,
  turnId,
}: {
  as?: SafeDb | undefined;
  threadId: SafeId<"chatThread">;
  turnId: SafeId<"chatTurn">;
}): Promise<{ body: unknown; status: unknown }> => {
  const set = { headers: {}, status: 200 };
  const answer: unknown = await cancelTurn.handler(
    asTestRaw<CancelCtx>({
      memberRole: sessionMemberRole("owner"),
      params: { threadId, turnId },
      request: new Request(
        `http://localhost/v1/chat/threads/${threadId}/turns/${turnId}/cancel`,
        {
          method: "POST",
        },
      ),
      route:
        "/v1/chat/threads/:threadId/turns/:turnId/cancel" satisfies ApiRoutePath,
      safeDb: as,
      session: { activeOrganizationId: ids.orgA },
      set,
      user: { id: ids.userA1 },
    }),
  );
  if (typeof answer !== "object" || answer === null) {
    return panic("The Stop route answered with nothing");
  }
  // A refusal is a status response; an answer is the body, with the status
  // the handler set.
  return "turn" in answer
    ? { body: answer, status: set.status }
    : {
        body: Reflect.get(answer, "response"),
        status: Reflect.get(answer, "code"),
      };
};

const readTurn = async (turnId: SafeId<"chatTurn">) =>
  (await testDb.query.chatTurns.findFirst({ where: { id: { eq: turnId } } })) ??
  panic("Expected the turn row");

const readMessage = async (messageId: SafeId<"chatMessage">) =>
  chatMessageFromPersisted(
    (await testDb.query.chatMessages.findFirst({
      where: { id: { eq: messageId } },
      columns: { content: true, id: true, role: true },
    })) ?? panic("Expected the message row"),
  );

const readThreadUpdatedAt = async (threadId: SafeId<"chatThread">) =>
  (
    (await testDb.query.chatThreads.findFirst({
      where: { id: { eq: threadId } },
      columns: { updatedAt: true },
    })) ?? panic("Expected the thread row")
  ).updatedAt;

const recordStop = async ({
  threadId,
  turnId,
}: {
  threadId: SafeId<"chatThread">;
  turnId: SafeId<"chatTurn">;
}) =>
  unwrap(
    await withChatRunPings(
      async (pings) =>
        await safeDb(
          async (tx) => await stopChatTurnOnTx({ pings, threadId, tx, turnId }),
        ),
    ),
  );

const noAudit: AuditRecorder = async () => {
  await Promise.resolve();
};

/**
 * A run that produces nothing until it is cut short, then stores the cut the
 * way `streamChat`'s processor does.
 */
const produceUntilCut = ({
  execution,
  heartbeat,
  threadId,
}: {
  execution: ChatTurnExecution;
  heartbeat?: { intervalMs: number; renewEvery: number };
  threadId: SafeId<"chatThread">;
}) => {
  const run = new ChatTurnRun({
    connectors: undefined,
    bound: { type: "provider-deadline", deadlineMs: 60_000 },
    mode: "raw",
    heartbeat,
    owner: {
      sender: { organizationId: ids.orgA, role: "member" },
      flushSearchRepairs: async () => await Promise.resolve(),
      execution,
      owningAssistantMessage: undefined,
      recordAuditEvent: noAudit,
      safeDb,
      threadId,
      userId: ids.userA1,
      workspaceId: ids.wsA1,
    },
  });
  const { signal } = run.control.abortController;
  const output = async function* (): AsyncGenerator<StreamChunk> {
    if (!signal.aborted) {
      await new Promise((resolve) => {
        signal.addEventListener("abort", resolve, { once: true });
      });
    }
    await run.settle(async () => {
      unwrap(
        await persistInterruptedChatTurn({
          unstarted: NO_UNSTARTED_APPROVALS,
          flushSearchRepairs: async () => await Promise.resolve(),
          execution,
          recordAuditEvent: noAudit,
          safeDb,
          threadId,
          userId: ids.userA1,
          workspaceId: ids.wsA1,
        }),
      );
      return {
        type: "stored",
        outcome: { reason: "client-disconnected", type: "interrupted" },
      };
    });
  };
  const response = run.produce(
    output(),
    memoryStream({ runId: Bun.randomUUIDv7() }),
    HELD_TEST_STREAM_BINDING,
  );
  return { response, run };
};

describe("stopping a chat turn", () => {
  test("cancels an accepted turn, which then never starts", async () => {
    const { threadId, turnId, userMessageId } = await seedAcceptedTurn();

    expect(await stop({ threadId, turnId })).toEqual({
      body: { turn: { id: turnId, reason: "user-stop", status: "cancelled" } },
      status: 200,
    });
    const row = await readTurn(turnId);
    expect({
      reason: row.cancellationReason,
      requested: row.cancelRequestedAt !== null,
      status: row.status,
    }).toEqual({ reason: "user-stop", requested: true, status: "cancelled" });
    expect(
      unwrap(
        await claimChatTurnForExecution({
          acceptedTurnId: turnId,
          incomingMessageId: userMessageId,
          incomingMessageRole: "user",
          organizationId: ids.orgA,
          safeDb,
          threadId,
          userId: ids.userA1,
          workspaceId: ids.wsA1,
        }),
      ),
    ).toBeNull();
  });

  test("ends a turn waiting on the user, its message with it", async () => {
    const { assistantMessageId, threadId, turnId } = await seedAwaitingTurn();
    const revisionBefore = await readThreadUpdatedAt(threadId);
    // The fixture must reach the fault: the stored thread offers the call.
    expect(
      await findOfferedInteractions({ db: testDb, threadId }),
    ).toHaveLength(1);

    expect(await stop({ threadId, turnId })).toEqual({
      body: { turn: { id: turnId, reason: "user-stop", status: "cancelled" } },
      status: 200,
    });
    const message = await readMessage(assistantMessageId);
    expect(message.metadata?.turnOutcome).toEqual(USER_STOP);
    // The page's client call is stopped; what the turn completed stays.
    expect(message.parts).toEqual([
      TEXT_PART,
      COMPLETED_CALL,
      {
        arguments: CLIENT_CALL.arguments,
        id: CLIENT_CALL.id,
        name: CLIENT_CALL.name,
        state: "error",
        type: "tool-call",
        metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "client" },
      },
    ]);
    expect((await readTurn(turnId)).status).toBe("cancelled");
    expect(await findOfferedInteractions({ db: testDb, threadId })).toEqual([]);
    expect(await findTurnOutcomeMismatches({ db: testDb, threadId })).toEqual(
      [],
    );
    // The page learns its transcript changed in place from the revision.
    expect((await readThreadUpdatedAt(threadId)).getTime()).toBeGreaterThan(
      revisionBefore.getTime(),
    );
  });

  test("reports a settled turn as it stands, and changes nothing", async () => {
    const { execution, threadId, turnId } = await seedRunningTurn();
    const assistantMessageId = toSafeId<"chatMessage">(Bun.randomUUIDv7());
    unwrap(
      await finalizeAssistantTurn({
        acceptedSendMode: null,
        shown: NOTHING_SHOWN,
        existingIds: new Set(),
        execution,
        outcome: { type: "completed" },
        recordAuditEvent: noAudit,
        responseMessage: toPersistableChatMessage({
          id: assistantMessageId,
          parts: [TEXT_PART],
          role: "assistant",
        }),
        safeDb,
        threadId,
        userId: ids.userA1,
        workspaceId: ids.wsA1,
        flushSearchRepairs: async () => {},
      }),
    );
    const before = await readTurn(turnId);

    expect(await stop({ threadId, turnId })).toEqual({
      body: { turn: { id: turnId, status: "completed" } },
      status: 200,
    });
    expect(await readTurn(turnId)).toEqual(before);
  });

  test("finds no turn outside the thread, unknown, or another user's", async () => {
    const { threadId, turnId } = await seedRunningTurn();
    const other = await seedAcceptedTurn();
    const notFound = {
      body: expect.objectContaining({ message: "Chat turn not found" }),
      status: 404,
    };

    expect(await stop({ threadId, turnId: other.turnId })).toEqual(notFound);
    expect(
      await stop({
        threadId,
        turnId: toSafeId<"chatTurn">(Bun.randomUUIDv7()),
      }),
    ).toEqual(notFound);
    expect(await stop({ as: otherUserSafeDb, threadId, turnId })).toEqual(
      notFound,
    );
    // None of them touched a turn.
    expect((await readTurn(turnId)).cancelRequestedAt).toBeNull();
    expect((await readTurn(other.turnId)).status).toBe("accepted");
  });

  test("records a stop on a running turn once, and its owner elsewhere settles it", async () => {
    const { threadId, turnId } = await seedRunningTurn();

    expect(await stop({ threadId, turnId })).toEqual({
      body: { turn: { id: turnId, status: "running" } },
      status: 202,
    });
    const first = (await readTurn(turnId)).cancelRequestedAt;
    if (first === null) {
      panic("Expected cancelRequestedAt to be recorded");
    }
    const backdated = new Date(first.getTime() - 10_000);
    await testDb
      .update(chatTurns)
      .set({ cancelRequestedAt: backdated })
      .where(eq(chatTurns.id, turnId));
    expect((await stop({ threadId, turnId })).status).toBe(202);
    expect((await readTurn(turnId)).cancelRequestedAt).toEqual(backdated);
  });

  test("aborts a run this process produces and answers once it is settled", async () => {
    const { execution, threadId, turnId } = await seedRunningTurn();
    const { response, run } = produceUntilCut({ execution, threadId });

    expect(await stop({ threadId, turnId })).toEqual({
      body: { turn: { id: turnId, reason: "user-stop", status: "cancelled" } },
      status: 200,
    });
    expect(run.control.abortController.signal.reason).toBe(RUN_CANCEL_REASON);
    await response.body?.cancel();
  });

  test("an owner on another instance finds the stop at its renewal and its poll", async () => {
    const { execution, threadId, turnId } = await seedRunningTurn();
    expect(
      unwrap(await renewChatTurnExecutionLease({ execution, safeDb })),
    ).toBe("owned");
    const { response, run } = produceUntilCut({
      execution,
      heartbeat: { intervalMs: 5, renewEvery: 4 },
      threadId,
    });
    // Recorded as another instance's endpoint records it: no local abort.
    expect((await recordStop({ threadId, turnId })).type).toBe("requested");
    expect(
      unwrap(await renewChatTurnExecutionLease({ execution, safeDb })),
    ).toBe("stop-requested");
    await run.settled;
    expect(run.control.abortController.signal.reason).toBe(RUN_CANCEL_REASON);
    expect(await readTurn(turnId)).toMatchObject({
      cancellationReason: "user-stop",
      status: "cancelled",
    });
    await response.body?.cancel();
  });
});

type OwnerEnd = {
  label: string;
  settle: (props: {
    execution: ChatTurnExecution;
    threadId: SafeId<"chatThread">;
  }) => Promise<Result<unknown, unknown>>;
};

const finalizeAs =
  (outcome: ChatTurnOutcome, parts: ChatPart[]): OwnerEnd["settle"] =>
  async ({ execution, threadId }) =>
    await finalizeAssistantTurn({
      acceptedSendMode: null,
      shown: NOTHING_SHOWN,
      existingIds: new Set(),
      execution,
      outcome,
      recordAuditEvent: noAudit,
      responseMessage: toPersistableChatMessage({
        id: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
        parts,
        role: "assistant",
      }),
      safeDb,
      threadId,
      userId: ids.userA1,
      workspaceId: ids.wsA1,
      flushSearchRepairs: async () => {},
    });

/** Every way an owner ends a running turn. */
const OWNER_ENDS: OwnerEnd[] = [
  {
    label: "completes",
    settle: finalizeAs({ type: "completed" }, [TEXT_PART]),
  },
  {
    label: "waits on an approval",
    settle: finalizeAs(
      {
        interaction: { toolCallId: APPROVAL_CALL.id, type: "approval" },
        type: "awaiting-user",
      },
      [TEXT_PART, APPROVAL_CALL],
    ),
  },
  {
    label: "fails in the stream",
    settle: finalizeAs({ error: "provider_unavailable", type: "failed" }, [
      TEXT_PART,
    ]),
  },
  {
    label: "loses its connection",
    settle: finalizeAs({ reason: "client-disconnected", type: "interrupted" }, [
      TEXT_PART,
    ]),
  },
  {
    label: "fails before streaming",
    settle: async ({ execution, threadId }) =>
      await persistFailedChatTurn({
        unstarted: NO_UNSTARTED_APPROVALS,
        flushSearchRepairs: async () => await Promise.resolve(),
        code: "internal",
        execution,
        recordAuditEvent: noAudit,
        retryable: true,
        safeDb,
        threadId,
        userId: ids.userA1,
        workspaceId: ids.wsA1,
      }),
  },
  {
    label: "is disconnected before streaming",
    settle: async ({ execution, threadId }) =>
      await persistInterruptedChatTurn({
        unstarted: NO_UNSTARTED_APPROVALS,
        flushSearchRepairs: async () => await Promise.resolve(),
        execution,
        recordAuditEvent: noAudit,
        safeDb,
        threadId,
        userId: ids.userA1,
        workspaceId: ids.wsA1,
      }),
  },
];

describe("a running turn's owner, once the user asked to stop", () => {
  test.each(OWNER_ENDS)(
    "stores the stop when it $label",
    async ({ settle }) => {
      const { execution, threadId, turnId } = await seedRunningTurn();
      expect((await recordStop({ threadId, turnId })).type).toBe("requested");

      unwrap(await settle({ execution, threadId }));

      const row = await readTurn(turnId);
      expect({ reason: row.cancellationReason, status: row.status }).toEqual({
        reason: "user-stop",
        status: "cancelled",
      });
      expect(await findTurnOutcomeMismatches({ db: testDb, threadId })).toEqual(
        [],
      );
      // Nothing the turn stopped on is offered again.
      expect(await findOfferedInteractions({ db: testDb, threadId })).toEqual(
        [],
      );
      const stored = (
        await testDb.query.chatMessages.findMany({
          where: { threadId: { eq: threadId }, role: { eq: "assistant" } },
          columns: { content: true, id: true, role: true },
        })
      ).map(chatMessageFromPersisted);
      expect(stored.map(({ metadata }) => metadata?.turnOutcome)).toEqual([
        USER_STOP,
      ]);
      expect(
        stored
          .flatMap(({ parts }) => parts)
          .filter(
            (part) =>
              part.type === "tool-call" && part.state === "approval-requested",
          ),
      ).toEqual([]);
    },
  );

  const seedStopAndFinish = async () => {
    const { execution, threadId, turnId } = await seedRunningTurn();
    const messageId = toSafeId<"chatMessage">(Bun.randomUUIDv7());
    const finish = async () =>
      unwrap(
        await finalizeAssistantTurn({
          acceptedSendMode: null,
          shown: NOTHING_SHOWN,
          existingIds: new Set(),
          execution,
          outcome: { type: "completed" },
          recordAuditEvent: createBackgroundAuditRecorder({
            execution: {
              performer: { id: ids.userA1, type: "user" },
              trigger: { type: "direct" },
            },
            organizationId: ids.orgA,
            userId: ids.userA1,
            workspaceId: ids.wsA1,
          }),
          responseMessage: toPersistableChatMessage({
            id: messageId,
            parts: [TEXT_PART],
            role: "assistant",
          }),
          safeDb,
          threadId,
          userId: ids.userA1,
          workspaceId: ids.wsA1,
          flushSearchRepairs: async () => {},
        }),
      );
    const requestStop = async () => {
      const response = await stop({ threadId, turnId });
      expect(response.status).toBeOneOf([200, 202]);
      return response;
    };

    const expectSettled = async () => {
      const row = await readTurn(turnId);
      // Exactly one outcome: the finish, or the stop that overtook it.
      expect(["cancelled", "completed"]).toContain(row.status);
      expect(await findTurnOutcomeMismatches({ db: testDb, threadId })).toEqual(
        [],
      );
      // One stored message, audited once; a stop audits nothing.
      expect(
        await testDb.query.chatMessages.findMany({
          where: { threadId: { eq: threadId }, role: { eq: "assistant" } },
          columns: { id: true },
        }),
      ).toEqual([{ id: messageId }]);
      expect(
        await testDb
          .select({ id: auditLogs.id })
          .from(auditLogs)
          .where(eq(auditLogs.resourceId, messageId)),
      ).toHaveLength(1);
      // A later stop reports the outcome and never moves the first time.
      expect(await requestStop()).toEqual({
        status: 200,
        body: {
          turn: {
            id: turnId,
            status: row.status,
            ...(row.status === "cancelled" ? { reason: "user-stop" } : {}),
          },
        },
      });
      const after = await readTurn(turnId);
      expect(after).toEqual(row);
      return row.status;
    };
    return { expectSettled, finish, requestStop };
  };

  test("settles once when stops race its finish", async () => {
    for (const stopsFirst of [0, 1, 3, 5]) {
      const { expectSettled, finish, requestStop } = await seedStopAndFinish();
      const racers = Array.from({ length: 6 }, (_, index) =>
        index === stopsFirst ? finish : requestStop,
      );
      await Promise.all(racers.map(async (run) => await run()));
      await expectSettled();
    }
  });

  test("settles as cancelled when the stop finishes before the owner", async () => {
    const { expectSettled, finish, requestStop } = await seedStopAndFinish();
    await requestStop();
    expect((await finish()).outcome).toEqual(USER_STOP);
    expect(await expectSettled()).toBe("cancelled");
  });

  test("stays completed when the owner finishes before the stop", async () => {
    const { expectSettled, finish, requestStop } = await seedStopAndFinish();
    expect((await finish()).outcome).toEqual({ type: "completed" });
    await requestStop();
    expect(await expectSettled()).toBe("completed");
  });
});

describe("the thread a stopped turn belongs to", () => {
  test("keeps its other turns out of a late stop", async () => {
    const { threadId, turnId } = await seedAwaitingTurn();
    expect((await stop({ threadId, turnId })).status).toBe(200);
    // A new message starts the thread's next turn.
    const next = createChatTurnAcceptance({
      source: { type: "member" },
      organizationId: ids.orgA,
      threadId,
      userId: ids.userA1,
      userMessageId: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
      workspaceId: ids.wsA1,
    });
    unwrap(
      await withChatRunPings(
        async (pings) =>
          await safeDb(async (tx) => {
            await tx.insert(chatMessages).values({
              content: toPersistedChatMessageContentV3({
                data: [{ content: "Next", type: "text" }],
              }),
              id: next.userMessageId,
              role: "user",
              threadId,
              userId: ids.userA1,
              workspaceId: ids.wsA1,
            });
            expect(
              await insertChatTurnAcceptanceOnTx({
                pings,
                acceptance: next,
                tx,
              }),
            ).toMatchObject({ type: "accepted" });
          }),
      ),
    );

    expect((await stop({ threadId, turnId })).body).toEqual({
      turn: { id: turnId, reason: "user-stop", status: "cancelled" },
    });
    const nextRow = await readTurn(next.id);
    expect({
      requested: nextRow.cancelRequestedAt,
      status: nextRow.status,
    }).toEqual({ requested: null, status: "accepted" });
    expect(
      await testDb
        .select({ id: chatTurns.id })
        .from(chatTurns)
        .where(eq(chatTurns.threadId, threadId)),
    ).toHaveLength(2);
  });
});

/** `error` and every error it was caused by. */
const causesOf = (error: unknown): object[] => {
  const causes: object[] = [];
  let current = error;
  while (
    typeof current === "object" &&
    current !== null &&
    !causes.includes(current)
  ) {
    causes.push(current);
    current = Reflect.get(current, "cause");
  }
  return causes;
};

describe("a page's client call once the turn was stopped", () => {
  test("is refused by the server and changes nothing it stored", async () => {
    const harness = createApprovalHarness({
      model: installScriptedProvider({ testState }),
      ids,
      safeDb,
      scopedDb,
      testDb,
    });
    const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
    seededThreadIds.push(threadId);
    const stopping = await harness.openWebClient(threadId);
    try {
      harness.script(threadId, [
        {
          toolCalls: [
            {
              arguments: CLIENT_CALL.arguments,
              toolCallId: CLIENT_CALL.id,
              toolName: CREATE_DOCUMENT_TOOL_NAME,
            },
          ],
          type: "step",
        },
      ]);
      await stopping.sendUserMessage(Bun.randomUUIDv7(), "Draft the NDA");
      // A second tab, loaded while the page still runs the call.
      const late = await harness.openWebClient(threadId);
      try {
        await stopping.stop();
        const stored = await harness.readThreadMessages(threadId);
        // The fixture must reach the fault: the late tab still shows the call.
        expect(
          late
            .messages()
            .flatMap(({ parts }) => parts)
            .some(
              (part) => part.type === "tool-call" && part.id === CLIENT_CALL.id,
            ),
        ).toBe(true);

        await late.runClientTool(CLIENT_CALL.id, CREATE_DOCUMENT_TOOL_NAME, {
          destination: "download",
          fileName: "NDA.docx",
          success: true,
        } satisfies CreateDocumentToolOutput);

        // Refused: the stopped message no longer awaits the call, and a turn
        // claimed before the stop no longer owns it; however the page wraps
        // the refusal.
        const refusals = new Set<unknown>([
          CHAT_CONTINUATION_REJECTED_ERROR_CODE,
          CHAT_TURN_NOT_OWNED_ERROR_CODE,
        ]);
        expect(
          late
            .takeErrors()
            .some((error) =>
              causesOf(error).some((cause) =>
                refusals.has(Reflect.get(cause, "code")),
              ),
            ),
        ).toBe(true);
        expect(await harness.readThreadMessages(threadId)).toEqual(stored);
        // The stored thread holds every invariant after the refusal.
        const storedOracles = new Set<string>([
          CHAT_ORACLE.persistedCallsSettled,
          CHAT_ORACLE.persistedPendingOwned,
          CHAT_ORACLE.persistedTurnOutcome,
          CHAT_ORACLE.persistedTurnSettles,
          CHAT_ORACLE.providerScriptsConsumed,
        ]);
        expect(
          (
            await harness.checkWebClient({
              client: late,
              expected: { refusal: true },
              threadId,
            })
          ).filter(({ oracle }) => storedOracles.has(oracle)),
        ).toEqual([]);
      } finally {
        late.dispose();
      }
      await harness.expectSoundWebClient({ client: stopping, threadId });
    } finally {
      stopping.dispose();
      await harness.close();
    }
  });
});

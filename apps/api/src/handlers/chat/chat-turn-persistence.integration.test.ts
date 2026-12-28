import { panic, Result } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";

import {
  ACTION_ADMISSION_CODES,
  ACTION_ADMISSION_REFUSALS,
} from "@stll/api-contract/action-admission";
import { CHAT_TOOL_EXECUTOR_METADATA_KEY } from "@stll/api-contract/chat";
import { memberWaitsOf } from "@stll/api-contract/chat-member-wait";
import {
  CHAT_CLOUD_RUN_TARGET,
  chatCloudRunTarget,
  type ChatLocalRunApprovalCeiling,
  type ChatRunTarget,
} from "@stll/api-contract/chat-run-target";
import type { DesktopRunnerApprovalMode } from "@stll/api-contract/desktop-runner";
import { engineApprovalId } from "@stll/api-contract/tests/engine-approval-id";

import type { SafeDb } from "@/api/db/safe-db";
import {
  chatMessages,
  chatThreads,
  chatTurns,
  organizationSettings,
} from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import {
  toPersistableChatMessage,
  toPersistedChatMessageContentV3,
} from "@/api/handlers/chat/chat-message-parts";
import {
  finalizeAssistantTurn,
  persistClaimedReplayMessage,
  persistFailedChatTurn,
} from "@/api/handlers/chat/chat-message-persistence";
import {
  CHAT_METERED_PROVIDER_TIMEOUT_MS,
  CHAT_TURN_RUN_LEASE_MS,
  claimChatTurnForExecution,
  createChatTurnAcceptance,
  insertChatTurnAcceptanceOnTx,
  readChatTurnTiming,
  renewChatTurnExecutionLease,
  reserveChatTurnOnTx,
  settleChatTurnOnTx,
  stopChatTurnOnTx,
  withClaimedChatTurnExecution,
} from "@/api/handlers/chat/chat-turn-persistence";
import type { ChatTurnExecutionClaim } from "@/api/handlers/chat/chat-turn-persistence";
import { NO_UNSTARTED_APPROVALS } from "@/api/handlers/chat/chat-turn-settlement";
import {
  clientMessageFromPageRow,
  loadChatMessagePage,
} from "@/api/handlers/chat/message-page";
import type { ChatPart, ChatTurnOutcome } from "@/api/handlers/chat/types";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { withChatRunPings } from "@/api/lib/chat/chat-run-pings";
import { storedChatRunTarget } from "@/api/lib/chat/run-target";
import { EMPTY_CHAT_THREAD_NAMES_READ } from "@/api/lib/chat/thread-names";
import { installRecordingAnalytics } from "@/api/tests/helpers/recording-telemetry";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

/** An answer that adds nothing to what its thread holds, whose ledger has not
 *  started. */
const NOTHING_SHOWN = {
  matters: { newWorkspaceIds: [] },
  names: {
    added: { refBindings: [], toolCallIds: [] },
    read: EMPTY_CHAT_THREAD_NAMES_READ,
  },
};

let testDb: TestDatabase;
let ids: TestIds;
let safeDb: SafeDb;
const seededThreadIds: SafeId<"chatThread">[] = [];

beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
  const scoped = createScopedDb(testDb, [ids.wsA1], ids.orgA, ids.userA1);
  safeDb = toSafeDbMock(driverScopedDb(scoped));
});

afterAll(async () => {
  if (seededThreadIds.length > 0) {
    await testDb
      .delete(chatThreads)
      .where(inArray(chatThreads.id, seededThreadIds));
  }
  await releaseRlsFixture();
});

const seedThread = async () => {
  const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  const userMessageId = toSafeId<"chatMessage">(Bun.randomUUIDv7());
  const assistantMessageId = toSafeId<"chatMessage">(Bun.randomUUIDv7());
  seededThreadIds.push(threadId);

  await testDb.insert(chatThreads).values({
    id: threadId,
    organizationId: ids.orgA,
    title: "Turn persistence test",
    userId: ids.userA1,
    workspaceId: ids.wsA1,
  });

  return { assistantMessageId, threadId, userMessageId };
};

const unwrap = <T>(result: Result<T, unknown>): T => {
  if (Result.isError(result)) {
    throw result.error;
  }
  return result.value;
};

const awaitingAskUserContent = {
  data: [
    {
      arguments:
        '{"analysis":"Need jurisdiction","questions":[{"question":"Which court?","reason":"Jurisdiction determines the law."}]}',
      id: "ask-1",
      input: {
        analysis: "Need jurisdiction",
        questions: [
          {
            question: "Which court?",
            reason: "Jurisdiction determines the law.",
          },
        ],
      },
      name: "ask-user",
      state: "input-complete",
      type: "tool-call",
      metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "client" },
    },
  ] satisfies ChatPart[],
};

const awaitingApprovalAndAskUserContent = {
  data: [
    {
      approval: { id: engineApprovalId("approval-1"), needsApproval: true },
      arguments: '{"query":"Draft"}',
      id: "approval-1",
      input: { query: "Draft" },
      metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "server" },
      name: "mcp__test__write",
      state: "approval-requested",
      type: "tool-call",
    },
    ...awaitingAskUserContent.data,
  ] satisfies ChatPart[],
};

const FULL_AUTO = chatCloudRunTarget("full_auto");
const ON_COMPUTER: ChatRunTarget = {
  kind: "local",
  harness: "codex",
  model: "gpt-5-codex",
  approvals: "plan",
  reasoningEffort: null,
};

const setLimit = async (limit: ChatLocalRunApprovalCeiling) => {
  await testDb
    .insert(organizationSettings)
    .values({
      id: toSafeId<"organizationSettings">(Bun.randomUUIDv7()),
      organizationId: ids.orgA,
      localRunMaxApprovalMode: limit,
    })
    .onConflictDoUpdate({
      target: organizationSettings.organizationId,
      set: { localRunMaxApprovalMode: limit },
    });
};

const seedAwaitingTurn = async () => {
  const { assistantMessageId, threadId, userMessageId } = await seedThread();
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
          await tx.insert(chatMessages).values([
            {
              content: toPersistedChatMessageContentV3({
                data: [{ content: "Draft a response", type: "text" }],
              }),
              id: userMessageId,
              role: "user",
              threadId,
              userId: ids.userA1,
              workspaceId: ids.wsA1,
            },
            {
              content: toPersistedChatMessageContentV3(awaitingAskUserContent),
              id: assistantMessageId,
              role: "assistant",
              threadId,
              userId: ids.userA1,
              workspaceId: ids.wsA1,
            },
          ]);
          expect(
            await insertChatTurnAcceptanceOnTx({ pings, acceptance, tx }),
          ).toMatchObject({
            type: "accepted",
          });
        }),
    ),
  );
  const initialExecution = unwrap(
    await claimChatTurnForExecution({
      acceptedTurnId: acceptance.id,
      incomingMessageId: userMessageId,
      incomingMessageRole: "user",
      organizationId: ids.orgA,
      safeDb,
      threadId,
      userId: ids.userA1,
      workspaceId: ids.wsA1,
    }),
  );
  if (initialExecution === null) {
    throw new Error("Expected the accepted turn to be claimed");
  }
  unwrap(
    await withChatRunPings(
      async (pings) =>
        await safeDb(
          async (tx) =>
            await settleChatTurnOnTx({
              pings,
              assistantMessageId,
              execution: initialExecution,
              outcome: {
                interaction: { toolCallId: "ask-1", type: "ask-user" },
                type: "awaiting-user",
              },
              tx,
            }),
        ),
    ),
  );
  return { acceptance, assistantMessageId, threadId, userMessageId };
};

describe("durable chat turn persistence", () => {
  test("all admission refusals preserve their contract through settlement and reload", async () => {
    const fixtureIds = ids;
    const fixtureSafeDb = safeDb;
    for (const code of Object.values(ACTION_ADMISSION_CODES)) {
      const { assistantMessageId, threadId, userMessageId } =
        await seedThread();
      const acceptance = createChatTurnAcceptance({
        source: { type: "member" },
        organizationId: fixtureIds.orgA,
        threadId,
        userId: fixtureIds.userA1,
        userMessageId,
        workspaceId: fixtureIds.wsA1,
      });
      unwrap(
        await withChatRunPings(
          async (pings) =>
            await fixtureSafeDb(async (tx) => {
              await tx.insert(chatMessages).values({
                content: toPersistedChatMessageContentV3({
                  data: [{ content: "Draft a response", type: "text" }],
                }),
                id: userMessageId,
                role: "user",
                threadId,
                userId: fixtureIds.userA1,
                workspaceId: fixtureIds.wsA1,
              });
              expect(
                await insertChatTurnAcceptanceOnTx({ pings, acceptance, tx }),
              ).toMatchObject({
                type: "accepted",
              });
            }),
        ),
      );
      const execution = unwrap(
        await claimChatTurnForExecution({
          acceptedTurnId: acceptance.id,
          incomingMessageId: userMessageId,
          incomingMessageRole: "user",
          organizationId: fixtureIds.orgA,
          safeDb: fixtureSafeDb,
          threadId,
          userId: fixtureIds.userA1,
          workspaceId: fixtureIds.wsA1,
        }),
      );
      if (execution === null) {
        throw new Error("Expected the accepted turn to be claimed");
      }
      const canonical = ACTION_ADMISSION_REFUSALS[code];
      const refusal = {
        code,
        message: canonical.message,
        hint: canonical.hint,
        retryable: canonical.retryable,
        contactUrl: "https://example.test/contact",
      };
      const outcome = {
        error: "unknown",
        refusal,
        type: "failed",
      } as const satisfies ChatTurnOutcome;
      unwrap(
        await withChatRunPings(
          async (pings) =>
            await fixtureSafeDb(async (tx) => {
              await tx.insert(chatMessages).values({
                content: toPersistedChatMessageContentV3({
                  data: [],
                  metadata: { turnOutcome: outcome },
                }),
                id: assistantMessageId,
                role: "assistant",
                threadId,
                userId: fixtureIds.userA1,
                workspaceId: fixtureIds.wsA1,
              });
              return await settleChatTurnOnTx({
                pings,
                assistantMessageId,
                execution,
                failureCode: "unsupported-input",
                failureRetryable: !canonical.retryable,
                outcome,
                tx,
              });
            }),
        ),
      );
      const turn = await testDb.query.chatTurns.findFirst({
        where: { id: { eq: execution.id } },
      });
      expect(turn).toMatchObject({
        assistantMessageId,
        failureCode: "boundary-refusal",
        failureRetryable: false,
        status: "failed",
      });
      const assistant = await testDb.query.chatMessages.findFirst({
        where: { id: { eq: assistantMessageId } },
        columns: {
          content: true,
          createdAt: true,
          id: true,
          role: true,
          revision: true,
        },
      });
      if (assistant === undefined) {
        throw new Error("Expected the failed assistant message to persist");
      }
      expect(
        clientMessageFromPageRow(assistant, new Map()).metadata?.turnOutcome,
      ).toEqual(outcome);
    }
  });

  test.each<{
    placed: DesktopRunnerApprovalMode | null;
    /** Where the chat runs as the answer is claimed. */
    chat: ChatRunTarget;
    limit?: ChatLocalRunApprovalCeiling;
    prepared: DesktopRunnerApprovalMode;
    claims: boolean;
  }>([
    { placed: "ask", chat: FULL_AUTO, prepared: "full_auto", claims: false },
    { placed: "ask", chat: FULL_AUTO, prepared: "ask", claims: true },
    { placed: "full_auto", chat: FULL_AUTO, prepared: "ask", claims: true },
    { placed: "auto", chat: FULL_AUTO, prepared: "auto", claims: true },
    { placed: null, chat: FULL_AUTO, prepared: "full_auto", claims: false },
    { placed: null, chat: FULL_AUTO, prepared: "auto", claims: false },
    { placed: null, chat: FULL_AUTO, prepared: "ask", claims: true },
    { placed: null, chat: FULL_AUTO, prepared: "plan", claims: true },
    // The chat, or the limit, was lowered since the answer was prepared.
    {
      placed: "auto",
      chat: chatCloudRunTarget("ask"),
      prepared: "auto",
      claims: false,
    },
    {
      placed: "full_auto",
      chat: FULL_AUTO,
      limit: "auto",
      prepared: "full_auto",
      claims: false,
    },
    // A computer picked since says nothing of the level on stella.
    { placed: "auto", chat: ON_COMPUTER, prepared: "auto", claims: true },
  ])(
    "a turn placed at $placed in a chat now at $chat.approvals under the limit $limit goes on at $prepared: $claims",
    async ({ chat, claims, limit = "full_auto", placed, prepared }) => {
      const { acceptance, assistantMessageId, threadId } =
        await seedAwaitingTurn();
      await testDb
        .update(chatTurns)
        .set({ placedApprovals: placed })
        .where(eq(chatTurns.id, acceptance.id));
      await testDb
        .update(chatThreads)
        .set(storedChatRunTarget(chat))
        .where(eq(chatThreads.id, threadId));
      await setLimit(limit);
      const execution = unwrap(
        await claimChatTurnForExecution({
          acceptedTurnId: null,
          continuationInteraction: { toolCallId: "ask-1", type: "ask-user" },
          incomingMessageId: assistantMessageId,
          incomingMessageRole: "assistant",
          organizationId: ids.orgA,
          runTarget: chatCloudRunTarget(prepared),
          safeDb,
          threadId,
          userId: ids.userA1,
          workspaceId: ids.wsA1,
        }),
      );
      await setLimit("full_auto");

      expect(execution?.id).toBe(claims ? acceptance.id : undefined);
      expect(
        await testDb.query.chatTurns.findFirst({
          where: { id: { eq: acceptance.id } },
          columns: { placedApprovals: true, status: true },
        }),
      ).toEqual(
        claims
          ? { placedApprovals: prepared, status: "running" }
          : { placedApprovals: placed, status: "awaiting-user" },
      );
    },
  );

  test.each(["accepted", "running"] as const)(
    "a send prepared as if its message had no turn never takes its stored %s turn above that turn's level",
    async (status) => {
      const { threadId, userMessageId } = await seedThread();
      await testDb
        .update(chatThreads)
        .set(storedChatRunTarget(FULL_AUTO))
        .where(eq(chatThreads.id, threadId));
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
                  data: [{ content: "Draft a response", type: "text" }],
                }),
                id: userMessageId,
                role: "user",
                threadId,
                userId: ids.userA1,
                workspaceId: ids.wsA1,
              });
              await insertChatTurnAcceptanceOnTx({ pings, acceptance, tx });
            }),
        ),
      );
      const claim = {
        incomingMessageId: userMessageId,
        incomingMessageRole: "user",
        organizationId: ids.orgA,
        safeDb,
        threadId,
        userId: ids.userA1,
        workspaceId: ids.wsA1,
      } as const;
      if (status === "running") {
        unwrap(
          await claimChatTurnForExecution({
            ...claim,
            acceptedTurnId: acceptance.id,
          }),
        );
        // Its owner is gone: another send may take the turn over.
        await testDb
          .update(chatTurns)
          .set({
            activeStartedAt: sql`now() - interval '2 seconds'`,
            createdAt: sql`now() - interval '2 seconds'`,
            leaseExpiresAt: sql`now() - interval '1 second'`,
          })
          .where(eq(chatTurns.id, acceptance.id));
      }
      await testDb
        .update(chatTurns)
        .set({ placedApprovals: "ask" })
        .where(eq(chatTurns.id, acceptance.id));
      const claimAt = async (approvals: DesktopRunnerApprovalMode) =>
        unwrap(
          await claimChatTurnForExecution({
            ...claim,
            acceptedTurnId: null,
            runTarget: chatCloudRunTarget(approvals),
          }),
        );
      const stored = async () =>
        await testDb.query.chatTurns.findFirst({
          where: { id: { eq: acceptance.id } },
          columns: { executionId: true, placedApprovals: true, status: true },
        });

      const before = await stored();
      expect(before).toMatchObject({ placedApprovals: "ask", status });
      expect(await claimAt("full_auto")).toBeNull();
      expect(await stored()).toEqual(before);
      expect((await claimAt("ask"))?.id).toBe(acceptance.id);
      expect(await stored()).toMatchObject({
        placedApprovals: "ask",
        status: "running",
      });
    },
  );

  test("terminalizes a failed continuation on its owning assistant", async () => {
    const { acceptance, assistantMessageId, threadId } =
      await seedAwaitingTurn();
    const execution = unwrap(
      await claimChatTurnForExecution({
        acceptedTurnId: null,
        runTarget: CHAT_CLOUD_RUN_TARGET,
        continuationInteraction: { toolCallId: "ask-1", type: "ask-user" },
        incomingMessageId: assistantMessageId,
        incomingMessageRole: "assistant",
        organizationId: ids.orgA,
        safeDb,
        threadId,
        userId: ids.userA1,
        workspaceId: ids.wsA1,
      }),
    );
    if (execution === null) {
      throw new Error("Expected the continuation to be claimed");
    }
    const resolvedParts = [
      {
        arguments:
          '{"analysis":"Need jurisdiction","questions":[{"question":"Which court?","reason":"Jurisdiction determines the law."}]}',
        id: "ask-1",
        input: {
          analysis: "Need jurisdiction",
          questions: [
            {
              question: "Which court?",
              reason: "Jurisdiction determines the law.",
            },
          ],
        },
        name: "ask-user",
        output: {
          answers: [{ answer: "Commercial Court", question: "Which court?" }],
        },
        state: "complete",
        type: "tool-call",
        metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "client" },
      },
    ] satisfies ChatPart[];
    const owningAssistantMessage = toPersistableChatMessage({
      id: assistantMessageId,
      metadata: {
        turnOutcome: {
          interaction: { toolCallId: "ask-1", type: "ask-user" },
          type: "awaiting-user",
        },
      },
      parts: resolvedParts,
      role: "assistant",
    });

    unwrap(
      await persistFailedChatTurn({
        unstarted: NO_UNSTARTED_APPROVALS,
        flushSearchRepairs: async () => await Promise.resolve(),
        code: "connector-discovery",
        execution,
        owningAssistantMessage,
        recordAuditEvent: async () => {},
        retryable: true,
        safeDb,
        threadId,
        userId: ids.userA1,
        workspaceId: ids.wsA1,
      }),
    );

    const messages = await testDb.query.chatMessages.findMany({
      where: { threadId: { eq: threadId } },
      columns: {
        content: true,
        createdAt: true,
        id: true,
        role: true,
        revision: true,
      },
    });
    expect(messages).toHaveLength(2);
    const assistant = messages.find(({ id }) => id === assistantMessageId);
    if (assistant === undefined) {
      throw new Error("Expected the owning assistant to remain persisted");
    }
    const reloaded = clientMessageFromPageRow(assistant, new Map());
    expect(reloaded.metadata?.turnOutcome).toEqual({
      error: "unknown",
      type: "failed",
    });
    // v3 persists canonical input rather than the lexical JSON argument
    // string, whose object-key order is not preserved by PostgreSQL JSONB.
    expect(reloaded.parts).toMatchObject([
      {
        id: "ask-1",
        input: {
          analysis: "Need jurisdiction",
          questions: [
            {
              question: "Which court?",
              reason: "Jurisdiction determines the law.",
            },
          ],
        },
        name: "ask-user",
        output: {
          answers: [{ answer: "Commercial Court", question: "Which court?" }],
        },
        state: "complete",
        type: "tool-call",
        metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "client" },
      },
    ]);
    expect(
      await testDb.query.chatTurns.findFirst({
        where: { id: { eq: acceptance.id } },
        columns: { assistantMessageId: true, status: true },
      }),
    ).toEqual({ assistantMessageId, status: "failed" });
  });

  test("a streamed failure before the first chunk keeps the owning assistant", async () => {
    const { acceptance, assistantMessageId, threadId, userMessageId } =
      await seedAwaitingTurn();
    const execution = unwrap(
      await claimChatTurnForExecution({
        acceptedTurnId: null,
        runTarget: CHAT_CLOUD_RUN_TARGET,
        continuationInteraction: { toolCallId: "ask-1", type: "ask-user" },
        incomingMessageId: assistantMessageId,
        incomingMessageRole: "assistant",
        organizationId: ids.orgA,
        safeDb,
        threadId,
        userId: ids.userA1,
        workspaceId: ids.wsA1,
      }),
    );
    if (execution === null) {
      throw new Error("Expected the continuation to be claimed");
    }
    const owningAssistantMessage = toPersistableChatMessage({
      id: assistantMessageId,
      metadata: {
        anonRestorations: {
          pairs: [{ original: "Acme", placeholder: "[ORG_1]" }],
        },
        turnOutcome: {
          interaction: { toolCallId: "ask-1", type: "ask-user" },
          type: "awaiting-user",
        },
        usage: { completionTokens: 5, promptTokens: 10, totalTokens: 15 },
      },
      parts: awaitingAskUserContent.data,
      role: "assistant",
    });

    // The stream's terminal message for a RUN_ERROR before any chunk: the
    // owning id, no parts, and only this run's metadata.
    unwrap(
      await finalizeAssistantTurn({
        flushSearchRepairs: async () => await Promise.resolve(),
        acceptedSendMode: null,
        shown: NOTHING_SHOWN,
        existingIds: new Set([userMessageId, assistantMessageId]),
        execution,
        outcome: { error: "unknown", type: "failed" },
        owningAssistantMessage,
        recordAuditEvent: async () => {},
        responseMessage: toPersistableChatMessage({
          id: assistantMessageId,
          metadata: {
            anonRestorations: {
              pairs: [{ original: "Jane", placeholder: "[PERSON_1]" }],
            },
            turnOutcome: { error: "unknown", type: "failed" },
            usage: { completionTokens: 1, promptTokens: 2, totalTokens: 3 },
          },
          parts: [],
          role: "assistant",
        }),
        safeDb,
        threadId,
        userId: ids.userA1,
        workspaceId: ids.wsA1,
      }),
    );

    const messages = await testDb.query.chatMessages.findMany({
      where: { threadId: { eq: threadId } },
      columns: {
        content: true,
        createdAt: true,
        id: true,
        role: true,
        revision: true,
      },
    });
    expect(messages).toHaveLength(2);
    const assistant = messages.find(({ id }) => id === assistantMessageId);
    if (assistant === undefined) {
      throw new Error("Expected the owning assistant to remain persisted");
    }
    const reloaded = clientMessageFromPageRow(assistant, new Map());
    expect(reloaded.parts).toMatchObject([
      { id: "ask-1", name: "ask-user", type: "tool-call" },
    ]);
    expect(reloaded.metadata).toMatchObject({
      anonRestorations: {
        pairs: [
          { original: "Acme", placeholder: "[ORG_1]" },
          { original: "Jane", placeholder: "[PERSON_1]" },
        ],
      },
      turnOutcome: { error: "unknown", type: "failed" },
      usage: { completionTokens: 6, promptTokens: 12, totalTokens: 18 },
    });
    expect(
      await testDb.query.chatTurns.findFirst({
        where: { id: { eq: acceptance.id } },
        columns: { assistantMessageId: true, status: true },
      }),
    ).toEqual({ assistantMessageId, status: "failed" });
  });

  test("finalizes the assistant message, data scope, and turn atomically", async () => {
    const { assistantMessageId, threadId, userMessageId } = await seedThread();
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
                data: [{ content: "Draft an NDA", type: "text" }],
              }),
              id: userMessageId,
              role: "user",
              threadId,
              userId: ids.userA1,
              workspaceId: ids.wsA1,
            });
            expect(
              await insertChatTurnAcceptanceOnTx({ pings, acceptance, tx }),
            ).toMatchObject({
              type: "accepted",
            });
          }),
      ),
    );
    const execution = unwrap(
      await claimChatTurnForExecution({
        acceptedTurnId: acceptance.id,
        incomingMessageId: userMessageId,
        incomingMessageRole: "user",
        organizationId: ids.orgA,
        safeDb,
        threadId,
        userId: ids.userA1,
        workspaceId: ids.wsA1,
      }),
    );
    if (execution === null) {
      throw new Error("Expected the accepted turn to be claimed");
    }

    const result = await finalizeAssistantTurn({
      flushSearchRepairs: async () => await Promise.resolve(),
      acceptedSendMode: null,
      shown: { ...NOTHING_SHOWN, matters: { newWorkspaceIds: [ids.wsA1] } },
      existingIds: new Set([userMessageId]),
      execution,
      outcome: { type: "completed" },
      recordAuditEvent: async () => {},
      responseMessage: toPersistableChatMessage({
        id: assistantMessageId,
        parts: [{ content: "Here is the NDA.", type: "text" }],
        role: "assistant",
      }),
      safeDb,
      threadId,
      userId: ids.userA1,
      workspaceId: ids.wsA1,
    });

    expect(Result.isOk(result)).toBe(true);
    expect(
      await testDb.query.chatMessages.findFirst({
        where: { id: { eq: assistantMessageId } },
      }),
    ).toMatchObject({ id: assistantMessageId, role: "assistant" });
    expect(
      await testDb.query.chatThreads.findFirst({
        columns: { dataWorkspaceIds: true },
        where: { id: { eq: threadId } },
      }),
    ).toEqual({ dataWorkspaceIds: [ids.wsA1] });
    expect(
      await testDb.query.chatTurns.findFirst({
        where: { id: { eq: execution.id } },
      }),
    ).toMatchObject({
      assistantMessageId,
      executionId: null,
      status: "completed",
    });
  });

  test("rolls back assistant finalization when an atomic write fails", async () => {
    const { assistantMessageId, threadId, userMessageId } = await seedThread();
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
                data: [{ content: "Draft an NDA", type: "text" }],
              }),
              id: userMessageId,
              role: "user",
              threadId,
              userId: ids.userA1,
              workspaceId: ids.wsA1,
            });
            expect(
              await insertChatTurnAcceptanceOnTx({ pings, acceptance, tx }),
            ).toMatchObject({
              type: "accepted",
            });
          }),
      ),
    );
    const execution = unwrap(
      await claimChatTurnForExecution({
        acceptedTurnId: acceptance.id,
        incomingMessageId: userMessageId,
        incomingMessageRole: "user",
        organizationId: ids.orgA,
        safeDb,
        threadId,
        userId: ids.userA1,
        workspaceId: ids.wsA1,
      }),
    );
    if (execution === null) {
      throw new Error("Expected the accepted turn to be claimed");
    }
    let auditCalls = 0;

    const result = await finalizeAssistantTurn({
      flushSearchRepairs: async () => await Promise.resolve(),
      acceptedSendMode: null,
      shown: { ...NOTHING_SHOWN, matters: { newWorkspaceIds: [ids.wsA1] } },
      existingIds: new Set([userMessageId]),
      execution,
      outcome: { type: "completed" },
      recordAuditEvent: async () => {
        auditCalls += 1;
        if (auditCalls === 2) {
          throw new Error("Injected assistant audit failure");
        }
      },
      responseMessage: toPersistableChatMessage({
        id: assistantMessageId,
        parts: [{ content: "Here is the NDA.", type: "text" }],
        role: "assistant",
      }),
      safeDb,
      threadId,
      userId: ids.userA1,
      workspaceId: ids.wsA1,
    });

    expect(Result.isError(result)).toBe(true);
    expect(
      await testDb.query.chatMessages.findFirst({
        where: { id: { eq: assistantMessageId } },
      }),
    ).toBeUndefined();
    expect(
      await testDb.query.chatThreads.findFirst({
        columns: { dataWorkspaceIds: true },
        where: { id: { eq: threadId } },
      }),
    ).toEqual({ dataWorkspaceIds: [] });
    expect(
      await testDb.query.chatTurns.findFirst({
        where: { id: { eq: execution.id } },
      }),
    ).toMatchObject({
      assistantMessageId: null,
      executionId: execution.executionId,
      status: "running",
    });
  });

  test("accepts with the user message and settles once with the assistant message", async () => {
    const { assistantMessageId, threadId, userMessageId } = await seedThread();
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
                data: [{ content: "Draft an NDA", type: "text" }],
              }),
              id: userMessageId,
              role: "user",
              threadId,
              userId: ids.userA1,
              workspaceId: ids.wsA1,
            });
            expect(
              await insertChatTurnAcceptanceOnTx({ pings, acceptance, tx }),
            ).toMatchObject({
              type: "accepted",
            });
          }),
      ),
    );

    const execution = unwrap(
      await claimChatTurnForExecution({
        acceptedTurnId: acceptance.id,
        incomingMessageId: userMessageId,
        incomingMessageRole: "user",
        organizationId: ids.orgA,
        safeDb,
        threadId,
        userId: ids.userA1,
        workspaceId: ids.wsA1,
      }),
    );
    expect(execution).not.toBeNull();
    if (execution === null) {
      throw new Error("Expected the accepted turn to be claimed");
    }

    const settled = unwrap(
      await withChatRunPings(
        async (pings) =>
          await safeDb(async (tx) => {
            await tx.insert(chatMessages).values({
              content: toPersistedChatMessageContentV3({
                data: [{ content: "NDA", type: "text" }],
              }),
              id: assistantMessageId,
              role: "assistant",
              threadId,
              userId: ids.userA1,
              workspaceId: ids.wsA1,
            });
            return await settleChatTurnOnTx({
              pings,
              assistantMessageId,
              execution,
              outcome: { type: "completed" },
              tx,
            });
          }),
      ),
    );
    expect(settled).toBe("settled");

    const duplicateSettlement = unwrap(
      await withChatRunPings(
        async (pings) =>
          await safeDb(
            async (tx) =>
              await settleChatTurnOnTx({
                pings,
                assistantMessageId,
                execution,
                outcome: { type: "completed" },
                tx,
              }),
          ),
      ),
    );
    expect(duplicateSettlement).toBe("not-owned");

    const turn = await testDb.query.chatTurns.findFirst({
      where: { id: { eq: acceptance.id } },
    });
    expect(turn).toMatchObject({
      assistantMessageId,
      executionId: null,
      status: "completed",
      userMessageId,
    });

    const replay = unwrap(
      await claimChatTurnForExecution({
        acceptedTurnId: null,
        runTarget: CHAT_CLOUD_RUN_TARGET,
        incomingMessageId: userMessageId,
        incomingMessageRole: "user",
        organizationId: ids.orgA,
        safeDb,
        threadId,
        userId: ids.userA1,
        workspaceId: ids.wsA1,
      }),
    );
    expect(replay).toBeNull();
    expect(
      await testDb.query.chatTurns.findMany({
        where: { userMessageId: { eq: userMessageId } },
      }),
    ).toHaveLength(1);

    const regeneration = createChatTurnAcceptance({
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
            expect(
              await insertChatTurnAcceptanceOnTx({
                pings,
                acceptance: regeneration,
                tx,
              }),
            ).toMatchObject({ type: "accepted" });
          }),
      ),
    );
    const regeneratedExecution = unwrap(
      await claimChatTurnForExecution({
        acceptedTurnId: regeneration.id,
        incomingMessageId: userMessageId,
        incomingMessageRole: "user",
        organizationId: ids.orgA,
        safeDb,
        threadId,
        userId: ids.userA1,
        workspaceId: ids.wsA1,
      }),
    );
    expect(regeneratedExecution?.id).toBe(regeneration.id);
    expect(
      await testDb.query.chatTurns.findMany({
        where: { userMessageId: { eq: userMessageId } },
      }),
    ).toHaveLength(2);
  });

  test("adopts a persisted pre-migration user message into the durable lifecycle", async () => {
    const { threadId, userMessageId } = await seedThread();
    await testDb.insert(chatMessages).values({
      content: toPersistedChatMessageContentV3({
        data: [{ content: "Draft an NDA", type: "text" }],
      }),
      id: userMessageId,
      role: "user",
      threadId,
      userId: ids.userA1,
      workspaceId: ids.wsA1,
    });

    const execution = unwrap(
      await claimChatTurnForExecution({
        acceptedTurnId: null,
        runTarget: CHAT_CLOUD_RUN_TARGET,
        incomingMessageId: userMessageId,
        incomingMessageRole: "user",
        organizationId: ids.orgA,
        safeDb,
        threadId,
        userId: ids.userA1,
        workspaceId: ids.wsA1,
      }),
    );
    expect(execution).not.toBeNull();

    const turn = await testDb.query.chatTurns.findFirst({
      where: { userMessageId: { eq: userMessageId } },
    });
    expect(turn).toMatchObject({
      executionId: execution?.executionId,
      status: "running",
      userMessageId,
    });
  });

  test("resumes the same durable turn after an ask-user answer", async () => {
    const { assistantMessageId, threadId, userMessageId } = await seedThread();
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
                data: [{ content: "Draft a power of attorney", type: "text" }],
              }),
              id: userMessageId,
              role: "user",
              threadId,
              userId: ids.userA1,
              workspaceId: ids.wsA1,
            });
            expect(
              await insertChatTurnAcceptanceOnTx({ pings, acceptance, tx }),
            ).toMatchObject({
              type: "accepted",
            });
          }),
      ),
    );
    const initialExecution = unwrap(
      await claimChatTurnForExecution({
        acceptedTurnId: acceptance.id,
        incomingMessageId: userMessageId,
        incomingMessageRole: "user",
        organizationId: ids.orgA,
        safeDb,
        threadId,
        userId: ids.userA1,
        workspaceId: ids.wsA1,
      }),
    );
    if (initialExecution === null) {
      throw new Error("Expected the accepted turn to be claimed");
    }

    unwrap(
      await withChatRunPings(
        async (pings) =>
          await safeDb(async (tx) => {
            await tx.insert(chatMessages).values({
              content: toPersistedChatMessageContentV3(awaitingAskUserContent),
              id: assistantMessageId,
              role: "assistant",
              threadId,
              userId: ids.userA1,
              workspaceId: ids.wsA1,
            });
            return await settleChatTurnOnTx({
              pings,
              assistantMessageId,
              execution: initialExecution,
              outcome: {
                interaction: { toolCallId: "ask-1", type: "ask-user" },
                type: "awaiting-user",
              },
              tx,
            });
          }),
      ),
    );

    const resumedExecution = unwrap(
      await claimChatTurnForExecution({
        acceptedTurnId: null,
        runTarget: CHAT_CLOUD_RUN_TARGET,
        continuationInteraction: { toolCallId: "ask-1", type: "ask-user" },
        incomingMessageId: assistantMessageId,
        incomingMessageRole: "assistant",
        organizationId: ids.orgA,
        safeDb,
        threadId,
        userId: ids.userA1,
        workspaceId: ids.wsA1,
      }),
    );
    expect(resumedExecution).not.toBeNull();
    expect(resumedExecution?.id).toBe(acceptance.id);

    const turn = await testDb.query.chatTurns.findFirst({
      where: { id: { eq: acceptance.id } },
    });
    expect(turn).toMatchObject({
      assistantMessageId: null,
      interactionToolCallId: null,
      interactionType: null,
      status: "running",
    });
  });

  test("keeps an awaited interaction durable when a continuation names another tool", async () => {
    const { assistantMessageId, threadId, userMessageId } = await seedThread();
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
            await tx.insert(chatMessages).values([
              {
                content: toPersistedChatMessageContentV3({
                  data: [{ content: "Draft a response", type: "text" }],
                }),
                id: userMessageId,
                role: "user",
                threadId,
                userId: ids.userA1,
                workspaceId: ids.wsA1,
              },
              {
                content: toPersistedChatMessageContentV3({
                  data: [{ content: "Which court?", type: "text" }],
                }),
                id: assistantMessageId,
                role: "assistant",
                threadId,
                userId: ids.userA1,
                workspaceId: ids.wsA1,
              },
            ]);
            expect(
              await insertChatTurnAcceptanceOnTx({ pings, acceptance, tx }),
            ).toMatchObject({
              type: "accepted",
            });
          }),
      ),
    );
    const execution = unwrap(
      await claimChatTurnForExecution({
        acceptedTurnId: acceptance.id,
        incomingMessageId: userMessageId,
        incomingMessageRole: "user",
        organizationId: ids.orgA,
        safeDb,
        threadId,
        userId: ids.userA1,
        workspaceId: ids.wsA1,
      }),
    );
    if (execution === null) {
      throw new Error("Expected the accepted turn to be claimed");
    }
    unwrap(
      await withChatRunPings(
        async (pings) =>
          await safeDb(
            async (tx) =>
              await settleChatTurnOnTx({
                pings,
                assistantMessageId,
                execution,
                outcome: {
                  interaction: { toolCallId: "ask-1", type: "ask-user" },
                  type: "awaiting-user",
                },
                tx,
              }),
          ),
      ),
    );

    const continuation = unwrap(
      await claimChatTurnForExecution({
        acceptedTurnId: null,
        runTarget: CHAT_CLOUD_RUN_TARGET,
        continuationInteraction: {
          toolCallId: "forged-approval",
          type: "approval",
        },
        incomingMessageId: assistantMessageId,
        incomingMessageRole: "assistant",
        organizationId: ids.orgA,
        safeDb,
        threadId,
        userId: ids.userA1,
        workspaceId: ids.wsA1,
      }),
    );
    expect(continuation).toBeNull();
    expect(
      await testDb.query.chatTurns.findFirst({
        where: { id: { eq: acceptance.id } },
        columns: {
          interactionToolCallId: true,
          interactionType: true,
          status: true,
        },
      }),
    ).toEqual({
      interactionToolCallId: "ask-1",
      interactionType: "ask-user",
      status: "awaiting-user",
    });
  });

  test("resumes from every pending approval in one assistant response", async () => {
    const { assistantMessageId, threadId, userMessageId } = await seedThread();
    const acceptance = createChatTurnAcceptance({
      source: { type: "member" },
      organizationId: ids.orgA,
      threadId,
      userId: ids.userA1,
      userMessageId,
      workspaceId: ids.wsA1,
    });
    const pendingApprovals = toPersistedChatMessageContentV3({
      data: [
        {
          arguments: '{"name":"First","source":"@title First"}',
          id: "approval-first",
          input: { name: "First", source: "@title First" },
          metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "client" },
          name: "create-document",
          state: "approval-requested",
          type: "tool-call",
        },
        {
          arguments: '{"name":"Second","source":"@title Second"}',
          id: "approval-second",
          input: { name: "Second", source: "@title Second" },
          metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "client" },
          name: "create-document",
          state: "approval-requested",
          type: "tool-call",
        },
        {
          arguments:
            '{"analysis":"Need jurisdiction","questions":[{"question":"Which court?","reason":"Jurisdiction determines the law."}]}',
          id: "ask-1",
          input: {
            analysis: "Need jurisdiction",
            questions: [
              {
                question: "Which court?",
                reason: "Jurisdiction determines the law.",
              },
            ],
          },
          metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "client" },
          name: "ask-user",
          state: "input-complete",
          type: "tool-call",
        },
      ] satisfies ChatPart[],
    });

    unwrap(
      await withChatRunPings(
        async (pings) =>
          await safeDb(async (tx) => {
            await tx.insert(chatMessages).values([
              {
                content: toPersistedChatMessageContentV3({
                  data: [{ content: "Create both documents", type: "text" }],
                }),
                id: userMessageId,
                role: "user",
                threadId,
                userId: ids.userA1,
                workspaceId: ids.wsA1,
              },
              {
                content: pendingApprovals,
                id: assistantMessageId,
                role: "assistant",
                threadId,
                userId: ids.userA1,
                workspaceId: ids.wsA1,
              },
            ]);
            expect(
              await insertChatTurnAcceptanceOnTx({ pings, acceptance, tx }),
            ).toMatchObject({
              type: "accepted",
            });
          }),
      ),
    );
    const initialExecution = unwrap(
      await claimChatTurnForExecution({
        acceptedTurnId: acceptance.id,
        incomingMessageId: userMessageId,
        incomingMessageRole: "user",
        organizationId: ids.orgA,
        safeDb,
        threadId,
        userId: ids.userA1,
        workspaceId: ids.wsA1,
      }),
    );
    if (initialExecution === null) {
      throw new Error("Expected the accepted turn to be claimed");
    }
    unwrap(
      await withChatRunPings(
        async (pings) =>
          await safeDb(
            async (tx) =>
              await settleChatTurnOnTx({
                pings,
                assistantMessageId,
                execution: initialExecution,
                outcome: {
                  interaction: {
                    toolCallId: "approval-first",
                    type: "approval",
                  },
                  type: "awaiting-user",
                },
                tx,
              }),
          ),
      ),
    );

    const continuation = unwrap(
      await claimChatTurnForExecution({
        acceptedTurnId: null,
        runTarget: CHAT_CLOUD_RUN_TARGET,
        continuationInteraction: { toolCallId: "ask-1", type: "ask-user" },
        incomingMessageId: assistantMessageId,
        incomingMessageRole: "assistant",
        organizationId: ids.orgA,
        safeDb,
        threadId,
        userId: ids.userA1,
        workspaceId: ids.wsA1,
      }),
    );

    expect(continuation?.id).toBe(acceptance.id);
  });

  test("rejects a competing send before its user message can be persisted", async () => {
    const { threadId, userMessageId } = await seedThread();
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
                data: [{ content: "First request", type: "text" }],
              }),
              id: userMessageId,
              role: "user",
              threadId,
              userId: ids.userA1,
              workspaceId: ids.wsA1,
            });
            expect(
              await insertChatTurnAcceptanceOnTx({ pings, acceptance, tx }),
            ).toMatchObject({
              type: "accepted",
            });
          }),
      ),
    );
    const execution = unwrap(
      await claimChatTurnForExecution({
        acceptedTurnId: acceptance.id,
        incomingMessageId: userMessageId,
        incomingMessageRole: "user",
        organizationId: ids.orgA,
        safeDb,
        threadId,
        userId: ids.userA1,
        workspaceId: ids.wsA1,
      }),
    );
    expect(execution).not.toBeNull();

    const candidateId = toSafeId<"chatMessage">(Bun.randomUUIDv7());
    const canAccept = unwrap(
      await withChatRunPings(
        async (pings) =>
          await safeDb(async (tx) => {
            const reserved = await reserveChatTurnOnTx({
              pings,
              threadId,
              tx,
            });
            if (reserved === "reserved") {
              await tx.insert(chatMessages).values({
                content: toPersistedChatMessageContentV3({
                  data: [{ content: "Competing request", type: "text" }],
                }),
                id: candidateId,
                role: "user",
                threadId,
                userId: ids.userA1,
                workspaceId: ids.wsA1,
              });
            }
            return reserved;
          }),
      ),
    );
    expect(canAccept).toBe("turn-running");
    expect(
      await testDb.query.chatMessages.findFirst({
        where: { id: { eq: candidateId } },
        columns: { id: true },
      }),
    ).toBeUndefined();
  });

  test("reclaims an expired execution before accepting its replacement", async () => {
    const { threadId, userMessageId } = await seedThread();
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
                data: [{ content: "First request", type: "text" }],
              }),
              id: userMessageId,
              role: "user",
              threadId,
              userId: ids.userA1,
              workspaceId: ids.wsA1,
            });
            expect(
              await insertChatTurnAcceptanceOnTx({ pings, acceptance, tx }),
            ).toMatchObject({
              type: "accepted",
            });
          }),
      ),
    );
    const execution = unwrap(
      await claimChatTurnForExecution({
        acceptedTurnId: acceptance.id,
        incomingMessageId: userMessageId,
        incomingMessageRole: "user",
        organizationId: ids.orgA,
        safeDb,
        threadId,
        userId: ids.userA1,
        workspaceId: ids.wsA1,
      }),
    );
    if (execution === null) {
      throw new Error("Expected the accepted turn to be claimed");
    }

    const expiredAt = new Date(Date.now() - 1000);
    await testDb
      .update(chatTurns)
      .set({
        activeDurationMs: 2000,
        activeStartedAt: new Date(expiredAt.getTime() - 1000),
        createdAt: new Date(expiredAt.getTime() - 1000),
        leaseExpiresAt: expiredAt,
      })
      .where(eq(chatTurns.id, execution.id));

    const replacementMessageId = toSafeId<"chatMessage">(Bun.randomUUIDv7());
    const replacement = createChatTurnAcceptance({
      source: { type: "member" },
      organizationId: ids.orgA,
      threadId,
      userId: ids.userA1,
      userMessageId: replacementMessageId,
      workspaceId: ids.wsA1,
    });
    unwrap(
      await withChatRunPings(
        async (pings) =>
          await safeDb(async (tx) => {
            await tx.insert(chatMessages).values({
              content: toPersistedChatMessageContentV3({
                data: [{ content: "Replacement request", type: "text" }],
              }),
              id: replacementMessageId,
              role: "user",
              threadId,
              userId: ids.userA1,
              workspaceId: ids.wsA1,
            });
            expect(
              await insertChatTurnAcceptanceOnTx({
                pings,
                acceptance: replacement,
                tx,
              }),
            ).toMatchObject({ type: "accepted" });
          }),
      ),
    );

    const turns = await testDb.query.chatTurns.findMany({
      where: { threadId: { eq: threadId } },
      columns: {
        activeDurationMs: true,
        activeStartedAt: true,
        executionId: true,
        id: true,
        interruptionReason: true,
        leaseExpiresAt: true,
        settledAt: true,
        status: true,
      },
    });
    expect(turns).toEqual(
      expect.arrayContaining([
        {
          activeDurationMs: null,
          activeStartedAt: null,
          executionId: null,
          id: acceptance.id,
          interruptionReason: "owner-lost",
          leaseExpiresAt: null,
          settledAt: expect.any(Date),
          status: "interrupted",
        },
        {
          activeDurationMs: 0,
          activeStartedAt: expect.any(Date),
          executionId: null,
          id: replacement.id,
          interruptionReason: null,
          leaseExpiresAt: expect.any(Date),
          settledAt: null,
          status: "accepted",
        },
      ]),
    );
    expect(
      unwrap(await renewChatTurnExecutionLease({ execution, safeDb })),
    ).toBe("lost");
  });

  test("serializes an awaiting continuation with a competing user send", async () => {
    const { assistantMessageId, threadId } = await seedAwaitingTurn();
    const replacementMessageId = toSafeId<"chatMessage">(Bun.randomUUIDv7());
    const replacementAcceptance = createChatTurnAcceptance({
      source: { type: "member" },
      organizationId: ids.orgA,
      threadId,
      userId: ids.userA1,
      userMessageId: replacementMessageId,
      workspaceId: ids.wsA1,
    });

    const [continuationResult, replacementResult] = await Promise.all([
      claimChatTurnForExecution({
        acceptedTurnId: null,
        runTarget: CHAT_CLOUD_RUN_TARGET,
        continuationInteraction: { toolCallId: "ask-1", type: "ask-user" },
        incomingMessageId: assistantMessageId,
        incomingMessageRole: "assistant",
        organizationId: ids.orgA,
        safeDb,
        threadId,
        userId: ids.userA1,
        workspaceId: ids.wsA1,
      }),
      withChatRunPings(
        async (pings) =>
          await safeDb(async (tx) => {
            if (
              (await reserveChatTurnOnTx({ pings, threadId, tx })) !==
              "reserved"
            ) {
              return false;
            }
            await tx.insert(chatMessages).values({
              content: toPersistedChatMessageContentV3({
                data: [{ content: "A competing request", type: "text" }],
              }),
              id: replacementMessageId,
              role: "user",
              threadId,
              userId: ids.userA1,
              workspaceId: ids.wsA1,
            });
            expect(
              await insertChatTurnAcceptanceOnTx({
                pings,
                acceptance: replacementAcceptance,
                tx,
              }),
            ).toMatchObject({ type: "accepted" });
            return true;
          }),
      ),
    ]);
    const continuation = unwrap(continuationResult);
    const replacementAccepted = unwrap(replacementResult);

    // The two paths share the thread-row lock: exactly one owns the next
    // execution. The losing continuation is a recoverable 409 at the handler.
    expect(continuation === null).toBe(replacementAccepted);
    expect(
      await testDb.query.chatMessages.findFirst({
        where: { id: { eq: replacementMessageId } },
        columns: { id: true },
      }),
    ).toEqual(replacementAccepted ? { id: replacementMessageId } : undefined);
  });

  test("terminalizes a superseded interaction before its replacement reloads", async () => {
    const { acceptance, assistantMessageId, threadId } =
      await seedAwaitingTurn();
    await testDb
      .update(chatMessages)
      .set({
        content: toPersistedChatMessageContentV3(
          awaitingApprovalAndAskUserContent,
        ),
      })
      .where(eq(chatMessages.id, assistantMessageId));
    const replacementMessageId = toSafeId<"chatMessage">(Bun.randomUUIDv7());
    const replacement = createChatTurnAcceptance({
      source: { type: "member" },
      organizationId: ids.orgA,
      threadId,
      userId: ids.userA1,
      userMessageId: replacementMessageId,
      workspaceId: ids.wsA1,
    });

    unwrap(
      await withChatRunPings(
        async (pings) =>
          await safeDb(async (tx) => {
            await tx.insert(chatMessages).values({
              content: toPersistedChatMessageContentV3({
                data: [{ content: "A newer request", type: "text" }],
              }),
              id: replacementMessageId,
              role: "user",
              threadId,
              userId: ids.userA1,
              workspaceId: ids.wsA1,
            });
            expect(
              await insertChatTurnAcceptanceOnTx({
                pings,
                acceptance: replacement,
                tx,
              }),
            ).toMatchObject({ type: "accepted" });
          }),
      ),
    );

    const staleAssistant = await testDb.query.chatMessages.findFirst({
      where: { id: { eq: assistantMessageId } },
      columns: {
        content: true,
        createdAt: true,
        id: true,
        role: true,
        revision: true,
      },
    });
    if (staleAssistant === undefined) {
      throw new Error("Expected the superseded assistant message to persist");
    }
    const reloadedAssistant = clientMessageFromPageRow(
      staleAssistant,
      new Map(),
    );
    expect(reloadedAssistant.metadata?.turnOutcome).toEqual({
      reason: "superseded",
      type: "cancelled",
    });
    expect(memberWaitsOf(reloadedAssistant)).toEqual([]);
    expect(
      reloadedAssistant.parts.flatMap((part) =>
        part.type === "tool-call"
          ? [
              {
                approval: Reflect.get(part, "approval"),
                input: Reflect.get(part, "input"),
                state: part.state,
              },
            ]
          : [],
      ),
    ).toEqual([
      {
        approval: {
          approved: false,
          id: engineApprovalId("approval-1"),
          needsApproval: true,
        },
        input: { query: "Draft" },
        // Declined, as the engine stores a call the user declined.
        state: "error",
      },
      { approval: undefined, input: undefined, state: "error" },
    ]);

    const staleContinuation = unwrap(
      await claimChatTurnForExecution({
        acceptedTurnId: null,
        runTarget: CHAT_CLOUD_RUN_TARGET,
        continuationInteraction: { toolCallId: "ask-1", type: "ask-user" },
        incomingMessageId: assistantMessageId,
        incomingMessageRole: "assistant",
        organizationId: ids.orgA,
        safeDb,
        threadId,
        userId: ids.userA1,
        workspaceId: ids.wsA1,
      }),
    );
    expect(staleContinuation).toBeNull();
    expect(
      await testDb.query.chatTurns.findFirst({
        where: { id: { eq: acceptance.id } },
        columns: { cancellationReason: true, status: true },
      }),
    ).toEqual({ cancellationReason: "superseded", status: "cancelled" });
  });

  test("a duplicate awaiting-user claim cannot mutate replay history", async () => {
    const { assistantMessageId, threadId, userMessageId } = await seedThread();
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
                data: [{ content: "Draft a response", type: "text" }],
              }),
              id: userMessageId,
              role: "user",
              threadId,
              userId: ids.userA1,
              workspaceId: ids.wsA1,
            });
            expect(
              await insertChatTurnAcceptanceOnTx({ pings, acceptance, tx }),
            ).toMatchObject({
              type: "accepted",
            });
          }),
      ),
    );
    const initialExecution = unwrap(
      await claimChatTurnForExecution({
        acceptedTurnId: acceptance.id,
        incomingMessageId: userMessageId,
        incomingMessageRole: "user",
        organizationId: ids.orgA,
        safeDb,
        threadId,
        userId: ids.userA1,
        workspaceId: ids.wsA1,
      }),
    );
    if (initialExecution === null) {
      throw new Error("Expected the accepted turn to be claimed");
    }
    unwrap(
      await withChatRunPings(
        async (pings) =>
          await safeDb(async (tx) => {
            await tx.insert(chatMessages).values({
              content: toPersistedChatMessageContentV3(awaitingAskUserContent),
              id: assistantMessageId,
              role: "assistant",
              threadId,
              userId: ids.userA1,
              workspaceId: ids.wsA1,
            });
            return await settleChatTurnOnTx({
              pings,
              assistantMessageId,
              execution: initialExecution,
              outcome: {
                interaction: { toolCallId: "ask-1", type: "ask-user" },
                type: "awaiting-user",
              },
              tx,
            });
          }),
      ),
    );

    const claim = {
      acceptedTurnId: null,
      runTarget: CHAT_CLOUD_RUN_TARGET,
      continuationInteraction: { toolCallId: "ask-1", type: "ask-user" },
      incomingMessageId: assistantMessageId,
      incomingMessageRole: "assistant" as const,
      organizationId: ids.orgA,
      threadId,
      userId: ids.userA1,
      workspaceId: ids.wsA1,
    } as const satisfies ChatTurnExecutionClaim;
    const winner = unwrap(
      await withClaimedChatTurnExecution({
        claim,
        safeDb,
        mutate: async ({ tx }) => {
          await tx
            .update(chatMessages)
            .set({
              content: toPersistedChatMessageContentV3({
                data: [{ content: "Winner response", type: "text" }],
              }),
            })
            .where(inArray(chatMessages.id, [assistantMessageId]));
          return Result.ok();
        },
      }),
    );
    expect(winner).not.toBeNull();

    let duplicateMutationRan = false;
    const duplicate = unwrap(
      await withClaimedChatTurnExecution({
        claim,
        safeDb,
        mutate: async ({ tx }) => {
          duplicateMutationRan = true;
          await tx
            .update(chatMessages)
            .set({
              content: toPersistedChatMessageContentV3({
                data: [{ content: "Duplicate response", type: "text" }],
              }),
            })
            .where(inArray(chatMessages.id, [assistantMessageId]));
          return Result.ok();
        },
      }),
    );
    expect(duplicate).toBeNull();
    expect(duplicateMutationRan).toBe(false);

    const message = await testDb.query.chatMessages.findFirst({
      where: { id: { eq: assistantMessageId } },
      columns: { content: true },
    });
    expect(message?.content).toEqual(
      toPersistedChatMessageContentV3({
        data: [{ content: "Winner response", type: "text" }],
      }),
    );
  });

  test("a refused write on the claim's transaction answers its 409 and rolls back", async () => {
    const { assistantMessageId, threadId } = await seedAwaitingTurn();
    const storedContent = async () =>
      (
        await testDb.query.chatMessages.findFirst({
          where: { id: { eq: assistantMessageId } },
          columns: { content: true },
        })
      )?.content;
    const before = await storedContent();

    // The claimed turn runs on the claim's own transaction, so a second
    // acceptance on the thread cannot be reserved there.
    const replay = await persistClaimedReplayMessage({
      answeredInterrupts: { interruptIds: ["ask-1"] },
      claim: {
        acceptedTurnId: null,
        runTarget: CHAT_CLOUD_RUN_TARGET,
        continuationInteraction: { toolCallId: "ask-1", type: "ask-user" },
        incomingMessageId: assistantMessageId,
        incomingMessageRole: "assistant",
        organizationId: ids.orgA,
        threadId,
        userId: ids.userA1,
        workspaceId: ids.wsA1,
      },
      flushSearchRepairs: async () => await Promise.resolve(),
      persistencePlan: {
        message: toPersistableChatMessage({
          id: assistantMessageId,
          parts: [{ content: "Refused answer", type: "text" }],
          role: "assistant",
        }),
        messageId: assistantMessageId,
        type: "update",
      },
      recordAuditEvent: async () => {},
      safeDb,
      threadId,
      threadSettings: {
        adoption: null,
        matters: { type: "created" },
        runTarget: { requested: undefined, resumed: false },
      },
      turnAcceptance: createChatTurnAcceptance({
        source: { type: "member" },
        organizationId: ids.orgA,
        threadId,
        userId: ids.userA1,
        userMessageId: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
        workspaceId: ids.wsA1,
      }),
      userId: ids.userA1,
      workspaceId: ids.wsA1,
    });

    expect(replay.isErr() && replay.error).toMatchObject({
      _tag: "HandlerError",
      status: 409,
    });
    expect(await storedContent()).toEqual(before);
  });

  test("renews a claimed execution by the run's heartbeat lease", async () => {
    const { threadId, userMessageId } = await seedThread();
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
                data: [{ content: "Draft an NDA", type: "text" }],
              }),
              id: userMessageId,
              role: "user",
              threadId,
              userId: ids.userA1,
              workspaceId: ids.wsA1,
            });
            expect(
              await insertChatTurnAcceptanceOnTx({ pings, acceptance, tx }),
            ).toMatchObject({
              type: "accepted",
            });
          }),
      ),
    );
    const execution = unwrap(
      await claimChatTurnForExecution({
        acceptedTurnId: acceptance.id,
        incomingMessageId: userMessageId,
        incomingMessageRole: "user",
        organizationId: ids.orgA,
        safeDb,
        threadId,
        userId: ids.userA1,
        workspaceId: ids.wsA1,
      }),
    );
    if (execution === null) {
      throw new Error("Expected the accepted turn to be claimed");
    }

    const beforeRenewal = Date.now();
    expect(
      unwrap(await renewChatTurnExecutionLease({ execution, safeDb })),
    ).toBe("owned");

    const turn = await testDb.query.chatTurns.findFirst({
      where: { id: { eq: execution.id } },
      columns: { leaseExpiresAt: true },
    });
    const leaseExpiresAt = turn?.leaseExpiresAt?.getTime() ?? 0;
    expect(leaseExpiresAt).toBeGreaterThanOrEqual(
      beforeRenewal + CHAT_TURN_RUN_LEASE_MS,
    );
    // A heartbeat lease, not the claim's: an owner that stops renewing is
    // found well before the provider timeout.
    expect(leaseExpiresAt).toBeLessThan(
      beforeRenewal + CHAT_METERED_PROVIDER_TIMEOUT_MS,
    );
  });

  test("terminalizes a claimed turn when work fails before streaming", async () => {
    const { threadId, userMessageId } = await seedThread();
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
                data: [{ content: "Draft an NDA", type: "text" }],
              }),
              id: userMessageId,
              role: "user",
              threadId,
              userId: ids.userA1,
              workspaceId: ids.wsA1,
            });
            expect(
              await insertChatTurnAcceptanceOnTx({ pings, acceptance, tx }),
            ).toMatchObject({
              type: "accepted",
            });
          }),
      ),
    );
    const execution = unwrap(
      await claimChatTurnForExecution({
        acceptedTurnId: acceptance.id,
        incomingMessageId: userMessageId,
        incomingMessageRole: "user",
        organizationId: ids.orgA,
        safeDb,
        threadId,
        userId: ids.userA1,
        workspaceId: ids.wsA1,
      }),
    );
    if (execution === null) {
      throw new Error("Expected the accepted turn to be claimed");
    }

    const failedAssistantMessageId = toSafeId<"chatMessage">(
      Bun.randomUUIDv7(),
    );
    unwrap(
      await withChatRunPings(
        async (pings) =>
          await safeDb(async (tx) => {
            await tx.insert(chatMessages).values({
              content: toPersistedChatMessageContentV3({
                data: [],
                metadata: { turnOutcome: { error: "unknown", type: "failed" } },
              }),
              id: failedAssistantMessageId,
              role: "assistant",
              threadId,
              userId: ids.userA1,
              workspaceId: ids.wsA1,
            });
            return await settleChatTurnOnTx({
              pings,
              assistantMessageId: failedAssistantMessageId,
              execution,
              failureCode: "unsupported-input",
              failureRetryable: false,
              outcome: { error: "unknown", type: "failed" },
              tx,
            });
          }),
      ),
    );
    const turn = await testDb.query.chatTurns.findFirst({
      where: { id: { eq: execution.id } },
    });
    expect(turn).toMatchObject({
      assistantMessageId: failedAssistantMessageId,
      executionId: null,
      failureCode: "unsupported-input",
      failureRetryable: false,
      leaseExpiresAt: null,
      status: "failed",
    });
    const failedAssistant = await testDb.query.chatMessages.findFirst({
      where: { id: { eq: failedAssistantMessageId } },
      columns: {
        content: true,
        createdAt: true,
        id: true,
        role: true,
        revision: true,
      },
    });
    if (failedAssistant === undefined) {
      throw new Error("Expected the failed assistant message to persist");
    }
    expect(
      clientMessageFromPageRow(failedAssistant, new Map()).metadata
        ?.turnOutcome,
    ).toEqual({
      error: "unknown",
      type: "failed",
    });
  });

  test("settles through the database clock when the worker clock is behind", async () => {
    const { threadId, userMessageId } = await seedThread();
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
                data: [{ content: "Draft an NDA", type: "text" }],
              }),
              id: userMessageId,
              role: "user",
              threadId,
              userId: ids.userA1,
              workspaceId: ids.wsA1,
            });
            expect(
              await insertChatTurnAcceptanceOnTx({ pings, acceptance, tx }),
            ).toMatchObject({
              type: "accepted",
            });
          }),
      ),
    );
    const execution = unwrap(
      await claimChatTurnForExecution({
        acceptedTurnId: acceptance.id,
        incomingMessageId: userMessageId,
        incomingMessageRole: "user",
        organizationId: ids.orgA,
        safeDb,
        threadId,
        userId: ids.userA1,
        workspaceId: ids.wsA1,
      }),
    );
    if (execution === null) {
      throw new Error("Expected the accepted turn to be claimed");
    }

    const originalDate = globalThis.Date;
    const workerClockEpoch = new originalDate("2000-01-01T00:00:00.000Z");
    class WorkerClockBehindDatabase extends originalDate {
      constructor(value?: string | number | Date) {
        super(value ?? workerClockEpoch);
      }

      // Keep the embedded database's monotonic clock real while making an
      // API-side `new Date()` visibly stale.
      static override now = () => originalDate.now();
    }
    Object.defineProperty(globalThis, "Date", {
      configurable: true,
      value: WorkerClockBehindDatabase,
    });
    try {
      const failedAssistantMessageId = toSafeId<"chatMessage">(
        Bun.randomUUIDv7(),
      );
      unwrap(
        await withChatRunPings(
          async (pings) =>
            await safeDb(async (tx) => {
              await tx.insert(chatMessages).values({
                content: toPersistedChatMessageContentV3({
                  data: [],
                  metadata: {
                    turnOutcome: { error: "unknown", type: "failed" },
                  },
                }),
                id: failedAssistantMessageId,
                role: "assistant",
                threadId,
                userId: ids.userA1,
                workspaceId: ids.wsA1,
              });
              return await settleChatTurnOnTx({
                pings,
                assistantMessageId: failedAssistantMessageId,
                execution,
                failureCode: "unsupported-input",
                failureRetryable: false,
                outcome: { error: "unknown", type: "failed" },
                tx,
              });
            }),
        ),
      );
    } finally {
      Object.defineProperty(globalThis, "Date", {
        configurable: true,
        value: originalDate,
      });
    }

    const turn = await testDb.query.chatTurns.findFirst({
      where: { id: { eq: execution.id } },
      columns: { settledAt: true, status: true },
    });
    expect(turn).toMatchObject({ status: "failed" });
    expect(turn?.settledAt).not.toBeNull();
  });
});

describe("settling a continuation reports a stored message that breaks the rules", () => {
  const approvedCall = {
    approval: {
      approved: true,
      id: engineApprovalId("continued-call"),
      needsApproval: true,
    },
    arguments: '{"name":"NDA"}',
    id: "continued-call",
    input: { name: "NDA" },
    name: "mcp__external__delete",
    state: "approval-responded",
    type: "tool-call",
    metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "server" },
  } satisfies ChatPart;
  const completedCall = {
    ...approvedCall,
    output: { deleted: "NDA" },
    state: "complete",
  } satisfies ChatPart;
  const followUp = { content: "Deleted.", type: "text" } satisfies ChatPart;

  const settleContinuation = async ({
    continued,
    run,
  }: {
    continued: ChatPart[];
    run: ChatPart[];
  }) => {
    const { assistantMessageId, threadId, userMessageId } = await seedThread();
    const continuedMessage = toPersistableChatMessage({
      id: assistantMessageId,
      parts: continued,
      role: "assistant",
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
            await tx.insert(chatMessages).values([
              {
                content: toPersistedChatMessageContentV3({
                  data: [{ content: "Delete the NDA", type: "text" }],
                }),
                id: userMessageId,
                role: "user",
                threadId,
                userId: ids.userA1,
                workspaceId: ids.wsA1,
              },
              {
                content: toPersistedChatMessageContentV3({ data: continued }),
                id: assistantMessageId,
                role: "assistant",
                threadId,
                userId: ids.userA1,
                workspaceId: ids.wsA1,
              },
            ]);
            expect(
              await insertChatTurnAcceptanceOnTx({ pings, acceptance, tx }),
            ).toMatchObject({
              type: "accepted",
            });
          }),
      ),
    );
    const execution = unwrap(
      await claimChatTurnForExecution({
        acceptedTurnId: acceptance.id,
        incomingMessageId: userMessageId,
        incomingMessageRole: "user",
        organizationId: ids.orgA,
        safeDb,
        threadId,
        userId: ids.userA1,
        workspaceId: ids.wsA1,
      }),
    );
    if (execution === null) {
      throw new Error("Expected the accepted turn to be claimed");
    }

    const analytics = installRecordingAnalytics();
    try {
      const result = await finalizeAssistantTurn({
        flushSearchRepairs: async () => await Promise.resolve(),
        acceptedSendMode: null,
        shown: NOTHING_SHOWN,
        existingIds: new Set([userMessageId, assistantMessageId]),
        execution,
        outcome: { type: "completed" },
        owningAssistantMessage: continuedMessage,
        recordAuditEvent: async () => {},
        responseMessage: toPersistableChatMessage({
          id: assistantMessageId,
          parts: run,
          role: "assistant",
        }),
        safeDb,
        threadId,
        userId: ids.userA1,
        workspaceId: ids.wsA1,
      });
      expect(Result.isOk(result)).toBe(true);
      return analytics
        .exceptions()
        .map(({ properties }) => properties.$exception_type);
    } finally {
      analytics.restore();
    }
  };

  test.each([
    {
      continued: [approvedCall],
      reports: ["ChatTurnUnsettledToolCallError"],
      run: [approvedCall, followUp],
      shape: "an approved call without its result",
    },
    {
      continued: [completedCall],
      reports: ["ChatTurnDroppedPartsError"],
      run: [followUp],
      shape: "without a call the continued message had",
    },
    {
      continued: [approvedCall],
      reports: [],
      run: [completedCall, followUp],
      shape: "with the call settled and kept",
    },
  ] satisfies {
    continued: ChatPart[];
    reports: string[];
    run: ChatPart[];
    shape: string;
  }[])(
    "a continuation stored $shape reports $reports",
    async ({ continued, reports, run }) => {
      expect(await settleContinuation({ continued, run })).toEqual(reports);
    },
  );
});

describe("durable active turn timing", () => {
  const resume = async (
    fixture: Awaited<ReturnType<typeof seedAwaitingTurn>>,
  ) => {
    const execution = unwrap(
      await claimChatTurnForExecution({
        acceptedTurnId: null,
        runTarget: CHAT_CLOUD_RUN_TARGET,
        continuationInteraction: { toolCallId: "ask-1", type: "ask-user" },
        incomingMessageId: fixture.assistantMessageId,
        incomingMessageRole: "assistant",
        organizationId: ids.orgA,
        safeDb,
        threadId: fixture.threadId,
        userId: ids.userA1,
        workspaceId: ids.wsA1,
      }),
    );
    if (execution === null) {
      throw new Error("Expected a timing continuation claim");
    }
    return execution;
  };

  test("a timing observation uses the statement clock within a transaction", async () => {
    const fixture = await seedAwaitingTurn();
    await resume(fixture);
    unwrap(
      await safeDb(async (tx) => {
        await tx
          .update(chatTurns)
          .set({
            activeDurationMs: 2000,
            activeStartedAt: sql`statement_timestamp()`,
          })
          .where(eq(chatTurns.id, fixture.acceptance.id));
        const page = unwrap(
          await loadChatMessagePage({
            threadId: fixture.threadId,
            userId: ids.userA1,
            tx,
          }),
        );
        const timing = page.messages.find(
          ({ id }) => id === fixture.assistantMessageId,
        )?.metadata?.turnTiming;
        expect(timing).toMatchObject({ status: "running", durationMs: 2000 });
        if (timing?.status !== "running") {
          panic("Expected running timing after the transaction clock");
        }
        expect(timing.elapsedMs).toBeGreaterThanOrEqual(0);
        expect(Number.isSafeInteger(timing.elapsedMs)).toBe(true);
        expect(Date.parse(timing.observedAt)).toBeGreaterThanOrEqual(
          Date.parse(timing.startedAt),
        );
      }),
    );
  });

  test("continuations accumulate active spans and exclude the user pause", async () => {
    const fixture = await seedAwaitingTurn();
    await testDb
      .update(chatTurns)
      .set({ activeDurationMs: 2000 })
      .where(eq(chatTurns.id, fixture.acceptance.id));
    const execution = await resume(fixture);
    const running = await testDb.query.chatTurns.findFirst({
      where: { id: { eq: fixture.acceptance.id } },
    });
    expect(running?.activeDurationMs).toBe(2000);
    expect(running?.activeStartedAt).toBeInstanceOf(Date);
    expect(running?.timingMessageId).toBe(fixture.assistantMessageId);
    if (
      running?.activeStartedAt === null ||
      running?.activeStartedAt === undefined
    ) {
      panic("Expected an active timing anchor");
    }
    const liveTiming = unwrap(await readChatTurnTiming({ execution, safeDb }));
    expect(liveTiming).toEqual({
      status: "running",
      durationMs: 2000,
      startedAt: running.activeStartedAt.toISOString(),
      observedAt: expect.any(String),
      elapsedMs: expect.any(Number),
    });
    if (liveTiming?.status !== "running") {
      panic("Expected running turn timing");
    }
    expect(liveTiming.elapsedMs).toBeGreaterThanOrEqual(0);
    expect(Number.isSafeInteger(liveTiming.elapsedMs)).toBe(true);
    expect(Date.parse(liveTiming.observedAt)).toBeGreaterThanOrEqual(
      Date.parse(liveTiming.startedAt),
    );
    unwrap(
      await withChatRunPings(
        async (pings) =>
          await safeDb(async (tx) => {
            await tx
              .update(chatTurns)
              .set({ activeStartedAt: sql`now() - interval '3 seconds'` })
              .where(eq(chatTurns.id, fixture.acceptance.id));
            expect(
              await settleChatTurnOnTx({
                pings,
                assistantMessageId: fixture.assistantMessageId,
                execution,
                outcome: { type: "completed" },
                tx,
              }),
            ).toBe("settled");
            // Replaying a settlement is a fixed point, including its duration.
            expect(
              await settleChatTurnOnTx({
                pings,
                assistantMessageId: fixture.assistantMessageId,
                execution,
                outcome: { type: "completed" },
                tx,
              }),
            ).toBe("not-owned");
          }),
      ),
    );
    const settled = await testDb.query.chatTurns.findFirst({
      where: { id: { eq: fixture.acceptance.id } },
    });
    expect(settled?.activeDurationMs).toBe(5000);
    expect(settled?.activeStartedAt).toBeNull();
    expect(unwrap(await readChatTurnTiming({ execution, safeDb }))).toEqual({
      durationMs: 5000,
      status: "finished",
    });
  });

  test("all terminal outcomes close their active span and retain message timing ownership", async () => {
    const outcomes = [
      { type: "completed" },
      { error: "unknown", type: "failed" },
      { reason: "user-stop", type: "cancelled" },
      { reason: "owner-lost", type: "interrupted" },
    ] as const satisfies readonly ChatTurnOutcome[];
    const loopSafeDb = safeDb;
    for (const outcome of outcomes) {
      const fixture = await seedAwaitingTurn();
      const execution = await resume(fixture);
      unwrap(
        await withChatRunPings(
          async (pings) =>
            await loopSafeDb(async (tx) => {
              await tx
                .update(chatTurns)
                .set({
                  activeDurationMs: 0,
                  activeStartedAt: sql`now() - interval '4 seconds'`,
                })
                .where(eq(chatTurns.id, fixture.acceptance.id));
              expect(
                await settleChatTurnOnTx({
                  pings,
                  assistantMessageId: fixture.assistantMessageId,
                  execution,
                  outcome,
                  tx,
                }),
              ).toBe("settled");
            }),
        ),
      );
      const settled = await testDb.query.chatTurns.findFirst({
        where: { id: { eq: fixture.acceptance.id } },
      });
      expect(settled?.timingMessageId).toBe(fixture.assistantMessageId);
      expect(settled?.activeStartedAt).toBeNull();
      expect(unwrap(await readChatTurnTiming({ execution, safeDb }))).toEqual({
        durationMs: 4000,
        status: "finished",
      });
    }
  });

  test("streaming and reload aggregate every turn producing the same message", async () => {
    const fixture = await seedAwaitingTurn();
    await testDb
      .update(chatTurns)
      .set({ activeDurationMs: 7000 })
      .where(eq(chatTurns.id, fixture.acceptance.id));
    const earlierTurnId = toSafeId<"chatTurn">(Bun.randomUUIDv7());
    await testDb.insert(chatTurns).values({
      id: earlierTurnId,
      organizationId: ids.orgA,
      userId: ids.userA1,
      workspaceId: ids.wsA1,
      userMessageId: fixture.userMessageId,
      assistantMessageId: fixture.assistantMessageId,
      timingMessageId: fixture.assistantMessageId,
      threadId: fixture.threadId,
      status: "completed",
      settledAt: sql`now()`,
      activeDurationMs: 4000,
    });
    const execution = await resume(fixture);
    await testDb
      .update(chatTurns)
      .set({ activeStartedAt: sql`now() - interval '1 second'` })
      .where(eq(chatTurns.id, fixture.acceptance.id));
    const live = unwrap(await readChatTurnTiming({ execution, safeDb }));
    expect(live).toMatchObject({ durationMs: 11_000, status: "running" });
    if (live?.status !== "running") {
      panic("Expected running turn timing");
    }
    expect(live.elapsedMs).toBeGreaterThanOrEqual(1000);
    const page = unwrap(
      await loadChatMessagePage({
        threadId: fixture.threadId,
        userId: ids.userA1,
        safeDb,
      }),
    );
    const reloaded = page.messages.find(
      (message) => message.id === fixture.assistantMessageId,
    )?.metadata?.turnTiming;
    expect(reloaded).toMatchObject({
      durationMs: live.durationMs,
      startedAt: live.startedAt,
      status: "running",
    });
    if (reloaded?.status !== "running") {
      panic("Expected reloaded running turn timing");
    }
    expect(reloaded.elapsedMs).toBeGreaterThanOrEqual(live.elapsedMs);
    expect(Date.parse(reloaded.observedAt)).toBeGreaterThanOrEqual(
      Date.parse(live.observedAt),
    );
    unwrap(
      await withChatRunPings(
        async (pings) =>
          await safeDb(async (tx) => {
            await tx
              .update(chatTurns)
              .set({ activeStartedAt: sql`now()` })
              .where(eq(chatTurns.id, fixture.acceptance.id));
            expect(
              await settleChatTurnOnTx({
                pings,
                assistantMessageId: fixture.assistantMessageId,
                execution,
                outcome: { type: "completed" },
                tx,
              }),
            ).toBe("settled");
          }),
      ),
    );
    expect(unwrap(await readChatTurnTiming({ execution, safeDb }))).toEqual({
      status: "finished",
      durationMs: 11_000,
    });
    const settledPage = unwrap(
      await loadChatMessagePage({
        threadId: fixture.threadId,
        userId: ids.userA1,
        safeDb,
      }),
    );
    expect(
      settledPage.messages.find(
        (message) => message.id === fixture.assistantMessageId,
      )?.metadata?.turnTiming,
    ).toEqual({ status: "finished", durationMs: 11_000 });
    await testDb
      .update(chatTurns)
      .set({ activeDurationMs: null })
      .where(eq(chatTurns.id, earlierTurnId));
    expect(unwrap(await readChatTurnTiming({ execution, safeDb }))).toBeNull();
    const unknownPage = unwrap(
      await loadChatMessagePage({
        threadId: fixture.threadId,
        userId: ids.userA1,
        safeDb,
      }),
    );
    expect(
      unknownPage.messages.find(
        (message) => message.id === fixture.assistantMessageId,
      )?.metadata?.turnTiming,
    ).toBeUndefined();
  });

  test("stopping while awaiting the user preserves the closed active duration", async () => {
    const fixture = await seedAwaitingTurn();
    await testDb
      .update(chatTurns)
      .set({ activeDurationMs: 5000 })
      .where(eq(chatTurns.id, fixture.acceptance.id));
    unwrap(
      await withChatRunPings(
        async (pings) =>
          await safeDb(async (tx) => {
            expect(
              await stopChatTurnOnTx({
                pings,
                threadId: fixture.threadId,
                turnId: fixture.acceptance.id,
                tx,
              }),
            ).toMatchObject({ type: "settled" });
          }),
      ),
    );
    const page = unwrap(
      await loadChatMessagePage({
        threadId: fixture.threadId,
        userId: ids.userA1,
        safeDb,
      }),
    );
    expect(
      page.messages.find((message) => message.id === fixture.assistantMessageId)
        ?.metadata?.turnTiming,
    ).toEqual({ status: "finished", durationMs: 5000 });
    const stopped = await testDb.query.chatTurns.findFirst({
      where: { id: { eq: fixture.acceptance.id } },
    });
    expect(stopped?.activeStartedAt).toBeNull();
  });

  test("unknown history and reversed clocks never invent a duration", async () => {
    const loopSafeDb = safeDb;
    for (const timing of [
      { activeDurationMs: null, activeStartedAt: null },
      {
        activeDurationMs: 2000,
        activeStartedAt: sql`now() + interval '1 second'`,
      },
    ]) {
      const fixture = await seedAwaitingTurn();
      if (timing.activeDurationMs === null) {
        await testDb
          .update(chatTurns)
          .set(timing)
          .where(eq(chatTurns.id, fixture.acceptance.id));
      }
      const execution = await resume(fixture);
      if (timing.activeDurationMs === null) {
        expect(
          unwrap(await readChatTurnTiming({ execution, safeDb })),
        ).toBeNull();
      }
      unwrap(
        await withChatRunPings(
          async (pings) =>
            await loopSafeDb(async (tx) => {
              await tx
                .update(chatTurns)
                .set(timing)
                .where(eq(chatTurns.id, fixture.acceptance.id));
              expect(
                await settleChatTurnOnTx({
                  pings,
                  assistantMessageId: fixture.assistantMessageId,
                  execution,
                  outcome: { type: "completed" },
                  tx,
                }),
              ).toBe("settled");
            }),
        ),
      );
      const settled = await testDb.query.chatTurns.findFirst({
        where: { id: { eq: fixture.acceptance.id } },
      });
      expect(settled?.activeDurationMs).toBeNull();
      expect(settled?.activeStartedAt).toBeNull();
      expect(
        unwrap(await readChatTurnTiming({ execution, safeDb })),
      ).toBeNull();
    }
  });
});

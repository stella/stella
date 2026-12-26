import { panic, Result } from "better-result";
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import {
  CHAT_INPUT_REFUSAL_CODE,
  CHAT_MESSAGE_EMPTY_ERROR_CODE,
} from "@stll/api-contract";
import { CHAT_TOOL_EXECUTOR_METADATA_KEY } from "@stll/api-contract/chat";
import { CHAT_SEND_QUEUES_INSTEAD_CODE } from "@stll/api-contract/chat-queue";
import { chatCloudRunTarget } from "@stll/api-contract/chat-run-target";
import { CHAT_TURN_INTENT } from "@stll/api-contract/chat-turn-request";
import type { DesktopRunnerApprovalMode } from "@stll/api-contract/desktop-runner";
import {
  LEGAL_HOLD_ACTIVE,
  LEGAL_HOLD_REASON_ISSUE_CODE,
} from "@stll/api-contract/legal-holds";
import { roles } from "@stll/permissions";
import { createTestState } from "@stll/test-state";

import { member } from "@/api/db/auth-schema";
import type { SafeDb } from "@/api/db/safe-db";
import {
  chatMessages,
  chatQueueHolds,
  chatRunLogEntries,
  chatRunLogs,
  chatThreadNames,
  chatThreads,
  chatToolGrants,
  chatTurns,
} from "@/api/db/schema";
import { env } from "@/api/env";
import { toPersistableChatMessage } from "@/api/handlers/chat/chat-message-parts";
import { CHAT_RUN_MODE } from "@/api/handlers/chat/chat-schema";
import { ChatTurnOwnership } from "@/api/handlers/chat/chat-turn-run";
import { CHAT_TURN_PERMISSIONS } from "@/api/handlers/chat/chat-turn-state";
import { ResumedAnswers } from "@/api/handlers/chat/resumed-answers";
import {
  ChatSendLifecycle,
  createSendMessage,
  shouldLoadExternalMcpToolsForStreaming,
} from "@/api/handlers/chat/send-message";
import { compactMessagesForContext } from "@/api/handlers/chat/send-message-compaction";
import * as chatSideEffectsModule from "@/api/handlers/chat/send-message-side-effects";
import { streamChat } from "@/api/handlers/chat/stream-chat";
import * as externalMcpToolsModule from "@/api/handlers/chat/tools/external-mcp-tools";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import type { OrgAIConfig } from "@/api/lib/ai-config";
import { ORG_AI_CONFIG_STATUS } from "@/api/lib/ai-config-loader-core";
import { AI_CONFIG_UNREADABLE_ERROR_CODE } from "@/api/lib/ai-config-response";
import { toSafeId } from "@/api/lib/branded-types";
import { createChatRefRegistry } from "@/api/lib/chat/ref-registry";
import { CHAT_THREAD_NAME_KIND } from "@/api/lib/chat/thread-name-kinds";
import type { lockChatThreadSettings } from "@/api/lib/db/aggregate-lock";
import { DatabaseError, HandlerError } from "@/api/lib/errors/tagged-errors";
import { isMemberRole } from "@/api/lib/member-roles";
import {
  hasMemberPermission,
  sessionMemberRole,
} from "@/api/lib/permission-authorization";
import {
  ActionAdmissionError,
  actionAdmissionRefusal,
} from "@/api/lib/rate-limit/action-admission";
import type { AdmittedActionIdentity } from "@/api/lib/rate-limit/action-kinds";
import { getTanStackTextModelInfoForTask } from "@/api/lib/tanstack-ai-models";
import { MANAGED_MODEL_TIER } from "@/api/lib/usage/managed-model-tier";
import {
  LegalHoldActiveError,
  LegalHoldRecord,
} from "@/api/lib/workspaces/legal-holds/errors";
import { actionAdmissionErrorFor } from "@/api/tests/helpers/action-admission-error";
import { CHAT_ORACLE, violationsOf } from "@/api/tests/helpers/chat-oracles";
import { testFileKey } from "@/api/tests/helpers/file-key";
import { createTestOrgAISettingsGetter } from "@/api/tests/helpers/handler-context";
import { testModelAdmission } from "@/api/tests/helpers/model-dispatch-admission";
import { installRecordingAnalytics } from "@/api/tests/helpers/recording-telemetry";
import type { RecordingAnalytics } from "@/api/tests/helpers/recording-telemetry";
import {
  asTestConnectorTools,
  asTestRaw,
} from "@/api/tests/helpers/test-tool-set";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";

import type {
  PersistableChatMessage,
  PersistableTerminalAssistantMessage,
} from "./types";
import type { UploadedChatFile } from "./upload-files";

/**
 * Whether a mocked turn lookup is acceptance's check for a live turn (a
 * running one, or one handed over and not yet adopted), which these threads
 * never hold.
 */
const asksForLiveTurn = (status: unknown): boolean => {
  if (typeof status !== "object" || status === null) {
    return false;
  }
  const eq: unknown = Reflect.get(status, "eq");
  const among: unknown = Reflect.get(status, "in");
  return (
    eq === "running" || (Array.isArray(among) && among.includes("running"))
  );
};

const testState = createTestState({ file: import.meta.path, config: env });

let webSearchProviderLoadHook: (() => void) | undefined;
const loadWebSearchProvidersForOrgMock = mock(async () => {
  webSearchProviderLoadHook?.();
  return {
    urlFetcher: null,
    webSearchProvider: null,
  };
});
const flushSearchRepairsMock = mock(async () => undefined);
let externalMcpToolsLoadHook: (() => void) | undefined;
const loadExternalMcpToolsForUserMock = mock(async () => {
  const hook = externalMcpToolsLoadHook;
  if (hook === undefined) {
    throw new Error("Connector discovery must not run after a disconnect");
  }
  externalMcpToolsLoadHook = undefined;
  hook();
  const close = async () => undefined;
  return {
    close,
    connectors: [],
    source: externalMcpToolsModule.createStellaMcpToolSource({
      closeClients: close,
      sourceTools: {},
    }),
    tools: asTestConnectorTools({}),
  };
});
const realRollbackUnpersistedChatSideEffects =
  chatSideEffectsModule.rollbackUnpersistedChatSideEffects;
const uploadMessageFilesWithRollbackDefault = async ({
  message,
}: {
  message: PersistableChatMessage;
}): Promise<
  Result<
    { message: PersistableChatMessage; uploadedFiles: UploadedChatFile[] },
    LegalHoldActiveError
  >
> => Result.ok({ message, uploadedFiles: [] });
const uploadMessageFilesWithRollbackMock = mock(
  uploadMessageFilesWithRollbackDefault,
);
const rollbackUnpersistedChatSideEffectsDefault = async (
  options: Parameters<
    typeof chatSideEffectsModule.rollbackUnpersistedChatSideEffects
  >[0],
) => await realRollbackUnpersistedChatSideEffects(options);
const rollbackUnpersistedChatSideEffectsMock = mock(
  rollbackUnpersistedChatSideEffectsDefault,
);
const compactMessagesForContextMock = mock(compactMessagesForContext);
const sendMessage = createSendMessage({
  compactMessagesForContext: compactMessagesForContextMock,
  createRefRegistry: createChatRefRegistry,
  flushSearchRepairs: flushSearchRepairsMock,
  loadExternalMcpTools: loadExternalMcpToolsForUserMock,
  loadWebSearchProviders: loadWebSearchProvidersForOrgMock,
  rollbackSideEffects: rollbackUnpersistedChatSideEffectsMock,
  streamResponse: streamChat,
  uploadMessageFiles: uploadMessageFilesWithRollbackMock,
});

// The real analytics callbacks run through the handler; only the sink is in
// memory, so no test here ships an event to the provider.
let analytics: RecordingAnalytics;

beforeEach(() => {
  compactMessagesForContextMock.mockClear();
  loadExternalMcpToolsForUserMock.mockClear();
  loadWebSearchProvidersForOrgMock.mockClear();
  rollbackUnpersistedChatSideEffectsMock.mockReset();
  rollbackUnpersistedChatSideEffectsMock.mockImplementation(
    rollbackUnpersistedChatSideEffectsDefault,
  );
  uploadMessageFilesWithRollbackMock.mockReset();
  uploadMessageFilesWithRollbackMock.mockImplementation(
    uploadMessageFilesWithRollbackDefault,
  );
  flushSearchRepairsMock.mockClear();
  analytics = installRecordingAnalytics();
});

afterEach(() => {
  analytics.restore();
});

type SendMessageCtx = Parameters<typeof sendMessage.handler>[0];
type SendMessageInput = SendMessageCtx["body"]["forwardedProps"];

const organizationId = toSafeId<"organization">(
  "00000000-0000-0000-0000-000000000001",
);
const userId = toSafeId<"user">("00000000-0000-0000-0000-000000000002");
/** What a thread read selects about its owner and shares, for the caller's own private thread. */
const OWN_PRIVATE_THREAD = {
  userId,
  sharedRole: null,
  shared: false,
  coworkShared: false,
};
const threadId = toSafeId<"chatThread">("00000000-0000-0000-0000-000000000003");
/** The thread row accepting a turn locks, with no settings chosen. */
const LOCKED_THREAD = {
  id: threadId,
  userId,
  title: "Chat",
  activeSkill: null,
  contextMatterIds: [],
  dataWorkspaceIds: [],
  subjectDecisionId: null,
  chatLocalRunTarget: null,
  chatCloudApprovals: null,
} satisfies Partial<
  NonNullable<Awaited<ReturnType<typeof lockChatThreadSettings>>>
>;
const messageId = toSafeId<"chatMessage">(
  "00000000-0000-0000-0000-000000000004",
);
const turnId = toSafeId<"chatTurn">("00000000-0000-0000-0000-000000000008");
const activeWorkspaceId = toSafeId<"workspace">(
  "00000000-0000-0000-0000-000000000005",
);
const deletingWorkspaceId = toSafeId<"workspace">(
  "00000000-0000-0000-0000-000000000006",
);
const inaccessibleWorkspaceId = toSafeId<"workspace">(
  "00000000-0000-0000-0000-000000000007",
);

const orgAIConfig = {
  providers: [{ provider: "openai", apiKey: "test-api-key" }],
  overrideModels: {
    chat: { provider: "openai", modelId: "gpt-5.4-mini" },
    fast: { provider: "openai", modelId: "gpt-5.4-mini" },
    pdf: { provider: "openai", modelId: "gpt-5.4" },
    reasoning: { provider: "openai", modelId: "gpt-5.4" },
  },
  decision: null,
} satisfies OrgAIConfig;

const emptyOrderedRows = () => Object.assign([], { limit: async () => [] });
const startedThreadNames = [
  { kind: CHAT_THREAD_NAME_KIND.ledgerStart, name: "", target: null },
];

// Feature access resolves the caller through the member join; no identity
// means no enrolment, so chat sends run without enrolment-gated tools.
const noMemberIdentity = {
  innerJoin: () => ({ where: () => ({ limit: async () => [] }) }),
};

const fromSharedReads = (table: unknown, otherwise: () => unknown) => {
  if (table === member) {
    return noMemberIdentity;
  }
  if (table === chatThreadNames) {
    return { where: async () => startedThreadNames };
  }
  // The turn loads the user's stored approval grants; these users have none.
  if (table === chatToolGrants) {
    return { leftJoin: () => ({ where: () => ({ limit: async () => [] }) }) };
  }
  return otherwise();
};

const selectChatMessages = () => ({
  from: (table: unknown) =>
    fromSharedReads(table, () => ({
      where: () => ({
        for: async () => [],
        limit: async () => [],
        orderBy: emptyOrderedRows,
      }),
    })),
});

/**
 * A turn that fails holds its thread's queue in its settlement; these
 * threads queue nothing, so the hold's statement is not a run-id lookup.
 */
const withoutQueueHolds =
  (execute: (statement: SQL) => Promise<unknown>) => async (statement: SQL) =>
    new PgDialect().sqlToQuery(statement).sql.includes("chat_queue_holds")
      ? { rows: [] }
      : await execute(statement);

const withThreadNameReads = (select: () => { from: () => unknown }) => () => ({
  from: (table: unknown) => fromSharedReads(table, () => select().from()),
});

// Settlement closes the turn's run log in the transaction that ends the turn.
const withRunLogInsert =
  (insert: (table: unknown) => unknown) => (table: unknown) =>
    table === chatRunLogs
      ? { values: () => ({ onConflictDoNothing: async () => undefined }) }
      : insert(table);

const withRunLogUpdate =
  (update: (table: unknown) => unknown) => (table: unknown) =>
    table === chatRunLogs || table === chatRunLogEntries
      ? { set: () => ({ where: async () => undefined }) }
      : update(table);

const withRegistryCredentialQuery = (transaction: unknown): unknown => {
  if (typeof transaction !== "object" || transaction === null) {
    return transaction;
  }
  const query = "query" in transaction ? transaction.query : undefined;
  return {
    // A member's send releases the thread's queue in its acceptance.
    delete: (table: unknown) => {
      if (table !== chatQueueHolds) {
        throw new Error("Unexpected delete in chat send test");
      }
      return { where: async () => await Promise.resolve([]) };
    },
    execute: async (statement: SQL) => {
      const text = new PgDialect().sqlToQuery(statement).sql;
      // A turn that fails holds its thread's queue; these threads have none.
      if (text.includes("chat_queue_holds")) {
        return await Promise.resolve({ rows: [] });
      }
      if (!text.includes("chat_turn_run_id_taken")) {
        throw new Error("Unexpected SQL execution in chat send test");
      }
      return { rows: [{ taken: false }] };
    },
    ...transaction,
    select: (selection: unknown) => {
      if ("select" in transaction && typeof transaction.select === "function") {
        const result: unknown = Reflect.apply(transaction.select, transaction, [
          selection,
        ]);
        return result;
      }
      return selectChatMessages();
    },
    query: {
      businessRegistryCredentials: { findMany: async () => [] },
      ...(typeof query === "object" && query !== null ? query : {}),
    },
  };
};

const createContext = ({
  contextMatterIds,
  message = {
    id: messageId,
    role: "user",
    parts: [{ type: "text", content: "Summarize the selected matters" }],
  },
  request = new Request("http://localhost/v1/chat"),
  onSafeDbTransaction,
  runMode,
  runTarget,
  truncateAfterMessageId,
  turnIntent,
  transaction = {
    query: {
      organizationSettings: {
        findFirst: async () => null,
      },
    },
  },
}: {
  contextMatterIds: SendMessageInput["contextMatterIds"];
  message?: SendMessageInput["message"];
  request?: Request;
  onSafeDbTransaction?: (() => void) | undefined;
  runMode?: SendMessageInput["runMode"];
  runTarget?: SendMessageInput["runTarget"];
  truncateAfterMessageId?: SendMessageInput["truncateAfterMessageId"];
  turnIntent?: SendMessageInput["turnIntent"];
  transaction?: unknown;
}): SendMessageCtx => {
  const { safeDb, scopedDb } = createScopedDbMock(
    withRegistryCredentialQuery(transaction),
    {
      featureAccess: {
        identity: { email: "member@example.test", emailVerified: true },
      },
    },
  );
  const observedSafeDb: SafeDb = async (operation, retry) => {
    onSafeDbTransaction?.();
    return await safeDb(operation, retry);
  };

  const forwardedProps = {
    threadId,
    runId: "run-test",
    sendMode: CHAT_SEND_MODE.rawOverride,
    message,
    ...(contextMatterIds === undefined ? {} : { contextMatterIds }),
    ...(truncateAfterMessageId === undefined ? {} : { truncateAfterMessageId }),
    ...(turnIntent === undefined ? {} : { turnIntent }),
    ...(runMode === undefined ? {} : { runMode }),
    ...(runTarget === undefined ? {} : { runTarget }),
  };

  return asTestRaw<SendMessageCtx>({
    body: {
      threadId,
      runId: "run-test",
      state: {},
      messages: [message],
      tools: [],
      context: [],
      forwardedProps,
      data: forwardedProps,
    },
    createAuditRecorder: () => async () => {},
    getAccessibleWorkspaces: async () => [
      { id: activeWorkspaceId, status: "active" },
      { id: deletingWorkspaceId, status: "deleting" },
    ],
    getActiveWorkspaceIds: async () => [activeWorkspaceId],
    getWorkspaceAccess: async () => null,
    memberRole: sessionMemberRole("owner"),
    getOrgAISettings: createTestOrgAISettingsGetter({ orgAIConfig }),
    pinServerValidatedWorkspaceId: () => false,
    recordAuditEvent: async () => {},
    request,
    route: "/v1/chat" satisfies ApiRoutePath,
    headers: {},
    safeDb: observedSafeDb,
    scopedDb,
    set: { headers: {}, status: 200 },
    session: { activeOrganizationId: organizationId },
    user: { id: userId },
  });
};

test("unreadable settings reject a chat turn before provider work", async () => {
  const streamResponse = mock(
    async () =>
      ({
        type: "streaming",
        response: new Response("", {
          headers: { "content-type": "text/event-stream" },
        }),
      }) as const,
  );
  const send = createSendMessage({
    compactMessagesForContext: compactMessagesForContextMock,
    createRefRegistry: createChatRefRegistry,
    flushSearchRepairs: flushSearchRepairsMock,
    loadExternalMcpTools: loadExternalMcpToolsForUserMock,
    loadWebSearchProviders: loadWebSearchProvidersForOrgMock,
    rollbackSideEffects: rollbackUnpersistedChatSideEffectsMock,
    streamResponse,
    uploadMessageFiles: uploadMessageFilesWithRollbackMock,
  });
  let transactions = 0;
  const context = createContext({
    contextMatterIds: [],
    onSafeDbTransaction: () => {
      transactions += 1;
    },
    // A new chat. The double has no write, so one would fail the send.
    transaction: {
      query: {
        organizationSettings: { findFirst: async () => null },
        chatThreads: { findFirst: async () => undefined },
      },
    },
  });
  const result = await send.handler({
    ...context,
    getOrgAISettings: createTestOrgAISettingsGetter({
      orgAIConfig: null,
      orgAIConfigStatus: ORG_AI_CONFIG_STATUS.unreadable,
      promptCachingEnabled: null,
      managedAIResidency: null,
    }),
  });
  expect(result).toMatchObject({
    code: 503,
    response: { code: AI_CONFIG_UNREADABLE_ERROR_CODE },
  });
  expect(streamResponse).not.toHaveBeenCalled();
  // The organization's row and the thread's: what decides the turn's place.
  expect(transactions).toBe(2);
});

describe("user messages with nothing to read", () => {
  const sendWith = async (content: string) => {
    const streamResponse = mock(
      async () =>
        ({
          type: "streaming",
          response: new Response("", {
            headers: { "content-type": "text/event-stream" },
          }),
        }) as const,
    );
    const insertValues = mock(async () => undefined);
    const send = createSendMessage({
      compactMessagesForContext: compactMessagesForContextMock,
      createRefRegistry: createChatRefRegistry,
      flushSearchRepairs: flushSearchRepairsMock,
      loadExternalMcpTools: loadExternalMcpToolsForUserMock,
      loadWebSearchProviders: loadWebSearchProvidersForOrgMock,
      rollbackSideEffects: rollbackUnpersistedChatSideEffectsMock,
      streamResponse,
      uploadMessageFiles: uploadMessageFilesWithRollbackMock,
    });
    // A message that passes the check goes on into turn work this fake
    // database does not model; only how far it got matters here.
    const result = await Result.tryPromise(
      async () =>
        await send.handler(
          createContext({
            contextMatterIds: [],
            message: {
              id: messageId,
              role: "user",
              parts: [{ type: "text", content }],
            },
            transaction: {
              delete: () => ({
                where: () => ({ returning: async () => [{ id: threadId }] }),
              }),
              insert: () => ({ values: insertValues }),
              query: {
                chatMessages: { findFirst: async () => null },
                chatThreadCompactions: { findFirst: async () => null },
                chatThreads: { findFirst: async () => undefined },
                organizationSettings: { findFirst: async () => null },
              },
              select: selectChatMessages,
            },
          }),
        ),
    );
    return { insertValues, result, streamResponse };
  };

  test.each(["<p> </p>", "<p><br></p>", "<p>&nbsp;</p>"])(
    "refuses %s with a typed 422 before creating the thread or calling a provider",
    async (html) => {
      const { insertValues, result, streamResponse } = await sendWith(html);
      expect(Result.isOk(result)).toBe(true);
      expect(Result.isOk(result) ? result.value : undefined).toMatchObject({
        code: 422,
        response: { code: CHAT_MESSAGE_EMPTY_ERROR_CODE },
      });
      expect(insertValues).not.toHaveBeenCalled();
      expect(streamResponse).not.toHaveBeenCalled();
    },
  );

  test("a message with text passes the check and goes on to create its thread", async () => {
    const { insertValues, result } = await sendWith(
      "<p>Summarize the lease</p>",
    );
    expect(insertValues).toHaveBeenCalled();
    expect(Result.isOk(result) ? result.value : undefined).not.toMatchObject({
      response: { code: CHAT_MESSAGE_EMPTY_ERROR_CODE },
    });
  });
});

describe("send message context-matter authorization", () => {
  test("rejects a requested matter outside the caller's accessible set", async () => {
    const result = await sendMessage.handler(
      createContext({ contextMatterIds: [inaccessibleWorkspaceId] }),
    );

    expect(result).toEqual({
      code: 403,
      response: { message: "contextMatterIds includes inaccessible matter" },
    });
  });

  test("treats a deleting matter as inaccessible even when membership still resolves", async () => {
    const result = await sendMessage.handler(
      createContext({ contextMatterIds: [deletingWorkspaceId] }),
    );

    expect(result).toEqual({
      code: 403,
      response: { message: "contextMatterIds includes inaccessible matter" },
    });
  });
});

describe("agent sandbox preflight", () => {
  const sendAgentTurn = async (approvals: DesktopRunnerApprovalMode) => {
    const insertValues = mock(async () => undefined);
    const deleteReturning = mock(async () => [{ id: threadId }]);
    const result = await sendMessage.handler(
      createContext({
        contextMatterIds: [],
        runMode: CHAT_RUN_MODE.agent,
        runTarget: chatCloudRunTarget(approvals),
        transaction: {
          delete: () => ({
            where: () => ({ returning: deleteReturning }),
          }),
          insert: () => ({ values: insertValues }),
          query: {
            chatMessages: { findFirst: async () => null },
            chatThreadCompactions: { findFirst: async () => null },
            chatThreads: { findFirst: async () => undefined },
            organizationSettings: { findFirst: async () => null },
          },
          select: selectChatMessages,
        },
      }),
    );
    return { deleteReturning, insertValues, result };
  };

  test("fails before persisting the incoming message when sandbox runs are disabled", async () => {
    const { deleteReturning, insertValues, result } =
      await sendAgentTurn("ask");

    expect(result).toEqual({
      code: 422,
      response: {
        code: CHAT_INPUT_REFUSAL_CODE.agentRunsDisabled,
        message: "Agent sandbox runs are not enabled for this deployment.",
      },
    });
    expect(insertValues).toHaveBeenCalledTimes(1);
    expect(deleteReturning).toHaveBeenCalledTimes(1);
  });

  test("a turn at Plan stores nothing and says which level to choose", async () => {
    const { deleteReturning, insertValues, result } =
      await sendAgentTurn("plan");

    expect(result).toMatchObject({
      code: 422,
      response: { code: CHAT_INPUT_REFUSAL_CODE.agentRunAtPlan },
    });
    expect(insertValues).not.toHaveBeenCalled();
    expect(deleteReturning).not.toHaveBeenCalled();
  });
});

describe("agent connector isolation", () => {
  test("rejects external tool parts without discovering connectors", async () => {
    loadExternalMcpToolsForUserMock.mockClear();

    const result = await sendMessage.handler(
      createContext({
        contextMatterIds: [],
        message: {
          id: messageId,
          role: "assistant",
          parts: [
            {
              type: "tool-call",
              id: "external-1",
              name: "mcp__test__lookup",
              arguments: "{}",
              input: {},
              state: "input-complete",
            },
          ],
        },
        runMode: CHAT_RUN_MODE.agent,
        transaction: {
          query: {
            chatThreads: { findFirst: async () => undefined },
            organizationSettings: { findFirst: async () => null },
          },
        },
      }),
    );

    expect(result).toEqual({
      code: 400,
      response: { message: "Invalid chat message" },
    });
    expect(loadExternalMcpToolsForUserMock).not.toHaveBeenCalled();
  });

  test("does not load external MCP clients for agent streaming", () => {
    expect(shouldLoadExternalMcpToolsForStreaming(CHAT_RUN_MODE.agent)).toBe(
      false,
    );
    expect(shouldLoadExternalMcpToolsForStreaming(undefined)).toBe(true);
  });
});

describe("send message disconnect handling", () => {
  test("tracks a preflight claim until settlement and rollback finish", async () => {
    for (const settlementFails of [false, true]) {
      const ownership = new ChatTurnOwnership();
      const releaseClaim = mock(() => undefined);
      const holdClaim = ownership.holdClaim.bind(ownership);
      ownership.holdClaim = (claim) => {
        const release = holdClaim(claim);
        return () => {
          releaseClaim();
          release();
        };
      };
      const leaseShortened = Promise.withResolvers<undefined>();
      const settlementStarted = Promise.withResolvers<undefined>();
      const finishSettlement =
        Promise.withResolvers<Result<boolean, DatabaseError>>();
      const rollbackStarted = Promise.withResolvers<undefined>();
      const finishRollback = Promise.withResolvers<undefined>();
      let calls = 0;
      const safeDb = asTestRaw<SafeDb>(async () => {
        calls += 1;
        if (calls === 1) {
          settlementStarted.resolve(undefined);
          return await finishSettlement.promise;
        }
        leaseShortened.resolve(undefined);
        return Result.ok("owned");
      });
      const lifecycle = new ChatSendLifecycle({
        resumedAnswers: new ResumedAnswers({ headers: {} }),
        organizationId,
        ownership,
        mode: "raw",
        flushSearchRepairs: flushSearchRepairsMock,
        externalMcpToolsLoader:
          externalMcpToolsModule.createLazyExternalMcpToolsLoader(async () => {
            throw new Error("Connector discovery was not expected");
          }),
        recordAuditEvent: async () => undefined,
        rollbackSideEffects: async () => {
          rollbackStarted.resolve(undefined);
          await finishRollback.promise;
          return Result.ok(undefined);
        },
        safeDb,
        scopedDb: createScopedDbMock({}).scopedDb,
        threadId,
        userId,
        workspaceId: activeWorkspaceId,
      });
      lifecycle.claimTurn(
        { executionId: Bun.randomUUIDv7(), id: turnId },
        undefined,
        undefined,
      );
      lifecycle.adoptThread(
        asTestRaw<Parameters<ChatSendLifecycle["adoptThread"]>[0]>({}),
      );
      const cleanup = lifecycle.cleanup();
      await settlementStarted.promise;
      const relinquishing = ownership.relinquish({ type: "end" });
      expect(
        await Promise.race([
          leaseShortened.promise.then(() => true),
          relinquishing.then(() => false),
        ]),
      ).toBe(true);
      expect(releaseClaim).not.toHaveBeenCalled();
      finishSettlement.resolve(
        settlementFails
          ? Result.err(new DatabaseError({ message: "settlement failed" }))
          : Result.ok(true),
      );
      await rollbackStarted.promise;
      expect(releaseClaim).not.toHaveBeenCalled();
      finishRollback.resolve(undefined);
      await cleanup;
      expect(releaseClaim).toHaveBeenCalledTimes(1);
      expect(await relinquishing).toBe("stored");
    }
  });

  test("treats every thread mutation as rollback ownership adoption", () => {
    const adoptionUpdate = chatThreads.rollbackToken.onUpdateFn?.();
    if (!(adoptionUpdate instanceof SQL)) {
      throw new TypeError(
        "Expected rollback ownership to have a SQL update hook",
      );
    }

    expect(new PgDialect().sqlToQuery(adoptionUpdate).sql).toBe("null");
  });

  test("does not create a thread when the request is already aborted", async () => {
    const abortController = new AbortController();
    abortController.abort();
    const insert = mock(() => ({ values: async () => undefined }));

    const result = await sendMessage.handler(
      createContext({
        contextMatterIds: [],
        request: new Request("http://localhost/v1/chat", {
          signal: abortController.signal,
        }),
        transaction: { insert },
      }),
    );

    expect(result).toEqual({
      code: 400,
      response: { message: "Client disconnected before AI work started" },
    });
    expect(insert).not.toHaveBeenCalled();
  });

  test("does not start validation providers after a preflight disconnect", async () => {
    const abortController = new AbortController();
    const findChatThread = mock(async () => {
      abortController.abort();
      return undefined;
    });
    loadExternalMcpToolsForUserMock.mockClear();
    loadWebSearchProvidersForOrgMock.mockClear();

    const result = await sendMessage.handler(
      createContext({
        contextMatterIds: [],
        message: {
          id: messageId,
          role: "assistant",
          parts: [{ type: "tool-call", name: "mcp__test__lookup" }],
        },
        request: new Request("http://localhost/v1/chat", {
          signal: abortController.signal,
        }),
        transaction: {
          query: {
            chatThreads: { findFirst: findChatThread },
            organizationSettings: { findFirst: async () => null },
          },
        },
      }),
    );

    expect(result).toEqual({
      code: 400,
      response: { message: "Client disconnected before AI work started" },
    });
    expect(loadWebSearchProvidersForOrgMock).not.toHaveBeenCalled();
    expect(loadExternalMcpToolsForUserMock).not.toHaveBeenCalled();
  });

  test("does not discover connectors after disconnecting during web provider load", async () => {
    const abortController = new AbortController();
    webSearchProviderLoadHook = () => {
      webSearchProviderLoadHook = undefined;
      abortController.abort();
    };
    loadExternalMcpToolsForUserMock.mockClear();
    loadWebSearchProvidersForOrgMock.mockClear();

    const result = await sendMessage.handler(
      createContext({
        contextMatterIds: [],
        message: {
          id: messageId,
          role: "assistant",
          parts: [{ type: "tool-call", name: "mcp__test__lookup" }],
        },
        request: new Request("http://localhost/v1/chat", {
          signal: abortController.signal,
        }),
        transaction: {
          query: {
            chatThreads: { findFirst: async () => undefined },
            organizationSettings: { findFirst: async () => null },
          },
        },
      }),
    );
    webSearchProviderLoadHook = undefined;

    expect(result).toEqual({
      code: 400,
      response: { message: "Client disconnected before AI work started" },
    });
    expect(loadWebSearchProvidersForOrgMock).toHaveBeenCalledTimes(1);
    expect(loadExternalMcpToolsForUserMock).not.toHaveBeenCalled();
  });

  test("stops preflight after disconnecting during connector discovery", async () => {
    const abortController = new AbortController();
    externalMcpToolsLoadHook = () => {
      abortController.abort();
    };
    const findChatThread = mock(async () => undefined);
    loadExternalMcpToolsForUserMock.mockClear();

    const result = await sendMessage.handler(
      createContext({
        contextMatterIds: [],
        message: {
          id: messageId,
          role: "assistant",
          parts: [{ type: "tool-call", name: "mcp__test__lookup" }],
        },
        request: new Request("http://localhost/v1/chat", {
          signal: abortController.signal,
        }),
        transaction: {
          query: {
            chatThreads: { findFirst: findChatThread },
            organizationSettings: { findFirst: async () => null },
          },
        },
      }),
    );
    externalMcpToolsLoadHook = undefined;

    expect(result).toEqual({
      code: 400,
      response: { message: "Client disconnected before AI work started" },
    });
    expect(loadExternalMcpToolsForUserMock).toHaveBeenCalledTimes(1);
    expect(findChatThread).toHaveBeenCalledTimes(1);
  });

  test("deletes an exclusively owned thread when the request aborts during creation", async () => {
    const abortController = new AbortController();
    const insertValues = mock(async () => {
      abortController.abort();
    });
    const deleteReturning = mock(async () => [{ id: threadId }]);

    const result = await sendMessage.handler(
      createContext({
        contextMatterIds: [],
        request: new Request("http://localhost/v1/chat", {
          signal: abortController.signal,
        }),
        transaction: {
          delete: () => ({
            where: () => ({ returning: deleteReturning }),
          }),
          insert: () => ({ values: insertValues }),
          query: {
            chatThreads: { findFirst: async () => undefined },
            organizationSettings: { findFirst: async () => null },
          },
          select: selectChatMessages,
        },
      }),
    );

    expect(result).toEqual({
      code: 400,
      response: { message: "Client disconnected before AI work started" },
    });
    expect(insertValues).toHaveBeenCalledTimes(1);
    expect(deleteReturning).toHaveBeenCalledTimes(1);
  });

  test("preserves a thread whose ownership marker changed before rollback", async () => {
    const abortController = new AbortController();
    const insertValues = mock(async () => {
      abortController.abort();
    });
    const deleteReturning = mock(async () => []);

    const result = await sendMessage.handler(
      createContext({
        contextMatterIds: [],
        request: new Request("http://localhost/v1/chat", {
          signal: abortController.signal,
        }),
        transaction: {
          delete: () => ({
            where: () => ({ returning: deleteReturning }),
          }),
          insert: () => ({ values: insertValues }),
          query: {
            chatThreads: { findFirst: async () => undefined },
            organizationSettings: { findFirst: async () => null },
          },
          select: selectChatMessages,
        },
      }),
    );

    expect(result).toEqual({
      code: 400,
      response: { message: "Client disconnected before AI work started" },
    });
    expect(deleteReturning).toHaveBeenCalledTimes(1);
  });

  test("preserves thread recency when adopting rollback ownership", async () => {
    const abortController = new AbortController();
    const claimUpdates: { rollbackToken: null; updatedAt: SQL }[] = [];
    const setClaimValues = mock(
      (values: { rollbackToken: null; updatedAt: SQL }) => {
        claimUpdates.push(values);
        abortController.abort();
        return {
          where: () => ({ returning: async () => [{ id: threadId }] }),
        };
      },
    );
    const result = await sendMessage.handler(
      createContext({
        contextMatterIds: [],
        request: new Request("http://localhost/v1/chat", {
          signal: abortController.signal,
        }),
        transaction: {
          query: {
            chatThreadCompactions: { findFirst: async () => null },
            chatThreads: {
              findFirst: async () => ({
                ...OWN_PRIVATE_THREAD,
                chatModel: null,
                chatReasoningEffort: null,
                contextMatterIds: [],
                dataWorkspaceIds: [],
                id: threadId,
                messages: [],
                rollbackToken: "pending-rollback",
                title: "Existing thread",
                webSearchEnabled: false,
                workspaceId: null,
              }),
            },
            organizationSettings: { findFirst: async () => null },
          },
          select: selectChatMessages,
          update: () => ({ set: setClaimValues }),
        },
      }),
    );

    expect(result).toEqual({
      code: 400,
      response: { message: "Client disconnected before AI work started" },
    });
    const claimUpdate = claimUpdates.at(0);
    if (!claimUpdate) {
      throw new Error("Expected the rollback ownership claim to update");
    }
    expect(claimUpdate.rollbackToken).toBeNull();
    expect(new PgDialect().sqlToQuery(claimUpdate.updatedAt).sql).toContain(
      '"chat_threads"."updated_at"',
    );
  });

  test("does not update existing thread pins after disconnecting during its history read", async () => {
    const abortController = new AbortController();
    const update = mock(() => ({
      set: () => ({ where: async () => undefined }),
    }));
    const selectWithAbort = () => ({
      from: () => ({
        where: () => ({
          limit: async () => [],
          orderBy: () => {
            abortController.abort();
            return emptyOrderedRows();
          },
        }),
      }),
    });

    const result = await sendMessage.handler(
      createContext({
        contextMatterIds: [activeWorkspaceId],
        request: new Request("http://localhost/v1/chat", {
          signal: abortController.signal,
        }),
        transaction: {
          query: {
            chatMessages: { findFirst: async () => null },
            chatThreadCompactions: { findFirst: async () => null },
            chatThreads: {
              findFirst: async () => ({
                ...OWN_PRIVATE_THREAD,
                chatModel: null,
                chatReasoningEffort: null,
                contextMatterIds: [],
                dataWorkspaceIds: [],
                id: threadId,
                messages: [],
                rollbackToken: null,
                title: "Existing thread",
                webSearchEnabled: false,
                workspaceId: null,
              }),
            },
            organizationSettings: { findFirst: async () => null },
          },
          select: withThreadNameReads(selectWithAbort),
          update,
        },
      }),
    );

    expect(result).toEqual({
      code: 400,
      response: { message: "Client disconnected before AI work started" },
    });
    expect(update).not.toHaveBeenCalled();
  });

  test("keeps an accepted turn running through a compaction preflight disconnect", async () => {
    const abortController = new AbortController();
    const turnUpdates: unknown[] = [];
    let turnClaimed = false;
    const selectWithThreadLock = () => ({
      from: () => ({
        innerJoin: () => ({ where: () => ({ limit: async () => [] }) }),
        where: () => ({
          for: async () => [LOCKED_THREAD],
          limit: async () => [],
          orderBy: emptyOrderedRows,
        }),
      }),
    });
    const insert = (table: unknown) => ({
      values: () =>
        table === chatTurns
          ? {
              onConflictDoNothing: () => ({
                returning: async () => [
                  {
                    id: turnId,
                    cancelRequestedAt: null,
                    organizationId,
                    userId,
                  },
                ],
              }),
            }
          : undefined,
    });
    const update = (table: unknown) => ({
      set: (values: unknown) => {
        turnUpdates.push(values);
        if (table === chatTurns) {
          if (
            typeof values === "object" &&
            values !== null &&
            "status" in values &&
            values.status === "running"
          ) {
            turnClaimed = true;
          }
          return {
            where: () => ({
              returning: async () => [
                { id: turnId, cancelRequestedAt: null, organizationId, userId },
              ],
            }),
          };
        }
        return { where: async () => undefined };
      },
    });

    const result = await sendMessage.handler(
      createContext({
        contextMatterIds: [],
        request: new Request("http://localhost/v1/chat", {
          signal: abortController.signal,
        }),
        transaction: {
          insert: withRunLogInsert(insert),
          query: {
            chatMessages: { findFirst: async () => null },
            // The compaction preflight reads the checkpoint once the turn is
            // claimed (the earlier read belongs to the history window), so
            // disconnecting there lands the abort inside the preflight.
            chatThreadCompactions: {
              findFirst: async () => {
                if (turnClaimed) {
                  abortController.abort();
                }
                return null;
              },
            },
            chatThreads: {
              findFirst: async () => ({
                ...OWN_PRIVATE_THREAD,
                chatModel: null,
                contextMatterIds: [],
                dataWorkspaceIds: [],
                id: threadId,
                messages: [],
                rollbackToken: null,
                title: "Existing thread",
                webSearchEnabled: false,
                workspaceId: null,
              }),
            },
            chatTurns: {
              findFirst: async ({ where }: { where?: { status?: unknown } }) =>
                asksForLiveTurn(where?.status) ? undefined : { id: turnId },
            },
            organizationSettings: { findFirst: async () => null },
          },
          select: withThreadNameReads(selectWithThreadLock),
          update: withRunLogUpdate(update),
        },
      }),
    );

    expect(result).toEqual({
      code: 500,
      response: { message: "Failed to discover chat connectors" },
    });
    expect(turnUpdates).toContainEqual(
      expect.objectContaining({
        failureCode: "connector-discovery",
        status: "failed",
      }),
    );
  });

  test("keeps an accepted turn running through a context preparation disconnect", async () => {
    const abortController = new AbortController();
    let safeDbTransaction = 0;
    let acceptanceTransaction: number | null = null;
    let claimTransaction: number | null = null;
    let organizationSettingsReads = 0;
    const findOrganizationSettings = mock(async () => {
      organizationSettingsReads += 1;
      if (organizationSettingsReads === 2) {
        abortController.abort();
      }
      return null;
    });
    const turnUpdates: unknown[] = [];
    const selectWithThreadLock = () => ({
      from: () => ({
        innerJoin: () => ({ where: () => ({ limit: async () => [] }) }),
        where: () => ({
          for: async () => [LOCKED_THREAD],
          limit: async () => [],
          orderBy: emptyOrderedRows,
        }),
      }),
    });
    const insert = (table: unknown) => ({
      values: () => {
        if (table !== chatTurns) {
          return undefined;
        }
        acceptanceTransaction = safeDbTransaction;
        return {
          onConflictDoNothing: () => ({
            returning: async () => [
              { id: turnId, cancelRequestedAt: null, organizationId, userId },
            ],
          }),
        };
      },
    });
    const update = (table: unknown) => ({
      set: (values: unknown) => {
        turnUpdates.push(values);
        if (table === chatTurns) {
          if (
            typeof values === "object" &&
            values !== null &&
            "status" in values &&
            values.status === "running"
          ) {
            claimTransaction = safeDbTransaction;
          }
          return {
            where: () => ({
              returning: async () => [
                { id: turnId, cancelRequestedAt: null, organizationId, userId },
              ],
            }),
          };
        }
        return { where: async () => undefined };
      },
    });

    const result = await sendMessage.handler(
      createContext({
        contextMatterIds: [],
        onSafeDbTransaction: () => {
          safeDbTransaction += 1;
        },
        request: new Request("http://localhost/v1/chat", {
          signal: abortController.signal,
        }),
        transaction: {
          insert: withRunLogInsert(insert),
          query: {
            chatMessages: { findFirst: async () => null },
            chatThreadCompactions: { findFirst: async () => null },
            chatThreads: {
              findFirst: async () => ({
                ...OWN_PRIVATE_THREAD,
                chatModel: null,
                contextMatterIds: [],
                dataWorkspaceIds: [],
                id: threadId,
                messages: [],
                rollbackToken: null,
                title: "Existing thread",
                webSearchEnabled: false,
                workspaceId: null,
              }),
            },
            chatTurns: {
              findFirst: async ({ where }: { where?: { status?: unknown } }) =>
                asksForLiveTurn(where?.status) ? undefined : { id: turnId },
            },
            organizationSettings: { findFirst: findOrganizationSettings },
          },
          select: withThreadNameReads(selectWithThreadLock),
          update: withRunLogUpdate(update),
        },
      }),
    );

    expect(result).toEqual({
      code: 500,
      response: { message: "Failed to discover chat connectors" },
    });
    expect(findOrganizationSettings).toHaveBeenCalledTimes(2);
    expect(acceptanceTransaction).not.toBeNull();
    expect(claimTransaction).toBe(acceptanceTransaction);
    expect(turnUpdates).toContainEqual(
      expect.objectContaining({
        failureCode: "connector-discovery",
        status: "failed",
      }),
    );
  });

  test("persists a reloadable assistant error when connector preflight fails", async () => {
    const insertedMessages: unknown[] = [];
    const turnUpdates: unknown[] = [];
    const selectWithThreadLock = () => ({
      from: () => ({
        innerJoin: () => ({ where: () => ({ limit: async () => [] }) }),
        where: () => ({
          for: async () => [LOCKED_THREAD],
          limit: async () => [],
          orderBy: emptyOrderedRows,
        }),
      }),
    });
    const insert = (table: unknown) => ({
      values: (values: unknown) => {
        if (table === chatTurns) {
          return {
            onConflictDoNothing: () => ({
              returning: async () => [
                { id: turnId, cancelRequestedAt: null, organizationId, userId },
              ],
            }),
          };
        }
        insertedMessages.push(values);
        return undefined;
      },
    });
    const update = (table: unknown) => ({
      set: (values: unknown) => {
        if (table === chatTurns) {
          turnUpdates.push(values);
          return {
            where: () => ({
              returning: async () => [
                { id: turnId, cancelRequestedAt: null, organizationId, userId },
              ],
            }),
          };
        }
        return { where: async () => undefined };
      },
    });

    const result = await sendMessage.handler(
      createContext({
        contextMatterIds: [],
        transaction: {
          insert: withRunLogInsert(insert),
          query: {
            chatMessages: { findFirst: async () => null },
            chatThreadCompactions: { findFirst: async () => null },
            chatThreads: {
              findFirst: async () => ({
                ...OWN_PRIVATE_THREAD,
                chatModel: null,
                contextMatterIds: [],
                dataWorkspaceIds: [],
                id: threadId,
                messages: [],
                rollbackToken: null,
                title: "Existing thread",
                webSearchEnabled: false,
                workspaceId: null,
              }),
            },
            chatTurns: {
              findFirst: async ({ where }: { where?: { status?: unknown } }) =>
                asksForLiveTurn(where?.status) ? undefined : { id: turnId },
            },
            organizationSettings: { findFirst: async () => null },
          },
          select: withThreadNameReads(selectWithThreadLock),
          update: withRunLogUpdate(update),
        },
      }),
    );

    expect(result).toEqual({
      code: 500,
      response: { message: "Failed to discover chat connectors" },
    });
    const persistedFailure = insertedMessages.at(-1);
    expect(persistedFailure).toEqual([
      expect.objectContaining({
        content: expect.objectContaining({
          data: [],
          metadata: { turnOutcome: { error: "unknown", type: "failed" } },
        }),
        role: "assistant",
      }),
    ]);
    expect(turnUpdates).toContainEqual(
      expect.objectContaining({
        failureCode: "connector-discovery",
        failureRetryable: true,
        status: "failed",
      }),
    );
    // The 500 is reported once, carrying the wrapper and the underlying
    // failure structurally — no message reaches the sink.
    expect(
      analytics.exceptions().map((event) => event.properties),
    ).toMatchObject([
      {
        "error.cause.class": "Error",
        "error.class": "HandlerError",
        route: "/v1/chat" satisfies ApiRoutePath,
      },
    ]);
  });

  test("rejects a taken run id before metered context compaction", async () => {
    const turnUpdates: unknown[] = [];
    const selectWithThreadLock = () => ({
      from: () => ({
        innerJoin: () => ({ where: () => ({ limit: async () => [] }) }),
        where: () => ({
          for: async () => [LOCKED_THREAD],
          limit: async () => [],
          orderBy: emptyOrderedRows,
        }),
      }),
    });
    const insert = (table: unknown) => ({
      values: () =>
        table === chatTurns
          ? {
              onConflictDoNothing: () => ({
                returning: async () => [
                  {
                    id: turnId,
                    cancelRequestedAt: null,
                    organizationId,
                    userId,
                  },
                ],
              }),
            }
          : undefined,
    });
    const update = (table: unknown) => ({
      set: (values: unknown) => {
        if (table === chatTurns) {
          turnUpdates.push(values);
          return {
            where: () => ({
              returning: async () => [
                { id: turnId, cancelRequestedAt: null, organizationId, userId },
              ],
            }),
          };
        }
        return { where: async () => undefined };
      },
    });
    const lookup = mock(async (statement: SQL) => {
      expect(new PgDialect().sqlToQuery(statement).sql).toContain(
        "chat_turn_run_id_taken",
      );
      return { rows: [{ taken: true }] };
    });
    compactMessagesForContextMock.mockClear();
    loadExternalMcpToolsForUserMock.mockClear();

    const result = await sendMessage.handler(
      createContext({
        contextMatterIds: [],
        transaction: {
          execute: withoutQueueHolds(lookup),
          insert: withRunLogInsert(insert),
          query: {
            chatMessages: { findFirst: async () => null },
            chatThreadCompactions: { findFirst: async () => null },
            chatThreads: {
              findFirst: async () => ({
                ...OWN_PRIVATE_THREAD,
                chatModel: null,
                contextMatterIds: [],
                dataWorkspaceIds: [],
                id: threadId,
                messages: [],
                rollbackToken: null,
                title: "Existing thread",
                webSearchEnabled: false,
                workspaceId: null,
              }),
            },
            chatTurns: {
              findFirst: async ({ where }: { where?: { status?: unknown } }) =>
                asksForLiveTurn(where?.status) ? undefined : { id: turnId },
            },
            organizationSettings: { findFirst: async () => null },
          },
          select: withThreadNameReads(selectWithThreadLock),
          update: withRunLogUpdate(update),
        },
      }),
    );

    expect(result).toEqual({
      code: 409,
      response: { message: "The run id already names another chat turn" },
    });
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(compactMessagesForContextMock).not.toHaveBeenCalled();
    expect(loadExternalMcpToolsForUserMock).not.toHaveBeenCalled();
    expect(turnUpdates).toContainEqual(
      expect.objectContaining({
        failureCode: "internal",
        failureRetryable: false,
        status: "failed",
      }),
    );
  });

  const refusalReasons = {
    busy: "busy",
    period_exhausted: "period_exhausted",
    daily_exhausted: "daily_exhausted",
    not_enabled: "not_enabled",
    not_on_plan: "not_on_plan",
    store_unavailable: "store_unavailable",
    configuration_incomplete: "configuration_incomplete",
    organization_state_unreadable: "organization_state_unreadable",
    lease_lost: "lease_lost",
    feature_disabled: "feature_disabled",
  } as const satisfies { [Reason in ActionAdmissionError["reason"]]: Reason };
  for (const reason of Object.values(refusalReasons)) {
    for (const phase of ["period", "context", "dispatch"] as const) {
      test(`${reason} ${phase} phase persists its canonical outcome before any provider work`, async () => {
        const refusalError =
          reason === "busy"
            ? new ActionAdmissionError({
                reason,
                message: "Admission refused",
                retryAfterMs: 1250,
              })
            : actionAdmissionErrorFor(reason, "Admission refused");
        const refusal = actionAdmissionRefusal(refusalError);
        const admission = new AbortController();
        const loseAdmission = () => admission.abort(refusalError);
        const turnUpdates: unknown[] = [];
        const selectWithThreadLock = () => ({
          from: () => ({
            innerJoin: () => ({ where: () => ({ limit: async () => [] }) }),
            where: () => ({
              for: async () => [LOCKED_THREAD],
              limit: async () => [],
              orderBy: emptyOrderedRows,
            }),
          }),
        });
        const insert = (table: unknown) => ({
          values: () =>
            table === chatTurns
              ? {
                  onConflictDoNothing: () => ({
                    returning: async () => [
                      {
                        id: turnId,
                        cancelRequestedAt: null,
                        organizationId,
                        userId,
                      },
                    ],
                  }),
                }
              : undefined,
        });
        const update = (table: unknown) => ({
          set: (values: unknown) => {
            if (table === chatTurns) {
              turnUpdates.push(values);
              if (
                phase === "dispatch" &&
                typeof values === "object" &&
                values !== null &&
                "leaseExpiresAt" in values &&
                "runId" in values
              ) {
                loseAdmission();
              }
              return {
                where: () => ({
                  returning: async () => [
                    {
                      id: turnId,
                      cancelRequestedAt: null,
                      organizationId,
                      userId,
                    },
                  ],
                }),
              };
            }
            return { where: async () => undefined };
          },
        });
        const lookup = mock(async (statement: SQL) => {
          expect(new PgDialect().sqlToQuery(statement).sql).toContain(
            "chat_turn_run_id_taken",
          );
          return { rows: [{ taken: false }] };
        });
        compactMessagesForContextMock.mockClear();
        loadExternalMcpToolsForUserMock.mockClear();

        let acquisitions = 0;
        let releases = 0;
        const insertedMessages: unknown[] = [];
        const loadTools = mock(async () => {
          if (phase === "context") {
            loseAdmission();
          }
          const close = async () => undefined;
          return {
            close,
            connectors: [],
            source: externalMcpToolsModule.createStellaMcpToolSource({
              closeClients: close,
              sourceTools: {},
            }),
            tools: asTestConnectorTools({}),
          };
        });
        const streamResponse = mock(streamChat);
        const refusedSend = createSendMessage({
          compactMessagesForContext: compactMessagesForContextMock,
          createRefRegistry: createChatRefRegistry,
          flushSearchRepairs: flushSearchRepairsMock,
          loadExternalMcpTools: loadTools,
          loadWebSearchProviders: loadWebSearchProvidersForOrgMock,
          rollbackSideEffects: rollbackUnpersistedChatSideEffectsMock,
          streamResponse,
          uploadMessageFiles: uploadMessageFilesWithRollbackMock,
          startAdmission: async (options) => {
            expect(options.mode).toBe("concurrency-only");
            acquisitions += 1;
            return Result.ok({
              signal: admission.signal,
              release: async () => {
                releases += 1;
              },
              modelAdmission: testModelAdmission(options.organizationId),
              reservePeriod: async (identity: AdmittedActionIdentity) => {
                expect(turnUpdates).toContainEqual({ runId: "run-test" });
                expect(identity).toEqual({
                  actionKind: "chat.send",
                  logicalPhaseId: JSON.stringify([turnId, "run-test"]),
                });
                if (phase !== "period") {
                  return Result.ok(undefined);
                }
                return Result.err(
                  new HandlerError({
                    ...refusal,
                  }),
                );
              },
            });
          },
        });
        const result = await refusedSend.handler(
          createContext({
            contextMatterIds: [],
            transaction: {
              execute: withoutQueueHolds(lookup),
              insert: withRunLogInsert((table) => {
                const original = insert(table);
                return {
                  values: (values: unknown) => {
                    if (table === chatMessages) {
                      insertedMessages.push(values);
                    }
                    return original.values();
                  },
                };
              }),
              query: {
                chatMessages: { findFirst: async () => null },
                chatThreadCompactions: { findFirst: async () => null },
                chatThreads: {
                  findFirst: async () => ({
                    ...OWN_PRIVATE_THREAD,
                    chatModel: null,
                    contextMatterIds: [],
                    dataWorkspaceIds: [],
                    id: threadId,
                    messages: [],
                    rollbackToken: null,
                    title: "Existing thread",
                    webSearchEnabled: false,
                    workspaceId: null,
                  }),
                },
                chatTurns: {
                  findFirst: async ({
                    where,
                  }: {
                    where?: { status?: unknown };
                  }) =>
                    asksForLiveTurn(where?.status) ? undefined : { id: turnId },
                },
                organizationSettings: { findFirst: async () => null },
              },
              select: withThreadNameReads(selectWithThreadLock),
              update: withRunLogUpdate(update),
            },
          }),
        );

        expect(result).toEqual({
          code: refusal.status,
          response: {
            message: refusal.message,
            code: refusal.code,
            retryable: refusal.retryable,
            hint: refusal.hint,
            ...(refusal.retryAfterMs === undefined
              ? {}
              : { retryAfterMs: refusal.retryAfterMs }),
            ...(refusal.contactUrl === undefined
              ? {}
              : { contactUrl: refusal.contactUrl }),
          },
        });
        expect(streamResponse).not.toHaveBeenCalled();
        expect(acquisitions).toBe(1);
        expect(releases).toBe(1);
        expect(insertedMessages).toHaveLength(2);
        const stored = structuredClone(insertedMessages).flat();
        expect(stored).toContainEqual(
          expect.objectContaining({
            role: "assistant",
            content: expect.objectContaining({
              metadata: expect.objectContaining({
                turnOutcome: { type: "failed", error: "unknown", refusal },
              }),
            }),
          }),
        );
        expect(lookup).toHaveBeenCalledTimes(1);
        expect(loadTools).toHaveBeenCalledTimes(phase === "period" ? 0 : 1);
        expect(turnUpdates).toContainEqual(
          expect.objectContaining({
            failureCode: "boundary-refusal",
            failureRetryable: false,
            status: "failed",
          }),
        );
      });
    }
  }

  test("an accepted detached turn reaches connector discovery and surfaces its failure", async () => {
    const abortController = new AbortController();
    const insertValues = mock(() => ({
      onConflictDoNothing: () => ({
        returning: async () => [
          { id: turnId, cancelRequestedAt: null, organizationId, userId },
        ],
      }),
    }));
    const updateWhere = mock(async () => {
      abortController.abort();
    });
    const selectWithThreadLock = () => ({
      from: () => ({
        innerJoin: () => ({ where: () => ({ limit: async () => [] }) }),
        where: () => ({
          for: async () => [LOCKED_THREAD],
          limit: async () => [],
          orderBy: emptyOrderedRows,
        }),
      }),
    });
    loadExternalMcpToolsForUserMock.mockClear();
    flushSearchRepairsMock.mockClear();

    const result = await sendMessage.handler(
      createContext({
        contextMatterIds: [],
        request: new Request("http://localhost/v1/chat", {
          signal: abortController.signal,
        }),
        transaction: {
          insert: withRunLogInsert(() => ({ values: insertValues })),
          query: {
            chatMessages: { findFirst: async () => null },
            chatThreadCompactions: { findFirst: async () => null },
            chatTurns: {
              findFirst: async ({ where }: { where?: { status?: unknown } }) =>
                asksForLiveTurn(where?.status) ? undefined : { id: turnId },
            },
            chatThreads: {
              findFirst: async () => ({
                ...OWN_PRIVATE_THREAD,
                chatModel: null,
                contextMatterIds: [],
                dataWorkspaceIds: [],
                id: threadId,
                messages: [],
                rollbackToken: null,
                title: "Existing thread",
                webSearchEnabled: false,
                workspaceId: null,
              }),
            },
            organizationSettings: { findFirst: async () => null },
          },
          select: withThreadNameReads(selectWithThreadLock),
          update: withRunLogUpdate((table: unknown) => {
            if (table === chatThreads) {
              return { set: () => ({ where: updateWhere }) };
            }
            if (table === chatTurns) {
              return {
                set: () => ({
                  where: () => ({
                    returning: async () => [
                      {
                        id: turnId,
                        cancelRequestedAt: null,
                        organizationId,
                        userId,
                      },
                    ],
                  }),
                }),
              };
            }
            throw new Error("Unexpected table update in chat send test");
          }),
        },
      }),
    );

    expect(result).toEqual({
      code: 500,
      response: { message: "Failed to discover chat connectors" },
    });
    // Turn acceptance, the user message, and the terminal failed
    // assistant message each persist their own row; the user-message
    // persist and the failure persist each touch the thread row once.
    expect(insertValues).toHaveBeenCalledTimes(3);
    expect(updateWhere).toHaveBeenCalledTimes(2);
    expect(flushSearchRepairsMock).toHaveBeenCalledWith([threadId]);
    expect(loadExternalMcpToolsForUserMock).toHaveBeenCalledTimes(1);
  });
});

describe("send message turn persistence", () => {
  test("preserves legal-hold details when attachment rollback is refused", async () => {
    const holdId = toSafeId<"legalHold">(
      "00000000-0000-0000-0000-000000000010",
    );
    uploadMessageFilesWithRollbackMock.mockImplementationOnce(async () =>
      Result.err(
        new LegalHoldActiveError({
          code: LEGAL_HOLD_ACTIVE,
          message: "An active legal hold prevents attachment rollback.",
          holds: [
            new LegalHoldRecord({
              id: holdId,
              placedAt: new Date("2026-01-01T00:00:00Z"),
              placedBy: "another-member",
              reason: "Preserve the supplier dispute record",
              scope: "matter",
              workspaceId: activeWorkspaceId,
              entityId: null,
            }),
          ],
        }),
      ),
    );

    const result = await sendMessage.handler(
      createContext({
        contextMatterIds: [],
        transaction: {
          query: {
            chatThreadCompactions: { findFirst: async () => null },
            chatThreads: {
              findFirst: async () => ({
                ...OWN_PRIVATE_THREAD,
                chatModel: null,
                chatReasoningEffort: null,
                contextMatterIds: [],
                dataWorkspaceIds: [],
                id: threadId,
                messages: [],
                rollbackToken: null,
                title: "Existing thread",
                webSearchEnabled: false,
                workspaceId: null,
              }),
            },
            organizationSettings: { findFirst: async () => null },
          },
          select: selectChatMessages,
        },
      }),
    );

    expect(result).toMatchObject({
      code: 409,
      response: {
        code: LEGAL_HOLD_ACTIVE,
        // The requesting owner reads the reason; see projection.test.ts for
        // the members who do not.
        issues: [
          { path: holdId, code: "matter" },
          {
            path: `${holdId}.reason`,
            code: LEGAL_HOLD_REASON_ISSUE_CODE,
            message: "Preserve the supplier dispute record",
          },
        ],
      },
    });
  });

  test("a rejected regeneration stores no files, so it rolls none back", async () => {
    uploadMessageFilesWithRollbackMock.mockClear();
    rollbackUnpersistedChatSideEffectsMock.mockClear();
    rollbackUnpersistedChatSideEffectsMock.mockImplementationOnce(async () =>
      Result.ok(),
    );

    const result = await sendMessage.handler(
      createContext({
        contextMatterIds: [],
        truncateAfterMessageId: messageId,
        turnIntent: CHAT_TURN_INTENT.regenerate,
        transaction: {
          query: {
            chatThreadCompactions: { findFirst: async () => null },
            chatThreads: {
              findFirst: async () => ({
                ...OWN_PRIVATE_THREAD,
                chatModel: null,
                chatReasoningEffort: null,
                contextMatterIds: [],
                dataWorkspaceIds: [],
                id: threadId,
                messages: [],
                rollbackToken: null,
                title: "Existing thread",
                webSearchEnabled: false,
                workspaceId: null,
              }),
            },
            organizationSettings: { findFirst: async () => null },
          },
          select: selectChatMessages,
        },
      }),
    );

    expect(result).toEqual({
      code: 400,
      response: {
        message: "Regeneration requires one unambiguous user-message target",
      },
    });
    expect(uploadMessageFilesWithRollbackMock).not.toHaveBeenCalled();
    expect(rollbackUnpersistedChatSideEffectsMock).toHaveBeenCalledWith(
      expect.objectContaining({ threadId, uploadedFiles: [] }),
    );
  });

  test("rolls back every uploaded file when a running turn rejects the message", async () => {
    const uploadedFile = {
      id: toSafeId<"userFile">("00000000-0000-0000-0000-000000000009"),
      s3Key: testFileKey("chat/thread/input.png"),
      thumbnailS3Key: "chat/thread/input-thumbnail.png",
      storedFor: {
        type: "message",
        messageId: toSafeId<"chatMessage">(
          "00000000-0000-0000-0000-000000000010",
        ),
      },
    } satisfies UploadedChatFile;
    uploadMessageFilesWithRollbackMock.mockImplementationOnce(
      async ({ message }) =>
        Result.ok({ message, uploadedFiles: [uploadedFile] }),
    );
    rollbackUnpersistedChatSideEffectsMock.mockClear();
    rollbackUnpersistedChatSideEffectsMock.mockImplementationOnce(async () =>
      Result.ok(),
    );
    // The history window reads the compaction checkpoint once while
    // hydrating the thread; the compaction preflight would read it again.
    // A rejected send must stop before that second read, i.e. before any
    // metered AI work.
    const HISTORY_WINDOW_CHECKPOINT_READS = 1;
    let compactionCheckpointReads = 0;

    const selectWithThreadLock = () => ({
      from: () => ({
        innerJoin: () => ({ where: () => ({ limit: async () => [] }) }),
        where: () => ({
          for: async () => [LOCKED_THREAD],
          limit: async () => [],
          orderBy: emptyOrderedRows,
        }),
      }),
    });

    const result = await sendMessage.handler(
      createContext({
        contextMatterIds: [],
        transaction: {
          query: {
            chatMessages: { findFirst: async () => null },
            chatThreadCompactions: {
              findFirst: async () => {
                compactionCheckpointReads += 1;
                return null;
              },
            },
            chatThreads: {
              findFirst: async () => ({
                ...OWN_PRIVATE_THREAD,
                chatModel: null,
                contextMatterIds: [],
                dataWorkspaceIds: [],
                id: threadId,
                messages: [],
                rollbackToken: null,
                title: "Existing thread",
                webSearchEnabled: false,
                workspaceId: null,
              }),
            },
            chatTurns: { findFirst: async () => ({ id: turnId }) },
            organizationSettings: { findFirst: async () => null },
          },
          select: withThreadNameReads(selectWithThreadLock),
          update: () => ({
            set: () => ({
              where: () => ({ returning: async () => [] }),
            }),
          }),
        },
      }),
    );

    expect(result).toEqual({
      code: 409,
      response: {
        code: CHAT_SEND_QUEUES_INSTEAD_CODE.turnRunning,
        message: "A chat turn is already running",
      },
    });
    expect(compactionCheckpointReads).toBe(HISTORY_WINDOW_CHECKPOINT_READS);
    expect(rollbackUnpersistedChatSideEffectsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId,
        uploadedFiles: [uploadedFile],
      }),
    );
  });
});

describe("assistant turn settlement", () => {
  type StreamChatProps = Parameters<typeof streamChat>[0];
  const assistantMessageId = toSafeId<"chatMessage">(
    "00000000-0000-0000-0000-00000000000a",
  );
  const completedMessage = (
    parts: PersistableChatMessage["parts"],
  ): PersistableTerminalAssistantMessage => ({
    ...toPersistableChatMessage({
      id: assistantMessageId,
      parts,
      role: "assistant",
    }),
    metadata: { turnOutcome: { type: "completed" } },
    role: "assistant",
  });
  const isAssistantRow = (values: unknown) =>
    Array.isArray(values) &&
    values.some(
      (row: unknown) =>
        typeof row === "object" &&
        row !== null &&
        "role" in row &&
        row.role === "assistant",
    );

  /**
   * Runs a send up to the provider dispatch, which is mocked to hand back the
   * stream's `onFinish` callback instead of streaming, so a test can drive
   * the settlement path with a chosen response message and fault.
   */
  const startStreamingTurn = async ({
    failAssistantInsertOnce = false,
    onSafeDbTransaction,
    connectableCount = 0,
    memberRole = sessionMemberRole("owner"),
    providerConfig = orgAIConfig,
  }: {
    connectableCount?: number;
    memberRole?: SendMessageCtx["memberRole"];
    providerConfig?: OrgAIConfig | null;
    failAssistantInsertOnce?: boolean;
    onSafeDbTransaction?: (() => void) | undefined;
  } = {}) => {
    let onFinish: StreamChatProps["onFinish"] | undefined;
    let providerPrompt: unknown;
    const connectorRows = Array.from(
      { length: connectableCount },
      (_, index) => ({
        slug: `source-${String(index).padStart(2, "0")}`,
        displayName: `Source ${index}`,
      }),
    );
    const connectorQuery = {
      from: () => connectorQuery,
      leftJoin: () => connectorQuery,
      where: () => connectorQuery,
      orderBy: () => connectorQuery,
      limit: async (limit: number) => connectorRows.slice(0, limit),
    };
    const turnUpdates: unknown[] = [];
    const streamResponse = mock(async (props: StreamChatProps) => {
      onFinish = props.onFinish;
      providerPrompt = props.systemUntrusted;
      if (connectableCount > 0) {
        expect(props.offer.tools).toHaveProperty("connect_connector");
        expect(props.offer.tools).toHaveProperty("list_connectable_connectors");
      }
      return {
        type: "streaming",
        response: new Response("", {
          headers: { "content-type": "text/event-stream" },
        }),
      } as const;
    });
    const send = createSendMessage({
      compactMessagesForContext: compactMessagesForContextMock,
      createRefRegistry: createChatRefRegistry,
      flushSearchRepairs: flushSearchRepairsMock,
      loadExternalMcpTools: loadExternalMcpToolsForUserMock,
      loadWebSearchProviders: loadWebSearchProvidersForOrgMock,
      rollbackSideEffects: rollbackUnpersistedChatSideEffectsMock,
      streamResponse,
      uploadMessageFiles: uploadMessageFilesWithRollbackMock,
    });
    externalMcpToolsLoadHook = () => {};
    let assistantInsertsFailed = 0;
    const selectWithThreadLock = () => ({
      from: () => ({
        innerJoin: () => ({ where: () => ({ limit: async () => [] }) }),
        where: () => ({
          for: async () => [LOCKED_THREAD],
          limit: async () => [],
          orderBy: emptyOrderedRows,
        }),
      }),
    });
    const insert = (table: unknown) => ({
      values: (values: unknown) => {
        if (table === chatTurns) {
          return {
            onConflictDoNothing: () => ({
              returning: async () => [
                { id: turnId, cancelRequestedAt: null, organizationId, userId },
              ],
            }),
          };
        }
        if (
          table === chatMessages &&
          failAssistantInsertOnce &&
          assistantInsertsFailed === 0 &&
          isAssistantRow(values)
        ) {
          assistantInsertsFailed += 1;
          throw new Error("chat_messages insert failed");
        }
        return undefined;
      },
    });
    const update = (table: unknown) => ({
      set: (values: unknown) => {
        if (table === chatTurns) {
          turnUpdates.push(values);
          return {
            where: () => ({
              returning: async () => [
                { cancelRequestedAt: null, id: turnId, organizationId, userId },
              ],
            }),
          };
        }
        return { where: async () => undefined };
      },
    });

    const context = createContext({
      contextMatterIds: [],
      onSafeDbTransaction,
      transaction: {
        selectDistinctOn: () => connectorQuery,
        insert: withRunLogInsert(insert),
        query: {
          chatMessages: { findFirst: async () => null },
          chatThreadCompactions: { findFirst: async () => null },
          chatThreads: {
            findFirst: async () => ({
              ...OWN_PRIVATE_THREAD,
              chatModel: null,
              contextMatterIds: [],
              dataWorkspaceIds: [],
              id: threadId,
              messages: [],
              rollbackToken: null,
              title: "Existing thread",
              webSearchEnabled: false,
              workspaceId: null,
            }),
          },
          chatTurns: {
            findFirst: async ({ where }: { where?: { status?: unknown } }) =>
              asksForLiveTurn(where?.status) ? undefined : { id: turnId },
          },
          organizationSettings: { findFirst: async () => null },
        },
        select: withThreadNameReads(selectWithThreadLock),
        update: withRunLogUpdate(update),
      },
    });
    const result = await send.handler({
      ...context,
      memberRole,
      getOrgAISettings: createTestOrgAISettingsGetter({
        orgAIConfig: providerConfig,
      }),
    });
    expect(streamResponse).toHaveBeenCalledTimes(1);
    if (onFinish === undefined) {
      throw new Error(
        `the send did not reach streaming: ${JSON.stringify(result)}`,
      );
    }
    return { onFinish, turnUpdates, providerPrompt, streamResponse };
  };

  test("an unrelated send proceeds with 21 connectable connectors and a bounded deterministic hint", async () => {
    const first = await startStreamingTurn({ connectableCount: 21 });
    const second = await startStreamingTurn({ connectableCount: 21 });
    expect(first.providerPrompt).toEqual(second.providerPrompt);
    const hint = JSON.stringify(first.providerPrompt);
    expect(hint).toContain("source-00");
    expect(hint).toContain("source-19");
    expect(hint).not.toContain("source-20");
    expect(hint).toContain("list_connectable_connectors");
    expect(first.turnUpdates).not.toContainEqual(
      expect.objectContaining({ status: "failed" }),
    );
  });

  test.each(
    Object.keys(roles)
      .filter(isMemberRole)
      .filter(
        (role) =>
          hasMemberPermission(sessionMemberRole(role), CHAT_TURN_PERMISSIONS) &&
          !hasMemberPermission(sessionMemberRole(role), {
            organizationSettings: ["update"],
          }),
      ),
  )(
    "a %s chat turn uses the default provider without settings access",
    async (role) => {
      testState.patchConfig({
        AI_PROVIDER: "openrouter",
        OPENROUTER_API_KEY: "test-instance-key",
        REQUIRE_PERSONAL_AI_KEY: false,
      });
      const memberRole = sessionMemberRole(role);
      expect(
        hasMemberPermission(memberRole, { organizationSettings: ["update"] }),
      ).toBe(false);
      const { onFinish, turnUpdates, streamResponse } =
        await startStreamingTurn({
          memberRole,
          providerConfig: null,
        });
      const dispatched = streamResponse.mock.calls.at(0)?.at(0);
      if (dispatched === undefined) {
        throw new Error("The chat turn did not dispatch a provider request");
      }
      if (dispatched.place.type !== "cloud") {
        throw new Error("The chat turn was not placed on stella's models");
      }
      const { models } = dispatched.place;
      expect(models.orgAIConfig).toBeNull();
      expect(
        getTanStackTextModelInfoForTask("chat", models.orgAIConfig, {
          dataClass: "customer",
          organizationId,
          modelTier: MANAGED_MODEL_TIER.standard,
        }),
      ).toMatchObject({ provider: "openrouter", keySource: "instance" });
      await onFinish({
        handedAnswer: undefined,
        outcome: { type: "completed" },
        responseMessage: completedMessage([
          { type: "text", content: "Completed response" },
        ]),
      });
      expect(turnUpdates).toContainEqual(
        expect.objectContaining({ status: "completed" }),
      );
    },
  );

  /** The rejection `onFinish` reports to the stream, captured as a value. */
  const settlementFailure = async (
    settle: Promise<unknown>,
  ): Promise<unknown> => {
    const settled = await Result.tryPromise({
      try: async () => await settle,
      catch: (cause) => cause,
    });
    return Result.isError(settled) ? settled.error : undefined;
  };

  const failedTurnUpdate = (failureCode: string) =>
    expect.objectContaining({
      failureCode,
      failureRetryable: true,
      status: "failed",
    }) as unknown;

  test("fails the turn when the run carries another owner's call", async () => {
    const { onFinish, turnUpdates } = await startStreamingTurn();
    const input = {
      analysis: "The side is not in the request.",
      questions: [{ question: "Which side are you on?", reason: "Tiers." }],
    };

    expect(
      await settlementFailure(
        onFinish({
          handedAnswer: undefined,
          outcome: { type: "completed" },
          responseMessage: completedMessage([
            {
              arguments: JSON.stringify(input),
              id: "call-foreign",
              input,
              metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "harness" },
              name: "ask-user",
              state: "input-complete",
              type: "tool-call",
            },
          ]),
        }),
      ),
    ).toMatchObject({
      message: "Generated chat tool parts are invalid",
      status: 500,
    });
    expect(turnUpdates).toContainEqual(failedTurnUpdate("persistence"));
  });

  test("fails the turn as a persistence failure when the assistant message cannot be written", async () => {
    const { onFinish, turnUpdates } = await startStreamingTurn({
      failAssistantInsertOnce: true,
    });

    expect(
      await settlementFailure(
        onFinish({
          handedAnswer: undefined,
          outcome: { type: "completed" },
          responseMessage: completedMessage([
            { content: "Done.", type: "text" },
          ]),
        }),
      ),
    ).toMatchObject({
      message: "Failed to persist assistant turn",
      status: 500,
    });
    expect(turnUpdates).toContainEqual(failedTurnUpdate("persistence"));
  });

  test("fails the turn when settlement throws instead of returning", async () => {
    let explodeNextTransaction = false;
    const { onFinish, turnUpdates } = await startStreamingTurn({
      onSafeDbTransaction: () => {
        if (!explodeNextTransaction) {
          return;
        }
        explodeNextTransaction = false;
        throw new Error("connection reset");
      },
    });
    explodeNextTransaction = true;

    expect(
      await settlementFailure(
        onFinish({
          handedAnswer: undefined,
          outcome: { type: "completed" },
          responseMessage: completedMessage([
            { content: "Done.", type: "text" },
          ]),
        }),
      ),
    ).toMatchObject({
      cause: expect.objectContaining({ message: "connection reset" }),
      message: "Failed to settle assistant turn",
      status: 500,
    });
    expect(turnUpdates).toContainEqual(failedTurnUpdate("internal"));
  });

  test("keeps a completed turn completed when a follow-up throws", async () => {
    let turnCompleted = (): boolean => false;
    let followUpFailures = 0;
    const { onFinish, turnUpdates } = await startStreamingTurn({
      // The first transaction after the turn row reads completed is a
      // follow-up's (the compaction mark), never the turn's settlement.
      onSafeDbTransaction: () => {
        if (!turnCompleted() || followUpFailures > 0) {
          return;
        }
        followUpFailures += 1;
        throw new Error("compaction mark failed");
      },
    });
    turnCompleted = () =>
      turnUpdates.some(
        (update) =>
          typeof update === "object" &&
          update !== null &&
          "status" in update &&
          update.status === "completed",
      );
    // Long enough to cross any model's compaction trigger, so the follow-up
    // writes the compaction mark.
    const longReply = Array.from({ length: 128 }, (_, index) => ({
      content: `${String(index)} ${"clause ".repeat(1200)}`,
      type: "text" as const,
    }));

    const failure = await settlementFailure(
      onFinish({
        handedAnswer: undefined,
        outcome: { type: "completed" },
        responseMessage: completedMessage(longReply),
      }),
    );

    // The fixture reached the fault: the follow-up's write threw.
    expect(followUpFailures).toBe(1);
    // The stored completion stays the turn's outcome.
    // The stored update holds SQL expressions, which do not serialize; the
    // status it wrote is the finding.
    const violations = violationsOf(
      CHAT_ORACLE.persistedTurnOutcome,
      turnUpdates.flatMap((update) =>
        typeof update === "object" &&
        update !== null &&
        "status" in update &&
        update.status === "failed"
          ? [{ status: update.status }]
          : [],
      ),
    );
    if (violations.length > 0) {
      panic(`The turn breaks an invariant: ${JSON.stringify(violations)}`);
    }
    expect(turnUpdates).toContainEqual(
      expect.objectContaining({ status: "completed" }),
    );
    expect(failure).toBeUndefined();
  });
});

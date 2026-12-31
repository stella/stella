import { panic, Result } from "better-result";
import { afterAll, describe, expect, test } from "bun:test";
import { and, eq, inArray } from "drizzle-orm";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import {
  CHAT_EDIT_APPLY_MODE,
  CHAT_INPUT_REFUSAL_CODE,
} from "@stll/api-contract";
import type { AIErrorKind } from "@stll/api-contract/ai-errors";
import {
  CHAT_COMMAND_ERROR_CODE,
  CHAT_COMMAND_ID_HEADER,
} from "@stll/api-contract/chat-command";
import type { ChatLocalRunDocument } from "@stll/api-contract/chat-local-run-document-call";
import {
  CHAT_QUEUE_ERROR_CODE,
  CHAT_QUEUE_HOLD_REASON,
  CHAT_QUEUE_SEND_REFUSAL,
  CHAT_SEND_QUEUES_INSTEAD_CODE,
} from "@stll/api-contract/chat-queue";
import { CHAT_RESPONSE_HEADER } from "@stll/api-contract/chat-response-headers";
import {
  CHAT_CLOUD_RUN_TARGET,
  CHAT_LOCAL_RUN_REFUSAL,
  chatCloudRunTarget,
  type ChatLocalRunTarget,
  type ChatRunPlace,
  chatRunPlaceOf,
  type ChatRunTarget,
} from "@stll/api-contract/chat-run-target";
import {
  CHAT_THREAD_EXPECTATION,
  CHAT_THREAD_PLACEHOLDER_TITLE,
} from "@stll/api-contract/chat-thread-state";
import {
  DESKTOP_RUNNER_APPROVAL_MODES,
  DESKTOP_RUNNER_FEATURE_ID,
  type DesktopRunnerApprovalMode,
  type DesktopRunnerHarnessReport,
  MAX_RUN_ATTACHMENTS,
} from "@stll/api-contract/desktop-runner";
import { CHAT_HISTORY_CHANGED_ERROR_CODE } from "@stll/api-contract/error";
import {
  DOCX_MIME_TYPE,
  PDF_MIME_TYPE,
  PLAIN_TEXT_MIME_TYPE,
} from "@stll/api-contract/mime-types";
import { SHAREPOINT_FILE_LINK_MODE } from "@stll/api-contract/sharepoint";
import { PdfFixture } from "@stll/pdf-engine/test-fixture";
import { createTestState } from "@stll/test-state";

import { user } from "@/api/db/auth-schema";
import type { SafeDb, ScopedDb } from "@/api/db/safe-db";
import {
  chatMessages,
  chatQueuedMessages,
  chatQueueHolds,
  chatRunOnUserChoices,
  chatThreads,
  chatTurns,
  entities,
  entityDeletionCleanupRequests,
  entityVersions,
  featureEnrolments,
  fields,
  organizationSettings,
  properties,
  sharepointConnections,
  sharepointFileLinks,
  userFiles,
} from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import { envBase } from "@/api/env-base";
import {
  createChatAttachmentPart,
  toPersistedChatMessageContentV3,
} from "@/api/handlers/chat/chat-message-parts";
import {
  chatSafePromptText,
  fitChatUntrustedPrompt,
} from "@/api/handlers/chat/chat-prompt";
import type { ChatSendRequest } from "@/api/handlers/chat/chat-schema";
import { readChatLimitResumeOnTx } from "@/api/handlers/chat/limit-reminder/limit-resume";
import getMessages from "@/api/handlers/chat/messages/list";
import { fixedPromptSection } from "@/api/handlers/chat/prompt-sections";
import { queuedSendBody } from "@/api/handlers/chat/queue/chat-queue-drain";
import {
  enqueueChatMessageOnTx,
  parseQueuedChatSend,
  readChatQueueOnTx,
  replaceQueuedChatMessageOnTx,
} from "@/api/handlers/chat/queue/chat-queue-store";
import {
  agentOnComputerReader,
  placeQueuedSend,
} from "@/api/handlers/chat/queue/queued-send-place";
import replaceQueuedChatMessage from "@/api/handlers/chat/queue/replace";
import { storeQueuedSend } from "@/api/handlers/chat/queue/store-queued-send";
import { localRunInstructions } from "@/api/handlers/chat/run-instructions";
import { createSendMessage } from "@/api/handlers/chat/send-message";
import {
  rollbackUnpersistedChatSideEffects,
  uploadMessageFilesWithRollback,
} from "@/api/handlers/chat/send-message-side-effects";
import { streamChat } from "@/api/handlers/chat/stream-chat";
import getThreads from "@/api/handlers/chat/threads/list";
import * as externalMcpToolsModule from "@/api/handlers/chat/tools/external-mcp-tools";
import type { ChatStreamPlace } from "@/api/handlers/chat/turn-stream-place";
import type { ChatMessage } from "@/api/handlers/chat/types";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import { createHttpApp } from "@/api/http/app";
import { routes } from "@/api/http/route";
import type { RouteDefinition } from "@/api/http/route";
import type { OrgAIConfig } from "@/api/lib/ai-config";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { answerChatQueueDoorbell } from "@/api/lib/chat/chat-queue-doorbell";
import { TENANT_ID_REDACTION_PLACEHOLDER } from "@/api/lib/chat/model-ingress-guard";
import { createChatRefRegistry } from "@/api/lib/chat/ref-registry";
import {
  chatRunTargetOf,
  resentTurnRunTarget,
  storedChatRunTarget,
} from "@/api/lib/chat/run-target";
import {
  holdChatQueueOnTx,
  releaseChatQueueOnTx,
} from "@/api/lib/db/chat-queue-gate";
import {
  createDesktopRunnerControl,
  fitsRunStartWireFrame,
} from "@/api/lib/desktop-runner/control";
import type {
  DesktopRunnerControl,
  PickedDesktop,
  StartLocalRunInput,
} from "@/api/lib/desktop-runner/control";
import {
  createLocalDoorbell,
  createLocalRunBell,
} from "@/api/lib/desktop-runner/doorbell";
import type { DesktopRunnerDb } from "@/api/lib/desktop-runner/store";
import { DatabaseError } from "@/api/lib/errors/tagged-errors";
import { buildFeatureAccessSnapshot } from "@/api/lib/feature-access/snapshot";
import { createUserFileKey } from "@/api/lib/file-key";
import { createFileKey } from "@/api/lib/files/utils";
import { FILE_SIZE_LIMIT_BYTES, LIMITS } from "@/api/lib/limits";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { toUserFileUrl } from "@/api/lib/user-files/types";
import { createChatStreamMock } from "@/api/tests/helpers/chat-stream-mock";
import { createFakeGraph } from "@/api/tests/helpers/fake-graph";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { createTestOrgAISettingsGetter } from "@/api/tests/helpers/handler-context";
import { interceptSafeDb } from "@/api/tests/helpers/intercept-safe-db";
import { minimalDocx } from "@/api/tests/helpers/minimal-docx";
import { withOutboundTestFetchInterceptor } from "@/api/tests/helpers/outbound-test-fetch";
import {
  connectSharepointMember,
  currentDocumentFile,
  documentVersionCount,
  importSharepointDocument,
  openDesktopEditSession,
} from "@/api/tests/helpers/sharepoint-documents";
import { serveForTest } from "@/api/tests/helpers/test-server";
import {
  asTestConnectorTools,
  asTestRaw,
} from "@/api/tests/helpers/test-tool-set";
import {
  driverScopedDb,
  testTransaction,
} from "@/api/tests/helpers/test-transaction";
import { webChatRunId } from "@/api/tests/helpers/web-chat-run-id";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

/**
 * A new chat whose member chose Codex on their computer: its first send
 * creates the thread on that target and hands the turn to the computer the
 * gateway picks, and a reload reads the same target back.
 */

const CODEX: ChatLocalRunTarget = {
  kind: "local",
  harness: "codex",
  model: "gpt-5-codex",
  approvals: "ask",
  reasoningEffort: null,
};

const CODEX_READY: DesktopRunnerHarnessReport & { id: "codex" } = {
  id: "codex",
  state: "ready",
  version: "0.50.0",
  capabilities: ["approvals"],
  approvalModes: ["ask"],
  models: [{ id: CODEX.model, label: "GPT-5 Codex", reasoningEfforts: [] }],
};

const DESKTOP_ID = Bun.randomUUIDv7();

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

const testState = createTestState({ file: import.meta.path, config: env });
const streamChatMock = createChatStreamMock();
const picks: { harness: string; userId: string }[] = [];
const starts: StartLocalRunInput[] = [];
/** The document each send let its run suggest changes to. */
const changeable: (ChatLocalRunDocument | null)[] = [];
let nextPickedDesktop: PickedDesktop = {
  type: "available",
  desktopId: DESKTOP_ID,
  harness: CODEX_READY,
  linkedFolders: [],
  approvedFolderIds: [],
  agentPermissionTypes: [],
};
const control = asTestRaw<DesktopRunnerControl>({
  pickDesktop: async ({
    owner,
    harness,
  }: Parameters<DesktopRunnerControl["pickDesktop"]>[0]) => {
    picks.push({ harness, userId: owner.userId });
    return await Promise.resolve(Result.ok(nextPickedDesktop));
  },
  readChatRunSession: async () =>
    await Promise.resolve(Result.ok({ type: "fresh" })),
  // Records what the run would start with; no computer takes it.
  startRun: async (input: StartLocalRunInput) => {
    starts.push(input);
    return await Promise.resolve(Result.ok({ type: "too_large" }));
  },
});

const sendDependencies = {
  // Summarising a long history asks a model, which no test here may do.
  compactMessagesForContext: async ({ messages }) =>
    await Promise.resolve({ messages, notice: null }),
  createRefRegistry: createChatRefRegistry,
  announceCommentsChange: () => undefined,
  flushSearchRepairs: async () => undefined,
  loadExternalMcpTools: async () => {
    const close = async () => undefined;
    return {
      close,
      connectors: [],
      source: externalMcpToolsModule.createStellaMcpToolSource({
        accounts: new Map(),
        closeClients: close,
        sourceTools: {},
      }),
      tools: asTestConnectorTools({}),
    };
  },
  loadWebSearchProviders: async () => ({
    urlFetcher: null,
    webSearchProvider: null,
  }),
  localRunRuntime: { control, runBell: createLocalRunBell() },
  // What the run's own MCP session lists is covered by
  // local-run-skills.integration.test.ts; here the run is a stub.
  loadLocalRunMcpTools: async ({ openDocument }) => {
    changeable.push(openDocument);
    return await Promise.resolve(
      Result.ok({ skillTools: [], stellaTools: new Set<string>() }),
    );
  },
  rollbackSideEffects: rollbackUnpersistedChatSideEffects,
  streamResponse: streamChatMock,
  uploadMessageFiles: uploadMessageFilesWithRollback,
} satisfies Parameters<typeof createSendMessage>[0];
const sendMessage = createSendMessage(sendDependencies);
type SendMessageCtx = Parameters<typeof sendMessage.handler>[0];

let testDb: TestDatabase;
let ids: TestIds;
let safeDb: ReturnType<typeof toSafeDbMock>;
let scopedDb: ScopedDb;
const threadIds: SafeId<"chatThread">[] = [];
let emailVerifiedBefore = false;

testState.beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
  scopedDb = driverScopedDb(
    createScopedDb(testDb, [ids.wsA1, ids.wsA2], ids.orgA, ids.userA1),
  );
  safeDb = toSafeDbMock(scopedDb);
  // A feature is offered only to a verified member, who turned this one on.
  const [member] = await testDb
    .select({ emailVerified: user.emailVerified })
    .from(user)
    .where(eq(user.id, ids.userA1));
  emailVerifiedBefore = member?.emailVerified ?? false;
  await testDb
    .update(user)
    .set({ emailVerified: true })
    .where(eq(user.id, ids.userA1));
  await testDb
    .insert(featureEnrolments)
    .values({
      featureId: DESKTOP_RUNNER_FEATURE_ID,
      organizationId: ids.orgA,
      userId: ids.userA1,
    })
    .onConflictDoNothing();
  // The organization may run chat turns on computers.
  testState.setConfig("API_FEATURE_ACCESS_GRANTS", {
    [DESKTOP_RUNNER_FEATURE_ID]: [
      { type: "organization", organizationId: ids.orgA },
    ],
  });
});

afterAll(async () => {
  if (threadIds.length > 0) {
    await testDb
      .delete(userFiles)
      .where(inArray(userFiles.threadId, threadIds));
    await testDb.delete(chatThreads).where(inArray(chatThreads.id, threadIds));
  }
  await testDb
    .delete(featureEnrolments)
    .where(
      and(
        eq(featureEnrolments.featureId, DESKTOP_RUNNER_FEATURE_ID),
        eq(featureEnrolments.organizationId, ids.orgA),
        eq(featureEnrolments.userId, ids.userA1),
      ),
    );
  await testDb
    .update(user)
    .set({ emailVerified: emailVerifiedBefore })
    .where(eq(user.id, ids.userA1));
  await releaseRlsFixture();
});

const newThreadId = () => {
  const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  threadIds.push(threadId);
  return threadId;
};

type AttachedPdf = { fileName: string; id: SafeId<"userFile"> };

const attachmentPart = ({ fileName, id }: AttachedPdf) =>
  createChatAttachmentPart({
    filename: fileName,
    mimeType: PDF_MIME_TYPE,
    url: toUserFileUrl(id),
  });

/** The first send of a new chat, as the composer posts it. */
const firstSend = (
  threadId: SafeId<"chatThread">,
  runTarget: ChatSendRequest["runTarget"],
  {
    attached = [],
    commandId,
    editApplyMode,
    expectedThread,
    messageId,
    opened,
    pinned = [],
    runId,
    runMode,
    shownPlace,
    text = "Run the tests",
  }: {
    /** The files the message carries, oldest first. */
    attached?: readonly AttachedPdf[];
    /** The member's command id, which the client sends on every retry. */
    commandId?: string;
    /** The edit mode the composer last used in stella's cloud. */
    editApplyMode?: ChatSendRequest["editApplyMode"];
    /** What the client holds of the chat. */
    expectedThread?: ChatSendRequest["expectedThread"];
    /** A retry resends its message under the first attempt's id. */
    messageId?: SafeId<"chatMessage">;
    /** The document open beside a chat of matter A1. */
    opened?: ChatSendRequest["activeFile"];
    /** The matters the member pinned to the chat. */
    pinned?: SafeId<"workspace">[];
    runId?: string;
    runMode?: "agent";
    /** Where the client showed the member that the chat runs. */
    shownPlace?: ChatRunPlace;
    text?: string;
  } = {},
): SendMessageCtx => {
  const message: ChatSendRequest["message"] = {
    id: messageId ?? toSafeId<"chatMessage">(Bun.randomUUIDv7()),
    parts: [{ content: text, type: "text" }, ...attached.map(attachmentPart)],
    role: "user",
  };
  const forwardedProps = {
    contextMatterIds: pinned,
    message,
    runId: runId ?? webChatRunId(),
    ...(runTarget === undefined ? {} : { runTarget }),
    ...(editApplyMode === undefined ? {} : { editApplyMode }),
    ...(expectedThread === undefined ? {} : { expectedThread }),
    ...(runMode === undefined ? {} : { runMode }),
    ...(shownPlace === undefined ? {} : { shownPlace }),
    sendMode: CHAT_SEND_MODE.rawOverride,
    threadId,
    ...(opened === undefined
      ? {}
      : { activeFile: opened, workspaceId: ids.wsA1 }),
  };
  return asTestRaw<SendMessageCtx>({
    body: {
      threadId,
      runId: forwardedProps.runId,
      state: {},
      messages: [message],
      tools: [],
      context: [],
      forwardedProps,
      data: forwardedProps,
    },
    createAuditRecorder: () => async () => undefined,
    getAccessibleWorkspaces: async () => [
      { id: ids.wsA1, status: "active" },
      { id: ids.wsA2, status: "active" },
    ],
    getActiveWorkspaceIds: async () => [ids.wsA1, ids.wsA2],
    getWorkspaceAccess: async (id: SafeId<"workspace">) =>
      opened !== undefined && id === ids.wsA1 ? { id, status: "active" } : null,
    memberRole: sessionMemberRole("owner"),
    getOrgAISettings: createTestOrgAISettingsGetter({ orgAIConfig }),
    pinServerValidatedWorkspaceId: () => false,
    recordAuditEvent: async () => undefined,
    request: new Request("http://localhost/v1/chat"),
    route: "/v1/chat" satisfies ApiRoutePath,
    headers:
      commandId === undefined ? {} : { [CHAT_COMMAND_ID_HEADER]: commandId },
    safeDb,
    scopedDb,
    set: { headers: {}, status: 200 },
    session: { activeOrganizationId: ids.orgA },
    user: { id: ids.userA1 },
    ...(opened === undefined ? {} : { workspaceId: ids.wsA1 }),
  });
};

/** What a reload of the thread reads as its run target. */
const storedRunTarget = async (threadId: SafeId<"chatThread">) => {
  const row = await testDb.query.chatThreads.findFirst({
    where: { id: { eq: threadId } },
    columns: { chatLocalRunTarget: true, chatCloudApprovals: true },
  });
  return row === undefined ? undefined : chatRunTargetOf(row);
};

/** The run a turn's place hands it to on the member's computer, if any. */
const computerRunOf = (place: ChatStreamPlace | undefined) =>
  place?.type === "computer" ? place.run : undefined;

/** The computer run the send handed its turn to, if any. */
const handedOff = () =>
  computerRunOf(
    asTestRaw<{ place: ChatStreamPlace }[][]>(streamChatMock.mock.calls)
      .at(-1)
      ?.at(0)?.place,
  );

/** The turn the thread stores, if the send was accepted. */
const storedTurnId = async (threadId: SafeId<"chatThread">) =>
  (
    await testDb
      .select({ id: chatTurns.id })
      .from(chatTurns)
      .where(eq(chatTurns.threadId, threadId))
  ).at(0)?.id;

describe("a message that says where its chat was shown to run", () => {
  const COMPUTER: ChatRunPlace = { kind: "local", harness: "codex" };
  const CLOUD: ChatRunPlace = { kind: "cloud" };
  const send = async (...args: Parameters<typeof firstSend>) =>
    await sendMessage.handler(firstSend(...args));
  const messageCount = async (threadId: SafeId<"chatThread">) =>
    await testDb.$count(chatMessages, eq(chatMessages.threadId, threadId));

  test.each([
    { runsOn: CODEX, elsewhere: CLOUD, here: COMPUTER },
    { runsOn: chatCloudRunTarget("ask"), elsewhere: COMPUTER, here: CLOUD },
  ])(
    "is refused once the chat runs on $runsOn.kind, and taken there when it says so",
    async ({ elsewhere, here, runsOn }) => {
      const threadId = newThreadId();
      await testDb.insert(chatThreads).values({
        id: threadId,
        organizationId: ids.orgA,
        userId: ids.userA1,
        title: CHAT_THREAD_PLACEHOLDER_TITLE,
        ...storedChatRunTarget(runsOn),
      });

      // Naming a target moves no chat its member was shown elsewhere either.
      for (const named of [undefined, CODEX, CHAT_CLOUD_RUN_TARGET]) {
        expect(
          await send(threadId, named, { shownPlace: elsewhere }),
        ).toMatchObject({
          code: 409,
          response: { code: CHAT_HISTORY_CHANGED_ERROR_CODE },
        });
      }
      expect(await messageCount(threadId)).toBe(0);
      expect(await storedRunTarget(threadId)).toEqual(runsOn);

      expect(
        await send(threadId, undefined, { shownPlace: here }),
      ).toBeInstanceOf(Response);
      expect(await messageCount(threadId)).toBeGreaterThan(0);
      expect(await storedRunTarget(threadId)).toEqual(runsOn);
    },
  );

  test("starts a chat nobody chose a place for where it was shown", async () => {
    const threadId = newThreadId();
    await send(threadId, CODEX, { shownPlace: COMPUTER });
    expect(await storedRunTarget(threadId)).toEqual(CODEX);
  });
});

describe("a new chat's first send bound for the member's computer", () => {
  test("creates the thread on that target and hands the turn to its run, which picks the computer", async () => {
    const threadId = newThreadId();
    picks.length = 0;
    streamChatMock.mockClear();

    const result = await sendMessage.handler(firstSend(threadId, CODEX));

    expect(result).toBeInstanceOf(Response);
    // Direct send checks routing once before acceptance so offline sends wait.
    expect(picks).toEqual([{ harness: "codex", userId: ids.userA1 }]);
    expect(handedOff()?.harness).toBe("codex");
    expect(await storedRunTarget(threadId)).toEqual(CODEX);
  });

  test("runs where the draft's Run on choice stored it, and the thread keeps it", async () => {
    const threadId = newThreadId();
    // The model menu's PATCH stores the choice on the draft's placeholder row
    // before the chat has a message (`update-thread-model.ts`).
    await testDb.insert(chatThreads).values({
      id: threadId,
      organizationId: ids.orgA,
      userId: ids.userA1,
      title: CHAT_THREAD_PLACEHOLDER_TITLE,
      workspaceId: null,
      contextMatterIds: [],
      dataWorkspaceIds: [],
      chatLocalRunTarget: CODEX,
    });
    picks.length = 0;
    streamChatMock.mockClear();

    const result = await sendMessage.handler(firstSend(threadId, CODEX));

    expect(result).toBeInstanceOf(Response);
    // Direct send checks routing once before acceptance so offline sends wait.
    expect(picks).toEqual([{ harness: "codex", userId: ids.userA1 }]);
    expect(handedOff()?.harness).toBe("codex");
    expect(await storedRunTarget(threadId)).toEqual(CODEX);
  });

  test("a first send without a target runs on stella and stores none", async () => {
    const threadId = newThreadId();
    picks.length = 0;
    streamChatMock.mockClear();

    const result = await sendMessage.handler(firstSend(threadId, undefined));

    expect(result).toBeInstanceOf(Response);
    expect(picks).toEqual([]);
    expect(handedOff()).toBeUndefined();
    expect(await storedRunTarget(threadId)).toEqual(CHAT_CLOUD_RUN_TARGET);
  });

  test("a first send on stella at another permission level stores that level", async () => {
    const threadId = newThreadId();
    streamChatMock.mockClear();
    const fullAuto = chatCloudRunTarget("full_auto");

    const result = await sendMessage.handler(firstSend(threadId, fullAuto));

    expect(result).toBeInstanceOf(Response);
    expect(handedOff()).toBeUndefined();
    // A later send that names no target, or a reload, runs at that level.
    expect(await storedRunTarget(threadId)).toEqual(fullAuto);
  });

  test("an answer names the turn once the send is accepted, a refusal included, and not before", async () => {
    // Refused before anything is stored: the request asks for the agent
    // sandbox and a computer at once.
    const refusedThread = newThreadId();
    const refused = firstSend(refusedThread, CODEX, { runMode: "agent" });
    await sendMessage.handler(refused);
    expect(refused.set.headers[CHAT_RESPONSE_HEADER.turnId]).toBeUndefined();
    expect(await storedTurnId(refusedThread)).toBeUndefined();

    // Accepted, then refused: its run id already names another chat's turn.
    const runId = webChatRunId();
    await sendMessage.handler(firstSend(newThreadId(), CODEX, { runId }));
    const takenThread = newThreadId();
    const taken = firstSend(takenThread, CODEX, { runId });
    await sendMessage.handler(taken);
    const turnId = await storedTurnId(takenThread);
    expect(turnId).toBeDefined();
    expect(taken.set.headers[CHAT_RESPONSE_HEADER.turnId]).toBe(turnId ?? "");
    expect(refused.set.headers[CHAT_RESPONSE_HEADER.turnLevel]).toBeUndefined();
    expect(taken.set.headers[CHAT_RESPONSE_HEADER.turnLevel]).toBe(
      CODEX.approvals,
    );
  });
});

type StoredDocumentOptions = {
  fileName: string;
  mimeType: string;
  sizeBytes?: number;
};

/** A stored document in matter A1, with the file its version holds. */
const storedDocument = async ({
  fileName,
  mimeType,
  sizeBytes = 2048,
}: StoredDocumentOptions) => {
  const document = {
    fileName,
    mimeType,
    entityId: toSafeId<"entity">(Bun.randomUUIDv7()),
    fieldId: toSafeId<"field">(Bun.randomUUIDv7()),
    fileId: Bun.randomUUIDv7(),
    propertyId: toSafeId<"property">(Bun.randomUUIDv7()),
    versionId: toSafeId<"entityVersion">(Bun.randomUUIDv7()),
  };
  await testDb.insert(properties).values({
    id: document.propertyId,
    workspaceId: ids.wsA1,
    name: "File",
    content: { version: 1, type: "file" },
    tool: { version: 1, type: "manual-input" },
    status: "fresh",
  });
  await testDb.insert(entities).values({
    id: document.entityId,
    workspaceId: ids.wsA1,
    kind: "document",
    name: "Lease",
  });
  await testDb.insert(entityVersions).values({
    id: document.versionId,
    entityId: document.entityId,
    workspaceId: ids.wsA1,
  });
  await testDb
    .update(entities)
    .set({ currentVersionId: document.versionId })
    .where(eq(entities.id, document.entityId));
  await testDb.insert(fields).values({
    id: document.fieldId,
    workspaceId: ids.wsA1,
    propertyId: document.propertyId,
    entityVersionId: document.versionId,
    content: {
      version: 1,
      type: "file",
      id: document.fileId,
      fileName,
      mimeType,
      sizeBytes,
      encrypted: false,
      sha256Hex: "a".repeat(64),
      pdfFileId: null,
    },
  });
  return document;
};

type StoredDocument = Awaited<ReturnType<typeof storedDocument>>;

type OpenedDocument = Pick<
  StoredDocument,
  "entityId" | "fieldId" | "fileName" | "mimeType"
>;

const sendWithOpen = async (
  document: OpenedDocument,
  runTarget: ChatSendRequest["runTarget"],
  {
    attached = [],
    editApplyMode,
    pinned,
    snapshot,
    threadId = newThreadId(),
  }: Pick<
    NonNullable<Parameters<typeof firstSend>[2]>,
    "attached" | "editApplyMode" | "pinned"
  > & {
    /** The text the open editor sends along. */
    snapshot?: NonNullable<ChatSendRequest["activeFile"]>["docxEditSnapshot"];
    threadId?: SafeId<"chatThread">;
  } = {},
) => {
  streamChatMock.mockClear();
  const result = await sendMessage.handler(
    firstSend(threadId, runTarget, {
      attached,
      ...(editApplyMode === undefined ? {} : { editApplyMode }),
      ...(pinned === undefined ? {} : { pinned }),
      opened: {
        entityId: document.entityId,
        fileFieldId: document.fieldId,
        fileName: document.fileName,
        supportsDocxEdits: document.mimeType === DOCX_MIME_TYPE,
        ...(snapshot === undefined ? {} : { docxEditSnapshot: snapshot }),
      },
    }),
  );
  return { call: streamChatMock.mock.calls.at(-1)?.at(0), result };
};

/** The files the run a send handed over starts with. */
const startedWith = async (
  call: Awaited<ReturnType<typeof sendWithOpen>>["call"],
) => {
  starts.length = 0;
  const { signal } = new AbortController();
  for await (const _chunk of computerRunOf(call?.place)?.stream({
    abortSignal: signal,
    chatRunId: "run-open-document",
    chatTurnId: toSafeId<"chatTurn">(Bun.randomUUIDv7()),
    handOverSignal: signal,
    historyTrimmed: false,
    instructions: "Answer the member.",
    messages: [{ role: "user", content: "Summarise the open lease" }],
    resume: undefined,
  }) ?? []) {
    // Drained: the run's start is what is read below.
  }
  return starts.map((start) => start.attachments.map((file) => file.path));
};

describe("a document open beside a chat bound for the member's computer", () => {
  const documents: StoredDocument[] = [];
  const stored = async (options: StoredDocumentOptions) => {
    const document = await storedDocument(options);
    documents.push(document);
    return document;
  };

  afterAll(async () => {
    await testDb.delete(entities).where(
      inArray(
        entities.id,
        documents.map(({ entityId }) => entityId),
      ),
    );
    await testDb.delete(properties).where(
      inArray(
        properties.id,
        documents.map(({ propertyId }) => propertyId),
      ),
    );
  });

  test("is copied into the run's folder and the prompt names its place there", async () => {
    const document = await stored({
      fileName: "Lease.docx",
      mimeType: DOCX_MIME_TYPE,
    });

    const { call, result } = await sendWithOpen(document, CODEX);

    expect(result).toBeInstanceOf(Response);
    const path = `attachments/${document.fileId}/Lease.docx`;
    expect(await startedWith(call)).toEqual([[path]]);
    expect(call?.systemUntrusted).toContain(`at \`${path}\``);
    // The run is served no tools here: none of the cloud chat's is named.
    expect(call?.systemUntrusted).not.toMatch(
      /execute_typescript|suggest_changes|ask-user|create-document/u,
    );
  });

  describe("sent with the automatic edits its member uses in the cloud", () => {
    const AUTOMATIC = {
      editApplyMode: CHAT_EDIT_APPLY_MODE.auto,
      snapshot: {
        blocks: [
          { id: "1A2B3C4D", kind: "paragraph" as const, text: "The lease." },
        ],
      },
    };
    const offeredFor = ({
      entityId,
      fieldId,
    }: Pick<OpenedDocument, "entityId" | "fieldId">) => ({
      workspaceId: ids.wsA1,
      entityId,
      fileFieldId: fieldId,
    });

    test("leaves changes for review while the desktop app has the document open", async () => {
      const document = await stored({
        fileName: "Lease.docx",
        mimeType: DOCX_MIME_TYPE,
      });
      await openDesktopEditSession({ testDb, ids }, document.entityId);
      changeable.length = 0;
      const { result } = await sendWithOpen(document, CODEX, AUTOMATIC);
      expect(result).toBeInstanceOf(Response);
      expect(changeable).toEqual([offeredFor(document)]);
    });

    test("is changeable only when the run's own matters include the document's", async () => {
      const document = await stored({
        fileName: "Lease.docx",
        mimeType: DOCX_MIME_TYPE,
      });
      const offeredWith = async (pinned: SafeId<"workspace">[]) => {
        changeable.length = 0;
        const { result } = await sendWithOpen(document, CODEX, {
          ...AUTOMATIC,
          pinned,
        });
        expect(result).toBeInstanceOf(Response);
        return [...changeable];
      };
      expect(await offeredWith([ids.wsA2])).toEqual([null]);
      expect(await offeredWith([ids.wsA1, ids.wsA2])).toEqual([
        offeredFor(document),
      ]);
      expect(await offeredWith([])).toEqual([offeredFor(document)]);
    });

    test("pulls no newer version of a linked document, as a cloud turn does", async () => {
      testState.setConfig("FEATURE_SHAREPOINT", true);
      testState.setConfig("FEATURE_SHAREPOINT_SYNC", true);
      const s3 = startFakeS3();
      const linked = { testDb, ids };
      await testDb
        .update(organizationSettings)
        .set({ sharepointConnectionEnabled: true })
        .where(eq(organizationSettings.organizationId, ids.orgA));
      await connectSharepointMember(linked, ids.userA1);
      const graph = createFakeGraph();
      const put = async (version: number) => {
        graph.put("b!leases", "01OPENLEASE", {
          eTag: `"{01OPENLEASE},${String(version)}"`,
          cTag: `"c:{01OPENLEASE},${String(version)}"`,
          bytes: await minimalDocx(
            `<w:p><w:r><w:t>The lease, ${String(version)}.</w:t></w:r></w:p>`,
          ),
          fileType: { extension: "docx", mimeType: DOCX_MIME_TYPE },
        });
      };
      await put(1);
      const imported = (
        await importSharepointDocument(linked, {
          graph,
          driveId: "b!leases",
          itemId: "01OPENLEASE",
          mode: SHAREPOINT_FILE_LINK_MODE.synced,
        })
      ).unwrap();
      if (imported.status !== "created") {
        s3.stop();
        return panic(`Seeding imported nothing: ${JSON.stringify(imported)}`);
      }
      const { entityId } = imported;
      const { versionId } = await currentDocumentFile(linked, entityId);
      const [field] = await testDb
        .select({ id: fields.id })
        .from(fields)
        .where(eq(fields.entityVersionId, versionId));
      const document = {
        entityId,
        fieldId: field?.id ?? panic("The document holds no file field"),
        fileName: "Lease.docx",
        mimeType: DOCX_MIME_TYPE,
      };
      const send = async (runTarget: ChatRunTarget | undefined) =>
        await withOutboundTestFetchInterceptor(
          async (input, init, delegate) =>
            new URL(input instanceof Request ? input.url : String(input))
              .hostname === "graph.microsoft.com"
              ? await graph.fetch(input, init)
              : await delegate(input, init),
          async () => await sendWithOpen(document, runTarget, AUTOMATIC),
        );
      try {
        await put(2);
        graph.requests.length = 0;
        changeable.length = 0;
        expect((await send(CODEX)).result).toBeInstanceOf(Response);
        expect(graph.requests).toEqual([]);
        expect(await documentVersionCount(linked, entityId)).toBe(1);
        expect(changeable).toEqual([offeredFor(document)]);

        expect((await send(undefined)).result).toBeInstanceOf(Response);
        expect(await documentVersionCount(linked, entityId)).toBe(2);
      } finally {
        await testDb
          .delete(sharepointFileLinks)
          .where(eq(sharepointFileLinks.entityId, entityId));
        await testDb.delete(entities).where(eq(entities.id, entityId));
        await testDb
          .delete(sharepointConnections)
          .where(eq(sharepointConnections.organizationId, ids.orgA));
        await testDb
          .update(organizationSettings)
          .set({ sharepointConnectionEnabled: false })
          .where(eq(organizationSettings.organizationId, ids.orgA));
        s3.stop();
      }
      return undefined;
    });
  });

  test("a scan is read from the folder, and only a cloud turn carries it in the message", async () => {
    const s3 = startFakeS3();
    try {
      const scan = await stored({
        fileName: "Signed lease.pdf",
        mimeType: PDF_MIME_TYPE,
      });
      const key = createFileKey({
        fileId: scan.fileId,
        mimeType: PDF_MIME_TYPE,
        organizationId: ids.orgA,
        workspaceId: ids.wsA1,
      });
      // The message of a run on the computer never holds the PDF, so one that
      // no message may hold does not stop the send.
      s3.put(envBase.S3_BUCKET, key, "%PDF-1.7\n%%EOF", PDF_MIME_TYPE);
      const inline = "is attached directly as a PDF";

      const local = await sendWithOpen(scan, CODEX);
      expect(local.result).toBeInstanceOf(Response);
      expect(await startedWith(local.call)).toEqual([
        [`attachments/${scan.fileId}/Signed lease.pdf`],
      ]);
      expect(JSON.stringify(local.call?.messages)).not.toContain(inline);

      const refused = await sendWithOpen(scan, undefined);
      expect(refused.result).toMatchObject({
        code: 422,
        response: { code: CHAT_INPUT_REFUSAL_CODE.pdfNotChecked },
      });

      const fixture = new PdfFixture();
      fixture.addPage();
      s3.put(envBase.S3_BUCKET, key, fixture.bytes(), PDF_MIME_TYPE);
      const cloud = await sendWithOpen(scan, undefined);
      expect(cloud.result).toBeInstanceOf(Response);
      expect(JSON.stringify(cloud.call?.messages)).toContain(inline);
    } finally {
      s3.stop();
    }
  });

  test("a chat with more files than fit beside it names exactly the files that are copied", async () => {
    const document = await stored({
      fileName: "Lease.docx",
      mimeType: DOCX_MIME_TYPE,
    });
    const exhibits = Array.from({ length: MAX_RUN_ATTACHMENTS }, (_, index) => {
      const id = toSafeId<"userFile">(Bun.randomUUIDv7());
      const fileName = `Exhibit ${String(index + 1)}.pdf`;
      return { fileName, id, path: `attachments/${id}/${fileName}` };
    });
    // An uploaded file belongs to its thread, which the draft already has.
    const threadId = newThreadId();
    await testDb.insert(chatThreads).values({
      id: threadId,
      organizationId: ids.orgA,
      userId: ids.userA1,
      title: CHAT_THREAD_PLACEHOLDER_TITLE,
      workspaceId: ids.wsA1,
      contextMatterIds: [],
      dataWorkspaceIds: [ids.wsA1],
      chatLocalRunTarget: CODEX,
    });
    await testDb.insert(userFiles).values(
      exhibits.map(({ fileName, id }) => ({
        id,
        threadId,
        userId: ids.userA1,
        fileName,
        mimeType: PDF_MIME_TYPE,
        sizeBytes: 2048,
        sha256Hex: "e".repeat(64),
        s3Key: createUserFileKey({
          fileId: id,
          mimeType: PDF_MIME_TYPE,
          organizationId: ids.orgA,
        }),
      })),
    );

    // The chat's earlier messages hold all but the last ones.
    const perMessage = LIMITS.chatContextFilesPerMessage;
    const earlier = exhibits.slice(0, -perMessage);
    const firstSentAt = Date.UTC(2026, 0, 5, 9);
    await testDb.insert(chatMessages).values(
      Array.from(
        { length: Math.ceil(earlier.length / perMessage) },
        (_, index) => {
          const message = (
            role: "assistant" | "user",
            minute: number,
            data: ChatMessage["parts"],
          ) => ({
            content: toPersistedChatMessageContentV3({ data }),
            createdAt: new Date(firstSentAt + minute * 60_000),
            id: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
            role,
            threadId,
            userId: ids.userA1,
            workspaceId: ids.wsA1,
          });
          return [
            message("user", 2 * index, [
              { type: "text", content: "These belong to the lease." },
              ...earlier
                .slice(index * perMessage, (index + 1) * perMessage)
                .map(attachmentPart),
            ]),
            message("assistant", 2 * index + 1, [
              { type: "text", content: "Noted." },
            ]),
          ];
        },
      ).flat(),
    );

    const { call, result } = await sendWithOpen(document, CODEX, {
      attached: exhibits.slice(-perMessage),
      threadId,
    });
    await testDb.delete(userFiles).where(eq(userFiles.threadId, threadId));

    expect(result).toBeInstanceOf(Response);
    const [started = []] = await startedWith(call);
    expect(started).toHaveLength(MAX_RUN_ATTACHMENTS);
    const [oldest, ...newer] = exhibits;
    expect(started.toSorted()).toEqual(
      [
        `attachments/${document.fileId}/Lease.docx`,
        ...newer.map(({ path }) => path),
      ].toSorted(),
    );
    const told = JSON.stringify(call?.messages);
    for (const { path } of newer) {
      expect(told).toContain(`is in your folder at ${path}.`);
    }
    expect(told).not.toContain(`is in your folder at ${oldest?.path ?? ""}.`);
    expect(told).toContain("was not copied for this turn");
  });

  test("a file too large to copy is named as not copied and the send goes on", async () => {
    const document = await stored({
      fileName: "Data room index.pdf",
      mimeType: PDF_MIME_TYPE,
      sizeBytes: FILE_SIZE_LIMIT_BYTES.chatContextFile + 1,
    });

    const { call, result } = await sendWithOpen(document, CODEX);

    expect(result).toBeInstanceOf(Response);
    expect(await startedWith(call)).toEqual([[]]);
    expect(call?.systemUntrusted).toContain("was not copied to your folder");
  });
});

/**
 * The send through the real `streamChat`, its guards included, up to the start
 * of the run, which no computer takes. `alsoNamed` is a matter the prompt of
 * that same turn names by id beside its own.
 */
const sendThroughStream = async (
  options: Parameters<typeof firstSend>[2],
  {
    alsoNamed,
    runTarget = CODEX,
    runtime = sendDependencies.localRunRuntime,
  }: {
    alsoNamed?: SafeId<"workspace">;
    runTarget?: ChatRunTarget;
    runtime?: typeof sendDependencies.localRunRuntime;
  } = {},
) => {
  const refusals: unknown[] = [];
  const settled: Promise<unknown>[] = [];
  const prompts: string[] = [];
  const streaming = createSendMessage({
    ...sendDependencies,
    localRunRuntime: runtime,
    streamResponse: async (props) => {
      settled.push(props.run.settled);
      const systemUntrusted =
        alsoNamed === undefined
          ? props.systemUntrusted
          : fitChatUntrustedPrompt({
              maxChars: Number.POSITIVE_INFINITY,
              parts: [
                fixedPromptSection(
                  "requestedSkills",
                  props.systemUntrusted.trimStart(),
                ),
                fixedPromptSection(
                  "matterScope",
                  `The matter with id ${alsoNamed}.`,
                ),
              ],
              safeLayers: props.systemSafe,
            });
      prompts.push(`${chatSafePromptText(props.systemSafe)}${systemUntrusted}`);
      const streamed = await Result.tryPromise({
        try: async () => await streamChat({ ...props, systemUntrusted }),
        catch: (error) => error,
      });
      if (Result.isError(streamed)) {
        refusals.push(streamed.error);
        throw streamed.error;
      }
      return streamed.value;
    },
  });
  starts.length = 0;
  const answered = await Result.tryPromise({
    try: async () =>
      await streaming.handler(firstSend(newThreadId(), runTarget, options)),
    catch: (error) => error,
  });
  const streamedText =
    Result.isOk(answered) && answered.value instanceof Response
      ? await answered.value.text()
      : "";
  await Promise.all(settled);
  return { prompts, refusals, started: [...starts], streamedText };
};

/** A lease of numbered clauses, each about as long as a listed one may be. */
const longLease = (paragraphs: number) =>
  Array.from({ length: paragraphs }, (_, index) => ({
    id: `p-${String(index + 1)}`,
    kind: "paragraph" as const,
    text: `${String(index + 1)}. ${"The Tenant shall keep the Premises in good repair and shall not assign, underlet or part with possession of them without the Landlord's prior written consent. ".repeat(7)}`,
  }));

/** The JSON list a prompt shows under a label. */
const listedBlocks = (instructions: string, label: string): unknown => {
  const [, afterLabel = ""] = instructions.split(`${label}:\n\`\`\`json\n`);
  return JSON.parse(afterLabel.slice(0, afterLabel.indexOf("\n```")));
};

describe("a long document open beside a chat bound for the member's computer", () => {
  test("is listed as far as the run's instructions hold it, and the run starts", async () => {
    const document = await storedDocument({
      fileName: "Lease.docx",
      mimeType: DOCX_MIME_TYPE,
    });
    const realControl = createDesktopRunnerControl({
      db: asTestRaw<DesktopRunnerDb>(testDb),
      doorbell: createLocalDoorbell(),
    });

    const { prompts, refusals, started, streamedText } =
      await sendThroughStream(
        {
          opened: {
            entityId: document.entityId,
            fileFieldId: document.fieldId,
            fileName: document.fileName,
            supportsDocxEdits: true,
            docxEditSnapshot: { blocks: longLease(620) },
          },
        },
        {
          runtime: {
            ...sendDependencies.localRunRuntime,
            control: asTestRaw<DesktopRunnerControl>({
              ...sendDependencies.localRunRuntime.control,
              startRun: async (input: StartLocalRunInput) => {
                starts.push(input);
                return await realControl.startRun(input);
              },
            }),
          },
        },
      );

    expect(refusals).toEqual([]);
    const [start] = started;
    if (start === undefined) {
      panic("The send started no run");
    }
    expect(fitsRunStartWireFrame(start)).toBe(true);
    // The prompt was fitted to the room this builder leaves it.
    expect([start.instructions]).toEqual(prompts.map(localRunInstructions));
    // The store knows no such computer: the run's own reason, not the frame's.
    expect(streamedText).toContain(
      `"code":"${"local_runner_no_computer" satisfies AIErrorKind}"`,
    );
    const listed = listedBlocks(start.instructions, "Open document blocks");
    const count = Array.isArray(listed) ? listed.length : 0;
    expect(count).toBeGreaterThan(20);
    expect(start.instructions).toContain(
      `the list holds its first ${String(count)} of 620 paragraphs`,
    );

    await testDb.delete(entities).where(eq(entities.id, document.entityId));
    await testDb
      .delete(properties)
      .where(eq(properties.id, document.propertyId));
  });
});

describe("the matters a prompt names by id to a run on the member's computer", () => {
  test("are the chat's own, with a document of it open, and no other the member can open", async () => {
    const document = await storedDocument({
      fileName: "Lease.docx",
      mimeType: DOCX_MIME_TYPE,
    });
    const options = {
      opened: {
        entityId: document.entityId,
        fileFieldId: document.fieldId,
        fileName: document.fileName,
        supportsDocxEdits: true,
      },
    };

    const { refusals, started } = await sendThroughStream(options);
    expect(refusals).toEqual([]);
    expect(started.map(({ instructions }) => instructions)).toEqual([
      expect.stringContaining(`in the matter with id ${ids.wsA1}`),
    ]);

    const widened = await sendThroughStream(options, { alsoNamed: ids.wsA2 });
    expect(widened.refusals).toEqual([
      expect.objectContaining({
        message: "Model-bound system-prompt embeds a tenant workspace id",
      }),
    ]);
    expect(widened.started).toEqual([]);

    await testDb.delete(entities).where(eq(entities.id, document.entityId));
    await testDb
      .delete(properties)
      .where(eq(properties.id, document.propertyId));
  });

  test("are the pinned ones, and no other the member can open", async () => {
    const options = {
      pinned: [ids.wsA1],
      text: `Compare matter ${ids.wsA1} with matter ${ids.wsA2}`,
    };

    const { refusals, started } = await sendThroughStream(options);
    expect(refusals).toEqual([]);
    expect(started.map(({ instructions }) => instructions)).toEqual([
      expect.stringContaining(`to these matter ids: "${ids.wsA1}"`),
    ]);
    // Its messages follow the same rule: an id outside the scope is redacted.
    const sent = JSON.stringify(started.map(({ messages }) => messages));
    expect(sent).toContain(
      `Compare matter ${ids.wsA1} with matter ${TENANT_ID_REDACTION_PLACEHOLDER}`,
    );
    expect(sent).not.toContain(ids.wsA2);

    const widened = await sendThroughStream(options, { alsoNamed: ids.wsA2 });
    expect(widened.refusals).toHaveLength(1);
    expect(widened.started).toEqual([]);
  });

  test("are none for one of stella's models, the pinned matter included", async () => {
    const { refusals } = await sendThroughStream(
      { pinned: [ids.wsA1] },
      { alsoNamed: ids.wsA1, runTarget: CHAT_CLOUD_RUN_TARGET },
    );
    expect(refusals).toEqual([
      expect.objectContaining({
        message: "Model-bound system-prompt embeds a tenant workspace id",
      }),
    ]);
  });
});

describe("a send retried under its command id after a lost answer", () => {
  // One send path for both targets: the retry learns its first attempt's
  // turn whether that turn runs on stella or on the member's computer.
  const targets: [string, ChatRunTarget][] = [
    ["stella's cloud model", CHAT_CLOUD_RUN_TARGET],
    ["the member's computer", CODEX],
  ];
  test.each(targets)(
    "on %s is answered with the first attempt's turn and hands over no other",
    async (_target, runTarget) => {
      const threadId = newThreadId();
      const commandId = Bun.randomUUIDv7();
      const messageId = toSafeId<"chatMessage">(Bun.randomUUIDv7());
      const runId = `run-${messageId}`;
      streamChatMock.mockClear();

      const first = firstSend(threadId, runTarget, {
        commandId,
        messageId,
        runId,
      });
      expect(await sendMessage.handler(first)).toBeInstanceOf(Response);
      const turnId = await storedTurnId(threadId);
      expect(turnId).toBeDefined();
      expect(first.set.headers[CHAT_RESPONSE_HEADER.turnId]).toBe(turnId ?? "");
      expect(handedOff()?.harness).toBe(
        runTarget.kind === "local" ? runTarget.harness : undefined,
      );

      const retry = firstSend(threadId, runTarget, {
        commandId,
        messageId,
        runId,
      });
      expect(await sendMessage.handler(retry)).toMatchObject({
        code: 409,
        response: { code: CHAT_COMMAND_ERROR_CODE.replayed },
      });
      expect(retry.set.headers[CHAT_RESPONSE_HEADER.turnId]).toBe(turnId ?? "");
      // Nothing ran again: one turn, handed to its run once.
      expect(streamChatMock).toHaveBeenCalledTimes(1);
      expect(
        await testDb
          .select({ id: chatTurns.id })
          .from(chatTurns)
          .where(eq(chatTurns.threadId, threadId)),
      ).toHaveLength(1);
      expect(await storedRunTarget(threadId)).toEqual(runTarget);
    },
  );
});

describe("where the read of a thread says its next turn runs", () => {
  type ReadCtx = Parameters<typeof getMessages.handler>[0];

  /** The member chose the cloud last, so no computer is asked about. */
  const readTarget = async (threadId: SafeId<"chatThread">) => {
    let transactions = 0;
    const countedSafeDb = asTestRaw<SafeDb>(
      async (...args: Parameters<SafeDb>) => {
        transactions += 1;
        return await safeDb(...args);
      },
    );
    const page = await getMessages.handler(
      asTestRaw<ReadCtx>({
        getOrgAISettings: createTestOrgAISettingsGetter({ orgAIConfig }),
        getWorkspaceAccess: async () => null,
        memberRole: sessionMemberRole("owner"),
        params: { threadId },
        query: { allowMissingThread: true, placeChoice: "offered" },
        request: new Request("http://localhost/v1/chat/threads/messages"),
        route: "/v1/chat/threads/:threadId/messages" satisfies ApiRoutePath,
        safeDb: countedSafeDb,
        session: { activeOrganizationId: ids.orgA },
        user: { id: ids.userA1 },
      }),
    );
    if (!("runTargetSource" in page)) {
      return panic("The thread was not read");
    }
    // Every page that shows a chat asks this, so it stays one transaction.
    expect(transactions).toBe(1);
    return { runTarget: page.runTarget, source: page.runTargetSource };
  };

  testState.beforeAll(async () => {
    await testDb.insert(chatRunOnUserChoices).values({
      organizationId: ids.orgA,
      userId: ids.userA1,
      lastRunOn: { kind: "cloud" },
    });
  });
  afterAll(async () => {
    await testDb.delete(chatRunOnUserChoices);
  });

  const emptyThread = async (
    stored: Partial<ReturnType<typeof storedChatRunTarget>>,
  ) => {
    const threadId = newThreadId();
    await testDb.insert(chatThreads).values({
      id: threadId,
      organizationId: ids.orgA,
      userId: ids.userA1,
      title: CHAT_THREAD_PLACEHOLDER_TITLE,
      workspaceId: null,
      contextMatterIds: [],
      dataWorkspaceIds: [],
      ...stored,
    });
    return threadId;
  };

  test("is where a new chat starts, while it holds no message and no choice", async () => {
    const start = {
      runTarget: CHAT_CLOUD_RUN_TARGET,
      source: "last_choice",
    } as const;
    expect(await readTarget(newThreadId())).toEqual(start);
    expect(await readTarget(await emptyThread({}))).toEqual(start);
  });

  test("is the choice stored for it, the cloud included", async () => {
    for (const target of [CODEX, CHAT_CLOUD_RUN_TARGET]) {
      const threadId = await emptyThread(storedChatRunTarget(target));
      expect(await readTarget(threadId)).toEqual({
        runTarget: target,
        source: "chat",
      });
    }
  });

  test("is its own place once it holds a message", async () => {
    const threadId = newThreadId();
    await sendMessage.handler(firstSend(threadId, CHAT_CLOUD_RUN_TARGET));
    expect(await readTarget(threadId)).toEqual({
      runTarget: CHAT_CLOUD_RUN_TARGET,
      source: "chat",
    });
  });
});

describe("a send to a thread that runs on the member's computer", () => {
  /** A thread whose Run on choice is Codex on the member's computer. */
  const threadOnCodex = async () => {
    const threadId = newThreadId();
    await testDb.insert(chatThreads).values({
      id: threadId,
      organizationId: ids.orgA,
      userId: ids.userA1,
      title: CHAT_THREAD_PLACEHOLDER_TITLE,
      workspaceId: null,
      contextMatterIds: [],
      dataWorkspaceIds: [],
      chatLocalRunTarget: CODEX,
    });
    picks.length = 0;
    streamChatMock.mockClear();
    return threadId;
  };

  test("runs on the thread's computer when it names no target, as the phone sends it", async () => {
    const threadId = await threadOnCodex();

    const result = await sendMessage.handler(firstSend(threadId, undefined));

    expect(result).toBeInstanceOf(Response);
    expect(handedOff()?.harness).toBe("codex");
    expect(await storedRunTarget(threadId)).toEqual(CODEX);
  });

  test("runs on stella when it names stella, and the thread keeps its choice", async () => {
    const threadId = await threadOnCodex();

    const result = await sendMessage.handler(
      firstSend(threadId, CHAT_CLOUD_RUN_TARGET),
    );

    expect(result).toBeInstanceOf(Response);
    expect(handedOff()).toBeUndefined();
    expect(await storedRunTarget(threadId)).toEqual(CODEX);
  });
});

describe("a direct send bound for an offline computer", () => {
  /** What a client receives: the handler's answer as the HTTP layer sends it. */
  const answerOverHttp = async (route: RouteDefinition): Promise<Response> => {
    const server = serveForTest(
      createHttpApp({
        middleware: [],
        routes: routes({ "/v1/chat": { POST: route } }),
      }),
    );
    try {
      const response = await server.fetch("http://localhost/v1/chat", {
        method: "POST",
      });
      return new Response(await response.text(), response);
    } finally {
      await server.stop();
    }
  };

  const sendOverHttp = async (request: SendMessageCtx): Promise<Response> =>
    await answerOverHttp({
      access: "public",
      config: sendMessage.config,
      run: async () => await sendMessage.handler(request),
    });

  const withComputerOffline = async <T>(run: () => Promise<T>): Promise<T> => {
    const previous = nextPickedDesktop;
    nextPickedDesktop = { type: "no_computer" };
    try {
      return await run();
    } finally {
      nextPickedDesktop = previous;
    }
  };

  const queuedIn = async (threadId: SafeId<"chatThread">) =>
    await testDb
      .select({
        id: chatQueuedMessages.id,
        acceptedApprovals: chatQueuedMessages.acceptedApprovals,
        request: chatQueuedMessages.request,
        revision: chatQueuedMessages.revision,
        uploadedFileIds: chatQueuedMessages.uploadedFileIds,
      })
      .from(chatQueuedMessages)
      .where(eq(chatQueuedMessages.threadId, threadId))
      .orderBy(chatQueuedMessages.position);

  /** The member's computer, its agent offering `approvalModes`. */
  const computerOffering =
    (approvalModes: readonly DesktopRunnerApprovalMode[]) => async () =>
      await Promise.resolve(
        Result.ok([
          {
            desktopId: DESKTOP_ID,
            appVersion: "1.0.0",
            connected: true,
            lastSeenAt: new Date(0),
            harnesses: [{ ...CODEX_READY, approvalModes: [...approvalModes] }],
            linkedFolders: [],
            approvedFolderIds: [],
          },
        ]),
      );

  /**
   * What the queue's sender does once the computer is back: the message is
   * placed as the drain places it, by what the thread stores by then.
   */
  const sendFromQueue = async (threadId: SafeId<"chatThread">) => {
    const [queued] = await queuedIn(threadId);
    const id = queued?.id ?? panic("No message was queued");
    const send = parseQueuedChatSend(queued?.request);
    await testDb.transaction(async (tx) => {
      await releaseChatQueueOnTx({ threadId, tx: testTransaction(tx) });
    });
    const base = firstSend(threadId, CODEX, { opened: send.activeFile });
    const owner = { organizationId: ids.orgA, userId: ids.userA1 };
    const place = (
      await placeQueuedSend({
        accepted: queued?.acceptedApprovals ?? null,
        caller: {
          featureAccessSnapshot: buildFeatureAccessSnapshot({
            ...owner,
            identity: { email: "member@example.test", emailVerified: true },
            enrolments: [{ ...owner, featureId: DESKTOP_RUNNER_FEATURE_ID }],
          }),
          safeDb,
        },
        owner,
        readApprovalCeiling: async () =>
          await Promise.resolve(Result.ok("full_auto" as const)),
        // Every level, so nothing but the message's place limits it.
        readMemberRunners: computerOffering(DESKTOP_RUNNER_APPROVAL_MODES),
        send,
        shownPlace: send.shownPlace,
        thread:
          (await storedRunTarget(threadId)) ?? panic("The chat is not stored"),
      })
    ).unwrap();
    const placement =
      place.type === "placed"
        ? place.placement
        : panic(`The message was not placed: ${place.type}`);
    const body = queuedSendBody(send, threadId);
    if (!body.success) {
      return panic("The queued message is no request");
    }
    const answer = await sendMessage.handler(
      asTestRaw<SendMessageCtx>({
        ...base,
        body: body.output,
        session: {
          activeOrganizationId: ids.orgA,
          serverStartedTurn: {
            type: "queue",
            queuedMessageId: id,
            revision: queued?.revision ?? 0,
            placement,
            onPlaceChanged: () => undefined,
          },
        },
      }),
    );
    return { answer, placed: placement.runTarget };
  };

  /** The send with a file attached, as the composer uploads it. */
  const withUploadedLease = (request: SendMessageCtx): SendMessageCtx => {
    const message = {
      ...request.body.forwardedProps.message,
      parts: [
        ...request.body.forwardedProps.message.parts,
        createChatAttachmentPart({
          filename: "lease.txt",
          mimeType: PLAIN_TEXT_MIME_TYPE,
          url: `data:${PLAIN_TEXT_MIME_TYPE};base64,${Buffer.from("Lease of office space").toString("base64")}`,
        }),
      ],
    };
    const forwardedProps = { ...request.body.forwardedProps, message };
    return asTestRaw<SendMessageCtx>({
      ...request,
      body: {
        ...request.body,
        messages: [message],
        data: forwardedProps,
        forwardedProps,
      },
    });
  };

  /** The ids in the member's chat history, as every client lists it. */
  const listedThreadIds = async () => {
    const listed = await getThreads.handler(
      asTestRaw<Parameters<typeof getThreads.handler>[0]>({
        memberRole: sessionMemberRole("owner"),
        query: { limit: 100 },
        request: new Request("http://localhost/v1/chat/threads"),
        route: "/v1/chat/threads" satisfies ApiRoutePath,
        safeDb,
        session: { activeOrganizationId: ids.orgA },
        user: { id: ids.userA1 },
      }),
    );
    return "code" in listed
      ? panic("The chat history could not be read")
      : listed.global.map(({ id }) => id);
  };

  test("holds the first message of a new chat with 202, persists thread target, and starts no turn", async () => {
    await withComputerOffline(async () => {
      const threadId = newThreadId();
      streamChatMock.mockClear();
      const firstRequest = firstSend(threadId, CODEX);

      const result = await sendOverHttp(firstRequest);

      expect(result.status).toBe(202);
      expect(result.headers.get("content-type")).toContain("application/json");
      const payload: unknown = await result.json();
      expect(payload).toMatchObject({
        queued: true,
        item: { position: 1 },
        hold: { reason: CHAT_QUEUE_HOLD_REASON.computerAway },
      });
      expect(handedOff()).toBeUndefined();

      expect(await storedRunTarget(threadId)).toEqual(CODEX);
      const threadRow = (
        await testDb
          .select({ title: chatThreads.title })
          .from(chatThreads)
          .where(eq(chatThreads.id, threadId))
      ).at(0);
      expect(threadRow?.title).toBe("Run the tests");

      const turns = await testDb
        .select({ id: chatTurns.id })
        .from(chatTurns)
        .where(eq(chatTurns.threadId, threadId));
      expect(turns).toHaveLength(0);

      const queuedRow = (
        await testDb
          .select({
            createdAt: chatQueuedMessages.createdAt,
            computerWaitStartedAt: chatQueuedMessages.computerWaitStartedAt,
            computerWaitEndedAt: chatQueuedMessages.computerWaitEndedAt,
          })
          .from(chatQueuedMessages)
          .where(eq(chatQueuedMessages.threadId, threadId))
      ).at(0);
      const holdRow = (
        await testDb
          .select({ reason: chatQueueHolds.reason })
          .from(chatQueueHolds)
          .where(eq(chatQueueHolds.threadId, threadId))
      ).at(0);
      expect(holdRow?.reason).toBe(CHAT_QUEUE_HOLD_REASON.computerAway);
      const createdAt = queuedRow?.createdAt ?? panic("No message was queued");
      expect(queuedRow).toEqual({
        createdAt,
        computerWaitStartedAt: createdAt,
        computerWaitEndedAt: null,
      });

      // Retrying the same message while queued returns 202 with the same single row.
      const retry = await sendOverHttp(firstRequest);
      expect(retry.status).toBe(202);
      const queuedRows = await testDb
        .select({ id: chatQueuedMessages.id })
        .from(chatQueuedMessages)
        .where(eq(chatQueuedMessages.threadId, threadId));
      expect(queuedRows).toHaveLength(1);

      // Sending a second message while held appends at position 2 and keeps the hold.
      const second = await sendOverHttp(firstSend(threadId, CODEX));
      expect(second.status).toBe(202);
      expect(await second.json()).toMatchObject({
        queued: true,
        item: { position: 2 },
      });
    });
  });

  test("holds a send that says what the client holds of the chat, and queues it without that", async () => {
    await withComputerOffline(async () => {
      const threadId = newThreadId();
      for (const expectedThread of [
        CHAT_THREAD_EXPECTATION.new,
        CHAT_THREAD_EXPECTATION.stored,
      ]) {
        const answer = await sendOverHttp(
          firstSend(threadId, CODEX, { expectedThread }),
        );
        expect(answer.status).toBe(202);
      }

      const queued = await queuedIn(threadId);
      expect(queued).toHaveLength(2);
      for (const { request } of queued) {
        expect(request).not.toHaveProperty("expectedThread");
      }
    });
  });

  test("lists the chat, rings its queue after the hold is stored, and keeps the message when its wait expired", async () => {
    await withComputerOffline(async () => {
      const threadId = newThreadId();
      const rung: SafeId<"chatThread">[] = [];
      const stopBell = answerChatQueueDoorbell((id) => {
        rung.push(id);
      });
      try {
        const request = firstSend(threadId, CODEX);
        expect((await sendOverHttp(request)).status).toBe(202);
        expect(rung).toEqual([threadId]);
        // Sent again, it waits already.
        expect((await sendOverHttp(request)).status).toBe(202);
        expect(rung).toEqual([threadId]);
      } finally {
        stopBell();
      }
      expect(await listedThreadIds()).toContain(threadId);

      const [queued] = await queuedIn(threadId);
      await testDb.transaction(async (tx) => {
        await holdChatQueueOnTx({
          hold: {
            reason: CHAT_QUEUE_HOLD_REASON.sendRefused,
            queuedMessageId: queued?.id ?? panic("No message was queued"),
            refusalCode: CHAT_QUEUE_SEND_REFUSAL.computerAwayExpired,
          },
          threadId,
          tx: testTransaction(tx),
        });
      });
      expect(await listedThreadIds()).toContain(threadId);

      await testDb
        .delete(chatQueuedMessages)
        .where(eq(chatQueuedMessages.threadId, threadId));
      expect(await listedThreadIds()).not.toContain(threadId);
    });
  });

  test("keeps the chat, the message and its file when the hold is stored but its commit reports an error", async () => {
    const s3 = startFakeS3();
    try {
      await withComputerOffline(async () => {
        const threadId = newThreadId();
        let lost = false;
        // The transaction that queues the message commits; its answer is lost.
        const losingSafeDb = interceptSafeDb(
          safeDb,
          (run) => async (fn, retry) => {
            const answer = await run(fn, retry);
            if (lost || (await queuedIn(threadId)).length === 0) {
              return answer;
            }
            lost = true;
            return Result.err(
              new DatabaseError({
                message: "Database query failed",
                cause: new TypeError("connection lost"),
                code: "08006",
              }),
            );
          },
        );
        const request = withUploadedLease(firstSend(threadId, CODEX));

        const result = await sendMessage.handler({
          ...request,
          safeDb: losingSafeDb,
        });

        expect(lost).toBe(true);
        expect(result).not.toBeInstanceOf(Response);
        expect(await storedRunTarget(threadId)).toEqual(CODEX);
        const [queued] = await queuedIn(threadId);
        expect(queued?.uploadedFileIds).toHaveLength(1);
        expect(
          await testDb
            .select({ id: userFiles.id })
            .from(userFiles)
            .where(eq(userFiles.threadId, threadId)),
        ).toEqual((queued?.uploadedFileIds ?? []).map((id) => ({ id })));

        // The page sends it again and hears that it waits.
        expect((await sendOverHttp(request)).status).toBe(202);
        expect(await queuedIn(threadId)).toHaveLength(1);
      });
    } finally {
      s3.stop();
    }
  });

  test("keeps a sent message's file when the send that queued it lost its answer, and deletes the file of a repeat", async () => {
    const s3 = startFakeS3();
    const connected = nextPickedDesktop;
    try {
      await withComputerOffline(async () => {
        const threadId = newThreadId();
        let accepted: unknown;
        // The transaction that queues the message commits, the queue sends it,
        // and only then does the send hear that its write failed.
        const losingSafeDb = interceptSafeDb(
          safeDb,
          (run) => async (fn, retry) => {
            const answer = await run(fn, retry);
            if (
              accepted !== undefined ||
              (await queuedIn(threadId)).length === 0
            ) {
              return answer;
            }
            nextPickedDesktop = connected;
            ({ answer: accepted } = await sendFromQueue(threadId));
            nextPickedDesktop = { type: "no_computer" };
            return Result.err(
              new DatabaseError({
                message: "Database query failed",
                cause: new TypeError("connection lost"),
                code: "08006",
              }),
            );
          },
        );
        const request = withUploadedLease(firstSend(threadId, CODEX));

        const result = await sendMessage.handler({
          ...request,
          safeDb: losingSafeDb,
        });

        expect(accepted).toBeInstanceOf(Response);
        expect(result).not.toBeInstanceOf(Response);
        expect(await queuedIn(threadId)).toEqual([]);
        const files = async () =>
          await testDb
            .select({ id: userFiles.id, s3Key: userFiles.s3Key })
            .from(userFiles)
            .where(eq(userFiles.threadId, threadId));
        const kept = await files();
        expect(kept).toHaveLength(1);
        const [message] = await testDb
          .select({ content: chatMessages.content })
          .from(chatMessages)
          .where(
            and(
              eq(chatMessages.threadId, threadId),
              eq(chatMessages.role, "user"),
            ),
          );
        const file = kept.at(0) ?? panic("The message's file is gone");
        expect(JSON.stringify(message?.content)).toContain(
          toUserFileUrl(file.id),
        );
        const cleanupKeys = async () =>
          (
            await testDb
              .select({ s3Keys: entityDeletionCleanupRequests.s3Keys })
              .from(entityDeletionCleanupRequests)
          ).flatMap(({ s3Keys }) => s3Keys);
        expect(await cleanupKeys()).not.toContain(file.s3Key);

        // Sent again, it is refused: the new copy of the file is deleted, the
        // sent message's stays.
        const before = (await cleanupKeys()).length;
        const repeat = await sendMessage.handler(request);
        expect(repeat).not.toBeInstanceOf(Response);
        expect(await files()).toEqual(kept);
        const after = await cleanupKeys();
        expect(after.length).toBeGreaterThan(before);
        expect(after).not.toContain(file.s3Key);
      });
    } finally {
      s3.stop();
    }
  });

  test("sends the message with its file and matters once the computer connects", async () => {
    const s3 = startFakeS3();
    try {
      const threadId = newThreadId();
      await withComputerOffline(async () => {
        const held = await sendOverHttp(
          withUploadedLease(
            firstSend(threadId, CODEX, { pinned: [ids.wsA1, ids.wsA2] }),
          ),
        );
        expect(held.status).toBe(202);
      });
      const [queued] = await queuedIn(threadId);
      const id = queued?.id ?? panic("No message was queued");
      expect(parseQueuedChatSend(queued?.request).contextMatterIds).toEqual([
        ids.wsA1,
        ids.wsA2,
      ]);

      const { answer } = await sendFromQueue(threadId);

      expect(answer).toBeInstanceOf(Response);
      expect(await queuedIn(threadId)).toEqual([]);
      const [thread] = await testDb
        .select({ contextMatterIds: chatThreads.contextMatterIds })
        .from(chatThreads)
        .where(eq(chatThreads.id, threadId));
      expect(thread?.contextMatterIds).toEqual([ids.wsA1, ids.wsA2]);
      const [message] = await testDb
        .select({ content: chatMessages.content })
        .from(chatMessages)
        .where(eq(chatMessages.id, id));
      const [fileId] = queued?.uploadedFileIds ?? [];
      expect(JSON.stringify(message?.content)).toContain(
        toUserFileUrl(fileId ?? panic("The message names no file")),
      );
      expect(handedOff()).toBeDefined();
    } finally {
      s3.stop();
    }
  });

  test.each([
    { since: "is unchanged", isOffered: true },
    { since: "has a newer version", isOffered: false },
  ])(
    "binds a message's open document as its run starts, not as it is held: it $since",
    async ({ isOffered }) => {
      const document = await storedDocument({
        fileName: "Lease.docx",
        mimeType: DOCX_MIME_TYPE,
      });
      try {
        const threadId = newThreadId();
        changeable.length = 0;
        await withComputerOffline(async () => {
          const held = await sendOverHttp(
            firstSend(threadId, CODEX, {
              opened: {
                entityId: document.entityId,
                fileFieldId: document.fieldId,
                fileName: document.fileName,
                supportsDocxEdits: true,
                docxEditSnapshot: {
                  blocks: [
                    { id: "1A2B3C4D", kind: "paragraph", text: "The lease." },
                  ],
                },
              },
            }),
          );
          expect(held.status).toBe(202);
        });
        expect(changeable).toEqual([]);
        if (!isOffered) {
          const newer = toSafeId<"entityVersion">(Bun.randomUUIDv7());
          await testDb.insert(entityVersions).values({
            id: newer,
            entityId: document.entityId,
            workspaceId: ids.wsA1,
            versionNumber: 2,
          });
          await testDb
            .update(entities)
            .set({ currentVersionId: newer })
            .where(eq(entities.id, document.entityId));
        }

        const { answer } = await sendFromQueue(threadId);

        expect(answer).toBeInstanceOf(Response);
        expect(handedOff()).toBeDefined();
        expect(changeable).toEqual([
          isOffered
            ? {
                workspaceId: ids.wsA1,
                entityId: document.entityId,
                fileFieldId: document.fieldId,
              }
            : null,
        ]);
      } finally {
        await testDb.delete(entities).where(eq(entities.id, document.entityId));
        await testDb
          .delete(properties)
          .where(eq(properties.id, document.propertyId));
      }
    },
  );

  /** The member chooses another place or level for the chat. */
  const moveChat = async (
    threadId: SafeId<"chatThread">,
    target: ChatRunTarget,
  ) => {
    await testDb
      .update(chatThreads)
      .set(storedChatRunTarget(target))
      .where(eq(chatThreads.id, threadId));
  };

  const FULL_AUTO: ChatLocalRunTarget = { ...CODEX, approvals: "full_auto" };

  /** Edits the chat's one queued message, as a script does. */
  const editQueued = async (
    threadId: SafeId<"chatThread">,
    where: Pick<ChatSendRequest, "runTarget" | "shownPlace">,
  ) => {
    const [queued] = await queuedIn(threadId);
    const id = queued?.id ?? panic("No message was queued");
    const changed = await testDb.transaction(
      async (tx) =>
        await replaceQueuedChatMessageOnTx({
          expectedRevision: queued?.revision ?? 0,
          id,
          send: {
            message: {
              id,
              parts: [{ content: "Run the tests again", type: "text" }],
              role: "user",
            },
            sendMode: CHAT_SEND_MODE.rawOverride,
            ...where,
          },
          threadId,
          tx: testTransaction(tx),
        }),
    );
    return changed.type;
  };

  test.each<{
    name: string;
    /** What the chat stores before its first message; null for none yet. */
    chosen: ChatLocalRunTarget | null;
    named: ChatLocalRunTarget | undefined;
    /** Whether the client says where it showed that the chat runs. */
    shows: "place" | "nothing";
    /** What the chat's member chooses while the message waits. */
    meanwhile: ChatRunTarget | null;
  }>([
    {
      name: "that names its place",
      chosen: null,
      named: CODEX,
      shows: "place",
      meanwhile: null,
    },
    {
      name: "that names its place, in a chat moved to stella meanwhile",
      chosen: null,
      named: CODEX,
      shows: "place",
      meanwhile: chatCloudRunTarget("ask"),
    },
    {
      name: "that was shown its place",
      chosen: CODEX,
      named: undefined,
      shows: "place",
      meanwhile: null,
    },
    {
      name: "that was shown its place, in a chat whose level was lowered meanwhile",
      chosen: FULL_AUTO,
      named: undefined,
      shows: "place",
      meanwhile: CODEX,
    },
    {
      name: "that was shown its place, in a chat moved to stella meanwhile",
      chosen: FULL_AUTO,
      named: undefined,
      shows: "place",
      meanwhile: chatCloudRunTarget("ask"),
    },
    {
      name: "that says nothing of its place, in a chat moved to stella meanwhile",
      chosen: CODEX,
      named: undefined,
      shows: "nothing",
      meanwhile: chatCloudRunTarget("ask"),
    },
  ])(
    "a new chat's first message $name waits as it was sent and runs on the computer once it connects",
    async ({ chosen, meanwhile, named, shows }) => {
      const threadId = newThreadId();
      const shownPlace: ChatRunPlace = { kind: "local", harness: "codex" };
      if (chosen !== null) {
        await testDb.insert(chatThreads).values({
          id: threadId,
          organizationId: ids.orgA,
          userId: ids.userA1,
          title: CHAT_THREAD_PLACEHOLDER_TITLE,
          ...storedChatRunTarget(chosen),
        });
      }
      await withComputerOffline(async () => {
        const held = await sendOverHttp(
          firstSend(threadId, named, shows === "place" ? { shownPlace } : {}),
        );
        expect(held.status).toBe(202);
      });
      const [queued] = await queuedIn(threadId);
      const { runTarget, shownPlace: kept } = parseQueuedChatSend(
        queued?.request,
      );
      expect(runTarget).toEqual(named);
      expect(kept).toEqual(shownPlace);

      const accepted = chosen ?? named;
      expect(await storedRunTarget(threadId)).toEqual(accepted);

      if (meanwhile !== null) {
        await moveChat(threadId, meanwhile);
      }
      const { answer, placed } = await sendFromQueue(threadId);

      expect(answer).toBeInstanceOf(Response);
      expect(placed).toEqual(CODEX);
      expect(handedOff()?.harness).toBe("codex");
      expect(await queuedIn(threadId)).toEqual([]);
      expect(await storedRunTarget(threadId)).toEqual(meanwhile ?? accepted);
    },
  );

  /** Queues a message as its member does while a reply runs, or a script. */
  const queueMessage = async (
    threadId: SafeId<"chatThread">,
    runTarget: ChatRunTarget | undefined,
    said: Pick<ChatSendRequest, "consult" | "runMode" | "shownPlace"> = {},
  ) => {
    const stored = await storeQueuedSend({
      organizationId: ids.orgA,
      recordAuditEvent: async () => undefined,
      safeDb,
      send: {
        message: {
          id: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
          parts: [{ content: "next", type: "text" }],
          role: "user",
        },
        ...(runTarget === undefined ? {} : { runTarget }),
        ...said,
        sendMode: CHAT_SEND_MODE.rawOverride,
      },
      threadId,
      uploadedFiles: [],
      userId: ids.userA1,
      workspaceId: null,
    });
    expect(stored.isOk()).toBe(true);
  };

  test.each<{
    name: string;
    /** Where the chat runs when the message is queued. */
    runsOn: ChatRunTarget;
    named: ChatRunTarget;
    meanwhile: ChatRunTarget | null;
    runsAt: ChatRunTarget;
  }>([
    {
      name: "naming the level the chat had, lowered meanwhile",
      runsOn: chatCloudRunTarget("auto"),
      named: chatCloudRunTarget("auto"),
      meanwhile: chatCloudRunTarget("ask"),
      runsAt: chatCloudRunTarget("ask"),
    },
    {
      name: "naming the computer in a chat on stella",
      runsOn: chatCloudRunTarget("ask"),
      named: CODEX,
      meanwhile: null,
      runsAt: CODEX,
    },
  ])(
    "a queued message $name leaves the chat's place as it is",
    async ({ meanwhile, named, runsAt, runsOn }) => {
      const threadId = newThreadId();
      expect(
        await sendMessage.handler(firstSend(threadId, runsOn)),
      ).toBeInstanceOf(Response);
      await testDb.delete(chatTurns).where(eq(chatTurns.threadId, threadId));
      await queueMessage(threadId, named);
      expect(await storedRunTarget(threadId)).toEqual(runsOn);
      if (meanwhile !== null) {
        await moveChat(threadId, meanwhile);
      }

      const { answer, placed } = await sendFromQueue(threadId);

      expect(answer).toBeInstanceOf(Response);
      expect(placed).toEqual(runsAt);
      expect(await storedRunTarget(threadId)).toEqual(meanwhile ?? runsOn);
    },
  );

  test.each<{
    name: string;
    held: ChatLocalRunTarget | undefined;
    edited: ChatLocalRunTarget | undefined;
    meanwhile: ChatRunTarget;
  }>([
    {
      name: "that says nothing of its place, edited to say nothing either, in a chat moved to stella",
      held: undefined,
      edited: undefined,
      meanwhile: chatCloudRunTarget("ask"),
    },
    {
      name: "that names its place, edited to say nothing of it, in a chat moved to stella",
      held: CODEX,
      edited: undefined,
      meanwhile: chatCloudRunTarget("ask"),
    },
    {
      name: "that names its level, edited to name a higher one, in a chat raised to that",
      held: CODEX,
      edited: FULL_AUTO,
      meanwhile: FULL_AUTO,
    },
  ])(
    "a waiting message $name runs where and at the level it was accepted for",
    async ({ edited, held, meanwhile }) => {
      const threadId = newThreadId();
      await testDb.insert(chatThreads).values({
        id: threadId,
        organizationId: ids.orgA,
        userId: ids.userA1,
        title: CHAT_THREAD_PLACEHOLDER_TITLE,
        ...storedChatRunTarget(CODEX),
      });
      await withComputerOffline(async () => {
        const answer = await sendOverHttp(firstSend(threadId, held));
        expect(answer.status).toBe(202);
      });
      const [queued] = await queuedIn(threadId);
      const messageId = queued?.id ?? panic("No message was queued");
      const changed = await testDb.transaction(
        async (tx) =>
          await replaceQueuedChatMessageOnTx({
            expectedRevision: 0,
            id: messageId,
            send: {
              message: {
                id: messageId,
                parts: [{ content: "Run the tests again", type: "text" }],
                role: "user",
              },
              sendMode: CHAT_SEND_MODE.rawOverride,
              ...(edited === undefined ? {} : { runTarget: edited }),
            },
            threadId,
            tx: testTransaction(tx),
          }),
      );
      expect(changed.type).toBe("changed");
      await moveChat(threadId, meanwhile);

      const { answer, placed } = await sendFromQueue(threadId);

      expect(answer).toBeInstanceOf(Response);
      expect(placed).toEqual(CODEX);
      expect(await storedRunTarget(threadId)).toEqual(meanwhile);
    },
  );

  const chatRunningOn = async (target: ChatRunTarget) => {
    const threadId = newThreadId();
    await testDb.insert(chatThreads).values({
      id: threadId,
      organizationId: ids.orgA,
      userId: ids.userA1,
      title: "Existing chat",
      ...storedChatRunTarget(target),
    });
    return threadId;
  };

  const CLIENT_SHAPES = [
    { shape: "naming its target", names: true, shows: false },
    { shape: "showing its place only", names: false, shows: true },
    { shape: "saying nothing of its place", names: false, shows: false },
  ] as const;

  test.each(
    CLIENT_SHAPES.flatMap((client) => [
      { ...client, change: "raised", queuedAt: CODEX, movedTo: FULL_AUTO },
      { ...client, change: "lowered", queuedAt: FULL_AUTO, movedTo: CODEX },
      {
        ...client,
        change: "raised on stella",
        queuedAt: chatCloudRunTarget("ask"),
        movedTo: chatCloudRunTarget("full_auto"),
      },
    ]),
  )(
    "a message queued $shape in a chat $change since runs at the lower level",
    async ({ names, queuedAt, shows, movedTo }) => {
      const threadId = await chatRunningOn(queuedAt);
      await queueMessage(
        threadId,
        names ? queuedAt : undefined,
        shows ? { shownPlace: chatRunPlaceOf(queuedAt) } : {},
      );
      await moveChat(threadId, movedTo);

      const { answer, placed } = await sendFromQueue(threadId);

      expect(answer).toBeInstanceOf(Response);
      expect(placed).toEqual({ ...queuedAt, approvals: "ask" });
      expect(await storedRunTarget(threadId)).toEqual(movedTo);
    },
  );

  test("the queue shows a named target at the level the message was accepted at", async () => {
    const shownTarget = async (threadId: SafeId<"chatThread">) =>
      (
        await testDb.transaction(
          async (tx) =>
            await readChatQueueOnTx({ threadId, tx: testTransaction(tx) }),
        )
      ).items.at(-1)?.runTarget;
    const lower = await chatRunningOn(CODEX);
    // A chat's first message would give the chat its level.
    await queueMessage(lower, CODEX);
    await queueMessage(lower, FULL_AUTO);
    expect(await shownTarget(lower)).toEqual(CODEX);

    const asNamed = await chatRunningOn(FULL_AUTO);
    await queueMessage(asNamed, FULL_AUTO);
    expect(await shownTarget(asNamed)).toEqual(FULL_AUTO);

    await testDb
      .update(chatQueuedMessages)
      .set({ acceptedApprovals: null })
      .where(eq(chatQueuedMessages.threadId, asNamed));
    expect(await shownTarget(asNamed)).toEqual(CODEX);
  });

  test("a chat's first queued message is accepted at the level it gives the chat", async () => {
    const threadId = newThreadId();
    await testDb.insert(chatThreads).values({
      id: threadId,
      organizationId: ids.orgA,
      userId: ids.userA1,
      title: CHAT_THREAD_PLACEHOLDER_TITLE,
    });
    await queueMessage(threadId, FULL_AUTO);

    const { placed } = await sendFromQueue(threadId);

    expect(placed).toEqual(FULL_AUTO);
  });

  test("a message sent while the computer is away is accepted at the level it names", async () => {
    const threadId = await chatRunningOn(CODEX);
    await withComputerOffline(async () => {
      const answer = await sendOverHttp(firstSend(threadId, FULL_AUTO));
      expect(answer.status).toBe(202);
    });

    const { placed } = await sendFromQueue(threadId);

    expect(placed).toEqual(FULL_AUTO);
  });

  test("a message stored without a level runs at Ask at most", async () => {
    const threadId = await chatRunningOn(FULL_AUTO);
    await queueMessage(threadId, FULL_AUTO);
    await testDb
      .update(chatQueuedMessages)
      .set({ acceptedApprovals: null })
      .where(eq(chatQueuedMessages.threadId, threadId));

    const { placed } = await sendFromQueue(threadId);

    expect(placed).toEqual(CODEX);
  });

  test("a message queued under a lower limit stays within it once the limit is raised", async () => {
    const threadId = await chatRunningOn(FULL_AUTO);
    await testDb
      .insert(organizationSettings)
      .values({
        id: toSafeId<"organizationSettings">(Bun.randomUUIDv7()),
        organizationId: ids.orgA,
        localRunMaxApprovalMode: "ask",
      })
      .onConflictDoUpdate({
        target: organizationSettings.organizationId,
        set: { localRunMaxApprovalMode: "ask" },
      });
    try {
      await queueMessage(threadId, undefined);
    } finally {
      await testDb
        .update(organizationSettings)
        .set({ localRunMaxApprovalMode: "full_auto" })
        .where(eq(organizationSettings.organizationId, ids.orgA));
    }

    const { placed } = await sendFromQueue(threadId);

    expect(placed).toEqual(CODEX);
  });

  test.each<{
    edit: string;
    where: Pick<ChatSendRequest, "runTarget" | "shownPlace">;
  }>([
    { edit: "names a higher level", where: { runTarget: FULL_AUTO } },
    {
      edit: "shows its place",
      where: { shownPlace: chatRunPlaceOf(FULL_AUTO) },
    },
    { edit: "says nothing of its place", where: {} },
  ])(
    "an edit that $edit raises no level of a message in a chat raised since",
    async ({ where }) => {
      const threadId = await chatRunningOn(CODEX);
      await queueMessage(threadId, undefined);
      await moveChat(threadId, FULL_AUTO);

      expect(await editQueued(threadId, where)).toBe("changed");

      const { placed } = await sendFromQueue(threadId);
      expect(placed).toEqual(CODEX);
    },
  );

  test.each<{
    kind: string;
    said: Pick<ChatSendRequest, "consult" | "runMode">;
  }>([
    {
      kind: "consult",
      said: {
        consult: {
          workers: [
            {
              kind: "local",
              harness: "claude-code",
              modelId: "claude-sonnet-4-6",
            },
            { kind: "local", harness: "codex", modelId: "gpt-5-codex" },
          ],
        },
      },
    },
    { kind: "sandbox run", said: { runMode: "agent" } },
  ])(
    "a queued $kind edited into an ordinary message stays on stella",
    async ({ said }) => {
      const threadId = await chatRunningOn(FULL_AUTO);
      await queueMessage(threadId, undefined, said);

      expect(await editQueued(threadId, {})).toBe("changed");

      const { placed } = await sendFromQueue(threadId);
      expect(placed).toEqual(chatCloudRunTarget("ask"));
    },
  );

  test.each<{
    ranAt: DesktopRunnerApprovalMode | null;
    runsOn: ChatRunTarget;
    offered: readonly DesktopRunnerApprovalMode[];
    resumesAt: DesktopRunnerApprovalMode;
  }>([
    {
      ranAt: "ask",
      runsOn: FULL_AUTO,
      offered: DESKTOP_RUNNER_APPROVAL_MODES,
      resumesAt: "ask",
    },
    {
      ranAt: null,
      runsOn: FULL_AUTO,
      offered: DESKTOP_RUNNER_APPROVAL_MODES,
      resumesAt: "ask",
    },
    {
      ranAt: "full_auto",
      runsOn: FULL_AUTO,
      offered: DESKTOP_RUNNER_APPROVAL_MODES,
      resumesAt: "full_auto",
    },
    {
      ranAt: "full_auto",
      runsOn: CODEX,
      offered: DESKTOP_RUNNER_APPROVAL_MODES,
      resumesAt: "ask",
    },
    {
      ranAt: "auto",
      runsOn: FULL_AUTO,
      offered: ["ask", "full_auto"],
      resumesAt: "ask",
    },
    // None within its level: routing then says what keeps the turn.
    {
      ranAt: "ask",
      runsOn: FULL_AUTO,
      offered: ["full_auto"],
      resumesAt: "ask",
    },
  ])(
    "a turn a usage limit stopped at $ranAt is sent again at $resumesAt in a chat now at $runsOn.approvals whose agent offers $offered",
    async ({ offered, ranAt, resumesAt, runsOn }) => {
      const threadId = await chatRunningOn(runsOn);
      const userMessageId = toSafeId<"chatMessage">(Bun.randomUUIDv7());
      const assistantMessageId = toSafeId<"chatMessage">(Bun.randomUUIDv7());
      const turnId = toSafeId<"chatTurn">(Bun.randomUUIDv7());
      const stopped = new Date("2026-12-01T08:00:00.000Z");
      await testDb.insert(chatMessages).values([
        {
          content: toPersistedChatMessageContentV3({
            data: [{ content: "Run the tests", type: "text" }],
          }),
          id: userMessageId,
          role: "user",
          threadId,
          userId: ids.userA1,
        },
        {
          content: toPersistedChatMessageContentV3({ data: [] }),
          id: assistantMessageId,
          role: "assistant",
          threadId,
          userId: ids.userA1,
        },
      ]);
      await testDb.insert(chatTurns).values({
        assistantMessageId,
        createdAt: stopped,
        failureCode: "provider-error",
        failureRetryable: false,
        id: turnId,
        organizationId: ids.orgA,
        placedApprovals: ranAt,
        settledAt: stopped,
        status: "failed",
        threadId,
        userId: ids.userA1,
        userMessageId,
      });

      const read = await testDb.transaction(
        async (tx) =>
          await readChatLimitResumeOnTx({
            threadId,
            turnId,
            tx: testTransaction(tx),
          }),
      );

      const due = read.type === "due" ? read : panic("The resend is due");
      const placement = (
        await resentTurnRunTarget<unknown>({
          accepted: due.accepted,
          readAgentOnComputer: agentOnComputerReader({
            caller: { safeDb },
            owner: { organizationId: ids.orgA, userId: ids.userA1 },
            readMemberRunners: computerOffering(offered),
          }),
          readApprovalCeiling: async () =>
            await Promise.resolve(Result.ok("full_auto" as const)),
          thread: due.threadRunTarget,
        })
      ).unwrap();

      expect(placement.runTarget).toEqual({ ...CODEX, approvals: resumesAt });
    },
  );

  test.each<{
    said: string;
    queued: Pick<ChatSendRequest, "runTarget" | "shownPlace">;
  }>([
    { said: "names its target", queued: { runTarget: CODEX } },
    {
      said: "only shows its place",
      queued: { shownPlace: chatRunPlaceOf(CODEX) },
    },
  ])(
    "an edit that only shows another agent is refused, and leaves a waiting message that $said as it was",
    async ({ queued: { runTarget, shownPlace } }) => {
      const threadId = newThreadId();
      await testDb.insert(chatThreads).values({
        id: threadId,
        organizationId: ids.orgA,
        userId: ids.userA1,
        title: CHAT_THREAD_PLACEHOLDER_TITLE,
        ...storedChatRunTarget(CODEX),
      });
      await queueMessage(
        threadId,
        runTarget,
        shownPlace === undefined ? {} : { shownPlace },
      );
      const before = await queuedIn(threadId);
      const messageId = before.at(0)?.id ?? panic("No message was queued");
      const edit = async (
        where: Pick<ChatSendRequest, "runTarget" | "shownPlace">,
      ) =>
        await answerOverHttp({
          access: "public",
          config: replaceQueuedChatMessage.config,
          run: async () =>
            await replaceQueuedChatMessage.handler(
              asTestRaw<Parameters<typeof replaceQueuedChatMessage.handler>[0]>(
                {
                  body: {
                    revision: 0,
                    send: {
                      message: {
                        id: messageId,
                        parts: [
                          { content: "Run the tests again", type: "text" },
                        ],
                        role: "user",
                      },
                      sendMode: CHAT_SEND_MODE.rawOverride,
                      ...where,
                    },
                  },
                  memberRole: sessionMemberRole("member"),
                  params: { messageId, threadId },
                  recordAuditEvent: async () => undefined,
                  request: new Request("http://localhost/v1/chat"),
                  route: "/v1/chat/threads/:threadId/queue/:messageId",
                  safeDb,
                  session: { activeOrganizationId: ids.orgA },
                  user: { id: ids.userA1 },
                },
              ),
            ),
        });

      const refused = await edit({
        shownPlace: { kind: "local", harness: "claude-code" },
      });

      expect(refused.status).toBe(422);
      expect(await refused.json()).toMatchObject({
        code: CHAT_QUEUE_ERROR_CODE.targetRequired,
        message: expect.stringContaining("runTarget"),
      });
      expect(await queuedIn(threadId)).toEqual(before);

      // Naming the target, as the refusal asks, moves it at no higher level.
      const claude = { ...CODEX, harness: "claude-code" } as const;
      const moved = await edit({ runTarget: { ...claude, approvals: "auto" } });

      expect(moved.status).toBe(200);
      const [after] = await queuedIn(threadId);
      expect(after?.revision).toBe(1);
      expect(parseQueuedChatSend(after?.request).runTarget).toEqual(claude);
    },
  );

  test("the first message queued in a chat decides where the chat runs, as it is queued", async () => {
    const threadId = newThreadId();
    await testDb.insert(chatThreads).values({
      id: threadId,
      organizationId: ids.orgA,
      userId: ids.userA1,
      title: CHAT_THREAD_PLACEHOLDER_TITLE,
    });
    await queueMessage(threadId, CODEX);
    expect(await storedRunTarget(threadId)).toEqual(CODEX);

    // The next one is not the chat's first, though none was sent yet.
    await queueMessage(threadId, { ...CODEX, approvals: "auto" });
    expect(await storedRunTarget(threadId)).toEqual(CODEX);

    const { answer, placed } = await sendFromQueue(threadId);

    expect(answer).toBeInstanceOf(Response);
    expect(placed).toEqual(CODEX);
    expect(await storedRunTarget(threadId)).toEqual(CODEX);
  });

  test("only messages bound for the computer wait for it: one shown stella does not, queued before the hold or under it", async () => {
    const threadId = newThreadId();
    await testDb.insert(chatThreads).values({
      id: threadId,
      organizationId: ids.orgA,
      userId: ids.userA1,
      title: "Existing chat",
      ...storedChatRunTarget(CODEX),
    });
    const enqueueShown = async (shownPlace: ChatRunPlace) => {
      const id = toSafeId<"chatMessage">(Bun.randomUUIDv7());
      await testDb.transaction(
        async (tx) =>
          await enqueueChatMessageOnTx({
            id,
            send: {
              sendMode: CHAT_SEND_MODE.rawOverride,
              shownPlace,
              message: {
                id,
                role: "user",
                parts: [{ type: "text", content: "next" }],
              },
            },
            senderUserId: ids.userA1,
            threadId,
            tx: testTransaction(tx),
            uploadedFileIds: [],
          }),
      );
    };
    const both: ChatRunPlace[] = [
      { kind: "local", harness: "codex" },
      { kind: "cloud" },
    ];
    for (const place of both) {
      await enqueueShown(place);
    }
    await testDb.transaction(async (tx) => {
      await holdChatQueueOnTx({
        hold: { reason: CHAT_QUEUE_HOLD_REASON.computerAway },
        threadId,
        tx: testTransaction(tx),
      });
    });
    for (const place of both) {
      await enqueueShown(place);
    }

    const waits = await testDb
      .select({ since: chatQueuedMessages.computerWaitStartedAt })
      .from(chatQueuedMessages)
      .where(eq(chatQueuedMessages.threadId, threadId))
      .orderBy(chatQueuedMessages.position);
    expect(waits.map(({ since }) => since !== null)).toEqual([
      true,
      false,
      true,
      false,
    ]);
  });

  test("refuses with 403 when desktop AI actions are off instead of holding", async () => {
    await withComputerOffline(async () => {
      await testDb
        .update(organizationSettings)
        .set({ desktopAIActions: "off" })
        .where(eq(organizationSettings.organizationId, ids.orgA));
      try {
        const threadId = newThreadId();
        const result = await sendMessage.handler(firstSend(threadId, CODEX));
        expect(result).not.toBeInstanceOf(Response);
        expect(result).toMatchObject({
          code: 403,
          response: { code: CHAT_LOCAL_RUN_REFUSAL.organizationOff },
        });
        const queuedRows = await testDb
          .select({ id: chatQueuedMessages.id })
          .from(chatQueuedMessages)
          .where(eq(chatQueuedMessages.threadId, threadId));
        expect(queuedRows).toHaveLength(0);
      } finally {
        await testDb
          .update(organizationSettings)
          .set({ desktopAIActions: "preferred" })
          .where(eq(organizationSettings.organizationId, ids.orgA));
      }
    });
  });

  test("refuses with 409 chat_queued_ahead when unheld messages already wait", async () => {
    await withComputerOffline(async () => {
      const threadId = newThreadId();
      await testDb.insert(chatThreads).values({
        id: threadId,
        organizationId: ids.orgA,
        userId: ids.userA1,
        title: "Existing chat",
        workspaceId: null,
        contextMatterIds: [],
        dataWorkspaceIds: [],
        chatLocalRunTarget: CODEX,
      });
      await testDb.insert(chatQueuedMessages).values({
        id: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
        threadId,
        organizationId: ids.orgA,
        userId: ids.userA1,
        position: 1,
        request: {
          sendMode: CHAT_SEND_MODE.rawOverride,
          message: {
            id: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
            role: "user",
            parts: [{ type: "text", content: "ahead" }],
          },
          runTarget: CODEX,
        },
        uploadedFileIds: [],
      });

      const result = await sendMessage.handler(firstSend(threadId, CODEX));
      expect(result).not.toBeInstanceOf(Response);
      expect(result).toMatchObject({
        code: 409,
        response: { code: CHAT_SEND_QUEUES_INSTEAD_CODE.queuedAhead },
      });
    });
  });
});

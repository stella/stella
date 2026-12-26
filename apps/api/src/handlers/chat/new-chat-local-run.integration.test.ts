import { panic, Result } from "better-result";
import { afterAll, describe, expect, test } from "bun:test";
import { and, eq, inArray } from "drizzle-orm";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import { CHAT_EDIT_APPLY_MODE } from "@stll/api-contract";
import type { AIErrorKind } from "@stll/api-contract/ai-errors";
import {
  CHAT_COMMAND_ERROR_CODE,
  CHAT_COMMAND_ID_HEADER,
} from "@stll/api-contract/chat-command";
import type { ChatLocalRunDocument } from "@stll/api-contract/chat-local-run-document-call";
import { CHAT_RESPONSE_HEADER } from "@stll/api-contract/chat-response-headers";
import {
  CHAT_CLOUD_RUN_TARGET,
  chatCloudRunTarget,
  type ChatLocalRunTarget,
  type ChatRunPlace,
  type ChatRunTarget,
} from "@stll/api-contract/chat-run-target";
import { CHAT_THREAD_PLACEHOLDER_TITLE } from "@stll/api-contract/chat-thread-state";
import {
  DESKTOP_RUNNER_FEATURE_ID,
  type DesktopRunnerHarnessReport,
  MAX_RUN_ATTACHMENTS,
} from "@stll/api-contract/desktop-runner";
import { CHAT_HISTORY_CHANGED_ERROR_CODE } from "@stll/api-contract/error";
import { DOCX_MIME_TYPE, PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { SHAREPOINT_FILE_LINK_MODE } from "@stll/api-contract/sharepoint";
import { createTestState } from "@stll/test-state";

import { user } from "@/api/db/auth-schema";
import type { SafeDb, ScopedDb } from "@/api/db/safe-db";
import {
  chatMessages,
  chatRunOnUserChoices,
  chatThreads,
  chatTurns,
  entities,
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
import getMessages from "@/api/handlers/chat/messages/list";
import { fixedPromptSection } from "@/api/handlers/chat/prompt-sections";
import { localRunInstructions } from "@/api/handlers/chat/run-instructions";
import { createSendMessage } from "@/api/handlers/chat/send-message";
import {
  rollbackUnpersistedChatSideEffects,
  uploadMessageFilesWithRollback,
} from "@/api/handlers/chat/send-message-side-effects";
import { streamChat } from "@/api/handlers/chat/stream-chat";
import * as externalMcpToolsModule from "@/api/handlers/chat/tools/external-mcp-tools";
import type { ChatStreamPlace } from "@/api/handlers/chat/turn-stream-place";
import type { ChatMessage } from "@/api/handlers/chat/types";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import type { OrgAIConfig } from "@/api/lib/ai-config";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { TENANT_ID_REDACTION_PLACEHOLDER } from "@/api/lib/chat/model-ingress-guard";
import { createChatRefRegistry } from "@/api/lib/chat/ref-registry";
import {
  chatRunTargetOf,
  storedChatRunTarget,
} from "@/api/lib/chat/run-target";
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
import { createUserFileKey } from "@/api/lib/file-key";
import { createFileKey } from "@/api/lib/files/utils";
import { FILE_SIZE_LIMIT_BYTES, LIMITS } from "@/api/lib/limits";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { toUserFileUrl } from "@/api/lib/user-files/types";
import { createChatStreamMock } from "@/api/tests/helpers/chat-stream-mock";
import { createFakeGraph } from "@/api/tests/helpers/fake-graph";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { createTestOrgAISettingsGetter } from "@/api/tests/helpers/handler-context";
import { minimalDocx } from "@/api/tests/helpers/minimal-docx";
import { withOutboundTestFetchInterceptor } from "@/api/tests/helpers/outbound-test-fetch";
import {
  connectSharepointMember,
  currentDocumentFile,
  documentVersionCount,
  importSharepointDocument,
  openDesktopEditSession,
} from "@/api/tests/helpers/sharepoint-documents";
import {
  asTestConnectorTools,
  asTestRaw,
} from "@/api/tests/helpers/test-tool-set";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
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
const control = asTestRaw<DesktopRunnerControl>({
  pickDesktop: async ({
    owner,
    harness,
  }: Parameters<DesktopRunnerControl["pickDesktop"]>[0]) => {
    picks.push({ harness, userId: owner.userId });
    const picked: PickedDesktop = {
      type: "available",
      desktopId: DESKTOP_ID,
      harness: CODEX_READY,
      linkedFolders: [],
      approvedFolderIds: [],
    };
    return await Promise.resolve(Result.ok(picked));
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
  flushSearchRepairs: async () => undefined,
  loadExternalMcpTools: async () => {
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
let safeDb: SafeDb;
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
    runId: runId ?? `run-${message.id}`,
    ...(runTarget === undefined ? {} : { runTarget }),
    ...(editApplyMode === undefined ? {} : { editApplyMode }),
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
    // The send picks no computer: the turn's run does, once it is stored.
    expect(picks).toEqual([]);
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
    // The send picks no computer: the turn's run does, once it is stored.
    expect(picks).toEqual([]);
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
    const runId = `run-${Bun.randomUUIDv7()}`;
    await sendMessage.handler(firstSend(newThreadId(), CODEX, { runId }));
    const takenThread = newThreadId();
    const taken = firstSend(takenThread, CODEX, { runId });
    await sendMessage.handler(taken);
    const turnId = await storedTurnId(takenThread);
    expect(turnId).toBeDefined();
    expect(taken.set.headers[CHAT_RESPONSE_HEADER.turnId]).toBe(turnId ?? "");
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
    snapshot,
    threadId = newThreadId(),
  }: Pick<
    NonNullable<Parameters<typeof firstSend>[2]>,
    "attached" | "editApplyMode"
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
      s3.put(
        envBase.S3_BUCKET,
        createFileKey({
          fileId: scan.fileId,
          mimeType: PDF_MIME_TYPE,
          organizationId: ids.orgA,
          workspaceId: ids.wsA1,
        }),
        "%PDF-1.7\n%%EOF",
        PDF_MIME_TYPE,
      );
      const inline = "is attached directly as a PDF";

      const local = await sendWithOpen(scan, CODEX);
      expect(local.result).toBeInstanceOf(Response);
      expect(await startedWith(local.call)).toEqual([
        [`attachments/${scan.fileId}/Signed lease.pdf`],
      ]);
      expect(JSON.stringify(local.call?.messages)).not.toContain(inline);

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

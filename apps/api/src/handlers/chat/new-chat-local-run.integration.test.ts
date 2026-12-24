import { panic, Result } from "better-result";
import { afterAll, describe, expect, test } from "bun:test";
import { and, eq, inArray } from "drizzle-orm";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import type { AIErrorKind } from "@stll/api-contract/ai-errors";
import {
  CHAT_COMMAND_ERROR_CODE,
  CHAT_COMMAND_ID_HEADER,
} from "@stll/api-contract/chat-command";
import { CHAT_RESPONSE_HEADER } from "@stll/api-contract/chat-response-headers";
import {
  CHAT_CLOUD_RUN_TARGET,
  chatCloudRunTarget,
  type ChatLocalRunTarget,
  type ChatRunTarget,
} from "@stll/api-contract/chat-run-target";
import { CHAT_THREAD_PLACEHOLDER_TITLE } from "@stll/api-contract/chat-thread-state";
import {
  DESKTOP_RUNNER_FEATURE_ID,
  type DesktopRunnerHarnessReport,
} from "@stll/api-contract/desktop-runner";
import { DOCX_MIME_TYPE, PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { createTestState } from "@stll/test-state";

import { user } from "@/api/db/auth-schema";
import type { SafeDb, ScopedDb } from "@/api/db/safe-db";
import {
  chatThreads,
  chatTurns,
  entities,
  entityVersions,
  featureEnrolments,
  fields,
  properties,
} from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import { envBase } from "@/api/env-base";
import { fitChatUntrustedPrompt } from "@/api/handlers/chat/chat-prompt";
import type { ChatSendRequest } from "@/api/handlers/chat/chat-schema";
import { createSendMessage } from "@/api/handlers/chat/send-message";
import { compactMessagesForContext } from "@/api/handlers/chat/send-message-compaction";
import {
  rollbackUnpersistedChatSideEffects,
  uploadMessageFilesWithRollback,
} from "@/api/handlers/chat/send-message-side-effects";
import { streamChat } from "@/api/handlers/chat/stream-chat";
import * as externalMcpToolsModule from "@/api/handlers/chat/tools/external-mcp-tools";
import type { ChatStreamPlace } from "@/api/handlers/chat/turn-stream-place";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import type { OrgAIConfig } from "@/api/lib/ai-config";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { TENANT_ID_REDACTION_PLACEHOLDER } from "@/api/lib/chat/model-ingress-guard";
import { createChatRefRegistry } from "@/api/lib/chat/ref-registry";
import { chatRunTargetOf } from "@/api/lib/chat/run-target";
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
import { createFileKey } from "@/api/lib/files/utils";
import { FILE_SIZE_LIMIT_BYTES } from "@/api/lib/limits";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { createChatStreamMock } from "@/api/tests/helpers/chat-stream-mock";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { createTestOrgAISettingsGetter } from "@/api/tests/helpers/handler-context";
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
  compactMessagesForContext,
  createRefRegistry: createChatRefRegistry,
  indexThread: async () => undefined,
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
  loadLocalRunMcpTools: async () =>
    await Promise.resolve(
      Result.ok({ skillTools: [], stellaTools: new Set<string>() }),
    ),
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

/** The first send of a new chat, as the composer posts it. */
const firstSend = (
  threadId: SafeId<"chatThread">,
  runTarget: ChatSendRequest["runTarget"],
  {
    commandId,
    messageId,
    opened,
    pinned = [],
    runId,
    runMode,
    text = "Run the tests",
  }: {
    /** The member's command id, which the client sends on every retry. */
    commandId?: string;
    /** A retry resends its message under the first attempt's id. */
    messageId?: SafeId<"chatMessage">;
    /** The document open beside a chat of matter A1. */
    opened?: ChatSendRequest["activeFile"];
    /** The matters the member pinned to the chat. */
    pinned?: SafeId<"workspace">[];
    runId?: string;
    runMode?: "agent";
    text?: string;
  } = {},
): SendMessageCtx => {
  const message: ChatSendRequest["message"] = {
    id: messageId ?? toSafeId<"chatMessage">(Bun.randomUUIDv7()),
    parts: [{ content: text, type: "text" }],
    role: "user",
  };
  const forwardedProps = {
    contextMatterIds: pinned,
    message,
    runId: runId ?? `run-${message.id}`,
    ...(runTarget === undefined ? {} : { runTarget }),
    ...(runMode === undefined ? {} : { runMode }),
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

const sendWithOpen = async (
  document: StoredDocument,
  runTarget: ChatSendRequest["runTarget"],
) => {
  streamChatMock.mockClear();
  const result = await sendMessage.handler(
    firstSend(newThreadId(), runTarget, {
      opened: {
        entityId: document.entityId,
        fileFieldId: document.fieldId,
        fileName: document.fileName,
        supportsDocxEdits: document.mimeType === DOCX_MIME_TYPE,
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
                props.systemUntrusted.trimStart(),
                `The matter with id ${alsoNamed}.`,
              ],
              safeLayers: props.systemSafe,
            });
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
  return { refusals, started: [...starts], streamedText };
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

    const { refusals, started, streamedText } = await sendThroughStream(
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

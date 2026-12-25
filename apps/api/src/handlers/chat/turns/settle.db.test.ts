import { EventType } from "@tanstack/ai";
import type { StreamChunk } from "@tanstack/ai";
import { panic, Result } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { inArray } from "drizzle-orm";
import * as v from "valibot";

import { RESOURCE_TYPE, resourceRef } from "@stll/api-contract";
import {
  CHAT_TOOL_EXECUTOR_METADATA_KEY,
  CREATE_DOCUMENT_TOOL_NAME,
} from "@stll/api-contract/chat";
import type { DraftFinding } from "@stll/api-contract/chat-draft-verification";

import { chatMessages, chatThreads } from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import type { SnapshotSafeDb } from "@/api/db/scoped";
import {
  chatMessageFromPersisted,
  toPersistableChatMessage,
  toPersistedChatMessageContentV3,
} from "@/api/handlers/chat/chat-message-parts";
import {
  claimChatTurnForExecution,
  createChatTurnAcceptance,
  insertChatTurnAcceptanceOnTx,
} from "@/api/handlers/chat/chat-turn-persistence";
import type { ChatTurnExecution } from "@/api/handlers/chat/chat-turn-persistence";
import { findUnsettledStoredToolCalls } from "@/api/handlers/chat/chat-turn-settlement";
import { settleDraftVerification } from "@/api/handlers/chat/draft-verification";
import { hydrateAssistantMessageRefs } from "@/api/handlers/chat/send-message";
import { ChatTurnOffer } from "@/api/handlers/chat/tools/chat-turn-offer";
import { createCreateDocumentTool } from "@/api/handlers/chat/tools/create-document-tool";
import { toTanStackToolSchema } from "@/api/handlers/chat/tools/tanstack-tool-schema";
import {
  loadStoredTurnSettlement,
  persistStreamedTurn,
} from "@/api/handlers/chat/turns/settle";
import type { StreamedTurnSettlementContext } from "@/api/handlers/chat/turns/settle";
import type {
  ChatMessage,
  ChatMessageContentCandidate,
  ChatPart,
  ChatTurnOutcome,
  PersistableTerminalAssistantMessage,
} from "@/api/handlers/chat/types";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { withChatRunPings } from "@/api/lib/chat/chat-run-pings";
import {
  guardModelMessages,
  matterIdsWithheldFrom,
} from "@/api/lib/chat/model-ingress-guard";
import { createChatRefRegistry } from "@/api/lib/chat/ref-registry";
import type { ChatRefRegistry } from "@/api/lib/chat/ref-registry";
import { CHAT_REF_ENCODING } from "@/api/lib/chat/ref-token";
import type { PublicStreamChunk } from "@/api/lib/chat/tanstack-chat-runtime";
import { readChatThreadNames } from "@/api/lib/chat/thread-names";
import { isRecord } from "@/api/lib/type-guards";
import { processTurn } from "@/api/tests/helpers/local-turn-answer";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// A turn that runs on the member's computer, settled by a task that did not
// start it: everything the send request held comes from the turn's rows.

let testDb: TestDatabase;
let ids: TestIds;
const seededThreads: SafeId<"chatThread">[] = [];

beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
});

afterAll(async () => {
  if (seededThreads.length > 0) {
    await testDb
      .delete(chatThreads)
      .where(inArray(chatThreads.id, seededThreads));
  }
  await releaseRlsFixture();
});

const safeDbOf = (userId: SafeId<"user">, workspaceId: SafeId<"workspace">) =>
  toSafeDbMock(
    driverScopedDb(createScopedDb(testDb, [workspaceId], ids.orgA, userId)),
  );

const noAudit: AuditRecorder = async () => {
  await Promise.resolve();
};

const READING = { content: "Reading the files.", type: "text" } as const;
const DONE = { content: "Done.", type: "text" } as const;
// The same call as a harness's and as the API's: a harness call's name only
// matches a registry tool's by chance, and its executor decides who ran it.
const HARNESS_CALL = {
  arguments: "{}",
  id: "call-harness",
  input: {},
  name: "list_templates",
  output: { templates: [] },
  state: "complete",
  type: "tool-call",
  metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "harness" },
} satisfies ChatPart;
const SERVER_CALL = {
  arguments: "{}",
  id: "call-listed",
  input: {},
  name: "list_templates",
  output: { templates: [] },
  state: "complete",
  type: "tool-call",
  metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "server" },
} satisfies ChatPart;

const READING_ANSWER: ChatMessageContentCandidate = { data: [READING] };

type SeededTurn = {
  checkpointMessageId: SafeId<"chatMessage">;
  execution: ChatTurnExecution;
  threadId: SafeId<"chatThread">;
};

/**
 * A running turn of user A1 whose thread holds the answer it continues, as a
 * continuation after a member's answer leaves it.
 */
const seedRunningTurnWithCheckpoint = async (
  answer = READING_ANSWER,
): Promise<SeededTurn> => {
  const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  const userMessageId = toSafeId<"chatMessage">(Bun.randomUUIDv7());
  const checkpointMessageId = toSafeId<"chatMessage">(Bun.randomUUIDv7());
  seededThreads.push(threadId);
  await testDb.insert(chatThreads).values({
    id: threadId,
    organizationId: ids.orgA,
    title: "Settle from rows",
    userId: ids.userA1,
    workspaceId: ids.wsA1,
  });
  await testDb.insert(chatMessages).values({
    id: userMessageId,
    threadId,
    userId: ids.userA1,
    workspaceId: ids.wsA1,
    role: "user",
    content: toPersistedChatMessageContentV3({
      data: [{ content: "List the files", type: "text" }],
    }),
  });
  const acceptance = createChatTurnAcceptance({
    source: { type: "member" },
    organizationId: ids.orgA,
    threadId,
    userId: ids.userA1,
    userMessageId,
    workspaceId: ids.wsA1,
  });
  const safeDb = safeDbOf(ids.userA1, ids.wsA1);
  const inserted = await withChatRunPings(
    async (pings) =>
      await safeDb(
        async (tx) =>
          await insertChatTurnAcceptanceOnTx({ pings, acceptance, tx }),
      ),
  );
  if (Result.isError(inserted)) {
    panic("Could not seed chat turn", inserted.error);
  }
  const claimed = await claimChatTurnForExecution({
    acceptedTurnId: acceptance.id,
    incomingMessageId: userMessageId,
    incomingMessageRole: "user",
    organizationId: ids.orgA,
    safeDb,
    threadId,
    userId: ids.userA1,
    workspaceId: ids.wsA1,
  });
  if (Result.isError(claimed)) {
    panic("Could not claim seeded chat turn", claimed.error);
  }
  await testDb.insert(chatMessages).values({
    id: checkpointMessageId,
    threadId,
    userId: ids.userA1,
    workspaceId: ids.wsA1,
    role: "assistant",
    content: toPersistedChatMessageContentV3(answer),
  });
  return {
    checkpointMessageId,
    execution: claimed.value ?? panic("Expected the seeded turn claimed"),
    threadId,
  };
};

const memberOf = (userId: SafeId<"user">, safeDb: SnapshotSafeDb) => ({
  getActiveWorkspaceIds: async () => await Promise.resolve([ids.wsA1]),
  recordAuditEvent: noAudit,
  safeDb,
  user: { id: userId, email: `${userId}@example.test` },
});

const load = async (
  seeded: SeededTurn,
  member = memberOf(ids.userA1, safeDbOf(ids.userA1, ids.wsA1)),
) => {
  const loaded = await loadStoredTurnSettlement({
    checkpointMessageId: seeded.checkpointMessageId,
    createRefRegistry: createChatRefRegistry,
    execution: seeded.execution,
    flushSearchRepairs: async () => {},
    member,
    threadId: seeded.threadId,
  });
  if (Result.isError(loaded)) {
    panic("Could not read the stored turn", loaded.error);
  }
  return loaded.value;
};

const loadedContext = async (
  seeded: SeededTurn,
): Promise<StreamedTurnSettlementContext> => {
  const loaded = await load(seeded);
  if (loaded.type !== "loaded") {
    return panic(`Expected the stored turn loaded, got ${loaded.type}`);
  }
  return loaded.context;
};

const completedAnswer = (
  seeded: SeededTurn,
  parts: ChatPart[],
): PersistableTerminalAssistantMessage => ({
  ...toPersistableChatMessage({
    id: seeded.checkpointMessageId,
    parts,
    role: "assistant",
  }),
  metadata: { turnOutcome: { type: "completed" } },
  role: "assistant",
});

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

const SAYS_DONE = [
  {
    type: EventType.TEXT_MESSAGE_START,
    messageId: "run-says",
    role: "assistant",
  },
  {
    type: EventType.TEXT_MESSAGE_CONTENT,
    messageId: "run-says",
    delta: DONE.content,
  },
  { type: EventType.TEXT_MESSAGE_END, messageId: "run-says" },
  {
    type: EventType.RUN_FINISHED,
    finishReason: "stop",
    runId: "run-continued",
    threadId: "thread-continued",
  },
] as const satisfies StreamChunk[];

/**
 * Run `chunks` over the turn's stored answer as it is handed the run, and
 * store what the run ends with.
 */
const continueAnswer = async ({
  chunks,
  context,
  prepare = (answer) => structuredClone(answer),
}: {
  chunks: readonly PublicStreamChunk[];
  context: StreamedTurnSettlementContext;
  prepare?: (answer: ChatMessage) => ChatMessage;
}) => {
  const handedAnswer = prepare(
    context.turn.owningAssistantMessage ??
      panic("The seeded turn continues an answer"),
  );
  const { finished } = await processTurn({
    initialMessages: [handedAnswer],
    source: (async function* () {
      yield* await Promise.resolve(chunks);
    })(),
  });
  const stored = await persistStreamedTurn({
    context,
    event: {
      ...(finished ?? panic("The run did not finish")),
      handedAnswer,
    },
  });
  expect(stored.isOk() ? stored.value.settlement : stored.error).toEqual({
    type: "stored",
    outcome: { type: "completed" },
  });
  return { handedAnswer };
};

describe("a turn settled from its stored rows", () => {
  test("continues the stored answer as a harness's, inside the member's matters", async () => {
    const seeded = await seedRunningTurnWithCheckpoint();
    const context = await loadedContext(seeded);

    expect(context.turn.owningAssistantMessage?.id).toBe(
      seeded.checkpointMessageId,
    );
    expect(context.turn.owningAssistantMessage?.parts).toEqual([READING]);
    expect(context.turn.workspaceId).toBe(ids.wsA1);
    expect(context.turn.sendMode).toBeNull();
    expect(context.history.existingIds.has(seeded.checkpointMessageId)).toBe(
      true,
    );
    expect(context.toolCalls.ownership).toBe("harness");
    // No pins: an agent's tools reach every matter the member can use.
    expect([...context.refs.opaqueReadWorkspaceIds]).toEqual([ids.wsA1]);
  });

  test("stores the run's answer on the stored one and completes the turn", async () => {
    const seeded = await seedRunningTurnWithCheckpoint();
    const context = await loadedContext(seeded);

    const stored = await persistStreamedTurn({
      context,
      event: {
        handedAnswer: context.turn.owningAssistantMessage,
        outcome: { type: "completed" },
        responseMessage: completedAnswer(seeded, [READING, HARNESS_CALL, DONE]),
      },
    });

    expect(stored.isOk() ? stored.value.settlement : stored.error).toEqual({
      type: "stored",
      outcome: { type: "completed" },
    });
    const turn = await readTurn(seeded.execution.id);
    expect(turn.status).toBe("completed");
    expect(turn.assistantMessageId).toBe(seeded.checkpointMessageId);
    expect(turn.executionId).toBeNull();
    const message = await readMessage(seeded.checkpointMessageId);
    expect(
      message.parts.flatMap((part) =>
        part.type === "text" ? [part.content] : [],
      ),
    ).toEqual([READING.content, DONE.content]);
    expect(
      message.parts.some(
        (part) => part.type === "tool-call" && part.id === HARNESS_CALL.id,
      ),
    ).toBe(true);
  });

  test.each([
    {
      name: "a failed run that stopped inside a call",
      outcome: { type: "failed", error: "unknown" },
      call: {
        ...SERVER_CALL,
        arguments: '{"cursor":"ab',
        input: undefined,
        output: undefined,
        state: "input-streaming",
      },
    },
    {
      name: "a completed run whose call failed its checks",
      outcome: { type: "completed" },
      call: { ...SERVER_CALL, arguments: '{"limit":', input: { limit: 5 } },
    },
  ] satisfies {
    name: string;
    outcome: ChatTurnOutcome;
    call: ChatPart;
  }[])("keeps the answer of $name", async ({ call, outcome }) => {
    const seeded = await seedRunningTurnWithCheckpoint();
    const context = await loadedContext(seeded);

    const stored = await persistStreamedTurn({
      context: {
        ...context,
        toolCalls: {
          ownership: "cloud",
          offer: ChatTurnOffer.none(),
        },
      },
      event: {
        handedAnswer: context.turn.owningAssistantMessage,
        outcome,
        responseMessage: {
          ...completedAnswer(seeded, [READING, call, DONE]),
          metadata: { turnOutcome: outcome },
        },
      },
    });

    expect(stored.isOk() ? stored.value.settlement : stored.error).toEqual({
      type: "stored",
      outcome,
    });
    const turn = await readTurn(seeded.execution.id);
    expect(turn.status).toBe(outcome.type);
    expect(turn.executionId).toBeNull();
    const { parts } = await readMessage(seeded.checkpointMessageId);
    expect(
      parts.flatMap((part) => (part.type === "text" ? [part.content] : [])),
    ).toEqual([READING.content, DONE.content]);
    // The call is stored closed, so no later turn runs it or waits on it.
    expect(findUnsettledStoredToolCalls({ outcome: "failed", parts })).toEqual(
      [],
    );
    expect(
      parts.flatMap((part) =>
        part.type === "tool-call" ? [[part.id, part.state]] : [],
      ),
    ).toEqual([[SERVER_CALL.id, "error"]]);
  });

  test("refuses a call the computer did not run, and leaves the turn running", async () => {
    const seeded = await seedRunningTurnWithCheckpoint();
    const context = await loadedContext(seeded);

    const stored = await persistStreamedTurn({
      context,
      event: {
        handedAnswer: context.turn.owningAssistantMessage,
        outcome: { type: "completed" },
        responseMessage: completedAnswer(seeded, [READING, SERVER_CALL]),
      },
    });

    expect(stored.isErr() ? stored.error.code : "stored").toBe("persistence");
    const turn = await readTurn(seeded.execution.id);
    expect(turn.status).toBe("running");
    expect(turn.executionId).toBe(seeded.execution.executionId);
  });

  test("keeps the ids of matters the computer was not handed", async () => {
    const listed = {
      ...HARNESS_CALL,
      arguments: JSON.stringify({ matter_id: ids.wsA2 }),
      input: { matter_id: ids.wsA2 },
      output: { documents: [], matter_id: ids.wsA2 },
    } satisfies ChatPart;
    const listedResult = {
      content: JSON.stringify(listed.output),
      state: "complete",
      toolCallId: listed.id,
      type: "tool-result",
    } satisfies ChatPart;
    const seeded = await seedRunningTurnWithCheckpoint({
      data: [listed, listedResult],
    });
    const context = await loadedContext(seeded);

    const { handedAnswer } = await continueAnswer({
      chunks: SAYS_DONE,
      context,
      prepare: (answer) =>
        guardModelMessages({
          messages: [answer],
          workspaceIds: matterIdsWithheldFrom(
            { type: "local_run", scopedMatterIds: [ids.wsA1] },
            [ids.wsA1, ids.wsA2],
          ),
        }).at(0) ?? panic("Expected the guarded answer"),
    });

    expect(JSON.stringify(handedAnswer.parts)).not.toContain(ids.wsA2);
    const { parts } = await readMessage(seeded.checkpointMessageId);
    expect(parts.slice(0, 2)).toEqual([listed, listedResult]);
    expect(parts.at(2)).toEqual(DONE);
  });

  test("finds nothing to continue without the stored answer", async () => {
    const seeded = await seedRunningTurnWithCheckpoint();

    expect(
      (
        await load({
          ...seeded,
          checkpointMessageId: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
        })
      ).type,
    ).toBe("checkpoint-missing");
  });

  test("reads no thread the member does not own", async () => {
    const seeded = await seedRunningTurnWithCheckpoint();

    expect(
      (await load(seeded, memberOf(ids.userA2, safeDbOf(ids.userA2, ids.wsA1))))
        .type,
    ).toBe("thread-unavailable");
  });
});

describe("an answer a draft is checked in", () => {
  const FIRST_DRAFT_ID = "call-draft";
  const REVISED_DRAFT_ID = "call-draft-revised";
  const FINDING = {
    kind: "date",
    fixability: "fixable",
    problem: "Datum uzavření neodpovídá zdrojové smlouvě.",
    sourceQuote: "Smlouva se uzavírá dne 3. 3. 2026.",
    draftQuote: "Smlouva se uzavírá dne 3. 4. 2026.",
  } as const satisfies DraftFinding;
  const read = asTestRaw<ChatPart>({
    arguments: JSON.stringify({ document_id: "ent_1" }),
    id: "call-read",
    input: { document_id: "ent_1" },
    metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "server" },
    name: "read_content_across_matters",
    output: { name: "Smlouva o úvěru.docx", text: FINDING.sourceQuote },
    state: "complete",
    type: "tool-call",
  });
  const draftOf = (id: string, source: string): ChatPart[] => {
    const input = { name: "Smlouva o úvěru", source };
    const output = {
      success: true as const,
      destination: "draft" as const,
      fileName: "Smlouva o úvěru.docx",
      fixes: [],
      warnings: [],
    };
    return [
      {
        arguments: JSON.stringify(input),
        id,
        input,
        metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "client" },
        name: CREATE_DOCUMENT_TOOL_NAME,
        output,
        state: "complete",
        type: "tool-call",
      },
      {
        content: JSON.stringify(output),
        state: "complete",
        toolCallId: id,
        type: "tool-result",
      },
    ];
  };
  const requestOf = (seeded: SeededTurn): ChatMessage => ({
    id: `request-${seeded.threadId}`,
    parts: [{ content: "Připrav smlouvu podle podkladu.", type: "text" }],
    role: "user",
  });
  const verificationOf = (parts: readonly ChatPart[], id: string) =>
    parts.flatMap((part) =>
      part.type === "tool-call" &&
      part.id === id &&
      isRecord(part.output) &&
      "verification" in part.output
        ? [part.output["verification"]]
        : [],
    );

  test("stores the check on the draft, so a revised one is not checked again", async () => {
    const seeded = await seedRunningTurnWithCheckpoint({
      data: [read, ...draftOf(FIRST_DRAFT_ID, FINDING.draftQuote)],
    });
    const context = await loadedContext(seeded);
    const checks: unknown[] = [];
    const check = async (messages: ChatMessage[]) =>
      await settleDraftVerification({
        generate: async (request) => {
          checks.push(request);
          return await Promise.resolve({ findings: [FINDING] });
        },
        messages,
        now: () => 0,
        owningAssistantMessageId: seeded.checkpointMessageId,
        turnSignal: new AbortController().signal,
      });
    const owning =
      context.turn.owningAssistantMessage ?? panic("Expected the answer");
    const { resultChunk } = await check([requestOf(seeded), owning]);

    await continueAnswer({
      chunks: [
        resultChunk ?? panic("Expected the check's result"),
        ...SAYS_DONE,
      ],
      context: {
        ...context,
        toolCalls: {
          ownership: "cloud",
          offer: await ChatTurnOffer.of({
            connectorTools: undefined,
            place: "cloud",
            sandboxRun: undefined,
            tools: { [CREATE_DOCUMENT_TOOL_NAME]: createCreateDocumentTool() },
          }),
        },
      },
    });

    const stored = await readMessage(seeded.checkpointMessageId);
    expect(verificationOf(stored.parts, FIRST_DRAFT_ID)).toEqual([
      { status: "revised", findings: [FINDING] },
    ]);
    const revised = await check([
      requestOf(seeded),
      {
        ...stored,
        parts: [
          ...stored.parts,
          ...draftOf(REVISED_DRAFT_ID, FINDING.sourceQuote),
        ],
      },
    ]);
    expect(checks).toHaveLength(1);
    expect(
      revised.messages.flatMap(({ parts }) =>
        verificationOf(parts, REVISED_DRAFT_ID),
      ),
    ).toEqual([{ status: "not_applicable", reason: "round_used" }]);
  });
});

describe("the refs of an answer a run goes on with", () => {
  const taskSchema = toTanStackToolSchema(
    v.object({ matter_id: v.string(), name: v.string(), task_id: v.string() }),
  );
  /** A call that renames task `taskId`, before it is answered. */
  const renameOf = (id: string, taskId: string) => {
    const input = {
      task_id: taskId,
      matter_id: ids.wsA1,
      name: "Kupní smlouva",
    };
    return {
      arguments: JSON.stringify(input),
      id,
      input,
      metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "server" as const },
      name: "save_task" as const,
      type: "tool-call" as const,
    };
  };
  const renamed = (taskId: string) => ({ taskId, updated: true as const });
  const resultOf = (toolCallId: string, taskId: string) => ({
    content: JSON.stringify(renamed(taskId)),
    state: "complete" as const,
    toolCallId,
    type: "tool-result" as const,
  });
  /** `answer` as a run whose registry is `refRegistry` hands it its model. */
  const handedTo = (refRegistry: ChatRefRegistry) => (answer: ChatMessage) =>
    guardModelMessages({
      messages: hydrateAssistantMessageRefs({
        messages: [answer],
        refRegistry,
        workspaceId: ids.wsA1,
      }),
      workspaceIds: [ids.wsA1, ids.wsA2],
    }).at(0) ?? panic("Expected the prepared answer");

  test("name the same to the next turn, in a call the run left and in one it answered", async () => {
    const leftTaskId = toSafeId<"entity">(Bun.randomUUIDv7());
    const answeredTaskId = toSafeId<"entity">(Bun.randomUUIDv7());
    const left: ChatPart[] = [
      {
        ...renameOf("call-left", leftTaskId),
        output: renamed(leftTaskId),
        state: "complete",
      },
      resultOf("call-left", leftTaskId),
    ];
    const asked = renameOf("call-answered", answeredTaskId);
    const approval = { id: "approval-1", needsApproval: true, approved: true };
    const seeded = await seedRunningTurnWithCheckpoint({
      data: [...left, { ...asked, approval, state: "approval-responded" }],
      metadata: {
        refContext: {
          version: 2,
          refs: [],
          entities: [
            { taskId: leftTaskId, toolCallId: "call-left" },
            { taskId: answeredTaskId, toolCallId: asked.id },
          ].map(({ taskId, toolCallId }) => ({
            entity: resourceRef({ id: taskId, type: RESOURCE_TYPE.ENTITY }),
            toolCallId,
            workspace: resourceRef({
              id: ids.wsA1,
              type: RESOURCE_TYPE.WORKSPACE,
            }),
          })),
          unresolvedInputs: [],
          workspaceScope: [],
        },
        refEncoding: CHAT_REF_ENCODING.PERSISTED_RESOURCE_REFS_V2,
      },
    });
    const context = await loadedContext(seeded);

    // Task refs count up in the order the answer names them.
    const { handedAnswer } = await continueAnswer({
      chunks: [
        {
          type: EventType.TOOL_CALL_RESULT,
          messageId: "run-result",
          toolCallId: asked.id,
          content: JSON.stringify(renamed("ent_2")),
        },
        ...SAYS_DONE,
      ],
      context: {
        ...context,
        toolCalls: {
          ownership: "cloud",
          offer: await ChatTurnOffer.of({
            connectorTools: undefined,
            place: "cloud",
            sandboxRun: undefined,
            tools: {
              save_task: {
                name: "save_task",
                description: "Renames a task",
                inputSchema: taskSchema,
              },
            },
          }),
        },
      },
      prepare: handedTo(context.refs.registry),
    });
    expect(handedAnswer.parts).toMatchObject([
      { input: { task_id: "ent_1" }, output: renamed("ent_1") },
      { content: JSON.stringify(renamed("ent_1")) },
      { input: { task_id: "ent_2" } },
    ]);

    const stored = await readMessage(seeded.checkpointMessageId);
    const safeDb = safeDbOf(ids.userA1, ids.wsA1);
    const names = await safeDb(
      async (tx) =>
        await readChatThreadNames({ threadId: seeded.threadId, tx }),
    );
    const { refBindings, retiredRefs } = names.unwrap();
    const { parts } = handedTo(createChatRefRegistry(refBindings, retiredRefs))(
      stored,
    );
    expect(parts.slice(0, 2)).toEqual(handedAnswer.parts.slice(0, 2));
    expect(parts.at(2)).toMatchObject({
      input: { task_id: "ent_2" },
      output: renamed("ent_2"),
    });

    // As the thread read it back before the run.
    const before = context.turn.owningAssistantMessage?.parts ?? [];
    expect(before).toMatchObject([
      { input: { task_id: leftTaskId }, output: renamed(leftTaskId) },
      { content: JSON.stringify(renamed(leftTaskId)) },
      { input: { task_id: answeredTaskId } },
    ]);
    expect(stored.parts.slice(0, 2)).toEqual(before.slice(0, 2));
    expect(stored.parts.at(2)).toMatchObject({
      ...before.at(2),
      output: renamed(answeredTaskId),
      state: "complete",
    });
  });
});

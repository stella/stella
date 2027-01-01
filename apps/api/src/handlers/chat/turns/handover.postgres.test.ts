import { EventType } from "@tanstack/ai";
import type { StreamChunk, UIMessage } from "@tanstack/ai";
import { panic, Result } from "better-result";
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { and, asc, eq, sql } from "drizzle-orm";

import { harnessSessionId } from "@stll/agent-engine";
import { AI_FAILURE_CODES } from "@stll/api-contract/ai-errors";
import { CHAT_RUN_TARGET_KIND } from "@stll/api-contract/chat-run-target";
import { CHAT_THREAD_SHARE_REFUSAL_CODE } from "@stll/api-contract/chat-thread-shares";
import {
  DESKTOP_RUNNER_FEATURE_ID,
  type DesktopRunnerHarnessReport,
} from "@stll/api-contract/desktop-runner";
import { createTestClock, settledWithin, waitFor } from "@stll/test-kit";
import { createTestState } from "@stll/test-state";

import { member, organization, user } from "@/api/db/auth-schema";
import { rootDb } from "@/api/db/root";
import type { SafeDb } from "@/api/db/safe-db";
import {
  CHAT_TITLE_SOURCE,
  chatMessages,
  chatRunLogEntries,
  chatRunLogs,
  chatThreads,
  chatThreadShares,
  chatTurns,
  featureEnrolments,
  PROFESSIONAL_USE_ACCEPTANCE_SOURCE,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { env } from "@/api/env";
import {
  type AnswerQuoteChecker,
  NO_ANSWER_QUOTE_CHECKER,
} from "@/api/handlers/chat/answer-quote-checks";
import {
  chatMessageContentFromMessage,
  chatMessageFromPersisted,
  toPersistableChatMessage,
  toPersistedChatMessageContentV3,
} from "@/api/handlers/chat/chat-message-parts";
import { extractTitle } from "@/api/handlers/chat/chat-prompt";
import { createChatTurnBudget } from "@/api/handlers/chat/chat-turn-budget";
import {
  bindChatTurnRunId,
  claimChatTurnForExecution,
  createChatTurnAcceptance,
  insertChatTurnAcceptanceOnTx,
  OWNER_LOST_OUTCOME,
  reapOwnerlessChatTurnOnTx,
  USER_STOP_OUTCOME,
} from "@/api/handlers/chat/chat-turn-persistence";
import {
  CHAT_TURN_BOUNDARY_MODE,
  ChatTurnOwnership,
  chatTurnRelinquishmentOf,
  ChatTurnRun,
  chatTurnRunBoundOf,
} from "@/api/handlers/chat/chat-turn-run";
import {
  knownDecisionPassageStamper,
  NO_DECISION_PASSAGE_NUMBERS,
} from "@/api/handlers/chat/decision-passage-numbers";
import { generateThreadTitle } from "@/api/handlers/chat/generate-thread-title";
import { createLocalChatRun } from "@/api/handlers/chat/local-run-chunks";
import { servedHistoryReader } from "@/api/handlers/chat/message-page";
import {
  processServerChatStream,
  produceChatTurn,
  toChatMessage,
} from "@/api/handlers/chat/stream-chat";
import { createChatMessageIdMapper } from "@/api/handlers/chat/stream-message-identity";
import shareChatThread from "@/api/handlers/chat/thread-shares/share";
import {
  CHAT_TURN_ADOPTION_SKIPPED_EVENT,
  createChatTurnAdopter,
} from "@/api/handlers/chat/turns/adopt";
import {
  persistReleasedTurn,
  type StreamedTurnSettlementContext,
} from "@/api/handlers/chat/turns/settle";
import type {
  ChatMessage,
  ChatPart,
  PersistableChatMessage,
} from "@/api/handlers/chat/types";
import { createVisualResourceOrigin } from "@/api/handlers/visual-sandbox/resource-origin";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import { ORG_AI_CONFIG_STATUS } from "@/api/lib/ai-config-loader-core";
import { AI_MEMBER_ASSIGNMENT_REQUIRED_ERROR_CODE } from "@/api/lib/ai-config-response";
import {
  type CustomerCompletionDeps,
  customerCompletionDeps,
} from "@/api/lib/ai-execution/customer-completion";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { recordAccountProfessionalUse } from "@/api/lib/auth/professional-use";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { withChatRunPings } from "@/api/lib/chat/chat-run-pings";
import { answerChatTurnAdopterDoorbell } from "@/api/lib/chat/chat-turn-handover-doorbell";
import { createContextNoticeStamp } from "@/api/lib/chat/context-notice";
import {
  CHAT_CELL_CITATION_REF_PREFIX,
  createChatRefRegistry,
} from "@/api/lib/chat/ref-registry";
import type { ChatRefRegistry } from "@/api/lib/chat/ref-registry";
import { resolveServerStartedMember } from "@/api/lib/chat/server-started-member";
import { createStreamMessageCapture } from "@/api/lib/chat/stream-message-capture";
import type { PublicStreamChunk } from "@/api/lib/chat/tanstack-chat-runtime";
import {
  EMPTY_CHAT_THREAD_NAMES_READ,
  readChatThreadNames,
} from "@/api/lib/chat/thread-names";
import type { DesktopRunnerControl } from "@/api/lib/desktop-runner/control";
import { logger } from "@/api/lib/observability/logger";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { recordNewOrganizationAccessState } from "@/api/lib/usage/organization-access-state";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import {
  createComputer,
  harnessChunks,
} from "@/api/tests/helpers/fake-local-computer";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { requireAssignedSeats } from "@/api/tests/helpers/organization-usage-limits";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { installWatchedCloudModels } from "@/api/tests/helpers/watched-cloud-models";

// Runs as a postgres suite against the database the root pool reaches: the
// adopting task proves its member again through that pool, as a task
// started on the server does, and then works on the member's own
// connection, so every row the turn needs is written there too.
//
// The owner of a running local turn stops: an API task with a member's
// computer working on the turn, stopped through the path its shutdown takes,
// while another task listens for released turns. The computer never stops,
// the other task finishes the turn, and the thread and its viewers end with
// the one answer a single task would have produced.

const testState = createTestState({ file: import.meta.path, config: env });

const db = rootDb;
const clock = createTestClock();

/** A member of the fixture organization, and their own connection. */
type Member = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  safeDb: SafeDb;
};

const organizationId = mintAuthProviderId<"organization">();
const memberIds: SafeId<"user">[] = [];
/** Runs turns on their computer throughout. */
let staying: Member;
/** Leaves the organization while a turn of theirs waits for a task. */
let leaving: Member;
/** Works on no matter. */
let unassigned: Member;

/**
 * A member who may run chat turns on their computer: verified, accepted
 * professional use as any signed-in request has, enrolled in the feature.
 */
const seedMember = async (): Promise<Member> => {
  const userId = mintAuthProviderId<"user">();
  memberIds.push(userId);
  await db.insert(user).values({
    id: userId,
    name: "Handover fixture",
    email: `${userId}@example.test`,
    emailVerified: true,
  });
  const accepted = await recordAccountProfessionalUse({
    userId,
    source: PROFESSIONAL_USE_ACCEPTANCE_SOURCE.interactive,
  });
  expect(accepted.isOk()).toBe(true);
  await db.insert(member).values({
    id: mintAuthProviderIdValue(),
    organizationId,
    userId,
    role: "member",
    createdAt: new Date(clock.now()),
  });
  await db.insert(featureEnrolments).values({
    featureId: DESKTOP_RUNNER_FEATURE_ID,
    organizationId,
    userId,
  });
  const resolved = await resolveServerStartedMember({
    organizationId,
    userId,
    work: {
      type: "turn-handover",
      threadId: toSafeId<"chatThread">(Bun.randomUUIDv7()),
      turnId: toSafeId<"chatTurn">(Bun.randomUUIDv7()),
    },
    signal: new AbortController().signal,
  });
  const proved = resolved.isOk()
    ? resolved.value
    : panic("Could not prove the fixture member", resolved.error);
  if (proved.type !== "member") {
    return panic("The fixture member was not proved");
  }
  // A send would refuse a member whose organization's AI settings cannot be
  // read, and an adopted turn's follow-ups skip them the same way.
  expect((await proved.caller.getOrgAISettings()).orgAIConfigStatus).not.toBe(
    ORG_AI_CONFIG_STATUS.unreadable,
  );
  return { organizationId, userId, safeDb: proved.caller.safeDb };
};

const noAudit: AuditRecorder = async () => {
  await Promise.resolve();
};

const QUESTION = "Run the test suite";
/** More text than any chat model's history keeps without a summary. */
const LONG_QUESTION = `${QUESTION}. ${"The lease runs until the end of April. ".repeat(20_000)}`;
const HOUR_MS = 60 * 60 * 1000;

/** Each step's bound, so a stuck step names itself before the test's own. */
const STEP_TIMEOUT_MS = 8000;

const toolCall = {
  id: "item_9",
  name: "command_execution",
  input: { command: "bun test" },
};

/** A computer, and the wait until its owner read every event it stored. */
const createReadComputer = () => {
  const computer = createComputer();
  const read = Promise.withResolvers<undefined>();
  const { control } = computer.context;
  computer.context.control = {
    ...control,
    // A read asks for the run's state only once no stored event is left.
    readRun: async (options) => {
      read.resolve(undefined);
      return await control.readRun(options);
    },
  };
  return {
    computer,
    caughtUp: async () => {
      await settledWithin(read.promise, {
        description: "the owner's read to catch up with the computer",
        timeoutMs: STEP_TIMEOUT_MS,
      });
    },
  };
};

/** The computer's turn, split where the owner stops. */
const turnHalves = async () => {
  const chunks = await harnessChunks([
    {
      type: "session.started",
      sessionId: harnessSessionId("session-handover"),
      continuation: { type: "fresh" },
    },
    { type: "text.delta", messageId: "answer", delta: "Running the tests. " },
    { type: "tool.started", toolCall },
    {
      type: "tool.completed",
      toolCall,
      result: { content: "12 pass", status: "succeeded" },
    },
    { type: "text.delta", messageId: "answer", delta: "All tests pass." },
    {
      type: "text.completed",
      messageId: "answer",
      text: "Running the tests. All tests pass.",
    },
    { type: "turn.completed", usage: null, boundary: null },
  ]);
  const read =
    chunks.findIndex(({ type }) => type === EventType.TEXT_MESSAGE_CONTENT) + 1;
  return { before: chunks.slice(0, read), after: chunks.slice(read) };
};

/** `owner` asks in a thread of theirs, and a send claims the turn for its run. */
const askInThread = async ({
  asked,
  owner,
  threadId,
}: {
  asked: string;
  owner: Member;
  threadId: SafeId<"chatThread">;
}) => {
  const userMessageId = toSafeId<"chatMessage">(Bun.randomUUIDv7());
  const question = { content: asked, type: "text" } as const;
  await db.insert(chatMessages).values({
    id: userMessageId,
    threadId,
    userId: owner.userId,
    workspaceId: null,
    role: "user",
    content: toPersistedChatMessageContentV3({ data: [question] }),
  });
  const acceptance = createChatTurnAcceptance({
    source: { type: "member" },
    organizationId: owner.organizationId,
    threadId,
    userId: owner.userId,
    userMessageId,
    workspaceId: null,
  });
  const { safeDb } = owner;
  const inserted = await withChatRunPings(
    async (pings) =>
      await safeDb(
        async (tx) =>
          await insertChatTurnAcceptanceOnTx({ pings, acceptance, tx }),
      ),
  );
  if (Result.isError(inserted)) {
    return panic("Could not seed the turn", inserted.error);
  }
  if (inserted.value.type !== "accepted") {
    return panic("The thread refused the question: a turn still runs in it");
  }
  const claimed = await claimChatTurnForExecution({
    acceptedTurnId: acceptance.id,
    incomingMessageId: userMessageId,
    incomingMessageRole: "user",
    organizationId: owner.organizationId,
    safeDb,
    threadId,
    userId: owner.userId,
    workspaceId: null,
  });
  const execution = Result.isOk(claimed)
    ? (claimed.value ?? panic("The seeded turn was not claimed"))
    : panic("Could not claim the seeded turn", claimed.error);
  const runId = `chat-run-${execution.id}`;
  const bound = await bindChatTurnRunId({ execution, runId, safeDb });
  if (Result.isError(bound)) {
    return panic("Could not bind the turn's run", bound.error);
  }
  const userMessage = toPersistableChatMessage({
    id: userMessageId,
    parts: [question],
    role: "user",
  });
  return { execution, owner, runId, threadId, userMessage };
};

type SeededTurn = Awaited<ReturnType<typeof askInThread>>;

/** A new thread of `owner`'s whose first turn a send claimed for its run. */
const seedClaimedTurn = async (
  owner: Member,
  asked = QUESTION,
): Promise<SeededTurn> => {
  const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  await db.insert(chatThreads).values({
    id: threadId,
    organizationId: owner.organizationId,
    title: extractTitle([{ content: asked, type: "text" }]),
    userId: owner.userId,
    workspaceId: null,
  });
  return await askInThread({ asked, owner, threadId });
};

/** What the task that started a turn stores its answer with. */
const settlementContextOf = ({
  owningAssistantMessage,
  readableMatters = [],
  registry = createChatRefRegistry(),
  seeded: { execution, owner, threadId, userMessage },
}: {
  owningAssistantMessage?: PersistableChatMessage;
  /** The matters the run's token could read. */
  readableMatters?: readonly SafeId<"workspace">[];
  /** The refs the run was shown. */
  registry?: ChatRefRegistry;
  seeded: SeededTurn;
}): StreamedTurnSettlementContext => {
  const messages = [
    userMessage,
    ...(owningAssistantMessage === undefined ? [] : [owningAssistantMessage]),
  ];
  // As a send does when its run starts.
  registry.startReads();
  return {
    turn: {
      execution,
      threadId,
      userId: owner.userId,
      workspaceId: null,
      owningAssistantMessage,
      sendMode: null,
    },
    history: { messages, existingIds: new Set(messages.map(({ id }) => id)) },
    threadNames: EMPTY_CHAT_THREAD_NAMES_READ,
    refs: {
      registry,
      readWorkspaceIds: registry.getReadWorkspaceIds,
      accessibleWorkspaceIds: new Set([
        ...registry.getObservedWorkspaceIds(),
        ...readableMatters,
      ]),
      opaqueReadWorkspaceIds: readableMatters,
    },
    toolCalls: { ownership: "harness" },
    member: { recordAuditEvent: noAudit, safeDb: owner.safeDb },
    flushSearchRepairs: async () => {},
  };
};

/**
 * The task that started the turn: its run reads the computer and pumps the
 * turn's log. Nothing settles the turn here; this task only releases it.
 */
const startOwner = async ({
  computer,
  readableMatters = [],
  registry = createChatRefRegistry(),
  seeded,
}: {
  computer: ReturnType<typeof createComputer>;
  readableMatters?: readonly SafeId<"workspace">[];
  /** The refs the run was shown. */
  registry?: ChatRefRegistry;
  seeded: SeededTurn;
}) => {
  const context = settlementContextOf({ readableMatters, registry, seeded });
  const ownership = new ChatTurnOwnership();
  const { owner } = seeded;
  const { safeDb } = owner;
  const run = new ChatTurnRun({
    ownership,
    connectors: undefined,
    // No beat falls into a test: each says itself what the turn row holds.
    heartbeat: { intervalMs: HOUR_MS, renewEvery: 1000 },
    bound: chatTurnRunBoundOf(CHAT_RUN_TARGET_KIND.local),
    mode: CHAT_TURN_BOUNDARY_MODE.rawOverride,
    owner: {
      sender: { organizationId: owner.organizationId, role: "member" },
      flushSearchRepairs: async () => {},
      execution: seeded.execution,
      owningAssistantMessage: undefined,
      recordAuditEvent: noAudit,
      safeDb,
      threadId: seeded.threadId,
      userId: owner.userId,
      workspaceId: null,
    },
  });
  const settledHere: unknown[] = [];
  const production = produceChatTurn({
    source: createLocalChatRun(
      { ...computer.context, chatThreadId: seeded.threadId },
      {
        type: "start",
        browserSiteGrants: [],
        agentPermissions: { limit: "none", stored: [] },
        target: {
          kind: "local",
          harness: "codex",
          model: "local-model",
          approvals: "ask",
          reasoningEffort: null,
        },
        network: { mode: "open" },
        auditNetworkRefusal: async () => {
          await Promise.resolve();
        },
      },
    ).stream({
      chatRunId: seeded.runId,
      chatTurnId: seeded.execution.id,
      messages: [],
      instructions: "You are stella.",
      resume: undefined,
      abortSignal: run.control.abortController.signal,
      handOverSignal: run.control.handOverSignal,
      historyTrimmed: false,
    }),
    run,
    safeDb,
    organizationId: owner.organizationId,
    runId: seeded.runId,
    threadId: seeded.threadId,
    thirdPartyBoundary: { type: "raw" },
    latestMessageId: seeded.userMessage.id,
    initialMessages: [seeded.userMessage],
    restorationPairs: [],
    owningAssistantMessageId: undefined,
    turnBudget: createChatTurnBudget({ owningMessage: undefined }),
    contextNotice: createContextNoticeStamp(null),
    dismissesAwaited: false,
    answerSoFar: "none",
    stampAnswer: (message) => message,
    storedHistory: {
      rewrittenOnAcceptance: [],
      loadServed: servedHistoryReader({
        historyIds: [seeded.userMessage.id],
        safeDb,
        threadId: seeded.threadId,
      }),
    },
    visualOrigin: createVisualResourceOrigin({ persistedParts: [] }),
    passageStamper: knownDecisionPassageStamper(NO_DECISION_PASSAGE_NUMBERS),
    usedSkillIds: new Set([toSafeId<"agentSkill">(Bun.randomUUIDv7())]),
    // The owner's part of the answer read an earlier version of the document.
    versionMetadata: () => ({ answeredFromVersion: 2 }),
    answerQuoteChecker: NO_ANSWER_QUOTE_CHECKER,
    resolveAssistantTextRefs: registry.resolveAssistantTextRefs,
    resolveAssistantToolInputRefs: undefined,
    resolveAssistantToolOutputRefs: undefined,
    resolveAssistantValueRefs: registry.resolveAssistantValueRefs,
    onFinish: async (event) => {
      settledHere.push(event);
      return await Promise.resolve({ type: "not-owned" });
    },
    onRelease: async (event) => await persistReleasedTurn({ context, event }),
  });
  await run.pump(production.output, production.durability);
  return { ownership, settledHere };
};

const readTurn = async (turnId: SafeId<"chatTurn">) =>
  (await db.select().from(chatTurns).where(eq(chatTurns.id, turnId))).at(0) ??
  panic("Expected the turn row");

const readLog = async (runId: string): Promise<StreamChunk[]> =>
  (
    await db
      .select({ chunk: chatRunLogEntries.chunk })
      .from(chatRunLogEntries)
      .where(
        and(
          eq(chatRunLogEntries.organizationId, organizationId),
          eq(chatRunLogEntries.runId, runId),
        ),
      )
      .orderBy(asc(chatRunLogEntries.seq))
  ).map(({ chunk }) => asTestRaw<StreamChunk>(chunk));

const readAnswer = async (messageId: SafeId<"chatMessage">) => {
  const [row] = await db
    .select({
      content: chatMessages.content,
      id: chatMessages.id,
      role: chatMessages.role,
    })
    .from(chatMessages)
    .where(eq(chatMessages.id, messageId));
  return chatMessageFromPersisted(row ?? panic("Expected the stored answer"));
};

/** The matters a thread's readers must be able to open. */
const readThreadMatters = async (threadId: SafeId<"chatThread">) => {
  const [row] = await db
    .select({ dataWorkspaceIds: chatThreads.dataWorkspaceIds })
    .from(chatThreads)
    .where(eq(chatThreads.id, threadId));
  return (row ?? panic("Expected the thread")).dataWorkspaceIds;
};

/** A matter `owner` works on. */
const seedMatter = async (owner: Member) => {
  const matterId = toSafeId<"workspace">(Bun.randomUUIDv7());
  await db.insert(workspaces).values({
    id: matterId,
    organizationId: owner.organizationId,
    name: "Handover fixture matter",
    reference: matterId,
  });
  await db.insert(workspaceMembers).values({
    id: toSafeId<"workspaceMember">(Bun.randomUUIDv7()),
    userId: owner.userId,
    workspaceId: matterId,
  });
  return matterId;
};

/** The messages of a thread `reader`'s own row access shows them. */
const readableMessages = async (
  { safeDb }: Member,
  threadId: SafeId<"chatThread">,
) => {
  const read = await safeDb(
    async (tx) =>
      await tx
        .select({ content: chatMessages.content, id: chatMessages.id })
        .from(chatMessages)
        .where(eq(chatMessages.threadId, threadId)),
  );
  return read.isOk()
    ? read.value
    : panic("Could not read as the member", read.error);
};

/** `owner` shares the thread with `invitee` to read, as the page asks it. */
const shareThread = async ({
  invitee,
  owner,
  threadId,
}: {
  invitee: Member;
  owner: Member;
  threadId: SafeId<"chatThread">;
}) => {
  const route = "/v1/chat/threads/:threadId/shares" satisfies ApiRoutePath;
  return await shareChatThread.handler(
    asTestRaw<Parameters<typeof shareChatThread.handler>[0]>({
      body: { role: "view", userId: invitee.userId },
      memberRole: sessionMemberRole("member"),
      params: { threadId },
      recordAuditEvent: noAudit,
      request: new Request(`https://api.stella.test${route}`),
      route,
      safeDb: owner.safeDb,
      session: { activeOrganizationId: owner.organizationId },
      user: { id: owner.userId },
    }),
  );
};

/**
 * Passes a released turn's adopt-by with nobody to take it, and ends it as a
 * vanished owner's, through the settlement the scheduled run applies.
 */
const endAtAdoptBy = async ({ execution, threadId }: SeededTurn) => {
  await db
    .update(chatTurns)
    .set({
      leaseExpiresAt: sql`${chatTurns.createdAt} + interval '1 millisecond'`,
    })
    .where(eq(chatTurns.id, execution.id));
  await withChatRunPings(
    async (pings) =>
      await db.transaction(
        async (tx) => await reapOwnerlessChatTurnOnTx({ pings, threadId, tx }),
      ),
  );
  const ended = await readTurn(execution.id);
  expect(ended.status).toBe("interrupted");
  expect(ended.interruptionReason).toBe(OWNER_LOST_OUTCOME.reason);
};

/** What an answer says, without the bookkeeping each store adds. */
const sayings = (parts: readonly ChatPart[]) =>
  parts.map((part) => {
    if (part.type === "text") {
      return ["text", part.content];
    }
    if (part.type === "tool-call") {
      return ["tool-call", part.name, part.arguments, part.state];
    }
    if (part.type === "tool-result") {
      return ["tool-result", part.toolCallId, part.state];
    }
    return [part.type];
  });

/** What `capture` keeps of the answer a page builds from a turn's log. */
const fromPageAnswer = <TKept>(
  chunks: readonly StreamChunk[],
  capture: (message: UIMessage) => TKept | null,
) => {
  const { processor, message } = createStreamMessageCapture({
    initialMessages: [],
    capture,
  });
  for (const chunk of chunks) {
    processor.processChunk(chunk);
  }
  processor.finalizeStream();
  return message() ?? panic("The page built no answer");
};

/** The answer a page builds from the chunks of a turn's log. */
const pageAnswer = (chunks: readonly StreamChunk[]) =>
  fromPageAnswer(chunks, (message) => toChatMessage(message));

/** The answer and the chunks one task reading the whole turn produces. */
const uninterrupted = async (chunks: readonly StreamChunk[]) => {
  const computer = createComputer();
  computer.events(chunks);
  computer.finish();
  const { processor, message } = createStreamMessageCapture({
    initialMessages: [],
    capture: toChatMessage,
  });
  const emitted: PublicStreamChunk[] = [];
  const finished: { answer?: ChatMessage } = {};
  const never = new AbortController().signal;
  for await (const chunk of processServerChatStream({
    abortSignal: never,
    deadlineSignal: never,
    getResponseMessage: message,
    initialMessages: [],
    mapMessageId: createChatMessageIdMapper(() =>
      toSafeId<"chatMessage">(Bun.randomUUIDv7()),
    ),
    processor,
    source: createLocalChatRun(computer.context, {
      type: "start",
      browserSiteGrants: [],
      agentPermissions: { limit: "none", stored: [] },
      target: {
        kind: "local",
        harness: "codex",
        model: "local-model",
        approvals: "ask",
        reasoningEffort: null,
      },
      network: { mode: "open" },
      auditNetworkRefusal: async () => {
        await Promise.resolve();
      },
    }).stream({
      chatRunId: "chat-run-whole",
      chatTurnId: toSafeId<"chatTurn">(Bun.randomUUIDv7()),
      messages: [],
      instructions: "You are stella.",
      resume: undefined,
      abortSignal: never,
      handOverSignal: never,
      historyTrimmed: false,
    }),
    onFinish: ({ responseMessage }) => {
      finished.answer = responseMessage;
    },
  })) {
    emitted.push(chunk);
  }
  return {
    answer: finished.answer ?? panic("The whole turn did not finish"),
    page: pageAnswer(emitted),
  };
};

const READY_FOR_COMPLETIONS: DesktopRunnerHarnessReport = {
  id: "claude-code",
  state: "ready",
  version: "1.0.0",
  capabilities: ["completion"],
  approvalModes: ["ask"],
  models: [
    { id: "sonnet", label: "Sonnet", isDefault: true, reasoningEfforts: [] },
  ],
};

/**
 * A member's connected computer that turns away every run it is asked for,
 * and counts them.
 */
const titleComputer = () => {
  let asked = 0;
  const completionDeps = (safeDb: SafeDb): CustomerCompletionDeps => {
    const deps = customerCompletionDeps(safeDb);
    return {
      ...deps,
      control: {
        ...deps.control,
        readMemberRunners: async () =>
          await Promise.resolve(
            Result.ok([
              {
                desktopId: Bun.randomUUIDv7(),
                appVersion: "1.0.0",
                connected: true,
                lastSeenAt: new Date(clock.now()),
                harnesses: [READY_FOR_COMPLETIONS],
                linkedFolders: [],
                approvedFolderIds: [],
              },
            ]),
          ),
        countOpenCompletionRuns: async () =>
          await Promise.resolve(Result.ok(0)),
        startCompletionRun: async () => {
          asked += 1;
          return await Promise.resolve(Result.ok({ type: "no_computer" }));
        },
      },
    };
  };
  return { asked: () => asked, completionDeps };
};

/**
 * A turn of the staying member's that its computer finishes for another task,
 * with the service's own follow-ups; the test only hears when each is over.
 */
const adoptWithServiceFollowUps = async ({
  asked,
  completionDeps,
}: {
  asked: string;
  completionDeps?: ReturnType<typeof titleComputer>["completionDeps"];
}): Promise<SeededTurn> => {
  const { before, after } = await turnHalves();
  const titled = Promise.withResolvers<undefined>();
  const stopping = new AbortController();
  try {
    const seeded = await seedClaimedTurn(staying, asked);
    const computer = createComputer();
    computer.events(before);
    const owner = await startOwner({ computer, seeded });
    expect(
      await owner.ownership.relinquish(chatTurnRelinquishmentOf(true)),
    ).toBe("stored");
    computer.events(after);
    computer.finish();
    const adopter = createChatTurnAdopter({
      signal: stopping.signal,
      flushSearchRepairs: async () => {},
      ownership: new ChatTurnOwnership(),
      runtime: {
        control: asTestRaw<DesktopRunnerControl>(computer.context.control),
        runBell: computer.context.runBell,
      },
      answerQuoteChecker: NO_ANSWER_QUOTE_CHECKER,
      followUps: {
        generateTitle: async (options) => {
          await generateThreadTitle({
            ...options,
            ...(completionDeps === undefined ? {} : { completionDeps }),
          });
          titled.resolve(undefined);
        },
      },
    });
    await adopter.adopt({
      organizationId,
      threadId: seeded.threadId,
      turnId: seeded.execution.id,
      userId: staying.userId,
    });
    await settledWithin(titled.promise, {
      description: "the adopted turn's follow-ups to end",
      timeoutMs: STEP_TIMEOUT_MS,
    });
    return seeded;
  } finally {
    stopping.abort();
  }
};

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

if (!databaseUrl || !runPostgresTests) {
  describe.skip("an owner stop mid-turn (postgres)", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {
      expect(runPostgresTests && Boolean(databaseUrl)).toBe(false);
    });
  });
} else {
  describe("an owner stop mid-turn (postgres)", () => {
    testState.beforeAll(async () => {
      await db.insert(organization).values({
        id: organizationId,
        name: "Handover fixture",
        slug: organizationId,
        createdAt: new Date(clock.now()),
      });
      await recordNewOrganizationAccessState(db, {
        organizationId,
        now: new Date(clock.now()),
      });
      testState.setConfig("API_FEATURE_ACCESS_GRANTS", {
        [DESKTOP_RUNNER_FEATURE_ID]: [{ type: "organization", organizationId }],
      });
      staying = await seedMember();
      leaving = await seedMember();
      unassigned = await seedMember();
    });

    afterAll(async () => {
      await db
        .delete(chatThreads)
        .where(eq(chatThreads.organizationId, organizationId));
      await db
        .delete(featureEnrolments)
        .where(eq(featureEnrolments.organizationId, organizationId));
      await deleteOrganizationsForTest(db, [organizationId]);
      for (const userId of memberIds) {
        await db.delete(user).where(eq(user.id, userId));
      }
    });

    test("hands the turn to another task, which finishes the one answer while the computer runs on", async () => {
      const { before, after } = await turnHalves();
      const whole = await uninterrupted([...before, ...after]);
      const seeded = await seedClaimedTurn(staying);
      const { caughtUp, computer } = createReadComputer();
      computer.events(before);
      const owner = await startOwner({ computer, seeded });
      // The owner is mid-turn, waiting on the computer.
      await caughtUp();

      // Another task listens for released turns, with the steps a completed
      // turn takes after it settles in the test's hand.
      const stopping = new AbortController();
      const titled: unknown[] = [];
      const quoteChecked: unknown[] = [];
      const quoteChecker: AnswerQuoteChecker = async (message) => {
        quoteChecked.push(message.parts.length);
        return await NO_ANSWER_QUOTE_CHECKER(message);
      };
      const adopter = createChatTurnAdopter({
        signal: stopping.signal,
        flushSearchRepairs: async () => {},
        ownership: new ChatTurnOwnership(),
        runtime: {
          control: asTestRaw<DesktopRunnerControl>(computer.context.control),
          runBell: computer.context.runBell,
        },
        answerQuoteChecker: quoteChecker,
        followUps: {
          generateTitle: async (options) => {
            titled.push(options);
            await Promise.resolve();
          },
        },
      });
      const adoptions: Promise<void>[] = [];
      const released: { answerId?: SafeId<"chatMessage"> } = {};
      // The ring is answered once the released turn has been read below, so
      // the adopter's claim cannot overtake those reads.
      const releaseRead = Promise.withResolvers<undefined>();
      const stopAnswering = answerChatTurnAdopterDoorbell((turn) => {
        adoptions.push(
          releaseRead.promise.then(async () => await adopter.adopt(turn)),
        );
      });
      try {
        // The owner's process stops, as its shutdown gives up its turns.
        expect(
          await owner.ownership.relinquish(chatTurnRelinquishmentOf(true)),
        ).toBe("stored");
        expect(owner.settledHere).toEqual([]);
        const releasedTurn = await readTurn(seeded.execution.id);
        expect(releasedTurn.status).toBe("handed-over");
        expect(releasedTurn.executionId).toBeNull();
        const checkpointId =
          releasedTurn.assistantMessageId ??
          panic("Expected the answer so far");
        released.answerId = checkpointId;
        expect(
          (await readAnswer(checkpointId)).metadata?.pendingLawSkillIds,
        ).toHaveLength(1);
        expect(
          sayings((await readAnswer(checkpointId)).parts).flat(),
        ).toContain("Running the tests. ");
        const [log] = await db
          .select({ closedAt: chatRunLogs.closedAt })
          .from(chatRunLogs)
          .where(eq(chatRunLogs.runId, seeded.runId));
        expect(log?.closedAt).toBeNull();
        releaseRead.resolve(undefined);

        // The computer works on through the gap and finishes the turn.
        computer.events(after);
        computer.finish();
        await settledWithin(Promise.all(adoptions), {
          description: "the rung task to take the turn",
          timeoutMs: STEP_TIMEOUT_MS,
        });
        expect(adoptions).toHaveLength(1);
        // Taken: the rung task's claim moved the turn back to running.
        expect((await readTurn(seeded.execution.id)).status).not.toBe(
          "handed-over",
        );
        await waitFor(
          async () => {
            const turn = await readTurn(seeded.execution.id);
            return turn.status === "running" || turn.status === "handed-over"
              ? undefined
              : turn;
          },
          {
            description: "the adopted turn's end",
            timeoutMs: STEP_TIMEOUT_MS,
          },
        );
      } finally {
        stopAnswering();
        stopping.abort();
      }

      const ended = await readTurn(seeded.execution.id);
      expect(ended.status).toBe("completed");
      // The adopter continued the stored answer under its id.
      expect(ended.assistantMessageId).toBe(released.answerId ?? null);
      const stored = await readAnswer(
        ended.assistantMessageId ?? panic("Expected the stored answer"),
      );
      expect(sayings(stored.parts)).toEqual(sayings(whole.answer.parts));
      expect(stored.metadata?.answeredFromVersion).toBe(2);
      // The adopter checked the answer's quotes, as the send would have.
      expect(quoteChecked).toHaveLength(1);

      // A page that tails the turn's log through the gap shows the same answer
      // as one that watched a single task, with one run start and one end.
      const logged = await readLog(seeded.runId);
      expect(sayings(pageAnswer(logged).parts)).toEqual(
        sayings(whole.page.parts),
      );
      expect(fromPageAnswer(logged, (message) => message)).toMatchObject({
        metadata: { answeredFromVersion: 2 },
      });
      expect(
        logged.filter((chunk) => chunk.type === EventType.RUN_STARTED),
      ).toHaveLength(1);
      const ends = logged.flatMap((chunk, index) =>
        chunk.type === EventType.RUN_FINISHED ||
        chunk.type === EventType.RUN_ERROR
          ? [index]
          : [],
      );
      expect(ends).toEqual([logged.length - 1]);

      // The computer was never told to stop.
      expect(computer.queued.interrupts).toBe(0);

      // A completed first turn: the new thread is titled from its question and
      // the answer once the turn is stored, so after its end is visible, as it
      // is after a send.
      await waitFor(
        async () => await Promise.resolve(titled.length > 0 ? true : undefined),
        {
          description: "the adopted turn's follow-ups",
          timeoutMs: STEP_TIMEOUT_MS,
        },
      );
      expect(titled).toEqual([
        expect.objectContaining({
          initialTitle: extractTitle(seeded.userMessage.parts),
          threadId: seeded.threadId,
        }),
      ]);
    });

    test("leaves a chat on the computer its answer and asks none of stella's models beside it, though the organization has them", async () => {
      const cloud = installWatchedCloudModels(testState);
      try {
        // Long enough that its thread would be summarized for the next turn.
        const seeded = await adoptWithServiceFollowUps({
          asked: LONG_QUESTION,
        });

        const ended = await readTurn(seeded.execution.id);
        expect(ended.status).toBe("completed");
        const answer = await readAnswer(
          ended.assistantMessageId ?? panic("Expected the stored answer"),
        );
        expect(sayings(answer.parts).flat().join(" ")).toContain(
          "All tests pass.",
        );
        const [thread] = await db
          .select({
            compactionScheduledAt: chatThreads.compactionScheduledAt,
            titleSource: chatThreads.titleSource,
          })
          .from(chatThreads)
          .where(eq(chatThreads.id, seeded.threadId));
        expect({ calledModels: cloud.called, thread }).toEqual({
          calledModels: [],
          thread: {
            compactionScheduledAt: null,
            titleSource: CHAT_TITLE_SOURCE.DEFAULT,
          },
        });
      } finally {
        cloud.restore();
      }
    });

    test("asks the member's computer alone for a title, and nothing once their seat is taken away", async () => {
      const lost = {
        nothing: {
          // The computer turns the run away as it starts.
          code: AI_FAILURE_CODES.local_runner_not_reached,
          asked: 1,
          take: async () =>
            await Promise.resolve(async () => {
              await Promise.resolve();
            }),
        },
        seat: {
          code: AI_MEMBER_ASSIGNMENT_REQUIRED_ERROR_CODE,
          asked: 0,
          take: async () => {
            testState.setConfig("FEATURE_ORG_ACCESS_STATE", true);
            return await requireAssignedSeats(organizationId);
          },
        },
      };
      const cloud = installWatchedCloudModels(testState);
      const info = spyOn(logger, "info");
      try {
        for (const { asked, code, take } of Object.values(lost)) {
          const computer = titleComputer();
          const adoptWithoutIt = async () => {
            const giveBack = await take();
            try {
              return await adoptWithServiceFollowUps({
                asked: QUESTION,
                completionDeps: computer.completionDeps,
              });
            } finally {
              await giveBack();
            }
          };
          const seeded = await adoptWithoutIt();
          expect((await readTurn(seeded.execution.id)).status).toBe(
            "completed",
          );
          expect({ code, asked: computer.asked() }).toEqual({ code, asked });
          expect(info).toHaveBeenCalledWith("chat.side_work.skipped", {
            "chat.side_work": "thread-title",
            "error.code": code,
            threadId: seeded.threadId,
          });
        }
        expect(cloud.called).toEqual([]);
      } finally {
        info.mockRestore();
        cloud.restore();
      }
    });

    test.each([
      { ends: "hands the turn over", status: "handed-over", stopFirst: false },
      { ends: "finds the member's stop", status: "cancelled", stopFirst: true },
    ])(
      "that $ends stores the matters and refs of its run with the answer",
      async ({ status, stopFirst }) => {
        // One matter the answer names, one it only began to name, and one the
        // run could read without the answer saying so.
        const namedId = await seedMatter(staying);
        const begunId = await seedMatter(staying);
        const readableId = await seedMatter(staying);
        const registry = createChatRefRegistry();
        const named = registry.toMatterMention({
          label: "Nájem Karlín",
          workspaceId: namedId,
        });
        const begun = registry
          .toMatterMention({ label: "Dodatek č. 2", workspaceId: begunId })
          .slice(0, -2);
        const seeded = await seedClaimedTurn(staying);
        const { caughtUp, computer } = createReadComputer();
        const chunks = await harnessChunks([
          {
            type: "session.started",
            sessionId: harnessSessionId("session-handover"),
            continuation: { type: "fresh" },
          },
          { type: "tool.started", toolCall },
          {
            type: "tool.completed",
            toolCall,
            result: {
              content: "Nájemní smlouva, účinná do 30. dubna",
              status: "succeeded",
            },
          },
          {
            type: "text.delta",
            messageId: "answer",
            delta: `The lease in ${named} runs until April, see ${begun}`,
          },
        ]);
        computer.events(chunks);
        const owner = await startOwner({
          computer,
          readableMatters: [readableId],
          registry,
          seeded,
        });
        await caughtUp();
        expect(await readThreadMatters(seeded.threadId)).toEqual([]);
        if (stopFirst) {
          await db
            .update(chatTurns)
            .set({ cancelRequestedAt: sql`now()` })
            .where(eq(chatTurns.id, seeded.execution.id));
        }

        expect(
          await owner.ownership.relinquish(chatTurnRelinquishmentOf(true)),
        ).toBe("stored");

        const turn = await readTurn(seeded.execution.id);
        expect(turn.status).toBe(status);
        const [answer] = await db
          .select({ id: chatMessages.id })
          .from(chatMessages)
          .where(
            and(
              eq(chatMessages.threadId, seeded.threadId),
              eq(chatMessages.role, "assistant"),
            ),
          );
        const { parts } = await readAnswer(
          (answer ?? panic("Expected the answer so far")).id,
        );
        expect(sayings(parts).flat().join(" ")).toContain("runs until April");
        // A stop counts what any stopped answer does: not the matter it only
        // began to name, which the thread showed before the run.
        const matters = (
          stopFirst ? [namedId, readableId] : [namedId, begunId, readableId]
        ).toSorted();
        expect((await readThreadMatters(seeded.threadId)).toSorted()).toEqual(
          matters,
        );
        // The next task's model may still write any ref this one was shown.
        // Row security shows a thread's names to its member alone, not to the
        // connection that seeds the fixture.
        const names = (
          await staying.safeDb(
            async (tx) =>
              await readChatThreadNames({ threadId: seeded.threadId, tx }),
          )
        ).unwrap();
        expect(names.source).toBe("ledger");
        const boundMatters = names.refBindings.flatMap((binding) =>
          binding.kind === "matter" ? [binding.workspace.id] : [],
        );
        if (stopFirst) {
          expect(boundMatters).toEqual([namedId]);
          expect(JSON.stringify(parts)).toContain(
            `#stella-workspace=${namedId}`,
          );
        } else {
          expect(boundMatters.toSorted()).toEqual(
            [namedId, begunId].toSorted(),
          );
          // No task goes on with the turn.
          await endAtAdoptBy(seeded);
          expect((await readThreadMatters(seeded.threadId)).toSorted()).toEqual(
            matters,
          );
        }

        // The thread is shared only with someone who can open its matters,
        // and read only by someone who still can.
        const share = await shareThread({
          invitee: unassigned,
          owner: staying,
          threadId: seeded.threadId,
        });
        expect(share).toMatchObject({
          code: 400,
          response: {
            code: CHAT_THREAD_SHARE_REFUSAL_CODE.inviteeLacksMatterAccess,
          },
        });
        const refusedMatters =
          "response" in share && "matters" in share.response
            ? share.response.matters.map((matter) => matter.id)
            : [];
        expect(refusedMatters.toSorted()).toEqual(matters.toSorted());
        expect(await readableMessages(staying, seeded.threadId)).toHaveLength(
          2,
        );
        await db
          .delete(workspaceMembers)
          .where(
            and(
              eq(workspaceMembers.workspaceId, readableId),
              eq(workspaceMembers.userId, staying.userId),
            ),
          );
        expect(await readableMessages(staying, seeded.threadId)).toEqual([]);
      },
    );

    test("that cannot store the release ends the turn at once, and the next question gets its own", async () => {
      // The thread is shared with someone who cannot open the matter the run
      // could read, so the thread refuses it.
      const readableId = await seedMatter(staying);
      const seeded = await seedClaimedTurn(staying);
      const { threadId } = seeded;
      await db.insert(chatThreadShares).values({
        invitedByUserId: staying.userId,
        organizationId,
        role: "view",
        targetKind: "member",
        threadId,
        userId: unassigned.userId,
      });
      const { caughtUp, computer } = createReadComputer();
      const { before } = await turnHalves();
      computer.events(before);
      const owner = await startOwner({
        computer,
        readableMatters: [readableId],
        seeded,
      });
      await caughtUp();

      expect(
        await owner.ownership.relinquish(chatTurnRelinquishmentOf(true)),
      ).toBe("stored");

      expect(await readTurn(seeded.execution.id)).toMatchObject({
        failureCode: "persistence",
        failureRetryable: true,
        status: "failed",
      });
      expect(await readThreadMatters(threadId)).toEqual([]);
      // The refused release left none of the run's text in the thread: only the
      // question, and the empty answer that says the turn failed.
      const messagesAfterRefusal = await readableMessages(staying, threadId);
      expect(messagesAfterRefusal).toHaveLength(2);
      expect(
        messagesAfterRefusal.find(({ id }) => id !== seeded.userMessage.id),
      ).toMatchObject({
        content: { data: [], metadata: { turnOutcome: { type: "failed" } } },
      });
      expect(JSON.stringify(messagesAfterRefusal)).toContain(QUESTION);
      expect(JSON.stringify(messagesAfterRefusal)).not.toContain(
        "Running the tests.",
      );
      const next = await askInThread({
        asked: "Did the tests pass?",
        owner: staying,
        threadId,
      });
      expect((await readTurn(next.execution.id)).status).toBe("running");
    });

    test("that finds the member's stop recorded first ends the turn as that stop", async () => {
      const seeded = await seedClaimedTurn(staying);
      await db
        .update(chatTurns)
        .set({ cancelRequestedAt: sql`now()` })
        .where(eq(chatTurns.id, seeded.execution.id));

      const released = await persistReleasedTurn({
        context: settlementContextOf({ seeded }),
        event: {
          handedAnswer: undefined,
          responseMessage: toPersistableChatMessage({
            id: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
            parts: [{ content: "Running the tests. ", type: "text" }],
            role: "assistant",
          }),
        },
      });

      expect(released.isOk() ? released.value : released.error).toEqual({
        type: "ended",
        settlement: { type: "stored", outcome: USER_STOP_OUTCOME },
      });
      const turn = await readTurn(seeded.execution.id);
      expect(turn.status).toBe("cancelled");
      expect(turn.cancellationReason).toBe("user-stop");
    });

    test.each([
      {
        left: "only the harness's finish",
        end: (
          computer: ReturnType<typeof createComputer>,
          finish: StreamChunk[],
        ) => {
          computer.events(finish);
          computer.finish();
        },
        outcome: { type: "completed" },
      },
      {
        left: "nothing, as its computer is gone",
        end: (computer: ReturnType<typeof createComputer>) => {
          computer.moveTo("lost");
        },
        outcome: { type: "failed", error: "local_runner_lost" },
      },
    ])(
      "whose adopter reads $left keeps the released answer and its matters, and ends as its run did",
      async ({ end, outcome }) => {
        const chunks = await harnessChunks([
          {
            type: "session.started",
            sessionId: harnessSessionId("session-handover"),
            continuation: { type: "fresh" },
          },
          { type: "tool.started", toolCall },
          {
            type: "tool.completed",
            toolCall,
            result: { content: "12 pass", status: "succeeded" },
          },
          { type: "text.delta", messageId: "answer", delta: "All tests pass." },
          {
            type: "text.completed",
            messageId: "answer",
            text: "All tests pass.",
          },
          { type: "turn.completed", usage: null, boundary: null },
        ]);
        const finish = chunks.splice(-1);
        expect(finish.map(({ type }) => type)).toEqual([
          EventType.RUN_FINISHED,
        ]);
        const seeded = await seedClaimedTurn(staying);
        const { caughtUp, computer } = createReadComputer();
        computer.events(chunks);
        const readFirst = await seedMatter(staying);
        const readNext = await seedMatter(staying);
        const owner = await startOwner({
          computer,
          readableMatters: [readFirst],
          seeded,
        });
        await caughtUp();
        expect(
          await owner.ownership.relinquish(chatTurnRelinquishmentOf(true)),
        ).toBe("stored");
        // The adopter's run reads another matter, and none the first one read.
        await db
          .update(chatThreads)
          .set({ contextMatterIds: [readNext] })
          .where(eq(chatThreads.id, seeded.threadId));
        expect(computer.chatReadSeq()).toBe(chunks.length);
        const answerId =
          (await readTurn(seeded.execution.id)).assistantMessageId ??
          panic("Expected the answer so far");
        const released = sayings((await readAnswer(answerId)).parts);
        expect(released.flat()).toContain("All tests pass.");

        end(computer, finish);
        const quoteChecked: ReturnType<typeof sayings>[] = [];
        const adopter = createChatTurnAdopter({
          signal: new AbortController().signal,
          flushSearchRepairs: async () => {},
          ownership: new ChatTurnOwnership(),
          runtime: {
            control: asTestRaw<DesktopRunnerControl>(computer.context.control),
            runBell: computer.context.runBell,
          },
          answerQuoteChecker: async (message) => {
            quoteChecked.push(sayings(message.parts));
            return await NO_ANSWER_QUOTE_CHECKER(message);
          },
          followUps: {
            generateTitle: async () => {},
          },
        });
        await adopter.adopt({
          organizationId,
          threadId: seeded.threadId,
          turnId: seeded.execution.id,
          userId: staying.userId,
        });

        const ended = await waitFor(
          async () => {
            const turn = await readTurn(seeded.execution.id);
            return turn.status === "running" ? undefined : turn;
          },
          {
            description: "the adopted turn's end",
            timeoutMs: STEP_TIMEOUT_MS,
          },
        );
        const stored = await readAnswer(answerId);
        const logged = await readLog(seeded.runId);
        expect({
          answerId: ended.assistantMessageId,
          parts: sayings(stored.parts),
        }).toEqual({ answerId, parts: released });
        expect(sayings(pageAnswer(logged).parts)).toEqual(released);
        expect({
          lastOfPage: logged.at(-1)?.type,
          outcome: stored.metadata?.turnOutcome,
          quoteChecked,
          status: ended.status,
        }).toEqual({
          lastOfPage:
            outcome.type === "completed"
              ? EventType.RUN_FINISHED
              : EventType.RUN_ERROR,
          outcome,
          quoteChecked: [released],
          status: outcome.type,
        });
        const matters = [readFirst, readNext].toSorted();
        expect((await readThreadMatters(seeded.threadId)).toSorted()).toEqual(
          matters,
        );
        expect(
          stored.metadata?.refContext?.workspaceScope
            .map(({ id }) => id)
            .toSorted(),
        ).toEqual(matters);
      },
    );

    test("released after words that stand between a call and its result goes on with the next ones, shown and stored", async () => {
      const matterId = await seedMatter(staying);
      const registry = createChatRefRegistry();
      const cell = [
        registry.toEntityRef({
          entityId: toSafeId<"entity">(Bun.randomUUIDv7()),
          workspaceId: matterId,
        }),
        registry.toPropertyRef(toSafeId<"property">(Bun.randomUUIDv7())),
      ].join(":");
      const waiting = `Tests running, see [the log](${CHAT_CELL_CITATION_REF_PREFIX}${cell}). `;
      const chunks = await harnessChunks([
        {
          type: "session.started",
          sessionId: harnessSessionId("session-handover"),
          continuation: { type: "fresh" },
        },
        { type: "tool.started", toolCall },
        { type: "text.delta", messageId: "waiting", delta: waiting },
        {
          type: "tool.completed",
          toolCall,
          result: { content: "12 pass", status: "succeeded" },
        },
        { type: "text.delta", messageId: "answer", delta: "All tests " },
        { type: "text.delta", messageId: "answer", delta: "pass." },
        {
          type: "text.completed",
          messageId: "answer",
          text: "All tests pass.",
        },
        { type: "turn.completed", usage: null, boundary: null },
      ]);
      const read =
        chunks.findIndex(({ type }) => type === EventType.TOOL_CALL_RESULT) + 1;
      const whole = (await uninterrupted(chunks)).answer.parts.map((part) =>
        part.type === "text"
          ? {
              ...part,
              content: registry.resolveAssistantTextRefs(part.content),
            }
          : part,
      );
      const seeded = await seedClaimedTurn(staying);
      const { caughtUp, computer } = createReadComputer();
      computer.events(chunks.slice(0, read));
      const owner = await startOwner({ computer, registry, seeded });
      await caughtUp();
      expect(
        await owner.ownership.relinquish(chatTurnRelinquishmentOf(true)),
      ).toBe("stored");
      const answerId =
        (await readTurn(seeded.execution.id)).assistantMessageId ??
        panic("Expected the answer so far");
      const releasedAt = (await readLog(seeded.runId)).length;

      computer.events(chunks.slice(read));
      computer.finish();
      const adopter = createChatTurnAdopter({
        signal: new AbortController().signal,
        flushSearchRepairs: async () => {},
        ownership: new ChatTurnOwnership(),
        runtime: {
          control: asTestRaw<DesktopRunnerControl>(computer.context.control),
          runBell: computer.context.runBell,
        },
        answerQuoteChecker: NO_ANSWER_QUOTE_CHECKER,
        followUps: { generateTitle: async () => {} },
      });
      await adopter.adopt({
        organizationId,
        threadId: seeded.threadId,
        turnId: seeded.execution.id,
        userId: staying.userId,
      });
      const ended = await waitFor(
        async () => {
          const turn = await readTurn(seeded.execution.id);
          return turn.status === "running" ? undefined : turn;
        },
        {
          description: "the adopted turn's end",
          timeoutMs: STEP_TIMEOUT_MS,
        },
      );

      // Settled: the whole answer, under the id it was released with.
      expect({
        answerId: ended.assistantMessageId,
        status: ended.status,
      }).toEqual({ answerId, status: "completed" });
      const stored = await readAnswer(answerId);
      expect(sayings(stored.parts)).toEqual(sayings(whole));
      expect(stored.metadata?.turnOutcome).toEqual({ type: "completed" });

      // Delivered: a page that stayed through the gap holds the same answer.
      const logged = await readLog(seeded.runId);
      expect(sayings(pageAnswer(logged).parts)).toEqual(sayings(stored.parts));
      expect(logged.at(-1)?.type).toBe(EventType.RUN_FINISHED);
      expect(logged.some(({ type }) => type === EventType.RUN_ERROR)).toBe(
        false,
      );
      // The adopter restated the answer, and left the question to the page.
      const snapshots = logged
        .slice(releasedAt)
        .flatMap((chunk) =>
          chunk.type === EventType.MESSAGES_SNAPSHOT
            ? [chunk.messages.map(({ id }) => id)]
            : [],
        );
      expect(snapshots.length).toBeGreaterThan(0);
      for (const ids of snapshots) {
        expect(ids).toEqual([answerId]);
      }
    });

    test("releases a turn once the call being reported has its whole input, and a stop in the middle of the next call keeps what the member saw of both", async () => {
      const nextCall = {
        ...toolCall,
        id: `${toolCall.id}-next`,
        input: { command: "bun run lint" },
      };
      const chunks = await harnessChunks([
        {
          type: "session.started",
          sessionId: harnessSessionId("session-handover"),
          continuation: { type: "fresh" },
        },
        { type: "tool.started", toolCall },
        { type: "tool.started", toolCall: nextCall },
      ]);
      const [ownersCallAt, adoptersCallAt] = chunks.flatMap(
        ({ type }, index) => (type === EventType.TOOL_CALL_ARGS ? [index] : []),
      );
      if (ownersCallAt === undefined || adoptersCallAt === undefined) {
        panic("Expected the arguments of two calls");
      }
      // A harness reports a call's input whole, in three events. Another task
      // reads on only from between two calls.
      const inputHalfRead = chunks.slice(0, ownersCallAt + 1);
      const inputEnd = chunks.slice(ownersCallAt + 1, ownersCallAt + 2);
      const nextInputHalfRead = chunks.slice(
        ownersCallAt + 2,
        adoptersCallAt + 1,
      );
      expect(inputEnd.map(({ type }) => type)).toEqual([
        EventType.TOOL_CALL_END,
      ]);
      const seeded = await seedClaimedTurn(staying);
      const computer = createComputer();
      const { control } = computer.context;
      let caughtUp = Promise.withResolvers<undefined>();
      computer.context.control = {
        ...control,
        // A read asks for the run's state only once no stored event is left.
        readRun: async (options) => {
          caughtUp.resolve(undefined);
          return await control.readRun(options);
        },
      };
      computer.events(inputHalfRead);
      const owner = await startOwner({ computer, seeded });
      await settledWithin(caughtUp.promise, {
        description: "the owner's read to catch up with the computer",
        timeoutMs: STEP_TIMEOUT_MS,
      });
      caughtUp = Promise.withResolvers<undefined>();
      const relinquished = owner.ownership.relinquish(
        chatTurnRelinquishmentOf(true),
      );
      // Asked to release, the read goes on until the input is whole.
      await settledWithin(caughtUp.promise, {
        description: "the owner's read to look for the rest of the input",
        timeoutMs: STEP_TIMEOUT_MS,
      });
      expect(
        (await readTurn(seeded.execution.id)).assistantMessageId,
      ).toBeNull();
      computer.events(inputEnd);
      expect(await relinquished).toBe("stored");
      const answerId =
        (await readTurn(seeded.execution.id)).assistantMessageId ??
        panic("Expected the answer so far");
      const argumentsIn = (parts: readonly ChatPart[]) =>
        parts.flatMap((part) =>
          part.type === "tool-call" ? [part.arguments] : [],
        );
      expect(argumentsIn((await readAnswer(answerId)).parts)).toEqual([
        JSON.stringify(toolCall.input),
      ]);

      caughtUp = Promise.withResolvers<undefined>();
      computer.events(nextInputHalfRead);
      const ownership = new ChatTurnOwnership();
      await createChatTurnAdopter({
        signal: new AbortController().signal,
        flushSearchRepairs: async () => {},
        ownership,
        runtime: {
          control: asTestRaw<DesktopRunnerControl>(computer.context.control),
          runBell: computer.context.runBell,
        },
        answerQuoteChecker: NO_ANSWER_QUOTE_CHECKER,
      }).adopt({
        organizationId,
        threadId: seeded.threadId,
        turnId: seeded.execution.id,
        userId: staying.userId,
      });
      await settledWithin(caughtUp.promise, {
        description: "the adopter's read to catch up with the computer",
        timeoutMs: STEP_TIMEOUT_MS,
      });
      // The member stops the turn, as the stop route records it and tells
      // the task that runs it.
      const adopted = await readTurn(seeded.execution.id);
      await db
        .update(chatTurns)
        .set({ cancelRequestedAt: sql`now()` })
        .where(eq(chatTurns.id, seeded.execution.id));
      await ownership
        .run(adopted.executionId ?? panic("Expected the turn adopted"))
        ?.stop();

      expect((await readTurn(seeded.execution.id)).status).toBe("cancelled");
      const seen = pageAnswer(await readLog(seeded.runId));
      expect(argumentsIn(seen.parts)).toEqual([
        JSON.stringify(toolCall.input),
        JSON.stringify(nextCall.input),
      ]);
      expect(argumentsIn((await readAnswer(answerId)).parts)).toEqual(
        argumentsIn(seen.parts),
      );
    });

    test("that continues an answer which waited on the member stores it with no outcome", async () => {
      const seeded = await seedClaimedTurn(staying);
      // The turn continues an answer that stopped to ask the member.
      const owning = toPersistableChatMessage({
        id: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
        metadata: {
          turnOutcome: {
            type: "awaiting-user",
            interaction: { type: "approval", toolCallId: "call_1" },
          },
        },
        parts: [{ content: "May I run the tests?", type: "text" }],
        role: "assistant",
      });
      await db.insert(chatMessages).values({
        content: chatMessageContentFromMessage(owning),
        id: owning.id,
        role: "assistant",
        threadId: seeded.threadId,
        userId: staying.userId,
        workspaceId: null,
      });
      expect(owning.metadata?.turnOutcome?.type).toBe("awaiting-user");

      const released = await persistReleasedTurn({
        context: settlementContextOf({
          owningAssistantMessage: owning,
          seeded,
        }),
        event: {
          handedAnswer: owning,
          responseMessage: toPersistableChatMessage({
            id: owning.id,
            parts: [{ content: "Running the tests. ", type: "text" }],
            role: "assistant",
          }),
        },
      });

      expect(released.isOk() ? released.value.type : released.error).toBe(
        "handed-over",
      );
      expect(
        (await readAnswer(owning.id)).metadata?.turnOutcome,
      ).toBeUndefined();
    });

    test("that cannot act for the turn's member says why, and the turn ends as owner-lost at its adopt-by", async () => {
      const seeded = await seedClaimedTurn(leaving);
      const turnId = seeded.execution.id;
      const released = await persistReleasedTurn({
        context: settlementContextOf({ seeded }),
        event: {
          handedAnswer: undefined,
          responseMessage: toPersistableChatMessage({
            id: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
            parts: [{ content: "Running the tests. ", type: "text" }],
            role: "assistant",
          }),
        },
      });
      expect(released.isOk() ? released.value.type : released.error).toBe(
        "handed-over",
      );
      const checkpointId =
        (await readTurn(turnId)).assistantMessageId ??
        panic("Expected the answer so far");
      // The member leaves the organization before a task is rung for the
      // turn; its rows stay theirs.
      await db
        .delete(member)
        .where(
          and(
            eq(member.organizationId, organizationId),
            eq(member.userId, leaving.userId),
          ),
        );

      const computer = createComputer();
      const adopter = createChatTurnAdopter({
        signal: new AbortController().signal,
        flushSearchRepairs: async () => {},
        ownership: new ChatTurnOwnership(),
        runtime: {
          control: asTestRaw<DesktopRunnerControl>(computer.context.control),
          runBell: computer.context.runBell,
        },
        answerQuoteChecker: NO_ANSWER_QUOTE_CHECKER,
      });
      const warned = spyOn(logger, "warn");
      try {
        await settledWithin(
          adopter.adopt({
            organizationId,
            threadId: seeded.threadId,
            turnId,
            userId: leaving.userId,
          }),
          {
            description: "the rung task to skip the turn",
            timeoutMs: STEP_TIMEOUT_MS,
          },
        );
        expect(warned).toHaveBeenCalledWith(CHAT_TURN_ADOPTION_SKIPPED_EVENT, {
          organizationId,
          reason: "member-unavailable",
          threadId: seeded.threadId,
          turnId,
        });
      } finally {
        warned.mockRestore();
      }
      // Skipped, not taken: the turn waits for its adopt-by.
      const waiting = await readTurn(turnId);
      expect(waiting.status).toBe("handed-over");
      expect(waiting.executionId).toBeNull();

      await endAtAdoptBy(seeded);
      expect((await readAnswer(checkpointId)).metadata?.turnOutcome).toEqual(
        OWNER_LOST_OUTCOME,
      );
    });
  });
}

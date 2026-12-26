import { panic } from "better-result";
import {
  afterAll,
  afterEach,
  describe,
  expect,
  type Mock,
  mock,
  setDefaultTimeout,
  spyOn,
  test,
} from "bun:test";
import { and, count, eq, exists, isNotNull, isNull, sql } from "drizzle-orm";
import * as v from "valibot";

import { harnessEventsToChunks, harnessSessionId } from "@stll/agent-engine";
import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import { AI_FAILURE_CODES } from "@stll/api-contract";
import type { ChatConsultRequest } from "@stll/api-contract/chat-consult";
import { CHAT_QUEUE_HOLD_REASON } from "@stll/api-contract/chat-queue";
import {
  CHAT_CLOUD_RUN_TARGET,
  chatCloudRunTarget,
  type ChatLastRunOnUpdate,
  type ChatLocalRunTarget,
  type ChatRunPlace,
  chatRunPlaceOf,
  type ChatRunTarget,
  chatRunTargetSchema,
} from "@stll/api-contract/chat-run-target";
import {
  CHAT_TURN_INTENT,
  type ChatTurnIntent,
} from "@stll/api-contract/chat-turn-request";
import {
  DESKTOP_RUNNER_FEATURE_ID,
  DESKTOP_RUNNER_LIMITS,
  DESKTOP_RUNNER_PROTOCOL,
  DESKTOP_RUNNER_TIMING,
  parseDesktopRunnerFrame,
} from "@stll/api-contract/desktop-runner";
import { DESKTOP_RUNNER_APPROVAL_MODES } from "@stll/api-contract/desktop-runner-stored";
import { waitForExternalState } from "@stll/property-testing/external-state";
import { createTestState } from "@stll/test-state";

import { user } from "@/api/db/auth-schema";
import { rootDb } from "@/api/db/root";
import {
  CHAT_TITLE_SOURCE,
  chatMessages,
  chatQueueHolds,
  chatThreads,
  chatThreadSearchDocuments,
  chatTurns,
  desktopRunnerCommands,
  desktopRunnerRuns,
  desktopRunners,
  featureEnrolments,
  organizationSettings,
} from "@/api/db/schema";
import { env } from "@/api/env";
import { toPersistedChatMessageContentV3 } from "@/api/handlers/chat/chat-message-parts";
import type {
  agUiSendMessageBodySchema,
  queuedChatSendSchema,
} from "@/api/handlers/chat/chat-schema";
import { startChatQueueSender } from "@/api/handlers/chat/queue/chat-queue-sender";
import { chatRoute } from "@/api/handlers/chat/routes";
import { organizationSettingsRoute } from "@/api/handlers/organization-settings/routes";
import { createHttpApp } from "@/api/http/app";
import { encryptAIConfig } from "@/api/lib/ai-config-crypto";
import {
  AI_CONFIG_UNREADABLE_ERROR_CODE,
  AI_MEMBER_ASSIGNMENT_REQUIRED_ERROR_CODE,
} from "@/api/lib/ai-config-response";
import { createSafeId, type SafeId, toSafeId } from "@/api/lib/branded-types";
import { ringChatQueue } from "@/api/lib/chat/chat-queue-doorbell";
import {
  chatRunTargetOf,
  storedChatRunTarget,
} from "@/api/lib/chat/run-target";
import { maskRunMessage } from "@/api/lib/desktop-runner/run-output-mask";
import { getDesktopRunnerControl } from "@/api/lib/desktop-runner/runtime";
import {
  persistRunMessage,
  recordRunAccepted,
} from "@/api/lib/desktop-runner/store";
import { logger } from "@/api/lib/observability/logger";
import { errorBoundary } from "@/api/lib/observability/request-lifecycle";
import { createHumanSession } from "@/api/tests/helpers/human-session";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import {
  requireAssignedSeats,
  spendManagedBudget,
} from "@/api/tests/helpers/organization-usage-limits";
import {
  wireChatModel,
  wireOrgAIConfig,
} from "@/api/tests/helpers/provider-wire-contract";
import { serveForTest } from "@/api/tests/helpers/test-server";
import { installWatchedCloudModels } from "@/api/tests/helpers/watched-cloud-models";
import { webChatRunId } from "@/api/tests/helpers/web-chat-run-id";

/**
 * A member whose organization holds no AI key, on a deployment that offers
 * none of its own, asks a harness on their own computer: over the chat routes
 * a client calls, with the server's own runner control and queue sender. A
 * budget for stella's models that is spent leaves the same turn; a member the
 * organization gives no seat gets none anywhere. The computer is a stand-in
 * that reads its `run.start` and answers in the runner protocol's frames.
 */

// timeout: an email-code sign-in and several turns run against the migrated server.
setDefaultTimeout(120_000);

const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";
const testState = createTestState({ file: import.meta.path, config: env });
// The routes without the pipeline's per-request statement ceiling: a turn's
// response stays open for as long as the turn runs and reads its run's events
// as they come, so its statement count is not one request's fixed plan.
const server = serveForTest(
  createHttpApp({
    routes: [...chatRoute, ...organizationSettingsRoute],
    middleware: [errorBoundary],
  }),
);

const HARNESS_VERSION = "0.50.0";
const CODEX: ChatLocalRunTarget = {
  kind: "local",
  harness: "codex",
  model: "gpt-5-codex",
  approvals: "ask",
  reasoningEffort: null,
};

/** Every participant answers on the member's own computers. */
const LOCAL_CONSULT: ChatConsultRequest = {
  workers: [
    { kind: "local", harness: "claude-code", modelId: "claude-sonnet-4-6" },
    { kind: "local", harness: "codex", modelId: CODEX.model },
  ],
};

const NO_AI_KEYS = {
  REQUIRE_PERSONAL_AI_KEY: true,
  USE_MOCK_AI: false,
  AI_PROVIDER: undefined,
  ANTHROPIC_API_KEY: undefined,
  BEDROCK_API_KEY: undefined,
  GOOGLE_GENERATIVE_AI_API_KEY: undefined,
  HUGGINGFACE_API_KEY: undefined,
  MISTRAL_API_KEY: undefined,
  OPENAI_API_KEY: undefined,
  OPENROUTER_API_KEY: undefined,
  OPENROUTER_FAST_TIER_API_KEY: undefined,
} as const;

const cleanUps: (() => Promise<void>)[] = [];
afterEach(async () => {
  mock.restore();
  for (const cleanUp of cleanUps.splice(0).toReversed()) {
    // db-await-in-loop: undone one by one, newest first
    await cleanUp();
  }
});
afterAll(async () => {
  await server.stop();
});

type Member = {
  cookie: string;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
};

/**
 * Resolves once the member's threads that hold a message are indexed for
 * search as they stand. A
 * turn indexes its thread after it answered, and rows deleted under that work
 * would wait on it while it waits on them.
 */
const searchIndexed = async ({ organizationId }: Member) =>
  await waitForExternalState({
    description: "the threads were indexed for search",
    timeoutMs: 30_000,
    read: async () => {
      const pending = await rootDb
        .select({ id: chatThreads.id })
        .from(chatThreads)
        .leftJoin(
          chatThreadSearchDocuments,
          and(
            eq(chatThreadSearchDocuments.threadId, chatThreads.id),
            eq(
              chatThreadSearchDocuments.updatedAt,
              sql`${chatThreads.updatedAt}::timestamptz`,
            ),
            isNotNull(chatThreadSearchDocuments.previewGeneration),
          ),
        )
        .where(
          and(
            eq(chatThreads.organizationId, organizationId),
            isNull(chatThreadSearchDocuments.threadId),
            // No turn indexes a thread these tests only seeded.
            exists(
              rootDb
                .select({ id: chatMessages.id })
                .from(chatMessages)
                .where(eq(chatMessages.threadId, chatThreads.id)),
            ),
          ),
        );
      return pending.length === 0;
    },
  });

/** A signed-in member who turned the feature on, with no AI key anywhere. */
const signInMember = async (): Promise<Member> => {
  testState.patchConfig(NO_AI_KEYS);
  const session = await createHumanSession({
    email: `marta.vesela-${Bun.randomUUIDv7()}@example.test`,
    orgName: "Computer turn fixture",
    orgSlugPrefix: "computer-turn",
  });
  const signedIn = {
    cookie: session.cookieHeader,
    organizationId: toSafeId<"organization">(session.organizationId),
    userId: session.userId,
  };
  const { organizationId, userId } = signedIn;
  cleanUps.push(async () => {
    await searchIndexed(signedIn);
    await rootDb
      .delete(chatThreads)
      .where(eq(chatThreads.organizationId, organizationId));
    await deleteOrganizationsForTest(rootDb, [organizationId]);
    await rootDb.delete(user).where(eq(user.id, userId));
  });
  testState.setConfig("API_FEATURE_ACCESS_GRANTS", {
    [DESKTOP_RUNNER_FEATURE_ID]: [{ type: "organization", organizationId }],
  });
  await rootDb.insert(featureEnrolments).values({
    featureId: DESKTOP_RUNNER_FEATURE_ID,
    organizationId,
    userId,
  });
  return signedIn;
};

/** The member's computer, connected with Codex ready. */
const connectComputer = async ({ organizationId, userId }: Member) => {
  const desktopId = Bun.randomUUIDv7();
  const binding = {
    userId,
    organizationId,
    desktopId,
    deviceJkt: `jkt-${desktopId}`,
    keyId: `key-${desktopId}`,
  };
  await rootDb.insert(desktopRunners).values({
    ...binding,
    connection: "connected",
    sessionId: Bun.randomUUIDv7(),
    instanceId: "computer-turn-fixture",
    protocol: DESKTOP_RUNNER_PROTOCOL.current,
    appVersion: "1.4.0",
    sidecarVersion: "1.4.0",
    harnesses: [
      {
        id: "codex",
        state: "ready",
        version: HARNESS_VERSION,
        capabilities: ["approvals"],
        approvalModes: ["ask"],
        models: [{ id: CODEX.model, label: "GPT-5 Codex", isDefault: true }],
      },
    ],
    connectedAt: sql`now()`,
    lastSeenAt: sql`now()`,
  });
  const answered = new Set<string>();

  /** The next run the server queued for this computer, as its row holds it. */
  const nextRunStart = async () => {
    const queuedRun = await waitForExternalState({
      description: "a run was queued for the computer",
      timeoutMs: 30_000,
      read: async () => {
        const queued = await rootDb
          .select({
            runId: desktopRunnerCommands.runId,
            payload: desktopRunnerCommands.payload,
            queuedAt: desktopRunnerCommands.createdAt,
          })
          .from(desktopRunnerCommands)
          .innerJoin(
            desktopRunnerRuns,
            eq(desktopRunnerRuns.runId, desktopRunnerCommands.runId),
          )
          .where(
            and(
              eq(desktopRunnerRuns.desktopId, desktopId),
              eq(desktopRunnerCommands.kind, "run.start"),
            ),
          );
        return queued.find((command) => !answered.has(command.runId));
      },
    });
    answered.add(queuedRun.runId);
    return queuedRun;
  };

  /** Take the next run and answer it with `text`; resolves to what was asked. */
  const answerNextRun = async (text: string) => {
    const { runId, payload, queuedAt } = await nextRunStart();
    // Answered at the server's own time: the moment it queued the run.
    const at = { leaseMs: DESKTOP_RUNNER_TIMING.leaseMs, now: queuedAt };
    await recordRunAccepted(rootDb, { binding, runId, ...at });
    const chunks = harnessEventsToChunks(
      (async function* () {
        await Promise.resolve();
        yield {
          type: "session.started" as const,
          sessionId: harnessSessionId(`session-${runId}`),
          continuation: { type: "fresh" as const },
        };
        yield { type: "text.completed" as const, messageId: "answer", text };
        yield { type: "turn.completed" as const, usage: null, boundary: null };
      })(),
      {
        harness: "codex",
        model: CODEX.model,
        runId,
        threadId: `session-${runId}`,
        workspaceDir: "/workspace",
        generateId: () => Bun.randomUUIDv7(),
        now: () => queuedAt.getTime(),
      },
    );
    let seq = 0;
    const report = async (message: Record<string, unknown>) => {
      seq += 1;
      const frame = parseDesktopRunnerFrame(
        JSON.stringify({ ...message, runId, seq }),
      );
      if (
        frame.type !== "message" ||
        (frame.message.type !== "run.event" &&
          frame.message.type !== "run.finished")
      ) {
        return panic(`The computer sent a frame of type ${frame.type}`);
      }
      await persistRunMessage(rootDb, {
        binding,
        message: maskRunMessage(frame.message),
        limits: DESKTOP_RUNNER_LIMITS,
        ...at,
      });
      return undefined;
    };
    for await (const chunk of chunks) {
      await report({ type: "run.event", chunk });
    }
    await report({
      type: "run.finished",
      outcome: "completed",
      harnessSessionId: null,
    });
    getDesktopRunnerControl().runBell.ring(runId);
    return payload;
  };
  return { answerNextRun };
};

/** A send that writes over a stored message: which one, and to what end. */
type Rewrite = { messageId: string; turnIntent: ChatTurnIntent };

type Send = {
  threadId: SafeId<"chatThread">;
  text: string;
  /** Left out, the server decides where the turn runs. */
  runTarget?: ChatRunTarget;
  consult?: ChatConsultRequest;
  rewrite?: Rewrite;
};

const userMessage = (text: string, id = Bun.randomUUIDv7()) => ({
  id,
  role: "user" as const,
  parts: [{ type: "text" as const, content: text }],
});

const post = async (member: Member, path: string, body: unknown) =>
  await server.fetch(
    new Request(`http://localhost/chat${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: member.cookie },
      body: JSON.stringify(body),
    }),
  );

/** One send, as the composer posts it. */
const send = async (
  member: Member,
  { threadId, text, runTarget, consult, rewrite }: Send,
) => {
  const message = userMessage(text, rewrite?.messageId);
  const runId = webChatRunId();
  return await post(member, "", {
    threadId,
    runId,
    state: {},
    messages: [message],
    tools: [],
    context: [],
    forwardedProps: {
      threadId,
      runId,
      message,
      contextMatterIds: [],
      sendMode: CHAT_SEND_MODE.rawOverride,
      ...(runTarget === undefined ? {} : { runTarget }),
      ...(consult === undefined ? {} : { consult }),
      ...(rewrite === undefined ? {} : { turnIntent: rewrite.turnIntent }),
      ...(rewrite?.turnIntent === CHAT_TURN_INTENT.edit
        ? { truncateAfterMessageId: rewrite.messageId }
        : {}),
    },
  } satisfies v.InferInput<typeof agUiSendMessageBodySchema>);
};

/**
 * Queues a message as the phone does, which names the place its thread showed,
 * or as the web does, which names its whole target.
 */
const queueMessage = async (
  member: Member,
  {
    threadId,
    text,
    ...said
  }: Pick<Send, "threadId" | "text"> &
    ({ shownPlace: ChatRunPlace } | { runTarget: ChatRunTarget }),
) => {
  const queued = await post(member, `/threads/${threadId}/queue`, {
    send: {
      message: userMessage(text),
      sendMode: CHAT_SEND_MODE.rawOverride,
      ...said,
    },
  } satisfies { send: v.InferInput<typeof queuedChatSendSchema> });
  expect(queued.status, await queued.clone().text()).toBe(200);
};

/** Resolves once `total` of the member's turns were answered. */
const turnsAnswered = async (member: Member, total: number) =>
  await waitForExternalState({
    description: `${total} turns were answered`,
    timeoutMs: 30_000,
    read: async () =>
      (await storedRows(member)).turns.filter(
        ({ status }) => status === "completed",
      ).length === total,
  });

/** A thread that runs at `runsOn`, before any turn. */
const seedThread = async (
  { organizationId, userId }: Member,
  runsOn: ChatRunTarget,
) => {
  const threadId = createSafeId<"chatThread">();
  await rootDb.insert(chatThreads).values({
    id: threadId,
    organizationId,
    userId,
    title: "Lease term",
    workspaceId: null,
    ...storedChatRunTarget(runsOn),
  });
  return threadId;
};

const storedTargetOf = async (threadId: SafeId<"chatThread">) => {
  const [stored] = await rootDb
    .select({
      chatLocalRunTarget: chatThreads.chatLocalRunTarget,
      chatCloudApprovals: chatThreads.chatCloudApprovals,
    })
    .from(chatThreads)
    .where(eq(chatThreads.id, threadId));
  return chatRunTargetOf(stored ?? panic("The thread is gone"));
};

const threadPageSchema = v.looseObject({
  messages: v.array(
    v.looseObject({
      id: v.string(),
      role: v.string(),
      parts: v.array(v.looseObject({ type: v.string() })),
      metadata: v.optional(
        v.looseObject({
          turnOutcome: v.optional(
            v.looseObject({ type: v.string(), error: v.optional(v.string()) }),
          ),
          contextNotice: v.optional(v.looseObject({ type: v.string() })),
        }),
      ),
    }),
  ),
});

/** Where the read of a thread says its next turn runs. */
const threadStartSchema = v.object({
  runTarget: chatRunTargetSchema,
  runTargetSource: v.string(),
});

/** What the read of a thread says of the turn that runs in it. */
const turnLevelSchema = v.object({
  activeTurnApprovals: v.nullable(v.picklist(DESKTOP_RUNNER_APPROVAL_MODES)),
  activeTurnId: v.nullable(v.string()),
  runTarget: chatRunTargetSchema,
});

/** A send its turn answers: read to the end, and any refusal named at once. */
const sendAnswered = async (member: Member, message: Send) => {
  const response = await send(member, message);
  const stream = await response.text();
  expect(response.status, stream).toBe(200);
};

/** What a reload of the thread shows. */
const reload = async (member: Member, threadId: SafeId<"chatThread">) => {
  const response = await server.fetch(
    new Request(`http://localhost/chat/threads/${threadId}/messages`, {
      headers: { cookie: member.cookie },
    }),
  );
  expect(response.status, await response.clone().text()).toBe(200);
  return v.parse(threadPageSchema, await response.json()).messages;
};

/** Who said what, in order. */
const transcript = (messages: Awaited<ReturnType<typeof reload>>) =>
  messages.map(({ role, parts }) => ({
    role,
    text: parts
      .flatMap((part) =>
        part.type === "text" && typeof part["content"] === "string"
          ? [part["content"]]
          : [],
      )
      .join(""),
  }));

/** The rows a send leaves behind. */
const storedRows = async ({ organizationId }: Member) => {
  const [threads, messages, turns] = await Promise.all([
    rootDb
      .select({ id: chatThreads.id, runsOn: chatThreads.chatLocalRunTarget })
      .from(chatThreads)
      .where(eq(chatThreads.organizationId, organizationId)),
    rootDb
      .select({ total: count() })
      .from(chatMessages)
      .innerJoin(chatThreads, eq(chatThreads.id, chatMessages.threadId))
      .where(eq(chatThreads.organizationId, organizationId)),
    rootDb
      .select({ status: chatTurns.status })
      .from(chatTurns)
      .where(eq(chatTurns.organizationId, organizationId)),
  ]);
  return { threads, messages: messages.at(0)?.total, turns };
};

/** Stores AI settings of the organization's that no key decrypts. */
const breakStoredSettings = async ({ organizationId }: Member) => {
  await rootDb.insert(organizationSettings).values({
    id: createSafeId<"organizationSettings">(),
    organizationId,
    aiConfigEncrypted: Buffer.from("{not an encrypted config"),
    aiConfigIv: Buffer.alloc(12, 7),
  });
};

/** The organization answers from a key of its own. */
const saveOwnKey = async ({ organizationId }: Member) => {
  const { ciphertext, iv } = await encryptAIConfig(
    organizationId,
    wireOrgAIConfig({
      provider: "google",
      apiKey: "own-key",
      chatModel: wireChatModel("google"),
    }),
  );
  await rootDb.insert(organizationSettings).values({
    id: createSafeId<"organizationSettings">(),
    organizationId,
    aiConfigEncrypted: ciphertext,
    aiConfigIv: iv,
  });
};

const refusalSchema = v.looseObject({ code: v.string() });
const refusalOf = async (response: Response) => {
  const { ok, status } = response;
  const answered = await response.text();
  return {
    status,
    code: ok ? null : v.parse(refusalSchema, JSON.parse(answered)).code,
  };
};
/** What a turn on stella's models answers an organization without a key. */
const NO_MODEL_REFUSAL = {
  status: 403,
  code: AI_FAILURE_CODES.role_not_configured,
};

/** More text than any chat model's history keeps without a summary. */
const earlierMessages = ({ userId }: Member, threadId: SafeId<"chatThread">) =>
  Array.from({ length: 8 }, (_, index) => ({
    id: createSafeId<"chatMessage">(),
    threadId,
    userId,
    workspaceId: null,
    role: index % 2 === 0 ? ("user" as const) : ("assistant" as const),
    content: toPersistedChatMessageContentV3({
      data: [
        {
          type: "text",
          content: `Clause ${String(index + 1)}. ${"The tenant keeps the premises in good repair. ".repeat(2000)}`,
        },
      ],
    }),
  }));

/** Resolves once the thread's title was left out, as the computer takes none. */
const titleSkipped = async (
  info: Mock<typeof logger.info>,
  threadId: SafeId<"chatThread">,
) =>
  await waitForExternalState({
    description: "the title was skipped with its reason",
    timeoutMs: 30_000,
    read: async () =>
      await Promise.resolve(
        info.mock.calls.find(
          ([event, fields]) =>
            event === "chat.side_work.skipped" &&
            fields?.["chat.side_work"] === "thread-title" &&
            fields["threadId"] === threadId &&
            fields["error.code"] ===
              AI_FAILURE_CODES.local_runner_harness_unavailable,
        ),
      ),
  });

/**
 * Opens a thread on the member's computer and asks on over a history too long
 * to keep whole. Both turns are answered; the history is not summarized, its
 * thread is not queued for it, and the title is left out: the computer takes
 * no completion.
 */
const askOverLongHistory = async (member: Member) => {
  const computer = await connectComputer(member);
  const info = spyOn(logger, "info");
  const threadId = createSafeId<"chatThread">();
  await Promise.all([
    computer.answerNextRun("The lease ends on 30 April 2027."),
    sendAnswered(member, {
      threadId,
      text: "When does the lease end?",
      runTarget: CODEX,
    }),
  ]);
  await titleSkipped(info, threadId);
  const earlier = earlierMessages(member, threadId);
  await rootDb.insert(chatMessages).values(earlier);

  const [asked] = await Promise.all([
    computer.answerNextRun("The tenant repairs the roof."),
    sendAnswered(member, {
      threadId,
      text: "Who repairs the roof?",
      runTarget: CODEX,
    }),
  ]);

  const prompt = JSON.stringify(asked);
  expect(prompt).toContain("Who repairs the roof?");
  expect(prompt).not.toContain("Clause 1. ");
  expect((await reload(member, threadId)).at(-1)).toMatchObject({
    role: "assistant",
    metadata: {
      turnOutcome: { type: "completed" },
      contextNotice: { type: "history-trimmed" },
    },
  });
  // Cut from what the computer reads, never from the thread.
  expect((await storedRows(member)).messages).toBe(earlier.length + 4);
  expect(
    await rootDb
      .select({
        compactionScheduledAt: chatThreads.compactionScheduledAt,
        titleSource: chatThreads.titleSource,
      })
      .from(chatThreads)
      .where(eq(chatThreads.id, threadId)),
  ).toEqual([
    { compactionScheduledAt: null, titleSource: CHAT_TITLE_SOURCE.DEFAULT },
  ]);
};

describe.skipIf(!runPostgresTests)(
  "a turn on the member's computer without an AI key (postgres)",
  () => {
    test("is answered and stored, while the same thread's cloud turn is refused and its queued message reaches the computer", async () => {
      const member = await signInMember();
      const computer = await connectComputer(member);
      const info = spyOn(logger, "info");
      const threadId = createSafeId<"chatThread">();

      const [asked] = await Promise.all([
        computer.answerNextRun("The lease ends on 30 April 2027."),
        sendAnswered(member, {
          threadId,
          text: "When does the lease end?",
          runTarget: CODEX,
        }),
      ]);
      expect(JSON.stringify(asked)).toContain("When does the lease end?");
      const answered = [
        { role: "user", text: "When does the lease end?" },
        { role: "assistant", text: "The lease ends on 30 April 2027." },
      ];
      expect(transcript(await reload(member, threadId))).toEqual(answered);
      // The title runs on the computer too, which takes no completion.
      await titleSkipped(info, threadId);

      const beforeCloud = await storedRows(member);
      expect(beforeCloud).toMatchObject({
        threads: [{ id: threadId, runsOn: CODEX }],
        messages: 2,
        turns: [{ status: "completed" }],
      });
      expect(
        await refusalOf(
          await send(member, {
            threadId,
            text: "And who pays the deposit?",
            runTarget: CHAT_CLOUD_RUN_TARGET,
          }),
        ),
      ).toEqual(NO_MODEL_REFUSAL);
      // A new chat bound for the cloud leaves no thread behind either.
      expect(
        await refusalOf(
          await send(member, {
            threadId: createSafeId<"chatThread">(),
            text: "And who pays the deposit?",
            runTarget: CHAT_CLOUD_RUN_TARGET,
          }),
        ),
      ).toEqual(NO_MODEL_REFUSAL);
      expect(await storedRows(member)).toEqual(beforeCloud);

      const stopSender = startChatQueueSender();
      try {
        await queueMessage(member, {
          threadId,
          text: "And who pays the deposit?",
          shownPlace: chatRunPlaceOf(CODEX),
        });
        await computer.answerNextRun("The tenant pays the deposit.");
        await turnsAnswered(member, 2);
      } finally {
        stopSender();
      }
      expect(transcript(await reload(member, threadId))).toEqual([
        ...answered,
        { role: "user", text: "And who pays the deposit?" },
        { role: "assistant", text: "The tenant pays the deposit." },
      ]);
    });

    test("is where a new chat starts, which its first send takes and a reload keeps", async () => {
      const member = await signInMember();
      const threadId = createSafeId<"chatThread">();
      const readStart = async () => {
        const response = await server.fetch(
          new Request(
            `http://localhost/chat/threads/${threadId}/messages?allowMissingThread=true`,
            { headers: { cookie: member.cookie } },
          ),
        );
        expect(response.status, await response.clone().text()).toBe(200);
        return v.parse(threadStartSchema, await response.json());
      };
      expect(await readStart()).toEqual({
        runTarget: CHAT_CLOUD_RUN_TARGET,
        runTargetSource: "available",
      });

      const computer = await connectComputer(member);
      const { runTarget, runTargetSource } = await readStart();
      expect({ runTarget, runTargetSource }).toEqual({
        runTarget: CODEX,
        runTargetSource: "available",
      });

      const answered = computer.answerNextRun("Two years.");
      await sendAnswered(member, {
        threadId,
        text: "How long is the lease?",
        runTarget,
      });
      await answered;
      expect(await readStart()).toEqual({
        runTarget: CODEX,
        runTargetSource: "chat",
      });
    });

    test("is where a new chat starts for a member who chose the cloud, only while no cloud model can answer", async () => {
      const member = await signInMember();
      await connectComputer(member);
      const chosen = await server.fetch(
        new Request("http://localhost/organization-settings/my-chat-run-on", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            cookie: member.cookie,
          },
          body: JSON.stringify({
            lastRunOn: { kind: "cloud" },
            origin: "picked",
          } satisfies ChatLastRunOnUpdate),
        }),
      );
      expect(chosen.status, await chosen.clone().text()).toBe(200);
      const readStart = async () => {
        const response = await server.fetch(
          new Request(
            `http://localhost/chat/threads/${createSafeId<"chatThread">()}/messages?allowMissingThread=true&placeChoice=offered`,
            { headers: { cookie: member.cookie } },
          ),
        );
        expect(response.status, await response.clone().text()).toBe(200);
        return v.parse(threadStartSchema, await response.json());
      };
      expect(await readStart()).toEqual({
        runTarget: CODEX,
        runTargetSource: "available",
      });

      await saveOwnKey(member);
      expect(await readStart()).toEqual({
        runTarget: CHAT_CLOUD_RUN_TARGET,
        runTargetSource: "last_choice",
      });
    });

    test("is answered while the organization's stored AI settings cannot be read", async () => {
      const member = await signInMember();
      const computer = await connectComputer(member);
      await breakStoredSettings(member);
      const threadId = createSafeId<"chatThread">();

      await Promise.all([
        sendAnswered(member, {
          threadId,
          text: "List the open deadlines",
          runTarget: CODEX,
        }),
        computer.answerNextRun("The reply is due on 14 May."),
      ]);
      expect(transcript(await reload(member, threadId))).toEqual([
        { role: "user", text: "List the open deadlines" },
        { role: "assistant", text: "The reply is due on 14 May." },
      ]);
    });

    test("waits for the computer, not refused for a missing key, when the computer is gone", async () => {
      const member = await signInMember();
      const threadId = createSafeId<"chatThread">();
      const question = "When does the lease end?";

      const response = await send(member, {
        threadId,
        text: question,
        runTarget: CODEX,
      });
      expect(response.status, await response.clone().text()).toBe(202);
      expect(await response.json()).toMatchObject({
        queued: true,
        item: { position: 1, preview: question, refusalCode: null },
        hold: { reason: CHAT_QUEUE_HOLD_REASON.computerAway },
      });
      // It is no message of the chat yet, and no turn ran or failed.
      expect(await reload(member, threadId)).toEqual([]);
      expect(await storedRows(member)).toMatchObject({
        threads: [{ id: threadId }],
        messages: 0,
        turns: [],
      });

      // Once the computer is there, it is answered as it was sent.
      const computer = await connectComputer(member);
      const stopSender = startChatQueueSender();
      try {
        ringChatQueue(threadId);
        await computer.answerNextRun("The lease ends on 30 April 2027.");
        await turnsAnswered(member, 1);
      } finally {
        stopSender();
      }
      expect(transcript(await reload(member, threadId))).toEqual([
        { role: "user", text: question },
        { role: "assistant", text: "The lease ends on 30 April 2027." },
      ]);
    });

    test.each<{ runsOn: ChatRunTarget }>([
      { runsOn: chatCloudRunTarget("plan") },
      { runsOn: { ...CODEX, approvals: "full_auto" } },
    ])(
      "leaves its thread where it runs when it is a consult that names no target ($runsOn.kind, $runsOn.approvals)",
      async ({ runsOn }) => {
        const member = await signInMember();
        const threadId = await seedThread(member, runsOn);

        await sendAnswered(member, {
          threadId,
          text: "When does the lease end?",
          consult: LOCAL_CONSULT,
        });

        expect((await reload(member, threadId)).at(0)?.role).toBe("user");
        expect(await storedTargetOf(threadId)).toEqual(runsOn);
      },
    );

    test.each([
      { via: "sent" },
      { via: "queued" },
      { via: "queued with its target" },
    ] as const)(
      "runs within the organization's ceiling and leaves the level its member picked ($via)",
      async ({ via }) => {
        const member = await signInMember();
        const computer = await connectComputer(member);
        await rootDb.insert(organizationSettings).values({
          id: createSafeId<"organizationSettings">(),
          organizationId: member.organizationId,
          localRunMaxApprovalMode: "ask",
        });
        const picked: ChatRunTarget = { ...CODEX, approvals: "full_auto" };
        const threadId = await seedThread(member, picked);
        const question = { threadId, text: "When does the lease end?" };

        const stopSender = startChatQueueSender();
        try {
          const [asked] = await Promise.all([
            computer.answerNextRun("The lease ends on 30 April 2027."),
            via === "sent"
              ? sendAnswered(member, question)
              : queueMessage(member, {
                  ...question,
                  ...(via === "queued"
                    ? { shownPlace: chatRunPlaceOf(picked) }
                    : { runTarget: picked }),
                }),
          ]);
          expect(asked).toMatchObject({ policy: { approvals: "ask" } });
          await turnsAnswered(member, 1);
        } finally {
          stopSender();
        }
        expect(await storedTargetOf(threadId)).toEqual(picked);
        expect(
          await rootDb
            .select({ placed: chatTurns.placedApprovals })
            .from(chatTurns)
            .where(eq(chatTurns.threadId, threadId)),
        ).toEqual([{ placed: "ask" }]);
      },
    );

    test("says the level a running turn was placed at, whatever its chat stores since", async () => {
      const member = await signInMember();
      const computer = await connectComputer(member);
      const threadId = await seedThread(member, CODEX);
      const raised: ChatRunTarget = { ...CODEX, approvals: "full_auto" };
      const readStart = async () => {
        const response = await server.fetch(
          new Request(`http://localhost/chat/threads/${threadId}/messages`, {
            headers: { cookie: member.cookie },
          }),
        );
        expect(response.status, await response.clone().text()).toBe(200);
        return v.parse(turnLevelSchema, await response.json());
      };

      await Promise.all([
        sendAnswered(member, {
          threadId,
          text: "When does the lease end?",
          runTarget: CODEX,
        }),
        (async () => {
          await waitForExternalState({
            description: "the turn runs",
            timeoutMs: 30_000,
            read: async () => (await readStart()).activeTurnId !== null,
          });
          await rootDb
            .update(chatThreads)
            .set(storedChatRunTarget(raised))
            .where(eq(chatThreads.id, threadId));
          expect(await readStart()).toMatchObject({
            activeTurnApprovals: "ask",
            runTarget: raised,
          });
          // The turn ends: only then is its thread indexed as it stands.
          await computer.answerNextRun("The lease ends on 30 April 2027.");
        })(),
      ]);

      expect(await readStart()).toEqual({
        activeTurnApprovals: null,
        activeTurnId: null,
        runTarget: raised,
      });
    });

    test.each<{ runsOn: ChatRunTarget; says: "place" | "target" }>([
      { runsOn: CODEX, says: "place" },
      { runsOn: CODEX, says: "target" },
      { runsOn: chatCloudRunTarget("full_auto"), says: "place" },
      { runsOn: chatCloudRunTarget("full_auto"), says: "target" },
    ])(
      "asks first for a message queued for the computer by $says, and the chat keeps what its member chose since ($runsOn.kind)",
      async ({ runsOn, says }) => {
        const member = await signInMember();
        const computer = await connectComputer(member);
        const picked: ChatRunTarget = { ...CODEX, approvals: "full_auto" };
        const threadId = await seedThread(member, picked);
        await queueMessage(member, {
          threadId,
          text: "When does the lease end?",
          ...(says === "target"
            ? { runTarget: picked }
            : { shownPlace: chatRunPlaceOf(picked) }),
        });
        await rootDb
          .update(chatThreads)
          .set(storedChatRunTarget(runsOn))
          .where(eq(chatThreads.id, threadId));

        const stopSender = startChatQueueSender();
        try {
          ringChatQueue(threadId);
          expect(
            await computer.answerNextRun("The lease ends on 30 April 2027."),
          ).toMatchObject({ policy: { approvals: "ask" } });
          await turnsAnswered(member, 1);
        } finally {
          stopSender();
        }
        expect(await storedTargetOf(threadId)).toEqual(runsOn);
      },
    );

    test("holds a queued message shown on stella rather than run it on the computer its chat moved to", async () => {
      const member = await signInMember();
      await connectComputer(member);
      const threadId = await seedThread(member, CHAT_CLOUD_RUN_TARGET);
      await queueMessage(member, {
        threadId,
        text: "When does the lease end?",
        shownPlace: chatRunPlaceOf(CHAT_CLOUD_RUN_TARGET),
      });
      const movedTo: ChatRunTarget = { ...CODEX, approvals: "full_auto" };
      await rootDb
        .update(chatThreads)
        .set(storedChatRunTarget(movedTo))
        .where(eq(chatThreads.id, threadId));

      const stopSender = startChatQueueSender();
      try {
        ringChatQueue(threadId);
        // No key: stella's models refuse it, and nothing asks the computer.
        expect(
          await waitForExternalState({
            description: "the queue was held",
            timeoutMs: 30_000,
            read: async () =>
              (
                await rootDb
                  .select({ reason: chatQueueHolds.reason })
                  .from(chatQueueHolds)
                  .where(eq(chatQueueHolds.threadId, threadId))
              ).at(0)?.reason,
          }),
        ).toBe(CHAT_QUEUE_HOLD_REASON.sendRefused);
      } finally {
        stopSender();
      }
      expect((await storedRows(member)).turns).toEqual([]);
      expect(await storedTargetOf(threadId)).toEqual(movedTo);
    });

    test("answers an edited question and answers it again on the computer", async () => {
      const member = await signInMember();
      const computer = await connectComputer(member);
      const threadId = createSafeId<"chatThread">();
      const ask = async (
        question: Pick<Send, "text" | "rewrite">,
        answer: string,
      ) => {
        const [asked] = await Promise.all([
          computer.answerNextRun(answer),
          sendAnswered(member, { threadId, runTarget: CODEX, ...question }),
        ]);
        expect(JSON.stringify(asked)).toContain(question.text);
        return await reload(member, threadId);
      };
      const [question] = await ask(
        { text: "When does the lease end?" },
        "The lease ends on 30 April 2027.",
      );
      const messageId = question?.id ?? panic("The question was not stored");

      const text = "When does the sublease end?";
      const { edit, regenerate } = CHAT_TURN_INTENT;
      for (const { turnIntent, answer } of [
        { turnIntent: edit, answer: "It ends with the lease." },
        { turnIntent: regenerate, answer: "On 30 April 2027, as the lease." },
      ]) {
        // db-await-in-loop: each turn writes over the one before
        expect(
          transcript(
            await ask({ text, rewrite: { messageId, turnIntent } }, answer),
          ),
        ).toEqual([
          { role: "user", text },
          { role: "assistant", text: answer },
        ]);
      }
    });

    test("is answered on what fits of a long history without a key", async () => {
      const member = await signInMember();
      await askOverLongHistory(member);
    });

    test.each([{ budget: "left" }, { budget: "spent" }])(
      "asks none of stella's models beside it, though the organization has them (budget $budget)",
      async ({ budget }) => {
        const member = await signInMember();
        testState.setConfig("REQUIRE_PERSONAL_AI_KEY", false);
        if (budget === "spent") {
          testState.setConfig("USAGE_ENFORCEMENT_ENABLED", true);
          cleanUps.push(await spendManagedBudget(member));
        }
        const cloud = installWatchedCloudModels(testState);
        try {
          await askOverLongHistory(member);
          expect(cloud.called).toEqual([]);
        } finally {
          cloud.restore();
        }
      },
    );

    test.each([{ settings: "readable" }, { settings: "unreadable" }])(
      "is refused wherever it would run, and stored nowhere, for a member without a seat ($settings settings)",
      async ({ settings }) => {
        const member = await signInMember();
        testState.setConfig("FEATURE_ORG_ACCESS_STATE", true);
        cleanUps.push(await requireAssignedSeats(member.organizationId));
        if (settings === "unreadable") {
          await breakStoredSettings(member);
        }
        const seat = {
          status: 403,
          code: AI_MEMBER_ASSIGNMENT_REQUIRED_ERROR_CODE,
        };
        const refused = async (place: Pick<Send, "runTarget" | "consult">) =>
          await refusalOf(
            await send(member, {
              threadId: createSafeId<"chatThread">(),
              text: "When does the lease end?",
              ...place,
            }),
          );
        expect(await refused({ runTarget: CODEX })).toEqual(seat);
        expect(
          await refused({
            runTarget: CHAT_CLOUD_RUN_TARGET,
            consult: LOCAL_CONSULT,
          }),
        ).toEqual(seat);
        // A turn on stella's models says first what keeps it from them.
        expect(await refused({ runTarget: CHAT_CLOUD_RUN_TARGET })).toEqual(
          settings === "unreadable"
            ? { status: 503, code: AI_CONFIG_UNREADABLE_ERROR_CODE }
            : seat,
        );
        expect(await storedRows(member)).toEqual({
          threads: [],
          messages: 0,
          turns: [],
        });
      },
    );
  },
);

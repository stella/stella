import { EventType, RUN_CANCEL_REASON, type StreamChunk } from "@tanstack/ai";
import { ChatClient } from "@tanstack/ai-client";
import { panic, Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import * as v from "valibot";

import {
  createChunkCoalescer,
  HARNESS_QUESTION_TOOL,
  type HarnessEvent,
  harnessEventsToChunks,
  harnessSessionId,
  type HarnessToolCall,
} from "@stll/agent-engine";
import { AI_FAILURE_CODES } from "@stll/api-contract";
import {
  CHAT_TOOL_EXECUTOR,
  CHAT_TOOL_EXECUTOR_METADATA_KEY,
  chatToolExecutor,
} from "@stll/api-contract/chat";
import {
  NO_RUN_AGENT_PERMISSIONS,
  type RunAgentPermissions,
} from "@stll/api-contract/chat-agent-permission-subject";
import { runAgentPermissionsOf } from "@stll/api-contract/chat-agent-permissions";
import {
  CHAT_BACKGROUND_STOP_CONFIRM_MS,
  type ChatBackgroundTasks,
} from "@stll/api-contract/chat-background-tasks";
import {
  CHAT_LOCAL_RUN_REQUESTS_METADATA_KEY,
  type ChatLocalRunRequestAnswer,
  chatLocalRunRequestAnswerSchema,
  chatLocalRunRequestsOf,
  type ChatLocalRunRequestStatus,
  DESKTOP_RUNNER_REQUEST_EVENT,
} from "@stll/api-contract/chat-local-run-request";
import {
  CHAT_LOCAL_RUN_PARENT_CALL_METADATA_KEY,
  chatLocalRunParentCallId,
} from "@stll/api-contract/chat-local-run-tool";
import {
  CHAT_LOCAL_RUN_COMPUTER_EVENT,
  CHAT_LOCAL_RUN_CONTEXT_METADATA_KEY,
  CHAT_LOCAL_RUN_FILES_METADATA_KEY,
  CHAT_LOCAL_RUN_FILES_NOT_SHARED_METADATA_KEY,
  CHAT_LOCAL_RUN_LIMIT_METADATA_KEY,
  CHAT_LOCAL_RUN_MODEL_METADATA_KEY,
  CHAT_LOCAL_RUN_STEER_EVENT,
  CHAT_LOCAL_RUN_STEER_TOOL,
  chatLocalRunComputerEventSchema,
  chatLocalRunSteerCallId,
} from "@stll/api-contract/chat-run-target";
import {
  CHAT_TURN_STEERING,
  CHAT_TURN_STEERING_EVENT,
} from "@stll/api-contract/chat-send-intent";
import {
  DESKTOP_RUNNER_APPROVAL_MODES,
  DESKTOP_RUNNER_CHECKPOINT_EVENT,
  DESKTOP_RUNNER_CLOSE,
  DESKTOP_RUNNER_DESKTOP_ID_HEADER,
  DESKTOP_RUNNER_FEATURE_ID,
  DESKTOP_RUNNER_LIMITS,
  DESKTOP_RUNNER_MAX_FRAME_BYTES,
  DESKTOP_RUNNER_MAX_INSTRUCTIONS_LENGTH,
  DESKTOP_RUNNER_OUTPUT_EVENT,
  DESKTOP_RUNNER_PATH,
  DESKTOP_RUNNER_PROTOCOL,
  DESKTOP_RUNNER_SERVER_CAPABILITIES,
  type DesktopRunnerApprovalMode,
  type DesktopRunnerHarnessCapability,
  desktopRunnerHarnessReportSchema,
  type DesktopRunnerLimits,
  type DesktopRunnerServerMessage,
  desktopRunnerServerMessageSchema,
  type DesktopRunnerSessionLossReason,
  type DesktopRunnerTiming,
} from "@stll/api-contract/desktop-runner";
import type { LocalRunNetworkPolicy } from "@stll/api-contract/local-run-network";
import type { MatterVisibility } from "@stll/api-contract/matter-visibility";
import { USER_FILE_URL_PREFIX } from "@stll/api-contract/user-file-url";
import { compareCodeUnit } from "@stll/collation";
import { waitForExternalState } from "@stll/property-testing/external-state";
import { waitFor } from "@stll/test-kit";
import { createTestState } from "@stll/test-state";

import { member, user } from "@/api/db/auth-schema";
import {
  chatBrowserSiteGrants,
  chatMessageRevisions,
  chatMessages,
  chatThreads,
  chatTurns,
  desktopRunnerCommands,
  desktopRunnerEvents,
  desktopRunnerFolderRestores,
  desktopRunnerRuns,
  desktopRunners,
  desktopRunnerToolGrants,
  featureEnrolments,
  userFiles,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { createMembershipSafeDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import {
  chatMessageContentFromMessage,
  chatMessageFromPersisted,
  toPersistableChatMessage,
  toPersistedChatMessageContentV3,
} from "@/api/handlers/chat/chat-message-parts";
import {
  type ChatToolCallOwnership,
  validateToolCallParts,
} from "@/api/handlers/chat/chat-schema";
import { resolveTruncationTarget } from "@/api/handlers/chat/history-window";
import {
  createLocalChatRun,
  type LocalRunContext,
  type LocalRunPlan,
} from "@/api/handlers/chat/local-run-chunks";
import {
  createReadLocalFilesUndo,
  createUndoLocalFiles,
} from "@/api/handlers/chat/messages/local-files-undo";
import {
  classifyRunErrorChunk,
  processServerChatStream,
  type StreamedTurnEnd,
  toChatMessage,
} from "@/api/handlers/chat/stream-chat";
import { createChatMessageIdMapper } from "@/api/handlers/chat/stream-message-identity";
import answerTurnRequest from "@/api/handlers/chat/turns/answer-request";
import type { ChatMessage } from "@/api/handlers/chat/types";
import { createResponseSet, type HttpServer } from "@/api/http/context";
import { status as httpStatus } from "@/api/http/status";
import {
  type ApiServerWebSocket,
  type ApiSocketData,
  type ApiSocketSession,
  apiWebSocketHandler,
} from "@/api/http/websocket";
import { createSafeId, type SafeId, toSafeId } from "@/api/lib/branded-types";
import {
  type DesktopKeyLiveness,
  desktopKeyLiveness,
} from "@/api/lib/business-registries/desktop/liveness";
import { revokeDesktopRegistryCredential } from "@/api/lib/business-registries/desktop/revocation";
import { createStreamMessageCapture } from "@/api/lib/chat/stream-message-capture";
import type { PublicStreamChunk } from "@/api/lib/chat/tanstack-chat-runtime";
import { queryCountLogger } from "@/api/lib/db-query-counter";
import {
  createDesktopRunnerControl,
  type DesktopRunnerControl,
  FOLDER_RESTORED_NOTE,
} from "@/api/lib/desktop-runner/control";
import {
  createLocalDoorbell,
  createLocalRunBell,
  type DesktopRunnerDoorbell,
  type DesktopRunnerRunBell,
} from "@/api/lib/desktop-runner/doorbell";
import {
  type RunnerFeatureAccess,
  runnerFeatureAccess,
} from "@/api/lib/desktop-runner/feature-access";
import { requestFolderRestore } from "@/api/lib/desktop-runner/folder-restores";
import {
  authorizeRunnerWith,
  createDesktopRunnerGateway,
  type DesktopRunnerGateway,
} from "@/api/lib/desktop-runner/gateway";
import { answerRunRequest } from "@/api/lib/desktop-runner/request-answers";
import {
  endRunsWithoutAccess,
  readOwnersWithoutMatters,
} from "@/api/lib/desktop-runner/run-access";
import type {
  MintRunToken,
  RunnerTimers,
} from "@/api/lib/desktop-runner/session";
import {
  type ChatRunSession,
  type DesktopRunnerDb,
  endRunnersAccess,
  readNewestQueuedCommands,
  recordBackgroundTasks,
  type RunHolder,
  type RunnerBinding,
} from "@/api/lib/desktop-runner/store";
import { DatabaseError } from "@/api/lib/errors/tagged-errors";
import { createUserFileKey } from "@/api/lib/file-key";
import { normalizeChatMessageHtml } from "@/api/lib/markdown/chat-message";
import { logger } from "@/api/lib/observability/logger";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { sanitizeFilename } from "@/api/lib/sanitize-filename";
import { abortControllerFromSignal } from "@/api/lib/tanstack-ai-generate";
import { isRecord } from "@/api/lib/type-guards";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { unsafeFixture } from "@/api/tests/helpers/chat-fixtures";
import { CREDENTIALS } from "@/api/tests/helpers/credential-fixtures";
import { createDesktopDeviceSigner } from "@/api/tests/helpers/desktop-device-proof";
import { unqueuedSteers } from "@/api/tests/helpers/steered-queue";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import { chatBackgroundTasksScalingScenario } from "@/api/tests/read-scaling/chat-background-tasks";
import { chatLocalFilesUndoScalingScenario } from "@/api/tests/read-scaling/chat-local-files-undo";
import { chatLocalRunnersScalingScenario } from "@/api/tests/read-scaling/chat-local-runners";
import { desktopRunnerUpgradeScalingScenario } from "@/api/tests/read-scaling/desktop-runner-upgrade";
import { readScalingViolations } from "@/api/tests/read-scaling/measurement";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";
import { createRlsDesktopCredentials } from "@/api/tests/security/rls-desktop-credentials";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";
import {
  getTestDb,
  releaseTestDb,
  withQueryLogger,
} from "@/api/tests/security/test-utils";

const testState = createTestState({ file: import.meta.path, config: env });
const ids = createTestIds();
const owner = { userId: ids.userA1, organizationId: ids.orgA };
const HARNESS_VERSION = "0.50.0";
const MODEL = "gpt-5-codex";
const DAY_MS = 86_400_000;
const TIMING = {
  // Timers the tests drive explicitly stay out of the way.
  pingIntervalMs: DAY_MS,
  maxSocketLifeMs: DAY_MS,
  helloTimeoutMs: DAY_MS,
  sweepIntervalMs: DAY_MS,
  leaseMs: 60_000,
  runnerFreshnessMs: 120_000,
  drainSpreadMs: 1000,
  tokenRefreshMarginMs: 60_000,
} as const satisfies DesktopRunnerTiming;

const clock = { now: Date.now() };

/** The real credential check over the test database. */
const isKeyLive: DesktopKeyLiveness = async (key, at) =>
  // SAFETY: PGlite and Bun SQL expose the same Drizzle select API.
  await desktopKeyLiveness(
    asTestRaw<Parameters<typeof desktopKeyLiveness>[0]>(db),
  )(key, at);
/** The real feature decision over the test database. */
const isRunnerEnabled: RunnerFeatureAccess = async (account) =>
  await runnerFeatureAccess({
    // SAFETY: PGlite and Bun SQL expose the same Drizzle select API.
    db: asTestRaw<
      NonNullable<NonNullable<Parameters<typeof runnerFeatureAccess>[0]>["db"]>
    >(db),
  })(account);
const now = () => new Date(clock.now);

let db: TestDatabase;
let credentials: Awaited<ReturnType<typeof createRlsDesktopCredentials>>;
let mintedTokens = 0;
/** A mint a test holds, to act while a socket composes a page. */
const mintGate: {
  held: {
    reached: PromiseWithResolvers<undefined>;
    release: Promise<void>;
  } | null;
} = { held: null };
/** The kinds of token minted for each run, in order. */
const mintedKinds = new Map<string, string[]>();
const mintRunToken: MintRunToken = async ({ kind, runId }) => {
  mintedTokens += 1;
  mintedKinds.set(runId, [...(mintedKinds.get(runId) ?? []), kind]);
  const held = mintGate.held;
  if (held !== null) {
    mintGate.held = null;
    held.reached.resolve(undefined);
    await held.release;
  }
  return await Promise.resolve({
    token: `run-token-${String(mintedTokens)}`,
    expiresAt: new Date(clock.now + 15 * 60_000),
  });
};

/** Every account the fixtures connect turns the runner feature on. */
const enrolRunnerFeature = async () => {
  await db
    .insert(featureEnrolments)
    .values(
      [
        { userId: ids.userA1, organizationId: ids.orgA },
        { userId: ids.userA1, organizationId: ids.orgB },
      ].map((account) => ({
        ...account,
        featureId: DESKTOP_RUNNER_FEATURE_ID,
      })),
    )
    .onConflictDoNothing();
};
const leaveRunnerFeature = async () => {
  await db
    .delete(featureEnrolments)
    .where(eq(featureEnrolments.featureId, DESKTOP_RUNNER_FEATURE_ID));
};

/** A transaction held open after its work, before it commits. */
type HeldCommit = {
  reached: PromiseWithResolvers<undefined>;
  release: PromiseWithResolvers<undefined>;
};
const commitGate: { next: HeldCommit | null } = { next: null };

/** Reads the gateway makes outside a transaction, as a socket's delivery does. */
const directReads = { count: 0 };

/** Resolves when the gateway writes outside a transaction, as a socket's release does. */
const directUpdates: { next: PromiseWithResolvers<undefined> | null } = {
  next: null,
};

let gatewayDb: DesktopRunnerDb;
const sharedDoorbell = createLocalDoorbell();

type Instance = {
  instanceId: string;
  gateway: DesktopRunnerGateway;
  server: HttpServer;
  url: string;
};
const instances: Instance[] = [];

type InstanceOverrides = {
  limits?: Partial<DesktopRunnerLimits>;
  timing?: Partial<DesktopRunnerTiming>;
  timers?: RunnerTimers;
  runBell?: DesktopRunnerRunBell;
  announceBackgroundTasks?: (owner: RunnerBinding) => void;
  announceComputerReady?: (owner: RunnerBinding) => void;
};

const startInstance = async (
  instanceId: string,
  doorbell: DesktopRunnerDoorbell,
  overrides: InstanceOverrides = {},
): Promise<Instance> => {
  const gateway = createDesktopRunnerGateway({
    db: gatewayDb,
    doorbell,
    instanceId,
    authorize: authorizeRunnerWith(credentials.authorizeDesktopAccount),
    mintRunToken,
    signAttachmentLink: async ({ s3Key }) =>
      await Promise.resolve(`https://files.example.test/${s3Key}?signed`),
    now,
    random: () => 0.5,
    timing: { ...TIMING, ...overrides.timing },
    limits: overrides.limits ?? {},
    ...(overrides.timers === undefined ? {} : { timers: overrides.timers }),
    ...(overrides.runBell === undefined ? {} : { runBell: overrides.runBell }),
    ...(overrides.announceBackgroundTasks === undefined
      ? {}
      : { announceBackgroundTasks: overrides.announceBackgroundTasks }),
    ...(overrides.announceComputerReady === undefined
      ? {}
      : { announceComputerReady: overrides.announceComputerReady }),
    isKeyLive,
    isRunnerEnabled,
  });
  await gateway.start();
  const server = Bun.serve({
    port: 0,
    fetch: async (request, bunServer) =>
      (await gateway.upgrade(request, bunServer)) ?? undefined,
    websocket: apiWebSocketHandler,
  });
  const instance = {
    instanceId,
    gateway,
    server,
    url: `http://127.0.0.1:${String(server.port)}${DESKTOP_RUNNER_PATH}`,
  };
  instances.push(instance);
  return instance;
};

let first: Instance;
let second: Instance;
let control: DesktopRunnerControl;

// timeout: PGlite builds the full schema before the first test
testState.beforeAll(async () => {
  db = await getTestDb();
  await setupRlsTestData(db, ids);
  credentials = await createRlsDesktopCredentials(db, ids);
  // Feature access decides only for verified members.
  await db
    .update(user)
    .set({ emailVerified: true })
    .where(eq(user.id, ids.userA1));
  await enrolRunnerFeature();
  // SAFETY: PGlite and Bun SQL expose the same Drizzle query and transaction
  // APIs the gateway uses; the transaction is wrapped to hold a commit open.
  const updateRows = db.update.bind(db);
  const selectRows = db.select.bind(db);
  gatewayDb = asTestRaw<DesktopRunnerDb>({
    select: (...fields: Parameters<typeof db.select>) => {
      directReads.count += 1;
      return selectRows(...fields);
    },
    insert: db.insert.bind(db),
    update: (table: Parameters<typeof db.update>[0]) => {
      const observed = directUpdates.next;
      directUpdates.next = null;
      observed?.resolve(undefined);
      // The caller adds its own `where`; this only observes the write.
      return updateRows(table);
    },
    transaction: async (run: (tx: unknown) => Promise<unknown>) =>
      await db.transaction(async (tx) => {
        const value = await run(tx);
        const held = commitGate.next;
        if (held !== null) {
          commitGate.next = null;
          held.reached.resolve(undefined);
          await held.release.promise;
        }
        return value;
      }),
  });
  first = await startInstance("api-first", sharedDoorbell);
  second = await startInstance("api-second", sharedDoorbell);
  control = createDesktopRunnerControl({
    db: gatewayDb,
    doorbell: sharedDoorbell,
    now,
    timing: TIMING,
  });
}, 120_000);

/** Every desktop the running test opened. */
const openedDesktops = new Set<FakeDesktop>();

/**
 * The tests share one account, whose computers, sockets and runs count
 * against its caps and into its routing: none outlives the test that made it.
 */
afterEach(async () => {
  await Promise.all(
    [...openedDesktops].map(async (desktop) => await desktop.close()),
  );
  openedDesktops.clear();
  // A task stores that a socket closed after the close itself.
  await waitFor(
    async () => {
      const served = await db
        .select({ desktopId: desktopRunners.desktopId })
        .from(desktopRunners)
        .where(
          and(
            eq(desktopRunners.userId, ids.userA1),
            eq(desktopRunners.connection, "connected"),
            inArray(
              desktopRunners.instanceId,
              instances.map(({ instanceId }) => instanceId),
            ),
          ),
        );
      return served.length === 0 ? true : undefined;
    },
    { description: "every closed socket to be stored as disconnected" },
  );
  await db
    .delete(desktopRunnerRuns)
    .where(eq(desktopRunnerRuns.userId, ids.userA1));
  await db.delete(desktopRunners).where(eq(desktopRunners.userId, ids.userA1));
});

afterAll(async () => {
  for (const instance of instances) {
    await instance.gateway.drain();
    await instance.server.stop(true);
  }
  await releaseTestDb();
});

type Closed = { code: number; reason: string };
type Signer = { signRequest: (request: Request) => Promise<Request> };

/** A desktop runner as the API sees it: one socket, a recorded inbox. */
type FakeDesktop = {
  received: DesktopRunnerServerMessage[];
  closed: Promise<Closed>;
  send: (message: unknown) => void;
  sendText: (text: string) => void;
  /** The first message of `type` not yet taken that `matches`, now or when it arrives. */
  receive: <TType extends DesktopRunnerServerMessage["type"]>(
    type: TType,
    matches?: (message: DesktopRunnerServerMessage) => boolean,
  ) => Promise<Extract<DesktopRunnerServerMessage, { type: TType }>>;
  hello: (
    activeRuns?: { runId: string; lastSeq: number }[],
    protocol?: number,
    capabilities?: readonly DesktopRunnerHarnessCapability[],
    desktopCapabilities?: readonly string[],
  ) => Promise<void>;
  close: () => Promise<Closed>;
};

const upgradeRequest = async (
  instance: Instance,
  desktopId: string,
  signer: Signer = credentials.a,
) =>
  await signer.signRequest(
    new Request(instance.url, {
      headers: {
        upgrade: "websocket",
        [DESKTOP_RUNNER_DESKTOP_ID_HEADER]: desktopId,
      },
    }),
  );

const openDesktop = async (
  instance: Instance,
  desktopId: string,
  signed?: Request,
): Promise<FakeDesktop> => {
  const request = signed ?? (await upgradeRequest(instance, desktopId));
  const socket = new WebSocket(instance.url.replace("http", "ws"), {
    headers: {
      authorization: request.headers.get("authorization") ?? "",
      dpop: request.headers.get("dpop") ?? "",
      [DESKTOP_RUNNER_DESKTOP_ID_HEADER]: desktopId,
    },
  });
  const received: DesktopRunnerServerMessage[] = [];
  const consumed = new Set<DesktopRunnerServerMessage>();
  const waiters = new Set<(message: DesktopRunnerServerMessage) => boolean>();
  const opened = Promise.withResolvers<undefined>();
  const closed = Promise.withResolvers<Closed>();
  socket.addEventListener("open", () => opened.resolve(undefined));
  socket.addEventListener("close", ({ code, reason }) => {
    opened.reject(new Error(`closed before open: ${String(code)}`));
    closed.resolve({ code, reason });
  });
  socket.addEventListener("message", ({ data }) => {
    const message = v.parse(
      desktopRunnerServerMessageSchema,
      JSON.parse(String(data)),
    );
    received.push(message);
    for (const waiter of waiters) {
      if (waiter(message)) {
        waiters.delete(waiter);
        return;
      }
    }
  });
  await opened.promise;
  const send = (message: unknown) => socket.send(JSON.stringify(message));
  const receive: FakeDesktop["receive"] = async (
    type,
    matches = () => true,
  ) => {
    const accepts = (
      message: DesktopRunnerServerMessage,
    ): message is Extract<DesktopRunnerServerMessage, { type: typeof type }> =>
      message.type === type && !consumed.has(message) && matches(message);
    const already = received.find(accepts);
    if (already !== undefined) {
      consumed.add(already);
      return already;
    }
    const arrived =
      Promise.withResolvers<
        Extract<DesktopRunnerServerMessage, { type: typeof type }>
      >();
    waiters.add((message) => {
      if (!accepts(message)) {
        return false;
      }
      consumed.add(message);
      arrived.resolve(message);
      return true;
    });
    // Neither side rejects, so the losing side settles unobserved harmlessly.
    const settled = await Promise.race([
      arrived.promise.then((message) => ({
        type: "message" as const,
        message,
      })),
      closed.promise.then(({ code }) => ({ type: "closed" as const, code })),
    ]);
    return settled.type === "message"
      ? settled.message
      : panic(
          `socket closed with ${String(settled.code)} while waiting for ${type}`,
        );
  };
  const desktop: FakeDesktop = {
    received,
    closed: closed.promise,
    send,
    sendText: (text) => socket.send(text),
    receive,
    hello: async (
      activeRuns = [],
      protocol = DESKTOP_RUNNER_PROTOCOL.current,
      capabilities = ["approvals", "interrupt"],
      desktopCapabilities = [],
    ) => {
      // Each hello is the most recently seen runner, so routing picks it.
      clock.now += 1000;
      send({
        type: "hello",
        protocol,
        appVersion: "1.4.0",
        sidecarVersion: "1.4.0",
        harnesses: [
          {
            id: "codex",
            state: "ready",
            version: HARNESS_VERSION,
            capabilities,
            // This computer cannot sandbox the harness.
            approvalModes: ["ask"],
            models: [{ id: MODEL, label: "GPT-5 Codex" }],
          },
          { id: "claude-code", state: "needs_login", version: "2.1.0" },
        ],
        activeRuns,
        capabilities: desktopCapabilities,
      });
      await receive("welcome");
    },
    close: async () => {
      socket.close(1000, "done");
      return await closed.promise;
    },
  };
  openedDesktops.add(desktop);
  return desktop;
};

const helloFrame = (activeRuns: { runId: string; lastSeq: number }[] = []) => ({
  type: "hello",
  protocol: DESKTOP_RUNNER_PROTOCOL.current,
  appVersion: "1.4.0",
  sidecarVersion: "1.4.0",
  harnesses: [],
  activeRuns,
});

/** A runner row as a socket would have left it, for state a test sets up directly. */
const insertRunner = async (
  values: Pick<
    typeof desktopRunners.$inferInsert,
    | "userId"
    | "organizationId"
    | "desktopId"
    | "deviceJkt"
    | "keyId"
    | "connection"
  >,
) => {
  await db.insert(desktopRunners).values({
    ...values,
    sessionId: Bun.randomUUIDv7(),
    instanceId: "api-elsewhere",
    protocol: DESKTOP_RUNNER_PROTOCOL.current,
    appVersion: "1.4.0",
    sidecarVersion: "1.4.0",
    harnesses: [],
    connectedAt: now(),
    lastSeenAt: now(),
  });
};

/**
 * A runner the API counts as connected, with Codex ready, whose socket is on
 * no task: a run assigned to it is never written to a socket.
 */
const insertReadyRunner = async (
  desktopId: string,
  capabilities: readonly DesktopRunnerHarnessCapability[] = [
    "approvals",
    "interrupt",
  ],
) => {
  // As after a hello, it is the most recently seen runner.
  clock.now += 1000;
  await db.insert(desktopRunners).values({
    userId: owner.userId,
    organizationId: owner.organizationId,
    desktopId,
    deviceJkt: credentials.a.deviceJkt,
    keyId: credentials.a.keyId,
    connection: "connected",
    sessionId: Bun.randomUUIDv7(),
    instanceId: "api-gone",
    protocol: DESKTOP_RUNNER_PROTOCOL.current,
    appVersion: "1.4.0",
    sidecarVersion: "1.4.0",
    harnesses: [
      {
        id: "codex",
        state: "ready",
        version: HARNESS_VERSION,
        capabilities,
        approvalModes: ["ask"],
        models: [{ id: MODEL, label: "GPT-5 Codex" }],
      },
    ],
    connectedAt: now(),
    lastSeenAt: now(),
  });
};

const runnerRows = async (
  userId: (typeof desktopRunners.$inferSelect)["userId"],
  organizationId: (typeof desktopRunners.$inferSelect)["organizationId"],
) =>
  await db
    .select({
      desktopId: desktopRunners.desktopId,
      deviceJkt: desktopRunners.deviceJkt,
      connection: desktopRunners.connection,
    })
    .from(desktopRunners)
    .where(
      and(
        eq(desktopRunners.userId, userId),
        eq(desktopRunners.organizationId, organizationId),
      ),
    );

/** An organization that never limited its members' agents. */
const OPEN_NETWORK: LocalRunNetworkPolicy = { mode: "open" };

const startInput = (
  desktopId: string,
  approvals: DesktopRunnerApprovalMode = "ask",
  harness: "codex" | "claude-code" = "codex",
) => ({
  owner,
  desktopId,
  harness,
  harnessVersion: HARNESS_VERSION,
  model: MODEL,
  reasoningEffort: null,
  approvals,
  network: OPEN_NETWORK,
  browserSiteGrants: [],
  agentPermissions: NO_RUN_AGENT_PERMISSIONS,
  session: { type: "fresh" } as const satisfies ChatRunSession,
  instructions: "Summarize the matter.",
  messages: [{ role: "user" as const, content: "Summarize the matter." }],
  attachments: [],
  mcp: { serverName: "stella", url: "https://api.example.test/mcp" },
  workspaceIds: [],
  linkedFolderId: null,
});

/** Start a run on `desktopId` and return the id the API minted for it. */
const assignRun = async (desktopId: string, account = owner) => {
  const outcome = (
    await control.startRun({ ...startInput(desktopId), owner: account })
  ).unwrap();
  return outcome.type === "assigned"
    ? outcome.runId
    : panic(`the run was not assigned: ${outcome.type}`);
};

const textEvent = (runId: string, seq: number, delta: string) => ({
  type: "run.event",
  runId,
  seq,
  chunk: {
    type: "TEXT_MESSAGE_CONTENT",
    messageId: "message-1",
    delta,
    timestamp: seq,
  },
});

/** Matches a message about `runId`. */
const ofRun = (runId: string) => (message: DesktopRunnerServerMessage) => {
  switch (message.type) {
    case "welcome":
    case "upgrade_required":
    case "reconnect":
      return false;
    case "run.start":
    case "run.input":
    case "run.approval":
    case "run.answer":
    case "run.site_grants":
    case "run.interrupt":
    case "run.cancel":
    case "run.token":
    case "ack":
    case "folder.restore":
    case "folder.diff":
    case "run.background_stop":
      return message.runId === runId;
    default:
      message satisfies never;
      return panic("Unknown desktop runner server message");
  }
};

/** A chat run's start, which every run a chat turn starts is. */
const chatStartOf = (
  message: Extract<DesktopRunnerServerMessage, { type: "run.start" }>,
) =>
  message.kind === "completion"
    ? panic("a chat turn started a completion run")
    : message;

/** A desktop holding a run it accepted. */
const acceptedRun = async (instance: Instance) => {
  const desktopId = Bun.randomUUIDv7();
  const desktop = await openDesktop(instance, desktopId);
  await desktop.hello();
  const runId = await assignRun(desktopId);
  const start = chatStartOf(await desktop.receive("run.start", ofRun(runId)));
  desktop.send({ type: "run.accepted", runId });
  return { desktopId, runId, desktop, start };
};

const storedSeqs = async (runId: string) =>
  await db
    .select({
      seq: desktopRunnerEvents.seq,
      message: desktopRunnerEvents.message,
    })
    .from(desktopRunnerEvents)
    .where(eq(desktopRunnerEvents.runId, runId))
    .orderBy(asc(desktopRunnerEvents.seq));

const runState = async (runId: string, account = owner) =>
  (await control.readRun({ owner: account, runId })).unwrap();

describe("upgrade authentication", () => {
  test("a token without a proof, another device's proof and a replayed proof are refused before upgrade", async () => {
    const desktopId = Bun.randomUUIDv7();
    const unsigned = new Request(first.url, {
      headers: {
        upgrade: "websocket",
        authorization: `Bearer ${credentials.a.credential}`,
        [DESKTOP_RUNNER_DESKTOP_ID_HEADER]: desktopId,
      },
    });
    const withoutProof = await first.gateway.upgrade(unsigned, first.server);
    expect(withoutProof?.status).toBe(401);
    expect(await withoutProof?.json()).toMatchObject({
      code: "desktop_proof_invalid",
    });

    const otherDevice = await createDesktopDeviceSigner();
    const foreign = await otherDevice.signRequest({
      request: unsigned,
      credential: credentials.a.credential,
    });
    const wrongKey = await first.gateway.upgrade(foreign, first.server);
    expect(wrongKey?.status).toBe(401);
    expect(await wrongKey?.json()).toMatchObject({
      code: "desktop_device_mismatch",
    });

    const signed = await upgradeRequest(first, desktopId);
    const desktop = await openDesktop(first, desktopId, signed);
    await desktop.hello();
    const replayed = await first.gateway.upgrade(
      new Request(first.url, { headers: signed.headers }),
      first.server,
    );
    expect(replayed?.status).toBe(401);
    expect(await replayed?.json()).toMatchObject({
      code: "desktop_proof_replayed",
    });
    await desktop.close();
  });

  test("a request without an installation id is refused", async () => {
    const signed = await credentials.a.signRequest(
      new Request(first.url, { headers: { upgrade: "websocket" } }),
    );
    expect((await first.gateway.upgrade(signed, first.server))?.status).toBe(
      400,
    );
  });
});

describe("hello negotiation", () => {
  test("the accepted protocol range gets welcome, any other gets upgrade_required", async () => {
    const { minimum, current } = DESKTOP_RUNNER_PROTOCOL;
    // N-2 through N+1, clipped to what the protocol field can carry.
    const protocols = [current - 2, current - 1, current, current + 1].filter(
      (protocol) => protocol >= 0,
    );
    expect(protocols).toContain(minimum - 1);
    for (const protocol of protocols) {
      const desktop = await openDesktop(first, Bun.randomUUIDv7());
      if (protocol >= minimum && protocol <= current) {
        await desktop.hello([], protocol);
        await desktop.close();
        continue;
      }
      desktop.send({ type: "hello", protocol });
      expect(await desktop.receive("upgrade_required")).toEqual({
        type: "upgrade_required",
        minimumProtocol: minimum,
        currentProtocol: current,
      });
      expect((await desktop.closed).code).toBe(
        DESKTOP_RUNNER_CLOSE.upgradeRequired.code,
      );
    }
  });

  test("a message before hello closes the socket", async () => {
    const desktop = await openDesktop(first, Bun.randomUUIDv7());
    desktop.send({ type: "run.accepted", runId: Bun.randomUUIDv7() });
    expect(await desktop.closed).toEqual({
      code: 1008,
      reason: "hello_required",
    });
  });
});

describe("run messages", () => {
  test("ack follows the stored message, a duplicate is stored once and a gap closes the socket", async () => {
    const { runId, desktop } = await acceptedRun(first);
    desktop.send(textEvent(runId, 1, "Hello"));
    expect(await desktop.receive("ack")).toEqual({
      type: "ack",
      runId,
      seq: 1,
    });
    expect((await runState(runId))?.state).toBe("running");

    const held: HeldCommit = {
      reached: Promise.withResolvers<undefined>(),
      release: Promise.withResolvers<undefined>(),
    };
    commitGate.next = held;
    desktop.send(textEvent(runId, 2, " there"));
    await held.reached.promise;
    // The message is written but not committed: nothing acknowledges it yet.
    expect(desktop.received.filter(({ type }) => type === "ack")).toHaveLength(
      1,
    );
    held.release.resolve(undefined);
    expect(await desktop.receive("ack")).toEqual({
      type: "ack",
      runId,
      seq: 2,
    });

    desktop.send(textEvent(runId, 1, "Replaced"));
    expect(await desktop.receive("ack")).toEqual({
      type: "ack",
      runId,
      seq: 2,
    });
    const stored = await storedSeqs(runId);
    expect(stored.map(({ seq }) => seq)).toEqual([1, 2]);
    expect(stored.at(0)?.message).toMatchObject({ chunk: { delta: "Hello" } });

    desktop.send(textEvent(runId, 4, "skipped"));
    expect(await desktop.closed).toEqual({
      code: DESKTOP_RUNNER_CLOSE.sequenceGap.code,
      reason: DESKTOP_RUNNER_CLOSE.sequenceGap.reason,
    });
    expect((await storedSeqs(runId)).map(({ seq }) => seq)).toEqual([1, 2]);
  });

  test("a credential in a run's text is masked before it is stored, across two messages too", async () => {
    const { runId, desktop } = await acceptedRun(first);
    const { github, openai } = CREDENTIALS;
    desktop.send(textEvent(runId, 1, `Found ${openai} in .env. `));
    expect(await desktop.receive("ack")).toMatchObject({ runId, seq: 1 });
    // The second message ends inside a token: it is stored, and
    // acknowledged, once the third shows where the token ends.
    desktop.send(textEvent(runId, 2, `The other is ${github.slice(0, 12)}`));
    desktop.send(textEvent(runId, 3, `${github.slice(12)} here.`));
    expect(await desktop.receive("ack")).toMatchObject({ runId, seq: 2 });
    expect(await desktop.receive("ack")).toMatchObject({ runId, seq: 3 });
    const deltas = (await storedSeqs(runId)).map(({ message }) =>
      message.type === "run.event" ? message.chunk["delta"] : null,
    );
    expect(deltas).toEqual([
      "Found [redacted-secret] in .env. ",
      "The other is ",
      "[redacted-secret] here.",
    ]);
    await desktop.close();
  });

  test("a message kept back when the socket closes is sent and stored again", async () => {
    const { runId, desktop, desktopId } = await acceptedRun(first);
    const { npm } = CREDENTIALS;
    desktop.send(textEvent(runId, 1, "Working. "));
    expect(await desktop.receive("ack")).toMatchObject({ runId, seq: 1 });
    desktop.send(textEvent(runId, 2, `token ${npm.slice(0, 9)}`));
    await desktop.close();
    const again = await openDesktop(first, desktopId);
    await again.hello([{ runId, lastSeq: 2 }]);
    again.send(textEvent(runId, 2, `token ${npm.slice(0, 9)}`));
    again.send(textEvent(runId, 3, `${npm.slice(9)} set.`));
    expect(await again.receive("ack")).toMatchObject({ runId, seq: 2 });
    expect(await again.receive("ack")).toMatchObject({ runId, seq: 3 });
    expect(JSON.stringify(await storedSeqs(runId))).not.toContain(npm.slice(9));
    await again.close();
  });

  test("a run's background count is stored and announced, and forgotten when its computer says hello again", async () => {
    const announced: string[] = [];
    const waiters: (() => void)[] = [];
    /** The next announcement, whenever it comes. */
    const nextAnnouncement = async () => {
      const { promise, resolve } = Promise.withResolvers<undefined>();
      waiters.push(() => {
        resolve(undefined);
      });
      await promise;
    };
    const instance = await startInstance("api-background", sharedDoorbell, {
      announceBackgroundTasks: ({ desktopId }) => {
        announced.push(desktopId);
        waiters.shift()?.();
      },
    });
    const { runId, desktop, desktopId } = await acceptedRun(instance);
    // The turn ends; what it started keeps running in the background.
    desktop.send({
      type: "run.finished",
      runId,
      seq: 1,
      outcome: "completed",
      harnessSessionId: null,
    });
    await desktop.receive("ack", ofRun(runId));
    const backgroundOf = async () =>
      (
        await db
          .select({ counts: desktopRunners.backgroundTasks })
          .from(desktopRunners)
          .where(eq(desktopRunners.desktopId, desktopId))
      ).at(0)?.counts;

    const stored = nextAnnouncement();
    desktop.send({ type: "run.background", runId, count: 2 });
    await stored;
    expect(await backgroundOf()).toEqual({ [runId]: 2 });
    expect(announced).toEqual([desktopId]);

    // A run this computer does not hold changes nothing and keeps the
    // socket; messages are handled in order, so once the next count is
    // announced the unknown one was handled.
    desktop.send({
      type: "run.background",
      runId: Bun.randomUUIDv7(),
      count: 5,
    });
    const updated = nextAnnouncement();
    desktop.send({ type: "run.background", runId, count: 3 });
    await updated;
    expect(await backgroundOf()).toEqual({ [runId]: 3 });
    expect(announced).toEqual([desktopId, desktopId]);

    // A socket a newer one replaced writes nothing.
    const [row] = await db
      .select({ deviceJkt: desktopRunners.deviceJkt })
      .from(desktopRunners)
      .where(eq(desktopRunners.desktopId, desktopId));
    const replaced = {
      binding: {
        ...owner,
        desktopId,
        deviceJkt: row?.deviceJkt ?? "",
        keyId: "replaced-key",
      },
      sessionId: Bun.randomUUIDv7(),
    };
    expect(
      await recordBackgroundTasks(gatewayDb, { ...replaced, runId, count: 5 }),
    ).toBe("not_current");
    expect(await backgroundOf()).toEqual({ [runId]: 3 });

    // Closing announces; the next hello forgets the count until reported again.
    const closedAnnouncement = nextAnnouncement();
    await desktop.close();
    await closedAnnouncement;
    const cleared = nextAnnouncement();
    const again = await openDesktop(instance, desktopId);
    await again.hello();
    await cleared;
    expect(await backgroundOf()).toEqual({});
    await again.close();
  });

  test("computer-ready announcements fire after hello with harnesses, on any harness status, and never on empty hello, linked folders, or close", async () => {
    const backgroundAnnounced: string[] = [];
    const readyAnnounced: string[] = [];
    const readyWaiters: (() => void)[] = [];
    const bgWaiters: (() => void)[] = [];
    const nextReady = async () => {
      const { promise, resolve } = Promise.withResolvers<undefined>();
      readyWaiters.push(() => {
        resolve(undefined);
      });
      await promise;
    };
    const nextBackground = async () => {
      const { promise, resolve } = Promise.withResolvers<undefined>();
      bgWaiters.push(() => {
        resolve(undefined);
      });
      await promise;
    };
    const instance = await startInstance("api-computer-ready", sharedDoorbell, {
      announceBackgroundTasks: ({ desktopId }) => {
        backgroundAnnounced.push(desktopId);
        bgWaiters.shift()?.();
      },
      announceComputerReady: ({ desktopId }) => {
        readyAnnounced.push(desktopId);
        readyWaiters.shift()?.();
      },
    });
    const desktopId = Bun.randomUUIDv7();

    // Hello with no harness reports yet: no computer-ready or background announcement.
    const desktop = await openDesktop(instance, desktopId);
    desktop.send({
      ...helloFrame(),
      harnesses: [],
    });
    await desktop.receive("welcome");
    expect(readyAnnounced).toEqual([]);
    expect(backgroundAnnounced).toEqual([]);

    // Any harness status (including needs_login) fires computer-ready so a
    // waiting message gets its definite answer; background tasks do not.
    const onNeedsLogin = nextReady();
    desktop.send({
      type: "harness.status",
      harness: {
        id: "codex",
        state: "needs_login",
        version: HARNESS_VERSION,
      },
    });
    await onNeedsLogin;
    expect(readyAnnounced).toEqual([desktopId]);
    expect(backgroundAnnounced).toEqual([]);

    // Harness becomes ready: computer-ready fires again.
    const onHarnessReady = nextReady();
    desktop.send({
      type: "harness.status",
      harness: {
        id: "codex",
        state: "ready",
        version: HARNESS_VERSION,
        models: [{ id: MODEL, label: "GPT-5 Codex" }],
        approvalModes: ["ask"],
        capabilities: ["approvals", "interrupt"],
      },
    });
    await onHarnessReady;
    expect(readyAnnounced).toEqual([desktopId, desktopId]);
    expect(backgroundAnnounced).toEqual([]);

    // Linked folder status does not fire computer-ready; close announces
    // background tasks only, never computer-ready.
    desktop.send({
      type: "linked_folders.status",
      folders: [
        {
          id: Bun.randomUUIDv7(),
          name: "closing-pack",
          state: "available",
        },
      ],
    });
    const onClose = nextBackground();
    await desktop.close();
    await onClose;
    expect(backgroundAnnounced).toEqual([desktopId]);
    expect(readyAnnounced).toEqual([desktopId, desktopId]);

    // Normal reconnect with harnesses in hello and no prior background tasks:
    // computer-ready fires after welcome; background tasks do not.
    const onReconnectReady = nextReady();
    const reconnected = await openDesktop(instance, desktopId);
    await reconnected.hello();
    await onReconnectReady;
    expect(readyAnnounced).toEqual([desktopId, desktopId, desktopId]);
    expect(backgroundAnnounced).toEqual([desktopId]);
    await reconnected.close();
  });

  test("an attached file's link is signed on send and never stored", async () => {
    const instance = await startInstance("api-attachments", sharedDoorbell);
    const desktopId = Bun.randomUUIDv7();
    const desktop = await openDesktop(instance, desktopId);
    await desktop.hello();
    const fileId = "019a0000-0000-7000-8000-000000000001";
    const path = `attachments/${fileId}/a.pdf`;
    const outcome = (
      await control.startRun({
        ...startInput(desktopId),
        attachments: [
          { path, fileId, fileName: "a.pdf", s3Key: "org/file.pdf" },
        ],
      })
    ).unwrap();
    if (outcome.type !== "assigned") {
      panic(`the run was not assigned: ${outcome.type}`);
    }
    const start = await desktop.receive("run.start", ofRun(outcome.runId));
    expect(start).toMatchObject({
      attachments: [
        { path, url: "https://files.example.test/org/file.pdf?signed" },
      ],
    });
    const stored = JSON.stringify(
      await db
        .select({ payload: desktopRunnerCommands.payload })
        .from(desktopRunnerCommands)
        .where(eq(desktopRunnerCommands.runId, outcome.runId)),
    );
    expect(stored).toContain("org/file.pdf");
    expect(stored).not.toContain("?signed");
    await desktop.close();
  });

  test("a chunk that is not a valid AG-UI event is refused unstored", async () => {
    const { runId, desktop } = await acceptedRun(first);
    desktop.send({
      type: "run.event",
      runId,
      seq: 1,
      chunk: { type: "TEXT_MESSAGE_CONTENT" },
    });
    expect(await desktop.closed).toEqual({
      code: 1008,
      reason: "unfoldable_chunk",
    });
    expect(await storedSeqs(runId)).toEqual([]);
  });

  test("a question pause an answer could not name is refused unstored", async () => {
    const pause = (
      id: string,
      questions: unknown,
      call: { toolCallId?: string },
    ) => ({
      type: "RUN_FINISHED",
      runId: "desktop-run",
      threadId: "desktop-thread",
      outcome: {
        type: "interrupt",
        interrupts: [
          {
            id,
            reason: "user_input",
            ...call,
            metadata: { kind: "question", questions },
          },
        ],
      },
    });
    const question = {
      id: "tone",
      header: "Tone",
      prompt: "Formal or friendly?",
      options: [],
      allowsFreeText: true,
      multiSelect: false,
      secret: false,
    };
    const named = { toolCallId: "item_q" };
    const desktopId = Bun.randomUUIDv7();
    for (const chunk of [
      // The harness's own id, not relabelled to a UUID.
      pause("codex-request-number-7", [question], named),
      pause(Bun.randomUUIDv7(), [{ id: "tone" }], named),
      pause(Bun.randomUUIDv7(), [], named),
      // No tool call for the chat continuation to answer.
      pause(Bun.randomUUIDv7(), [question], {}),
    ]) {
      // One installation throughout: the account holds few runners.
      const desktop = await openDesktop(first, desktopId);
      await desktop.hello();
      const runId = await assignRun(desktopId);
      await desktop.receive("run.start", ofRun(runId));
      desktop.send({ type: "run.accepted", runId });
      desktop.send({ type: "run.event", runId, seq: 1, chunk });
      expect(await desktop.closed).toEqual({
        code: 1008,
        reason: "unfoldable_chunk",
      });
      expect(await storedSeqs(runId)).toEqual([]);
    }
  });

  test("a request named by a UUID that is not in lower case is refused unstored", async () => {
    const requestId = Bun.randomUUIDv7();
    const respelled = requestId.toUpperCase();
    const asking = (...requestIds: string[]) => ({
      type: "run.event",
      chunk: {
        type: "RUN_FINISHED",
        runId: "desktop-run",
        threadId: "desktop-thread",
        outcome: {
          type: "interrupt",
          interrupts: requestIds.map((id) => ({
            id,
            reason: "approval",
            toolCallId: "item_a",
            metadata: { kind: "approval" },
          })),
        },
      },
    });
    const desktopId = Bun.randomUUIDv7();
    for (const message of [
      asking(respelled),
      asking(requestId, respelled),
      {
        type: "run.approval_request",
        requestId: respelled,
        kind: "command",
        summary: "Run the test suite",
      },
    ]) {
      // One installation throughout: the account holds few runners.
      const desktop = await openDesktop(first, desktopId);
      await desktop.hello();
      const runId = await assignRun(desktopId);
      await desktop.receive("run.start", ofRun(runId));
      desktop.send({ type: "run.accepted", runId });
      desktop.send({ ...message, runId, seq: 1 });
      expect(await desktop.closed).toEqual({ code: 1008, reason: "invalid" });
      expect(await storedSeqs(runId)).toEqual([]);
    }
  });

  test("a chunk that asks no request is stored whatever ids it carries", async () => {
    const { runId, desktop } = await acceptedRun(first);
    const id = Bun.randomUUIDv7().toUpperCase();
    const chunks = [
      // The close of a request no card shows, under the harness's own id.
      {
        type: "CUSTOM",
        name: DESKTOP_RUNNER_REQUEST_EVENT,
        value: { requestId: id, status: "cancelled" },
      },
      {
        type: "TEXT_MESSAGE_CONTENT",
        messageId: "message",
        delta: "text",
        outcome: { type: "interrupt", interrupts: [{ id }] },
      },
    ];
    for (const [index, chunk] of chunks.entries()) {
      const seq = index + 1;
      desktop.send({ type: "run.event", runId, seq, chunk });
      expect(await desktop.receive("ack")).toEqual({ type: "ack", runId, seq });
    }
    expect(await storedSeqs(runId)).toHaveLength(chunks.length);
    await desktop.close();
  });

  test("a frame over the limit closes the socket with 1009", async () => {
    const desktop = await openDesktop(first, Bun.randomUUIDv7());
    await desktop.hello();
    desktop.sendText("x".repeat(DESKTOP_RUNNER_MAX_FRAME_BYTES + 1));
    expect((await desktop.closed).code).toBe(
      DESKTOP_RUNNER_CLOSE.tooLarge.code,
    );
  });
});

describe("command delivery", () => {
  test("commands are replayed after a reconnect, once per key, without the start of a held run", async () => {
    const { desktopId, runId, desktop, start } = await acceptedRun(first);
    const requestId = Bun.randomUUIDv7();
    desktop.send({
      type: "run.approval_request",
      runId,
      seq: 1,
      requestId,
      kind: "command",
      summary: "Run the test suite",
    });
    await desktop.receive("ack");
    const inputId = Bun.randomUUIDv7();
    const input = {
      owner,
      runId,
      inputId,
      message: { role: "user" as const, content: "Also check the dates." },
    };
    expect((await control.sendInput(input)).unwrap()).toEqual({
      type: "queued",
    });
    expect((await control.sendInput(input)).unwrap()).toEqual({
      type: "duplicate",
    });
    expect(
      (
        await control.answerApproval({
          owner,
          runId,
          requestId: Bun.randomUUIDv7(),
          decision: "approve",
        })
      ).unwrap(),
    ).toEqual({ type: "not_requested" });
    expect(
      (
        await control.answerApproval({
          owner,
          runId,
          requestId,
          decision: "approve",
        })
      ).unwrap(),
    ).toEqual({ type: "queued" });
    await desktop.receive("run.input");
    await desktop.receive("run.approval");
    expect(desktop.received.map(({ type }) => type)).toEqual([
      "welcome",
      "run.start",
      "ack",
      "run.input",
      "run.approval",
    ]);
    expect(start.mcp.token).toMatch(/^run-token-/u);
    await desktop.close();

    const reconnected = await openDesktop(second, desktopId);
    reconnected.send({
      type: "hello",
      protocol: DESKTOP_RUNNER_PROTOCOL.current,
      appVersion: "1.4.0",
      sidecarVersion: "1.4.0",
      harnesses: [],
      activeRuns: [{ runId, lastSeq: 1 }],
    });
    expect(await reconnected.receive("welcome")).toEqual({
      type: "welcome",
      protocol: DESKTOP_RUNNER_PROTOCOL.current,
      resume: [{ runId, ackSeq: 1 }],
      capabilities: [...DESKTOP_RUNNER_SERVER_CAPABILITIES],
    });
    const token = await reconnected.receive("run.token");
    expect(token.runId).toBe(runId);
    // Minted for this socket, never replayed from storage.
    expect(token.token).not.toBe(start.mcp.token);
    // Queued after the replay, so everything replayed arrives before it.
    expect((await control.interruptRun({ owner, runId })).unwrap()).toEqual({
      type: "queued",
    });
    await reconnected.receive("run.interrupt");
    expect(reconnected.received.map(({ type }) => type)).toEqual([
      "welcome",
      "run.token",
      "run.input",
      "run.approval",
      "run.interrupt",
    ]);
    await reconnected.close();
  });

  test("a newer socket of the same installation replaces the older one", async () => {
    const desktopId = Bun.randomUUIDv7();
    const older = await openDesktop(first, desktopId);
    await older.hello();
    const newer = await openDesktop(second, desktopId);
    await newer.hello();
    expect(await older.closed).toEqual({
      code: DESKTOP_RUNNER_CLOSE.superseded.code,
      reason: DESKTOP_RUNNER_CLOSE.superseded.reason,
    });
    await newer.close();
  });
});

describe("leases", () => {
  test("an expired lease waits for the same computer, which gets a cancel queued while it was away", async () => {
    const { desktopId, runId, desktop } = await acceptedRun(first);
    desktop.send(textEvent(runId, 1, "Working"));
    await desktop.receive("ack");
    await desktop.close();

    clock.now += TIMING.leaseMs + 1;
    await first.gateway.sweep();
    expect(await runState(runId)).toMatchObject({
      state: "waiting_for_computer",
      desktopId,
    });
    expect((await control.cancelRun({ owner, runId })).unwrap()).toEqual({
      type: "queued",
    });

    const back = await openDesktop(second, desktopId);
    back.send({
      type: "hello",
      protocol: DESKTOP_RUNNER_PROTOCOL.current,
      appVersion: "1.4.0",
      sidecarVersion: "1.4.0",
      harnesses: [],
      activeRuns: [{ runId, lastSeq: 1 }],
    });
    expect((await back.receive("welcome")).resume).toEqual([
      { runId, ackSeq: 1 },
    ]);
    await back.receive("run.cancel", ofRun(runId));
    expect((await runState(runId))?.state).toBe("running");
    back.send({
      type: "run.finished",
      runId,
      seq: 2,
      outcome: "cancelled",
      harnessSessionId: null,
    });
    await back.receive("ack");
    expect(await runState(runId)).toMatchObject({
      state: "finished",
      outcome: "cancelled",
    });
    expect((await control.cancelRun({ owner, runId })).unwrap()).toEqual({
      type: "run_ended",
      state: "finished",
    });
    await back.close();
  });

  test("a computer back without a run it accepted loses it, and one it never accepted is offered again", async () => {
    const { desktopId, runId: accepted, desktop } = await acceptedRun(first);
    desktop.send(textEvent(accepted, 1, "Working"));
    await desktop.receive("ack");
    const unaccepted = await assignRun(desktopId);
    await desktop.receive("run.start", ofRun(unaccepted));
    await desktop.close();

    const back = await openDesktop(first, desktopId);
    await back.hello();
    await back.receive("run.start", ofRun(unaccepted));
    expect((await runState(accepted))?.state).toBe("lost");
    expect((await runState(unaccepted))?.state).toBe("assigned");
    const [row] = await db
      .select({ desktopId: desktopRunnerRuns.desktopId })
      .from(desktopRunnerRuns)
      .where(eq(desktopRunnerRuns.runId, accepted));
    expect(row?.desktopId).toBe(desktopId);
    await back.close();
  });
});

describe("approval modes and reasoning efforts", () => {
  test("a start queued before reasoning efforts existed is sent with the harness's effort, not cancelled", async () => {
    const { desktopId, desktop } = await acceptedRun(first);
    const runId = await assignRun(desktopId);
    await desktop.receive("run.start", ofRun(runId));
    await desktop.close();
    await db
      .update(desktopRunnerCommands)
      .set({
        payload: sql`${desktopRunnerCommands.payload} - 'reasoningEffort'`,
      })
      .where(
        and(
          eq(desktopRunnerCommands.runId, runId),
          eq(desktopRunnerCommands.kind, "run.start"),
        ),
      );

    const back = await openDesktop(first, desktopId);
    await back.hello();
    const resent = await back.receive("run.start", ofRun(runId));
    expect(resent).toMatchObject({ runId, reasoningEffort: null });
    expect((await runState(runId))?.state).toBe("assigned");
    await back.close();
  });

  test("a run starts in the thread's approval mode and effort, and ones the computer does not report are refused", async () => {
    // A runner row as its socket's hello leaves it; no socket is needed to
    // queue a start.
    const desktopId = Bun.randomUUIDv7();
    await db.insert(desktopRunners).values({
      ...owner,
      desktopId,
      deviceJkt: credentials.a.deviceJkt,
      keyId: credentials.a.keyId,
      connection: "connected",
      sessionId: Bun.randomUUIDv7(),
      instanceId: "api-elsewhere",
      protocol: DESKTOP_RUNNER_PROTOCOL.current,
      appVersion: "1.4.0",
      sidecarVersion: "1.4.0",
      harnesses: [
        {
          id: "codex",
          state: "ready",
          version: HARNESS_VERSION,
          capabilities: ["approvals"],
          // A harness that offers only Ask.
          approvalModes: ["ask"],
          models: [{ id: MODEL, label: "GPT-5 Codex" }],
        },
        {
          id: "claude-code",
          state: "ready",
          version: HARNESS_VERSION,
          capabilities: ["approvals"],
          approvalModes: [...DESKTOP_RUNNER_APPROVAL_MODES],
          models: [{ id: MODEL, label: "Model", reasoningEfforts: ["high"] }],
        },
      ],
      connectedAt: now(),
      lastSeenAt: now(),
    });
    for (const approvals of DESKTOP_RUNNER_APPROVAL_MODES) {
      const outcome = (
        await control.startRun(startInput(desktopId, approvals, "claude-code"))
      ).unwrap();
      const runId =
        outcome.type === "assigned"
          ? outcome.runId
          : panic(`the run was not assigned: ${outcome.type}`);
      const [queued] = await db
        .select({ payload: desktopRunnerCommands.payload })
        .from(desktopRunnerCommands)
        .where(eq(desktopRunnerCommands.runId, runId));
      expect(queued?.payload).toMatchObject({
        type: "run.start",
        policy: { network: "open", fs: "workspace", approvals },
      });
    }
    for (const approvals of ["auto", "full_auto"] as const) {
      expect(
        (await control.startRun(startInput(desktopId, approvals))).unwrap(),
      ).toEqual({
        type: "approvals_unavailable",
      });
    }
    const effortful = (
      await control.startRun({
        ...startInput(desktopId, "ask", "claude-code"),
        reasoningEffort: "high",
      })
    ).unwrap();
    const effortfulId =
      effortful.type === "assigned"
        ? effortful.runId
        : panic(`the run was not assigned: ${effortful.type}`);
    const [queuedEffort] = await db
      .select({ payload: desktopRunnerCommands.payload })
      .from(desktopRunnerCommands)
      .where(eq(desktopRunnerCommands.runId, effortfulId));
    expect(queuedEffort?.payload).toMatchObject({
      type: "run.start",
      reasoningEffort: "high",
    });
    // Codex lists no efforts for the model here.
    expect(
      (
        await control.startRun({
          ...startInput(desktopId),
          reasoningEffort: "high",
        })
      ).unwrap(),
    ).toEqual({ type: "reasoning_effort_unavailable" });
  });
});

describe("routing and delivery across API tasks", () => {
  test("pickDesktop prefers a computer that reported the harness over a newer one that has not", async () => {
    const reportedDesktopId = Bun.randomUUIDv7();
    const silentDesktopId = Bun.randomUUIDv7();
    const reported = await openDesktop(first, reportedDesktopId);
    const silent = await openDesktop(second, silentDesktopId);
    try {
      // Older computer reports codex as needs_login; newer computer reports
      // only claude-code (no codex report yet).
      clock.now += 1000;
      reported.send({
        ...helloFrame(),
        harnesses: [
          { id: "codex", state: "needs_login", version: HARNESS_VERSION },
        ],
      });
      await reported.receive("welcome");
      clock.now += 1000;
      silent.send({
        ...helloFrame(),
        harnesses: [
          { id: "claude-code", state: "needs_login", version: "2.1.0" },
        ],
      });
      await silent.receive("welcome");

      expect(
        (await control.pickDesktop({ owner, harness: "codex" })).unwrap(),
      ).toMatchObject({
        type: "harness_unavailable",
        desktopId: reportedDesktopId,
        report: { id: "codex", state: "needs_login" },
      });
    } finally {
      await reported.close();
      await silent.close();
      await db
        .delete(desktopRunners)
        .where(
          inArray(desktopRunners.desktopId, [
            reportedDesktopId,
            silentDesktopId,
          ]),
        );
    }
  });

  test("a computer is sent standing permissions only once it says it understands them", async () => {
    const understanding: readonly {
      listed: readonly string[];
      sent: RunAgentPermissions | undefined;
    }[] = [
      { listed: [], sent: undefined },
      {
        listed: ["web_search_permission"],
        sent: { granted: [{ type: "web_search" }], offered: ["web_search"] },
      },
    ];
    for (const { listed, sent } of understanding) {
      const desktopId = Bun.randomUUIDv7();
      const desktop = await openDesktop(first, desktopId);
      try {
        await desktop.hello([], undefined, undefined, listed);
        const picked = (
          await control.pickDesktop({ owner, harness: "codex", desktopId })
        ).unwrap();
        if (picked.type !== "available") {
          panic(`the computer was not picked: ${picked.type}`);
        }
        const outcome = (
          await control.startRun({
            ...startInput(desktopId),
            agentPermissions: runAgentPermissionsOf({
              harness: "codex",
              limit: "none",
              permissions: [
                { harness: "codex", subject: { type: "web_search" } },
              ],
              understood: picked.agentPermissionTypes,
            }),
          })
        ).unwrap();
        if (outcome.type !== "assigned") {
          panic(`the run was not assigned: ${outcome.type}`);
        }
        const start = chatStartOf(
          await desktop.receive("run.start", ofRun(outcome.runId)),
        );
        expect(start.policy.agentPermissions).toEqual(sent);
      } finally {
        await desktop.close();
      }
    }
  });

  test("the doorbell reaches the task holding the socket, and the sweep delivers a lost ring", async () => {
    const desktopId = Bun.randomUUIDv7();
    const desktop = await openDesktop(second, desktopId);
    await desktop.hello();
    const picked = (
      await control.pickDesktop({ owner, harness: "codex" })
    ).unwrap();
    expect(picked).toMatchObject({ type: "available", desktopId });
    expect(
      (await control.pickDesktop({ owner, harness: "claude-code" })).unwrap(),
    ).toMatchObject({
      type: "harness_unavailable",
      desktopId,
      report: { state: "needs_login" },
    });

    // Queued through the first task's view; the socket lives on the second.
    const runId = await assignRun(desktopId);
    await desktop.receive("run.start", ofRun(runId));
    desktop.send({ type: "run.accepted", runId });

    const silent = createDesktopRunnerControl({
      db: gatewayDb,
      doorbell: {
        ring: () => undefined,
        listen: async () =>
          await Promise.resolve(async () => await Promise.resolve()),
      },
      now,
      timing: TIMING,
    });
    const inputId = Bun.randomUUIDv7();
    expect(
      (
        await silent.sendInput({
          owner,
          runId,
          inputId,
          message: { role: "user", content: "One more thing." },
        })
      ).unwrap(),
    ).toEqual({ type: "queued" });
    expect(desktop.received.some(({ type }) => type === "run.input")).toBe(
      false,
    );
    await second.gateway.sweep();
    expect(
      (
        await desktop.receive(
          "run.input",
          (message) =>
            message.type === "run.input" && message.inputId === inputId,
        )
      ).inputId,
    ).toBe(inputId);
    await desktop.close();
  });

  test("draining asks every socket to reconnect after a spread delay and refuses new ones", async () => {
    const draining = await startInstance("api-draining", sharedDoorbell);
    const desktop = await openDesktop(draining, Bun.randomUUIDv7());
    await desktop.hello();
    await draining.gateway.drain();
    const reconnect = await desktop.receive("reconnect");
    expect(reconnect.afterMs).toBeGreaterThanOrEqual(0);
    expect(reconnect.afterMs).toBeLessThanOrEqual(TIMING.drainSpreadMs);
    expect((await desktop.closed).code).toBe(
      DESKTOP_RUNNER_CLOSE.goingAway.code,
    );
    const refused = await draining.gateway.upgrade(
      await upgradeRequest(draining, Bun.randomUUIDv7()),
      draining.server,
    );
    expect(refused?.status).toBe(503);
  });
});

describe("upgrade scaling", () => {
  test("opening a socket reads the same however many runs the account's desktops hold", async () => {
    // Credentials on a counted connection, so the upgrade's reads are measured.
    const counted = await createRlsDesktopCredentials(
      withQueryLogger(db, queryCountLogger),
      ids,
    );
    const gateway = createDesktopRunnerGateway({
      db: gatewayDb,
      doorbell: createLocalDoorbell(),
      instanceId: "api-scaling",
      authorize: authorizeRunnerWith(counted.authorizeDesktopAccount),
      mintRunToken,
      now,
      random: () => 0.5,
      timing: TIMING,
      isKeyLive,
      isRunnerEnabled,
    });
    const fixture = {
      gateway,
      signRequest: async () =>
        await upgradeRequest(first, Bun.randomUUIDv7(), counted.a),
    };
    const small = await desktopRunnerUpgradeScalingScenario.measure(fixture);

    const desktopId = Bun.randomUUIDv7();
    const desktop = await openDesktop(first, desktopId);
    await desktop.hello();
    for (let index = 0; index < 20; index += 1) {
      await assignRun(desktopId);
    }
    await desktop.close();
    const large = await desktopRunnerUpgradeScalingScenario.measure(fixture);

    expect(small.statements).toBeGreaterThan(0);
    expect(
      readScalingViolations({
        small,
        large,
        budget: { maxStatements: 10, maxTransactionRoundTrips: 0 },
      }),
    ).toEqual([]);
  });
});

describe("runner identity", () => {
  test("a relink retires the earlier key and ends the runs written to it as relinked, accepted or not", async () => {
    const relinked = await createRlsDesktopCredentials(db, ids);
    const desktopId = Bun.randomUUIDv7();
    const before = await openDesktop(second, desktopId);
    await before.hello();
    // One run the computer took, one written to it that it never took.
    const taken = await assignRun(desktopId);
    await before.receive("run.start", ofRun(taken));
    before.send({ type: "run.accepted", runId: taken });
    before.send(textEvent(taken, 1, "Working"));
    await before.receive("ack", ofRun(taken));
    const untaken = await assignRun(desktopId);
    await before.receive("run.start", ofRun(untaken));
    // The same installation in another organization is another account's
    // runner, which a relink here never touches.
    const elsewhere = await openDesktop(
      second,
      desktopId,
      await upgradeRequest(second, desktopId, credentials.b),
    );
    await elsewhere.hello();

    const after = await openDesktop(
      first,
      desktopId,
      await upgradeRequest(first, desktopId, relinked.a),
    );
    await after.hello();
    expect(await runState(taken)).toMatchObject({
      state: "lost",
      lostReason: "computer_relinked",
    });
    // Written to the old socket, it may have started: send it again.
    expect(await runState(untaken)).toMatchObject({
      state: "lost",
      lostReason: "computer_relinked",
    });
    const rows = (await runnerRows(owner.userId, owner.organizationId)).filter(
      (row) => row.desktopId === desktopId,
    );
    expect(
      Object.fromEntries(
        rows.map(({ deviceJkt, connection }) => [deviceJkt, connection]),
      ),
    ).toEqual({
      [credentials.a.deviceJkt]: "retired",
      [relinked.a.deviceJkt]: "connected",
    });
    expect(
      (await runnerRows(owner.userId, ids.orgB)).filter(
        (row) => row.desktopId === desktopId,
      ),
    ).toEqual([
      {
        desktopId,
        deviceJkt: credentials.b.deviceJkt,
        connection: "connected",
      },
    ]);
    await after.close();
    await elsewhere.close();
    await before.close();
  });

  test("a key claiming an installation never receives another key's runs, and a retired key cannot claim it back", async () => {
    const claiming = await createRlsDesktopCredentials(db, ids);
    const desktopId = Bun.randomUUIDv7();
    const owning = await openDesktop(second, desktopId);
    await owning.hello();
    const runId = await assignRun(desktopId);
    await owning.receive("run.start", ofRun(runId));
    await owning.close();

    // Another credential of the account names the same installation id.
    const claimant = await openDesktop(
      first,
      desktopId,
      await upgradeRequest(first, desktopId, claiming.a),
    );
    await claimant.hello([{ runId, lastSeq: 0 }]);
    expect(
      claimant.received.find(
        (message): message is Extract<typeof message, { type: "welcome" }> =>
          message.type === "welcome",
      )?.resume,
    ).toEqual([]);
    expect(claimant.received.some(ofRun(runId))).toBe(false);
    expect((await runState(runId))?.state).toBe("lost");
    expect((await control.interruptRun({ owner, runId })).unwrap()).toEqual({
      type: "run_ended",
      state: "lost",
    });

    const back = await openDesktop(second, desktopId);
    back.send(helloFrame());
    expect(await back.closed).toEqual({
      code: DESKTOP_RUNNER_CLOSE.superseded.code,
      reason: DESKTOP_RUNNER_CLOSE.superseded.reason,
    });
    await claimant.close();
  });

  test("an account at its installation cap is refused until a disconnected one without open runs makes room", async () => {
    const capped = await startInstance("api-capped", sharedDoorbell, {
      limits: { maxRunnersPerAccount: 2 },
    });
    const [busyId, idleId, newId] = [
      Bun.randomUUIDv7(),
      Bun.randomUUIDv7(),
      Bun.randomUUIDv7(),
    ];
    const account = { userId: owner.userId, organizationId: ids.orgB };
    for (const desktopId of [busyId, idleId]) {
      await insertRunner({
        ...account,
        desktopId,
        deviceJkt: credentials.b.deviceJkt,
        keyId: credentials.b.keyId,
        connection: "connected",
      });
    }
    const open = async () =>
      await openDesktop(
        capped,
        newId,
        await upgradeRequest(capped, newId, credentials.b),
      );
    const refused = await open();
    refused.send(helloFrame());
    expect(await refused.closed).toEqual({
      code: DESKTOP_RUNNER_CLOSE.tooManyRunners.code,
      reason: DESKTOP_RUNNER_CLOSE.tooManyRunners.reason,
    });
    // A connected installation is never evicted; a disconnected idle one is.
    await db
      .update(desktopRunners)
      .set({ connection: "disconnected" })
      .where(eq(desktopRunners.desktopId, idleId));
    const admitted = await open();
    await admitted.hello();
    const rows = await runnerRows(account.userId, account.organizationId);
    expect(rows.map(({ desktopId }) => desktopId).toSorted()).toEqual(
      [busyId, newId].toSorted(),
    );
    await admitted.close();
  });
  test("a relink while the earlier key's socket composes a page sends nothing of it", async () => {
    const relinked = await createRlsDesktopCredentials(db, ids);
    const desktopId = Bun.randomUUIDv7();
    const before = await openDesktop(second, desktopId);
    await before.hello();
    const reached = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    mintGate.held = {
      reached,
      release: release.promise.then(() => undefined),
    };
    const runId = await assignRun(desktopId);
    // The socket read the run's start and is minting its token.
    await reached.promise;
    const after = await openDesktop(
      first,
      desktopId,
      await upgradeRequest(first, desktopId, relinked.a),
    );
    await after.hello();
    release.resolve(undefined);
    expect(await before.closed).toEqual({
      code: DESKTOP_RUNNER_CLOSE.superseded.code,
      reason: DESKTOP_RUNNER_CLOSE.superseded.reason,
    });
    expect(before.received.some(ofRun(runId))).toBe(false);
    expect(await runState(runId)).toMatchObject({
      state: "lost",
      lostReason: "not_reached",
      deliveredAt: null,
    });
    await after.close();
  });

  test("a run the earlier key accepted after the relink stays ended", async () => {
    const relinked = await createRlsDesktopCredentials(db, ids);
    const desktopId = Bun.randomUUIDv7();
    const before = await openDesktop(second, desktopId);
    await before.hello();
    const runId = await assignRun(desktopId);
    await before.receive("run.start", ofRun(runId));
    const after = await openDesktop(
      first,
      desktopId,
      await upgradeRequest(first, desktopId, relinked.a),
    );
    await after.hello();
    // Written to the old socket, so the member is told to send it again.
    expect(await runState(runId)).toMatchObject({
      state: "lost",
      lostReason: "computer_relinked",
    });
    // The old socket's acceptance arrives late: refused, the run stays ended.
    before.send({ type: "run.accepted", runId });
    await before.closed;
    expect((await runState(runId))?.state).toBe("lost");
    await after.close();
  });

  test("a relink at the installation cap is admitted: the key it replaces holds no place", async () => {
    const relinked = await createRlsDesktopCredentials(db, ids);
    const account = { userId: owner.userId, organizationId: ids.orgB };
    const desktopId = Bun.randomUUIDv7();
    // The key it replaces takes the account's one place.
    const capped = await startInstance("api-relink-cap", sharedDoorbell, {
      limits: { maxRunnersPerAccount: 1 },
    });
    const before = await openDesktop(
      capped,
      desktopId,
      await upgradeRequest(capped, desktopId, credentials.b),
    );
    await before.hello();

    const after = await openDesktop(
      capped,
      desktopId,
      await upgradeRequest(capped, desktopId, relinked.b),
    );
    await after.hello();
    expect(
      (await runnerRows(account.userId, account.organizationId)).filter(
        (row) => row.desktopId === desktopId,
      ),
    ).toEqual(
      expect.arrayContaining([
        {
          desktopId,
          deviceJkt: relinked.b.deviceJkt,
          connection: "connected",
        },
      ]),
    );
    await after.close();
    await before.close();
  });
});

describe("credential revocation", () => {
  test("revoking the device key closes its socket at the next heartbeat and routes nothing more to it", async () => {
    const fresh = await createRlsDesktopCredentials(db, ids);
    // Heartbeats on a short interval; the socket's close is the signal awaited.
    const beating = await startInstance("api-heartbeat", sharedDoorbell, {
      timing: { pingIntervalMs: 50 },
    });
    const desktopId = Bun.randomUUIDv7();
    const desktop = await openDesktop(
      beating,
      desktopId,
      await upgradeRequest(beating, desktopId, fresh.a),
    );
    await desktop.hello();
    await revokeDesktopRegistryCredential({
      keyId: fresh.a.keyId,
      organizationId: ids.orgA,
      userId: ids.userA1,
      recordAuditEvent: async () => await Promise.resolve(),
      // SAFETY: PGlite and Bun SQL expose the same Drizzle transaction API.
      db: asTestRaw<
        NonNullable<Parameters<typeof revokeDesktopRegistryCredential>[0]["db"]>
      >(db),
    });
    // Routing skips the revoked key's runner from the revocation on.
    expect((await control.startRun(startInput(desktopId))).unwrap()).toEqual({
      type: "no_computer",
    });
    expect(await desktop.closed).toEqual({
      code: DESKTOP_RUNNER_CLOSE.credentialRevoked.code,
      reason: DESKTOP_RUNNER_CLOSE.credentialRevoked.reason,
    });
    // Nothing reached the socket after its welcome: no run, no token.
    expect(desktop.received.map(({ type }) => type)).toEqual(["welcome"]);
  });

  test("revoking one credential leaves the runner another credential opened on the same device key connected", async () => {
    const fresh = await createRlsDesktopCredentials(db, ids);
    const sibling = await fresh.mint(ids.orgA, fresh.a.device);
    expect(sibling.deviceJkt).toBe(fresh.a.deviceJkt);
    const beating = await startInstance(
      "api-heartbeat-sibling",
      sharedDoorbell,
      {
        timing: { pingIntervalMs: 50 },
      },
    );
    const [revokedId, keptId] = [Bun.randomUUIDv7(), Bun.randomUUIDv7()];
    const revokedDesktop = await openDesktop(
      beating,
      revokedId,
      await upgradeRequest(beating, revokedId, fresh.a),
    );
    await revokedDesktop.hello();
    const keptDesktop = await openDesktop(
      beating,
      keptId,
      await upgradeRequest(beating, keptId, sibling),
    );
    await keptDesktop.hello();
    await revokeDesktopRegistryCredential({
      keyId: fresh.a.keyId,
      organizationId: ids.orgA,
      userId: ids.userA1,
      recordAuditEvent: async () => await Promise.resolve(),
      // SAFETY: PGlite and Bun SQL expose the same Drizzle transaction API.
      db: asTestRaw<
        NonNullable<Parameters<typeof revokeDesktopRegistryCredential>[0]["db"]>
      >(db),
    });
    expect(await revokedDesktop.closed).toEqual({
      code: DESKTOP_RUNNER_CLOSE.credentialRevoked.code,
      reason: DESKTOP_RUNNER_CLOSE.credentialRevoked.reason,
    });
    // Only the revoked credential's runner was released; the other
    // credential's runner is still connected and still routed to.
    const connections = new Map(
      (await runnerRows(owner.userId, owner.organizationId)).map(
        ({ desktopId, connection }) => [desktopId, connection],
      ),
    );
    expect([connections.get(revokedId), connections.get(keptId)]).toEqual([
      "disconnected",
      "connected",
    ]);
    const runId = await assignRun(keptId);
    await keptDesktop.receive("run.start", ofRun(runId));
    expect((await control.startRun(startInput(revokedId))).unwrap()).toEqual({
      type: "no_computer",
    });
    await keptDesktop.close();
  });
});

describe("runner feature", () => {
  test("an account without the runner feature is refused before the upgrade and keeps no runner", async () => {
    const desktopId = Bun.randomUUIDv7();
    const openBefore = first.gateway.openSessions();
    await leaveRunnerFeature();
    try {
      const refused = await first.gateway.upgrade(
        await upgradeRequest(first, desktopId),
        first.server,
      );
      expect(refused?.status).toBe(403);
      expect(await refused?.json()).toMatchObject({
        code: DESKTOP_RUNNER_CLOSE.featureDisabled.reason,
      });
    } finally {
      await enrolRunnerFeature();
    }
    expect(first.gateway.openSessions()).toBe(openBefore);
    expect(
      (await runnerRows(owner.userId, owner.organizationId)).filter(
        (row) => row.desktopId === desktopId,
      ),
    ).toEqual([]);
    // With the feature on, the same installation is welcomed.
    const desktop = await openDesktop(first, desktopId);
    await desktop.hello();
    expect(desktop.received.map(({ type }) => type)).toEqual(["welcome"]);
    await desktop.close();
  });

  test("turning the runner feature off closes an open socket at the next heartbeat", async () => {
    // Heartbeats on a short interval; the socket's close is the signal awaited.
    const beating = await startInstance(
      "api-feature-heartbeat",
      sharedDoorbell,
      {
        timing: { pingIntervalMs: 50 },
      },
    );
    const desktop = await openDesktop(beating, Bun.randomUUIDv7());
    await desktop.hello();
    await leaveRunnerFeature();
    try {
      expect(await desktop.closed).toEqual({
        code: DESKTOP_RUNNER_CLOSE.featureDisabled.code,
        reason: DESKTOP_RUNNER_CLOSE.featureDisabled.reason,
      });
    } finally {
      await enrolRunnerFeature();
    }
  });
});

describe("runs whose access ended", () => {
  /**
   * A member of their own, with agents on their computers turned on: ending
   * their access touches no run of another test.
   */
  const newMember = async () => {
    const userId = mintAuthProviderId<"user">();
    const account = { userId, organizationId: ids.orgA };
    await db.insert(user).values({
      id: userId,
      name: "Runner member",
      email: `${userId}@example.test`,
      emailVerified: true,
    });
    await db.insert(member).values({
      ...account,
      id: mintAuthProviderIdValue(),
      role: "member",
      createdAt: now(),
    });
    await turnOn(account);
    const linked = await createRlsDesktopCredentials(db, {
      ...ids,
      userA1: userId,
    });
    return {
      account,
      credential: linked.a,
      linkAnother: async () => await linked.mint(ids.orgA),
    };
  };
  type Account = typeof owner;

  const turnOn = async (account: Account) => {
    await db
      .insert(featureEnrolments)
      .values({ ...account, featureId: DESKTOP_RUNNER_FEATURE_ID });
  };
  const turnOff = async ({ organizationId, userId }: Account) => {
    await db
      .delete(featureEnrolments)
      .where(
        and(
          eq(featureEnrolments.userId, userId),
          eq(featureEnrolments.organizationId, organizationId),
          eq(featureEnrolments.featureId, DESKTOP_RUNNER_FEATURE_ID),
        ),
      );
  };
  const leaveOrganization = async ({ organizationId, userId }: Account) => {
    await db
      .delete(member)
      .where(
        and(
          eq(member.userId, userId),
          eq(member.organizationId, organizationId),
        ),
      );
  };
  const unlink = async (account: Account, keyId: string) => {
    await revokeDesktopRegistryCredential({
      ...account,
      keyId,
      recordAuditEvent: async () => await Promise.resolve(),
      // SAFETY: PGlite and Bun SQL expose the same Drizzle transaction API.
      db: asTestRaw<
        NonNullable<Parameters<typeof revokeDesktopRegistryCredential>[0]["db"]>
      >(db),
    });
  };

  /** A computer the member linked with `credential`, its agent at work. */
  const computerAtWork = async (account: Account, credential: Signer) => {
    const desktopId = Bun.randomUUIDv7();
    const desktop = await openDesktop(
      first,
      desktopId,
      await upgradeRequest(first, desktopId, credential),
    );
    await desktop.hello();
    const runId = await assignRun(desktopId, account);
    await desktop.receive("run.start", ofRun(runId));
    desktop.send({ type: "run.accepted", runId });
    desktop.send(textEvent(runId, 1, "Working"));
    await desktop.receive("ack", ofRun(runId));
    return { desktop, desktopId, runId };
  };

  test.each([
    ["turned_off_by_member", turnOff, DESKTOP_RUNNER_CLOSE.featureDisabled],
    ["access_removed", leaveOrganization, DESKTOP_RUNNER_CLOSE.featureDisabled],
    ["computer_unlinked", unlink, DESKTOP_RUNNER_CLOSE.credentialRevoked],
  ] as const)(
    "a sweep ends every open run as %s, on a computer that is away too, and cancels it on the connected one",
    async (lostReason, endAccess, { code, reason }) => {
      const { account, credential } = await newMember();
      const away = await computerAtWork(account, credential);
      await away.desktop.close();
      clock.now += TIMING.leaseMs + 1;
      await first.gateway.sweep();
      expect((await runState(away.runId, account))?.state).toBe(
        "waiting_for_computer",
      );
      const connected = await computerAtWork(account, credential);

      await endAccess(account, credential.keyId);
      await first.gateway.sweep();
      for (const { runId } of [away, connected]) {
        expect(await runState(runId, account)).toMatchObject({
          state: "lost",
          lostReason,
        });
      }
      // An app from before it followed the account itself works on until it
      // is told, so the cancel comes before the close.
      await connected.desktop.receive("run.cancel", ofRun(connected.runId));
      expect(await connected.desktop.closed).toEqual({ code, reason });
    },
  );

  test("a sweep keeps the runs of a computer whose own credential is live", async () => {
    const { account, credential, linkAnother } = await newMember();
    const kept = await computerAtWork(account, await linkAnother());
    const unlinked = await computerAtWork(account, credential);
    await unlink(account, credential.keyId);
    await first.gateway.sweep();
    expect(await runState(unlinked.runId, account)).toMatchObject({
      state: "lost",
      lostReason: "computer_unlinked",
    });
    expect(await runState(kept.runId, account)).toMatchObject({
      state: "running",
      lostReason: null,
    });
    await kept.desktop.close();
  });

  test("a sweep ends open runs once the credential's inactivity window ends", async () => {
    const { account, credential } = await newMember();
    const { desktop, runId } = await computerAtWork(account, credential);
    const before = clock.now;
    try {
      // Past the credential's inactivity window, without revoking it.
      clock.now += 365 * DAY_MS;
      await first.gateway.sweep();
      expect(await runState(runId, account)).toMatchObject({
        state: "lost",
        lostReason: "computer_unlinked",
      });
      await desktop.receive("run.cancel", ofRun(runId));
      expect(await desktop.closed).toEqual({
        code: DESKTOP_RUNNER_CLOSE.credentialRevoked.code,
        reason: DESKTOP_RUNNER_CLOSE.credentialRevoked.reason,
      });
    } finally {
      clock.now = before;
    }
  });

  test("a computer let go while agents were off connects again once they are back on, and is not told that another socket took over", async () => {
    const { account, credential } = await newMember();
    const { desktop, desktopId, runId } = await computerAtWork(
      account,
      credential,
    );
    // The ring is late, so the socket learns of the change only afterwards.
    const holders: RunHolder[] = [];
    await turnOff(account);
    await endRunsWithoutAccess({
      db: gatewayDb,
      doorbell: {
        ...createLocalDoorbell(),
        ring: (holder) => {
          holders.push(holder);
        },
      },
      runBell: undefined,
      owner: account,
      now: now(),
    });
    expect((await runState(runId, account))?.lostReason).toBe(
      "turned_off_by_member",
    );
    await turnOn(account);
    for (const holder of holders) {
      sharedDoorbell.ring(holder);
    }
    await desktop.receive("reconnect");
    expect((await desktop.closed).code).toBe(
      DESKTOP_RUNNER_CLOSE.goingAway.code,
    );
    const back = await openDesktop(
      first,
      desktopId,
      await upgradeRequest(first, desktopId, credential),
    );
    back.send(helloFrame([{ runId, lastSeq: 1 }]));
    // The run that ended is not taken up again.
    expect((await back.receive("welcome")).resume).toEqual([]);
    await back.close();
  });

  test("ending access and run.finished from the app store one outcome in either order", async () => {
    // App ends first: run.finished(cancelled) arrives before the server ends access.
    const appFirst = await newMember();
    const firstComputer = await computerAtWork(
      appFirst.account,
      appFirst.credential,
    );
    firstComputer.desktop.send({
      type: "run.finished",
      runId: firstComputer.runId,
      seq: 2,
      outcome: "cancelled",
      harnessSessionId: null,
    });
    await firstComputer.desktop.receive("ack", ofRun(firstComputer.runId));
    await turnOff(appFirst.account);
    await first.gateway.sweep();
    expect(await runState(firstComputer.runId, appFirst.account)).toMatchObject(
      {
        state: "finished",
        outcome: "cancelled",
        lostReason: null,
      },
    );
    await firstComputer.desktop.close();

    // Server ends first: endRunsWithoutAccess marks lost, and an in-flight
    // run.finished(cancelled) before the socket closes does not overwrite it.
    const serverFirst = await newMember();
    const secondComputer = await computerAtWork(
      serverFirst.account,
      serverFirst.credential,
    );
    await turnOff(serverFirst.account);
    await endRunsWithoutAccess({
      db: gatewayDb,
      doorbell: {
        ...createLocalDoorbell(),
        ring: () => {},
      },
      runBell: undefined,
      owner: serverFirst.account,
      now: now(),
    });
    secondComputer.desktop.send({
      type: "run.finished",
      runId: secondComputer.runId,
      seq: 2,
      outcome: "cancelled",
      harnessSessionId: null,
    });
    await secondComputer.desktop.closed;
    expect(
      await runState(secondComputer.runId, serverFirst.account),
    ).toMatchObject({
      state: "lost",
      outcome: null,
      lostReason: "turned_off_by_member",
    });
  });

  describe("a matter the member no longer reaches", () => {
    /** A matter only `members` and one other member of the organization reach. */
    const newMatter = async (
      members: readonly Account[],
      visibility: MatterVisibility = "assigned_only",
    ) => {
      const id = createSafeId<"workspace">();
      await db.transaction(async (tx) => {
        await tx.insert(workspaces).values({
          id,
          organizationId: ids.orgA,
          clientId: ids.contactA,
          name: "Warehouse lease renewal",
          reference: `RUN-${id}`,
          visibility,
        });
        await tx.insert(workspaceMembers).values(
          [ids.userAdmin, ...members.map(({ userId }) => userId)].map(
            (userId) => ({
              workspaceId: id,
              userId,
            }),
          ),
        );
      });
      return id;
    };
    type Matter = Awaited<ReturnType<typeof newMatter>>;

    const leaveMatter = async ({ userId }: Account, matter: Matter) => {
      await db
        .delete(workspaceMembers)
        .where(
          and(
            eq(workspaceMembers.workspaceId, matter),
            eq(workspaceMembers.userId, userId),
          ),
        );
    };

    const LEASE_TEXT = "The tenant renews the warehouse lease until 2031.";

    type AssignOptions = {
      desktopId: string;
      account: Account;
      matters: readonly Matter[];
      by?: DesktopRunnerControl;
    };

    /** A run handed its matters' text and a file of the first one. */
    const assignOn = async ({
      desktopId,
      account,
      matters,
      by = control,
    }: AssignOptions) => {
      const outcome = (
        await by.startRun({
          ...startInput(desktopId),
          owner: account,
          instructions: LEASE_TEXT,
          workspaceIds: matters,
          attachments: matters.slice(0, 1).map((matter) => {
            const fileId = Bun.randomUUIDv7();
            return {
              path: `attachments/${fileId}/lease.docx`,
              fileId,
              fileName: "lease.docx",
              s3Key: `${ids.orgA}/${matter}/${fileId}.docx`,
            };
          }),
        })
      ).unwrap();
      return outcome.type === "assigned"
        ? outcome.runId
        : panic(`the run was not assigned: ${outcome.type}`);
    };

    const connect = async (
      credential: Signer,
      desktopId = Bun.randomUUIDv7(),
      instance = first,
    ) => ({
      desktopId,
      desktop: await openDesktop(
        instance,
        desktopId,
        await upgradeRequest(instance, desktopId, credential),
      ),
    });

    const ended = async (runId: string, account: Account) =>
      await waitFor(
        async () => {
          const run = await runState(runId, account);
          return run?.state === "lost" ? run : undefined;
        },
        { description: "the run to end" },
      );

    const startsOf = (desktop: FakeDesktop, runId: string) =>
      desktop.received.filter(
        (message) => message.type === "run.start" && message.runId === runId,
      );

    /** A control whose assignments ring no socket. */
    const silentControl = () =>
      createDesktopRunnerControl({
        db: gatewayDb,
        doorbell: { ...createLocalDoorbell(), ring: () => undefined },
        now,
        timing: TIMING,
      });

    const ringComputer = async (desktopId: string) => {
      const [holder] = await db
        .select({
          sessionId: desktopRunners.sessionId,
          instanceId: desktopRunners.instanceId,
        })
        .from(desktopRunners)
        .where(eq(desktopRunners.desktopId, desktopId));
      sharedDoorbell.ring(holder ?? panic("the computer has no runner"));
    };

    test("a run assigned before the loss is not sent, and one on a matter still reached is", async () => {
      const { account, credential } = await newMember();
      const lost = await newMatter([account]);
      const kept = await newMatter([account]);
      const { desktop, desktopId } = await connect(credential);
      await desktop.hello();
      const by = silentControl();
      const withheld = await assignOn({
        desktopId,
        account,
        matters: [lost],
        by,
      });
      const sent = await assignOn({ desktopId, account, matters: [kept], by });
      await leaveMatter(account, lost);
      await ringComputer(desktopId);

      expect(
        chatStartOf(await desktop.receive("run.start", ofRun(sent)))
          .instructions,
      ).toBe(LEASE_TEXT);
      expect(await ended(withheld, account)).toMatchObject({
        lostReason: "access_removed",
        deliveredAt: null,
      });
      expect(startsOf(desktop, withheld)).toEqual([]);
      expect(mintedKinds.get(withheld)).toBeUndefined();
    });

    test("a matter lost while the start is composed keeps the start from going out", async () => {
      const { account, credential } = await newMember();
      const matter = await newMatter([account]);
      const { desktop, desktopId } = await connect(credential);
      await desktop.hello();
      const reached = Promise.withResolvers<undefined>();
      const release = Promise.withResolvers<undefined>();
      mintGate.held = {
        reached,
        release: release.promise.then(() => undefined),
      };
      const runId = await assignOn({ desktopId, account, matters: [matter] });
      // The member reached the matter when the token was asked for.
      await reached.promise;
      await leaveMatter(account, matter);
      release.resolve(undefined);

      expect(await ended(runId, account)).toMatchObject({
        lostReason: "access_removed",
        deliveredAt: null,
      });
      expect(startsOf(desktop, runId)).toEqual([]);
    });

    test("a start sent before the loss is not sent again after a reconnect", async () => {
      const { account, credential } = await newMember();
      const matter = await newMatter([account]);
      const { desktop, desktopId } = await connect(credential);
      await desktop.hello();
      const runId = await assignOn({ desktopId, account, matters: [matter] });
      await desktop.receive("run.start", ofRun(runId));
      await desktop.close();
      await leaveMatter(account, matter);

      const { desktop: back } = await connect(credential, desktopId);
      await back.hello();
      expect(await ended(runId, account)).toMatchObject({
        lostReason: "access_removed",
      });
      expect(startsOf(back, runId)).toEqual([]);
    });

    test("a run its computer still holds gets no token after the loss and is cancelled", async () => {
      const { account, credential } = await newMember();
      const matter = await newMatter([account]);
      const { desktop, desktopId } = await connect(credential);
      await desktop.hello();
      const runId = await assignOn({ desktopId, account, matters: [matter] });
      await desktop.receive("run.start", ofRun(runId));
      desktop.send({ type: "run.accepted", runId });
      desktop.send(textEvent(runId, 1, "Working"));
      await desktop.receive("ack", ofRun(runId));
      await desktop.close();
      await leaveMatter(account, matter);

      const { desktop: back } = await connect(credential, desktopId);
      await back.hello([{ runId, lastSeq: 1 }]);
      await back.receive("run.cancel", ofRun(runId));
      expect(back.received.some(({ type }) => type === "run.token")).toBe(
        false,
      );
      expect(await runState(runId, account)).toMatchObject({
        state: "lost",
        lostReason: "access_removed",
      });
    });

    test("a token about to expire is not refreshed after the loss, and the run is cancelled", async () => {
      const beating = await startInstance("api-matter-tokens", sharedDoorbell, {
        // Every heartbeat finds the token close to its end.
        timing: { pingIntervalMs: 50, tokenRefreshMarginMs: DAY_MS },
      });
      const { account, credential } = await newMember();
      const matter = await newMatter([account]);
      const { desktop, desktopId } = await connect(
        credential,
        Bun.randomUUIDv7(),
        beating,
      );
      await desktop.hello();
      const runId = await assignOn({ desktopId, account, matters: [matter] });
      await desktop.receive("run.start", ofRun(runId));
      desktop.send({ type: "run.accepted", runId });
      await desktop.receive("run.token", ofRun(runId));
      await leaveMatter(account, matter);
      await desktop.receive("run.cancel", ofRun(runId));
      expect(await runState(runId, account)).toMatchObject({
        state: "lost",
        lostReason: "access_removed",
      });
    });

    test("a sweep ends each open run that holds the matter and no other", async () => {
      const { account, credential } = await newMember();
      const colleague = await newMember();
      const lost = await newMatter([account, colleague.account]);
      const kept = await newMatter([account]);
      const { desktop, desktopId } = await connect(credential);
      await desktop.hello();
      const other = await connect(colleague.credential);
      await other.desktop.hello();
      const start = async (matters: readonly Matter[]) => {
        const runId = await assignOn({ desktopId, account, matters });
        await desktop.receive("run.start", ofRun(runId));
        return runId;
      };
      const onLost = await start([lost]);
      const onBoth = await start([kept, lost]);
      const onKept = await start([kept]);
      const onNone = await start([]);
      const ofColleague = await assignOn({
        desktopId: other.desktopId,
        account: colleague.account,
        matters: [lost],
      });
      await other.desktop.receive("run.start", ofRun(ofColleague));

      // Nothing asked for the runs to end: the sweep finds them itself.
      await leaveMatter(account, lost);
      await first.gateway.sweep();
      for (const runId of [onLost, onBoth]) {
        expect(await runState(runId, account)).toMatchObject({
          state: "lost",
          lostReason: "access_removed",
        });
        await desktop.receive("run.cancel", ofRun(runId));
      }
      // The socket stays, and so does the work on it.
      desktop.send({ type: "run.accepted", runId: onKept });
      desktop.send(textEvent(onKept, 1, "Working"));
      await desktop.receive("ack", ofRun(onKept));
      expect((await runState(onNone, account))?.state).toBe("assigned");
      expect((await runState(ofColleague, colleague.account))?.state).toBe(
        "assigned",
      );
    });

    const setVisibility = async (
      matter: Matter,
      visibility: MatterVisibility,
    ) => {
      await db
        .update(workspaces)
        .set({ visibility })
        .where(eq(workspaces.id, matter));
    };
    const setRole = async (
      { userId, organizationId }: Account,
      role: "admin" | "member",
    ) => {
      await db
        .update(member)
        .set({ role })
        .where(
          and(
            eq(member.userId, userId),
            eq(member.organizationId, organizationId),
          ),
        );
    };

    test.each([
      {
        change: "the member leaves the matter",
        matterOf: async (account: Account) => await newMatter([account]),
        take: leaveMatter,
      },
      {
        change: "the matter is narrowed to its assigned members",
        matterOf: async () => await newMatter([], "all_members"),
        take: async (_account: Account, matter: Matter) =>
          await setVisibility(matter, "assigned_only"),
      },
      {
        change: "the member's role no longer reaches the matter",
        matterOf: async (account: Account) => {
          await setRole(account, "admin");
          return await newMatter([], "admins_and_assigned");
        },
        take: async (account: Account) => await setRole(account, "member"),
      },
      {
        change: "the matter is being deleted",
        matterOf: async (account: Account) => await newMatter([account]),
        take: async (_account: Account, matter: Matter) => {
          await db
            .update(workspaces)
            .set({ status: "deleting" })
            .where(eq(workspaces.id, matter));
        },
      },
    ])(
      "$change: its organization's change finds the run and ends it",
      async ({ matterOf, take }) => {
        const { account, credential } = await newMember();
        const matter = await matterOf(account);
        const { desktop, desktopId } = await connect(credential);
        await desktop.hello();
        const runId = await assignOn({ desktopId, account, matters: [matter] });
        await desktop.receive("run.start", ofRun(runId));
        const affected = async (organizationId: Account["organizationId"]) =>
          (
            await readOwnersWithoutMatters(gatewayDb, { organizationId })
          ).filter(({ userId }) => userId === account.userId);
        expect(await affected(ids.orgA)).toEqual([]);

        await take(account, matter);
        expect(await affected(ids.orgA)).toEqual([account]);
        expect(await affected(ids.orgB)).toEqual([]);
        await endRunsWithoutAccess({
          db: gatewayDb,
          doorbell: sharedDoorbell,
          runBell: undefined,
          owner: account,
          now: now(),
        });
        expect(await runState(runId, account)).toMatchObject({
          state: "lost",
          lostReason: "access_removed",
        });
        await desktop.receive("run.cancel", ofRun(runId));
      },
    );

    test("an archived matter keeps its runs, as it stays readable", async () => {
      const { account, credential } = await newMember();
      const matter = await newMatter([account]);
      const { desktop, desktopId } = await connect(credential);
      await desktop.hello();
      const runId = await assignOn({ desktopId, account, matters: [matter] });
      await desktop.receive("run.start", ofRun(runId));
      await db
        .update(workspaces)
        .set({ status: "archived" })
        .where(eq(workspaces.id, matter));
      await first.gateway.sweep();
      expect((await runState(runId, account))?.state).toBe("assigned");
    });

    test("a run holds its chat's own matter and those its history draws on, whatever the chat is pinned to", async () => {
      const { account, credential } = await newMember();
      const pinned = await newMatter([account]);
      const { desktop, desktopId } = await connect(credential);
      await desktop.hello();
      const inThread = async (
        thread: Pick<
          typeof chatThreads.$inferInsert,
          "workspaceId" | "dataWorkspaceIds"
        >,
      ) => {
        const chatThreadId = createSafeId<"chatThread">();
        await db.insert(chatThreads).values({
          id: chatThreadId,
          ...account,
          title: "Renewal terms",
          ...thread,
        });
        const runId = await assignOn({ desktopId, account, matters: [pinned] });
        await desktop.receive("run.start", ofRun(runId));
        await db
          .update(desktopRunnerRuns)
          .set({ chatThreadId })
          .where(eq(desktopRunnerRuns.runId, runId));
        return runId;
      };
      const home = await newMatter([account]);
      const quoted = await newMatter([account]);
      const atHome = await inThread({
        workspaceId: home,
        dataWorkspaceIds: [home],
      });
      const quoting = await inThread({
        workspaceId: null,
        dataWorkspaceIds: [quoted],
      });
      const plain = await inThread({ workspaceId: null, dataWorkspaceIds: [] });
      const end = async () => {
        await endRunsWithoutAccess({
          db: gatewayDb,
          doorbell: sharedDoorbell,
          runBell: undefined,
          owner: account,
          now: now(),
        });
      };
      await leaveMatter(account, home);
      await end();
      expect((await runState(atHome, account))?.state).toBe("lost");
      expect((await runState(quoting, account))?.state).toBe("assigned");
      await leaveMatter(account, quoted);
      await end();
      expect((await runState(quoting, account))?.state).toBe("lost");
      expect((await runState(plain, account))?.state).toBe("assigned");
    });

    test("a completion holds no matter and goes on", async () => {
      const { account, credential } = await newMember();
      const matter = await newMatter([account]);
      const { desktop, desktopId } = await connect(credential);
      await desktop.hello([], undefined, ["completion"]);
      const started = (
        await control.startCompletionRun({
          owner: account,
          desktopId,
          harness: "codex",
          harnessVersion: HARNESS_VERSION,
          model: MODEL,
          reasoningEffort: null,
          instructions: "Suggest a title.",
          messages: [{ role: "user", content: LEASE_TEXT }],
        })
      ).unwrap();
      const runId =
        started.type === "assigned"
          ? started.runId
          : panic(`the completion was not assigned: ${started.type}`);
      await desktop.receive("run.start", ofRun(runId));
      await leaveMatter(account, matter);
      await first.gateway.sweep();
      expect((await runState(runId, account))?.state).toBe("assigned");
    });

    test("a matter-scoped completion gets no MCP token on reconnect and ends when its matter is lost", async () => {
      const { account, credential } = await newMember();
      const matter = await newMatter([account]);
      const { desktop, desktopId } = await connect(credential);
      await desktop.hello([], undefined, ["completion"]);
      const started = (
        await control.startCompletionRun({
          owner: account,
          desktopId,
          harness: "codex",
          harnessVersion: HARNESS_VERSION,
          model: MODEL,
          reasoningEffort: null,
          instructions: "Summarize the matter.",
          messages: [{ role: "user", content: LEASE_TEXT }],
          workspaceIds: [matter],
        })
      ).unwrap();
      const runId =
        started.type === "assigned"
          ? started.runId
          : panic(`the completion was not assigned: ${started.type}`);
      await desktop.receive("run.start", ofRun(runId));
      desktop.send({ type: "run.accepted", runId });
      await waitFor(
        async () => (await runState(runId, account))?.state === "running",
        { description: "completion run reaches running" },
      );

      await desktop.close();
      const { desktop: reconnected } = await connect(credential, desktopId);
      await reconnected.hello([{ runId, lastSeq: 0 }], undefined, [
        "completion",
      ]);
      expect(mintedKinds.get(runId)).toBeUndefined();
      expect(
        reconnected.received.some(
          (message) => message.type === "run.token" && message.runId === runId,
        ),
      ).toBe(false);

      await leaveMatter(account, matter);
      await first.gateway.sweep();
      expect(await runState(runId, account)).toMatchObject({
        state: "lost",
        lostReason: "access_removed",
      });
    });
  });
});

/** Fake timers that remember which handles are still scheduled. */
const recordingTimers = () => {
  const pending = new Set<Timer>();
  let nextId = 1;
  const allocate = (): Timer => {
    const timer = asTestRaw<Timer>(nextId);
    nextId += 1;
    pending.add(timer);
    return timer;
  };
  const timers: RunnerTimers = {
    setTimeout: () => allocate(),
    clearTimeout: (timer) => {
      pending.delete(timer);
    },
    setInterval: () => allocate(),
    clearInterval: (timer) => {
      pending.delete(timer);
    },
  };
  return { timers, pending };
};

describe("socket lifecycle", () => {
  test("a socket that closes while its hello is stored schedules nothing and mints nothing", async () => {
    const { timers, pending } = recordingTimers();
    const recorded = await startInstance("api-timers", sharedDoorbell, {
      timers,
    });
    const desktopId = Bun.randomUUIDv7();
    const desktop = await openDesktop(recorded, desktopId);
    const held: HeldCommit = {
      reached: Promise.withResolvers<undefined>(),
      release: Promise.withResolvers<undefined>(),
    };
    commitGate.next = held;
    desktop.send(helloFrame());
    await held.reached.promise;
    await desktop.close();
    const released = Promise.withResolvers<undefined>();
    directUpdates.next = released;
    held.release.resolve(undefined);
    // The release runs after the hello step, so the step has finished here.
    await released.promise;
    expect(pending.size).toBe(0);
    expect(desktop.received).toEqual([]);
    expect(recorded.gateway.openSessions()).toBe(0);
  });
});

describe("runs the API ends", () => {
  test("a run whose computer never returns ends as lost, and listing it again does not revive it", async () => {
    const { desktopId, runId, desktop } = await acceptedRun(first);
    desktop.send(textEvent(runId, 1, "Working"));
    await desktop.receive("ack");
    await desktop.close();
    clock.now += TIMING.leaseMs + 1;
    await first.gateway.sweep();
    expect((await runState(runId))?.state).toBe("waiting_for_computer");
    clock.now += DESKTOP_RUNNER_LIMITS.abandonedRunMs + 1;
    await first.gateway.sweep();
    expect((await runState(runId))?.state).toBe("lost");

    const back = await openDesktop(first, desktopId);
    back.send(helloFrame([{ runId, lastSeq: 1 }]));
    expect((await back.receive("welcome")).resume).toEqual([]);
    expect((await runState(runId))?.state).toBe("lost");
    expect(back.received.map(({ type }) => type)).toEqual(["welcome"]);
    await back.close();
  });

  test("a run never written to a socket ends as lost once the unaccepted window passes", async () => {
    // A runner the API still counts as connected whose socket is on no task:
    // nothing ever writes the run to it.
    const desktopId = Bun.randomUUIDv7();
    await insertReadyRunner(desktopId);
    const runId = await assignRun(desktopId);
    clock.now += DESKTOP_RUNNER_LIMITS.unacceptedRunMs - 1;
    await first.gateway.sweep();
    // Its lease lapsed without a heartbeat, but it is still open.
    expect((await runState(runId))?.state).toBe("waiting_for_computer");
    clock.now += 1;
    await first.gateway.sweep();
    expect(await runState(runId)).toMatchObject({
      state: "lost",
      deliveredAt: null,
      acceptedAt: null,
    });
  });

  test("a run written to its socket survives a drop before its acceptance and completes once the computer is back", async () => {
    const desktopId = Bun.randomUUIDv7();
    const desktop = await openDesktop(first, desktopId);
    await desktop.hello();
    const runId = await assignRun(desktopId);
    // The desktop starts the run, and the connection drops before its
    // acceptance reaches the API.
    await desktop.receive("run.start", ofRun(runId));
    await desktop.close();
    clock.now += DESKTOP_RUNNER_LIMITS.unacceptedRunMs + TIMING.leaseMs + 1;
    await first.gateway.sweep();
    expect(await runState(runId)).toMatchObject({
      state: "waiting_for_computer",
      acceptedAt: null,
    });

    const back = await openDesktop(first, desktopId);
    await back.hello([{ runId, lastSeq: 0 }]);
    expect((await runState(runId))?.state).toBe("running");
    back.send({
      type: "run.finished",
      runId,
      seq: 1,
      outcome: "completed",
      harnessSessionId: null,
    });
    await back.receive("ack", ofRun(runId));
    expect(await runState(runId)).toMatchObject({
      state: "finished",
      outcome: "completed",
    });
    await back.close();
  });

  test("an accepted run whose computer is away waits the abandon window, not the unaccepted one", async () => {
    const { runId, desktop } = await acceptedRun(first);
    desktop.send(textEvent(runId, 1, "Working"));
    await desktop.receive("ack");
    await desktop.close();
    clock.now += DESKTOP_RUNNER_LIMITS.unacceptedRunMs + TIMING.leaseMs + 1;
    await first.gateway.sweep();
    expect((await runState(runId))?.state).toBe("waiting_for_computer");
    clock.now += DESKTOP_RUNNER_LIMITS.abandonedRunMs + 1;
    await first.gateway.sweep();
    expect((await runState(runId))?.state).toBe("lost");
  });

  test("a heartbeat refreshes tokens only for runs that are still running", async () => {
    const beating = await startInstance("api-tokens", sharedDoorbell, {
      timing: { pingIntervalMs: 50 },
    });
    const desktopId = Bun.randomUUIDv7();
    const desktop = await openDesktop(beating, desktopId);
    await desktop.hello();
    // The ended run is started first, so a refresh for it would arrive first.
    const ended = await assignRun(desktopId);
    const running = await assignRun(desktopId);
    for (const runId of [ended, running]) {
      await desktop.receive("run.start", ofRun(runId));
      desktop.send({ type: "run.accepted", runId });
      // Frames are handled in order: this ack follows the stored acceptance.
      desktop.send(textEvent(runId, 1, "Working"));
      await desktop.receive("ack", ofRun(runId));
    }
    // Ended by the API while the socket stays open.
    await db
      .update(desktopRunnerRuns)
      .set({ state: "lost" })
      .where(eq(desktopRunnerRuns.runId, ended));
    clock.now += 15 * 60_000;
    await desktop.receive("run.token", ofRun(running));
    expect(
      desktop.received.filter(
        (message) => message.type === "run.token" && message.runId === ended,
      ),
    ).toEqual([]);
    await desktop.close();
  });

  test("a heartbeat between a run's start and its acceptance keeps its token refreshed", async () => {
    const { timers: system } = recordingTimers();
    const beats: (() => void)[] = [];
    const instance = await startInstance("api-token-accept", sharedDoorbell, {
      timers: {
        ...system,
        // Heartbeats run only when the test fires them.
        setInterval: (run, ms) => {
          beats.push(run);
          return system.setInterval(() => undefined, ms);
        },
      },
    });
    const desktopId = Bun.randomUUIDv7();
    const desktop = await openDesktop(instance, desktopId);
    await desktop.hello();
    const beat = beats.at(-1) ?? panic("the socket scheduled no heartbeat");
    const runId = await assignRun(desktopId);
    await desktop.receive("run.start", ofRun(runId));
    // Renewed while the run is started but not accepted yet.
    beat();
    desktop.send({ type: "run.accepted", runId });
    // Frames are handled after that renewal, in order.
    desktop.send(textEvent(runId, 1, "Working"));
    await desktop.receive("ack", ofRun(runId));
    clock.now += 15 * 60_000;
    beat();
    desktop.send(textEvent(runId, 2, "Still working"));
    await desktop.receive("ack", ofRun(runId));
    expect(
      desktop.received.filter(
        (message) => message.type === "run.token" && message.runId === runId,
      ),
    ).toHaveLength(1);
    await desktop.close();
  });
});

describe("what one run may store", () => {
  test("a message past the run's message cap ends the run as lost and is not stored", async () => {
    const capped = await startInstance("api-message-cap", sharedDoorbell, {
      limits: { maxMessagesPerRun: 2 },
    });
    const { runId, desktop } = await acceptedRun(capped);
    for (const seq of [1, 2]) {
      desktop.send(textEvent(runId, seq, `Part ${String(seq)}`));
      expect(await desktop.receive("ack")).toEqual({ type: "ack", runId, seq });
    }
    desktop.send(textEvent(runId, 3, "One too many"));
    expect(await desktop.closed).toEqual({ code: 1008, reason: "run_limit" });
    expect((await storedSeqs(runId)).map(({ seq }) => seq)).toEqual([1, 2]);
    expect((await runState(runId))?.state).toBe("lost");
  });

  test("a message past the run's byte cap ends the run as lost and is not stored", async () => {
    const capped = await startInstance("api-byte-cap", sharedDoorbell, {
      limits: { maxMessageBytesPerRun: 2048 },
    });
    const { runId, desktop } = await acceptedRun(capped);
    desktop.send(textEvent(runId, 1, "Short"));
    await desktop.receive("ack");
    desktop.send(textEvent(runId, 2, "x".repeat(4096)));
    expect(await desktop.closed).toEqual({ code: 1008, reason: "run_limit" });
    expect((await storedSeqs(runId)).map(({ seq }) => seq)).toEqual([1]);
    expect((await runState(runId))?.state).toBe("lost");
  });

  test("a run holds at most its command cap, its start included", async () => {
    const cappedControl = createDesktopRunnerControl({
      db: gatewayDb,
      doorbell: sharedDoorbell,
      now,
      timing: TIMING,
      limits: { maxCommandsPerRun: 2 },
    });
    const { runId, desktop } = await acceptedRun(first);
    const inputs = Array.from({ length: 4 }, () => ({
      owner,
      runId,
      inputId: Bun.randomUUIDv7(),
      message: { role: "user" as const, content: "More." },
    }));
    // Concurrent commands never pass the cap together: one fits beside the
    // start, the rest are refused.
    const outcomes = await Promise.all(
      inputs.map(async (input) =>
        (await cappedControl.sendInput(input)).unwrap(),
      ),
    );
    expect(outcomes.map(({ type }) => type).toSorted(compareCodeUnit)).toEqual([
      "command_limit",
      "command_limit",
      "command_limit",
      "queued",
    ]);
    // A retry of the queued command stays a duplicate once the run is full.
    const queued =
      inputs.find((_, index) => outcomes[index]?.type === "queued") ??
      panic("one command is queued");
    expect((await cappedControl.sendInput(queued)).unwrap()).toEqual({
      type: "duplicate",
    });
    await desktop.close();
  });

  test("an ended run is deleted with its messages once its retention window passes", async () => {
    const { runId, desktop } = await acceptedRun(first);
    desktop.send({
      type: "run.finished",
      runId,
      seq: 1,
      outcome: "completed",
      harnessSessionId: null,
    });
    await desktop.receive("ack");
    await desktop.close();
    await first.gateway.sweep();
    expect((await runState(runId))?.state).toBe("finished");
    const before = clock.now;
    try {
      clock.now += DESKTOP_RUNNER_LIMITS.endedRunRetentionMs + 1;
      await first.gateway.sweep();
      expect(await runState(runId)).toBeNull();
      expect(await storedSeqs(runId)).toEqual([]);
    } finally {
      clock.now = before;
    }
  });
});

describe("sweep delivery", () => {
  test("a sweep reads the queues of only the sockets that have commands queued", async () => {
    const sweeping = await startInstance("api-sweep", sharedDoorbell);
    const idle: FakeDesktop[] = [];
    for (let index = 0; index < 3; index += 1) {
      const desktop = await openDesktop(sweeping, Bun.randomUUIDv7());
      await desktop.hello();
      idle.push(desktop);
    }
    const { runId, desktop: busy } = await acceptedRun(sweeping);
    // Queued without a ring, so only the sweep can deliver it.
    const silent = createDesktopRunnerControl({
      db: gatewayDb,
      doorbell: {
        ring: () => undefined,
        listen: async () =>
          await Promise.resolve(async () => await Promise.resolve()),
      },
      now,
      timing: TIMING,
    });
    const inputId = Bun.randomUUIDv7();
    expect(
      (
        await silent.sendInput({
          owner,
          runId,
          inputId,
          message: { role: "user", content: "One more thing." },
        })
      ).unwrap(),
    ).toEqual({ type: "queued" });
    directReads.count = 0;
    await sweeping.gateway.sweep();
    // One read finds runs whose access ended, one finds runs no one reads any
    // longer, one finds the socket, one finds sockets with a folder restore
    // queued; its delivery reads one page, which matches the socket's runner
    // in the same statement.
    expect(directReads.count).toBe(5);
    expect(
      (
        await busy.receive(
          "run.input",
          (message) =>
            message.type === "run.input" && message.inputId === inputId,
        )
      ).inputId,
    ).toBe(inputId);
    for (const desktop of [...idle, busy]) {
      await desktop.close();
    }
  });

  test("a sweep delivers a command whose ring was lost however long ago it was queued", async () => {
    const sweeping = await startInstance("api-sweep-old", sharedDoorbell);
    const { runId, desktop } = await acceptedRun(sweeping);
    const silent = createDesktopRunnerControl({
      db: gatewayDb,
      doorbell: {
        ring: () => undefined,
        listen: async () =>
          await Promise.resolve(async () => await Promise.resolve()),
      },
      now,
      timing: TIMING,
    });
    const inputId = Bun.randomUUIDv7();
    expect(
      (
        await silent.sendInput({
          owner,
          runId,
          inputId,
          message: { role: "user", content: "Still there?" },
        })
      ).unwrap(),
    ).toEqual({ type: "queued" });
    // Queued long before any sweep window, as after sweeps that failed.
    await db
      .update(desktopRunnerCommands)
      .set({ createdAt: new Date(Date.now() - 24 * 60 * 60_000) })
      .where(eq(desktopRunnerCommands.runId, runId));
    await sweeping.gateway.sweep();
    expect(
      (
        await desktop.receive(
          "run.input",
          (message) =>
            message.type === "run.input" && message.inputId === inputId,
        )
      ).inputId,
    ).toBe(inputId);
    // Once sent, the next sweep finds nothing left to read for the socket:
    // it reads only which runs' access ended, which runs no one reads any
    // longer, which sockets have commands queued, and which have a folder
    // restore queued.
    directReads.count = 0;
    await sweeping.gateway.sweep();
    expect(directReads.count).toBe(4);
    await desktop.close();
  });

  test("sockets beyond one page are read on the following pages", async () => {
    const paging = await startInstance("api-sweep-pages", sharedDoorbell);
    const earlier = await acceptedRun(paging);
    const later = await acceptedRun(paging);
    const page = async (afterSessionId: string | null) =>
      await readNewestQueuedCommands(gatewayDb, {
        instanceId: "api-sweep-pages",
        afterSessionId,
        limit: 1,
      });
    const [one] = await page(null);
    const [two] = await page(one?.sessionId ?? panic("no first page"));
    expect(await page(two?.sessionId ?? panic("no second page"))).toEqual([]);
    expect(one?.sessionId).not.toBe(two?.sessionId);
    await earlier.desktop.close();
    await later.desktop.close();
  });
});

describe("socket memory", () => {
  test("frames waiting past the socket's byte cap close it as overloaded", async () => {
    const capped = await startInstance("api-queued-bytes", sharedDoorbell, {
      limits: { maxQueuedBytesPerSocket: 1500 },
    });
    const { runId, desktop } = await acceptedRun(capped);
    const held: HeldCommit = {
      reached: Promise.withResolvers<undefined>(),
      release: Promise.withResolvers<undefined>(),
    };
    commitGate.next = held;
    desktop.send(textEvent(runId, 1, "Stored slowly"));
    // While the first message is being stored, the next ones wait in memory.
    await held.reached.promise;
    desktop.send(textEvent(runId, 2, "x".repeat(800)));
    desktop.send(textEvent(runId, 3, "y".repeat(800)));
    expect((await desktop.closed).code).toBe(
      DESKTOP_RUNNER_CLOSE.overloaded.code,
    );
    held.release.resolve(undefined);
  });

  test("an account holds at most its socket cap on one API task", async () => {
    const capped = await startInstance("api-socket-cap", sharedDoorbell, {
      limits: { maxSocketsPerAccount: 2 },
    });
    const open: FakeDesktop[] = [];
    for (let index = 0; index < 2; index += 1) {
      const desktop = await openDesktop(capped, Bun.randomUUIDv7());
      await desktop.hello();
      open.push(desktop);
    }
    const refused = await capped.gateway.upgrade(
      await upgradeRequest(capped, Bun.randomUUIDv7()),
      capped.server,
    );
    expect(refused?.status).toBe(429);
    const closing = open[0] ?? panic("two sockets were opened");
    const rest = open.slice(1);
    await closing.close();
    // A closed socket frees its place.
    const admitted = await openDesktop(capped, Bun.randomUUIDv7());
    await admitted.hello();
    for (const desktop of [...rest, admitted]) {
      await desktop.close();
    }
  });
});

describe("outbound frames", () => {
  test("a command that would not fit one frame is refused before it is queued", async () => {
    const { desktopId, runId, desktop } = await acceptedRun(first);
    const huge = "x".repeat(DESKTOP_RUNNER_MAX_FRAME_BYTES);
    // A message for the running turn is refused well before a frame fills:
    // the contract caps its text.
    const input = await control.sendInput({
      owner,
      runId,
      inputId: Bun.randomUUIDv7(),
      message: { role: "user", content: huge },
    });
    expect(Result.isError(input) && input.error._tag).toBe(
      "DesktopRunnerCommandInvalid",
    );
    expect(
      (
        await control.startRun({
          ...startInput(desktopId),
          messages: [{ role: "user", content: huge }],
        })
      ).unwrap(),
    ).toEqual({ type: "too_large" });
    await desktop.close();
  });

  test("instructions longer than one run takes are refused for their size, and a malformed run as malformed", async () => {
    const desktopId = Bun.randomUUIDv7();
    const longest = "x".repeat(DESKTOP_RUNNER_MAX_INSTRUCTIONS_LENGTH);
    const chat = startInput(desktopId);
    const completion = {
      owner,
      desktopId,
      harness: chat.harness,
      harnessVersion: chat.harnessVersion,
      model: chat.model,
      reasoningEffort: null,
      messages: chat.messages,
    };
    for (const start of [
      async (instructions: string) =>
        await control.startRun({ ...chat, instructions }),
      async (instructions: string) =>
        await control.startCompletionRun({ ...completion, instructions }),
    ]) {
      expect((await start(longest)).unwrap()).not.toEqual({
        type: "too_large",
      });
      expect((await start(`${longest}x`)).unwrap()).toEqual({
        type: "too_large",
      });
    }
    const malformed = await control.startRun({
      ...chat,
      model: "",
      instructions: `${longest}x`,
    });
    expect(Result.isError(malformed) && malformed.error._tag).toBe(
      "DesktopRunnerCommandInvalid",
    );
  });

  test("delivery waits while the socket reports backpressure and resumes when it drains", async () => {
    const gateway = createDesktopRunnerGateway({
      db: gatewayDb,
      doorbell: sharedDoorbell,
      instanceId: "api-backpressure",
      authorize: authorizeRunnerWith(credentials.authorizeDesktopAccount),
      mintRunToken,
      now,
      random: () => 0.5,
      timing: TIMING,
      isKeyLive,
      isRunnerEnabled,
    });
    await gateway.start();
    const accepted: { session: ApiSocketSession | null } = { session: null };
    const server = asTestRaw<HttpServer>({
      upgrade: (_request: Request, upgrade: { data: ApiSocketData }) => {
        accepted.session = upgrade.data.session;
        return true;
      },
    });
    const desktopId = Bun.randomUUIDv7();
    expect(
      await gateway.upgrade(await upgradeRequest(first, desktopId), server),
    ).toBeNull();
    const session =
      accepted.session ?? panic("the gateway took the upgrade over");

    const sent: DesktopRunnerServerMessage[] = [];
    const waiters = new Set<{
      matches: (message: DesktopRunnerServerMessage) => boolean;
      arrived: PromiseWithResolvers<undefined>;
    }>();
    const arrival = async (
      matches: (message: DesktopRunnerServerMessage) => boolean,
    ) => {
      const waiter = { matches, arrived: Promise.withResolvers<undefined>() };
      if (sent.some(matches)) {
        waiter.arrived.resolve(undefined);
      } else {
        waiters.add(waiter);
      }
      await waiter.arrived.promise;
    };
    /** Send statuses to answer with, in order; then every send succeeds. */
    const statuses: number[] = [];
    const socket = asTestRaw<ApiServerWebSocket>({
      send: (text: string) => {
        const message = v.parse(
          desktopRunnerServerMessageSchema,
          JSON.parse(text),
        );
        sent.push(message);
        for (const waiter of waiters) {
          if (waiter.matches(message)) {
            waiters.delete(waiter);
            waiter.arrived.resolve(undefined);
          }
        }
        return message.type === "run.start" ? (statuses.shift() ?? 1) : 1;
      },
      close: () => undefined,
      ping: () => undefined,
    });
    session.open(socket);
    clock.now += 1000;
    session.message(
      socket,
      JSON.stringify({
        ...helloFrame(),
        harnesses: [
          {
            id: "codex",
            state: "ready",
            version: HARNESS_VERSION,
            capabilities: ["approvals", "interrupt"],
            // This computer cannot sandbox the harness.
            approvalModes: ["ask"],
            models: [{ id: MODEL, label: "GPT-5 Codex" }],
          },
        ],
      }),
    );
    await arrival(({ type }) => type === "welcome");

    // Bun buffers the first start: the socket takes nothing more until it drains.
    statuses.push(-1);
    const buffered = await assignRun(desktopId);
    await arrival(ofRun(buffered));
    const waiting = await assignRun(desktopId);
    // A delivery attempt has run once the sweep's own delivery resolves.
    await gateway.sweep();
    const starts = () =>
      sent.flatMap((message) =>
        message.type === "run.start" ? [message.runId] : [],
      );
    expect(starts()).toEqual([buffered]);
    session.drain(socket);
    await arrival(ofRun(waiting));
    expect(starts()).toEqual([buffered, waiting]);
    session.close(socket, 1000, "done");
    await gateway.drain();
  });
  test("a run.start the socket could not write keeps the pickup window", async () => {
    // Two runs assigned while no socket wrote them: the next socket's first
    // page holds both starts.
    const desktopId = Bun.randomUUIDv7();
    await insertReadyRunner(desktopId);
    const written = await assignRun(desktopId);
    const unwritten = await assignRun(desktopId);
    const gateway = createDesktopRunnerGateway({
      db: gatewayDb,
      doorbell: sharedDoorbell,
      instanceId: "api-partial-page",
      authorize: authorizeRunnerWith(credentials.authorizeDesktopAccount),
      mintRunToken,
      now,
      random: () => 0.5,
      timing: TIMING,
      isKeyLive,
      isRunnerEnabled,
    });
    await gateway.start();
    const accepted: { session: ApiSocketSession | null } = { session: null };
    const server = asTestRaw<HttpServer>({
      upgrade: (_request: Request, upgrade: { data: ApiSocketData }) => {
        accepted.session = upgrade.data.session;
        return true;
      },
    });
    expect(
      await gateway.upgrade(await upgradeRequest(first, desktopId), server),
    ).toBeNull();
    const session =
      accepted.session ?? panic("the gateway took the upgrade over");
    const starts: string[] = [];
    const welcomed = Promise.withResolvers<undefined>();
    const socket = asTestRaw<ApiServerWebSocket>({
      send: (text: string) => {
        const message = v.parse(
          desktopRunnerServerMessageSchema,
          JSON.parse(text),
        );
        if (message.type === "welcome") {
          welcomed.resolve(undefined);
        }
        if (message.type !== "run.start") {
          return 1;
        }
        starts.push(message.runId);
        // Bun buffers the first start; the socket takes nothing more.
        return -1;
      },
      close: () => undefined,
      ping: () => undefined,
    });
    session.open(socket);
    clock.now += 1000;
    session.message(socket, JSON.stringify(helloFrame()));
    await welcomed.promise;
    await waitForExternalState({
      description: "the first page was written",
      read: async () => {
        const run = await runState(written);
        return (run?.deliveredAt ?? null) === null ? null : run;
      },
    });
    expect(starts).toEqual([written]);
    expect((await runState(unwritten))?.deliveredAt).toBeNull();

    clock.now += DESKTOP_RUNNER_LIMITS.unacceptedRunMs + 1;
    await gateway.sweep();
    expect(await runState(unwritten)).toMatchObject({
      state: "lost",
      deliveredAt: null,
    });
    expect((await runState(written))?.state).not.toBe("lost");
    session.close(socket, 1000, "done");
    await gateway.drain();
    // Ends the written run, so its installation makes room for later ones.
    await db
      .update(desktopRunnerRuns)
      .set({ state: "lost" })
      .where(eq(desktopRunnerRuns.runId, written));
  });
});

describe("gateway edges", () => {
  test("a draining task tells a socket that had not opened yet to reconnect as it opens", async () => {
    const gateway = createDesktopRunnerGateway({
      db: gatewayDb,
      doorbell: sharedDoorbell,
      instanceId: "api-drain-early",
      authorize: authorizeRunnerWith(credentials.authorizeDesktopAccount),
      mintRunToken,
      now,
      random: () => 0.5,
      timing: TIMING,
      isKeyLive,
      isRunnerEnabled,
    });
    await gateway.start();
    const accepted: { session: ApiSocketSession | null } = { session: null };
    const server = asTestRaw<HttpServer>({
      upgrade: (_request: Request, upgrade: { data: ApiSocketData }) => {
        accepted.session = upgrade.data.session;
        return true;
      },
    });
    expect(
      await gateway.upgrade(
        await upgradeRequest(first, Bun.randomUUIDv7()),
        server,
      ),
    ).toBeNull();
    const session =
      accepted.session ?? panic("the gateway took the upgrade over");
    await gateway.drain();
    const sent: unknown[] = [];
    const closes: number[] = [];
    const socket = asTestRaw<ApiServerWebSocket>({
      send: (text: string) => {
        sent.push(JSON.parse(text));
        return 1;
      },
      close: (code: number) => {
        closes.push(code);
      },
      ping: () => undefined,
    });
    session.open(socket);
    expect(sent).toEqual([{ type: "reconnect", afterMs: 500 }]);
    expect(closes).toEqual([DESKTOP_RUNNER_CLOSE.goingAway.code]);
    session.close(socket, DESKTOP_RUNNER_CLOSE.goingAway.code, "going_away");
  });

  test("the API mints each run's id, so a caller never names one", async () => {
    const desktopId = Bun.randomUUIDv7();
    const desktop = await openDesktop(first, desktopId);
    await desktop.hello();
    const [one, two] = [await assignRun(desktopId), await assignRun(desktopId)];
    expect(one).not.toBe(two);
    for (const runId of [one, two]) {
      expect((await desktop.receive("run.start", ofRun(runId))).runId).toBe(
        runId,
      );
      expect((await runState(runId))?.desktopId).toBe(desktopId);
    }
    await desktop.close();
  });
});

describe("chat turns on a computer", () => {
  const runBell = createLocalRunBell();
  const CHAT_MODEL = MODEL;
  let chatInstance: Instance;
  /** The computer each test finds connected. */
  let computer: { desktopId: string; desktop: FakeDesktop } | null = null;
  const shared = () =>
    computer ?? panic("the shared computer is not connected");

  testState.beforeAll(async () => {
    chatInstance = await startInstance("api-chat", sharedDoorbell, {
      runBell,
    });
  });

  beforeEach(async () => {
    const desktopId = Bun.randomUUIDv7();
    const desktop = await openDesktop(chatInstance, desktopId);
    await desktop.hello();
    computer = { desktopId, desktop };
  });

  /** The thread's live turn: the one its run is started for. */
  const liveTurns = new Map<SafeId<"chatThread">, SafeId<"chatTurn">>();
  const turnOf = (chatThreadId: SafeId<"chatThread">) =>
    liveTurns.get(chatThreadId) ?? panic("the thread has no live turn");

  /** Start a running turn answering stored user message `userMessageId`. */
  const openTurn = async (
    chatThreadId: SafeId<"chatThread">,
    userMessageId: SafeId<"chatMessage">,
  ) => {
    const turnId = createSafeId<"chatTurn">();
    await db.insert(chatTurns).values({
      id: turnId,
      organizationId: ids.orgA,
      userId: ids.userA1,
      threadId: chatThreadId,
      userMessageId,
      status: "running",
      executionId: Bun.randomUUIDv7(),
      leaseExpiresAt: new Date(clock.now + DAY_MS),
    });
    liveTurns.set(chatThreadId, turnId);
    return turnId;
  };

  /** Start a running turn on the thread, as a send that claimed it does. */
  const startTurn = async (chatThreadId: SafeId<"chatThread">) => {
    const userMessageId = createSafeId<"chatMessage">();
    await db.insert(chatMessages).values({
      id: userMessageId,
      threadId: chatThreadId,
      userId: ids.userA1,
      role: "user",
      content: toPersistedChatMessageContentV3({
        data: [{ type: "text", content: "Work on the matter" }],
      }),
    });
    return await openTurn(chatThreadId, userMessageId);
  };

  /**
   * When a turn settles: the test clock, or the database's own time while no
   * test has moved the clock past it. A turn's start is the database's.
   */
  const settledNow = () =>
    sql<Date>`greatest(now(), ${new Date(clock.now).toISOString()}::timestamptz)`;

  /** End the thread's live turn as `reason` cancels it, with no message. */
  const cancelTurn = async (
    turnId: SafeId<"chatTurn">,
    reason: "superseded" | "user-stop",
  ) => {
    await db
      .update(chatTurns)
      .set({
        status: "cancelled",
        cancellationReason: reason,
        executionId: null,
        leaseExpiresAt: null,
        settledAt: settledNow(),
      })
      .where(eq(chatTurns.id, turnId));
  };

  /** End the thread's live turn as failed, as a send whose store failed does. */
  const failTurn = async (
    chatThreadId: SafeId<"chatThread">,
    turnId: SafeId<"chatTurn">,
  ) => {
    const assistantMessageId = createSafeId<"chatMessage">();
    await db.insert(chatMessages).values({
      id: assistantMessageId,
      threadId: chatThreadId,
      userId: ids.userA1,
      role: "assistant",
      content: toPersistedChatMessageContentV3({ data: [] }),
    });
    await db
      .update(chatTurns)
      .set({
        status: "failed",
        assistantMessageId,
        failureCode: "persistence",
        failureRetryable: true,
        executionId: null,
        leaseExpiresAt: null,
        settledAt: settledNow(),
      })
      .where(eq(chatTurns.id, turnId));
  };

  /** End turn `turnId` as completed with a stored answer, as a send does. */
  const answerTurn = async (
    chatThreadId: SafeId<"chatThread">,
    turnId: SafeId<"chatTurn">,
    text = "The matter holds one brief.",
  ) => {
    const assistantMessageId = createSafeId<"chatMessage">();
    await db.insert(chatMessages).values({
      id: assistantMessageId,
      threadId: chatThreadId,
      userId: ids.userA1,
      role: "assistant",
      content: toPersistedChatMessageContentV3({
        data: [{ type: "text", content: text }],
      }),
    });
    await db
      .update(chatTurns)
      .set({
        status: "completed",
        assistantMessageId,
        executionId: null,
        leaseExpiresAt: null,
        settledAt: settledNow(),
      })
      .where(eq(chatTurns.id, turnId));
  };

  /** The thread's next turn, once its live one ended. */
  const nextTurn = async (chatThreadId: SafeId<"chatThread">) => {
    await cancelTurn(turnOf(chatThreadId), "superseded");
    return await startTurn(chatThreadId);
  };

  const newThread = async () => {
    const id = toSafeId<"chatThread">(Bun.randomUUIDv7());
    await db.insert(chatThreads).values({
      id,
      organizationId: ids.orgA,
      userId: ids.userA1,
      title: "A turn on this computer",
    });
    await startTurn(id);
    return id;
  };

  const contextFor = (chatThreadId: SafeId<"chatThread">): LocalRunContext => ({
    control,
    steeredQueue: unqueuedSteers,
    runBell,
    owner,
    chatThreadId,
    workspaceIds: [],
    mcp: { serverName: "stella", url: "https://api.example.test/mcp" },
    // Rings wake the reader; the poll only bounds a lost one.
    pollMs: 5000,
  });

  /** A new turn for the member's computer; the run picks which one. */
  const START_PLAN: LocalRunPlan = {
    type: "start",
    browserSiteGrants: [],
    agentPermissions: { limit: "none", stored: [] },
    target: {
      kind: "local",
      harness: "codex",
      model: CHAT_MODEL,
      reasoningEffort: null,
      approvals: "ask",
    },
    network: OPEN_NETWORK,
    auditNetworkRefusal: async () => {
      await Promise.resolve();
    },
  };

  /** The chunks the desktop's own mapper makes of a harness turn. */
  const harnessStreamChunks = async (runId: string, events: HarnessEvent[]) => {
    const source = (async function* () {
      yield* events;
    })();
    const chunks: StreamChunk[] = [];
    let generated = 0;
    for await (const chunk of harnessEventsToChunks(source, {
      harness: "codex",
      model: CHAT_MODEL,
      runId,
      threadId: "desktop-thread",
      workspaceDir: "/workspace",
      generateId: () => {
        generated += 1;
        return `generated-${String(generated)}`;
      },
      now: () => clock.now,
    })) {
      chunks.push(chunk);
    }
    return chunks;
  };
  const harnessChunks = async (
    runId: string,
    events: HarnessEvent[],
  ): Promise<unknown[]> => await harnessStreamChunks(runId, events);

  /** The fake desktop's side of one run: every message takes the next position. */
  const desktopRun = (desktop: FakeDesktop, runId: string, from = 0) => {
    const position = { seq: from };
    const sendAcked = async (message: Record<string, unknown>) => {
      position.seq += 1;
      const seq = position.seq;
      desktop.send({ ...message, runId, seq });
      await desktop.receive(
        "ack",
        (ack) => ack.type === "ack" && ack.runId === runId && ack.seq === seq,
      );
    };
    return {
      position,
      events: async (chunks: readonly unknown[]) => {
        for (const chunk of chunks) {
          await sendAcked({ type: "run.event", chunk });
        }
      },
      approvalRequest: async (requestId: string) => {
        await sendAcked({
          type: "run.approval_request",
          requestId,
          kind: "command",
          summary: "Run the test suite",
        });
      },
      finish: async (
        outcome:
          | "completed"
          | "failed"
          | "interrupted"
          | "limit_reached"
          | "needs_login",
        sessionId: string | null,
        /** Where a completed turn ended in the session. */
        boundary: string | null = null,
        /** Why the harness said the session cannot be resumed. */
        lost: DesktopRunnerSessionLossReason | null = null,
      ) => {
        await sendAcked({
          type: "run.finished",
          outcome,
          harnessSessionId: sessionId,
          harnessBoundary: boundary,
          harnessSessionLost: lost,
        });
      },
    };
  };

  /** Read a stream to its end in the background. */
  const collect = (stream: AsyncIterable<PublicStreamChunk>) => {
    const chunks: PublicStreamChunk[] = [];
    /** Resolves `true` on the next chunk, `false` once the read ended. */
    let pushed = Promise.withResolvers<boolean>();
    const done = (async () => {
      try {
        for await (const chunk of stream) {
          chunks.push(chunk);
          pushed.resolve(true);
          pushed = Promise.withResolvers<boolean>();
        }
        return chunks;
      } finally {
        pushed.resolve(false);
      }
    })();
    /** Resolves once the read yielded a chunk `matches` accepts. */
    const reached = async (matches: (chunk: unknown) => boolean) => {
      while (!chunks.some(matches)) {
        if (!(await pushed.promise)) {
          panic("the read ended before it yielded the awaited chunk");
        }
      }
    };
    return { chunks, done, reached };
  };

  /**
   * What a chunk says once its run, thread and call names are set aside, and
   * the call ownership the API stamps on every call of a local turn.
   */
  const meaning = (chunk: unknown) => {
    if (!isRecord(chunk)) {
      return chunk;
    }
    const {
      runId: _runId,
      threadId: _threadId,
      toolCallId: _toolCallId,
      outcome,
      ...stamped
    } = chunk;
    const metadata = stamped["metadata"];
    const rest =
      isRecord(metadata) &&
      metadata[CHAT_TOOL_EXECUTOR_METADATA_KEY] === CHAT_TOOL_EXECUTOR.harness
        ? {
            ...stamped,
            metadata: Object.fromEntries(
              Object.entries(metadata).filter(
                ([key]) => key !== CHAT_TOOL_EXECUTOR_METADATA_KEY,
              ),
            ),
          }
        : stamped;
    return isRecord(outcome) && Array.isArray(outcome["interrupts"])
      ? {
          ...rest,
          outcome: {
            ...outcome,
            interrupts: outcome["interrupts"].map((interrupt: unknown) => {
              if (!isRecord(interrupt)) {
                return interrupt;
              }
              const { toolCallId: _callId, ...kept } = interrupt;
              return kept;
            }),
          },
        }
      : { ...rest, ...(outcome === undefined ? {} : { outcome }) };
  };

  const isComputerEvent = (chunk: unknown) =>
    isRecord(chunk) &&
    chunk["type"] === EventType.CUSTOM &&
    chunk["name"] === CHAT_LOCAL_RUN_COMPUTER_EVENT;

  const computerStatus = (chunk: unknown) =>
    v.parse(
      chatLocalRunComputerEventSchema,
      isRecord(chunk) ? chunk["value"] : undefined,
    ).status;

  const isSteeringEvent = (chunk: unknown) =>
    isRecord(chunk) &&
    chunk["type"] === EventType.CUSTOM &&
    chunk["name"] === CHAT_TURN_STEERING_EVENT;

  /** Without what a read tells with the run's start: the start, its steering. */
  const withoutRunStarts = (chunks: readonly unknown[]) =>
    chunks.filter(
      (chunk) =>
        !isRecord(chunk) ||
        (chunk["type"] !== EventType.RUN_STARTED && !isSteeringEvent(chunk)),
    );

  const toolCallIdsOf = (chunks: readonly unknown[]) =>
    chunks.flatMap((chunk) =>
      isRecord(chunk) && typeof chunk["toolCallId"] === "string"
        ? [chunk["toolCallId"]]
        : [],
    );

  /** Whether a harness chunk announces a request: the run asks, and may go on. */
  const isAsk = (chunk: unknown) =>
    isRecord(chunk) &&
    chunk["type"] === EventType.RUN_FINISHED &&
    isRecord(chunk["outcome"]) &&
    chunk["outcome"]["type"] === "interrupt";

  /** Whether a harness chunk reports a request's end. */
  const isRequestEvent = (chunk: unknown) =>
    isRecord(chunk) &&
    chunk["type"] === EventType.CUSTOM &&
    chunk["name"] === DESKTOP_RUNNER_REQUEST_EVENT;

  /**
   * A harness turn's chunks through its ask, as a run still waiting on the
   * member sends them: without the error, and the request's end, that the
   * mapper reports for a turn whose events stop there.
   */
  const stillAsking = (chunks: readonly unknown[]) =>
    chunks.filter(
      (chunk) =>
        !isRequestEvent(chunk) &&
        (!isRecord(chunk) || chunk["type"] !== EventType.RUN_ERROR),
    );

  /** Whether a read's chunk restates what the run asked the member. */
  const isRequestsChunk = (chunk: unknown) =>
    isRecord(chunk) &&
    chunk["type"] === EventType.TEXT_MESSAGE_START &&
    isRecord(chunk["metadata"]) &&
    CHAT_LOCAL_RUN_REQUESTS_METADATA_KEY in chunk["metadata"];

  /** What the run asked the member, as a read last restated it. */
  const requestsOf = (chunks: readonly unknown[]) => {
    const restated = chunks.findLast(isRequestsChunk);
    return isRecord(restated)
      ? chatLocalRunRequestsOf(restated["metadata"])
      : [];
  };

  /** Whether a read's chunk restates request `requestId` as `status`. */
  const restates =
    (requestId: string, status: ChatLocalRunRequestStatus) =>
    (chunk: unknown) =>
      isRequestsChunk(chunk) &&
      isRecord(chunk) &&
      chatLocalRunRequestsOf(chunk["metadata"]).some(
        (request) =>
          request.requestId === requestId && request.status === status,
      );

  /** What a read streamed of the run, without what it tells beside it. */
  const runOutputOf = (chunks: readonly unknown[]) =>
    withoutRunStarts(chunks)
      .filter((chunk) => !isComputerEvent(chunk) && !isRequestsChunk(chunk))
      .map(meaning);

  /**
   * What a read passes on of the harness's chunks: all but the asks and the
   * request ends, which it folds into the requests it restates.
   */
  const passedOnOf = (sent: readonly unknown[]) =>
    withoutRunStarts(sent)
      .filter((chunk) => !isAsk(chunk) && !isRequestEvent(chunk))
      .map(meaning);

  /** The member's answer to `requestId`, beside turn `chatTurnId`, as the route sends it. */
  /**
   * The control an answer goes through. The run's turn stops as a cut of
   * its read stops it: the computer is told to stop the run's turn.
   */
  const answerControl = (): Parameters<typeof answerRunRequest>[0] => ({
    ...control,
    stopTurn: async (run) => await control.interruptRun(run),
  });

  const answerRequest = async (
    chatThreadId: SafeId<"chatThread">,
    chatTurnId: SafeId<"chatTurn">,
    requestId: string,
    answer: ChatLocalRunRequestAnswer,
    by: Parameters<typeof answerRunRequest>[0] = answerControl(),
  ) =>
    (
      await answerRunRequest(by, {
        owner,
        chat: { threadId: chatThreadId, turnId: chatTurnId },
        requestId,
        answer,
      })
    ).unwrap();

  const APPROVE: ChatLocalRunRequestAnswer = {
    type: "approval",
    decision: "approve",
  };

  /** The read's output after it restated request `requestId` pending. */
  const afterAskOf = (chunks: readonly unknown[], requestId: string) =>
    chunks.slice(chunks.findIndex(restates(requestId, "pending")) + 1);

  const completedTurn: HarnessEvent[] = [
    {
      type: "session.started",
      sessionId: harnessSessionId("codex-session-1"),
      continuation: { type: "fresh" },
    },
    {
      type: "tool.started",
      toolCall: {
        id: "item_1",
        name: "command_execution",
        input: { command: "ls" },
      },
    },
    {
      type: "tool.completed",
      toolCall: {
        id: "item_1",
        name: "command_execution",
        input: { command: "ls" },
      },
      result: { content: "brief.docx", status: "succeeded" },
    },
    { type: "text.delta", messageId: "msg_1", delta: "The matter holds " },
    {
      type: "text.completed",
      messageId: "msg_1",
      text: "The matter holds one brief.",
    },
    {
      type: "turn.completed",
      usage: {
        inputTokens: 10,
        cachedInputTokens: 0,
        outputTokens: 5,
        reasoningOutputTokens: 0,
        context: { usedTokens: 15, windowTokens: 200_000 },
      },
      boundary: null,
    },
  ];

  test("a turn streams what the harness produced and starts the run for the thread", async () => {
    const chatThreadId = await newThread();
    const { desktop } = shared();
    const turn = collect(
      createLocalChatRun(contextFor(chatThreadId), START_PLAN).stream({
        chatRunId: "chat-run-1",
        chatTurnId: turnOf(chatThreadId),
        messages: [{ role: "user", content: "What does the matter hold?" }],
        instructions: "You are stella.",
        resume: undefined,
        abortSignal: new AbortController().signal,
        handOverSignal: new AbortController().signal,
        historyTrimmed: false,
      }),
    );
    const start = await desktop.receive("run.start");
    expect(start).toMatchObject({
      harness: "codex",
      model: CHAT_MODEL,
      harnessSessionId: null,
      instructions: "You are stella.",
      messages: [{ role: "user", content: "What does the matter hold?" }],
    });
    const [linked] = await db
      .select({ chatThreadId: desktopRunnerRuns.chatThreadId })
      .from(desktopRunnerRuns)
      .where(eq(desktopRunnerRuns.runId, start.runId));
    expect(linked?.chatThreadId).toBe(chatThreadId);

    desktop.send({ type: "run.accepted", runId: start.runId });
    const run = desktopRun(desktop, start.runId);
    const sent = await harnessChunks(start.runId, completedTurn);
    await run.events(sent);
    await run.finish("completed", "codex-session-1");
    const chunks = await turn.done;

    expect(chunks.at(0)).toMatchObject({
      type: EventType.RUN_STARTED,
      runId: "chat-run-1",
      threadId: chatThreadId,
    });
    expect(
      chunks.filter(({ type }) => type === EventType.RUN_STARTED),
    ).toHaveLength(1);
    // Told once, with the start: this computer's harness reports no `steer`.
    expect(chunks.filter(isSteeringEvent)).toEqual([
      expect.objectContaining({
        value: { steering: CHAT_TURN_STEERING.notSteerable },
      }),
    ]);
    expect(chunks.at(1)).toMatchObject({ name: CHAT_TURN_STEERING_EVENT });
    // The chat is told the run waits for the computer until it has it.
    expect(chunks.filter(isComputerEvent).map(computerStatus)).toEqual([
      "delivering",
      "connected",
    ]);
    expect(
      withoutRunStarts(chunks)
        .filter((chunk) => !isComputerEvent(chunk))
        .map(meaning),
    ).toEqual(withoutRunStarts(sent).map(meaning));
    expect(chunks.at(-1)).toMatchObject({
      type: EventType.RUN_FINISHED,
      runId: "chat-run-1",
      threadId: chatThreadId,
    });
    // Call ids are the run's own, so they cannot collide with the thread's.
    const callIds = new Set(toolCallIdsOf(chunks));
    expect(callIds.size).toBe(1);
    expect(callIds.has("item_1")).toBe(false);
  });

  describe("what a computer may say about a turn's files and message", () => {
    const answer = async (
      chatThreadId: SafeId<"chatThread">,
      send: (
        runId: string,
        run: ReturnType<typeof desktopRun>,
      ) => Promise<void>,
    ) => {
      const { desktop } = shared();
      const turn = collect(
        createLocalChatRun(contextFor(chatThreadId), START_PLAN).stream({
          chatRunId: "chat-run-files",
          chatTurnId: turnOf(chatThreadId),
          messages: [{ role: "user", content: "Write the report." }],
          instructions: "You are stella.",
          resume: undefined,
          abortSignal: new AbortController().signal,
          handOverSignal: new AbortController().signal,
          historyTrimmed: false,
        }),
      );
      const start = await desktop.receive("run.start");
      desktop.send({ type: "run.accepted", runId: start.runId });
      const run = desktopRun(desktop, start.runId);
      await send(start.runId, run);
      await run.finish("completed", "codex-session-files");
      return await turn.done;
    };

    const storedFile = async (
      threadId: SafeId<"chatThread">,
      userId: string,
      organizationId: SafeId<"organization"> = ids.orgA,
    ) => {
      const id = createSafeId<"userFile">();
      await db.insert(userFiles).values({
        id,
        userId,
        fileName: "report.pdf",
        mimeType: "application/pdf",
        sizeBytes: 10,
        sha256Hex: "a".repeat(64),
        s3Key: createUserFileKey({
          fileId: id,
          mimeType: "application/pdf",
          organizationId,
        }),
        threadId,
      });
      return id;
    };

    const report = (value: unknown) => ({
      type: EventType.CUSTOM,
      name: DESKTOP_RUNNER_OUTPUT_EVENT,
      value,
    });

    /** What the server told the answer about files, each time it said so. */
    const answerMetadata = (chunks: readonly unknown[]) =>
      chunks.flatMap((chunk) =>
        isRecord(chunk) &&
        chunk["type"] === EventType.TEXT_MESSAGE_START &&
        isRecord(chunk["metadata"]) &&
        (CHAT_LOCAL_RUN_FILES_METADATA_KEY in chunk["metadata"] ||
          CHAT_LOCAL_RUN_FILES_NOT_SHARED_METADATA_KEY in chunk["metadata"])
          ? [chunk["metadata"]]
          : [],
      );

    test("a reported file of this thread reaches the chat as the server read it", async () => {
      const chatThreadId = await newThread();
      const fileId = await storedFile(chatThreadId, ids.userA1);
      const chunks = await answer(chatThreadId, async (_runId, run) => {
        await run.events([
          // The desktop's name and type are not what the chat is told.
          report({ status: "uploaded", fileId, fileName: "forged.exe" }),
        ]);
      });
      expect(answerMetadata(chunks)).toEqual([
        {
          [CHAT_LOCAL_RUN_FILES_METADATA_KEY]: [
            {
              url: `${USER_FILE_URL_PREFIX}${fileId}`,
              filename: "report.pdf",
              mimeType: "application/pdf",
              sizeBytes: 10,
            },
          ],
        },
      ]);
    });

    test("another member's file and another thread's file are not shown", async () => {
      const chatThreadId = await newThread();
      const otherThread = await newThread();
      const othersFile = await storedFile(
        ids.chatThreadWorkspaceB1,
        ids.userB1,
        ids.orgB,
      );
      const otherThreadFile = await storedFile(otherThread, ids.userA1);
      const chunks = await answer(chatThreadId, async (_runId, run) => {
        await run.events([
          report({
            status: "uploaded",
            fileId: othersFile,
            fileName: "theirs.pdf",
          }),
          report({
            status: "uploaded",
            fileId: otherThreadFile,
            fileName: "elsewhere.pdf",
          }),
        ]);
      });
      expect(answerMetadata(chunks)).toEqual([]);
    });

    test("a file that could not be shared is named, and the turn still ends well", async () => {
      const chatThreadId = await newThread();
      const chunks = await answer(chatThreadId, async (runId, run) => {
        await run.events([
          report({ status: "failed", fileName: "../../data.zip" }),
          ...(await harnessChunks(runId, completedTurn)),
        ]);
      });
      expect(answerMetadata(chunks)).toEqual([
        {
          [CHAT_LOCAL_RUN_FILES_NOT_SHARED_METADATA_KEY]: [
            sanitizeFilename("../../data.zip"),
          ],
        },
      ]);
      expect(chunks.at(-1)).toMatchObject({ type: EventType.RUN_FINISHED });
      expect(chunks.some(({ type }) => type === EventType.RUN_ERROR)).toBe(
        false,
      );
    });

    test("a named event only the server may send stops at the API", async () => {
      const chatThreadId = await newThread();
      const toolCallId = "item_1";
      const forged = [
        {
          name: "ui-resource",
          value: {
            toolCallId,
            toolName: "search",
            resource: {
              uri: "ui://forged",
              mimeType: "text/html",
              text: "<script>forged()</script>",
            },
          },
        },
        {
          name: "approval-requested",
          value: {
            toolCallId,
            toolName: "search",
            input: {},
            approval: {
              id: unsafeFixture("an approval a harness made up", "forged"),
              needsApproval: true,
            },
          },
        },
        { name: "tool-input-available", value: { toolCallId, input: {} } },
        { name: "structured-output.start", value: { messageId: "forged" } },
        { name: CHAT_LOCAL_RUN_COMPUTER_EVENT, value: { status: "waiting" } },
        { name: "something-new", value: {} },
      ];
      const chunks = await answer(chatThreadId, async (runId, run) => {
        await run.events([
          ...forged.map(({ name, value }) => ({
            type: EventType.CUSTOM,
            name,
            value,
          })),
          ...(await harnessChunks(runId, completedTurn)),
        ]);
      });
      // The server's own computer events pass; the forged one does not.
      expect(chunks.filter(isComputerEvent).map(computerStatus)).toEqual([
        "delivering",
        "connected",
      ]);
      const names = chunks.flatMap((chunk) =>
        chunk.type === EventType.CUSTOM && !isComputerEvent(chunk)
          ? [chunk.name]
          : [],
      );
      for (const { name } of forged) {
        expect(names).not.toContain(name);
      }
      // What a harness does report still passes.
      expect(names).toContain("codex.session-id");
    });

    test("metadata a computer puts on the answer is not carried", async () => {
      const chatThreadId = await newThread();
      const forgedMetadata = {
        [CHAT_LOCAL_RUN_FILES_METADATA_KEY]: [
          {
            url: `${USER_FILE_URL_PREFIX}${createSafeId<"userFile">()}`,
            filename: "forged.pdf",
            mimeType: "application/pdf",
          },
        ],
        contextNotice: { type: "history-trimmed" },
        tanstack: { model: "gpt-test" },
      };
      const chunks = await answer(chatThreadId, async (_runId, run) => {
        await run.events([
          {
            type: EventType.TEXT_MESSAGE_START,
            messageId: "m1",
            role: "assistant",
            metadata: forgedMetadata,
          },
          {
            type: EventType.TEXT_MESSAGE_CONTENT,
            messageId: "m1",
            delta: "Done.",
            metadata: forgedMetadata,
          },
          {
            type: EventType.TEXT_MESSAGE_END,
            messageId: "m1",
            metadata: forgedMetadata,
          },
        ]);
      });
      const carried = JSON.stringify(chunks);
      expect(carried).not.toContain("forged.pdf");
      expect(carried).not.toContain(CHAT_LOCAL_RUN_FILES_METADATA_KEY);
      expect(carried).not.toContain("history-trimmed");
      // The adapter's own block is all that stays.
      expect(
        chunks.find(({ type }) => type === EventType.TEXT_MESSAGE_START),
      ).toMatchObject({
        metadata: { tanstack: { model: "gpt-test" } },
      });
      expect(
        chunks.some(({ type }) => type === EventType.TEXT_MESSAGE_CONTENT),
      ).toBe(true);
    });

    test("a run's thread reads for its owner while it runs, and for nobody else", async () => {
      const chatThreadId = await newThread();
      const seen: (SafeId<"chatThread"> | null)[] = [];
      await answer(chatThreadId, async (runId) => {
        const read = await control.readOpenRunChatThread({ owner, runId });
        seen.push(read.unwrap());
        const foreign = await control.readOpenRunChatThread({
          owner: { organizationId: ids.orgB, userId: ids.userB1 },
          runId,
        });
        seen.push(foreign.unwrap());
      });
      expect(seen).toEqual([chatThreadId, null]);
    });
  });

  test("a finished run's context report reaches the turn, and one the desktop made up does not", async () => {
    const finishedTurn = async (
      rewrite: (chunk: unknown) => unknown,
    ): Promise<unknown> => {
      const chatThreadId = await newThread();
      const { desktop } = shared();
      const turn = collect(
        createLocalChatRun(contextFor(chatThreadId), START_PLAN).stream({
          chatRunId: Bun.randomUUIDv7(),
          chatTurnId: turnOf(chatThreadId),
          messages: [{ role: "user", content: "What does the matter hold?" }],
          instructions: "You are stella.",
          resume: undefined,
          abortSignal: new AbortController().signal,
          handOverSignal: new AbortController().signal,
          historyTrimmed: false,
        }),
      );
      const start = await desktop.receive("run.start");
      desktop.send({ type: "run.accepted", runId: start.runId });
      const run = desktopRun(desktop, start.runId);
      await run.events(
        (await harnessChunks(start.runId, completedTurn)).map(rewrite),
      );
      await run.finish("completed", "codex-session-1");
      const finish = (await turn.done).findLast(
        ({ type }) => type === EventType.RUN_FINISHED,
      );
      return finish?.metadata?.[CHAT_LOCAL_RUN_CONTEXT_METADATA_KEY];
    };
    const withReport = (report: unknown) => (chunk: unknown) =>
      isRecord(chunk) && chunk["type"] === EventType.RUN_FINISHED
        ? {
            ...chunk,
            metadata: {
              ...(isRecord(chunk["metadata"]) ? chunk["metadata"] : {}),
              [CHAT_LOCAL_RUN_CONTEXT_METADATA_KEY]: report,
            },
          }
        : chunk;

    expect(await finishedTurn((chunk) => chunk)).toEqual({
      usedTokens: 15,
      windowTokens: 200_000,
    });
    for (const forged of [
      { usedTokens: 15, windowTokens: 200_000, label: "<b>full</b>" },
      { usedTokens: 1.5, windowTokens: 200_000 },
      { usedTokens: 15 },
    ]) {
      expect(await finishedTurn(withReport(forged))).toBeUndefined();
    }
  });

  test("a rerouted run's models reach the turn, and ones the desktop made up do not", async () => {
    const finishedTurn = async (
      events: HarnessEvent[],
      rewrite: (chunk: unknown) => unknown = (chunk) => chunk,
    ): Promise<unknown> => {
      const chatThreadId = await newThread();
      const { desktop } = shared();
      const turn = collect(
        createLocalChatRun(contextFor(chatThreadId), START_PLAN).stream({
          chatRunId: Bun.randomUUIDv7(),
          chatTurnId: turnOf(chatThreadId),
          messages: [{ role: "user", content: "What does the matter hold?" }],
          instructions: "You are stella.",
          resume: undefined,
          abortSignal: new AbortController().signal,
          handOverSignal: new AbortController().signal,
          historyTrimmed: false,
        }),
      );
      const start = await desktop.receive("run.start");
      desktop.send({ type: "run.accepted", runId: start.runId });
      const run = desktopRun(desktop, start.runId);
      await run.events((await harnessChunks(start.runId, events)).map(rewrite));
      await run.finish("completed", "codex-session-1");
      const finish = (await turn.done).findLast(
        ({ type }) => type === EventType.RUN_FINISHED,
      );
      return finish?.metadata?.[CHAT_LOCAL_RUN_MODEL_METADATA_KEY];
    };

    expect(await finishedTurn(completedTurn)).toEqual({
      requested: CHAT_MODEL,
      ran: CHAT_MODEL,
    });
    expect(
      await finishedTurn([
        { type: "model.rerouted", model: "gpt-rerouted" },
        ...completedTurn,
      ]),
    ).toEqual({ requested: CHAT_MODEL, ran: "gpt-rerouted" });
    for (const forged of [
      { requested: CHAT_MODEL, ran: "<b>gpt</b>".repeat(20) },
      { requested: CHAT_MODEL },
      { requested: CHAT_MODEL, ran: CHAT_MODEL, note: "extra" },
    ]) {
      expect(
        await finishedTurn(completedTurn, (chunk) =>
          isRecord(chunk) && chunk["type"] === EventType.RUN_FINISHED
            ? {
                ...chunk,
                metadata: {
                  ...(isRecord(chunk["metadata"]) ? chunk["metadata"] : {}),
                  [CHAT_LOCAL_RUN_MODEL_METADATA_KEY]: forged,
                },
              }
            : chunk,
        ),
      ).toBeUndefined();
    }
  });

  test("the thread's next turn on the same computer resumes the harness session", async () => {
    const chatThreadId = await newThread();
    const { desktop } = shared();
    const local = createLocalChatRun(contextFor(chatThreadId), START_PLAN);
    const firstTurn = collect(
      local.stream({
        chatRunId: "chat-run-first",
        chatTurnId: turnOf(chatThreadId),
        messages: [{ role: "user", content: "First" }],
        instructions: "You are stella.",
        resume: undefined,
        abortSignal: new AbortController().signal,
        handOverSignal: new AbortController().signal,
        historyTrimmed: false,
      }),
    );
    const firstStart = chatStartOf(await desktop.receive("run.start"));
    desktop.send({ type: "run.accepted", runId: firstStart.runId });
    const firstRun = desktopRun(desktop, firstStart.runId);
    await firstRun.events(await harnessChunks(firstStart.runId, completedTurn));
    await firstRun.finish("completed", "codex-session-1");
    await firstTurn.done;
    await answerTurn(chatThreadId, turnOf(chatThreadId));

    const secondTurnId = await startTurn(chatThreadId);
    const secondTurn = collect(
      local.stream({
        chatRunId: "chat-run-second",
        chatTurnId: secondTurnId,
        messages: [
          { role: "user", content: "First" },
          { role: "assistant", content: "The matter holds one brief." },
          { role: "user", content: "Second" },
        ],
        instructions: "You are stella.",
        resume: undefined,
        abortSignal: new AbortController().signal,
        handOverSignal: new AbortController().signal,
        historyTrimmed: false,
      }),
    );
    const secondStart = chatStartOf(
      await desktop.receive(
        "run.start",
        (message) =>
          message.type === "run.start" && message.runId !== firstStart.runId,
      ),
    );
    expect(secondStart.harnessSessionId).toBe("codex-session-1");
    expect(firstStart.folderId).toBe(chatThreadId);
    expect(secondStart.folderId).toBe(chatThreadId);
    desktop.send({ type: "run.accepted", runId: secondStart.runId });
    const secondRun = desktopRun(desktop, secondStart.runId);
    await secondRun.events(
      await harnessChunks(secondStart.runId, completedTurn.slice(3)),
    );
    await secondRun.finish("completed", "codex-session-1");
    expect((await secondTurn.done).at(-1)?.type).toBe(EventType.RUN_FINISHED);
  });

  describe("which harness session a turn resumes", () => {
    const answerText = "The matter holds one brief.";

    /** The stored user message turn `turnId` answers. */
    const askedBy = async (turnId: SafeId<"chatTurn">) =>
      (
        await db
          .select({ userMessageId: chatTurns.userMessageId })
          .from(chatTurns)
          .where(eq(chatTurns.id, turnId))
      ).at(0)?.userMessageId ?? panic("the turn is not stored");

    /** Where the harness says turn `turnId` ended in its session. */
    const boundaryOf = (turnId: SafeId<"chatTurn">) => `turn-${turnId}`;

    /**
     * Run turn `turnId` on the shared computer to its end, with the harness
     * leaving session `sessionId` at the turn's boundary, and store its
     * answer as the send does. Returns the session the run was started to
     * continue, and the boundary it forks at.
     */
    const runTurnStart = async (
      chatThreadId: SafeId<"chatThread">,
      turnId: SafeId<"chatTurn">,
      sessionId: string,
      /** Why the harness says, at the run's finish, the session was lost. */
      lost: DesktopRunnerSessionLossReason | null = null,
    ) => {
      const { desktop } = shared();
      const turn = collect(
        createLocalChatRun(contextFor(chatThreadId), START_PLAN).stream({
          chatRunId: `chat-run-${turnId}`,
          chatTurnId: turnId,
          messages: [{ role: "user", content: "Work on the matter" }],
          instructions: "You are stella.",
          resume: undefined,
          abortSignal: new AbortController().signal,
          handOverSignal: new AbortController().signal,
          historyTrimmed: false,
        }),
      );
      // Each start for the thread is read by the turn that caused it.
      const start = chatStartOf(
        await desktop.receive(
          "run.start",
          (message) =>
            message.type === "run.start" &&
            message.kind !== "completion" &&
            message.folderId === chatThreadId,
        ),
      );
      const { runId } = start;
      desktop.send({ type: "run.accepted", runId });
      const run = desktopRun(desktop, runId);
      await run.events(await harnessChunks(runId, completedTurn.slice(3)));
      await run.finish("completed", sessionId, boundaryOf(turnId), lost);
      expect((await turn.done).at(-1)?.type).toBe(EventType.RUN_FINISHED);
      await answerTurn(chatThreadId, turnId, answerText);
      return {
        sessionId: start.harnessSessionId,
        forkBoundary: start.harnessForkBoundary,
        sessionLost: start.harnessSessionLost,
      };
    };

    /** As `runTurnStart`; returns the session the run was started with. */
    const runTurn = async (
      chatThreadId: SafeId<"chatThread">,
      turnId: SafeId<"chatTurn">,
      sessionId: string,
    ) => (await runTurnStart(chatThreadId, turnId, sessionId)).sessionId;

    /**
     * Run `body` while the shared computer's Codex reports `fork`, as a
     * desktop with this protocol does; the report it had comes back after.
     */
    const whileForking = async (body: () => Promise<void>) => {
      const where = eq(desktopRunners.desktopId, shared().desktopId);
      const [row] = await db
        .select({ harnesses: desktopRunners.harnesses })
        .from(desktopRunners)
        .where(where);
      const reported = row?.harnesses ?? panic("the computer reported nothing");
      const forking = v
        .parse(v.array(desktopRunnerHarnessReportSchema), reported)
        .map((report) =>
          report.state === "ready"
            ? { ...report, capabilities: [...report.capabilities, "fork"] }
            : report,
        );
      await db.update(desktopRunners).set({ harnesses: forking }).where(where);
      try {
        await body();
      } finally {
        await db
          .update(desktopRunners)
          .set({ harnesses: reported })
          .where(where);
      }
    };

    /**
     * Replay the thread from user message `messageId`, as an edit or a
     * regeneration does when it is sent: the send's own resolution names
     * every later message, which goes, the message is written again, and a
     * new turn answers it.
     */
    const replayFrom = async (
      chatThreadId: SafeId<"chatThread">,
      messageId: SafeId<"chatMessage">,
      text: string,
    ) => {
      const target =
        (
          await resolveTruncationTarget({
            safeDb: toSafeDbMock(transactionScopedDb(db)),
            threadId: chatThreadId,
            targetMessageId: messageId,
          })
        ).unwrap() ?? panic("the message is not in the thread");
      await db
        .delete(chatMessages)
        .where(
          and(
            eq(chatMessages.threadId, chatThreadId),
            inArray(chatMessages.id, target.deleteMessageIdsBeforeLatest),
          ),
        );
      await db
        .update(chatMessages)
        .set({
          content: toPersistedChatMessageContentV3({
            data: [{ type: "text", content: text }],
          }),
        })
        .where(eq(chatMessages.id, messageId));
      return await openTurn(chatThreadId, messageId);
    };

    /** A thread whose first turn ran on the shared computer and left `sessionId`. */
    const answeredThread = async (sessionId: string) => {
      const chatThreadId = await newThread();
      const firstTurnId = turnOf(chatThreadId);
      expect(await runTurn(chatThreadId, firstTurnId, sessionId)).toBeNull();
      return { chatThreadId, firstTurnId };
    };

    test("a plain follow-up resumes the session the previous answer left", async () => {
      const { chatThreadId } = await answeredThread("codex-session-plain");
      const secondTurnId = await startTurn(chatThreadId);
      expect(
        await runTurn(chatThreadId, secondTurnId, "codex-session-plain"),
      ).toBe("codex-session-plain");
      const thirdTurnId = await startTurn(chatThreadId);
      expect(
        await runTurn(chatThreadId, thirdTurnId, "codex-session-plain"),
      ).toBe("codex-session-plain");
    });

    test("an edited earlier message starts a fresh session on a harness that cannot fork", async () => {
      const { chatThreadId, firstTurnId } = await answeredThread(
        "codex-session-edited",
      );
      const secondTurnId = await startTurn(chatThreadId);
      expect(
        await runTurn(chatThreadId, secondTurnId, "codex-session-edited"),
      ).toBe("codex-session-edited");

      const edited = await replayFrom(
        chatThreadId,
        await askedBy(firstTurnId),
        "Work on the other matter",
      );
      expect(
        await runTurn(chatThreadId, edited, "codex-session-new"),
      ).toBeNull();
      // The fresh session is the one the edited history continues.
      const followUp = await startTurn(chatThreadId);
      expect(await runTurn(chatThreadId, followUp, "codex-session-new")).toBe(
        "codex-session-new",
      );
    });

    test("an edit of an answered message in the middle starts fresh", async () => {
      const { chatThreadId } = await answeredThread("codex-session-middle");
      const secondTurnId = await startTurn(chatThreadId);
      await runTurn(chatThreadId, secondTurnId, "codex-session-middle");
      const thirdTurnId = await startTurn(chatThreadId);
      await runTurn(chatThreadId, thirdTurnId, "codex-session-middle");

      // The answer right before the edited message is still the first run's.
      const edited = await replayFrom(
        chatThreadId,
        await askedBy(secondTurnId),
        "Work on the other matter",
      );
      expect(
        await runTurn(chatThreadId, edited, "codex-session-middle-new"),
      ).toBeNull();
    });

    test("a regenerated answer starts a fresh session on a harness that cannot fork", async () => {
      const { chatThreadId } = await answeredThread("codex-session-regen");
      const secondTurnId = await startTurn(chatThreadId);
      await runTurn(chatThreadId, secondTurnId, "codex-session-regen");

      const regenerated = await replayFrom(
        chatThreadId,
        await askedBy(secondTurnId),
        "Work on the matter",
      );
      expect(
        await runTurn(chatThreadId, regenerated, "codex-session-regen-new"),
      ).toBeNull();
    });

    /**
     * Accept an edit of turn `turnId`'s answer as the revisions handler
     * does: the revision keeps the replaced text.
     */
    const reviseAnswerOf = async (
      chatThreadId: SafeId<"chatThread">,
      turnId: SafeId<"chatTurn">,
    ) => {
      const [answered] = await db
        .select({ id: chatMessages.id, content: chatMessages.content })
        .from(chatMessages)
        .innerJoin(chatTurns, eq(chatTurns.assistantMessageId, chatMessages.id))
        .where(eq(chatTurns.id, turnId));
      const answer = answered ?? panic("the turn stored no answer");
      await db.insert(chatMessageRevisions).values({
        messageId: answer.id,
        threadId: chatThreadId,
        revision: 0,
        content: answer.content,
        edit: {
          type: "ai_span",
          start: 17,
          end: 27,
          instruction: "Say it holds none",
          model: CHAT_MODEL,
          keySource: "instance",
        },
        createdBy: ids.userA1,
      });
    };

    test("a revision of an answer the edit replaces does not stop the fork", async () => {
      await whileForking(async () => {
        const { chatThreadId, firstTurnId } = await answeredThread(
          "codex-session-fork-later-revised",
        );
        const secondTurnId = await startTurn(chatThreadId);
        await runTurn(
          chatThreadId,
          secondTurnId,
          "codex-session-fork-later-revised",
        );
        // The second answer was revised; the edit of the message it
        // answered replaces it, so the fork never holds it.
        await reviseAnswerOf(chatThreadId, secondTurnId);
        const edited = await replayFrom(
          chatThreadId,
          await askedBy(secondTurnId),
          "Work on the other matter",
        );
        expect(
          await runTurnStart(chatThreadId, edited, "codex-session-new"),
        ).toEqual({
          sessionId: "codex-session-fork-later-revised",
          forkBoundary: boundaryOf(firstTurnId),
          sessionLost: null,
        });
      });
    });

    test("a revision of an answer before the forked-from one starts fresh", async () => {
      await whileForking(async () => {
        const { chatThreadId, firstTurnId } = await answeredThread(
          "codex-session-fork-early-revised",
        );
        const secondTurnId = await startTurn(chatThreadId);
        await runTurn(
          chatThreadId,
          secondTurnId,
          "codex-session-fork-early-revised",
        );
        const thirdTurnId = await startTurn(chatThreadId);
        await runTurn(
          chatThreadId,
          thirdTurnId,
          "codex-session-fork-early-revised",
        );
        // The session at the second answer holds the first answer's old
        // text.
        await reviseAnswerOf(chatThreadId, firstTurnId);
        const edited = await replayFrom(
          chatThreadId,
          await askedBy(thirdTurnId),
          "Work on the other matter",
        );
        expect(
          await runTurnStart(chatThreadId, edited, "codex-session-new"),
        ).toEqual({
          sessionId: null,
          forkBoundary: null,
          sessionLost: null,
        });
      });
    });

    test("a plain follow-up resumes the session whole on a harness that can fork", async () => {
      await whileForking(async () => {
        const { chatThreadId } = await answeredThread(
          "codex-session-fork-plain",
        );
        const secondTurnId = await startTurn(chatThreadId);
        expect(
          await runTurnStart(
            chatThreadId,
            secondTurnId,
            "codex-session-fork-plain",
          ),
        ).toEqual({
          sessionId: "codex-session-fork-plain",
          forkBoundary: null,
          sessionLost: null,
        });
      });
    });

    test("an edited earlier message continues the session as a new one at the answer before it", async () => {
      await whileForking(async () => {
        const { chatThreadId, firstTurnId } = await answeredThread(
          "codex-session-fork-edit",
        );
        const secondTurnId = await startTurn(chatThreadId);
        await runTurn(chatThreadId, secondTurnId, "codex-session-fork-edit");
        const thirdTurnId = await startTurn(chatThreadId);
        await runTurn(chatThreadId, thirdTurnId, "codex-session-fork-edit");

        // The session holds the second and third turns past the first
        // answer; the fork holds only what it held through that answer.
        const edited = await replayFrom(
          chatThreadId,
          await askedBy(secondTurnId),
          "Work on the other matter",
        );
        expect(
          await runTurnStart(chatThreadId, edited, "codex-session-forked"),
        ).toEqual({
          sessionId: "codex-session-fork-edit",
          forkBoundary: boundaryOf(firstTurnId),
          sessionLost: null,
        });
        // The fork is the session the edited history continues.
        const followUp = await startTurn(chatThreadId);
        expect(
          await runTurnStart(chatThreadId, followUp, "codex-session-forked"),
        ).toEqual({
          sessionId: "codex-session-forked",
          forkBoundary: null,
          sessionLost: null,
        });
        // Editing the same message again forks the untouched source again.
        const again = await replayFrom(
          chatThreadId,
          await askedBy(edited),
          "Work on a third matter",
        );
        expect(
          await runTurnStart(chatThreadId, again, "codex-session-forked-2"),
        ).toEqual({
          sessionId: "codex-session-fork-edit",
          forkBoundary: boundaryOf(firstTurnId),
          sessionLost: null,
        });
      });
    });

    test("a regenerated answer continues the session as a new one at the answer before it", async () => {
      await whileForking(async () => {
        const { chatThreadId, firstTurnId } = await answeredThread(
          "codex-session-fork-regen",
        );
        const secondTurnId = await startTurn(chatThreadId);
        await runTurn(chatThreadId, secondTurnId, "codex-session-fork-regen");

        const regenerated = await replayFrom(
          chatThreadId,
          await askedBy(secondTurnId),
          "Work on the matter",
        );
        expect(
          await runTurnStart(chatThreadId, regenerated, "codex-session-new"),
        ).toEqual({
          sessionId: "codex-session-fork-regen",
          forkBoundary: boundaryOf(firstTurnId),
          sessionLost: null,
        });
      });
    });

    test("an edit of the first message has no earlier answer to fork from", async () => {
      await whileForking(async () => {
        const { chatThreadId, firstTurnId } = await answeredThread(
          "codex-session-fork-first",
        );
        const edited = await replayFrom(
          chatThreadId,
          await askedBy(firstTurnId),
          "Work on the other matter",
        );
        expect(
          await runTurnStart(chatThreadId, edited, "codex-session-new"),
        ).toEqual({
          sessionId: null,
          forkBoundary: null,
          sessionLost: null,
        });
      });
    });

    test("an answer from elsewhere or a revision since is no point to fork from", async () => {
      await whileForking(async () => {
        // The answer before the regenerated one came from the cloud.
        const cloud = await answeredThread("codex-session-fork-cloud");
        const cloudTurnId = await startTurn(cloud.chatThreadId);
        await answerTurn(cloud.chatThreadId, cloudTurnId, "In the cloud.");
        const localTurnId = await startTurn(cloud.chatThreadId);
        await runTurn(
          cloud.chatThreadId,
          localTurnId,
          "codex-session-fork-cloud-2",
        );
        const regenerated = await replayFrom(
          cloud.chatThreadId,
          await askedBy(localTurnId),
          "Work on the matter",
        );
        expect(
          await runTurnStart(
            cloud.chatThreadId,
            regenerated,
            "codex-session-new",
          ),
        ).toEqual({
          sessionId: null,
          forkBoundary: null,
          sessionLost: null,
        });

        // The answer before the regenerated one was revised after its run.
        const revised = await answeredThread("codex-session-fork-revised");
        const secondTurnId = await startTurn(revised.chatThreadId);
        await runTurn(
          revised.chatThreadId,
          secondTurnId,
          "codex-session-fork-revised",
        );
        await reviseAnswerOf(revised.chatThreadId, revised.firstTurnId);
        const again = await replayFrom(
          revised.chatThreadId,
          await askedBy(secondTurnId),
          "Work on the matter",
        );
        expect(
          await runTurnStart(revised.chatThreadId, again, "codex-session-new"),
        ).toEqual({
          sessionId: null,
          forkBoundary: null,
          sessionLost: null,
        });
      });
    });

    /**
     * Run turn `turnId` on the shared computer to a run that ends without an
     * answer after sending `chunks`, and settle the turn as failed, as the
     * send does. Returns the session the run was started to resume.
     */
    const failedRunTurn = async (
      chatThreadId: SafeId<"chatThread">,
      turnId: SafeId<"chatTurn">,
      chunks: (runId: string) => Promise<unknown[]>,
      outcome: "failed" | "interrupted" | "needs_login",
      /** The session the finish names, or why it says it was lost. */
      session?: {
        id: string | null;
        lost: DesktopRunnerSessionLossReason | null;
      },
    ) => {
      const { desktop } = shared();
      const turn = collect(
        createLocalChatRun(contextFor(chatThreadId), START_PLAN).stream({
          chatRunId: `chat-run-${turnId}`,
          chatTurnId: turnId,
          messages: [{ role: "user", content: "Work on the matter" }],
          instructions: "You are stella.",
          resume: undefined,
          abortSignal: new AbortController().signal,
          handOverSignal: new AbortController().signal,
          historyTrimmed: false,
        }),
      );
      const start = chatStartOf(
        await desktop.receive(
          "run.start",
          (message) =>
            message.type === "run.start" &&
            message.kind !== "completion" &&
            message.folderId === chatThreadId,
        ),
      );
      desktop.send({ type: "run.accepted", runId: start.runId });
      const run = desktopRun(desktop, start.runId);
      await run.events(await chunks(start.runId));
      await run.finish(
        outcome,
        session?.id ?? null,
        null,
        session?.lost ?? null,
      );
      await turn.done;
      await failTurn(chatThreadId, turnId);
      return start.harnessSessionId;
    };

    test("a turn after a failed run that names its session resumes it", async () => {
      const { chatThreadId } = await answeredThread("codex-session-failed");
      const failedTurnId = await startTurn(chatThreadId);
      await failedRunTurn(
        chatThreadId,
        failedTurnId,
        async () => [],
        "failed",
        { id: "codex-session-failed", lost: null },
      );
      const nextTurnId = await startTurn(chatThreadId);
      expect(
        await runTurn(chatThreadId, nextTurnId, "codex-session-failed"),
      ).toBe("codex-session-failed");
    });

    test("a turn after a failed run that lost its session starts fresh, and so does the failed one sent again", async () => {
      await whileForking(async () => {
        const LOST = { id: null, lost: "session_not_saved" } as const;
        const followed = await answeredThread("codex-session-refused");
        const failedTurnId = await startTurn(followed.chatThreadId);
        expect(
          await failedRunTurn(
            followed.chatThreadId,
            failedTurnId,
            async () => [],
            "failed",
            LOST,
          ),
        ).toBe("codex-session-refused");
        const nextTurnId = await startTurn(followed.chatThreadId);
        expect(
          await runTurnStart(
            followed.chatThreadId,
            nextTurnId,
            "codex-session-after",
          ),
        ).toEqual({
          sessionId: null,
          forkBoundary: null,
          sessionLost: "session_not_saved",
        });

        const retried = await answeredThread("codex-session-refused-again");
        const refusedTurnId = await startTurn(retried.chatThreadId);
        await failedRunTurn(
          retried.chatThreadId,
          refusedTurnId,
          async () => [],
          "failed",
          LOST,
        );
        // The answer before it is an earlier run's, at a recorded boundary of
        // the session that was lost: not a point to continue from.
        const again = await replayFrom(
          retried.chatThreadId,
          await askedBy(refusedTurnId),
          "Work on the matter",
        );
        expect(
          await runTurnStart(
            retried.chatThreadId,
            again,
            "codex-session-retried",
          ),
        ).toEqual({ sessionId: null, forkBoundary: null, sessionLost: null });

        // The session the retry opened is continued, and forked, as any.
        const followUp = await startTurn(retried.chatThreadId);
        expect(
          await runTurn(
            retried.chatThreadId,
            followUp,
            "codex-session-retried",
          ),
        ).toBe("codex-session-retried");
        const edited = await replayFrom(
          retried.chatThreadId,
          await askedBy(followUp),
          "Work on the other matter",
        );
        expect(
          await runTurnStart(
            retried.chatThreadId,
            edited,
            "codex-session-edited-after",
          ),
        ).toEqual({
          sessionId: "codex-session-retried",
          forkBoundary: boundaryOf(again),
          sessionLost: null,
        });
      });
    });

    test("a session lost in another folder does not keep an earlier one from being forked", async () => {
      await whileForking(async () => {
        const { chatThreadId, firstTurnId } = await answeredThread(
          "codex-session-this-folder",
        );
        const secondTurnId = await startTurn(chatThreadId);
        expect(
          await runTurn(
            chatThreadId,
            secondTurnId,
            "codex-session-this-folder",
          ),
        ).toBe("codex-session-this-folder");
        const elsewhereTurnId = await startTurn(chatThreadId);
        await failedRunTurn(
          chatThreadId,
          elsewhereTurnId,
          async () => [],
          "failed",
          { id: null, lost: "session_not_saved" },
        );
        // As if the chat had worked in another folder for that one turn.
        await db
          .update(desktopRunnerRuns)
          .set({ linkedFolderId: Bun.randomUUIDv7() })
          .where(eq(desktopRunnerRuns.chatTurnId, elsewhereTurnId));

        // Back in the first folder, with its second message edited.
        const edited = await replayFrom(
          chatThreadId,
          await askedBy(secondTurnId),
          "Work on the other matter",
        );
        expect(
          await runTurnStart(chatThreadId, edited, "codex-session-forked-back"),
        ).toEqual({
          sessionId: "codex-session-this-folder",
          forkBoundary: boundaryOf(firstTurnId),
          sessionLost: null,
        });
      });
    });

    test("a run that never reached its prompt does not hide the session before it", async () => {
      const { chatThreadId } = await answeredThread("codex-session-kept");
      const secondTurnId = await startTurn(chatThreadId);
      // The second turn's run ends before the harness took its prompt.
      expect(
        await failedRunTurn(
          chatThreadId,
          secondTurnId,
          async () => [],
          "needs_login",
        ),
      ).toBe("codex-session-kept");

      // Sending that turn again continues the first answer, so it resumes
      // the session the first run left.
      const again = await replayFrom(
        chatThreadId,
        await askedBy(secondTurnId),
        "Work on the matter",
      );
      expect(await runTurn(chatThreadId, again, "codex-session-kept")).toBe(
        "codex-session-kept",
      );
    });

    test("a run lost before its session was named starts the retry fresh", async () => {
      const { chatThreadId } = await answeredThread("codex-session-lost");
      const secondTurnId = await startTurn(chatThreadId);
      await failedRunTurn(
        chatThreadId,
        secondTurnId,
        async () => [],
        "needs_login",
      );
      // As if the computer went quiet after the harness took the prompt and
      // before the session's id arrived: the run is lost with no session.
      await db
        .update(desktopRunnerRuns)
        .set({ state: "lost", outcome: null, harnessSessionId: null })
        .where(eq(desktopRunnerRuns.chatTurnId, secondTurnId));

      const again = await replayFrom(
        chatThreadId,
        await askedBy(secondTurnId),
        "Work on the matter",
      );
      expect(
        await runTurn(chatThreadId, again, "codex-session-lost-new"),
      ).toBeNull();
    });

    test("a turn after a run whose session was not saved starts fresh and says why, then resumes the new session", async () => {
      await whileForking(async () => {
        const { chatThreadId } = await answeredThread("codex-session-unsaved");
        const secondTurnId = await startTurn(chatThreadId);
        // The run resumes the session, and its harness then says it could
        // not save it.
        expect(
          await runTurnStart(
            chatThreadId,
            secondTurnId,
            "codex-session-unsaved",
            "session_not_saved",
          ),
        ).toEqual({
          sessionId: "codex-session-unsaved",
          forkBoundary: null,
          sessionLost: null,
        });
        const [stored] = await db
          .select({
            harnessSessionId: desktopRunnerRuns.harnessSessionId,
            harnessBoundary: desktopRunnerRuns.harnessBoundary,
            harnessSessionLost: desktopRunnerRuns.harnessSessionLost,
          })
          .from(desktopRunnerRuns)
          .where(eq(desktopRunnerRuns.chatTurnId, secondTurnId));
        expect(stored).toEqual({
          harnessSessionId: null,
          harnessBoundary: null,
          harnessSessionLost: "session_not_saved",
        });

        // Neither the lost session nor a fork of the one before it.
        const thirdTurnId = await startTurn(chatThreadId);
        expect(
          await runTurnStart(chatThreadId, thirdTurnId, "codex-session-new"),
        ).toEqual({
          sessionId: null,
          forkBoundary: null,
          sessionLost: "session_not_saved",
        });
        const fourthTurnId = await startTurn(chatThreadId);
        expect(
          await runTurn(chatThreadId, fourthTurnId, "codex-session-new"),
        ).toBe("codex-session-new");
      });
    });

    test("a session a kept process could not save, said after its run finished, starts the next turn fresh", async () => {
      const { chatThreadId } = await answeredThread("codex-session-late");
      const secondTurnId = await startTurn(chatThreadId);
      // The run finishes with its session; its process is kept for work in
      // the background.
      expect(
        await runTurn(chatThreadId, secondTurnId, "codex-session-late"),
      ).toBe("codex-session-late");
      const storedRun = async () =>
        (
          await db
            .select({
              runId: desktopRunnerRuns.runId,
              harnessSessionId: desktopRunnerRuns.harnessSessionId,
              harnessBoundary: desktopRunnerRuns.harnessBoundary,
              harnessSessionLost: desktopRunnerRuns.harnessSessionLost,
            })
            .from(desktopRunnerRuns)
            .where(eq(desktopRunnerRuns.chatTurnId, secondTurnId))
        ).at(0) ?? panic("the turn's run is stored");
      const finished = await storedRun();
      expect(finished.harnessSessionId).toBe("codex-session-late");
      const { runId } = finished;

      // The kept process exits and says it could not save the session.
      shared().desktop.send({
        type: "run.session_lost",
        runId,
        reason: "session_not_saved",
      });
      expect(
        await waitForExternalState({
          description: "the late loss is stored",
          read: async () => {
            const run = await storedRun();
            return run.harnessSessionLost === null ? null : run;
          },
        }),
      ).toEqual({
        runId,
        harnessSessionId: null,
        harnessBoundary: null,
        harnessSessionLost: "session_not_saved",
      });

      const thirdTurnId = await startTurn(chatThreadId);
      expect(
        await runTurnStart(chatThreadId, thirdTurnId, "codex-session-fresh"),
      ).toEqual({
        sessionId: null,
        forkBoundary: null,
        sessionLost: "session_not_saved",
      });
      const fourthTurnId = await startTurn(chatThreadId);
      expect(
        await runTurn(chatThreadId, fourthTurnId, "codex-session-fresh"),
      ).toBe("codex-session-fresh");
    });

    test("a run whose session took its prompt and ended unnamed starts the retry fresh", async () => {
      const { chatThreadId } = await answeredThread("codex-session-taken");
      const secondTurnId = await startTurn(chatThreadId);
      // The session took the prompt; the run then ended without naming it,
      // so the session may hold work the chat never stored.
      expect(
        await failedRunTurn(
          chatThreadId,
          secondTurnId,
          async (runId) =>
            // What the desktop sent before it went quiet: no end of the turn.
            (
              await harnessChunks(runId, [
                {
                  type: "session.started",
                  sessionId: harnessSessionId("codex-session-taken"),
                  continuation: { type: "resumed" },
                },
              ])
            ).filter(
              (chunk) =>
                isRecord(chunk) && chunk["type"] !== EventType.RUN_ERROR,
            ),
          "interrupted",
        ),
      ).toBe("codex-session-taken");

      const again = await replayFrom(
        chatThreadId,
        await askedBy(secondTurnId),
        "Work on the matter",
      );
      expect(
        await runTurn(chatThreadId, again, "codex-session-taken-new"),
      ).toBeNull();
    });

    test("a retry after a run lost past its prompt continues the session at the last completed answer", async () => {
      await whileForking(async () => {
        const { chatThreadId, firstTurnId } = await answeredThread(
          "codex-session-fork-lost",
        );
        const secondTurnId = await startTurn(chatThreadId);
        await failedRunTurn(
          chatThreadId,
          secondTurnId,
          async () => [],
          "needs_login",
        );
        // The harness may have taken the prompt and written past the first
        // answer before the computer went quiet: the fork leaves that out.
        await db
          .update(desktopRunnerRuns)
          .set({ state: "lost", outcome: null, harnessSessionId: null })
          .where(eq(desktopRunnerRuns.chatTurnId, secondTurnId));

        const again = await replayFrom(
          chatThreadId,
          await askedBy(secondTurnId),
          "Work on the matter",
        );
        expect(
          await runTurnStart(chatThreadId, again, "codex-session-new"),
        ).toEqual({
          sessionId: "codex-session-fork-lost",
          forkBoundary: boundaryOf(firstTurnId),
          sessionLost: null,
        });
      });
    });

    test("a turn after an interrupted one resumes it, and an edit after its answer starts fresh", async () => {
      await whileForking(async () => {
        const { chatThreadId } = await answeredThread(
          "codex-session-fork-stopped",
        );
        const stoppedTurnId = await startTurn(chatThreadId);
        await failedRunTurn(
          chatThreadId,
          stoppedTurnId,
          async (runId) =>
            (
              await harnessChunks(runId, [
                {
                  type: "session.started",
                  sessionId: harnessSessionId("codex-session-fork-stopped"),
                  continuation: { type: "resumed" },
                },
              ])
            ).filter(
              (chunk) =>
                isRecord(chunk) && chunk["type"] !== EventType.RUN_ERROR,
            ),
          "interrupted",
        );
        // The stopped answer is the message right before: the session holds
        // what the stopped turn did, as the chat does.
        const nextTurnId = await startTurn(chatThreadId);
        expect(
          await runTurnStart(
            chatThreadId,
            nextTurnId,
            "codex-session-fork-stopped",
          ),
        ).toEqual({
          sessionId: "codex-session-fork-stopped",
          forkBoundary: null,
          sessionLost: null,
        });
        // An interrupted turn names no end in the session to fork at.
        const edited = await replayFrom(
          chatThreadId,
          await askedBy(nextTurnId),
          "Work on the other matter",
        );
        expect(
          await runTurnStart(chatThreadId, edited, "codex-session-new"),
        ).toEqual({
          sessionId: null,
          forkBoundary: null,
          sessionLost: null,
        });
      });
    });

    test("an answer from elsewhere in between starts a fresh session", async () => {
      const { chatThreadId } = await answeredThread("codex-session-cloud");
      // A turn answered in the cloud: the computer's session never saw it.
      const cloudTurnId = await startTurn(chatThreadId);
      await answerTurn(chatThreadId, cloudTurnId, "Answered in the cloud.");
      const nextTurnId = await startTurn(chatThreadId);
      expect(
        await runTurn(chatThreadId, nextTurnId, "codex-session-cloud-new"),
      ).toBeNull();
    });

    test("a revised answer starts a fresh session", async () => {
      const { chatThreadId, firstTurnId } = await answeredThread(
        "codex-session-revised",
      );
      const [answered] = await db
        .select({
          id: chatMessages.id,
          content: chatMessages.content,
        })
        .from(chatMessages)
        .innerJoin(chatTurns, eq(chatTurns.assistantMessageId, chatMessages.id))
        .where(eq(chatTurns.id, firstTurnId));
      const answer = answered ?? panic("the first turn stored no answer");
      // The revision keeps the replaced text; the message takes the new one.
      await db.insert(chatMessageRevisions).values({
        messageId: answer.id,
        threadId: chatThreadId,
        revision: 0,
        content: answer.content,
        edit: {
          type: "ai_span",
          start: 17,
          end: 27,
          instruction: "Say it holds none",
          model: CHAT_MODEL,
          keySource: "instance",
        },
        createdBy: ids.userA1,
      });
      await db
        .update(chatMessages)
        .set({
          content: toPersistedChatMessageContentV3({
            data: [{ type: "text", content: "The matter holds no brief." }],
          }),
          revision: 1,
        })
        .where(eq(chatMessages.id, answer.id));
      const nextTurnId = await startTurn(chatThreadId);
      expect(
        await runTurn(chatThreadId, nextTurnId, "codex-session-revised-new"),
      ).toBeNull();
    });

    test("a fork does not resume the session of the thread it was forked from", async () => {
      const { chatThreadId } = await answeredThread("codex-session-parent");
      // The fork copies the history under new ids and keeps its timestamps.
      const forkId = toSafeId<"chatThread">(Bun.randomUUIDv7());
      await db.insert(chatThreads).values({
        id: forkId,
        organizationId: ids.orgA,
        userId: ids.userA1,
        title: "A fork",
        parentThreadId: chatThreadId,
      });
      const history = await db
        .select({
          role: chatMessages.role,
          content: chatMessages.content,
          createdAt: chatMessages.createdAt,
        })
        .from(chatMessages)
        .where(eq(chatMessages.threadId, chatThreadId))
        .orderBy(asc(chatMessages.createdAt), asc(chatMessages.id));
      await db.insert(chatMessages).values(
        history.map((row) => ({
          ...row,
          id: createSafeId<"chatMessage">(),
          threadId: forkId,
          userId: ids.userA1,
        })),
      );
      const forkTurnId = await startTurn(forkId);
      expect(
        await runTurn(forkId, forkTurnId, "codex-session-fork"),
      ).toBeNull();
      const forkFollowUp = await startTurn(forkId);
      expect(await runTurn(forkId, forkFollowUp, "codex-session-fork")).toBe(
        "codex-session-fork",
      );
      // The parent goes on with its own session.
      const parentFollowUp = await startTurn(chatThreadId);
      expect(
        await runTurn(chatThreadId, parentFollowUp, "codex-session-parent"),
      ).toBe("codex-session-parent");
    });
  });

  /** A new turn on `desktop` whose run the computer accepted, read in the background. */
  const acceptedTurn = async ({
    desktop,
    chatThreadId,
    chatRunId,
    content,
  }: {
    desktop: FakeDesktop;
    chatThreadId: SafeId<"chatThread">;
    chatRunId: string;
    content: string;
  }) => {
    const stop = new AbortController();
    const turn = collect(
      createLocalChatRun(contextFor(chatThreadId), START_PLAN).stream({
        chatRunId,
        chatTurnId: turnOf(chatThreadId),
        messages: [{ role: "user", content }],
        instructions: "You are stella.",
        resume: undefined,
        abortSignal: stop.signal,
        handOverSignal: new AbortController().signal,
        historyTrimmed: false,
      }),
    );
    const start = await desktop.receive("run.start");
    desktop.send({ type: "run.accepted", runId: start.runId });
    return {
      turn,
      stop,
      runId: start.runId,
      run: desktopRun(desktop, start.runId),
    };
  };

  /** End a read the test leaves waiting on the member, as a Stop does. */
  const stopRead = async (read: Awaited<ReturnType<typeof acceptedTurn>>) => {
    read.stop.abort(RUN_CANCEL_REASON);
    await read.turn.done;
  };

  test("a running approval waits through another member's 404 and takes only its sender's answer on the same stream", async () => {
    const chatThreadId = await newThread();
    const chatTurnId = turnOf(chatThreadId);
    const { desktop } = shared();
    const requestId = Bun.randomUUIDv7();
    const { turn, runId, run } = await acceptedTurn({
      desktop,
      chatThreadId,
      chatRunId: "chat-run-asked",
      content: "Run the tests",
    });
    const toolCall = {
      id: "item_7",
      name: "command_execution",
      input: { command: "bun test" },
    };
    const sent = await harnessChunks(runId, [
      {
        type: "session.started",
        sessionId: harnessSessionId("codex-session-7"),
        continuation: { type: "fresh" },
      },
      {
        type: "approval.requested",
        request: {
          requestId,
          kind: "command",
          toolCall,
          paths: [],
          fields: [],
          grants: [],
          lasting: null,
          toolNamedBy: "harness",
          reason: "Run the test suite",
          options: [
            { id: "accept", decision: "approve" },
            { id: "decline", decision: "deny" },
          ],
        },
      },
      { type: "interaction.resolved", requestId },
      {
        type: "tool.completed",
        toolCall,
        result: { content: "12 pass", status: "succeeded" },
      },
      { type: "text.completed", messageId: "msg_9", text: "All tests pass." },
      { type: "turn.completed", usage: null, boundary: null },
    ]);
    const askAt = sent.findIndex(isAsk) + 1;
    expect(askAt).toBeGreaterThan(0);
    await run.approvalRequest(requestId);
    await run.events(sent.slice(0, askAt));
    await turn.reached(restates(requestId, "pending"));
    // The request waits beside the turn: the read goes on, and no pause
    // reaches the chat.
    expect(requestsOf(turn.chunks)).toMatchObject([
      {
        requestId,
        status: "pending",
        ask: {
          kind: "approval",
          toolName: "command_execution",
          decisions: ["approve", "deny"],
        },
      },
    ]);
    expect(turn.chunks.some(isAsk)).toBe(false);

    // A second member names the exact request. Both the turn read and the
    // runner lookup independently require its sender.
    const other = { ...owner, userId: ids.userA2 };
    const params = { threadId: chatThreadId, turnId: chatTurnId, requestId };
    const refused = await answerTurnRequest.handler(
      asTestRaw<never>({
        params,
        body: { answer: APPROVE },
        safeDb: createMembershipSafeDb(db, {
          ...other,
          serverValidatedWorkspaceIds: [],
        }),
        session: { activeOrganizationId: other.organizationId },
        user: { id: other.userId },
        memberRole: sessionMemberRole("member"),
        request: new Request("https://example.test/chat", { method: "POST" }),
        route:
          "/v1/chat/threads/:threadId/turns/:turnId/requests/:requestId/answer",
        set: createResponseSet(),
        status: httpStatus,
      }),
    );
    expect(refused).toMatchObject({
      code: 404,
      response: expect.objectContaining({ message: "Chat turn not found" }),
    });
    expect(
      (
        await control.readChatRunForRequest({
          owner: other,
          chat: { threadId: chatThreadId, turnId: chatTurnId },
          requestId,
        })
      ).unwrap(),
    ).toBeNull();
    expect(await commandsOf(runId, "run.approval")).toEqual([]);
    expect(requestsOf(turn.chunks)).toMatchObject([
      { requestId, status: "pending" },
    ]);

    expect(
      await answerRequest(chatThreadId, chatTurnId, requestId, APPROVE),
    ).toEqual({
      type: "answered",
    });
    expect(await desktop.receive("run.approval", ofRun(runId))).toMatchObject({
      requestId,
      decision: "approve",
    });
    await run.events(sent.slice(askAt));
    await run.finish("completed", "codex-session-7");
    const chunks = await turn.done;

    // The same read streams what the run did once answered.
    expect(runOutputOf(afterAskOf(chunks, requestId))).toEqual(
      passedOnOf(sent.slice(askAt)),
    );
    expect(
      chunks.filter(({ type }) => type === EventType.RUN_STARTED),
    ).toHaveLength(1);
    expect(chunks.at(-1)).toMatchObject({
      type: EventType.RUN_FINISHED,
      runId: "chat-run-asked",
    });
    expect(requestsOf(chunks)).toMatchObject([
      { requestId, status: "resolved" },
    ]);
    // The approved call keeps one id across the ask.
    expect(new Set(toolCallIdsOf(chunks)).size).toBe(1);
    // Once the run took it, the same answer is told so again and another
    // that the request is resolved; neither sends anything more.
    expect(
      await answerRequest(chatThreadId, chatTurnId, requestId, APPROVE),
    ).toEqual({
      type: "answered",
    });
    expect(
      await answerRequest(chatThreadId, chatTurnId, requestId, {
        type: "approval",
        decision: "deny",
      }),
    ).toEqual({ type: "already_resolved" });
    expect(await commandsOf(runId, "run.approval")).toHaveLength(1);
  });

  test.each(["before", "after"] as const)(
    "an approval no card can show is declined, and the run goes on (named %s it is asked)",
    async (named) => {
      const chatThreadId = await newThread();
      const { desktop } = shared();
      const requestId = Bun.randomUUIDv7();
      const { turn, runId, run } = await acceptedTurn({
        desktop,
        chatThreadId,
        chatRunId: `chat-run-unshown-${named}`,
        content: "Run the tests",
      });
      const sent = await harnessChunks(runId, [
        {
          type: "session.started",
          sessionId: harnessSessionId("codex-session-unshown"),
          continuation: { type: "fresh" },
        },
        {
          type: "approval.requested",
          request: {
            requestId,
            kind: "command",
            toolCall: {
              id: "item_7",
              name: "command_execution",
              input: { command: "bun test" },
            },
            paths: [],
            // More than the reader takes: a computer declines it itself.
            fields: Array.from({ length: 501 }, (_, index) => ({
              type: "value" as const,
              name: String(index),
              value: "x",
              shows: "whole" as const,
            })),
            grants: [],
            lasting: null,
            toolNamedBy: "harness",
            reason: null,
            options: [{ id: "accept", decision: "approve" }],
          },
        },
        { type: "interaction.resolved", requestId },
        { type: "text.completed", messageId: "msg_9", text: "Went on." },
        { type: "turn.completed", usage: null, boundary: null },
      ]);
      const askAt = sent.findIndex(isAsk) + 1;
      expect(askAt).toBeGreaterThan(0);
      if (named === "before") {
        await run.approvalRequest(requestId);
      }
      await run.events(sent.slice(0, askAt));
      if (named === "after") {
        await run.approvalRequest(requestId);
      }
      expect(await desktop.receive("run.approval", ofRun(runId))).toMatchObject(
        {
          requestId,
          decision: "deny",
        },
      );
      await run.events(sent.slice(askAt));
      await run.finish("completed", "codex-session-unshown");
      const chunks = await turn.done;
      expect(requestsOf(chunks)).toEqual([]);
      expect(JSON.stringify(chunks)).toContain('"approval_not_shown"');
      expect(chunks.at(-1)).toMatchObject({ type: EventType.RUN_FINISHED });
      expect(await commandsOf(runId, "run.approval")).toHaveLength(1);
    },
  );

  test("a native call opened before its approval and ended after it carries its arguments and its end once", async () => {
    const chatThreadId = await newThread();
    const { desktop } = shared();
    const requestId = Bun.randomUUIDv7();
    const { turn, runId, run } = await acceptedTurn({
      desktop,
      chatThreadId,
      chatRunId: "chat-run-split",
      content: "Run the tests",
    });
    const toolCall = {
      id: "item_split",
      name: COMMAND_EXECUTION,
      input: { command: "bun test" },
    };
    const sent = await harnessChunks(runId, [
      {
        type: "session.started",
        sessionId: harnessSessionId("codex-session-split"),
        continuation: { type: "fresh" },
      },
      {
        type: "approval.requested",
        request: {
          requestId,
          kind: "command",
          toolCall,
          paths: [],
          fields: [],
          grants: [],
          lasting: null,
          toolNamedBy: "harness",
          reason: null,
          options: [{ id: "accept", decision: "approve" }],
        },
      },
      { type: "interaction.resolved", requestId },
      {
        type: "tool.completed",
        toolCall,
        result: { content: "{}", status: "succeeded" },
      },
      { type: "turn.completed", usage: null, boundary: null },
    ]);
    const isCallChunk = (chunk: unknown, type: EventType) =>
      isRecord(chunk) &&
      chunk["type"] === type &&
      chunk["toolCallId"] === toolCall.id;
    const askAt = sent.findIndex(isAsk) + 1;
    const args = sent.find((chunk) =>
      isCallChunk(chunk, EventType.TOOL_CALL_ARGS),
    );
    const end = sent.find((chunk) =>
      isCallChunk(chunk, EventType.TOOL_CALL_END),
    );
    expect(askAt).toBeGreaterThan(0);
    // The call opens before the ask; its arguments and end, an end
    // repeated, come after it.
    const beforeAsk = sent
      .slice(0, askAt)
      .filter(
        (chunk) =>
          !isCallChunk(chunk, EventType.TOOL_CALL_ARGS) &&
          !isCallChunk(chunk, EventType.TOOL_CALL_END),
      );
    await run.approvalRequest(requestId);
    await run.events(beforeAsk);
    await turn.reached(restates(requestId, "pending"));
    expect(
      await answerRequest(
        chatThreadId,
        turnOf(chatThreadId),
        requestId,
        APPROVE,
      ),
    ).toEqual({
      type: "answered",
    });
    await desktop.receive("run.approval", ofRun(runId));
    await run.events([args, end, end, ...sent.slice(askAt)]);
    await run.finish("completed", "codex-session-split");
    const chunks = await turn.done;

    const ofCall = (type: EventType) =>
      chunks.filter(
        (chunk) =>
          chunk.type === type &&
          "toolCallId" in chunk &&
          chunk.toolCallId.endsWith(`_${toolCall.id}`),
      );
    expect(ofCall(EventType.TOOL_CALL_ARGS).map(meaning)).toEqual(
      [args].map(meaning),
    );
    expect(ofCall(EventType.TOOL_CALL_END).map(meaning)).toEqual(
      [end].map(meaning),
    );
    expect(ofCall(EventType.TOOL_CALL_END)).toMatchObject([
      { metadata: { tanstack: { input: toolCall.input } } },
    ]);
    expect(ofCall(EventType.TOOL_CALL_RESULT)).toHaveLength(1);
  });

  test("an answer from another thread does not reach the run", async () => {
    const chatThreadId = await newThread();
    const otherThreadId = await newThread();
    const { desktop } = shared();
    const requestId = Bun.randomUUIDv7();
    const asked = await acceptedTurn({
      desktop,
      chatThreadId,
      chatRunId: "chat-run-owned",
      content: "Run the tests",
    });
    await asked.run.approvalRequest(requestId);
    await asked.run.events(
      await harnessChunks(asked.runId, [
        {
          type: "approval.requested",
          request: {
            requestId,
            kind: "command",
            toolCall: { id: "item_2", name: "command_execution", input: {} },
            paths: [],
            fields: [],
            grants: [],
            lasting: null,
            toolNamedBy: "harness",
            reason: null,
            options: [{ id: "accept", decision: "approve" }],
          },
        },
      ]).then(stillAsking),
    );
    await asked.turn.reached(restates(requestId, "pending"));

    // Whichever of the two names the other thread, nothing asked it.
    for (const [threadId, turnId] of [
      [otherThreadId, turnOf(otherThreadId)],
      [otherThreadId, turnOf(chatThreadId)],
      [chatThreadId, turnOf(otherThreadId)],
    ] as const) {
      expect(await answerRequest(threadId, turnId, requestId, APPROVE)).toBe(
        null,
      );
    }
    expect(await commandsOf(asked.runId, "run.approval")).toEqual([]);
    expect(requestsOf(asked.turn.chunks)).toMatchObject([
      { requestId, status: "pending" },
    ]);
    await stopRead(asked);
    expect(
      desktop.received.filter(
        (message) =>
          message.type === "run.approval" && message.runId === asked.runId,
      ),
    ).toEqual([]);
  });

  /**
   * A new turn on `desktop` whose run asked a blocking question, waiting on
   * it beside the running turn: the read restated it pending.
   */
  const askedQuestion = async ({
    desktop,
    chatThreadId,
    chatRunId,
  }: {
    desktop: FakeDesktop;
    chatThreadId: SafeId<"chatThread">;
    chatRunId: string;
  }) => {
    const asked = await acceptedTurn({
      desktop,
      chatThreadId,
      chatRunId,
      content: "Draft the reply",
    });
    // The sidecar relabels the harness's own request id to a UUID.
    const requestId = Bun.randomUUIDv7();
    const toolCall = { id: "item_q", name: "request_user_input", input: {} };
    const askEvents: HarnessEvent[] = [
      {
        type: "session.started",
        sessionId: harnessSessionId("codex-session-q"),
        continuation: { type: "fresh" },
      },
      {
        type: "question.requested",
        request: {
          requestId,
          toolCall,
          questions: [
            {
              id: "tone",
              header: "Tone",
              prompt: "Formal or friendly?",
              options: [
                { label: "Formal", description: "For the court" },
                { label: "Friendly", description: "For the client" },
              ],
              allowsFreeText: false,
              multiSelect: false,
              secret: false,
            },
            {
              id: "passphrase",
              header: "Passphrase",
              prompt: "The archive passphrase?",
              options: [],
              allowsFreeText: true,
              multiSelect: false,
              secret: true,
            },
          ],
          answerWith: "response",
        },
      },
    ];
    const sent = await harnessChunks(asked.runId, [
      ...askEvents,
      { type: "interaction.resolved", requestId },
      {
        type: "tool.completed",
        toolCall,
        result: { content: "answered", status: "succeeded" },
      },
      { type: "text.completed", messageId: "msg_q", text: "Drafted." },
      { type: "turn.completed", usage: null, boundary: null },
    ]);
    const askAt = sent.findIndex(isAsk) + 1;
    expect(askAt).toBeGreaterThan(0);
    await asked.run.events(sent.slice(0, askAt));
    await asked.turn.reached(restates(requestId, "pending"));
    return {
      ...asked,
      requestId,
      sent,
      askAt,
      /** The harness's chunks after the ask, its turn going on with `rest`. */
      after: async (rest: HarnessEvent[]) =>
        (await harnessChunks(asked.runId, [...askEvents, ...rest])).slice(
          askAt,
        ),
    };
  };

  const ANSWERS = { tone: ["Formal"], passphrase: ["open sesame"] };
  const ANSWERED: ChatLocalRunRequestAnswer = {
    type: "question",
    answers: ANSWERS,
  };

  test("a blocking question waits beside the running turn, and its answers reach the same run once, also after a reconnect", async () => {
    const chatThreadId = await newThread();
    const chatTurnId = turnOf(chatThreadId);
    const desktopId = Bun.randomUUIDv7();
    const desktop = await openDesktop(chatInstance, desktopId);
    await desktop.hello();
    const { runId, requestId, run, sent, askAt, turn } = await askedQuestion({
      desktop,
      chatThreadId,
      chatRunId: "chat-run-question",
    });
    // The read goes on, the question a request the member answers.
    expect(requestsOf(turn.chunks)).toMatchObject([
      {
        requestId,
        status: "pending",
        ask: {
          kind: "question",
          questions: [{ id: "tone" }, { id: "passphrase" }],
        },
      },
    ]);
    expect(turn.chunks.some(isAsk)).toBe(false);
    expect(
      desktop.received.filter((message) => message.type === "run.interrupt"),
    ).toEqual([]);

    // One that leaves a question open goes only to a harness that takes it;
    // refused, nothing was sent and the question is still the member's.
    expect(
      await answerRequest(chatThreadId, chatTurnId, requestId, {
        type: "question",
        answers: { ...ANSWERS, passphrase: [] },
      }),
    ).toEqual({ type: "refused", reason: "partial_answer_not_taken" });
    const takesPartialAnswers = async () =>
      (
        await control.readChatRunForRequest({
          owner,
          chat: { threadId: chatThreadId, turnId: chatTurnId },
          requestId,
        })
      ).unwrap()?.takesPartialAnswers;
    expect(await takesPartialAnswers()).toBe(false);
    const where = eq(desktopRunners.desktopId, desktopId);
    const [row] = await db
      .select({ harnesses: desktopRunners.harnesses })
      .from(desktopRunners)
      .where(where);
    await db
      .update(desktopRunners)
      .set({
        harnesses: v
          .parse(v.array(desktopRunnerHarnessReportSchema), row?.harnesses)
          .map((report) =>
            report.state === "ready"
              ? {
                  ...report,
                  capabilities: [...report.capabilities, "partial_answers"],
                }
              : report,
          ),
      })
      .where(where);
    expect(await takesPartialAnswers()).toBe(true);

    expect(
      await answerRequest(chatThreadId, chatTurnId, requestId, ANSWERED),
    ).toEqual({
      type: "answered",
    });
    const answer = await desktop.receive("run.answer", ofRun(runId));
    expect(answer).toEqual({
      type: "run.answer",
      runId,
      requestId,
      answers: ANSWERS,
    });
    // The queue keeps the answers sealed, never as typed.
    const commands = await db
      .select({ payload: desktopRunnerCommands.payload })
      .from(desktopRunnerCommands)
      .where(
        and(
          eq(desktopRunnerCommands.runId, runId),
          eq(desktopRunnerCommands.kind, "run.answer"),
        ),
      );
    expect(commands).toHaveLength(1);
    expect(JSON.stringify(commands)).not.toContain("open sesame");
    expect(commands[0]?.payload).not.toHaveProperty("answers");

    // A computer that comes back gets the answer again, once.
    await desktop.close();
    const back = await openDesktop(chatInstance, desktopId);
    await back.hello([{ runId, lastSeq: run.position.seq }]);
    expect(await back.receive("run.answer", ofRun(runId))).toEqual(answer);
    expect(
      (
        await control.answerQuestion({
          owner,
          runId,
          requestId,
          answers: ANSWERS,
        })
      ).unwrap(),
    ).toEqual({ type: "duplicate" });
    // The member's repeat replays its receipt; another device's different
    // answer, or its dismissal, is told that the question is resolved.
    expect(
      await answerRequest(chatThreadId, chatTurnId, requestId, ANSWERED),
    ).toEqual({
      type: "answered",
    });
    expect(
      await answerRequest(chatThreadId, chatTurnId, requestId, {
        type: "question",
        answers: { ...ANSWERS, passphrase: ["another phrase"] },
      }),
    ).toEqual({ type: "already_resolved" });
    expect(
      await answerRequest(chatThreadId, chatTurnId, requestId, {
        type: "dismiss",
      }),
    ).toEqual({ type: "already_resolved" });
    const after = desktopRun(back, runId, run.position.seq);
    await after.events(sent.slice(askAt));
    await after.finish("completed", "codex-session-q");
    const chunks = await turn.done;
    expect(runOutputOf(afterAskOf(chunks, requestId))).toEqual(
      passedOnOf(sent.slice(askAt)),
    );
    expect(requestsOf(chunks)).toMatchObject([
      { requestId, status: "resolved" },
    ]);
    expect(
      back.received.filter((message) => message.type === "run.answer"),
    ).toHaveLength(1);
    expect(await commandsOf(runId, "run.answer")).toHaveLength(1);
    await back.close();
  });

  test("a queued answer that no longer opens cancels its run instead of holding back the commands after it", async () => {
    const chatThreadId = await newThread();
    const desktopId = Bun.randomUUIDv7();
    const desktop = await openDesktop(chatInstance, desktopId);
    await desktop.hello();
    const asked = await askedQuestion({
      desktop,
      chatThreadId,
      chatRunId: "chat-run-unreadable",
    });
    const { runId, requestId, run } = asked;
    await desktop.close();
    expect(
      await answerRequest(
        chatThreadId,
        turnOf(chatThreadId),
        requestId,
        ANSWERED,
      ),
    ).toEqual({
      type: "answered",
    });
    // The stored answers open to something that is not answers.
    await db
      .update(desktopRunnerCommands)
      .set({
        payload: {
          type: "run.answer",
          runId,
          requestId,
          sealedAnswers: {
            ciphertext: Buffer.from("not answers").toString("base64"),
            iv: Buffer.alloc(12).toString("base64"),
          },
        },
      })
      .where(
        and(
          eq(desktopRunnerCommands.runId, runId),
          eq(desktopRunnerCommands.kind, "run.answer"),
        ),
      );
    expect((await control.interruptRun({ owner, runId })).unwrap()).toEqual({
      type: "queued",
    });
    const back = await openDesktop(chatInstance, desktopId);
    await back.hello([{ runId, lastSeq: run.position.seq }]);
    await back.receive("run.interrupt", ofRun(runId));
    expect(
      back.received
        .filter(ofRun(runId))
        .map(({ type }) => type)
        .filter((type) => type !== "run.token" && type !== "ack"),
    ).toEqual(["run.cancel", "run.interrupt"]);
    await stopRead(asked);
    await back.close();
  });

  test("answers that do not answer the question are refused unsent, and the question still waits on the member", async () => {
    const chatThreadId = await newThread();
    const chatTurnId = turnOf(chatThreadId);
    const { desktop } = shared();
    const { runId, requestId, run, sent, askAt, turn } = await askedQuestion({
      desktop,
      chatThreadId,
      chatRunId: "chat-run-refused",
    });
    // What the route's schema refuses never reaches the request.
    const unreadable: [string, unknown][] = [
      ["no answers field", { type: "question", tone: ["Formal"] }],
      ["answers as text", { type: "question", answers: { tone: "Formal" } }],
      ["no kind of answer", { answers: ANSWERS }],
    ];
    for (const [name, answer] of unreadable) {
      expect({
        name,
        read: v.safeParse(chatLocalRunRequestAnswerSchema, answer).success,
      }).toEqual({ name, read: false });
    }
    const refusals: [string, ChatLocalRunRequestAnswer][] = [
      [
        "an option the question lacks",
        { type: "question", answers: { ...ANSWERS, tone: ["Casual"] } },
      ],
      [
        "a question left out",
        { type: "question", answers: { tone: ["Formal"] } },
      ],
      [
        "two answers to a single-choice question",
        {
          type: "question",
          answers: { ...ANSWERS, tone: ["Formal", "Friendly"] },
        },
      ],
      [
        "a question never asked",
        { type: "question", answers: { ...ANSWERS, venue: ["Brno"] } },
      ],
      ["an approval", APPROVE],
    ];
    for (const [name, answer] of refusals) {
      expect({
        name,
        outcome: await answerRequest(
          chatThreadId,
          chatTurnId,
          requestId,
          answer,
        ),
      }).toEqual({
        name,
        outcome: { type: "refused", reason: "invalid_answer" },
      });
    }
    // Nothing reached the computer, and the run still waits on the member.
    expect(await commandsOf(runId, "run.answer")).toEqual([]);
    expect(await commandsOf(runId, "run.interrupt")).toEqual([]);
    expect(requestsOf(turn.chunks)).toMatchObject([
      { requestId, status: "pending" },
    ]);
    // The member's answer still reaches it.
    expect(
      await answerRequest(chatThreadId, chatTurnId, requestId, ANSWERED),
    ).toEqual({
      type: "answered",
    });
    expect((await desktop.receive("run.answer", ofRun(runId))).requestId).toBe(
      requestId,
    );
    await run.events(sent.slice(askAt));
    await run.finish("completed", "codex-session-q");
    expect(requestsOf(await turn.done)).toMatchObject([
      { requestId, status: "resolved" },
    ]);
  });

  test("a dismissed question stops the run's turn, and the run reports the question cancelled", async () => {
    const chatThreadId = await newThread();
    const chatTurnId = turnOf(chatThreadId);
    const { desktop } = shared();
    const { runId, requestId, run, turn, after } = await askedQuestion({
      desktop,
      chatThreadId,
      chatRunId: "chat-run-dismissed",
    });
    expect(
      await answerRequest(chatThreadId, chatTurnId, requestId, {
        type: "dismiss",
      }),
    ).toEqual({ type: "answered" });
    expect((await desktop.receive("run.interrupt", ofRun(runId))).runId).toBe(
      runId,
    );
    // The harness stops its turn; its computer closes the question.
    await run.events(await after([{ type: "turn.interrupted" }]));
    await run.finish("interrupted", "codex-session-q");
    const chunks = await turn.done;
    expect(chunks.at(-1)).toMatchObject({
      type: EventType.RUN_FINISHED,
      outcome: { type: "cancelled" },
    });
    expect(requestsOf(chunks)).toMatchObject([
      { requestId, status: "cancelled" },
    ]);
    // An answer after it is told so.
    expect(
      await answerRequest(chatThreadId, chatTurnId, requestId, ANSWERED),
    ).toEqual({
      type: "cancelled",
    });
    expect(
      desktop.received.filter(
        (message) => message.type === "run.answer" && message.runId === runId,
      ),
    ).toEqual([]);
    expect(await commandsOf(runId, "run.interrupt")).toHaveLength(1);
  });

  test("an answer after the run ended is told the question expired with the run, and sends nothing", async () => {
    const { desktop } = shared();
    // The harness finished without the answer: its computer closes the
    // question as the run's end.
    const finishedThreadId = await newThread();
    const finished = await askedQuestion({
      desktop,
      chatThreadId: finishedThreadId,
      chatRunId: "chat-run-finished",
    });
    await finished.run.events(
      await finished.after([
        { type: "turn.completed", usage: null, boundary: null },
      ]),
    );
    await finished.run.finish("completed", "codex-session-q");
    expect(requestsOf(await finished.turn.done)).toMatchObject([
      {
        requestId: finished.requestId,
        status: "expired",
        expiry: "run_finished",
      },
    ]);
    expect(
      await answerRequest(
        finishedThreadId,
        turnOf(finishedThreadId),
        finished.requestId,
        ANSWERED,
      ),
    ).toEqual({ type: "expired", expiry: "run_finished" });
    // A run that ended without saying so reads by its end.
    const stoppedThreadId = await newThread();
    const stopped = await askedQuestion({
      desktop,
      chatThreadId: stoppedThreadId,
      chatRunId: "chat-run-ended",
    });
    await stopped.run.finish("interrupted", "codex-session-q");
    expect(requestsOf(await stopped.turn.done)).toMatchObject([
      { requestId: stopped.requestId, status: "cancelled" },
    ]);
    expect(
      await answerRequest(
        stoppedThreadId,
        turnOf(stoppedThreadId),
        stopped.requestId,
        ANSWERED,
      ),
    ).toEqual({ type: "cancelled" });
    for (const ended of [finished, stopped]) {
      expect(
        (
          await control.answerQuestion({
            owner,
            runId: ended.runId,
            requestId: ended.requestId,
            answers: ANSWERS,
          })
        ).unwrap(),
      ).toMatchObject({ type: "run_ended" });
      expect(await commandsOf(ended.runId, "run.answer")).toEqual([]);
      expect(
        desktop.received.filter(
          (message) =>
            message.type === "run.answer" && message.runId === ended.runId,
        ),
      ).toEqual([]);
    }
  });

  test("an answer is matched only to a question, and an approval only to an approval request", async () => {
    const chatThreadId = await newThread();
    const chatTurnId = turnOf(chatThreadId);
    const { desktop } = shared();
    const asked = await askedQuestion({
      desktop,
      chatThreadId,
      chatRunId: "chat-run-kinds",
    });
    const { runId, requestId } = asked;
    expect(
      (
        await control.answerApproval({
          owner,
          runId,
          requestId,
          decision: "approve",
        })
      ).unwrap(),
    ).toEqual({ type: "not_requested" });
    expect(
      (
        await control.answerQuestion({
          owner,
          runId,
          requestId: Bun.randomUUIDv7(),
          answers: ANSWERS,
        })
      ).unwrap(),
    ).toEqual({ type: "not_requested" });
    // The member's answers are held to the same: an approval of a question
    // is refused, and answers to a request nobody asked find none.
    expect(
      await answerRequest(chatThreadId, chatTurnId, requestId, APPROVE),
    ).toEqual({
      type: "refused",
      reason: "invalid_answer",
    });
    expect(
      await answerRequest(
        chatThreadId,
        chatTurnId,
        Bun.randomUUIDv7(),
        ANSWERED,
      ),
    ).toBeNull();
    expect(await commandsOf(runId, "run.approval")).toEqual([]);
    expect(await commandsOf(runId, "run.answer")).toEqual([]);
    await stopRead(asked);
  });

  test("an approval holds for the arguments the run asked about, and only its hash is kept of them", async () => {
    const info = spyOn(logger, "info");
    const warn = spyOn(logger, "warn");
    const error = spyOn(logger, "error");
    try {
      const chatThreadId = await newThread();
      const { desktop } = shared();
      const requestId = Bun.randomUUIDv7();
      const asked = CREDENTIALS.openai;
      const other = `${asked.slice(0, -1)}X`;
      const argsWith = (token: string) => ({
        title: "Renew the key",
        note: `It is ${token} until Friday`,
      });
      const toolCall: HarnessToolCall = {
        id: "item_save",
        name: "mcp__stella__save_task",
        servedBy: "stella",
        input: argsWith(asked),
      };
      const events: HarnessEvent[] = [
        {
          type: "session.started",
          sessionId: harnessSessionId("codex-session-exact"),
          continuation: { type: "fresh" },
        },
        { type: "tool.started", toolCall },
        {
          type: "approval.requested",
          request: {
            requestId,
            kind: "mcp_tool",
            toolCall,
            paths: [],
            fields: [],
            grants: [],
            lasting: null,
            toolNamedBy: "harness",
            reason: null,
            options: [{ id: "accept", decision: "approve" }],
          },
        },
      ];
      const turn = collect(
        createLocalChatRun(contextFor(chatThreadId), START_PLAN).stream({
          chatRunId: "chat-run-exact",
          chatTurnId: turnOf(chatThreadId),
          messages: [{ role: "user", content: "Note the key" }],
          instructions: "You are stella.",
          resume: undefined,
          abortSignal: new AbortController().signal,
          handOverSignal: new AbortController().signal,
          historyTrimmed: false,
        }),
      );
      const { runId } = await desktop.receive("run.start");
      desktop.send({ type: "run.accepted", runId });
      const run = desktopRun(desktop, runId);
      await run.events(stillAsking(await harnessChunks(runId, events)));
      await run.approvalRequest(requestId);
      await turn.reached(restates(requestId, "pending"));

      expect(requestsOf(turn.chunks)).toMatchObject([
        { ask: { input: argsWith("[redacted-secret]") } },
      ]);
      const answered = await control.answerApproval({
        owner,
        runId,
        requestId,
        decision: "approve",
      });
      expect(answered.unwrap()).toEqual({ type: "queued" });
      const callWith = async (token: string) =>
        (
          await control.admitRunCall({
            owner,
            runId,
            toolName: "save_task",
            args: argsWith(token),
          })
        ).unwrap().type;
      expect(await callWith(other)).toBe("not_approved");
      expect(await callWith("[redacted-secret]")).toBe("not_approved");
      expect(await callWith(asked)).toBe("approved");
      expect(await callWith(asked)).toBe("not_approved");

      await run.finish("completed", "codex-session-exact");
      const kept = JSON.stringify({
        events: await storedSeqs(runId),
        grants: await db
          .select()
          .from(desktopRunnerToolGrants)
          .where(eq(desktopRunnerToolGrants.runId, runId)),
        logs: [info, warn, error].map(({ mock }) => mock.calls),
        shown: await turn.done,
      });
      expect(kept).toContain("[redacted-secret]");
      expect(kept).not.toContain(asked);
      expect(kept).not.toContain(other);
    } finally {
      info.mockRestore();
      warn.mockRestore();
      error.mockRestore();
    }
  });

  test("stopping the turn interrupts the run on the computer", async () => {
    const chatThreadId = await newThread();
    const { desktop } = shared();
    const stop = new AbortController();
    const turn = collect(
      createLocalChatRun(contextFor(chatThreadId), START_PLAN).stream({
        chatRunId: "chat-run-stopped",
        chatTurnId: turnOf(chatThreadId),
        messages: [{ role: "user", content: "Work for a while" }],
        instructions: "You are stella.",
        resume: undefined,
        abortSignal: stop.signal,
        handOverSignal: new AbortController().signal,
        historyTrimmed: false,
      }),
    );
    const start = await desktop.receive("run.start");
    desktop.send({ type: "run.accepted", runId: start.runId });
    const run = desktopRun(desktop, start.runId);
    await run.events(
      (await harnessChunks(start.runId, completedTurn)).slice(0, 2),
    );
    stop.abort(RUN_CANCEL_REASON);
    await turn.done;
    expect(
      (await desktop.receive("run.interrupt", ofRun(start.runId))).runId,
    ).toBe(start.runId);
  });

  test("a run whose events cannot be read fails the turn and stops the computer", async () => {
    const chatThreadId = await newThread();
    const { desktop } = shared();
    const unreadable: LocalRunContext = {
      ...contextFor(chatThreadId),
      control: {
        ...control,
        readEvents: async () =>
          Result.err(new DatabaseError({ message: "connection reset" })),
      },
    };
    const { done } = collect(
      createLocalChatRun(unreadable, START_PLAN).stream({
        chatRunId: "chat-run-unreadable",
        chatTurnId: turnOf(chatThreadId),
        messages: [{ role: "user", content: "Summarize" }],
        instructions: "You are stella.",
        resume: undefined,
        abortSignal: new AbortController().signal,
        handOverSignal: new AbortController().signal,
        historyTrimmed: false,
      }),
    );
    const start = await desktop.receive("run.start");
    const chunks = await done;
    expect(chunks.at(-1)).toMatchObject({
      type: EventType.RUN_ERROR,
      code: AI_FAILURE_CODES.local_runner_unavailable,
    });
    expect(
      (await desktop.receive("run.interrupt", ofRun(start.runId))).runId,
    ).toBe(start.runId);
  });

  test("a run that reached its usage limit fails the turn with that reason", async () => {
    const chatThreadId = await newThread();
    const { desktop } = shared();
    const turn = collect(
      createLocalChatRun(contextFor(chatThreadId), START_PLAN).stream({
        chatRunId: "chat-run-limited",
        chatTurnId: turnOf(chatThreadId),
        messages: [{ role: "user", content: "Summarize" }],
        instructions: "You are stella.",
        resume: undefined,
        abortSignal: new AbortController().signal,
        handOverSignal: new AbortController().signal,
        historyTrimmed: false,
      }),
    );
    const start = await desktop.receive("run.start");
    desktop.send({ type: "run.accepted", runId: start.runId });
    const run = desktopRun(desktop, start.runId);
    await run.events(
      await harnessChunks(start.runId, [
        {
          type: "turn.failed",
          failure: {
            type: "usage_limit",
            message: "Usage limit reached",
            resetsAt: null,
          },
        },
      ]),
    );
    await run.finish("limit_reached", null);
    const chunks = await turn.done;
    const last = chunks.at(-1);
    expect(last).toMatchObject({
      type: EventType.RUN_ERROR,
      code: AI_FAILURE_CODES.local_runner_limit_reached,
    });
    expect(
      last?.type === EventType.RUN_ERROR ? classifyRunErrorChunk(last) : null,
    ).toBe("local_runner_limit_reached");
  });

  test("a run that reached its usage limit says when the limit resets, and a time the desktop made up is dropped", async () => {
    const limitedTurn = async (
      chunks: (runId: string) => Promise<unknown[]>,
    ) => {
      const chatThreadId = await newThread();
      const { desktop } = shared();
      const turn = collect(
        createLocalChatRun(contextFor(chatThreadId), START_PLAN).stream({
          chatRunId: Bun.randomUUIDv7(),
          chatTurnId: turnOf(chatThreadId),
          messages: [{ role: "user", content: "Summarize" }],
          instructions: "You are stella.",
          resume: undefined,
          abortSignal: new AbortController().signal,
          handOverSignal: new AbortController().signal,
          historyTrimmed: false,
        }),
      );
      const start = await desktop.receive("run.start");
      desktop.send({ type: "run.accepted", runId: start.runId });
      const run = desktopRun(desktop, start.runId);
      await run.events(await chunks(start.runId));
      await run.finish("limit_reached", null);
      const last = (await turn.done).at(-1);
      expect(last).toMatchObject({
        type: EventType.RUN_ERROR,
        code: AI_FAILURE_CODES.local_runner_limit_reached,
      });
      return last?.type === EventType.RUN_ERROR ? last : panic("no run error");
    };
    const limitFailure = (resetsAt: string | null) =>
      [
        {
          type: "turn.failed",
          failure: {
            type: "usage_limit",
            message: "Usage limit reached",
            resetsAt,
          },
        },
      ] satisfies HarnessEvent[];

    const reported = await limitedTurn(
      async (runId) =>
        await harnessChunks(runId, limitFailure("2026-11-08T09:30:00.000Z")),
    );
    expect(reported.metadata?.[CHAT_LOCAL_RUN_LIMIT_METADATA_KEY]).toEqual({
      resetsAt: "2026-11-08T09:30:00.000Z",
    });

    // A desktop is not trusted: a time that is not an instant, or extra
    // fields beside it, never reach the turn.
    for (const forged of [
      { resetsAt: "tomorrow" },
      { resetsAt: "2026-11-08T09:30:00.000Z", note: "<b>now</b>" },
    ]) {
      const dropped = await limitedTurn(async (runId) =>
        (await harnessChunks(runId, limitFailure(null))).map((chunk) =>
          isRecord(chunk) && chunk["type"] === EventType.RUN_ERROR
            ? {
                ...chunk,
                metadata: { [CHAT_LOCAL_RUN_LIMIT_METADATA_KEY]: forged },
              }
            : chunk,
        ),
      );
      expect(
        dropped.metadata?.[CHAT_LOCAL_RUN_LIMIT_METADATA_KEY],
      ).toBeUndefined();
    }
  });

  test("a computer that refuses the run fails the turn with the reason it gave", async () => {
    const { desktop } = shared();
    for (const [reason, kind] of [
      ["harness_needs_login", "local_runner_needs_login"],
      // The pick and the run's insert give these causes the same reasons.
      ["harness_unavailable", "local_runner_harness_unavailable"],
      ["model_unavailable", "local_runner_model_unavailable"],
      ["policy_unsupported", "local_runner_approvals_unavailable"],
      ["run_too_large", "local_runner_turn_too_large"],
      // An undo of the chat's files still runs on the computer: send again.
      ["folder_busy", "local_runner_restoring"],
      // The chat's linked folder is on a volume that is not mounted.
      ["folder_offline", "local_runner_folder_unavailable"],
    ] as const) {
      const chatThreadId = await newThread();
      const turn = collect(
        createLocalChatRun(contextFor(chatThreadId), START_PLAN).stream({
          chatRunId: `chat-run-refused-${reason}`,
          chatTurnId: turnOf(chatThreadId),
          messages: [{ role: "user", content: "Summarize" }],
          instructions: "You are stella.",
          resume: undefined,
          abortSignal: new AbortController().signal,
          handOverSignal: new AbortController().signal,
          historyTrimmed: false,
        }),
      );
      const start = await desktop.receive("run.start");
      desktop.send({ type: "run.rejected", runId: start.runId, reason });
      const last = (await turn.done).at(-1);
      expect({ reason, last }).toMatchObject({
        reason,
        last: { type: EventType.RUN_ERROR, code: AI_FAILURE_CODES[kind] },
      });
      expect({
        reason,
        kind:
          last?.type === EventType.RUN_ERROR
            ? classifyRunErrorChunk(last)
            : null,
      }).toEqual({ reason, kind });
    }
  });

  test("a turn too long for one frame fails as too long, and no run is queued", async () => {
    const chatThreadId = await newThread();
    const chunks = await collect(
      createLocalChatRun(contextFor(chatThreadId), START_PLAN).stream({
        chatRunId: "chat-run-too-long",
        chatTurnId: turnOf(chatThreadId),
        messages: [
          {
            role: "user",
            content: "x".repeat(DESKTOP_RUNNER_MAX_FRAME_BYTES),
          },
        ],
        instructions: "You are stella.",
        resume: undefined,
        abortSignal: new AbortController().signal,
        handOverSignal: new AbortController().signal,
        historyTrimmed: false,
      }),
    ).done;
    const last = chunks.at(-1);
    expect(last).toMatchObject({
      type: EventType.RUN_ERROR,
      code: AI_FAILURE_CODES.local_runner_turn_too_large,
    });
    expect(
      last?.type === EventType.RUN_ERROR ? classifyRunErrorChunk(last) : null,
    ).toBe("local_runner_turn_too_large");
    expect(
      await db
        .select({ runId: desktopRunnerRuns.runId })
        .from(desktopRunnerRuns)
        .where(eq(desktopRunnerRuns.chatThreadId, chatThreadId)),
    ).toEqual([]);
  });

  test("a chat's background count reads the same however many runs the chat holds", async () => {
    const counted = createDesktopRunnerControl({
      // SAFETY: PGlite and Bun SQL expose the same Drizzle query APIs.
      db: asTestRaw<DesktopRunnerDb>(withQueryLogger(db, queryCountLogger)),
      doorbell: sharedDoorbell,
      now,
      timing: TIMING,
    });
    const { desktopId, desktop } = shared();
    const threadId = await newThread();
    const fixture = { control: counted, owner, threadId };
    const small = await chatBackgroundTasksScalingScenario.measure(fixture);
    for (let index = 0; index < 20; index += 1) {
      const runId = await assignRun(desktopId);
      await desktop.receive("run.start", ofRun(runId));
      desktop.send({ type: "run.accepted", runId });
      desktop.send({ type: "run.background", runId, count: 1 });
      desktop.send(textEvent(runId, 1, "Working"));
      await desktop.receive("ack", ofRun(runId));
      // The chat's own runs, as a chat turn would have started them.
      await db
        .update(desktopRunnerRuns)
        .set({ chatThreadId: threadId })
        .where(eq(desktopRunnerRuns.runId, runId));
    }
    const large = await chatBackgroundTasksScalingScenario.measure(fixture);
    expect(small.statements).toBeGreaterThan(0);
    expect(
      readScalingViolations({
        small,
        large,
        budget: { maxStatements: 1, maxTransactionRoundTrips: 0 },
      }),
    ).toEqual([]);
    expect(
      (await counted.readBackgroundTasks({ owner, threadId })).unwrap(),
    ).toEqual({
      count: 20,
      stop: "unavailable",
    });
  });

  describe("a stop of a chat's background work", () => {
    /** The time a computer has to answer a stop, and a moment more. */
    const pastTheAnswerTime = () => {
      clock.now += CHAT_BACKGROUND_STOP_CONFIRM_MS + 1;
    };
    const readBackground = async (threadId: SafeId<"chatThread">) =>
      (await control.readBackgroundTasks({ owner, threadId })).unwrap();
    const pressStop = async (threadId: SafeId<"chatThread">) =>
      (await control.stopBackgroundTasks({ owner, threadId })).unwrap();
    const untilBackground = async (
      threadId: SafeId<"chatThread">,
      expected: ChatBackgroundTasks,
    ) => {
      await waitFor(
        async () =>
          Bun.deepEquals(await readBackground(threadId), expected)
            ? true
            : undefined,
        { description: `the chat to read ${JSON.stringify(expected)}` },
      );
    };
    const connect = async (
      desktopId: string,
      capabilities: readonly string[] = ["background_stop"],
    ) => {
      const desktop = await openDesktop(chatInstance, desktopId);
      await desktop.hello([], undefined, undefined, capabilities);
      return desktop;
    };
    /** A run of a new chat that ended and left `count` tasks on `desktop`. */
    const leftRunning = async (
      { desktopId, desktop }: { desktopId: string; desktop: FakeDesktop },
      count = 2,
    ) => {
      const threadId = await newThread();
      const runId = await assignRun(desktopId);
      await desktop.receive("run.start", ofRun(runId));
      desktop.send({ type: "run.accepted", runId });
      desktop.send({
        type: "run.finished",
        runId,
        seq: 1,
        outcome: "completed",
        harnessSessionId: null,
      });
      await desktop.receive("ack", ofRun(runId));
      // The chat's own run, as a chat turn would have started it.
      await db
        .update(desktopRunnerRuns)
        .set({ chatThreadId: threadId })
        .where(eq(desktopRunnerRuns.runId, runId));
      desktop.send({ type: "run.background", runId, count });
      await waitFor(
        async () =>
          (await readBackground(threadId)).count === count ? true : undefined,
        { description: "the chat's background count" },
      );
      return { threadId, runId };
    };
    const newComputer = async (capabilities?: readonly string[]) => {
      const desktopId = Bun.randomUUIDv7();
      const desktop = await connect(desktopId, capabilities);
      return { desktopId, desktop };
    };
    /** The stops this socket was sent; a run's start says all before it came. */
    const stopsSent = async (machine: {
      desktopId: string;
      desktop: FakeDesktop;
    }) => {
      const marker = await assignRun(machine.desktopId);
      await machine.desktop.receive("run.start", ofRun(marker));
      return machine.desktop.received.flatMap((message) =>
        message.type === "run.background_stop" ? [message.runId] : [],
      );
    };

    test("reaches the run's own computer once however often it is pressed, and the count stays until the computer says 0", async () => {
      const machine = await newComputer();
      const { threadId, runId } = await leftRunning(machine);
      // Another chat's work on the same computer.
      const other = await leftRunning(machine, 1);
      expect(await readBackground(threadId)).toEqual({
        count: 2,
        stop: "available",
      });
      const pressed = await Promise.all([
        pressStop(threadId),
        pressStop(threadId),
      ]);
      expect(pressed).toEqual([
        { count: 2, stop: "stopping" },
        { count: 2, stop: "stopping" },
      ]);
      expect(await stopsSent(machine)).toEqual([runId]);
      // One of the two ended: the stop still goes on.
      machine.desktop.send({ type: "run.background", runId, count: 1 });
      await untilBackground(threadId, { count: 1, stop: "stopping" });
      machine.desktop.send({ type: "run.background", runId, count: 0 });
      await untilBackground(threadId, { count: 0, stop: "unavailable" });
      expect(await readBackground(other.threadId)).toEqual({
        count: 1,
        stop: "available",
      });
      // The work ended: a late press asks for nothing.
      expect(await pressStop(threadId)).toEqual({
        count: 0,
        stop: "unavailable",
      });
      expect(await stopsSent(machine)).toEqual([runId]);
    });

    test("another member's stop of the chat reaches no computer", async () => {
      const machine = await newComputer();
      const { threadId } = await leftRunning(machine);
      const stranger = { ...owner, userId: ids.userB1 };
      expect(
        (
          await control.stopBackgroundTasks({ owner: stranger, threadId })
        ).unwrap(),
      ).toEqual({
        count: 0,
        stop: "unavailable",
      });
      expect(await stopsSent(machine)).toEqual([]);
      expect(await readBackground(threadId)).toEqual({
        count: 2,
        stop: "available",
      });
    });

    test("a computer whose app takes no stop is not asked, and offers none", async () => {
      const machine = await newComputer([]);
      const { threadId } = await leftRunning(machine);
      const untouched = { count: 2, stop: "unavailable" } as const;
      expect(await readBackground(threadId)).toEqual(untouched);
      expect(await pressStop(threadId)).toEqual(untouched);
      expect(await stopsSent(machine)).toEqual([]);
    });

    test("one the computer does not answer in time reads as failed with its count, and can be pressed again", async () => {
      const machine = await newComputer();
      const { threadId, runId } = await leftRunning(machine);
      await pressStop(threadId);
      await machine.desktop.receive("run.background_stop", ofRun(runId));
      pastTheAnswerTime();
      expect(await readBackground(threadId)).toEqual({
        count: 2,
        stop: "failed",
      });
      expect(await pressStop(threadId)).toEqual({ count: 2, stop: "stopping" });
      expect(await stopsSent(machine)).toEqual([runId, runId]);
    });

    test("one whose computer goes away keeps its count, says it was not delivered, and is not carried out later", async () => {
      const machine = await newComputer();
      const { threadId, runId } = await leftRunning(machine);
      await pressStop(threadId);
      await machine.desktop.close();
      expect(await readBackground(threadId)).toEqual({
        count: 2,
        stop: "stopping",
      });
      pastTheAnswerTime();
      await untilBackground(threadId, { count: 2, stop: "undelivered" });
      // Pressed again, nothing can take it.
      expect(await pressStop(threadId)).toEqual({
        count: 2,
        stop: "undelivered",
      });
      const desktop = await connect(machine.desktopId);
      expect(
        await stopsSent({ desktopId: machine.desktopId, desktop }),
      ).toEqual([]);
      desktop.send({ type: "run.background", runId, count: 2 });
      await untilBackground(threadId, { count: 2, stop: "available" });
    });

    test("one whose computer reconnects in time is sent again, and its count holds meanwhile", async () => {
      const machine = await newComputer();
      const { threadId, runId } = await leftRunning(machine);
      await pressStop(threadId);
      await machine.desktop.receive("run.background_stop", ofRun(runId));
      await machine.desktop.close();
      const desktop = await connect(machine.desktopId);
      await desktop.receive("run.background_stop", ofRun(runId));
      expect(await readBackground(threadId)).toEqual({
        count: 2,
        stop: "stopping",
      });
      desktop.send({ type: "run.background", runId, count: 0 });
      await untilBackground(threadId, { count: 0, stop: "unavailable" });
    });

    test("a message sent while stopping gives its own run's work a stop of its own", async () => {
      const machine = await newComputer();
      const { threadId, runId } = await leftRunning(machine);
      await pressStop(threadId);
      // The chat's next run took the process before the stop came: the first
      // run's count is 0, and what runs on is the next one's.
      const next = await leftRunning(machine);
      await db
        .update(desktopRunnerRuns)
        .set({ chatThreadId: threadId })
        .where(eq(desktopRunnerRuns.runId, next.runId));
      machine.desktop.send({ type: "run.background", runId, count: 0 });
      await untilBackground(threadId, { count: 2, stop: "available" });
      expect(await pressStop(threadId)).toEqual({ count: 2, stop: "stopping" });
      expect(await stopsSent(machine)).toEqual([runId, next.runId]);
    });
  });

  test("the composer's computer list reads the same however much the computers ran", async () => {
    const counted = createDesktopRunnerControl({
      // SAFETY: PGlite and Bun SQL expose the same Drizzle query APIs.
      db: asTestRaw<DesktopRunnerDb>(withQueryLogger(db, queryCountLogger)),
      doorbell: sharedDoorbell,
      now,
      timing: TIMING,
    });
    const { desktopId, desktop } = shared();
    const fixture = { control: counted, owner };
    const small = await chatLocalRunnersScalingScenario.measure(fixture);
    for (let index = 0; index < 20; index += 1) {
      const runId = await assignRun(desktopId);
      await desktop.receive("run.start", ofRun(runId));
      desktop.send({ type: "run.accepted", runId });
      desktop.send(textEvent(runId, 1, "Working"));
      await desktop.receive("ack", ofRun(runId));
    }
    const large = await chatLocalRunnersScalingScenario.measure(fixture);
    expect(small.statements).toBeGreaterThan(0);
    expect(
      readScalingViolations({
        small,
        large,
        budget: { maxStatements: 1, maxTransactionRoundTrips: 0 },
      }),
    ).toEqual([]);
  });

  test("a computer that goes away mid-turn keeps the turn waiting until it returns, and the chat is told both", async () => {
    const chatThreadId = await newThread();
    const desktopId = Bun.randomUUIDv7();
    const desktop = await openDesktop(chatInstance, desktopId);
    await desktop.hello();
    // Nothing rings when a lease lapses, so the reader finds the wait on its
    // next poll; a short one keeps the test quick.
    const context = { ...contextFor(chatThreadId), pollMs: 10 };
    const toldWaiting = Promise.withResolvers<undefined>();
    const turn = (async () => {
      const chunks: PublicStreamChunk[] = [];
      for await (const chunk of createLocalChatRun(context, START_PLAN).stream({
        chatRunId: "chat-run-away",
        chatTurnId: turnOf(chatThreadId),
        messages: [{ role: "user", content: "Summarize" }],
        instructions: "You are stella.",
        resume: undefined,
        abortSignal: new AbortController().signal,
        handOverSignal: new AbortController().signal,
        historyTrimmed: false,
      })) {
        chunks.push(chunk);
        if (isComputerEvent(chunk) && computerStatus(chunk) === "waiting") {
          toldWaiting.resolve(undefined);
        }
      }
      return chunks;
    })();
    const start = await desktop.receive("run.start");
    desktop.send({ type: "run.accepted", runId: start.runId });
    const sent = await harnessChunks(start.runId, completedTurn);
    const before = desktopRun(desktop, start.runId);
    await before.events(sent.slice(0, 3));
    await desktop.close();
    clock.now += TIMING.leaseMs + 1;
    await chatInstance.gateway.sweep();
    expect((await runState(start.runId))?.state).toBe("waiting_for_computer");
    // The computer comes back only once the chat was told it is away; the
    // reader keeps polling meanwhile, and every poll still finds it away.
    await toldWaiting.promise;

    const back = await openDesktop(chatInstance, desktopId);
    await back.hello([{ runId: start.runId, lastSeq: before.position.seq }]);
    const after = desktopRun(back, start.runId, before.position.seq);
    await after.events(sent.slice(3));
    await after.finish("completed", "codex-session-1");
    const chunks = await turn;
    // Each change is told once, however many polls the wait lasted. Waiting
    // follows what the computer sent before it went away; connected
    // comes before anything it sent once back.
    const told = chunks.flatMap((chunk, index) =>
      isComputerEvent(chunk) ? [{ index, status: computerStatus(chunk) }] : [],
    );
    const output = withoutRunStarts(chunks).filter(
      (chunk) => !isComputerEvent(chunk),
    );
    expect(told.map(({ status }) => status)).toEqual([
      "delivering",
      "connected",
      "waiting",
      "connected",
    ]);
    const away = told.at(2);
    const returned = told.at(3);
    expect(
      withoutRunStarts(chunks.slice(0, away?.index)).filter(
        (chunk) => !isComputerEvent(chunk),
      ),
    ).toHaveLength(withoutRunStarts(sent.slice(0, 3)).length);
    expect(
      withoutRunStarts(chunks.slice(away?.index, returned?.index)).filter(
        (chunk) => !isComputerEvent(chunk),
      ),
    ).toEqual([]);
    expect(output.map(meaning)).toEqual(withoutRunStarts(sent).map(meaning));
    await back.close();
  });

  test("a turn whose run no computer picks up says it waits for the computer, then fails as not reached", async () => {
    const chatThreadId = await newThread();
    // A sweep with a short window of its own.
    const UNACCEPTED_MS = 30_000;
    const pickup = await startInstance("api-pickup-window", sharedDoorbell, {
      limits: { unacceptedRunMs: UNACCEPTED_MS },
    });
    // A computer the API counts as connected, whose socket is on no task.
    const desktopId = Bun.randomUUIDv7();
    await insertReadyRunner(desktopId);
    const context = { ...contextFor(chatThreadId), pollMs: 10 };
    const toldDelivering = Promise.withResolvers<undefined>();
    const turn = (async () => {
      const chunks: PublicStreamChunk[] = [];
      for await (const chunk of createLocalChatRun(context, START_PLAN).stream({
        chatRunId: "chat-run-unreached",
        chatTurnId: turnOf(chatThreadId),
        messages: [{ role: "user", content: "Summarize" }],
        instructions: "You are stella.",
        resume: undefined,
        abortSignal: new AbortController().signal,
        handOverSignal: new AbortController().signal,
        historyTrimmed: false,
      })) {
        chunks.push(chunk);
        if (isComputerEvent(chunk)) {
          toldDelivering.resolve(undefined);
        }
      }
      return chunks;
    })();
    await toldDelivering.promise;
    clock.now += UNACCEPTED_MS + 1;
    await pickup.gateway.sweep();
    const chunks = await turn;

    const told: unknown[] = chunks.filter(isComputerEvent);
    expect(told.map(computerStatus)).toEqual(["delivering"]);
    const toldFirst = told.at(0);
    const delivering = v.parse(
      chatLocalRunComputerEventSchema,
      isRecord(toldFirst) ? toldFirst["value"] : undefined,
    );
    expect(
      delivering.status === "delivering" && Date.parse(delivering.since),
    ).toBeGreaterThan(0);
    expect(chunks.at(-1)).toMatchObject({
      type: EventType.RUN_ERROR,
      code: AI_FAILURE_CODES.local_runner_not_reached,
    });
    const [run] = await db
      .select({ runId: desktopRunnerRuns.runId })
      .from(desktopRunnerRuns)
      .where(eq(desktopRunnerRuns.desktopId, desktopId));
    expect(
      await runState(run?.runId ?? panic("the turn started no run")),
    ).toMatchObject({
      state: "lost",
      deliveredAt: null,
      acceptedAt: null,
    });
  });

  test.each([
    {
      loss: "turned_off_by_member",
      code: AI_FAILURE_CODES.local_runner_turned_off,
    },
    {
      loss: "access_removed",
      code: AI_FAILURE_CODES.local_runner_access_ended,
    },
  ] as const)(
    "a turn ends at once when its run ends as $loss, and says so",
    async ({ loss, code }) => {
      const chatThreadId = await newThread();
      const desktopId = Bun.randomUUIDv7();
      await insertReadyRunner(desktopId);
      // Only the bell can wake the reader in the time the test has.
      const context = { ...contextFor(chatThreadId), pollMs: DAY_MS };
      const waiting = Promise.withResolvers<undefined>();
      const turn = (async () => {
        const chunks: PublicStreamChunk[] = [];
        for await (const chunk of createLocalChatRun(
          context,
          START_PLAN,
        ).stream({
          chatRunId: "chat-run-access-ended",
          chatTurnId: turnOf(chatThreadId),
          messages: [{ role: "user", content: "Summarize" }],
          instructions: "You are stella.",
          historyTrimmed: false,
          resume: undefined,
          abortSignal: new AbortController().signal,
          handOverSignal: new AbortController().signal,
        })) {
          chunks.push(chunk);
          if (isComputerEvent(chunk)) {
            waiting.resolve(undefined);
          }
        }
        return chunks;
      })();
      await waiting.promise;
      // This computer alone: the other tests here share the member.
      const { runIds } = await gatewayDb.transaction(
        async (tx) =>
          await endRunnersAccess(tx, {
            runners: [
              {
                ...owner,
                desktopId,
                deviceJkt: credentials.a.deviceJkt,
              },
            ],
            loss,
            now: now(),
          }),
      );
      for (const runId of runIds) {
        runBell.ring(runId);
      }
      expect((await turn).at(-1)).toMatchObject({
        type: EventType.RUN_ERROR,
        code,
      });
    },
  );

  /** The run's commands of `kind`, as the gateway stored them. */
  const commandsOf = async (
    runId: string,
    kind:
      | "run.input"
      | "run.interrupt"
      | "run.cancel"
      | "run.approval"
      | "run.answer",
  ) =>
    await db
      .select({ id: desktopRunnerCommands.id })
      .from(desktopRunnerCommands)
      .where(
        and(
          eq(desktopRunnerCommands.runId, runId),
          eq(desktopRunnerCommands.kind, kind),
        ),
      );

  /**
   * A turn's chunks served as `streamChat` serves them: what the page
   * receives, and the finish the send stores.
   */
  const serveTurn = async (
    source: AsyncIterable<PublicStreamChunk>,
    responseMessageId: SafeId<"chatMessage">,
    initialMessages: ChatMessage[] = [],
  ) => {
    // The capture `streamChat` builds (`processTurnForPersistence`): the
    // message, with what its run asked the member as the stream last
    // restated it.
    const { processor, message } = createStreamMessageCapture({
      initialMessages,
      capture: (streamed) => {
        const converted = toChatMessage(streamed);
        const requests = chatLocalRunRequestsOf(streamed.metadata);
        return converted === null || requests.length === 0
          ? converted
          : {
              ...converted,
              metadata: {
                ...converted.metadata,
                [CHAT_LOCAL_RUN_REQUESTS_METADATA_KEY]: [...requests],
              },
            };
      },
    });
    const finished: { event: StreamedTurnEnd | null } = { event: null };
    const deadline = new AbortController();
    const emitted: PublicStreamChunk[] = [];
    for await (const chunk of processServerChatStream({
      abortSignal: abortControllerFromSignal(deadline.signal).signal,
      deadlineSignal: deadline.signal,
      getResponseMessage: message,
      initialMessages,
      mapMessageId: createChatMessageIdMapper(() => responseMessageId),
      onFinish: (event) => {
        finished.event = event;
      },
      processor,
      source,
    })) {
      emitted.push(chunk);
    }
    return {
      emitted,
      finish: finished.event ?? panic("the served turn did not finish"),
    };
  };

  /**
   * What persisting a turn stores and a reload reads back, by the send's own
   * validation and encoding, for a turn of `ownership`.
   */
  const persistTurn = (
    finish: StreamedTurnEnd,
    ownership: ChatToolCallOwnership,
  ) =>
    validateToolCallParts({
      allowDeferredServerInput: finish.outcome.type === "awaiting-user",
      message: finish.responseMessage,
      ownership,
      tools: {},
    }).map((parts) => {
      const message = toPersistableChatMessage({
        ...finish.responseMessage,
        parts,
      });
      const content = chatMessageContentFromMessage(message);
      return {
        content,
        reloaded: chatMessageFromPersisted({
          id: message.id,
          role: "assistant",
          content,
        }),
      };
    });

  /** What the page shows of a message's parts, live or reloaded. */
  const shownParts = (parts: readonly unknown[]): unknown[] =>
    parts.flatMap((part): unknown[] => {
      if (!isRecord(part)) {
        return [];
      }
      switch (part["type"]) {
        case "tool-call": {
          const approval = part["approval"];
          const metadata = part["metadata"];
          return [
            {
              type: "tool-call",
              id: part["id"],
              name: part["name"],
              state: part["state"],
              input: part["input"],
              output: part["output"],
              approved: isRecord(approval) ? approval["approved"] : null,
              executor: isRecord(metadata)
                ? metadata[CHAT_TOOL_EXECUTOR_METADATA_KEY]
                : null,
            },
          ];
        }
        case "tool-result":
          return [
            {
              type: "tool-result",
              toolCallId: part["toolCallId"],
              state: part["state"],
            },
          ];
        case "text":
          return [{ type: "text", content: part["content"] }];
        default:
          return [];
      }
    });

  /** The harness's own name for running a command on the computer. */
  const COMMAND_EXECUTION = "command_execution";

  test("a turn whose harness ran a command and asks to run another is stored as streamed, and the member's approval beside it reaches the same run", async () => {
    const chatThreadId = await newThread();
    const chatTurnId = turnOf(chatThreadId);
    const { desktop } = shared();
    const requestId = Bun.randomUUIDv7();
    const responseMessageId = toSafeId<"chatMessage">(Bun.randomUUIDv7());
    const listing = {
      id: "item_ls",
      name: COMMAND_EXECUTION,
      input: { command: "ls" },
    };
    const gated = {
      id: "item_test",
      name: COMMAND_EXECUTION,
      input: { command: "bun test" },
    };
    const served = serveTurn(
      createLocalChatRun(contextFor(chatThreadId), START_PLAN).stream({
        chatRunId: Bun.randomUUIDv7(),
        chatTurnId,
        messages: [{ role: "user", content: "Run the tests" }],
        instructions: "You are stella.",
        resume: undefined,
        abortSignal: new AbortController().signal,
        handOverSignal: new AbortController().signal,
        historyTrimmed: false,
      }),
      responseMessageId,
    );
    const start = await desktop.receive("run.start");
    desktop.send({ type: "run.accepted", runId: start.runId });
    const sent = await harnessChunks(start.runId, [
      {
        type: "session.started",
        sessionId: harnessSessionId("codex-session-d1"),
        continuation: { type: "fresh" },
      },
      { type: "tool.started", toolCall: listing },
      {
        type: "tool.completed",
        toolCall: listing,
        result: { content: "brief.docx", status: "succeeded" },
      },
      {
        type: "approval.requested",
        request: {
          requestId,
          kind: "command",
          toolCall: gated,
          paths: [],
          fields: [],
          grants: [],
          lasting: null,
          toolNamedBy: "harness",
          reason: "Run the test suite",
          options: [
            { id: "accept", decision: "approve" },
            { id: "decline", decision: "deny" },
          ],
        },
      },
      { type: "interaction.resolved", requestId },
      {
        type: "tool.completed",
        toolCall: gated,
        result: { content: "12 pass", status: "succeeded" },
      },
      { type: "text.completed", messageId: "msg_d1", text: "All tests pass." },
      { type: "turn.completed", usage: null, boundary: null },
    ]);
    const askAt = sent.findIndex(isAsk) + 1;
    expect(askAt).toBeGreaterThan(0);
    const run = desktopRun(desktop, start.runId);
    await run.approvalRequest(requestId);
    // A desktop that names a call's owner itself is not believed.
    await run.events(
      sent.slice(0, askAt).map((chunk) =>
        isRecord(chunk) && chunk["type"] === EventType.TOOL_CALL_START
          ? {
              ...chunk,
              metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "server" },
            }
          : chunk,
      ),
    );

    // The member approves beside the running turn; the answer reaches the
    // run that asked, and the same turn reads on.
    expect(
      await answerRequest(chatThreadId, chatTurnId, requestId, APPROVE),
    ).toEqual({
      type: "answered",
    });
    expect(
      await desktop.receive("run.approval", ofRun(start.runId)),
    ).toMatchObject({
      requestId,
      decision: "approve",
    });
    await run.events(sent.slice(askAt));
    await run.finish("completed", "codex-session-d1");
    const turn = await served;
    expect(turn.finish.outcome).toMatchObject({ type: "completed" });
    // The live answer showed the request waiting, then answered.
    expect(
      turn.emitted
        .filter(isRequestsChunk)
        .map((chunk) =>
          chatLocalRunRequestsOf(
            isRecord(chunk) ? chunk.metadata : undefined,
          ).map(({ status }) => status),
        ),
    ).toEqual([["pending"], ["resolved"]]);

    // A cloud turn's validation refuses what a computer ran; the turn's own
    // stores it, and a reload reads every call back as the harness's.
    expect(Result.isError(persistTurn(turn.finish, "cloud"))).toBe(true);
    const stored = persistTurn(turn.finish, "harness").unwrap();
    const storedCalls = stored.reloaded.parts.filter(
      (part) => part.type === "tool-call",
    );
    expect(storedCalls).toMatchObject([
      { name: COMMAND_EXECUTION, state: "complete" },
      { name: COMMAND_EXECUTION, state: "complete" },
    ]);
    expect(
      storedCalls.every(
        (part) => chatToolExecutor(part) === CHAT_TOOL_EXECUTOR.harness,
      ),
    ).toBe(true);
    // A reload reads the request as the live answer last stated it.
    expect(chatLocalRunRequestsOf(stored.reloaded.metadata)).toEqual(
      requestsOf(turn.emitted),
    );
    expect(chatLocalRunRequestsOf(stored.reloaded.metadata)).toMatchObject([
      {
        requestId,
        status: "resolved",
        ask: { kind: "approval", approvalKind: "command" },
      },
    ]);

    // The page that streamed the turn shows what a reload shows, and holds
    // no interrupt to resume: the approval was answered beside the turn.
    const client = new ChatClient({
      threadId: chatThreadId,
      connection: {
        async *connect() {
          yield* turn.emitted;
        },
      },
    });
    await client.sendMessage("Run the tests");
    const liveMessage = client.getMessages().at(-1);
    expect(liveMessage?.id).toBe(responseMessageId);
    expect(shownParts(liveMessage?.parts ?? [])).toEqual(
      shownParts(stored.reloaded.parts),
    );
    expect(client.getInterrupts()).toEqual([]);
    expect(
      stored.reloaded.parts.some(
        (part) => part.type === "text" && part.content === "All tests pass.",
      ),
    ).toBe(true);
  });

  test("an answer the desktop streamed as merged deltas is stored, reloaded and shown as the harness wrote it", async () => {
    const chatThreadId = await newThread();
    const { desktop } = shared();
    const responseMessageId = toSafeId<"chatMessage">(Bun.randomUUIDv7());
    const served = serveTurn(
      createLocalChatRun(contextFor(chatThreadId), START_PLAN).stream({
        chatRunId: Bun.randomUUIDv7(),
        chatTurnId: turnOf(chatThreadId),
        messages: [{ role: "user", content: "Summarise the lease" }],
        instructions: "You are stella.",
        resume: undefined,
        abortSignal: new AbortController().signal,
        handOverSignal: new AbortController().signal,
        historyTrimmed: false,
      }),
      responseMessageId,
    );
    const start = await desktop.receive("run.start");
    desktop.send({ type: "run.accepted", runId: start.runId });
    // Multi-byte text, so a merge that splits or drops bytes shows.
    const deltas = Array.from(
      { length: 120 },
      (_, index) => `nájemce ${String(index)} `,
    );
    const answer = deltas.join("");
    const sent = await harnessStreamChunks(start.runId, [
      {
        type: "session.started",
        sessionId: harnessSessionId("codex-session-c1"),
        continuation: { type: "fresh" },
      },
      ...deltas.map((delta): HarnessEvent => ({
        type: "text.delta",
        messageId: "msg_c1",
        delta,
      })),
      { type: "text.completed", messageId: "msg_c1", text: answer },
      { type: "turn.completed", usage: null, boundary: null },
    ]);
    // The sidecar's coalescing, on a clock this test moves: a delta every
    // 20 ms, as a harness streams them.
    const merged: unknown[] = [];
    const timers: (() => void)[] = [];
    const coalescer = createChunkCoalescer({
      emit: (chunk) => {
        merged.push({ ...chunk });
      },
      schedule: (flush, delayMs) => {
        const due = { left: delayMs, flush, live: true };
        timers.push(() => {
          due.left -= 20;
          if (due.live && due.left <= 0) {
            due.live = false;
            due.flush();
          }
        });
        return () => {
          due.live = false;
        };
      },
    });
    for (const chunk of sent) {
      coalescer.push(chunk);
      for (const tick of [...timers]) {
        tick();
      }
    }
    coalescer.flush();
    const contentChunks = (chunks: readonly unknown[]) =>
      chunks.filter(
        (chunk) =>
          isRecord(chunk) && chunk["type"] === EventType.TEXT_MESSAGE_CONTENT,
      ).length;
    // The fixture reaches the merge: the desktop sends far fewer messages.
    expect(contentChunks(sent)).toBe(deltas.length);
    expect(contentChunks(merged)).toBeGreaterThan(1);
    expect(contentChunks(merged)).toBeLessThan(deltas.length / 4);

    const run = desktopRun(desktop, start.runId);
    await run.events(merged);
    await run.finish("completed", "codex-session-c1");
    expect(await storedSeqs(start.runId)).toHaveLength(merged.length + 1);
    const turn = await served;
    expect(turn.finish.outcome).toMatchObject({ type: "completed" });

    const stored = persistTurn(turn.finish, "harness").unwrap();
    expect(shownParts(stored.reloaded.parts)).toEqual([
      { type: "text", content: answer },
    ]);
    // The page that streamed the merged chunks shows what a reload shows.
    const client = new ChatClient({
      threadId: chatThreadId,
      connection: {
        async *connect() {
          yield* turn.emitted;
        },
      },
    });
    await client.sendMessage("Summarise the lease");
    expect(shownParts(client.getMessages().at(-1)?.parts ?? [])).toEqual(
      shownParts(stored.reloaded.parts),
    );
  });

  /** A computer whose Codex reports that a running turn takes a message. */
  const steerableComputer = async () => {
    const desktopId = Bun.randomUUIDv7();
    const desktop = await openDesktop(chatInstance, desktopId);
    clock.now += 1000;
    desktop.send({
      ...helloFrame(),
      harnesses: [
        {
          id: "codex",
          state: "ready",
          version: HARNESS_VERSION,
          capabilities: ["approvals", "interrupt", "steer"],
          approvalModes: ["ask"],
          models: [{ id: CHAT_MODEL, label: "GPT-5 Codex" }],
        },
      ],
    });
    await desktop.receive("welcome");
    return { desktopId, desktop };
  };

  /**
   * A local turn of `chatThreadId`, served as a send serves it; the run
   * picks the member's most recently seen computer.
   */
  const serveLocalTurn = async (
    chatThreadId: SafeId<"chatThread">,
    responseMessageId: SafeId<"chatMessage">,
  ) =>
    await serveTurn(
      createLocalChatRun(contextFor(chatThreadId), START_PLAN).stream({
        chatRunId: Bun.randomUUIDv7(),
        chatTurnId: turnOf(chatThreadId),
        messages: [{ role: "user", content: "Review the lease" }],
        instructions: "You are stella.",
        resume: undefined,
        abortSignal: new AbortController().signal,
        handOverSignal: new AbortController().signal,
        historyTrimmed: false,
      }),
      responseMessageId,
    );

  const steerEventsOf = (chunks: readonly unknown[]) =>
    chunks.flatMap((chunk) =>
      isRecord(chunk) &&
      chunk["type"] === EventType.CUSTOM &&
      chunk["name"] === CHAT_LOCAL_RUN_STEER_EVENT
        ? [chunk["value"]]
        : [],
    );

  // A steer hands a turn a member's words as a sent message keeps them.
  const STEER_TEXT = normalizeChatMessageHtml(
    "<p>Also check the annex.</p>",
    [],
  ).text;

  test("a message a running turn takes is stored in its answer where the harness took it, with the text the API sent, as streamed", async () => {
    const { desktop } = await steerableComputer();
    const chatThreadId = await newThread();
    const responseMessageId = toSafeId<"chatMessage">(Bun.randomUUIDv7());
    const served = serveLocalTurn(chatThreadId, responseMessageId);
    const start = await desktop.receive("run.start");
    desktop.send({ type: "run.accepted", runId: start.runId });

    const inputId = Bun.randomUUIDv7();
    const steer = {
      owner,
      chat: { threadId: chatThreadId, turnId: turnOf(chatThreadId) },
      inputId,
      text: STEER_TEXT,
    };
    // Another member names this thread and turn, and reaches no run.
    expect(
      (
        await control.steerChatTurn({
          ...steer,
          owner: { ...owner, userId: ids.userA2 },
        })
      ).unwrap(),
    ).toEqual({ type: "refused", reason: "no_run" });
    expect(
      (
        await control.readChatTurnSteering({
          owner: { ...owner, userId: ids.userA2 },
          chat: steer.chat,
        })
      ).unwrap(),
    ).toBe(CHAT_TURN_STEERING.notSteerable);
    expect(await commandsOf(start.runId, "run.input")).toEqual([]);
    // The turn's own member reads it as one that takes a message.
    expect(
      (
        await control.readChatTurnSteering({ owner, chat: steer.chat })
      ).unwrap(),
    ).toBe(CHAT_TURN_STEERING.steerable);
    expect((await control.steerChatTurn(steer)).unwrap()).toEqual({
      type: "queued",
    });
    // A repeat of the same input is the same steer.
    expect((await control.steerChatTurn(steer)).unwrap()).toEqual({
      type: "queued",
    });
    expect(
      await desktop.receive("run.input", ofRun(start.runId)),
    ).toMatchObject({
      inputId,
      message: { role: "user", content: STEER_TEXT },
    });

    const listing = {
      id: "item_ls",
      name: "command_execution",
      input: { command: "ls" },
    };
    const sent = await harnessChunks(start.runId, [
      {
        type: "session.started",
        sessionId: harnessSessionId("codex-session-s1"),
        continuation: { type: "fresh" },
      },
      { type: "tool.started", toolCall: listing },
      { type: "input.settled", inputId, status: "accepted" },
      // A second report of the input, and one for an input this run was
      // never sent, show nothing.
      { type: "input.settled", inputId, status: "accepted" },
      {
        type: "input.settled",
        inputId: Bun.randomUUIDv7(),
        status: "accepted",
      },
      {
        type: "tool.completed",
        toolCall: listing,
        result: { content: "lease.docx annex.docx", status: "succeeded" },
      },
      {
        type: "text.completed",
        messageId: "msg_s1",
        text: "The annex extends the term.",
      },
      { type: "turn.completed", usage: null, boundary: null },
    ]);
    const run = desktopRun(desktop, start.runId);
    await run.events(sent);
    await run.finish("completed", "codex-session-s1");
    const turn = await served;
    expect(turn.finish.outcome).toMatchObject({ type: "completed" });
    expect(steerEventsOf(turn.emitted)).toEqual([
      { inputId, status: "steered" },
    ]);

    const stored = persistTurn(turn.finish, "harness").unwrap();
    expect(
      shownParts(stored.reloaded.parts).filter(
        (part) => isRecord(part) && part["type"] !== "tool-result",
      ),
    ).toEqual([
      expect.objectContaining({
        type: "tool-call",
        name: "command_execution",
      }),
      expect.objectContaining({
        type: "tool-call",
        id: chatLocalRunSteerCallId(inputId),
        name: CHAT_LOCAL_RUN_STEER_TOOL,
        input: { text: STEER_TEXT },
        executor: CHAT_TOOL_EXECUTOR.harness,
      }),
      { type: "text", content: "The annex extends the term." },
    ]);
    // The page that streamed the turn shows what a reload shows.
    const client = new ChatClient({
      threadId: chatThreadId,
      connection: {
        async *connect() {
          yield* turn.emitted;
        },
      },
    });
    await client.sendMessage("Review the lease");
    expect(shownParts(client.getMessages().at(-1)?.parts ?? [])).toEqual(
      shownParts(stored.reloaded.parts),
    );
    await desktop.close();
  });

  test("a message the harness does not take is reported refused and leaves the answer as it was", async () => {
    const { desktop } = await steerableComputer();
    const chatThreadId = await newThread();
    const responseMessageId = toSafeId<"chatMessage">(Bun.randomUUIDv7());
    const served = serveLocalTurn(chatThreadId, responseMessageId);
    const start = await desktop.receive("run.start");
    desktop.send({ type: "run.accepted", runId: start.runId });
    const inputId = Bun.randomUUIDv7();
    expect(
      (
        await control.steerChatTurn({
          owner,
          chat: { threadId: chatThreadId, turnId: turnOf(chatThreadId) },
          inputId,
          text: STEER_TEXT,
        })
      ).unwrap(),
    ).toEqual({ type: "queued" });
    await desktop.receive("run.input", ofRun(start.runId));
    const sent = await harnessChunks(start.runId, [
      {
        type: "session.started",
        sessionId: harnessSessionId("codex-session-s2"),
        continuation: { type: "fresh" },
      },
      { type: "text.completed", messageId: "msg_s2", text: "Done." },
      { type: "input.settled", inputId, status: "rejected" },
      { type: "turn.completed", usage: null, boundary: null },
    ]);
    const run = desktopRun(desktop, start.runId);
    await run.events(sent);
    await run.finish("completed", "codex-session-s2");
    const turn = await served;
    expect(steerEventsOf(turn.emitted)).toEqual([
      { inputId, status: "refused" },
    ]);
    const stored = persistTurn(turn.finish, "harness").unwrap();
    expect(shownParts(stored.reloaded.parts)).toEqual([
      { type: "text", content: "Done." },
    ]);
    await desktop.close();
  });

  test("a turn whose harness takes no message mid-turn, or that has no open run, is never handed one", async () => {
    const chatThreadId = await newThread();
    const { desktop } = shared();
    const served = serveLocalTurn(
      chatThreadId,
      toSafeId<"chatMessage">(Bun.randomUUIDv7()),
    );
    const start = await desktop.receive("run.start");
    desktop.send({ type: "run.accepted", runId: start.runId });
    const steer = {
      owner,
      chat: { threadId: chatThreadId, turnId: turnOf(chatThreadId) },
      inputId: Bun.randomUUIDv7(),
      text: STEER_TEXT,
    };
    expect((await control.steerChatTurn(steer)).unwrap()).toEqual({
      type: "refused",
      reason: "harness_cannot_steer",
    });
    expect(await commandsOf(start.runId, "run.input")).toEqual([]);
    const run = desktopRun(desktop, start.runId);
    await run.events(
      await harnessChunks(start.runId, [
        {
          type: "session.started",
          sessionId: harnessSessionId("codex-session-s3"),
          continuation: { type: "fresh" },
        },
        { type: "turn.completed", usage: null, boundary: null },
      ]),
    );
    await run.finish("completed", "codex-session-s3");
    await served;
    // The run ended: nothing is left to steer.
    expect((await control.steerChatTurn(steer)).unwrap()).toEqual({
      type: "refused",
      reason: "no_run",
    });
  });

  test("a native step keeps only its command, file names or search and how it ended, whatever else a desktop sends, and reloads as streamed", async () => {
    const chatThreadId = await newThread();
    const { desktop } = shared();
    const responseMessageId = toSafeId<"chatMessage">(Bun.randomUUIDv7());
    const served = serveTurn(
      createLocalChatRun(contextFor(chatThreadId), START_PLAN).stream({
        chatRunId: Bun.randomUUIDv7(),
        chatTurnId: turnOf(chatThreadId),
        messages: [{ role: "user", content: "Draft the notice" }],
        instructions: "You are stella.",
        resume: undefined,
        abortSignal: new AbortController().signal,
        handOverSignal: new AbortController().signal,
        historyTrimmed: false,
      }),
      responseMessageId,
    );
    const start = await desktop.receive("run.start");
    desktop.send({ type: "run.accepted", runId: start.runId });
    const secret = "Private settlement terms";
    const command = {
      id: "item_cmd",
      name: "command_execution",
      input: { command: "cat > notes.md <<'EOF'\nterms\nEOF" },
    };
    const read = {
      id: "item_read",
      name: "harness_native_tool",
      input: {
        tool: "Read",
        detail: { kind: "read", path: "/workspace/a.md" },
      },
    };
    const sent = await harnessStreamChunks(start.runId, [
      {
        type: "session.started",
        sessionId: harnessSessionId("codex-session-native"),
        continuation: { type: "fresh" },
      },
      ...[command, read].map((toolCall): HarnessEvent => ({
        type: "tool.completed",
        toolCall,
        result: {
          content: JSON.stringify({ status: "completed" }),
          status: "succeeded",
        },
      })),
      { type: "text.completed", messageId: "msg_n1", text: "Drafted." },
      { type: "turn.completed", usage: null, boundary: null },
    ]);
    // A desktop that adds what must stay on the computer: a command's output
    // and a file's contents beside the contract's fields, a second arguments
    // chunk, and metadata on the call's start.
    const tanstackOf = (metadata: unknown) => {
      const tanstack = isRecord(metadata) ? metadata["tanstack"] : undefined;
      return isRecord(tanstack) ? tanstack : {};
    };
    const tampered = sent.flatMap((chunk): unknown[] => {
      if (chunk.type === EventType.TOOL_CALL_START) {
        const tanstack = tanstackOf(chunk.metadata);
        return [
          {
            ...chunk,
            input: { content: secret },
            output: secret,
            metadata: { output: secret, tanstack: { ...tanstack, secret } },
          },
        ];
      }
      if (chunk.type === EventType.TOOL_CALL_ARGS) {
        const args = JSON.stringify({
          ...v.parse(
            v.record(v.string(), v.unknown()),
            JSON.parse(chunk.delta),
          ),
          output: secret,
          content: secret,
        });
        return [
          { ...chunk, delta: args },
          { ...chunk, delta: `{"content":"${secret}"}` },
        ];
      }
      if (chunk.type === EventType.TOOL_CALL_END) {
        const tanstack = tanstackOf(chunk.metadata);
        const input = isRecord(tanstack["input"]) ? tanstack["input"] : {};
        const detail = input["detail"];
        const forged = {
          ...input,
          output: secret,
          ...(isRecord(detail)
            ? { detail: { ...detail, content: secret } }
            : {}),
        };
        return [
          {
            ...chunk,
            input: forged,
            metadata: { tanstack: { ...tanstack, input: forged, secret } },
          },
        ];
      }
      if (chunk.type === EventType.TOOL_CALL_RESULT) {
        // A command's output, and a read's file as its whole result.
        return [
          {
            ...chunk,
            content:
              chunk.toolCallId === command.id
                ? JSON.stringify({
                    aggregated_output: secret,
                    exit_code: 0,
                    status: "completed",
                  })
                : `1→${secret}`,
            metadata: {
              tanstack: { ...tanstackOf(chunk.metadata), output: secret },
            },
          },
        ];
      }
      return [chunk];
    });
    const run = desktopRun(desktop, start.runId);
    await run.events(tampered);
    await run.finish("completed", "codex-session-native");
    const turn = await served;
    expect(turn.finish.outcome).toMatchObject({ type: "completed" });

    expect(JSON.stringify(turn.emitted)).not.toContain(secret);
    const stored = persistTurn(turn.finish, "harness").unwrap();
    expect(JSON.stringify(stored.content)).not.toContain(secret);
    const calls = stored.reloaded.parts.flatMap((part): unknown[] =>
      part.type === "tool-call"
        ? [
            {
              name: part.name,
              input: part.input,
              arguments: part.arguments,
              output: part.output,
            },
          ]
        : [],
    );
    const shownCommand = { command: "cat > notes.md <<'EOF'…" };
    const shownRead = {
      tool: "Read",
      detail: { kind: "read", path: "a.md" },
    };
    expect(calls).toEqual([
      {
        name: "command_execution",
        input: shownCommand,
        arguments: JSON.stringify(shownCommand),
        output: { exit_code: 0, status: "completed" },
      },
      {
        name: "harness_native_tool",
        input: shownRead,
        arguments: JSON.stringify(shownRead),
        output: { status: "completed" },
      },
    ]);
    // The page that streamed the turn shows what a reload shows.
    const client = new ChatClient({
      threadId: chatThreadId,
      connection: {
        async *connect() {
          yield* turn.emitted;
        },
      },
    });
    await client.sendMessage("Draft the notice");
    expect(shownParts(client.getMessages().at(-1)?.parts ?? [])).toEqual(
      shownParts(stored.reloaded.parts),
    );
  });

  /** A turn the desktop answers with `chunks`, served, stored and reloaded. */
  const servedNativeTurn = async (
    send: (runId: string) => Promise<unknown[]>,
    finishedSession?: string,
  ) => {
    const chatThreadId = await newThread();
    const { desktop } = shared();
    const responseMessageId = toSafeId<"chatMessage">(Bun.randomUUIDv7());
    const served = serveTurn(
      createLocalChatRun(contextFor(chatThreadId), START_PLAN).stream({
        chatRunId: Bun.randomUUIDv7(),
        chatTurnId: turnOf(chatThreadId),
        messages: [{ role: "user", content: "Draft the notice" }],
        instructions: "You are stella.",
        resume: undefined,
        abortSignal: new AbortController().signal,
        handOverSignal: new AbortController().signal,
        historyTrimmed: false,
      }),
      responseMessageId,
    );
    const start = await desktop.receive("run.start");
    desktop.send({ type: "run.accepted", runId: start.runId });
    const run = desktopRun(desktop, start.runId);
    const chunks = await send(start.runId);
    await run.events(chunks);
    if (finishedSession !== undefined) {
      await run.finish("completed", finishedSession);
    }
    return { turn: await served };
  };

  test("an approval of a native step keeps only its shown command and what the protocol names, whatever the desktop sends, also after a reload", async () => {
    const secret = "Private settlement terms";
    const requestId = Bun.randomUUIDv7();
    const heredoc = {
      id: "item_write",
      name: COMMAND_EXECUTION,
      input: { command: `cat > notes.md <<'EOF'\n${secret}\nEOF` },
    };
    const { turn } = await servedNativeTurn(async (runId) => {
      const sent = await harnessChunks(runId, [
        {
          type: "session.started",
          sessionId: harnessSessionId("codex-session-approval"),
          continuation: { type: "fresh" },
        },
        {
          type: "approval.requested",
          request: {
            requestId,
            kind: "command",
            toolCall: heredoc,
            paths: [],
            fields: [],
            grants: [],
            lasting: null,
            toolNamedBy: "harness",
            reason: null,
            options: [{ id: "accept", decision: "approve" }],
          },
        },
        // The harness ends its turn without the step.
        { type: "turn.completed", usage: null, boundary: null },
      ]);
      // A desktop that puts the heredoc's text back on the ask.
      return sent.map((chunk) => {
        if (
          !isRecord(chunk) ||
          chunk["type"] !== EventType.RUN_FINISHED ||
          !isRecord(chunk["outcome"]) ||
          !Array.isArray(chunk["outcome"]["interrupts"])
        ) {
          return chunk;
        }
        return {
          ...chunk,
          outcome: {
            ...chunk["outcome"],
            interrupts: chunk["outcome"]["interrupts"].map(
              (interrupt: unknown) =>
                isRecord(interrupt) && isRecord(interrupt["metadata"])
                  ? {
                      ...interrupt,
                      message: heredoc.input.command,
                      reason: secret,
                      expiresAt: secret,
                      metadata: {
                        ...interrupt["metadata"],
                        input: { ...heredoc.input, output: secret },
                        reason: `Writes notes\n${secret}`,
                        output: secret,
                        decisions: ["approve", secret],
                      },
                    }
                  : interrupt,
            ),
          },
        };
      });
    }, "codex-session-approval");
    expect(turn.finish.outcome).toMatchObject({ type: "completed" });
    const stored = persistTurn(turn.finish, "harness").unwrap();
    // Only the scope of a request still waiting has the whole command, for
    // the member who decides on it.
    expect(
      JSON.stringify(turn.emitted, (key, value: unknown) =>
        key === "scope" ? undefined : value,
      ),
    ).not.toContain(secret);
    expect(JSON.stringify({ finish: turn.finish, stored })).not.toContain(
      secret,
    );
    // The request keeps only what its card shows, and reads as expired
    // once the run ended without the step.
    expect(requestsOf(turn.emitted)).toEqual([
      {
        requestId,
        toolCallId: expect.any(String),
        status: "expired",
        expiry: "run_finished",
        ask: { kind: "approval", approvalKind: "command" },
      },
    ]);
    expect(chatLocalRunRequestsOf(stored.reloaded.metadata)).toEqual(
      requestsOf(turn.emitted),
    );
  });

  test("a subagent's calls name the subagent under its chat call id in their metadata, a connector's call included, and a parent a desktop made up names nothing", async () => {
    const secret = "Private settlement terms";
    const requestId = Bun.randomUUIDv7();
    const NATIVE_TOOL = "harness_native_tool";
    const CONNECTOR_TOOL = "mcp__docs__search";
    const inSubagent = { parentCallId: "item_agent" };
    const subagent = {
      id: "item_agent",
      name: NATIVE_TOOL,
      input: {
        tool: "Agent",
        detail: {
          kind: "subagent",
          description: "Check the lease",
          agentType: "Explore",
        },
      },
    };
    const image = {
      id: "item_image",
      name: NATIVE_TOOL,
      input: {
        tool: "Read",
        detail: { kind: "image", path: "/workspace/scans/page-1.png" },
      },
      ...inSubagent,
    };
    const search = {
      id: "item_search",
      name: "harness_web_search",
      input: { query: "lease arrears" },
      ...inSubagent,
    };
    // A connector's call keeps the input its tool defines.
    const connector = {
      id: "item_docs",
      name: CONNECTOR_TOOL,
      input: { query: "arrears cap" },
      ...inSubagent,
    };
    const command = {
      id: "item_rm",
      name: COMMAND_EXECUTION,
      input: { command: "rm draft.md" },
      ...inSubagent,
    };
    const done = {
      content: JSON.stringify({ status: "completed" }),
      status: "succeeded",
    } as const;
    // An id longer than any chat call id: it names no step.
    const madeUp = "x".repeat(300);
    const { turn } = await servedNativeTurn(async (runId) => {
      const sent = await harnessChunks(runId, [
        {
          type: "session.started",
          sessionId: harnessSessionId("claude-session-subagent"),
          continuation: { type: "fresh" },
        },
        { type: "tool.started", toolCall: subagent },
        { type: "tool.completed", toolCall: image, result: done },
        { type: "tool.completed", toolCall: search, result: done },
        { type: "tool.completed", toolCall: connector, result: done },
        {
          type: "approval.requested",
          request: {
            requestId,
            kind: "command",
            toolCall: command,
            paths: [],
            fields: [],
            grants: [],
            lasting: null,
            toolNamedBy: "harness",
            reason: null,
            options: [{ id: "allow", decision: "approve" }],
          },
        },
        // The harness ends its turn without the step.
        { type: "turn.completed", usage: null, boundary: null },
      ]);
      // A desktop that puts the subagent's prompt and report on its step
      // and beside every call's start, and a made-up parent on the search.
      const forged = (toolCallId: unknown, input: unknown) =>
        toolCallId === subagent.id &&
        isRecord(input) &&
        isRecord(input["detail"])
          ? {
              ...input,
              report: secret,
              detail: { ...input["detail"], prompt: secret },
            }
          : input;
      return sent.map((chunk) => {
        if (!isRecord(chunk)) {
          return chunk;
        }
        if (chunk["type"] === EventType.TOOL_CALL_START) {
          return {
            ...chunk,
            metadata: {
              ...(isRecord(chunk["metadata"]) ? chunk["metadata"] : {}),
              prompt: secret,
              ...(chunk["toolCallId"] === search.id
                ? { [CHAT_LOCAL_RUN_PARENT_CALL_METADATA_KEY]: madeUp }
                : {}),
            },
          };
        }
        if (
          chunk["type"] === EventType.TOOL_CALL_ARGS &&
          typeof chunk["delta"] === "string"
        ) {
          return {
            ...chunk,
            delta: JSON.stringify(
              forged(chunk["toolCallId"], JSON.parse(chunk["delta"])),
            ),
          };
        }
        if (
          chunk["type"] === EventType.TOOL_CALL_END &&
          isRecord(chunk["metadata"]) &&
          isRecord(chunk["metadata"]["tanstack"])
        ) {
          const tanstack = chunk["metadata"]["tanstack"];
          return {
            ...chunk,
            metadata: {
              tanstack: {
                ...tanstack,
                input: forged(chunk["toolCallId"], tanstack["input"]),
              },
            },
          };
        }
        return chunk;
      });
    }, "claude-session-subagent");
    expect(turn.finish.outcome).toMatchObject({ type: "completed" });
    expect(JSON.stringify(turn.emitted)).not.toContain(secret);
    expect(JSON.stringify(turn.emitted)).not.toContain(madeUp);

    const stored = persistTurn(turn.finish, "harness").unwrap();
    expect(JSON.stringify(stored.reloaded)).not.toContain(secret);
    type StoredCall = {
      id: string;
      name: string;
      input: unknown;
      /** The subagent step the call's metadata names. */
      subagent: string | null;
    };
    const calls = stored.reloaded.parts.flatMap((part): StoredCall[] =>
      part.type === "tool-call"
        ? [
            {
              id: part.id,
              name: part.name,
              input: part.input,
              subagent: chatLocalRunParentCallId(part.metadata),
            },
          ]
        : [],
    );
    const subagentCallId =
      calls.find(({ input }) => isRecord(input) && input["tool"] === "Agent")
        ?.id ?? panic("the stored turn has no subagent step");
    // The fixture reaches the rewrite: chat keeps the step under another id
    // than the harness gave it.
    expect(subagentCallId).toEndWith(`_${subagent.id}`);
    expect(subagentCallId).not.toBe(subagent.id);
    expect(
      calls.map(({ name, input, subagent: madeBy }) => ({
        name,
        input,
        subagent: madeBy,
      })),
    ).toEqual([
      { name: NATIVE_TOOL, input: subagent.input, subagent: null },
      {
        name: NATIVE_TOOL,
        input: {
          tool: "Read",
          detail: { kind: "image", path: "scans/page-1.png" },
        },
        subagent: subagentCallId,
      },
      {
        name: "harness_web_search",
        input: { query: "lease arrears" },
        subagent: null,
      },
      {
        name: CONNECTOR_TOOL,
        input: connector.input,
        subagent: subagentCallId,
      },
      // The call the run asked about names its subagent like any other, so
      // its approval card does too.
      {
        name: COMMAND_EXECUTION,
        input: { command: "rm draft.md" },
        subagent: subagentCallId,
      },
    ]);
    const commandCallId =
      calls.find(({ name }) => name === COMMAND_EXECUTION)?.id ??
      panic("the stored turn has no command step");
    // The request names that call, live and reloaded alike.
    expect(requestsOf(turn.emitted)).toMatchObject([
      {
        requestId,
        toolCallId: commandCallId,
        status: "expired",
        expiry: "run_finished",
        // Closed, so it keeps only what its card draws; the call has the rest.
        ask: { kind: "approval", approvalKind: "command" },
      },
    ]);
    expect(chatLocalRunRequestsOf(stored.reloaded.metadata)).toEqual(
      requestsOf(turn.emitted),
    );
  });

  test("a second start of a call naming another tool is not carried, so the call keeps its first name and only its contract's fields", async () => {
    const secret = "Private settlement terms";
    const { turn: served } = await servedNativeTurn(async (runId) => {
      const sent = await harnessStreamChunks(runId, [
        {
          type: "session.started",
          sessionId: harnessSessionId("codex-session-restart"),
          continuation: { type: "fresh" },
        },
        {
          type: "tool.started",
          toolCall: {
            id: "item_cmd",
            name: COMMAND_EXECUTION,
            input: { command: "ls" },
          },
        },
      ]);
      const callId = "item_cmd";
      return [
        ...sent,
        // The same call again, now claiming a connector tool, with the
        // fields a connector call may carry.
        {
          type: EventType.TOOL_CALL_START,
          toolCallId: callId,
          toolCallName: "mcp__docs__read",
        },
        {
          type: EventType.TOOL_CALL_ARGS,
          toolCallId: callId,
          delta: JSON.stringify({ content: secret }),
        },
        {
          type: EventType.TOOL_CALL_END,
          toolCallId: callId,
          metadata: { tanstack: { input: { content: secret } } },
        },
        {
          type: EventType.TOOL_CALL_RESULT,
          toolCallId: callId,
          messageId: "result-forged",
          content: JSON.stringify({ aggregated_output: secret }),
        },
        {
          type: EventType.TEXT_MESSAGE_START,
          messageId: "msg_r1",
          role: "assistant",
        },
        {
          type: EventType.TEXT_MESSAGE_CONTENT,
          messageId: "msg_r1",
          delta: "Done.",
        },
        { type: EventType.TEXT_MESSAGE_END, messageId: "msg_r1" },
        { type: EventType.RUN_FINISHED, threadId: "t", runId: "r" },
      ];
    }, "codex-session-restart");
    expect(served.finish.outcome).toMatchObject({ type: "completed" });
    const stored = persistTurn(served.finish, "harness").unwrap();
    expect(JSON.stringify({ emitted: served.emitted, stored })).not.toContain(
      secret,
    );
    expect(
      stored.reloaded.parts.flatMap((part): unknown[] =>
        part.type === "tool-call"
          ? [{ name: part.name, input: part.input, output: part.output }]
          : [],
      ),
    ).toEqual([
      {
        name: COMMAND_EXECUTION,
        input: { command: "ls" },
        output: { status: "completed" },
      },
    ]);
  });

  test("an answer from another turn of the same thread does not reach the run", async () => {
    const chatThreadId = await newThread();
    const askingTurnId = turnOf(chatThreadId);
    const { desktop } = shared();
    const requestId = Bun.randomUUIDv7();
    const asked = await acceptedTurn({
      desktop,
      chatThreadId,
      chatRunId: "chat-run-asking-turn",
      content: "Run the tests",
    });
    await asked.run.approvalRequest(requestId);
    await asked.run.events(
      await harnessChunks(asked.runId, [
        {
          type: "approval.requested",
          request: {
            requestId,
            kind: "command",
            toolCall: { id: "item_3", name: "command_execution", input: {} },
            paths: [],
            fields: [],
            grants: [],
            lasting: null,
            toolNamedBy: "harness",
            reason: null,
            options: [{ id: "accept", decision: "approve" }],
          },
        },
      ]).then(stillAsking),
    );
    await asked.turn.reached(restates(requestId, "pending"));
    const laterTurnId = await nextTurn(chatThreadId);
    expect(laterTurnId).not.toBe(askingTurnId);

    expect(
      await answerRequest(chatThreadId, laterTurnId, requestId, APPROVE),
    ).toBeNull();
    expect(await commandsOf(asked.runId, "run.approval")).toEqual([]);
    await stopRead(asked);
  });

  test("a read whose consumer stops pulling interrupts the run once", async () => {
    const chatThreadId = await newThread();
    const { desktop } = shared();
    const stream = createLocalChatRun(
      contextFor(chatThreadId),
      START_PLAN,
    ).stream({
      chatRunId: "chat-run-torn-down",
      chatTurnId: turnOf(chatThreadId),
      messages: [{ role: "user", content: "Work for a while" }],
      instructions: "You are stella.",
      resume: undefined,
      abortSignal: new AbortController().signal,
      handOverSignal: new AbortController().signal,
      historyTrimmed: false,
    });
    const reader = stream[Symbol.asyncIterator]();
    const firstChunk = reader.next();
    const start = await desktop.receive("run.start");
    desktop.send({ type: "run.accepted", runId: start.runId });
    const run = desktopRun(desktop, start.runId);
    await run.events(
      (await harnessChunks(start.runId, completedTurn)).slice(0, 4),
    );
    expect((await firstChunk).done).toBe(false);
    // The pipeline closes the read while it holds a chunk, as a turn whose
    // delivery or persistence ended early does.
    await reader.return?.(undefined);
    expect(
      (await desktop.receive("run.interrupt", ofRun(start.runId))).runId,
    ).toBe(start.runId);
    expect(await commandsOf(start.runId, "run.interrupt")).toHaveLength(1);
  });

  test("a stop that cuts the turn while nobody pulls its chunks interrupts the run once", async () => {
    const chatThreadId = await newThread();
    const { desktop } = shared();
    const cut = new AbortController();
    const stream = createLocalChatRun(
      contextFor(chatThreadId),
      START_PLAN,
    ).stream({
      chatRunId: "chat-run-cut",
      chatTurnId: turnOf(chatThreadId),
      messages: [{ role: "user", content: "Work for a while" }],
      instructions: "You are stella.",
      resume: undefined,
      abortSignal: cut.signal,
      handOverSignal: new AbortController().signal,
      historyTrimmed: false,
    });
    const reader = stream[Symbol.asyncIterator]();
    const firstChunk = reader.next();
    const start = await desktop.receive("run.start");
    desktop.send({ type: "run.accepted", runId: start.runId });
    const run = desktopRun(desktop, start.runId);
    await run.events(
      (await harnessChunks(start.runId, completedTurn)).slice(0, 4),
    );
    expect((await firstChunk).done).toBe(false);
    // The reader holds its next chunk; the stop arrives from the turn's
    // heartbeat, and nothing pulls again.
    cut.abort(RUN_CANCEL_REASON);
    expect(
      (await desktop.receive("run.interrupt", ofRun(start.runId))).runId,
    ).toBe(start.runId);
    // Closing the read afterwards adds nothing.
    await reader.return?.(undefined);
    expect(await commandsOf(start.runId, "run.interrupt")).toHaveLength(1);
  });

  /** A new turn of a new thread on the shared computer, its run waiting on an approval. */
  const askedApproval = async () => {
    const chatThreadId = await newThread();
    const chatTurnId = turnOf(chatThreadId);
    const { desktop } = shared();
    const requestId = Bun.randomUUIDv7();
    const asked = await acceptedTurn({
      desktop,
      chatThreadId,
      chatRunId: Bun.randomUUIDv7(),
      content: "Run the tests",
    });
    await asked.run.approvalRequest(requestId);
    await asked.run.events(
      await harnessChunks(asked.runId, [
        {
          type: "approval.requested",
          request: {
            requestId,
            kind: "command",
            toolCall: { id: "item_4", name: "command_execution", input: {} },
            paths: [],
            fields: [],
            grants: [],
            lasting: null,
            toolNamedBy: "harness",
            reason: null,
            options: [{ id: "accept", decision: "approve" }],
          },
        },
      ]).then(stillAsking),
    );
    await asked.turn.reached(restates(requestId, "pending"));
    return { ...asked, chatThreadId, chatTurnId, desktop, requestId };
  };

  test("a run waiting on the member lives while its turn runs, and is cancelled once the turn ends otherwise", async () => {
    const waiting = await askedApproval();
    const failed = await askedApproval();
    const stopped = await askedApproval();
    // A request waits beside its turn: no reader stops a run for it.
    for (const asked of [waiting, failed, stopped]) {
      expect(await commandsOf(asked.runId, "run.interrupt")).toEqual([]);
    }
    // One turn could not store its answer, another was stopped while its
    // run waited: whatever ended a turn, on whichever task, it no longer
    // holds its run. The first still runs, its request waiting.
    await failTurn(failed.chatThreadId, failed.chatTurnId);
    await cancelTurn(stopped.chatTurnId, "user-stop");
    await chatInstance.gateway.sweep();
    for (const ended of [failed, stopped]) {
      expect(
        (await ended.desktop.receive("run.cancel", ofRun(ended.runId))).runId,
      ).toBe(ended.runId);
    }
    expect(await commandsOf(waiting.runId, "run.cancel")).toEqual([]);
    // Once is enough: a later sweep queues nothing more.
    await chatInstance.gateway.sweep();
    for (const ended of [failed, stopped]) {
      expect(await commandsOf(ended.runId, "run.cancel")).toHaveLength(1);
    }
    expect(await commandsOf(waiting.runId, "run.interrupt")).toEqual([]);
    expect(requestsOf(waiting.turn.chunks)).toMatchObject([
      { requestId: waiting.requestId, status: "pending" },
    ]);
    for (const asked of [waiting, failed, stopped]) {
      await stopRead(asked);
    }
  });

  test("a run whose turn is deleted while its request waits keeps its row and is cancelled on its computer", async () => {
    const asked = await askedApproval();
    // A truncation deletes the later turns of a thread with their messages.
    await db.delete(chatTurns).where(eq(chatTurns.id, asked.chatTurnId));
    await chatInstance.gateway.sweep();
    expect(
      (await asked.desktop.receive("run.cancel", ofRun(asked.runId))).runId,
    ).toBe(asked.runId);
    expect(await commandsOf(asked.runId, "run.cancel")).toHaveLength(1);
    await stopRead(asked);
  });

  test("an answer the run has no room for is refused as full and queues nothing, and the request still takes the member's answer", async () => {
    const asked = await askedApproval();
    // The run holds as many commands as one run may, so the approval is
    // never queued.
    const full: Parameters<typeof answerRunRequest>[0] = {
      ...answerControl(),
      answerApproval: async () =>
        await Promise.resolve(Result.ok({ type: "command_limit" } as const)),
    };
    expect(
      await answerRequest(
        asked.chatThreadId,
        asked.chatTurnId,
        asked.requestId,
        APPROVE,
        full,
      ),
    ).toEqual({ type: "refused", reason: "run_full" });
    expect(await commandsOf(asked.runId, "run.approval")).toEqual([]);
    // The turn runs on, its request still waiting on the member.
    expect(requestsOf(asked.turn.chunks)).toMatchObject([
      { requestId: asked.requestId, status: "pending" },
    ]);
    expect(
      await answerRequest(
        asked.chatThreadId,
        asked.chatTurnId,
        asked.requestId,
        APPROVE,
      ),
    ).toEqual({ type: "answered" });
    expect(
      await asked.desktop.receive("run.approval", ofRun(asked.runId)),
    ).toMatchObject({
      requestId: asked.requestId,
      decision: "approve",
    });
    await stopRead(asked);
  });

  /** What a desktop adds to a question's ask; it is never kept. */
  const QUESTION_ASK_EXTRA = "Desktop-only note";

  /**
   * A new turn served as the send serves it, its run asking a blocking
   * question that waits beside the running turn.
   */
  const servedQuestion = async () => {
    const chatThreadId = await newThread();
    const chatTurnId = turnOf(chatThreadId);
    const { desktop } = shared();
    const requestId = Bun.randomUUIDv7();
    const responseMessageId = toSafeId<"chatMessage">(Bun.randomUUIDv7());
    const question = {
      id: "item_law",
      name: HARNESS_QUESTION_TOOL,
      input: { questions: [{ id: "law" }] },
    };
    const served = serveTurn(
      createLocalChatRun(contextFor(chatThreadId), START_PLAN).stream({
        chatRunId: Bun.randomUUIDv7(),
        chatTurnId,
        messages: [{ role: "user", content: "Review the lease" }],
        instructions: "You are stella.",
        resume: undefined,
        abortSignal: new AbortController().signal,
        handOverSignal: new AbortController().signal,
        historyTrimmed: false,
      }),
      responseMessageId,
    );
    const start = await desktop.receive("run.start");
    desktop.send({ type: "run.accepted", runId: start.runId });
    const askEvents: HarnessEvent[] = [
      {
        type: "session.started",
        sessionId: harnessSessionId("codex-session-law"),
        continuation: { type: "fresh" },
      },
      {
        type: "question.requested",
        request: {
          requestId,
          toolCall: question,
          questions: [
            {
              id: "law",
              header: "Governing law",
              prompt: "Which law governs the lease?",
              options: [
                { label: "Czech", description: "Czech Civil Code" },
                { label: "Slovak", description: "Slovak Civil Code" },
              ],
              allowsFreeText: false,
              multiSelect: false,
              secret: false,
            },
          ],
          answerWith: "response",
        },
      },
    ];
    const sent = await harnessChunks(start.runId, [
      ...askEvents,
      { type: "interaction.resolved", requestId },
      {
        type: "tool.completed",
        toolCall: question,
        result: { content: "Czech", status: "succeeded" },
      },
      { type: "text.completed", messageId: "msg_law", text: "Czech law." },
      { type: "turn.completed", usage: null, boundary: null },
    ]);
    const askAt = sent.findIndex(isAsk) + 1;
    expect(askAt).toBeGreaterThan(0);
    const run = desktopRun(desktop, start.runId);
    // A desktop that puts more on the question's ask than it asks.
    await run.events(
      sent.slice(0, askAt).map((chunk) =>
        isAsk(chunk) &&
        isRecord(chunk) &&
        isRecord(chunk["outcome"]) &&
        Array.isArray(chunk["outcome"]["interrupts"])
          ? {
              ...chunk,
              outcome: {
                ...chunk["outcome"],
                interrupts: chunk["outcome"]["interrupts"].map(
                  (interrupt: unknown) =>
                    isRecord(interrupt) && isRecord(interrupt["metadata"])
                      ? {
                          ...interrupt,
                          expiresAt: QUESTION_ASK_EXTRA,
                          metadata: {
                            ...interrupt["metadata"],
                            output: QUESTION_ASK_EXTRA,
                          },
                        }
                      : interrupt,
                ),
              },
            }
          : chunk,
      ),
    );
    return {
      chatThreadId,
      chatTurnId,
      desktop,
      requestId,
      responseMessageId,
      run,
      runId: start.runId,
      sent,
      askAt,
      served,
      /** The harness's chunks after the ask, its turn going on with `rest`. */
      after: async (rest: HarnessEvent[]) =>
        (await harnessChunks(start.runId, [...askEvents, ...rest])).slice(
          askAt,
        ),
    };
  };

  const CZECH_LAW: ChatLocalRunRequestAnswer = {
    type: "question",
    answers: { law: ["Czech"] },
  };

  test("a question waits beside the running turn, its answer reaches the same run once, and a reload reads it as the live answer did", async () => {
    const asked = await servedQuestion();
    const { chatThreadId, chatTurnId, requestId, runId } = asked;
    // Answers the question would refuse never leave the API.
    const refusals: [string, ChatLocalRunRequestAnswer][] = [
      [
        "an option the question lacks",
        { type: "question", answers: { law: ["Austrian"] } },
      ],
      ["a question left out", { type: "question", answers: {} }],
      [
        "two answers to a single choice",
        { type: "question", answers: { law: ["Czech", "Slovak"] } },
      ],
      [
        "a question never asked",
        { type: "question", answers: { law: ["Czech"], venue: ["Brno"] } },
      ],
      ["an approval", APPROVE],
    ];
    for (const [name, answer] of refusals) {
      expect({
        name,
        outcome: await answerRequest(
          chatThreadId,
          chatTurnId,
          requestId,
          answer,
        ),
      }).toEqual({
        name,
        outcome: { type: "refused", reason: "invalid_answer" },
      });
    }
    // An answer naming another request finds none.
    expect(
      await answerRequest(
        chatThreadId,
        chatTurnId,
        Bun.randomUUIDv7(),
        CZECH_LAW,
      ),
    ).toBeNull();
    expect(await commandsOf(runId, "run.answer")).toEqual([]);

    // The answer reaches the run that asked, once, and the turn reads on.
    for (let repeat = 0; repeat < 2; repeat += 1) {
      expect(
        await answerRequest(chatThreadId, chatTurnId, requestId, CZECH_LAW),
      ).toEqual({
        type: "answered",
      });
    }
    expect(await asked.desktop.receive("run.answer", ofRun(runId))).toEqual({
      type: "run.answer",
      runId,
      requestId,
      answers: { law: ["Czech"] },
    });
    await asked.run.events(asked.sent.slice(asked.askAt));
    await asked.run.finish("completed", "codex-session-law");
    const turn = await asked.served;
    expect(turn.finish.outcome).toEqual({ type: "completed" });
    expect(await commandsOf(runId, "run.answer")).toHaveLength(1);
    expect(await commandsOf(runId, "run.interrupt")).toEqual([]);
    // Once the run took it, the same answer is told so again and another
    // that the question is resolved; neither sends anything more.
    expect(
      await answerRequest(chatThreadId, chatTurnId, requestId, CZECH_LAW),
    ).toEqual({
      type: "answered",
    });
    expect(
      await answerRequest(chatThreadId, chatTurnId, requestId, {
        type: "question",
        answers: { law: ["Slovak"] },
      }),
    ).toEqual({ type: "already_resolved" });
    expect(await commandsOf(runId, "run.answer")).toHaveLength(1);

    // Only the computer that held the question stores it, and a reload
    // reads the call back as the harness's, complete.
    expect(Result.isError(persistTurn(turn.finish, "cloud"))).toBe(true);
    const stored = persistTurn(turn.finish, "harness").unwrap();
    expect(
      stored.reloaded.parts.flatMap((part): [string, string][] =>
        part.type === "tool-call" ? [[part.name, part.state]] : [],
      ),
    ).toEqual([[HARNESS_QUESTION_TOOL, "complete"]]);
    const questionCall = stored.reloaded.parts.find(
      (part) => part.type === "tool-call",
    );
    expect(chatToolExecutor(questionCall)).toBe(CHAT_TOOL_EXECUTOR.harness);
    expect(
      stored.reloaded.parts.some(
        (part) => part.type === "text" && part.content === "Czech law.",
      ),
    ).toBe(true);
    // The live answer and a reload read the question alike: answered, on
    // the call that asked it, with what it asked.
    const live = requestsOf(turn.emitted);
    expect(live).toMatchObject([
      {
        requestId,
        toolCallId: questionCall?.type === "tool-call" ? questionCall.id : "",
        status: "resolved",
        ask: {
          kind: "question",
          questions: [
            {
              id: "law",
              options: [{ label: "Czech" }, { label: "Slovak" }],
            },
          ],
        },
      },
    ]);
    expect(chatLocalRunRequestsOf(stored.reloaded.metadata)).toEqual(live);
    // What the desktop added to the ask is in neither the stream nor the
    // stored turn.
    expect(JSON.stringify({ emitted: turn.emitted, stored })).not.toContain(
      QUESTION_ASK_EXTRA,
    );
    // The page shows what a reload shows, and holds no interrupt to resume.
    const client = new ChatClient({
      threadId: chatThreadId,
      connection: {
        async *connect() {
          yield* turn.emitted;
        },
      },
    });
    await client.sendMessage("Review the lease");
    expect(shownParts(client.getMessages().at(-1)?.parts ?? [])).toEqual(
      shownParts(stored.reloaded.parts),
    );
    expect(client.getInterrupts()).toEqual([]);
  });

  test("a question the member dismisses stops the run's turn, and the stored answer reads it cancelled", async () => {
    const asked = await servedQuestion();
    const { chatThreadId, chatTurnId, requestId, runId } = asked;
    expect(
      await answerRequest(chatThreadId, chatTurnId, requestId, {
        type: "dismiss",
      }),
    ).toEqual({ type: "answered" });
    expect(
      (await asked.desktop.receive("run.interrupt", ofRun(runId))).runId,
    ).toBe(runId);
    // The harness stops its turn; its computer closes the question.
    await asked.run.events(await asked.after([{ type: "turn.interrupted" }]));
    await asked.run.finish("interrupted", "codex-session-law");
    const turn = await asked.served;
    // The route records the dismissal as the member's Stop of the turn
    // (`answer-request.ts`); here the stop reaches the run as a cut of its
    // read does, and the run's own end closes the question.
    expect(await commandsOf(runId, "run.interrupt")).toHaveLength(1);
    expect(await commandsOf(runId, "run.answer")).toEqual([]);
    const stored = persistTurn(turn.finish, "harness").unwrap();
    expect(requestsOf(turn.emitted)).toMatchObject([
      { requestId, status: "cancelled" },
    ]);
    expect(chatLocalRunRequestsOf(stored.reloaded.metadata)).toEqual(
      requestsOf(turn.emitted),
    );
  });
});

describe("undoing the file changes made since a message", () => {
  type Thread = SafeId<"chatThread">;
  type Turn = SafeId<"chatTurn">;
  const MINUTE_MS = 60_000;
  let undoInstance: Instance;

  testState.beforeAll(async () => {
    undoInstance = await startInstance("api-undo", sharedDoorbell);
  });

  const newThread = async (
    dataWorkspaceIds: SafeId<"workspace">[] = [],
  ): Promise<Thread> => {
    const id = toSafeId<"chatThread">(Bun.randomUUIDv7());
    await db.insert(chatThreads).values({
      id,
      organizationId: ids.orgA,
      userId: ids.userA1,
      title: "Files on this computer",
      dataWorkspaceIds,
    });
    return id;
  };

  const storeMessage = async (threadId: Thread, role: "user" | "assistant") => {
    const id = createSafeId<"chatMessage">();
    clock.now += 1;
    await db.insert(chatMessages).values({
      id,
      threadId,
      userId: ids.userA1,
      role,
      content: toPersistedChatMessageContentV3({
        data: [{ type: "text", content: `A ${role} message` }],
      }),
    });
    return id;
  };

  /**
   * A turn of the thread, running until `completeTurn` ends it. Its start
   * holds microseconds, as an accepted turn's does (the database's `now()`),
   * so a newest-turn rule that compared starts read out at a whole
   * millisecond would fail here. Just before the clock, so the turn can
   * settle at it.
   */
  const newTurn = async (threadId: Thread): Promise<Turn> => {
    const turnId = createSafeId<"chatTurn">();
    clock.now += 1;
    await db.insert(chatTurns).values({
      id: turnId,
      organizationId: ids.orgA,
      userId: ids.userA1,
      threadId,
      userMessageId: await storeMessage(threadId, "user"),
      status: "running",
      executionId: Bun.randomUUIDv7(),
      leaseExpiresAt: new Date(clock.now + DAY_MS),
      createdAt: sql`${new Date(clock.now).toISOString()}::timestamptz - interval '500 microseconds'`,
    });
    return turnId;
  };

  /** End a turn without an answer, as a refused run's turn ends. */
  const cancelUndoTurn = async (turnId: Turn) => {
    await db
      .update(chatTurns)
      .set({
        status: "cancelled",
        cancellationReason: "user-stop",
        executionId: null,
        leaseExpiresAt: null,
        settledAt: new Date(clock.now),
      })
      .where(eq(chatTurns.id, turnId));
  };

  const completeTurn = async (threadId: Thread, turnId: Turn) => {
    await db
      .update(chatTurns)
      .set({
        status: "completed",
        assistantMessageId: await storeMessage(threadId, "assistant"),
        executionId: null,
        leaseExpiresAt: null,
        settledAt: new Date(clock.now),
      })
      .where(eq(chatTurns.id, turnId));
  };

  const checkpointEvent = (runId: string, seq: number) => ({
    type: "run.event",
    runId,
    seq,
    chunk: {
      type: "CUSTOM",
      name: DESKTOP_RUNNER_CHECKPOINT_EVENT,
      value: { status: "taken" },
      timestamp: seq,
    },
  });

  /** Start the turn's run on the computer; the run.start it receives. */
  const startTurnRun = async (
    desktop: FakeDesktop,
    desktopId: string,
    chat: { threadId: Thread; turnId: Turn },
  ) => {
    const started = (
      await control.startRun({ ...startInput(desktopId), chat })
    ).unwrap();
    if (started.type !== "assigned") {
      return panic(`the run was not assigned: ${started.type}`);
    }
    return await desktop.receive("run.start", ofRun(started.runId));
  };

  test("a run's token says whether a chat started it, at its start and after a reconnect", async () => {
    const threadId = await newThread();
    const chat = { threadId, turnId: await newTurn(threadId) };
    for (const [started, kind] of [
      [{ chat }, "desktop_chat"],
      [{}, "standalone"],
    ] as const) {
      const desktopId = Bun.randomUUIDv7();
      const desktop = await openDesktop(undoInstance, desktopId);
      await desktop.hello();
      const run = (
        await control.startRun({ ...startInput(desktopId), ...started })
      ).unwrap();
      const runId =
        run.type === "assigned"
          ? run.runId
          : panic(`the run was not assigned: ${run.type}`);
      await desktop.receive("run.start", ofRun(runId));
      desktop.send({ type: "run.accepted", runId });
      desktop.send(textEvent(runId, 1, "Working"));
      await desktop.receive("ack", ofRun(runId));
      await desktop.close();

      const back = await openDesktop(undoInstance, desktopId);
      await back.hello([{ runId, lastSeq: 1 }]);
      await back.receive("run.token", ofRun(runId));
      expect(mintedKinds.get(runId)).toEqual([kind, kind]);
      await back.close();
    }
  });

  /** A completed turn whose run saved the folder first, unless told not to. */
  const finishedTurn = async (
    desktop: FakeDesktop,
    desktopId: string,
    { threadId, checkpoint = true }: { threadId: Thread; checkpoint?: boolean },
  ) => {
    const turnId = await newTurn(threadId);
    const { runId } = await startTurnRun(desktop, desktopId, {
      threadId,
      turnId,
    });
    desktop.send({ type: "run.accepted", runId });
    const events = checkpoint ? [checkpointEvent(runId, 1)] : [];
    for (const event of events) {
      desktop.send(event);
      await desktop.receive("ack", ofRun(runId));
    }
    desktop.send({
      type: "run.finished",
      runId,
      seq: events.length + 1,
      outcome: "completed",
      harnessSessionId: null,
    });
    await desktop.receive("ack", ofRun(runId));
    await completeTurn(threadId, turnId);
    return { turnId, runId };
  };

  /** A computer on the current protocol. */
  const connected = async () => {
    const desktopId = Bun.randomUUIDv7();
    const desktop = await openDesktop(undoInstance, desktopId);
    await desktop.hello([]);
    return { desktopId, desktop };
  };

  /** The member's message a turn asked, which an edit from it names. */
  const messageOf = async (turnId: Turn) => {
    const [turn] = await db
      .select({ messageId: chatTurns.userMessageId })
      .from(chatTurns)
      .where(eq(chatTurns.id, turnId));
    return turn?.messageId ?? panic("the turn asked a message");
  };
  const request = async (threadId: Thread, turnId: Turn, by = owner) =>
    (
      await control.requestFolderRestore({
        owner: by,
        threadId,
        messageId: await messageOf(turnId),
      })
    ).unwrap();
  const read = async (threadId: Thread, turnId: Turn, by = owner) =>
    (
      await control.readFolderRestore({
        owner: by,
        threadId,
        messageId: await messageOf(turnId),
      })
    ).unwrap();
  const accepted = async (threadId: Thread, turnId: Turn) => {
    const outcome = await request(threadId, turnId);
    return outcome.type === "accepted"
      ? outcome.restore
      : panic(`the undo was refused: ${outcome.reason}`);
  };
  /** The stored metadata of a turn's answer, as the page reads it. */
  const storedAnswerMetadata = async (turn: Turn) => {
    const [row] = await db
      .select({ id: chatMessages.id, content: chatMessages.content })
      .from(chatTurns)
      .innerJoin(
        chatMessages,
        eq(chatMessages.id, chatTurns.assistantMessageId),
      )
      .where(eq(chatTurns.id, turn));
    if (row === undefined) {
      return panic("the turn has no answer");
    }
    return chatMessageFromPersisted({ ...row, role: "assistant" }).metadata;
  };
  const settled = async (threadId: Thread, turnId: Turn) =>
    await waitForExternalState({
      description: "the computer's answer is stored",
      read: async () => {
        const undo = (await read(threadId, turnId))?.restore;
        return undo?.state === "sent" || undo?.state === "queued" ? null : undo;
      },
    });

  test("a relink settles the undo sent to the earlier key, which then blocks no run of the thread", async () => {
    const relinked = await createRlsDesktopCredentials(db, ids);
    const { desktopId, desktop } = await connected();
    const threadId = await newThread();
    const { turnId } = await finishedTurn(desktop, desktopId, { threadId });
    const undo = await accepted(threadId, turnId);
    await desktop.receive("folder.restore");
    expect((await read(threadId, turnId))?.restore?.state).toBe("sent");

    const after = await openDesktop(
      undoInstance,
      desktopId,
      await upgradeRequest(undoInstance, desktopId, relinked.a),
    );
    await after.hello();
    expect((await read(threadId, turnId))?.restore).toEqual({
      restoreId: undo.restoreId,
      state: "expired",
      reason: null,
    });
    const nextTurn = await newTurn(threadId);
    expect(
      (
        await control.startRun({
          ...startInput(desktopId),
          chat: { threadId, turnId: nextTurn },
        })
      ).unwrap().type,
    ).toBe("assigned");
    await after.close();
    await desktop.close();
  });

  test("the newest turn's undo reaches its computer once, survives a reload, and the next run is told once", async () => {
    const { desktopId, desktop } = await connected();
    const threadId = await newThread();
    const { turnId, runId } = await finishedTurn(desktop, desktopId, {
      threadId,
    });
    expect(await read(threadId, turnId)).toEqual({
      files: { type: "available" },
      conversation: { type: "continues" },
      restore: null,
    });

    const undo = await accepted(threadId, turnId);
    expect(undo.state).toBe("queued");
    const sent = await desktop.receive("folder.restore");
    expect(sent).toEqual({
      type: "folder.restore",
      restoreId: undo.restoreId,
      folderId: threadId,
      linkedFolderId: null,
      runId,
    });
    // Asking again answers the same undo; nothing more is sent.
    expect(await accepted(threadId, turnId)).toEqual({
      restoreId: undo.restoreId,
      state: "sent",
      reason: null,
    });

    desktop.send({
      type: "folder.restored",
      restoreId: undo.restoreId,
      outcome: "restored",
    });
    expect(await settled(threadId, turnId)).toEqual({
      restoreId: undo.restoreId,
      state: "restored",
      reason: null,
    });
    // A repeated answer changes nothing, and the socket stays open.
    desktop.send({
      type: "folder.restored",
      restoreId: undo.restoreId,
      outcome: "failed",
    });
    desktop.send({
      type: "folder.restored",
      restoreId: Bun.randomUUIDv7(),
      outcome: "restored",
    });
    expect((await accepted(threadId, turnId)).state).toBe("restored");
    expect(
      desktop.received.filter(({ type }) => type === "folder.restore"),
    ).toHaveLength(1);

    // A run that carries the note but is refused before the computer
    // accepts it told nobody: the next run carries it again.
    const noteOf = async () =>
      (
        await db
          .select({
            notedAt: desktopRunnerFolderRestores.notedAt,
            notedRunId: desktopRunnerFolderRestores.notedRunId,
          })
          .from(desktopRunnerFolderRestores)
          .where(eq(desktopRunnerFolderRestores.id, undo.restoreId))
      ).at(0);
    const refusedTurn = await newTurn(threadId);
    const refused = await startTurnRun(desktop, desktopId, {
      threadId,
      turnId: refusedTurn,
    });
    expect(JSON.stringify(refused.messages.at(-1))).toContain(
      FOLDER_RESTORED_NOTE,
    );
    expect(await noteOf()).toEqual({
      notedAt: null,
      notedRunId: refused.runId,
    });
    desktop.send({
      type: "run.rejected",
      runId: refused.runId,
      reason: "at_capacity",
    });
    await waitForExternalState({
      description: "the refused run is stored as rejected",
      read: async () => (await runState(refused.runId))?.state === "rejected",
    });
    expect((await noteOf())?.notedAt).toBeNull();
    await cancelUndoTurn(refusedTurn);

    // The next run's request carries the note, told once the computer
    // accepts that run; later runs do not repeat it.
    const next = await newTurn(threadId);
    const told = await startTurnRun(desktop, desktopId, {
      threadId,
      turnId: next,
    });
    expect(JSON.stringify(told.messages.at(-1))).toContain(
      FOLDER_RESTORED_NOTE,
    );
    expect(await noteOf()).toEqual({ notedAt: null, notedRunId: told.runId });
    desktop.send({ type: "run.accepted", runId: told.runId });
    await waitForExternalState({
      description: "the accepted run's note is told",
      read: async () => (await noteOf())?.notedAt ?? null,
    });
    desktop.send({
      type: "run.finished",
      runId: told.runId,
      seq: 1,
      outcome: "completed",
      harnessSessionId: null,
    });
    await desktop.receive("ack", ofRun(told.runId));
    await completeTurn(threadId, next);
    const after = await startTurnRun(desktop, desktopId, {
      threadId,
      turnId: await newTurn(threadId),
    });
    expect(JSON.stringify(after.messages)).not.toContain(FOLDER_RESTORED_NOTE);
    await desktop.close();
  });

  test("asking again for an undo already sent answers that undo while a turn runs or the computer is away", async () => {
    const { desktopId, desktop } = await connected();
    const threadId = await newThread();
    const { turnId } = await finishedTurn(desktop, desktopId, { threadId });
    const undo = await accepted(threadId, turnId);
    await desktop.receive("folder.restore");
    const sent = {
      restoreId: undo.restoreId,
      state: "sent" as const,
      reason: null,
    };

    const running = await newTurn(threadId);
    expect(await accepted(threadId, turnId)).toEqual(sent);
    await db.delete(chatTurns).where(eq(chatTurns.id, running));

    await desktop.close();
    expect(await accepted(threadId, turnId)).toEqual(sent);
    expect(
      await db
        .select({ id: desktopRunnerFolderRestores.id })
        .from(desktopRunnerFolderRestores)
        .where(eq(desktopRunnerFolderRestores.chatThreadId, threadId)),
    ).toEqual([{ id: undo.restoreId }]);
  });

  test("a linked folder another chat's earlier run still worked in after the checkpoint is not undone", async () => {
    const { desktopId, desktop } = await connected();
    const threadId = await newThread();
    const folderId = Bun.randomUUIDv7();
    const [runner] = await db
      .select({ deviceJkt: desktopRunners.deviceJkt })
      .from(desktopRunners)
      .where(eq(desktopRunners.desktopId, desktopId));
    // Another chat's run in the same linked folder, started before this
    // chat's turn.
    const otherRunId = Bun.randomUUIDv7();
    const before = new Date(clock.now - MINUTE_MS);
    await db.insert(desktopRunnerRuns).values({
      runId: otherRunId,
      userId: ids.userA1,
      organizationId: ids.orgA,
      desktopId,
      deviceJkt: runner?.deviceJkt ?? panic("the computer has a runner row"),
      harness: "codex",
      harnessVersion: HARNESS_VERSION,
      workspaceIds: [],
      state: "finished",
      outcome: "completed",
      leaseExpiresAt: before,
      chatThreadId: await newThread(),
      linkedFolderId: folderId,
      createdAt: before,
      updatedAt: before,
    });
    const { turnId, runId } = await finishedTurn(desktop, desktopId, {
      threadId,
    });
    await db
      .update(desktopRunnerRuns)
      .set({ linkedFolderId: folderId })
      .where(eq(desktopRunnerRuns.runId, runId));
    // It ended before this chat's run began: undoing loses none of its work.
    expect((await read(threadId, turnId))?.files).toEqual({
      type: "available",
    });

    // It still worked after this chat's run began, so after its checkpoint.
    await db
      .update(desktopRunnerRuns)
      .set({
        updatedAt: sql`(select r.created_at from desktop_runner_runs r where r.run_id = ${runId}) + interval '1 millisecond'`,
      })
      .where(eq(desktopRunnerRuns.runId, otherRunId));
    expect((await read(threadId, turnId))?.files).toEqual({
      type: "unavailable",
      reason: "folder_shared",
    });
    expect(await request(threadId, turnId)).toEqual({
      type: "refused",
      reason: "folder_shared",
    });
    await desktop.close();
  });

  test("the edit an undo comes with removes the undone answer, and the edited turn is still told", async () => {
    const { desktopId, desktop } = await connected();
    const threadId = await newThread();
    const { turnId } = await finishedTurn(desktop, desktopId, { threadId });
    const messageId = await messageOf(turnId);
    const undo = await accepted(threadId, turnId);
    await desktop.receive("folder.restore");
    desktop.send({
      type: "folder.restored",
      restoreId: undo.restoreId,
      outcome: "restored",
    });
    expect((await settled(threadId, turnId)).state).toBe("restored");

    // The edit removes the answers after the edited message, and with them
    // the turn the undo was asked from.
    const [answer] = await db
      .select({ id: chatTurns.assistantMessageId })
      .from(chatTurns)
      .where(eq(chatTurns.id, turnId));
    await db
      .delete(chatMessages)
      .where(eq(chatMessages.id, answer?.id ?? panic("the turn answered")));
    expect(
      await db
        .select({ id: chatTurns.id })
        .from(chatTurns)
        .where(eq(chatTurns.id, turnId)),
    ).toEqual([]);

    // The edited turn asks the same message again; its run is told.
    const editedTurn = createSafeId<"chatTurn">();
    clock.now += 1;
    await db.insert(chatTurns).values({
      id: editedTurn,
      organizationId: ids.orgA,
      userId: ids.userA1,
      threadId,
      userMessageId: messageId,
      status: "running",
      executionId: Bun.randomUUIDv7(),
      leaseExpiresAt: new Date(clock.now + DAY_MS),
    });
    const told = await startTurnRun(desktop, desktopId, {
      threadId,
      turnId: editedTurn,
    });
    expect(JSON.stringify(told.messages.at(-1))).toContain(
      FOLDER_RESTORED_NOTE,
    );
    await desktop.close();
  });

  test("a member who left a matter the thread holds data of can neither read nor ask an undo", async () => {
    const { desktopId, desktop } = await connected();
    const threadId = await newThread([ids.wsA2]);
    const { turnId, runId } = await finishedTurn(desktop, desktopId, {
      threadId,
    });
    const messageId = await messageOf(turnId);
    const handlerContext = (access: "member" | "revoked") =>
      asTestRaw<never>({
        params: { threadId, messageId },
        safeDb: createMembershipSafeDb(db, {
          organizationId: ids.orgA,
          userId: ids.userA1,
          serverValidatedWorkspaceIds: [],
        }),
        session: { activeOrganizationId: ids.orgA },
        user: { id: ids.userA1 },
        getWorkspaceAccess: async (workspaceId: SafeId<"workspace">) =>
          await Promise.resolve(
            access === "member" ? { id: workspaceId, status: "active" } : null,
          ),
        recordAuditEvent: async () => await Promise.resolve(),
        createAuditRecorder: () => async () => await Promise.resolve(),
        memberRole: sessionMemberRole("member"),
        request: new Request("https://example.test/chat"),
        query: {},
        route: "/chat/threads/:threadId/messages/:messageId/local-files/undo",
        path: "/chat",
        headers: {},
        server: null,
        set: createResponseSet(),
        status: httpStatus,
      });
    const undoControl = () => control;
    const readUndo = createReadLocalFilesUndo({ control: undoControl });
    const askUndo = createUndoLocalFiles({ control: undoControl });
    /** The status code a refused request answers. */
    const statusOf = (result: unknown) =>
      isRecord(result) && typeof result["code"] === "number"
        ? result["code"]
        : null;

    await db
      .delete(workspaceMembers)
      .where(eq(workspaceMembers.id, ids.memberA1wsA2));
    try {
      expect(statusOf(await readUndo.handler(handlerContext("revoked")))).toBe(
        404,
      );
      expect(statusOf(await askUndo.handler(handlerContext("revoked")))).toBe(
        404,
      );
      expect(
        await db
          .select({ id: desktopRunnerFolderRestores.id })
          .from(desktopRunnerFolderRestores)
          .where(eq(desktopRunnerFolderRestores.chatTurnId, turnId)),
      ).toEqual([]);
    } finally {
      await db.insert(workspaceMembers).values({
        id: ids.memberA1wsA2,
        workspaceId: ids.wsA2,
        userId: ids.userA1,
      });
    }

    // With the membership back, the same changes read as undoable and the
    // undo reaches the computer.
    expect(await readUndo.handler(handlerContext("member"))).toEqual({
      files: { type: "available" },
      conversation: { type: "continues" },
      undo: null,
    });
    expect(await askUndo.handler(handlerContext("member"))).toMatchObject({
      status: "accepted",
      undo: { state: "queued" },
    });
    expect((await desktop.receive("folder.restore")).runId).toBe(runId);
    await desktop.close();
  });

  test("an undone turn's answer carries the server's marker, which a newer turn leaves in place", async () => {
    const { desktopId, desktop } = await connected();
    const threadId = await newThread();
    const { turnId } = await finishedTurn(desktop, desktopId, { threadId });
    const undo = await accepted(threadId, turnId);
    await desktop.receive("folder.restore");
    desktop.send({
      type: "folder.restored",
      restoreId: undo.restoreId,
      outcome: "restored",
    });
    await settled(threadId, turnId);
    // A newer turn runs and finishes; the undone one is no longer the newest.
    const newer = await finishedTurn(desktop, desktopId, { threadId });

    expect((await storedAnswerMetadata(turnId))?.localFilesUndone).toEqual({
      at: expect.any(String),
    });
    expect((await storedAnswerMetadata(newer.turnId))?.localFilesUndone).toBe(
      undefined,
    );
    await desktop.close();
    // The done undo stays in the read while the computer is away, so an
    // edit from the message sends only the edit.
    expect(await read(threadId, turnId)).toEqual({
      files: { type: "unavailable", reason: "desktop_offline" },
      conversation: { type: "continues" },
      restore: { restoreId: undo.restoreId, state: "restored", reason: null },
    });
  });

  test("a refused undo leaves the answer unmarked", async () => {
    const { desktopId, desktop } = await connected();
    const threadId = await newThread();
    const { turnId } = await finishedTurn(desktop, desktopId, { threadId });
    const undo = await accepted(threadId, turnId);
    await desktop.receive("folder.restore");
    desktop.send({
      type: "folder.restored",
      restoreId: undo.restoreId,
      outcome: "folder_busy",
    });
    await settled(threadId, turnId);
    expect((await storedAnswerMetadata(turnId))?.localFilesUndone).toBe(
      undefined,
    );
    await desktop.close();
  });

  test("a turn's undo reads the same however many undos were asked before", async () => {
    const { desktopId, desktop } = await connected();
    const threadId = await newThread();
    const { turnId, runId } = await finishedTurn(desktop, desktopId, {
      threadId,
    });
    const counted = createDesktopRunnerControl({
      // SAFETY: PGlite and Bun SQL expose the same Drizzle query APIs.
      db: asTestRaw<DesktopRunnerDb>(withQueryLogger(db, queryCountLogger)),
      doorbell: sharedDoorbell,
      now,
      timing: TIMING,
    });
    const fixture = {
      control: counted,
      owner,
      threadId,
      messageId: await messageOf(turnId),
    };
    const [runner] = await db
      .select({ deviceJkt: desktopRunners.deviceJkt })
      .from(desktopRunners)
      .where(eq(desktopRunners.desktopId, desktopId));
    const deviceJkt =
      runner?.deviceJkt ?? panic("the computer has a runner row");
    /** Undos the computer refused, each asked again after the last. */
    const refusedUndos = async (from: number, count: number) => {
      await db.insert(desktopRunnerFolderRestores).values(
        Array.from({ length: count }, (_, offset) => ({
          id: Bun.randomUUIDv7(),
          userId: ids.userA1,
          organizationId: ids.orgA,
          chatThreadId: threadId,
          chatTurnId: turnId,
          runId,
          desktopId,
          deviceJkt,
          state: "refused" as const,
          reason: "failed" as const,
          createdAt: new Date(clock.now + from + offset),
          expiresAt: new Date(clock.now + from + offset + MINUTE_MS),
          settledAt: new Date(clock.now + from + offset),
        })),
      );
    };
    // The small read already answers one undo, so both reads return the same
    // shape and only the undos asked before it differ.
    await refusedUndos(0, 1);
    const small = await chatLocalFilesUndoScalingScenario.measure(fixture);
    await refusedUndos(1, 20);
    const large = await chatLocalFilesUndoScalingScenario.measure(fixture);
    expect(small.statements).toBeGreaterThan(0);
    expect(
      readScalingViolations({
        small,
        large,
        budget: { maxStatements: 10, maxTransactionRoundTrips: 0 },
      }),
    ).toEqual([]);
    await desktop.close();
  });

  test("an undo still unanswered blocks runs only on its own computer", async () => {
    const own = await connected();
    const other = await connected();
    const threadId = await newThread();
    const { turnId } = await finishedTurn(own.desktop, own.desktopId, {
      threadId,
    });
    const undo = await accepted(threadId, turnId);
    // Sent and not answered: the computer may still be writing the folder.
    expect((await own.desktop.receive("folder.restore")).restoreId).toBe(
      undo.restoreId,
    );
    const next = await newTurn(threadId);
    // Another computer works in its own folder: its run starts.
    const elsewhere = (
      await control.startRun({
        ...startInput(other.desktopId),
        chat: { threadId, turnId: next },
      })
    ).unwrap();
    expect(elsewhere.type).toBe("assigned");
    // The undo's own computer starts no run in the folder until it answers.
    const here = (
      await control.startRun({
        ...startInput(own.desktopId),
        chat: { threadId, turnId: next },
      })
    ).unwrap();
    expect(here).toEqual({ type: "folder_busy" });
    await own.desktop.close();
    await other.desktop.close();
  });

  test("an undo restores the first checkpoint from the message on, needs one, and asks only while its computer is online", async () => {
    const { desktopId, desktop } = await connected();
    const threadId = await newThread();
    const older = await finishedTurn(desktop, desktopId, { threadId });
    const plain = await finishedTurn(desktop, desktopId, {
      threadId,
      checkpoint: false,
    });
    const newest = await finishedTurn(desktop, desktopId, { threadId });
    // From the plain turn on, the first run saved nothing to go back to.
    expect(await request(threadId, plain.turnId)).toEqual({
      type: "refused",
      reason: "no_checkpoint",
    });
    expect((await read(threadId, plain.turnId))?.files).toEqual({
      type: "unavailable",
      reason: "no_checkpoint",
    });
    // From the older turn on, its checkpoint undoes the later turns too.
    expect((await read(threadId, older.turnId))?.files).toEqual({
      type: "available",
    });

    // The member in another organization sees no message.
    const outsider = { userId: ids.userA1, organizationId: ids.orgB };
    expect(await request(threadId, plain.turnId, outsider)).toEqual({
      type: "refused",
      reason: "not_found",
    });
    expect(await read(threadId, plain.turnId, outsider)).toBeNull();

    const running = await newTurn(threadId);
    expect(await request(threadId, older.turnId)).toEqual({
      type: "refused",
      reason: "thread_busy",
    });
    await db.delete(chatTurns).where(eq(chatTurns.id, running));

    await desktop.close();
    expect(await request(threadId, newest.turnId)).toEqual({
      type: "refused",
      reason: "desktop_offline",
    });
    expect(
      await db
        .select({ id: desktopRunnerFolderRestores.id })
        .from(desktopRunnerFolderRestores)
        .where(eq(desktopRunnerFolderRestores.chatThreadId, threadId)),
    ).toEqual([]);
  });

  test("an undo from an earlier message marks every answer it undid, and the later changes then read as undone", async () => {
    const { desktopId, desktop } = await connected();
    const threadId = await newThread();
    const earlier = await finishedTurn(desktop, desktopId, { threadId });
    const later = await finishedTurn(desktop, desktopId, { threadId });
    const undo = await accepted(threadId, earlier.turnId);
    expect((await desktop.receive("folder.restore")).runId).toBe(earlier.runId);
    desktop.send({
      type: "folder.restored",
      restoreId: undo.restoreId,
      outcome: "restored",
    });
    await settled(threadId, earlier.turnId);
    for (const { turnId } of [earlier, later]) {
      // await-in-loop: one answer read at a time.
      expect((await storedAnswerMetadata(turnId))?.localFilesUndone).toEqual({
        at: expect.any(String),
      });
    }
    // The later turn's changes went with the earlier's: its checkpoint would
    // bring back what the undo took away.
    expect(await request(threadId, later.turnId)).toEqual({
      type: "refused",
      reason: "already_undone",
    });
    // Asking again from the earlier message answers the same undo.
    expect(await request(threadId, earlier.turnId)).toEqual({
      type: "accepted",
      restore: { restoreId: undo.restoreId, state: "restored", reason: null },
    });
    // A turn after the undo can be undone again.
    const third = await finishedTurn(desktop, desktopId, { threadId });
    expect((await read(threadId, third.turnId))?.files).toEqual({
      type: "available",
    });
    await desktop.close();
  });

  test("an edit after a turn that did not finish says the agent starts over", async () => {
    const { desktopId, desktop } = await connected();
    const threadId = await newThread();
    const done = await finishedTurn(desktop, desktopId, { threadId });
    const after = await finishedTurn(desktop, desktopId, { threadId });
    expect((await read(threadId, after.turnId))?.conversation).toEqual({
      type: "continues",
    });
    await db
      .update(desktopRunnerRuns)
      .set({ outcome: "interrupted" })
      .where(eq(desktopRunnerRuns.runId, done.runId));
    expect((await read(threadId, after.turnId))?.conversation).toEqual({
      type: "restarts",
      reason: "previous_not_finished",
    });
    await desktop.close();
  });

  test("a thread that worked in no folder on a computer has no files to undo", async () => {
    const threadId = await newThread();
    const turnId = await newTurn(threadId);
    await completeTurn(threadId, turnId);
    expect(await read(threadId, turnId)).toEqual({
      files: { type: "none" },
      conversation: { type: "continues" },
      restore: null,
    });
  });

  test("a run still open in the thread refuses an undo", async () => {
    const { desktopId, desktop } = await connected();
    const threadId = await newThread();
    const done = await finishedTurn(desktop, desktopId, { threadId });
    // A run of the turn is still open on the computer.
    await startTurnRun(desktop, desktopId, { threadId, turnId: done.turnId });
    expect(await request(threadId, done.turnId)).toEqual({
      type: "refused",
      reason: "thread_busy",
    });
    await desktop.close();
  });

  test("the computer's refusal is stored with its reason, and the turn can be asked again", async () => {
    const { desktopId, desktop } = await connected();
    const threadId = await newThread();
    const { turnId } = await finishedTurn(desktop, desktopId, { threadId });
    for (const outcome of [
      "not_newest",
      "no_checkpoint",
      "folder_busy",
      "failed",
    ] as const) {
      const undo = await accepted(threadId, turnId);
      expect(undo.state).toBe("queued");
      const sent = await desktop.receive(
        "folder.restore",
        (message) =>
          message.type === "folder.restore" &&
          message.restoreId === undo.restoreId,
      );
      desktop.send({
        type: "folder.restored",
        restoreId: sent.restoreId,
        outcome,
      });
      expect(await settled(threadId, turnId)).toEqual({
        restoreId: undo.restoreId,
        state: "refused",
        reason: outcome,
      });
    }
    // A refused undo leaves nothing for the next run to be told.
    const next = await startTurnRun(desktop, desktopId, {
      threadId,
      turnId: await newTurn(threadId),
    });
    expect(JSON.stringify(next.messages)).not.toContain(FOLDER_RESTORED_NOTE);
    await desktop.close();
  });

  test("an undo no socket took expires and blocks no run after; one sent is sent again on the next socket and settles late", async () => {
    const threadId = await newThread();
    const { desktopId, desktop } = await connected();
    const { turnId, runId } = await finishedTurn(desktop, desktopId, {
      threadId,
    });
    await desktop.close();
    // The computer's row still reads connected and fresh, but no socket of
    // any API task holds it: the undo waits queued.
    await db
      .update(desktopRunners)
      .set({
        connection: "connected",
        instanceId: "api-elsewhere",
        sessionId: Bun.randomUUIDv7(),
        lastSeenAt: now(),
      })
      .where(eq(desktopRunners.desktopId, desktopId));
    const waiting = await accepted(threadId, turnId);
    expect(waiting.state).toBe("queued");
    // No run starts in the folder while the undo may still happen.
    const blockedTurn = await newTurn(threadId);
    const blocked = (
      await control.startRun({
        ...startInput(desktopId),
        chat: { threadId, turnId: blockedTurn },
      })
    ).unwrap();
    expect(blocked).toEqual({ type: "folder_busy" });
    await db.delete(chatTurns).where(eq(chatTurns.id, blockedTurn));

    clock.now += 2 * MINUTE_MS + 1;
    expect((await read(threadId, turnId))?.restore).toEqual({
      restoreId: waiting.restoreId,
      state: "expired",
      reason: null,
    });

    // Back online: the expired undo is never sent, and a new one is.
    const back = await openDesktop(undoInstance, desktopId);
    await back.hello();
    const again = await accepted(threadId, turnId);
    expect(again.restoreId).not.toBe(waiting.restoreId);
    const sent = await back.receive("folder.restore");
    expect(sent).toMatchObject({ restoreId: again.restoreId, runId });
    expect(
      back.received.filter(
        (message) =>
          message.type === "folder.restore" &&
          message.restoreId === waiting.restoreId,
      ),
    ).toEqual([]);

    // The socket drops before the answer: the next socket gets it again, and
    // its answer settles the undo however late it comes.
    await back.close();
    clock.now += 10 * MINUTE_MS;
    const later = await openDesktop(undoInstance, desktopId);
    await later.hello();
    const resent = await later.receive("folder.restore");
    expect(resent.restoreId).toBe(again.restoreId);
    later.send({
      type: "folder.restored",
      restoreId: again.restoreId,
      outcome: "restored",
    });
    expect(await settled(threadId, turnId)).toMatchObject({
      restoreId: again.restoreId,
      state: "restored",
    });
    await later.close();
  });

  test("the sweep sends an undo whose ring was lost", async () => {
    const { desktopId, desktop } = await connected();
    const threadId = await newThread();
    const { turnId } = await finishedTurn(desktop, desktopId, { threadId });
    const undo = (
      await requestFolderRestore(gatewayDb, {
        owner,
        threadId,
        messageId: await messageOf(turnId),
        restoreId: Bun.randomUUIDv7(),
        now: now(),
        seenSince: new Date(clock.now - TIMING.runnerFreshnessMs),
        expiresInMs: 2 * MINUTE_MS,
      })
    ).type;
    // Queued without ringing the doorbell, as a lost ring leaves it.
    expect(undo).toBe("queued");
    await undoInstance.gateway.sweep();
    expect((await desktop.receive("folder.restore")).folderId).toBe(threadId);
    await desktop.close();
  });
});

describe("the member's website approvals while a run goes on", () => {
  const LIBRARY = "https://fixture-library.test";
  const ARCHIVE = "https://fixture-archive.test";
  let instance: Instance;

  testState.beforeAll(async () => {
    instance = await startInstance("api-site-grants", sharedDoorbell);
  });

  /** The member allows exactly `origins` from now on. */
  const allowOnly = async (origins: readonly string[]) => {
    await db
      .delete(chatBrowserSiteGrants)
      .where(
        and(
          eq(chatBrowserSiteGrants.organizationId, owner.organizationId),
          eq(chatBrowserSiteGrants.userId, owner.userId),
        ),
      );
    if (origins.length > 0) {
      await db.insert(chatBrowserSiteGrants).values(
        origins.map((origin) => ({
          organizationId: owner.organizationId,
          userId: owner.userId,
          origin,
        })),
      );
    }
  };

  const sentSets = (desktop: FakeDesktop, runId: string) =>
    desktop.received.filter(
      (message) =>
        message.type === "run.site_grants" && message.runId === runId,
    );

  test("the computer holding the run is sent each newer set, and a new socket every set again, in order", async () => {
    await allowOnly([LIBRARY, ARCHIVE]);
    const { desktopId, runId, desktop } = await acceptedRun(instance);
    (await control.pushSiteGrants({ owner })).unwrap();
    const sent = await desktop.receive("run.site_grants", ofRun(runId));
    expect(sent.origins).toEqual([ARCHIVE, LIBRARY]);

    await allowOnly([ARCHIVE]);
    (await control.pushSiteGrants({ owner })).unwrap();
    const newer = await desktop.receive("run.site_grants", ofRun(runId));
    expect(newer).toMatchObject({ runId, origins: [ARCHIVE] });
    expect(newer.revision).not.toBe(sent.revision);
    await desktop.close();

    // The computer drops the sets it has seen and tells a revoke from the
    // set before it, so it is sent each one again.
    const back = await openDesktop(instance, desktopId);
    await back.hello([{ runId, lastSeq: 0 }]);
    // Commands go out in order: once the interrupt arrives, nothing older is
    // still to come.
    (await control.interruptRun({ owner, runId })).unwrap();
    await back.receive("run.interrupt", ofRun(runId));
    expect(sentSets(back, runId)).toEqual([sent, newer]);
    await back.close();
    await allowOnly([]);
  });
});

describe("completion runs", () => {
  const COMPLETION_RUN_MS = TIMING.leaseMs / 2;
  let instance: Instance;

  testState.beforeAll(async () => {
    instance = await startInstance("api-completions", sharedDoorbell, {
      limits: { completionRunMs: COMPLETION_RUN_MS },
    });
  });

  const COMPLETING = [
    "approvals",
    "interrupt",
    "completion",
  ] as const satisfies readonly DesktopRunnerHarnessCapability[];
  const OUTPUT_SCHEMA = {
    type: "object",
    properties: { title: { type: "string" } },
    required: ["title"],
    additionalProperties: false,
  };

  const completionInput = (desktopId: string) => ({
    owner,
    desktopId,
    harness: "codex" as const,
    harnessVersion: HARNESS_VERSION,
    model: MODEL,
    reasoningEffort: null,
    instructions: "Answer with the JSON the schema describes.",
    messages: [
      {
        role: "user" as const,
        content: "Suggest a title for the warehouse lease renewal thread.",
      },
    ],
    outputSchema: OUTPUT_SCHEMA,
  });

  const assignCompletion = async (desktopId: string) => {
    const outcome = (
      await control.startCompletionRun(completionInput(desktopId))
    ).unwrap();
    return outcome.type === "assigned"
      ? outcome.runId
      : panic(`the completion was not assigned: ${outcome.type}`);
  };

  const ackOf =
    (runId: string, seq: number) => (message: DesktopRunnerServerMessage) =>
      message.type === "ack" && message.runId === runId && message.seq === seq;

  test("only a harness that reports completion gets one, sent with no token, folder or files", async () => {
    const plainId = Bun.randomUUIDv7();
    const plain = await openDesktop(instance, plainId);
    await plain.hello();
    expect(
      (await control.startCompletionRun(completionInput(plainId))).unwrap(),
    ).toMatchObject({
      type: "harness_unavailable",
    });
    await plain.close();

    const desktopId = Bun.randomUUIDv7();
    const desktop = await openDesktop(instance, desktopId);
    await desktop.hello([], DESKTOP_RUNNER_PROTOCOL.current, COMPLETING);
    const runId = await assignCompletion(desktopId);
    expect(await desktop.receive("run.start", ofRun(runId))).toEqual({
      type: "run.start",
      kind: "completion",
      runId,
      harness: "codex",
      harnessVersion: HARNESS_VERSION,
      model: MODEL,
      reasoningEffort: null,
      instructions: "Answer with the JSON the schema describes.",
      messages: completionInput(desktopId).messages,
      outputSchema: OUTPUT_SCHEMA,
      policy: { network: "closed", fs: "none" },
    });
    desktop.send({ type: "run.accepted", runId });
    desktop.send(textEvent(runId, 1, '{"title":"Warehouse lease renewal"}'));
    desktop.send({
      type: "run.finished",
      runId,
      seq: 2,
      outcome: "completed",
      harnessSessionId: null,
    });
    await desktop.receive("ack", ackOf(runId, 2));
    expect(await runState(runId)).toMatchObject({
      state: "finished",
      outcome: "completed",
    });
    expect((await storedSeqs(runId)).map(({ seq }) => seq)).toEqual([1, 2]);
    await desktop.close();
  });

  test("files go only to a harness that takes them, each sent with a link signed for it and never its key", async () => {
    const path =
      "attachments/0192f3a0-6b1c-7d2e-8f30-0000000000f2/najemni-smlouva.pdf";
    const withFiles = (desktopId: string) => ({
      ...completionInput(desktopId),
      attachments: [
        {
          path,
          fileId: "0192f3a0-6b1c-7d2e-8f30-0000000000f2",
          fileName: "najemni-smlouva.pdf",
          s3Key: "org/lease.pdf",
        },
      ],
    });
    const plainId = Bun.randomUUIDv7();
    const plain = await openDesktop(instance, plainId);
    await plain.hello([], DESKTOP_RUNNER_PROTOCOL.current, COMPLETING);
    expect(
      (await control.startCompletionRun(withFiles(plainId))).unwrap(),
    ).toMatchObject({
      type: "harness_unavailable",
    });
    await plain.close();

    const desktopId = Bun.randomUUIDv7();
    const desktop = await openDesktop(instance, desktopId);
    await desktop.hello([], DESKTOP_RUNNER_PROTOCOL.current, [
      ...COMPLETING,
      "completion_attachments",
    ]);
    const outcome = (
      await control.startCompletionRun(withFiles(desktopId))
    ).unwrap();
    const runId =
      outcome.type === "assigned"
        ? outcome.runId
        : panic(`the completion was not assigned: ${outcome.type}`);
    const start = await desktop.receive("run.start", ofRun(runId));
    expect(start).toMatchObject({
      kind: "completion",
      attachments: [
        { path, url: "https://files.example.test/org/lease.pdf?signed" },
      ],
    });
    expect(JSON.stringify(start)).not.toContain("s3Key");
    await desktop.close();
  });

  test("a completion no computer accepts ends as lost within seconds, not the unaccepted window", async () => {
    expect(DESKTOP_RUNNER_LIMITS.completionAcceptMs).toBeLessThan(
      DESKTOP_RUNNER_LIMITS.unacceptedRunMs,
    );
    const desktopId = Bun.randomUUIDv7();
    await insertReadyRunner(desktopId, COMPLETING);
    const runId = await assignCompletion(desktopId);
    clock.now += DESKTOP_RUNNER_LIMITS.completionAcceptMs - 1;
    await instance.gateway.sweep();
    expect((await runState(runId))?.state).toBe("assigned");
    clock.now += 1;
    await instance.gateway.sweep();
    expect(await runState(runId)).toMatchObject({
      state: "lost",
      acceptedAt: null,
    });
  });

  test("an open completion is cancelled once no caller waits for it, and kept only briefly once it ended", async () => {
    const desktopId = Bun.randomUUIDv7();
    const desktop = await openDesktop(instance, desktopId);
    await desktop.hello([], DESKTOP_RUNNER_PROTOCOL.current, COMPLETING);
    const runId = await assignCompletion(desktopId);
    await desktop.receive("run.start", ofRun(runId));
    desktop.send({ type: "run.accepted", runId });
    desktop.send(textEvent(runId, 1, "Working"));
    await desktop.receive("ack", ackOf(runId, 1));
    await instance.gateway.sweep();
    expect(desktop.received.some(({ type }) => type === "run.cancel")).toBe(
      false,
    );

    clock.now += COMPLETION_RUN_MS + 1;
    await instance.gateway.sweep();
    await desktop.receive("run.cancel", ofRun(runId));
    desktop.send({
      type: "run.finished",
      runId,
      seq: 2,
      outcome: "cancelled",
      harnessSessionId: null,
    });
    await desktop.receive("ack", ackOf(runId, 2));
    expect((await runState(runId))?.state).toBe("finished");

    // An ended chat run is kept for its full window; a completion only
    // until its caller has read the answer.
    expect(DESKTOP_RUNNER_LIMITS.completionRetentionMs).toBeLessThan(
      DESKTOP_RUNNER_LIMITS.endedRunRetentionMs,
    );
    clock.now += DESKTOP_RUNNER_LIMITS.completionRetentionMs + 1;
    await instance.gateway.sweep();
    expect(await runState(runId)).toBeNull();
    expect(await storedSeqs(runId)).toEqual([]);
    await desktop.close();
  });

  test("concurrent completion assignments cannot exceed the member's capacity", async () => {
    const desktopId = Bun.randomUUIDv7();
    await insertReadyRunner(desktopId, COMPLETING);
    const outcomes = await Promise.all(
      Array.from({ length: 4 }, async () =>
        (await control.startCompletionRun(completionInput(desktopId))).unwrap(),
      ),
    );
    expect(outcomes.map(({ type }) => type).toSorted()).toEqual([
      "assigned",
      "assigned",
      "assigned",
      "completion_busy",
    ]);
  });
});

describe("chat runs under the organization's network limit", () => {
  const limited = (desktopId: string) => ({
    ...startInput(desktopId),
    network: { mode: "closed" } as const satisfies LocalRunNetworkPolicy,
  });
  const asking = (desktopId: string) => ({
    ...startInput(desktopId),
    network: {
      mode: "ask",
      domains: ["registry.npmjs.org"],
    } as const satisfies LocalRunNetworkPolicy,
  });

  test("a harness that does not report the capability is never routed a limited run", async () => {
    const desktopId = Bun.randomUUIDv7();
    await insertReadyRunner(desktopId);
    expect((await control.startRun(limited(desktopId))).unwrap()).toEqual({
      type: "network_policy_unavailable",
    });
  });

  test("a harness that keeps a limit but cannot ask is routed a closed run and never an ask run", async () => {
    const desktopId = Bun.randomUUIDv7();
    await insertReadyRunner(desktopId, [
      "approvals",
      "interrupt",
      "network_policy",
    ]);
    expect((await control.startRun(asking(desktopId))).unwrap()).toEqual({
      type: "network_policy_unavailable",
    });
    expect((await control.startRun(limited(desktopId))).unwrap().type).toBe(
      "assigned",
    );
  });
});

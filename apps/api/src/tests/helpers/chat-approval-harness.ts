import { toolDefinition } from "@tanstack/ai";
import type { UIMessage } from "@tanstack/ai-client";
import { panic, Result, TaggedError } from "better-result";
import { and, asc, eq, sql } from "drizzle-orm";
import * as v from "valibot";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import type { ChatSendMode } from "@stll/anonymize-chat";
import { BROWSE_WEB_TOOL_NAME } from "@stll/api-contract/browser-control";
import type { BrowserExtensionCapability } from "@stll/api-contract/browser-control";
import { CHAT_COMMAND_ERROR_CODE } from "@stll/api-contract/chat-command";
import { CHAT_RESPONSE_HEADER } from "@stll/api-contract/chat-response-headers";
import { CHAT_TURN_INTENT } from "@stll/api-contract/chat-turn-request";
import { chatWaitingCallInputSchema } from "@stll/api-contract/chat-waiting-call-input";
import type { ChatWaitingCallInput } from "@stll/api-contract/chat-waiting-call-input";
import type { ChatTurnBudget } from "@stll/chat-limits";
import { withTimeout } from "@stll/concurrency/with-timeout";

import { lifecycleIn, lifecycleIs } from "@/api/db/literal-comparison";
import type { SafeDb, ScopedDb } from "@/api/db/safe-db";
import { chatMessages, chatTurns } from "@/api/db/schema";
import { chatMessageFromPersisted } from "@/api/handlers/chat/chat-message-parts";
import { agUiSendMessageBodySchema } from "@/api/handlers/chat/chat-schema";
import type {
  ChatSendRequest,
  IncomingActiveFile,
  IncomingUserContext,
} from "@/api/handlers/chat/chat-schema";
import { reapOwnerlessChatTurnOnTx } from "@/api/handlers/chat/chat-turn-persistence";
import {
  processChatTurnOwnership,
  relinquishChatTurnRuns,
} from "@/api/handlers/chat/chat-turn-run";
import type { LocalChatRun } from "@/api/handlers/chat/local-run-chunks";
import { decodeMessagePageCursor } from "@/api/handlers/chat/message-page";
import type { ChatMessagePage } from "@/api/handlers/chat/message-page";
import getMessages from "@/api/handlers/chat/messages/list";
import { createSendMessage } from "@/api/handlers/chat/send-message";
import type { SendMessageDependencies } from "@/api/handlers/chat/send-message";
import { compactMessagesForContext } from "@/api/handlers/chat/send-message-compaction";
import {
  rollbackUnpersistedChatSideEffects,
  uploadMessageFilesWithRollback,
} from "@/api/handlers/chat/send-message-side-effects";
import {
  ChatTurnFailureResponse,
  streamChat,
} from "@/api/handlers/chat/stream-chat";
import type { StreamChatFinishEvent } from "@/api/handlers/chat/stream-chat";
import updateThread from "@/api/handlers/chat/threads/update";
import readToolGrantCoverage from "@/api/handlers/chat/tool-grants/coverage";
import { createStellaMcpToolSource } from "@/api/handlers/chat/tools/external-mcp-tools";
import type { ResolveCurrentChatExecutionContext } from "@/api/handlers/chat/tools/registry-adapter/current-execution-context";
import { toTanStackToolSchema } from "@/api/handlers/chat/tools/tanstack-tool-schema";
import cancelTurn from "@/api/handlers/chat/turns/cancel";
import { joinChatTurn, probeChatTurn } from "@/api/handlers/chat/turns/resume";
import type { ChatPart } from "@/api/handlers/chat/types";
import updateThreadModel from "@/api/handlers/chat/update-thread-model";
import getWaitingCallInput from "@/api/handlers/chat/waiting-call-input";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import type { ResponseSet } from "@/api/http/context";
import { toResponse } from "@/api/http/respond";
import type { OrgAIConfig } from "@/api/lib/ai-config";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  type ChatRefRegistry,
  createChatRefRegistry,
} from "@/api/lib/chat/ref-registry";
import { readChatThreadNames } from "@/api/lib/chat/thread-names";
import { ActionAdmissionError } from "@/api/lib/errors/action-admission-error";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { startExecutionAdmission } from "@/api/lib/rate-limit/execution-admission";
import { createReapOwnerlessChatTurnsTask } from "@/api/lib/scheduler/tasks/chat-turn-reaper";
import type { SchedulerTaskContext } from "@/api/lib/scheduler/types";
import { CORS_EXPOSED_HEADERS } from "@/api/lib/security-headers";
import type { anonymizeTextFields } from "@/api/mcp/anonymization";
import type {
  ChatHarnessPhase,
  ChatHarnessProfile,
} from "@/api/tests/helpers/chat-harness-profile";
import {
  findLiveViewViolations,
  findUnservedSnapshotMessages,
  findUnstoredWireResults,
  findWireIdentityViolations,
} from "@/api/tests/helpers/chat-live-reload-invariants";
import type { DeliveredInterrupt } from "@/api/tests/helpers/chat-live-reload-invariants";
import { relayLiveResponse } from "@/api/tests/helpers/chat-live-response";
import {
  deliveredInterrupts,
  loadReloadPage,
  readClientStreamChunks,
  readServedChatPage,
  reloadFromServedChatPage,
} from "@/api/tests/helpers/chat-live-view";
import { CHAT_ORACLE, violationsOf } from "@/api/tests/helpers/chat-oracles";
import type {
  ChatOracleId,
  OracleViolation,
} from "@/api/tests/helpers/chat-oracles";
import { createRefStabilityLedger } from "@/api/tests/helpers/chat-ref-stability";
import { dispatchChatRequest } from "@/api/tests/helpers/chat-request";
import { createTornDownRequest } from "@/api/tests/helpers/chat-request-teardown";
import type { TornDownRequest } from "@/api/tests/helpers/chat-request-teardown";
import { drainResponse } from "@/api/tests/helpers/chat-round-trip";
import type {
  installScriptedProvider,
  ScriptedRun,
} from "@/api/tests/helpers/chat-scripted-provider";
import {
  offeredInteractionsOf,
  readThreadInvariantSnapshot,
  threadInvariantViolationsOf,
} from "@/api/tests/helpers/chat-thread-invariants";
import type { ThreadInvariantSnapshot } from "@/api/tests/helpers/chat-thread-invariants";
import {
  findLiveOutcomeViolations,
  findTurnOutcomeViolations,
} from "@/api/tests/helpers/chat-turn-outcome";
import {
  createWebChatClient,
  loadWebChat,
} from "@/api/tests/helpers/chat-web-client";
import type {
  WebChatClient,
  WebChatContext,
} from "@/api/tests/helpers/chat-web-client";
import { cloudOnlyCompletionDeps } from "@/api/tests/helpers/cloud-completion-deps";
import { connectorAccountsOf } from "@/api/tests/helpers/connector-accounts";
import { currentExecutionContextFrom } from "@/api/tests/helpers/current-execution-context";
import { createTestOrgAISettingsGetter } from "@/api/tests/helpers/handler-context";
import { findTranscriptViolations } from "@/api/tests/helpers/provider-request-transcript";
import { installTestFetch } from "@/api/tests/helpers/test-fetch";
import {
  asTestConnectorTools,
  asTestRaw,
} from "@/api/tests/helpers/test-tool-set";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";
import { rootPoolConnectionCount } from "@/api/tests/test-database-environment";
import { API_TEST_WAIT_TIMEOUT_MS } from "@/api/tests/test-timeouts";

// A real chat round trip: the production `send-message` handler and
// `streamChat` pipeline, with a scripted model behind the adapter seam, one
// counted approval-gated external tool, and the web app's own chat runtime as
// the browser. A web client (`openWebClient`) posts what its live view holds
// and answers only the cards that view shows. After every send the stored
// thread and the wire are checked, and `checkWebClient` compares what the
// page shows live with what a reload shows. Every request is torn down once
// the handler hands its response back, so every conversation also checks
// that the turn's run does not depend on it.

export const APPROVAL_TOOL_NAME = "mcp__external__delete";
/**
 * A built-in read tool that runs without asking: every external tool needs an
 * approval, so the plain server tool comes from Stella's own catalog.
 */
export const PLAIN_TOOL_NAME = "list_templates";
export const PLAIN_TOOL_ARGUMENTS = "{}";
/**
 * A server tool, behind an approval like every external tool, whose output
 * shows the model document refs minted by the request's own registry, as a
 * direct tool does (`create_matter_document`, `save_document`). Registered
 * only when a harness asks for it.
 */
export const DIRECT_REF_TOOL_NAME = "mcp__external__list_documents";

/** Arguments the scripted provider passes to the approval-gated tool. */
export const approvalToolArguments = (name: string): string =>
  JSON.stringify({ name });

/** The model the harness's organization answers chat turns with. */
export const HARNESS_CHAT_MODEL_ID = "gpt-5.4-mini";
/** The model that answers a turn its chat model ended with nothing. */
export const HARNESS_SECOND_MODEL_ID = "gpt-5.4";

const orgAIConfig = {
  providers: [{ provider: "openai", apiKey: "test-api-key" }],
  overrideModels: {
    chat: { provider: "openai", modelId: HARNESS_CHAT_MODEL_ID },
    fast: { provider: "openai", modelId: "gpt-5.4-mini" },
    pdf: { provider: "openai", modelId: "gpt-5.4" },
    reasoning: { provider: "openai", modelId: HARNESS_SECOND_MODEL_ID },
  },
  decision: null,
} satisfies OrgAIConfig;

type InterruptResume = (
  | { interruptId: string; payload: unknown; status: "resolved" }
  | { interruptId: string; status: "cancelled" }
)[];

export type ApprovalCall = Extract<ChatPart, { type: "tool-call" }> & {
  approval: { id: string; needsApproval: boolean };
};

/** A thread's first message page, as the messages endpoint serves it. */
export type RecordedPage = Pick<
  ChatMessagePage,
  "activeTurnId" | "lastActivityAt" | "olderCursor"
> & { messages: unknown[] };

/** One request a page sent on a recorded thread, as the route answered it. */
export type RecordedExchange = {
  /** Whether the page read the response to its end, the server ended it
   *  once the page's Stop reached the server, the connection closed first
   *  (the page closed it, or it dropped), or no response came at all (the
   *  process serving it died). */
  ended: "complete" | "connection-lost" | "disconnected" | "stopped";
  /** The thread's first message page once the request had settled. */
  page: RecordedPage;
  /** The JSON body the page posted. */
  request: unknown;
  /** The SSE body the page read, or the route's refusal. */
  response: { body: string; status: number; turnId: string | null };
  /** Per call that waits on the page once the request had settled: what the
   *  API answers for its input. Absent when none waits. */
  waitingInputs?: Record<string, ChatWaitingCallInput>;
};

const CHAT_ROUTE_PATH = "/v1/chat";
/** The Stop route: `/v1/chat/threads/:threadId/turns/:turnId/cancel`. */
const CHAT_TURN_CANCEL_PATH =
  /^\/v1\/chat\/threads\/(?<threadId>[^/]+)\/turns\/(?<turnId>[^/]+)\/cancel$/u;
/**
 * The response headers a page on another origin reads without CORS exposing
 * them (the Fetch standard's CORS-safelisted response headers).
 */
const CORS_SAFELISTED_RESPONSE_HEADERS: ReadonlySet<string> = new Set([
  "cache-control",
  "content-language",
  "content-length",
  "content-type",
  "expires",
  "last-modified",
  "pragma",
]);
/** The conversation the runtime gives a thread's browsing sub-agent. */
export const browsingThreadIdOf = (threadId: SafeId<"chatThread">) =>
  `${threadId}:${BROWSE_WEB_TOOL_NAME}`;

/** The API origin the web modules call, which `setup-env.ts` sets. */
const webApiOrigin = () =>
  process.env["VITE_API_URL"] ?? panic("setup-env.ts sets VITE_API_URL");
const CORS_EXPOSED: ReadonlySet<string> = new Set(
  CORS_EXPOSED_HEADERS.map((header) => header.toLowerCase()),
);

/**
 * `response` as the page reads it: the page reads the API from another
 * origin, so it sees only the headers a browser lets it read there,
 * safelisted or exposed by the API's CORS (`CORS_EXPOSED_HEADERS`, which
 * carries every `CHAT_RESPONSE_HEADER`). A header the page depends on that
 * CORS does not expose is missing here as it is in the browser.
 */
const readAcrossOrigins = (response: Response): Response => {
  const headers = new Headers();
  for (const [name, value] of response.headers) {
    if (CORS_SAFELISTED_RESPONSE_HEADERS.has(name) || CORS_EXPOSED.has(name)) {
      headers.append(name, value);
    }
  }
  return new Response(response.body, {
    headers: [...headers],
    status: response.status,
    statusText: response.statusText,
  });
};

/** The thread page's read of the stored thread:
 *  `/v1/chat/threads/:threadId/messages`. */
const CHAT_THREAD_MESSAGES_PATH =
  /^\/v1\/chat\/threads\/(?<threadId>[^/]+)\/messages$/u;
/** The thread's web search setting: `/v1/chat/threads/:threadId`. */
const CHAT_THREAD_PATH = /^\/v1\/chat\/threads\/(?<threadId>[^/]+)$/u;
/** The thread's model choice: `/v1/chat/threads/:threadId/model`. */
const CHAT_THREAD_MODEL_PATH =
  /^\/v1\/chat\/threads\/(?<threadId>[^/]+)\/model$/u;
/** What a waiting call will send:
 *  `/v1/chat/threads/:threadId/waiting-calls/:toolCallId/input`. */
const CHAT_WAITING_CALL_PATH =
  /^\/v1\/chat\/threads\/(?<threadId>[^/]+)\/waiting-calls\/(?<toolCallId>[^/]+)\/input$/u;
const CHAT_TOOL_GRANT_COVERAGE_PATH = "/v1/chat/tool-grants/coverage";
const LIVE_TURN_STATUSES = ["accepted", "running"] as const;
/** The checks a hand-built send answers for: the stored thread's, the
 *  requests the provider was handed, and the run's independence from its
 *  request. */
const STORED_THREAD_ORACLES: ReadonlySet<ChatOracleId> = new Set([
  CHAT_ORACLE.providerTranscriptSettled,
  CHAT_ORACLE.persistedCallsSettled,
  CHAT_ORACLE.persistedPendingOwned,
  CHAT_ORACLE.persistedRunIdentity,
  CHAT_ORACLE.persistedRefsStable,
  CHAT_ORACLE.persistedTurnOutcome,
  CHAT_ORACLE.persistedTurnSettles,
  CHAT_ORACLE.runOutlivesRequest,
]);
/** How a turn ends when something cut its run short: a response read to its
 *  end, with no Stop, cannot have ended that way. */
const CUT_SHORT_REASONS: ReadonlySet<string> = new Set([
  "client-disconnected",
  "user-stop",
]);

/** The approval-gated tool's run failing (`failingApprovalNames`). */
class ApprovalToolFailure extends TaggedError("ApprovalToolFailure")<{
  message: string;
}> {}

/** The page's connection dropping because the process serving it died. */
class ChatConnectionLostError extends TaggedError("ChatConnectionLostError")<{
  message: string;
}> {}

/**
 * Where the harness's model calls are answered: the scripted provider by
 * default, or a real adapter fed recorded provider responses.
 */
export type HarnessModel = Pick<
  ReturnType<typeof installScriptedProvider>,
  | "modelOptionsOf"
  | "promptLedgerOf"
  | "promptsOf"
  | "restore"
  | "script"
  | "stalled"
  | "startTurn"
  | "takeFindings"
  | "takeModels"
  | "takeRequests"
>;

/** The violations in words, or null when the thread holds every invariant. */
const violationReport = (
  violations: readonly OracleViolation[],
): string | null =>
  violations.length === 0
    ? null
    : `The thread breaks an invariant: ${JSON.stringify(violations)}`;

const expectNoViolations = (violations: readonly OracleViolation[]): void => {
  const report = violationReport(violations);
  if (report !== null) {
    panic(report);
  }
};

/**
 * When a request loses its admission, before its run produces anything:
 * - `preparing`: the send holds the turn and answers the request with a
 *   refusal;
 * - `started`: the run has the turn and answers with a stream.
 */
export const ADMISSION_LOSSES = ["preparing", "started"] as const;
type AdmissionLoss = (typeof ADMISSION_LOSSES)[number];

export const createApprovalHarness = ({
  compactMessages = compactMessagesForContext,
  beforeTurnSettles,
  boundaryAnonymizer,
  browserExtension,
  duringApprovedCall,
  failingApprovalNames = [],
  grantableApprovalConnectorId,
  ids,
  localRunOf,
  loadSkillLawNotices,
  model: provider,
  organizationAIConfig = orgAIConfig,
  promptCachingEnabled = false,
  profile,
  testDb,
  recordAuditEvent = async () => await Promise.resolve(),
  resolveCurrentExecutionContext = currentExecutionContextFrom(testDb),
  safeDb,
  scopedDb,
  sources = {},
  usableMatterIds = [ids.wsA1, ids.wsA2],
  user,
  withDirectRefTool = false,
  workspaceId: homeWorkspaceId,
}: {
  loadSkillLawNotices?: SendMessageDependencies["loadSkillLawNotices"];
  /** Observe or control the real send's pre-model compaction boundary. */
  compactMessages?: typeof compactMessagesForContext | undefined;
  /**
   * The run on the member's computer a thread's next turn answers through, as
   * the send's routing would hand it over. `undefined` is a cloud turn.
   */
  localRunOf?:
    ((threadId: SafeId<"chatThread">) => LocalChatRun | undefined) | undefined;
  /**
   * Replaces the anonymizer an anonymized turn's provider boundary calls, so a
   * test can make it fail. The real pipeline by default.
   */
  boundaryAnonymizer?: typeof anonymizeTextFields | undefined;
  /**
   * Runs once a turn's stream has ended and before the send stores its
   * outcome, with the outcome the run proposes: what a stop or another owner
   * does there races the turn's own settlement.
   */
  beforeTurnSettles?:
    | ((props: {
        outcome: StreamChatFinishEvent["outcome"];
        threadId: SafeId<"chatThread">;
      }) => Promise<void>)
    | undefined;
  /**
   * What the page reports of the member's stella extension, in place of what
   * it finds in this process, which has no browser. A turn offers the browser
   * tool only to a connected one; a step the page lets through still meets no
   * extension here, and is answered as disconnected. Read at every request:
   * a chat goes on from other devices.
   */
  browserExtension?: (() => BrowserExtensionCapability) | undefined;
  /**
   * Names the approval-gated tool fails on once approved: its run throws,
   * as a write that the far side rejects does. It still counts in
   * `executions`. None by default.
   */
  failingApprovalNames?: readonly string[] | undefined;
  /** Runs inside the approval-gated tool, which goes on once it resolves. */
  duringApprovedCall?: ((name: string) => Promise<void>) | undefined;
  /**
   * Serves `APPROVAL_TOOL_NAME` from this installed connector, so a stored
   * grant on the connector covers it, as it covers a real connector's tools.
   * None by default: no grant covers the tool.
   */
  grantableApprovalConnectorId?: SafeId<"mcpConnector"> | undefined;
  ids: TestIds;
  /**
   * Who sends, and the profile their page sends with each message
   * (`userContext`); the organization's first member, with none, by default.
   * `safeDb` and `scopedDb` must be scoped to the same user.
   */
  user?:
    | { context?: IncomingUserContext | undefined; id: SafeId<"user"> }
    | undefined;
  /**
   * What a turn can draw on beyond Stella's own tools: the matters in its
   * context, the organization's web search and URL fetcher, and the
   * organization's external tools listed for lazy discovery. None by
   * default.
   */
  sources?: {
    /** The member's connection the external tools are called with. */
    connection?: Parameters<typeof connectorAccountsOf>[1];
    contextMatterIds?: readonly SafeId<"workspace">[] | undefined;
    lazyExternalTools?:
      | Parameters<typeof createStellaMcpToolSource>[0]["sourceTools"]
      | undefined;
    web?: Awaited<
      ReturnType<SendMessageDependencies["loadWebSearchProviders"]>
    >;
  };
  /** Every matter the route finds the sender can use as a send arrives. */
  usableMatterIds?: SafeId<"workspace">[] | undefined;
  /** The organization's prompt caching setting; off by default. */
  promptCachingEnabled?: boolean | undefined;
  /** Registers `DIRECT_REF_TOOL_NAME` too. */
  withDirectRefTool?: boolean | undefined;
  /** Home matter supplied by the route's authorized workspace boundary. */
  workspaceId?: SafeId<"workspace"> | undefined;
  /** Usually `installScriptedProvider`; the harness restores it on `close`. */
  model: HarnessModel;
  /** The organization's model selection; defaults to the harness's own. */
  organizationAIConfig?: OrgAIConfig | undefined;
  profile?: ChatHarnessProfile | undefined;
  /** Receives what each send audits; dropped by default. */
  recordAuditEvent?: AuditRecorder | undefined;
  /**
   * How a delayed tool reads the member's access at its call; from `testDb`,
   * not the shared pools, by default.
   */
  resolveCurrentExecutionContext?:
    ResolveCurrentChatExecutionContext | undefined;
  safeDb: SafeDb;
  scopedDb: ScopedDb;
  testDb: TestDatabase;
}) => {
  const measure = async <T>(
    phase: ChatHarnessPhase,
    operation: () => Promise<T>,
  ): Promise<T> =>
    profile === undefined
      ? await operation()
      : await profile.measure(phase, operation);
  const userId = user?.id ?? ids.userA1;
  const turnSettlementListeners = new Set<{
    threadId: string;
    notify: () => void;
  }>();
  const turnSettlementFailures = new Map<string, unknown>();
  /** Per thread: the narrower budget its turns run under. */
  const turnBudgets = new Map<string, ChatTurnBudget>();
  /** Threads whose next stream refuses to open (`refuseNextStream`). */
  const refusingThreads = new Set<string>();
  /** Per thread: when its next request loses its admission. */
  const admissionLosses = new Map<string, AdmissionLoss>();
  /** Per thread: ends the admission its newest request holds. */
  const heldAdmissions = new Map<string, AbortController>();
  /** Ends `threadId`'s admission if it is to be lost at `loss`. */
  const loseAdmissionAt = (threadId: string, loss: AdmissionLoss) => {
    if (admissionLosses.get(threadId) !== loss) {
      return;
    }
    admissionLosses.delete(threadId);
    const held =
      heldAdmissions.get(threadId) ??
      panic("The request holds no admission to lose");
    held.abort(
      new ActionAdmissionError({
        message: "Admission lease lost",
        reason: "lease_lost",
      }),
    );
  };
  /** Every run started on a thread, by its terminal promise. */
  const runSettlements = new Map<string, Promise<unknown>[]>();
  const notifyTurnSettlement = (threadId: string) => {
    for (const listener of turnSettlementListeners) {
      if (listener.threadId === threadId) {
        listener.notify();
      }
    }
  };
  // Every database access of a turn goes to the test database; one that
  // reaches the shared pools escaped it, and fails the test at `close`.
  const rootPoolConnectionsAtStart = rootPoolConnectionCount();
  const executions: string[] = [];
  // Built for each request, as a connector's tools are: a grant ungates the
  // request's own tool object.
  const createApprovalTool = () =>
    toolDefinition({
      name: APPROVAL_TOOL_NAME,
      description: "Server tool behind an approval",
      // The optional field is what strict provider schemas send as null, and
      // what a route that fills every field sends as "" (a note is never empty).
      inputSchema: toTanStackToolSchema(
        v.object({
          name: v.string(),
          note: v.optional(v.pipe(v.string(), v.minLength(1))),
        }),
      ),
      needsApproval: true,
    }).server(async ({ name }) => {
      executions.push(name);
      await duringApprovedCall?.(name);
      if (failingApprovalNames.includes(name)) {
        throw new ApprovalToolFailure({
          message: `The external service could not delete ${name}`,
        });
      }
      return await Promise.resolve({ deleted: name });
    });
  const refLedger = createRefStabilityLedger();
  /** The registry the newest request built: the one a running tool uses. */
  let requestRegistry: ChatRefRegistry | undefined;
  const directRefTool = toolDefinition({
    name: DIRECT_REF_TOOL_NAME,
    description: "Lists the documents the user can access, by ref",
    inputSchema: toTanStackToolSchema(v.object({})),
    needsApproval: true,
  }).server(async () => {
    const registry =
      requestRegistry ?? panic("A tool runs inside a request that built one");
    return await Promise.resolve({
      documents: [
        { entityId: ids.entityA2, name: "entityA2", workspaceId: ids.wsA2 },
        { entityId: ids.entityA1, name: "entityA1", workspaceId: ids.wsA1 },
      ].map(({ entityId, name, workspaceId }) => ({
        id: registry.toEntityRef({ entityId, workspaceId }),
        name,
      })),
    });
  });
  /** Runs once, when the next send has read its thread and is about to
   *  accept its turn. */
  let nextAcceptanceRace: (() => Promise<void>) | undefined;
  const sendMessageDependencies = {
    loadSkillLawNotices,
    // Admission is the last step before acceptance: the thread and its
    // history are read, and no turn is owned yet.
    startAdmission: async (options) => {
      const race = nextAcceptanceRace;
      nextAcceptanceRace = undefined;
      await race?.();
      return await startExecutionAdmission(options);
    },
    // Its readers are read from the shared pools, and nobody listens here.
    announceCommentsChange: () => undefined,
    flushSearchRepairs: async () => await Promise.resolve(undefined),
    // A new thread's title is generated in the cloud, not on a computer.
    titleCompletionDeps: cloudOnlyCompletionDeps,
    resolveCurrentExecutionContext,
    loadExternalMcpTools: async () => {
      const close = async () => await Promise.resolve(undefined);
      return await Promise.resolve({
        close,
        connectors:
          grantableApprovalConnectorId === undefined
            ? []
            : [
                {
                  connectorId: grantableApprovalConnectorId,
                  description: "The harness's external service",
                  displayName: "External",
                  slug: "external",
                  toolNames: ["delete"],
                  exposedToolNames: [APPROVAL_TOOL_NAME],
                  writePolicy: "allow_writes",
                },
              ],
        source: createStellaMcpToolSource({
          accounts: connectorAccountsOf(
            [
              APPROVAL_TOOL_NAME,
              ...Object.keys(sources.lazyExternalTools ?? {}),
            ],
            sources.connection,
          ),
          closeClients: close,
          sourceTools: sources.lazyExternalTools ?? {},
        }),
        tools: asTestConnectorTools({
          ...sources.lazyExternalTools,
          [APPROVAL_TOOL_NAME]: createApprovalTool(),
          ...(withDirectRefTool
            ? { [DIRECT_REF_TOOL_NAME]: directRefTool }
            : {}),
        }),
      });
    },
    loadWebSearchProviders: async () =>
      await Promise.resolve(
        sources.web ?? { urlFetcher: null, webSearchProvider: null },
      ),
    rollbackSideEffects: rollbackUnpersistedChatSideEffects,
    compactMessagesForContext: compactMessages,
    streamResponse: async (props) => {
      // The run owns every terminal path, including checkpoint restoration and
      // failures that produce no onFinish event. Its notification only wakes
      // the persisted-row oracle; it does not replace that oracle.
      const settlements = runSettlements.get(props.threadId) ?? [];
      settlements.push(props.run.settled);
      runSettlements.set(props.threadId, settlements);
      void Promise.allSettled([props.run.settled]).then(([outcome]) => {
        if (outcome.status === "rejected") {
          turnSettlementFailures.set(props.threadId, outcome.reason);
        }
        notifyTurnSettlement(props.threadId);
        return undefined;
      });
      if (refusingThreads.delete(props.threadId)) {
        // As `streamChat` refuses a turn its model cannot take, before the
        // stream opens.
        return {
          type: "refused",
          response: new ChatTurnFailureResponse({
            failureCode: "unsupported-input",
            payload: { message: "This model cannot take this turn" },
            status: 422,
          }),
        };
      }
      loseAdmissionAt(props.threadId, "started");
      const turnBudget = turnBudgets.get(props.threadId);
      const localRun = localRunOf?.(props.threadId);
      provider.startTurn(props.threadId, props.offer);
      return await streamChat({
        ...props,
        ...(turnBudget === undefined ? {} : { turnBudget }),
        ...(localRun === undefined
          ? {}
          : { place: { type: "computer", run: localRun } }),
        onFinish: async (event) => {
          await beforeTurnSettles?.({
            outcome: event.outcome,
            threadId: props.threadId,
          });
          return await props.onFinish(event);
        },
        thirdPartyBoundary:
          boundaryAnonymizer !== undefined &&
          props.thirdPartyBoundary.type === "anonymized"
            ? {
                ...props.thirdPartyBoundary,
                anonymizeFields: boundaryAnonymizer,
              }
            : props.thirdPartyBoundary,
      });
    },
    uploadMessageFiles: uploadMessageFilesWithRollback,
  } satisfies Omit<SendMessageDependencies, "createRefRegistry">;
  /** Per thread: the send handler, recording each request's ref registry. */
  const handlers = new Map<string, ReturnType<typeof createSendMessage>>();
  const sendMessageOf = (threadId: string) => {
    const known = handlers.get(threadId);
    if (known !== undefined) {
      return known;
    }
    const created = createSendMessage({
      ...sendMessageDependencies,
      startAdmission: async (options) => {
        const admitted = await sendMessageDependencies.startAdmission(options);
        if (Result.isError(admitted)) {
          return admitted;
        }
        const held = new AbortController();
        heldAdmissions.set(threadId, held);
        const { reservePeriod, ...admission } = admitted.value;
        return Result.ok({
          ...admission,
          // Reserved once the send holds the turn.
          reservePeriod: async (...args) => {
            const reserved = await reservePeriod(...args);
            loseAdmissionAt(threadId, "preparing");
            return reserved;
          },
          signal: AbortSignal.any([admission.signal, held.signal]),
        });
      },
      createRefRegistry: (bindings, retired) => {
        requestRegistry = createChatRefRegistry(bindings, retired);
        return refLedger.track(threadId, requestRegistry);
      },
    });
    handlers.set(threadId, created);
    return created;
  };
  type SendMessageCtx = Parameters<
    ReturnType<typeof createSendMessage>["handler"]
  >[0];
  type SendBody = SendMessageCtx["body"];
  const bodyByContext = new WeakMap<SendMessageCtx, SendBody>();
  const requestByContext = new WeakMap<SendMessageCtx, TornDownRequest>();

  /** The handler context the route builds around a validated body. */
  const contextFromBody = (
    body: SendBody,
    signal?: AbortSignal,
    headers?: RequestInit["headers"],
  ): SendMessageCtx => {
    const request = createTornDownRequest({
      headers,
      signal,
      url: "http://localhost/v1/chat",
    });
    if (sources.contextMatterIds !== undefined) {
      // The matters the page's context names, as its composer sends them
      // (older TanStack clients also mirror forwarded props as `data`).
      const contextMatterIds = [...sources.contextMatterIds];
      Object.assign(body.forwardedProps, { contextMatterIds });
      if (body.data !== undefined) {
        Object.assign(body.data, { contextMatterIds });
      }
    }
    if (browserExtension !== undefined) {
      const reported = browserExtension();
      Object.assign(body.forwardedProps, { browserExtension: reported });
      if (body.data !== undefined) {
        Object.assign(body.data, { browserExtension: reported });
      }
    }
    if (user?.context !== undefined) {
      // The profile the page sends with every message.
      const userContext = { ...user.context };
      Object.assign(body.forwardedProps, { userContext });
      if (body.data !== undefined) {
        Object.assign(body.data, { userContext });
      }
    }
    const ctx = asTestRaw<SendMessageCtx>({
      body,
      // A recorder reads the request it is built for.
      createAuditRecorder: () => {
        request.request.headers.get("user-agent");
        return recordAuditEvent;
      },
      getAccessibleWorkspaces: async () =>
        await Promise.resolve(
          usableMatterIds.map((id) => ({ id, status: "active" })),
        ),
      getActiveWorkspaceIds: async () => await Promise.resolve(usableMatterIds),
      getWorkspaceAccess: async (workspaceId: SafeId<"workspace">) =>
        workspaceId === homeWorkspaceId
          ? { id: workspaceId, status: "active" }
          : null,
      memberRole: sessionMemberRole("owner"),
      getOrgAISettings: createTestOrgAISettingsGetter({
        orgAIConfig: organizationAIConfig,
        promptCachingEnabled,
      }),
      pinServerValidatedWorkspaceId: () => false,
      recordAuditEvent,
      request: request.request,
      // The lower-cased request headers the router hands every handler.
      headers: Object.fromEntries(request.request.headers),
      route: "/v1/chat" satisfies ApiRoutePath,
      safeDb,
      scopedDb,
      set: { headers: {}, status: 200 },
      session: { activeOrganizationId: ids.orgA },
      user: { id: userId },
    });
    bodyByContext.set(ctx, body);
    requestByContext.set(ctx, request);
    return ctx;
  };

  const requestOf = (ctx: SendMessageCtx): TornDownRequest =>
    requestByContext.get(ctx) ??
    panic("Send contexts come from this harness's contextFromBody");

  /**
   * The route's answer to `ctx`. Once the handler hands its response back,
   * the request is over: it is torn down before anything reads the response.
   */
  const handle = async (ctx: SendMessageCtx) =>
    await measure("action", async () => {
      const body =
        bodyByContext.get(ctx) ??
        panic("Send contexts come from this harness's contextFromBody");
      const result = await dispatchChatRequest(
        sendMessageOf(body.threadId),
        ctx,
      );
      requestOf(ctx).tearDown();
      notifyTurnSettlement(body.threadId);
      return result;
    });

  /** The stored answer of a response's turn. */
  const answerIdOf = (
    { turns }: ThreadInvariantSnapshot,
    turnId: string | null,
  ) => turns.find(({ id }) => id === turnId)?.assistantMessageId ?? null;

  /**
   * `chat.run.outlives-request`: reads of the request after its response,
   * and a turn cut short although its response was read to its end without a
   * Stop, which only the request's end could have done; and
   * `chat.persisted.run-identity`: the turn the response names holds the run
   * id its request posted.
   */
  const findRunViolations = ({
    ctx,
    ended,
    snapshot,
    turnId,
  }: {
    ctx: SendMessageCtx;
    ended: RecordedExchange["ended"];
    snapshot: ThreadInvariantSnapshot;
    turnId: string | null;
  }): OracleViolation[] => {
    const reads = requestOf(ctx).readsAfterResponse();
    const turn =
      turnId === null
        ? undefined
        : snapshot.turns.find(({ id }) => id === turnId);
    const reason =
      ended === "complete"
        ? (turn?.interruptionReason ?? turn?.cancellationReason)
        : undefined;
    const { runId } = bodyByContext.get(ctx) ?? panic("Unknown send context");
    return [
      ...violationsOf(CHAT_ORACLE.runOutlivesRequest, [
        ...reads.map((read) => ({ readAfterResponse: read })),
        ...(reason !== undefined &&
        reason !== null &&
        CUT_SHORT_REASONS.has(reason)
          ? [{ cutShortAfterCompleteResponse: { reason, turnId } }]
          : []),
      ]),
      ...violationsOf(
        CHAT_ORACLE.persistedRunIdentity,
        turn !== undefined && turn.runId !== runId
          ? [{ expectedRunId: runId, storedRunId: turn.runId, turnId }]
          : [],
      ),
    ];
  };

  /** A request built by hand rather than by a web client. */
  const sendContext = ({
    activeFile,
    answerAgain,
    consult,
    contextMatterIds = [],
    editApplyMode,
    edits = false,
    message,
    regenerates = false,
    resume,
    runId,
    runTarget,
    sendMode = CHAT_SEND_MODE.rawOverride,
    shownCallInputs,
    threadId,
  }: {
    activeFile?: IncomingActiveFile | undefined;
    /** The question the request answers again, with its new answer. */
    answerAgain?: ChatSendRequest["answerAgain"];
    consult?: ChatSendRequest["consult"];
    /** The matters the request names; none by default. */
    contextMatterIds?: ChatSendRequest["contextMatterIds"];
    /** How the turn's edits of an open Word file apply; the default when not
     *  named. */
    editApplyMode?: ChatSendRequest["editApplyMode"];
    /** `message` rewrites the stored one and drops what follows it. */
    edits?: boolean | undefined;
    message: ChatSendRequest["message"];
    /** `message`, the latest question, is answered again. */
    regenerates?: boolean | undefined;
    /** A continuation names the interrupted run it resumes. */
    resume?: { interruptedRunId: string; items: InterruptResume } | undefined;
    /** Raw by default. */
    sendMode?: ChatSendMode | undefined;
    runId: string;
    /** Where the turn runs; where its thread runs when not named. */
    runTarget?: ChatSendRequest["runTarget"];
    /** The allowed calls whose window showed what was kept for them. */
    shownCallInputs?: ChatSendRequest["shownCallInputs"];
    threadId: SafeId<"chatThread">;
  }): SendMessageCtx => {
    const continuation =
      resume === undefined
        ? {}
        : { parentRunId: resume.interruptedRunId, resume: resume.items };
    const forwardedProps = {
      activeFile,
      ...(consult === undefined ? {} : { consult }),
      ...(runTarget === undefined ? {} : { runTarget }),
      ...(shownCallInputs === undefined ? {} : { shownCallInputs }),
      ...(editApplyMode === undefined ? {} : { editApplyMode }),
      ...(answerAgain === undefined
        ? {}
        : { answerAgain, turnIntent: CHAT_TURN_INTENT.answerAgain }),
      ...(edits
        ? {
            truncateAfterMessageId: message.id,
            turnIntent: CHAT_TURN_INTENT.edit,
          }
        : {}),
      ...(regenerates ? { turnIntent: CHAT_TURN_INTENT.regenerate } : {}),
      workspaceId: homeWorkspaceId,
      contextMatterIds,
      message,
      runId,
      sendMode,
      threadId,
      ...continuation,
    };
    return contextFromBody(
      asTestRaw<SendBody>({
        activeFile,
        workspaceId: homeWorkspaceId,
        threadId,
        runId: forwardedProps.runId,
        state: {},
        messages: [message],
        tools: [],
        context: [],
        forwardedProps,
        data: forwardedProps,
        ...continuation,
      }),
    );
  };

  /** The turns on `threadId` still accepted or running, as stored. */
  const readLiveTurns = async (threadId: SafeId<"chatThread">) =>
    await testDb
      .select({ id: chatTurns.id, status: chatTurns.status })
      .from(chatTurns)
      .where(
        and(
          eq(chatTurns.threadId, threadId),
          lifecycleIn(chatTurns.status, LIVE_TURN_STATUSES),
        ),
      );

  /**
   * Barrier: resolves once no turn on `threadId` is still accepted or
   * running. Completion notifications wake a fresh persisted-state read;
   * the notification itself is never evidence that the row settled. A turn that
   * never gets there is the `chat.persisted.turn-settles` finding.
   */
  const awaitSettledTurns = async (
    threadId: SafeId<"chatThread">,
  ): Promise<OracleViolation[]> =>
    await measure("settlement", async () => {
      const deadline = performance.now() + API_TEST_WAIT_TIMEOUT_MS;
      while (true) {
        // Subscribe before reading: settlement can finish during the query.
        const changed = Promise.withResolvers();
        const listener = { threadId, notify: () => changed.resolve(undefined) };
        turnSettlementListeners.add(listener);
        const timeout = setTimeout(
          listener.notify,
          Math.max(0, deadline - performance.now()),
        );
        try {
          profile?.recordCounter("turnBarrierReads");
          const live = await readLiveTurns(threadId);
          if (turnSettlementFailures.has(threadId)) {
            return panic(
              "The chat turn run failed to release its ownership",
              turnSettlementFailures.get(threadId),
            );
          }
          if (live.length === 0) {
            return [];
          }
          if (performance.now() >= deadline) {
            return violationsOf(CHAT_ORACLE.persistedTurnSettles, live);
          }
          profile?.recordCounter("turnBarrierWaits");
          await changed.promise;
        } finally {
          clearTimeout(timeout);
          turnSettlementListeners.delete(listener);
        }
      }
    });

  const reloadPage = async (threadId: SafeId<"chatThread">) =>
    await measure(
      "oracle",
      async () => await loadReloadPage({ safeDb, threadId, userId }),
    );
  const reloadView = async (threadId: SafeId<"chatThread">) =>
    (await reloadPage(threadId)).messages;

  const readPage = async (
    threadId: SafeId<"chatThread">,
    before?: SafeId<"chatMessage">,
  ) =>
    await measure(
      "oracle",
      async () =>
        await readServedChatPage({ before, safeDb, threadId, userId }),
    );

  /** The route a waiting call's card reads, as the route answers it. */
  const readWaitingCall = async (
    threadId: string,
    toolCallId: string,
  ): Promise<Response> => {
    const set = { headers: {}, status: 200 };
    const answer: unknown = await dispatchChatRequest(
      getWaitingCallInput,
      asTestRaw<Parameters<typeof getWaitingCallInput.handler>[0]>({
        memberRole: sessionMemberRole("owner"),
        params: { threadId: toSafeId<"chatThread">(threadId), toolCallId },
        query: {},
        request: new Request(
          `http://localhost/v1/chat/threads/${threadId}/waiting-calls/${toolCallId}/input`,
        ),
        route:
          "/v1/chat/threads/:threadId/waiting-calls/:toolCallId/input" satisfies ApiRoutePath,
        safeDb,
        session: { activeOrganizationId: ids.orgA },
        set,
        user: { id: userId },
      }),
    );
    return toResponse(answer, set);
  };

  /** What the API answers for each call that waits on `page`. */
  const readWaitingInputs = async (threadId: string, page: RecordedPage) => {
    const waiting = asTestRaw<{ parts: readonly ChatPart[] }[]>(page.messages)
      .flatMap(({ parts }) => parts)
      .flatMap((part) =>
        part.type === "tool-call" && part.state === "approval-requested"
          ? [part.id]
          : [],
      );
    const inputs: Record<string, ChatWaitingCallInput> = {};
    for (const toolCallId of waiting) {
      const answer = await readWaitingCall(threadId, toolCallId);
      inputs[toolCallId] = v.parse(
        chatWaitingCallInputSchema,
        await answer.json(),
      );
    }
    return inputs;
  };

  type CancelTurnCtx = Parameters<typeof cancelTurn.handler>[0];

  /** The Stop route for a web client: the real handler, answered as the
   *  route answers it. */
  const postCancelTurn = async ({
    threadId,
    turnId,
  }: {
    threadId: string;
    turnId: string;
  }): Promise<Response> => {
    const set = { headers: {}, status: 200 };
    const answer: unknown = await dispatchChatRequest(
      cancelTurn,
      asTestRaw<CancelTurnCtx>({
        memberRole: sessionMemberRole("owner"),
        params: {
          threadId: toSafeId<"chatThread">(threadId),
          turnId: toSafeId<"chatTurn">(turnId),
        },
        request: new Request(
          `http://localhost/v1/chat/threads/${threadId}/turns/${turnId}/cancel`,
          { method: "POST" },
        ),
        // Stopping another member's turn is audited.
        recordAuditEvent: async () => await Promise.resolve(),
        route:
          "/v1/chat/threads/:threadId/turns/:turnId/cancel" satisfies ApiRoutePath,
        safeDb,
        session: { activeOrganizationId: ids.orgA },
        set,
        user: { id: userId },
      }),
    );
    // A refusal is a status response; an answer is the body, with the status
    // the handler set.
    return typeof answer === "object" && answer !== null && "turn" in answer
      ? Response.json(answer, { status: set.status })
      : toResponse(answer, set);
  };

  const readSnapshot = async (threadId: SafeId<"chatThread">) =>
    await measure(
      "oracle",
      async () => await readThreadInvariantSnapshot({ db: testDb, threadId }),
    );

  const observeSettledThread = async (threadId: SafeId<"chatThread">) => {
    const unsettled = await awaitSettledTurns(threadId);
    const [snapshot, page] = await Promise.all([
      readSnapshot(threadId),
      readPage(threadId),
    ]);
    const { messages: reload } = await reloadFromServedChatPage(page);
    return { page, reload, snapshot, unsettled };
  };

  const persistedViolationsOf = (
    snapshot: ThreadInvariantSnapshot,
  ): OracleViolation[] => {
    const {
      turnOutcomeMismatches,
      unownedPendingInteractions,
      unsettledToolCalls,
    } = threadInvariantViolationsOf(snapshot);
    return [
      ...violationsOf(
        CHAT_ORACLE.persistedPendingOwned,
        unownedPendingInteractions,
      ),
      ...violationsOf(CHAT_ORACLE.persistedCallsSettled, unsettledToolCalls),
      ...violationsOf(CHAT_ORACLE.persistedTurnOutcome, turnOutcomeMismatches),
    ];
  };

  const readThreadMessages = async (threadId: SafeId<"chatThread">) =>
    await measure("oracle", async () =>
      (
        await testDb
          .select({
            content: chatMessages.content,
            id: chatMessages.id,
            role: chatMessages.role,
          })
          .from(chatMessages)
          .where(eq(chatMessages.threadId, threadId))
          .orderBy(asc(chatMessages.createdAt), asc(chatMessages.id))
      ).map(chatMessageFromPersisted),
    );

  /** Refs whose target moved, checked once a request of `threadId` settled. */
  const findUnstableRefs = async (
    threadId: SafeId<"chatThread">,
    snapshot: ThreadInvariantSnapshot,
  ): Promise<OracleViolation[]> => {
    // As the next request reads them: under the thread owner's row scope.
    const names = await safeDb(
      async (tx) => await readChatThreadNames({ threadId, tx }),
    );
    if (Result.isError(names)) {
      return panic("The thread's names failed to load", names.error);
    }
    const held = names.value.source === "ledger" ? names.value : null;
    return refLedger.check({
      ledger: {
        refs: new Set(held?.refBindings.map(({ ref }) => ref)),
        toolCallIds: new Set(held?.toolCallIds),
      },
      stored: snapshot.messages,
      threadId,
    });
  };

  /**
   * The `chat.turn.*` findings for the turn a request started or continued,
   * once it settled: its status against the parts its run added to the
   * message it names (`before` is the thread as the request found it), the
   * error a reload shows, and the chunks the page read.
   */
  const findSettledTurnViolations = async ({
    before,
    chunks,
    ended,
    snapshot,
    reload,
    threadId,
    turnId,
  }: {
    before: readonly { id: string; parts: readonly ChatPart[] }[];
    chunks: Parameters<typeof findTurnOutcomeViolations>[0]["chunks"];
    ended: RecordedExchange["ended"];
    snapshot: ThreadInvariantSnapshot;
    reload: Awaited<ReturnType<typeof reloadPage>>["messages"];
    threadId: SafeId<"chatThread">;
    turnId: string | null;
  }): Promise<OracleViolation[]> =>
    await measure("oracle", async () => {
      // A streamed response names the turn it runs, and that turn is stored:
      // without it none of the checks below could run.
      if (turnId === null) {
        return violationsOf(CHAT_ORACLE.persistedRunIdentity, [
          { missingTurnHeader: CHAT_RESPONSE_HEADER.turnId, threadId },
        ]);
      }
      const turn = snapshot.turns.find(({ id }) => id === turnId);
      if (turn === undefined) {
        return violationsOf(CHAT_ORACLE.persistedRunIdentity, [
          { unstoredTurnId: turnId, threadId },
        ]);
      }
      const messageId = turn.assistantMessageId;
      const stored = snapshot.messages;
      const web = await loadWebChat();
      const message =
        messageId === null
          ? undefined
          : stored.find(({ id }) => id === messageId);
      const reloaded =
        messageId === null
          ? undefined
          : reload.find(({ id }) => id === messageId);
      return findTurnOutcomeViolations({
        after: message?.parts ?? null,
        before: before.find(({ id }) => id === messageId)?.parts ?? [],
        chunks,
        ended,
        reloadShowsError:
          reloaded !== undefined &&
          web.getChatAssistantTurnError(reloaded) !== undefined,
        storedOutcome: message?.metadata?.turnOutcome,
        turn,
      });
    });

  /**
   * Sends `ctx` and reads the response to its end, so its terminal
   * persistence runs; then checks the chunks the browser would read and,
   * past the turn barrier, the stored thread.
   */
  const sendAndCheck = async (
    ctx: SendMessageCtx,
    {
      ended = "complete",
      onAccepted,
      readAfterSettling = false,
    }: {
      /** `stopped` for a turn its own run ends as the sender's stop. */
      ended?: "complete" | "stopped";
      onAccepted?: () => Promise<void>;
      readAfterSettling?: boolean;
    } = {},
  ) =>
    await measure("action", async () => {
      const body =
        bodyByContext.get(ctx) ??
        panic("Send contexts come from this harness's sendContext");
      const threadId = body.threadId;
      const before = await readThreadMessages(threadId);
      const result = await handle(ctx);
      if (!(result instanceof Response && result.ok)) {
        return { rejection: result, status: "rejected" } as const;
      }
      await onAccepted?.();
      // Unread, the run still ends on its own: nothing it does waits on the page.
      const settledUnread = readAfterSettling
        ? await awaitSettledTurns(threadId)
        : [];
      const text = await drainResponse(result);
      const chunks = await readClientStreamChunks({
        response: new Response(text, { headers: [...result.headers] }),
        runId: body.runId,
        threadId,
      });
      const { page, reload, snapshot, unsettled } =
        await observeSettledThread(threadId);
      return {
        chunks,
        headers: result.headers,
        page,
        reload,
        snapshot,
        status: "streamed",
        text,
        violations: await measure("oracle", async () => [
          ...settledUnread,
          ...unsettled,
          ...findRunViolations({
            ctx,
            ended,
            snapshot,
            turnId: result.headers.get(CHAT_RESPONSE_HEADER.turnId),
          }),
          ...findWireIdentityViolations(chunks),
          ...findUnstoredWireResults({
            chunks,
            stored: reload,
          }),
          ...findUnservedSnapshotMessages({
            answerId: answerIdOf(
              snapshot,
              result.headers.get(CHAT_RESPONSE_HEADER.turnId),
            ),
            chunks,
            served: await readAllMessages(threadId, page),
          }),
          ...persistedViolationsOf(snapshot),
          ...(await findSettledTurnViolations({
            before,
            chunks,
            ended,
            snapshot,
            reload,
            threadId,
            turnId: result.headers.get(CHAT_RESPONSE_HEADER.turnId),
          })),
          ...(await findUnstableRefs(threadId, snapshot)),
          ...findTranscriptViolations(provider.takeRequests(threadId)),
        ]),
      } as const;
    });

  /**
   * A send from a hand-built context, the server's own request path: a
   * streamed response must leave the stored thread sound; any other handler
   * result is a rejection and is returned as-is for the assertion. The wire
   * and the page are a browser's concern, checked on the web-client path.
   */
  const send = async (
    ctx: SendMessageCtx,
    {
      onStreamed,
      ...options
    }: {
      ended?: "complete" | "stopped";
      /** Given the response as a page would read it. */
      onStreamed?: (body: string) => void;
      readAfterSettling?: boolean;
    } = {},
  ): Promise<
    { status: "streamed" } | { rejection: unknown; status: "rejected" }
  > => {
    const outcome = await sendAndCheck(ctx, options);
    if (outcome.status === "rejected") {
      return outcome;
    }
    onStreamed?.(outcome.text);
    const storedViolations = outcome.violations.filter(({ oracle }) =>
      STORED_THREAD_ORACLES.has(oracle),
    );
    if (storedViolations.length > 0) {
      panic(
        `The stored thread breaks an invariant: ${JSON.stringify(storedViolations)}`,
      );
    }
    return { status: "streamed" };
  };

  // --- The browser side -----------------------------------------------------

  /** Findings from web-client requests since the last `checkWebClient`. */
  const clientFindings: OracleViolation[] = [];
  const bufferedViews = new Map<
    SafeId<"chatThread">,
    Pick<
      Awaited<ReturnType<typeof observeSettledThread>>,
      "reload" | "snapshot"
    >
  >();
  /** Per thread: the interrupts its page received with the latest response. */
  const delivered = new Map<string, DeliveredInterrupt[]>();
  /** Per recorded thread: every request its pages sent, as answered. */
  const recordings = new Map<string, RecordedExchange[]>();
  /** Threads whose responses reach the page as the server writes them. */
  const liveThreads = new Set<string>();
  /** The turn reads held until the thread's next answer arrives. */
  const heldTurnReads = new Map<string, PromiseWithResolvers<void>>();
  /** Per thread: drops the connection of the response still streaming. */
  const openConnections = new Map<string, () => void>();
  /** Threads whose streaming response the page has asked the server to
   *  stop. */
  const stoppingThreads = new Set<string>();
  let inFlight = 0;
  const inFlightListeners = new Set<() => void>();
  const notifyInFlight = () => {
    for (const listener of inFlightListeners) {
      listener();
    }
  };

  /** Threads whose next web request is served by a process that then dies. */
  const crashingThreads = new Set<string>();
  /** The execution each crashed request left running, before the reaper
   *  settles its turn and clears the turn's execution id. */
  const crashedExecutions = new Map<string, string>();
  /** Reads of the responses a dying process left behind, still running. */
  const abandonedReads = new Set<Promise<string>>();

  const reapOwnerlessTurns = async () => {
    const reaped = await createReapOwnerlessChatTurnsTask(
      reapOwnerlessChatTurnOnTx,
    )(
      asTestRaw<SchedulerTaskContext>({
        db: testDb,
        logger: { info: () => undefined },
        signal: new AbortController().signal,
      }),
    );
    if (reaped !== undefined && Result.isError(reaped)) {
      throw reaped.error;
    }
    for (const listener of turnSettlementListeners) {
      listener.notify();
    }
  };

  /**
   * Serves `body` until the run reaches a stalling model call, then lets the
   * serving process die: nothing reads the rest of the response, the page's
   * connection drops, and the run never persists what it did after its last
   * write. The turn's lease is then expired, as a dead owner's would be.
   */
  const crashDuring = async (
    body: SendBody,
    headers: RequestInit["headers"],
    onAccepted: () => Promise<void>,
  ): Promise<Response> => {
    const threadId = body.threadId;
    const stalled = provider.stalled(threadId);
    // What the dying process sent the model and never stored is gone: the
    // thread's next request cannot repeat it.
    const prompts = provider.promptLedgerOf(threadId);
    const beforeCrash = prompts.mark();
    // The dying process never sees the page go away, so no signal reaches it.
    const ctx = contextFromBody(body, undefined, headers);
    const result = await handle(ctx);
    if (!(result instanceof Response && result.ok)) {
      return toResponse(result, ctx.set);
    }
    await onAccepted();
    // Reading the stream is what runs the turn; it stops at the stall. In
    // this process the run lives on, stalled, until `close` ends it.
    abandonedReads.add(drainResponse(result));
    await stalled;
    prompts.loseSince(beforeCrash);
    // The earliest lease the row allows: just after the turn was created.
    const expired = await testDb
      .update(chatTurns)
      .set({
        leaseExpiresAt: sql`${chatTurns.createdAt} + interval '1 millisecond'`,
      })
      .where(
        and(
          eq(chatTurns.threadId, threadId),
          lifecycleIs(chatTurns.status, "running"),
        ),
      )
      .returning({ executionId: chatTurns.executionId });
    const crashedExecution = expired.at(0)?.executionId;
    if (crashedExecution !== undefined && crashedExecution !== null) {
      crashedExecutions.set(threadId, crashedExecution);
    }
    // Durable clients keep joining until the dead owner's turn settles. Run
    // the scheduler tick explicitly instead of waiting on its wall clock.
    await reapOwnerlessTurns();
    throw new ChatConnectionLostError({ message: "Failed to fetch" });
  };

  const readAllMessages = async (
    threadId: SafeId<"chatThread">,
    firstPage: ChatMessagePage,
  ) => {
    const messages = [...firstPage.messages];
    let page = firstPage;
    while (page.olderCursor !== null) {
      const before = decodeMessagePageCursor(page.olderCursor);
      if (before === null) {
        return panic("The thread's message page returned an invalid cursor");
      }
      page = await readPage(threadId, before);
      messages.push(...page.messages);
    }
    return messages;
  };

  type RecordEnd = (
    exchange: Pick<RecordedExchange, "ended" | "response">,
    page?: RecordedPage,
  ) => Promise<void>;

  /**
   * Starts recording a request of a recorded thread, in the order the page
   * sent it; the returned call completes the entry once the request settles.
   */
  const beginRecord = (raw: SendBody): RecordEnd => {
    const recording = recordings.get(raw.threadId);
    if (recording === undefined) {
      return async () => {
        await Promise.resolve();
      };
    }
    const entry = asTestRaw<RecordedExchange>({ request: raw });
    recording.push(entry);
    return async (exchange, page) => {
      const settled = page ?? (await readPage(raw.threadId));
      const waitingInputs = await readWaitingInputs(raw.threadId, settled);
      Object.assign(entry, exchange, {
        page: settled,
        ...(Object.keys(waitingInputs).length === 0 ? {} : { waitingInputs }),
      });
    };
  };

  /** Checks a response the page has read to wherever it ended. */
  const afterResponse = async ({
    before,
    ctx,
    ended,
    endRecord,
    raw,
    text,
    turnId,
  }: {
    /** The thread as the request found it. */
    before: readonly { id: string; parts: readonly ChatPart[] }[];
    ctx: SendMessageCtx;
    endRecord: RecordEnd;
    ended: RecordedExchange["ended"];
    raw: SendBody;
    text: string;
    turnId: string | null;
  }) =>
    await measure("oracle", async () => {
      // This parses the captured delivery, not a live connection. A partial
      // capture has no server to replay from; its SSE offsets must not trigger
      // the SDK reconnect engine while checking the chunks already received.
      const captured =
        ended === "complete" ? text : text.replace(/^id:.*\n/gmu, "");
      const chunks = await readClientStreamChunks({
        response: new Response(captured),
        runId: raw.runId,
        threadId: raw.threadId,
      });
      const { page, reload, snapshot, unsettled } = await observeSettledThread(
        raw.threadId,
      );
      clientFindings.push(
        ...unsettled,
        ...findRunViolations({ ctx, ended, snapshot, turnId }),
        ...findWireIdentityViolations(chunks),
        ...findUnstoredWireResults({
          chunks,
          stored: reload,
        }),
        ...findUnservedSnapshotMessages({
          answerId: answerIdOf(snapshot, turnId),
          chunks,
          served: await readAllMessages(raw.threadId, page),
        }),
        ...persistedViolationsOf(snapshot),
        ...(await findSettledTurnViolations({
          before,
          chunks,
          ended,
          snapshot,
          reload,
          threadId: raw.threadId,
          turnId,
        })),
        ...(await findUnstableRefs(raw.threadId, snapshot)),
      );
      delivered.set(raw.threadId, deliveredInterrupts(chunks));
      await endRecord(
        { ended, response: { body: text, status: 200, turnId } },
        page,
      );
    });

  /**
   * A response handed to the page while the server is still writing it. It
   * ends when the server ends it, or when the page aborts its request or the
   * connection drops, which cancels the server's response the way a closed
   * socket does.
   */
  const streamLive = ({
    before,
    ctx,
    endRecord,
    raw,
    response,
    signal,
  }: {
    before: readonly { id: string; parts: readonly ChatPart[] }[];
    ctx: SendMessageCtx;
    endRecord: RecordEnd;
    raw: SendBody;
    response: Response;
    signal: AbortSignal | undefined;
  }): { done: Promise<void>; response: Response } => {
    const live = relayLiveResponse(
      response.body ?? panic("A streamed chat response has no body"),
    );
    const onAbort = () => {
      live.disconnect(new DOMException("The page aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    openConnections.set(raw.threadId, () => {
      live.disconnect(new TypeError("The connection dropped"));
    });
    const body = live.body;
    const settleResponse = async () => {
      const { ending, text } = await live.ended;
      signal?.removeEventListener("abort", onAbort);
      openConnections.delete(raw.threadId);
      const stopped = stoppingThreads.delete(raw.threadId);
      await afterResponse({
        before,
        ctx,
        endRecord,
        ended: ending === "complete" && stopped ? "stopped" : ending,
        raw,
        text,
        turnId: response.headers.get(CHAT_RESPONSE_HEADER.turnId),
      });
    };
    const done = settleResponse();
    return {
      done,
      response: new Response(body, { headers: [...response.headers] }),
    };
  };

  /**
   * The route's refusal, reported and recorded. A replayed command is not
   * one: the page's retry is answered with the turn its first attempt took.
   */
  const refuse = async (
    endRecord: RecordEnd,
    rejection: unknown,
    set: ResponseSet,
  ) => {
    const response = toResponse(rejection, set);
    const refusal = await response.clone().text();
    if (!refusal.includes(`"${CHAT_COMMAND_ERROR_CODE.replayed}"`)) {
      clientFindings.push(
        ...violationsOf(CHAT_ORACLE.clientRequestsAccepted, [
          { refused: Bun.inspect(rejection) },
        ]),
      );
    }
    await endRecord({
      ended: "complete",
      response: {
        body: await response.clone().text(),
        status: response.status,
        turnId: response.headers.get(CHAT_RESPONSE_HEADER.turnId),
      },
    });
    return response;
  };

  /** The matters a thread draws from, as stored. */
  const storedMattersOf = async (threadId: string): Promise<string> =>
    JSON.stringify(
      (
        await testDb.query.chatThreads.findFirst({
          columns: { contextMatterIds: true },
          where: { id: { eq: toSafeId<"chatThread">(threadId) } },
        })
      )?.contextMatterIds ?? null,
    );

  /**
   * The route for the web client: the posted JSON is validated against the
   * route's body schema, sent to the real handler, checked, and its SSE body
   * (or the route's refusal) handed back. `done` settles once the response
   * has ended and been checked.
   */
  const postChatBody = async (
    posted: unknown,
    signal: AbortSignal | undefined,
    headers: RequestInit["headers"],
  ): Promise<{ done: Promise<void>; response: Response }> => {
    // Decoded exactly as the route decodes it.
    const decoded = v.safeParse(agUiSendMessageBodySchema, posted);
    if (!decoded.success) {
      const errors = decoded.issues
        .slice(0, 3)
        .map((issue) => `${v.getDotPath(issue) ?? "$"}: ${issue.message}`);
      clientFindings.push(
        ...violationsOf(CHAT_ORACLE.clientRequestsAccepted, [
          { invalidBody: errors },
        ]),
      );
      return {
        done: Promise.resolve(),
        response: new Response(JSON.stringify({ message: "Invalid body" }), {
          status: 422,
        }),
      };
    }
    const raw = decoded.output;
    heldTurnReads.get(raw.threadId)?.resolve();
    heldTurnReads.delete(raw.threadId);
    bufferedViews.delete(raw.threadId);
    const endRecord = beginRecord(raw);
    const { turnIntent } = raw.forwardedProps;
    const since = provider.promptLedgerOf(raw.threadId).mark();
    const mattersBefore = await storedMattersOf(raw.threadId);
    let editedIndex = -1;
    if (turnIntent === CHAT_TURN_INTENT.edit) {
      const { truncateAfterMessageId } = raw.forwardedProps;
      const userMessages = (await readThreadMessages(raw.threadId)).filter(
        ({ role }) => role === "user",
      );
      editedIndex = userMessages.findIndex(
        ({ id }) => id === truncateAfterMessageId,
      );
    }
    // What the request moves of the prompt, once the server accepted it.
    const onAccepted = async () => {
      const prompts = provider.promptLedgerOf(raw.threadId);
      if (
        turnIntent === CHAT_TURN_INTENT.regenerate ||
        turnIntent === CHAT_TURN_INTENT.answerAgain
      ) {
        prompts.replacesTail(since);
      }
      if (editedIndex !== -1) {
        prompts.replacesFrom(editedIndex, since);
      }
      if ((await storedMattersOf(raw.threadId)) !== mattersBefore) {
        prompts.restarts(since);
      }
    };
    if (crashingThreads.delete(raw.threadId)) {
      try {
        const refused = await crashDuring(raw, headers, onAccepted);
        await endRecord({
          ended: "complete",
          response: {
            body: await refused.clone().text(),
            status: refused.status,
            turnId: refused.headers.get(CHAT_RESPONSE_HEADER.turnId),
          },
        });
        return { done: Promise.resolve(), response: refused };
      } catch (error) {
        // The page reads no response: its request fails as a lost connection.
        await endRecord({
          ended: "connection-lost",
          response: { body: "", status: 0, turnId: null },
        });
        throw error;
      }
    }
    if (liveThreads.has(raw.threadId)) {
      const ctx = contextFromBody(raw, signal, headers);
      const before = await readThreadMessages(raw.threadId);
      const result = await handle(ctx);
      if (result instanceof Response && result.ok) {
        await onAccepted();
        return streamLive({
          before,
          ctx,
          endRecord,
          raw,
          response: result,
          signal,
        });
      }
      return {
        done: Promise.resolve(),
        response: await refuse(endRecord, result, ctx.set),
      };
    }
    const ctx = contextFromBody(raw, signal, headers);
    const outcome = await sendAndCheck(ctx, { onAccepted });
    if (outcome.status === "rejected") {
      return {
        done: Promise.resolve(),
        response: await refuse(endRecord, outcome.rejection, ctx.set),
      };
    }
    clientFindings.push(...outcome.violations);
    bufferedViews.set(raw.threadId, {
      reload: outcome.reload,
      snapshot: outcome.snapshot,
    });
    delivered.set(raw.threadId, deliveredInterrupts(outcome.chunks));
    await endRecord(
      {
        ended: "complete",
        response: {
          body: outcome.text,
          status: 200,
          turnId: outcome.headers.get(CHAT_RESPONSE_HEADER.turnId),
        },
      },
      outcome.page,
    );
    return {
      done: Promise.resolve(),
      response: new Response(outcome.text, { headers: [...outcome.headers] }),
    };
  };

  /** The composer's settings writes, each answered by its own route. */
  const patchThreadSettings = async (
    url: URL,
    init: RequestInit,
  ): Promise<Response | undefined> => {
    const setting = CHAT_THREAD_PATH.exec(url.pathname)?.groups;
    const model = CHAT_THREAD_MODEL_PATH.exec(url.pathname)?.groups;
    const threadId = setting?.["threadId"] ?? model?.["threadId"];
    if (threadId === undefined) {
      return undefined;
    }
    if (typeof init.body !== "string") {
      return panic("The web chat page patched a non-JSON body");
    }
    const body: unknown = JSON.parse(init.body);
    const set = { headers: {}, status: 200 };
    const context = {
      getOrgAISettings: createTestOrgAISettingsGetter({
        orgAIConfig: organizationAIConfig,
        promptCachingEnabled,
      }),
      getWorkspaceAccess: async () => await Promise.resolve(null),
      memberRole: sessionMemberRole("owner"),
      params: { threadId: toSafeId<"chatThread">(threadId) },
      query: Object.fromEntries(url.searchParams),
      recordAuditEvent,
      request: new Request(url.toString(), init),
      safeDb,
      scopedDb,
      session: { activeOrganizationId: ids.orgA },
      set,
      user: { id: userId },
    };
    inFlight += 1;
    notifyInFlight();
    try {
      const answer: unknown =
        setting === undefined
          ? await dispatchChatRequest(
              updateThreadModel,
              asTestRaw<Parameters<typeof updateThreadModel.handler>[0]>({
                ...context,
                body: v.parse(updateThreadModel.config.body, body),
                route:
                  "/v1/chat/threads/:threadId/model" satisfies ApiRoutePath,
              }),
            )
          : await dispatchChatRequest(
              updateThread,
              asTestRaw<Parameters<typeof updateThread.handler>[0]>({
                ...context,
                body: v.parse(updateThread.config.body, body),
                route: "/v1/chat/threads/:threadId" satisfies ApiRoutePath,
              }),
            );
      return toResponse(answer, set);
    } finally {
      inFlight -= 1;
      notifyInFlight();
    }
  };

  /** Every request a page made that is no read, since `takeWrites`. */
  const writes: string[] = [];
  const originalFetch = globalThis.fetch;
  const routedFetch = async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : input);
    const method =
      init?.method ?? (input instanceof Request ? input.method : "GET");
    if (method !== "GET" && method !== "HEAD") {
      writes.push(`${method} ${url.pathname}`);
    }
    const answer = await routeFetch(url, input, init);
    return url.origin === new URL(webApiOrigin()).origin
      ? readAcrossOrigins(answer)
      : answer;
  };
  const routeFetch = async (
    url: URL,
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const resume =
      /^\/v1\/chat\/threads\/(?<threadId>[^/]+)\/turns\/(?<turnId>[^/]+)\/(?<delivery>resume|join)$/u.exec(
        url.pathname,
      )?.groups;
    if (
      resume?.["threadId"] !== undefined &&
      resume["turnId"] !== undefined &&
      (init?.method ?? "GET") === "GET"
    ) {
      const delivery = resume["delivery"] === "join" ? "join" : "resume";
      await heldTurnReads.get(resume["threadId"])?.promise;
      const handler = delivery === "join" ? joinChatTurn : probeChatTurn;
      const set = { headers: {}, status: 200 };
      const answer: unknown = await dispatchChatRequest(
        handler,
        asTestRaw<Parameters<typeof handler.handler>[0]>({
          memberRole: sessionMemberRole("owner"),
          getWorkspaceAccess: async () => await Promise.resolve(null),
          params: {
            threadId: toSafeId<"chatThread">(resume["threadId"]),
            turnId: toSafeId<"chatTurn">(resume["turnId"]),
          },
          query: Object.fromEntries(url.searchParams),
          request: new Request(url.toString(), init),
          route:
            `/v1/chat/threads/:threadId/turns/:turnId/${delivery}` satisfies ApiRoutePath,
          safeDb,
          scopedDb,
          session: { activeOrganizationId: ids.orgA },
          set,
          user: { id: userId },
        }),
      );
      if (answer instanceof Response) {
        return answer;
      }
      if (typeof answer === "object" && answer !== null && "type" in answer) {
        return Response.json(answer, { status: set.status });
      }
      return toResponse(answer, set);
    }
    const read = CHAT_THREAD_MESSAGES_PATH.exec(url.pathname)?.groups;
    if (read?.["threadId"] !== undefined && (init?.method ?? "GET") === "GET") {
      const set = { headers: {}, status: 200 };
      const answer: unknown = await dispatchChatRequest(
        getMessages,
        asTestRaw<Parameters<typeof getMessages.handler>[0]>({
          getWorkspaceAccess: async () => await Promise.resolve(null),
          getOrgAISettings: createTestOrgAISettingsGetter({
            orgAIConfig: organizationAIConfig,
            promptCachingEnabled,
          }),
          memberRole: sessionMemberRole("owner"),
          params: { threadId: toSafeId<"chatThread">(read["threadId"]) },
          query: Object.fromEntries(url.searchParams),
          request: new Request(url.toString(), init),
          route: "/v1/chat/threads/:threadId/messages" satisfies ApiRoutePath,
          safeDb,
          scopedDb,
          session: { activeOrganizationId: ids.orgA },
          set,
          user: { id: userId },
        }),
      );
      // Answered as the route answers it.
      return toResponse(answer, set);
    }
    const waiting = CHAT_WAITING_CALL_PATH.exec(url.pathname)?.groups;
    if (
      waiting?.["threadId"] !== undefined &&
      waiting["toolCallId"] !== undefined &&
      (init?.method ?? "GET") === "GET"
    ) {
      return await readWaitingCall(waiting["threadId"], waiting["toolCallId"]);
    }
    if (
      url.pathname === CHAT_TOOL_GRANT_COVERAGE_PATH &&
      (init?.method ?? "GET") === "GET"
    ) {
      const set = { headers: {}, status: 200 };
      const answer: unknown = await dispatchChatRequest(
        readToolGrantCoverage,
        asTestRaw<Parameters<typeof readToolGrantCoverage.handler>[0]>({
          memberRole: sessionMemberRole("owner"),
          query: v.parse(
            readToolGrantCoverage.config.query,
            Object.fromEntries(url.searchParams),
          ),
          request: new Request(url.toString(), init),
          route: CHAT_TOOL_GRANT_COVERAGE_PATH satisfies ApiRoutePath,
          safeDb,
          scopedDb,
          session: { activeOrganizationId: ids.orgA },
          set,
          user: { id: userId },
        }),
      );
      return toResponse(answer, set);
    }
    const cancel = CHAT_TURN_CANCEL_PATH.exec(url.pathname)?.groups;
    if (
      cancel?.["threadId"] !== undefined &&
      cancel["turnId"] !== undefined &&
      init?.method === "POST"
    ) {
      bufferedViews.delete(toSafeId<"chatThread">(cancel["threadId"]));
      // Marked before the route answers: a run in this process ends its
      // response before the Stop's answer comes back. A refused Stop ends
      // nothing, so it takes the mark back.
      if (openConnections.has(cancel["threadId"])) {
        stoppingThreads.add(cancel["threadId"]);
      }
      inFlight += 1;
      notifyInFlight();
      try {
        const answer = await postCancelTurn({
          threadId: cancel["threadId"],
          turnId: cancel["turnId"],
        });
        if (!answer.ok) {
          stoppingThreads.delete(cancel["threadId"]);
        }
        return answer;
      } finally {
        inFlight -= 1;
        notifyInFlight();
        notifyTurnSettlement(cancel["threadId"]);
      }
    }
    if (init?.method === "PATCH") {
      const answer = await patchThreadSettings(url, init);
      if (answer !== undefined) {
        return answer;
      }
    }
    if (url.pathname !== CHAT_ROUTE_PATH || init?.method !== "POST") {
      return await originalFetch(input, init);
    }
    const raw = init.body;
    if (typeof raw !== "string") {
      return panic("The web chat client posted a non-JSON body");
    }
    inFlight += 1;
    notifyInFlight();
    let done: Promise<void> = Promise.resolve();
    try {
      const parsed: unknown = JSON.parse(raw);
      const posted = await postChatBody(
        parsed,
        init.signal ?? undefined,
        init.headers,
      );
      done = posted.done;
      return posted.response;
    } finally {
      void done.finally(() => {
        inFlight -= 1;
        notifyInFlight();
      });
    }
  };
  const fetchInstallation = installTestFetch(
    Object.assign(routedFetch, {
      preconnect: originalFetch.preconnect,
    }),
  );

  /** A browser tab that loads `threadId` now, as a page load does. */
  const openWebClient = async (
    threadId: SafeId<"chatThread">,
    { context }: { context?: WebChatContext | undefined } = {},
  ): Promise<WebChatClient> =>
    await measure("clientSetup", async () => {
      provider.script(threadId);
      delivered.delete(threadId);
      bufferedViews.delete(threadId);
      return await createWebChatClient({
        context,
        // A page keeps rejoining a turn that is still live.
        explainBusy: async () =>
          violationReport(
            violationsOf(
              CHAT_ORACLE.persistedTurnSettles,
              await readLiveTurns(threadId),
            ),
          ),
        profile,
        startsChat:
          (await testDb.query.chatThreads.findFirst({
            where: { id: { eq: threadId } },
            columns: { id: true },
          })) === undefined,
        inFlight: () => inFlight,
        subscribeInFlight: (listener) => {
          inFlightListeners.add(listener);
          return () => {
            inFlightListeners.delete(listener);
          };
        },
        threadId,
      });
    });

  /**
   * Every oracle for a web client's page: each request it made since the last
   * check (wire, stored thread, refusals), the scripted model's queue, the
   * runtime's errors, and its live view against a reload.
   */
  const checkWebClient = async ({
    client,
    expected = {},
    view = "fresh",
    threadId,
  }: {
    client: WebChatClient;
    /**
     * Signals the step is meant to produce. Each one must occur, and only
     * its own findings are waived: `runFailure` a runtime error report,
     * `refusal` the route refusing a request the page sent.
     */
    expected?: { refusal?: boolean; runFailure?: boolean };
    /** Compare against the last buffered response's settled reload. Use
     * immediately after a buffered send or approval, before changing the thread. */
    view?: "fresh" | "buffered";
    threadId: SafeId<"chatThread">;
  }): Promise<OracleViolation[]> =>
    await measure("oracle", async () => {
      const buffered = bufferedViews.get(threadId);
      bufferedViews.delete(threadId);
      const { reload, snapshot, unsettled } =
        view === "buffered"
          ? {
              ...(buffered ??
                panic("The web client did not receive a buffered response")),
              unsettled: [],
            }
          : await observeSettledThread(threadId);
      const offered = offeredInteractionsOf(snapshot);
      const {
        changedToolResults,
        unconsumedScripts,
        unscriptedCalls,
        offerMismatches,
      } = provider.takeFindings(threadId);
      const browsing = provider.takeFindings(browsingThreadIdOf(threadId));
      const requests = clientFindings.splice(0);
      const refusals = requests.filter(
        ({ oracle }) => oracle === CHAT_ORACLE.clientRequestsAccepted,
      );
      const errors = client.takeErrors().map((error) => Bun.inspect(error));
      const expectsError =
        expected.runFailure === true || expected.refusal === true;
      const web = await loadWebChat();
      const lastAnswer = (messages: readonly UIMessage[]) =>
        messages.findLast(({ role }) => role === "assistant") ?? null;
      const shown = findLiveOutcomeViolations({
        live: {
          error:
            client.runtimeState().hasError ||
            web.getChatAssistantTurnError(lastAnswer(client.messages())) !==
              undefined,
        },
        reload: {
          error:
            web.getChatAssistantTurnError(lastAnswer(reload)) !== undefined,
        },
      });
      return [
        ...(expected.refusal === true
          ? requests.filter((finding) => !refusals.includes(finding))
          : requests),
        ...(expected.refusal === true && refusals.length === 0
          ? violationsOf(CHAT_ORACLE.clientRequestsAccepted, [
              { expectedRefusal: "the route accepted every request" },
            ])
          : []),
        ...unsettled,
        ...(view === "fresh" ? persistedViolationsOf(snapshot) : []),
        ...violationsOf(CHAT_ORACLE.providerScriptsConsumed, [
          ...[...unconsumedScripts, ...browsing.unconsumedScripts].map(
            (script) => ({ unconsumed: script }),
          ),
          ...[...unscriptedCalls, ...browsing.unscriptedCalls].map((call) => ({
            unscripted: call,
          })),
        ]),
        ...violationsOf(CHAT_ORACLE.providerOfferStorable, offerMismatches),
        ...violationsOf(
          CHAT_ORACLE.providerPrefixStable,
          provider.promptLedgerOf(threadId).takeBreaks(),
        ),
        ...findTranscriptViolations(provider.takeRequests(threadId)),
        ...violationsOf(CHAT_ORACLE.providerResultsStable, changedToolResults),
        ...violationsOf(CHAT_ORACLE.clientNoErrors, [
          ...(expectsError ? [] : errors),
          ...(expectsError && errors.length === 0
            ? [{ expectedError: "the runtime reported none" }]
            : []),
        ]),
        ...findLiveViewViolations({
          delivered: delivered.get(threadId) ?? null,
          live: client.messages(),
          offered,
          reload,
        }),
        // A refused request's error is the request's, not a turn's.
        ...(expected.refusal === true ? [] : shown),
      ];
    });

  /** Fails on any violation `checkWebClient` finds. */
  const expectSoundWebClient = async (options: {
    client: WebChatClient;
    threadId: SafeId<"chatThread">;
    view?: "fresh" | "buffered";
  }): Promise<void> => {
    expectNoViolations(await checkWebClient(options));
  };

  /**
   * Fails when any request of `threadId` so far resolved a stored ref to
   * another target than it named when stored (`chat.persisted.refs-stable`),
   * for callers that do not run every oracle through `checkWebClient`.
   */
  const expectStableRefs = (threadId: SafeId<"chatThread">): void => {
    expectNoViolations(refLedger.findingsOf(threadId));
  };

  const lastAssistant = async (threadId: SafeId<"chatThread">) => {
    const message = (await readThreadMessages(threadId)).findLast(
      ({ role }) => role === "assistant",
    );
    if (message === undefined) {
      return panic("Expected an assistant message");
    }
    return message;
  };

  /**
   * An approval continuation built from stored parts rather than from a
   * page: for requests no browser showing the thread would send, such as
   * answering a card on a thread whose owning turn is gone. A user's
   * approval goes through `openWebClient` instead.
   */
  const approveContext = ({
    approved = true,
    call,
    interruptedRunId,
    messageId,
    parts,
    sendMode,
    shownCallInputs,
    threadId,
  }: {
    /** Deny the call instead. */
    approved?: boolean | undefined;
    call: ApprovalCall;
    interruptedRunId: string;
    messageId: SafeId<"chatMessage">;
    parts: readonly ChatPart[];
    /** As the interrupted send; raw by default. */
    sendMode?: ChatSendMode | undefined;
    /** The calls whose window showed what was kept for them; none by default. */
    shownCallInputs?: ChatSendRequest["shownCallInputs"];
    threadId: SafeId<"chatThread">;
  }): SendMessageCtx =>
    sendContext({
      message: {
        id: messageId,
        parts: parts.map((part) =>
          part.type === "tool-call" && part.id === call.id
            ? {
                ...call,
                approval: { ...call.approval, approved },
                state: "approval-responded",
              }
            : part,
        ),
        role: "assistant",
      },
      resume: {
        interruptedRunId,
        items: [
          {
            interruptId: call.approval.id,
            payload: { approved },
            status: "resolved",
          },
        ],
      },
      runId: `run-${Bun.randomUUIDv7()}`,
      sendMode,
      shownCallInputs,
      threadId,
    });

  /** Resolves once every run started on `threadId` has finished, including
   *  the work it does after its turn settles. */
  const awaitRunsSettled = async (threadId: SafeId<"chatThread">) => {
    await Promise.allSettled(runSettlements.get(threadId) ?? []);
  };

  return {
    approveContext,
    awaitRunsSettled,
    /** Resolves once no turn on the thread is still accepted or running. */
    awaitSettledTurns,
    checkWebClient,
    /**
     * Makes `threadId`'s next web request die mid-run: the process serving
     * it stops at the run's next stalling model call (script one), and the
     * turn's lease expires.
     */
    crashDuringNextRequest: (threadId: SafeId<"chatThread">) => {
      crashingThreads.add(threadId);
    },
    /**
     * Makes `threadId`'s next stream refuse before it opens, as `streamChat`
     * refuses a turn its model cannot take: the request has accepted the
     * turn, and its run stores the failure.
     */
    refuseNextStream: (threadId: SafeId<"chatThread">) => {
      refusingThreads.add(threadId);
    },
    /**
     * Makes `threadId`'s next request lose its admission before its run
     * produces anything: a continuation then returns to the card it answered.
     */
    loseNextAdmission: (
      threadId: SafeId<"chatThread">,
      loss: AdmissionLoss,
    ) => {
      admissionLosses.set(threadId, loss);
    },
    /** The execution `threadId`'s crashed request left running, if any. */
    crashedExecutionOf: (threadId: SafeId<"chatThread">) =>
      crashedExecutions.get(threadId),
    /** Runs the scheduler's reaper once, as its minute tick does. */
    reapOwnerlessTurns,
    /**
     * Ends what the test left running, then restores the model seam and
     * `fetch`; call once the test is done, before its database closes. A run
     * a simulated crash left stalled would otherwise keep beating on its
     * turn after that database is gone.
     */
    close: async () =>
      await measure("close", async () => {
        for (const held of heldTurnReads.values()) {
          held.resolve();
        }
        heldTurnReads.clear();
        try {
          // A run another file of this process left open never ends.
          const ended = await Result.tryPromise(
            async () =>
              await withTimeout(
                async () => await relinquishChatTurnRuns({ type: "end" }),
                {
                  label: "chat-harness-end-runs",
                  timeoutMs: API_TEST_WAIT_TIMEOUT_MS,
                },
              ),
          );
          if (Result.isError(ended)) {
            panic(
              `Chat runs did not end; still open in threads: ${processChatTurnOwnership
                .openRuns()
                .map(({ threadId }) => threadId)
                .join(", ")}`,
              ended.error,
            );
          }
          await Promise.all(abandonedReads);
        } finally {
          fetchInstallation.restore();
          provider.restore();
        }
        if (turnSettlementFailures.size > 0) {
          panic(
            "A chat turn run failed to release its ownership",
            turnSettlementFailures.values().next().value,
          );
        }
        const rootPoolConnections = rootPoolConnectionCount();
        if (rootPoolConnections !== rootPoolConnectionsAtStart) {
          panic(
            "A chat turn connected to the shared database pools instead of the test database; inject that side path (as `flushSearchRepairs` is) so it uses the test's database",
          );
        }
      }),
    /** Drops the connection of `threadId`'s response still streaming. */
    dropConnection: (threadId: SafeId<"chatThread">) => {
      (
        openConnections.get(threadId) ??
        panic("No response of this thread is streaming")
      )();
    },
    executions,
    expectSoundWebClient,
    expectStableRefs,
    lastAssistant,
    openWebClient,
    readPage,
    readThreadMessages,
    /** From now on, every request of `threadId` is recorded; the returned
     *  list fills as they settle. */
    recordThread: (threadId: SafeId<"chatThread">): RecordedExchange[] => {
      const recording: RecordedExchange[] = [];
      recordings.set(threadId, recording);
      return recording;
    },
    readWaitingCall,
    reloadView,
    /** From now on, `threadId`'s responses reach the page as the server
     *  writes them, so the page can stop one or lose its connection. */
    streamLive: (threadId: SafeId<"chatThread">) => {
      liveThreads.add(threadId);
    },
    /** Holds what a page opened on `threadId` reads of its turn, the interrupt
     *  the turn waits on, until the thread's next answer has arrived. */
    holdTurnReadUntilAnswer: (threadId: SafeId<"chatThread">) => {
      heldTurnReads.set(threadId, Promise.withResolvers());
    },
    /** From now on, `threadId`'s responses reach the page whole again. */
    streamWhole: (threadId: SafeId<"chatThread">) => {
      liveThreads.delete(threadId);
    },
    /**
     * From now on, `threadId`'s turns run under `budget` instead of
     * `CHAT_TURN_BUDGET`, so a scripted turn reaches a cap in a few steps.
     */
    limitTurnBudget: (
      threadId: SafeId<"chatThread">,
      budget: ChatTurnBudget,
    ) => {
      turnBudgets.set(threadId, budget);
    },
    /**
     * Runs `race` once, when the next send has read its thread and is about
     * to accept its turn: what `race` does to the thread there (another
     * request, run to its end) lands between that send's read and its claim.
     */
    raceNextAcceptance: (race: () => Promise<void>) => {
      nextAcceptanceRace = race;
    },
    /** A compaction checkpoint landed on `threadId`: its next model call
     *  starts from the summary rather than extending the calls before it. */
    compacted: (threadId: SafeId<"chatThread">) => {
      provider.promptLedgerOf(threadId).restarts();
    },
    /** The model each of `threadId`'s scripted calls asked since the last
     *  call; none on a replayed provider, which keeps no record of it. */
    takeModels: (threadId: SafeId<"chatThread">) =>
      provider.takeModels(threadId),
    /** The write requests the pages sent since the last call. */
    takeWrites: () => writes.splice(0),
    /** The provider options of `threadId`'s model calls so far. */
    modelOptionsOf: (threadId: SafeId<"chatThread">) =>
      provider.modelOptionsOf(threadId),
    /** The prompt of each of `threadId`'s model calls so far. */
    promptsOf: (threadId: SafeId<"chatThread">) => provider.promptsOf(threadId),
    /** Queues the model's runs for `threadId`'s next requests, one each. */
    script: (threadId: SafeId<"chatThread">, ...runs: ScriptedRun[]) => {
      provider.script(threadId, ...runs);
    },
    /** Queues the model calls of the next runs that browse for `threadId`. */
    scriptBrowsing: (
      threadId: SafeId<"chatThread">,
      ...runs: ScriptedRun[]
    ) => {
      provider.script(browsingThreadIdOf(threadId), ...runs);
    },
    send,
    sendContext,
    /**
     * The send route's answer to `ctx`, with nothing read around it: no
     * oracle, no barrier. What a measurement of the route's own work drives;
     * the caller reads the response and waits for its turn to settle.
     */
    sendUnchecked: handle,
    /** The Stop route, as a web client's Stop button reaches it. */
    stopTurn: postCancelTurn,
  };
};

/** The approval-gated call among `parts` still waiting for its answer. */
export const pendingApprovalCallOf = (
  parts: readonly ChatPart[],
  toolName: string = APPROVAL_TOOL_NAME,
): ApprovalCall => {
  const call = parts.find(
    (part): part is ApprovalCall =>
      part.type === "tool-call" &&
      part.name === toolName &&
      "approval" in part &&
      part.state === "approval-requested",
  );
  if (call === undefined) {
    return panic("Expected a pending approval-gated tool call");
  }
  return call;
};

export type ChatHarness = ReturnType<typeof createApprovalHarness>;

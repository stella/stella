import type { ContentPart } from "@tanstack/ai";
import type { UIMessage } from "@tanstack/ai-client";
import { panic, Result } from "better-result";
import { fileURLToPath } from "node:url";

import type { ChatSendMode } from "@stll/anonymize-chat";
import {
  CHAT_CLOUD_RUN_TARGET,
  type ChatRunTarget,
} from "@stll/api-contract/chat-run-target";
import { externalMcpConnectorSlugOf } from "@stll/api-contract/chat-tool-grants";
import type { ChatWaitingCallInput } from "@stll/api-contract/chat-waiting-call-input";
import { sleep } from "@stll/concurrency/sleep";
import { TimeoutError, withTimeout } from "@stll/concurrency/with-timeout";
import { runInRequest } from "@stll/start-runtime/test-request";

import { ASK_USER_TOOL_NAME } from "@/api/handlers/chat/tools/native-chat-tool-names";
import type { SafeId } from "@/api/lib/branded-types";
import type { ChatHarnessProfile } from "@/api/tests/helpers/chat-harness-profile";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { API_TEST_WAIT_TIMEOUT_MS } from "@/api/tests/test-timeouts";

// The browser side of a chat thread is the web app's own code, loaded from
// `apps/web`: `createChatRuntime` (TanStack's `ChatClient` over its SSE
// adapter, with the web app's request body, native interrupt resolution,
// rejected-continuation rollback and stop) and the page load's
// `sanitizeRunningToolCalls`. Nothing here re-implements them. What the page
// does around the runtime is the page's own code too: its thread query
// (`chatThreadOptions`) and runtime registry (`acquireChatRuntime`), which
// decide when a read of the stored thread rebuilds the runtime and when it is
// kept. `createWebChatClient` only renders: it acquires the runtime again on
// every change, as the thread page does on every render.
//
// The web modules resolve their own `@/` imports through `apps/web`'s
// tsconfig, which only the runtime honours, so they are imported by URL and
// their surface is checked at load. A rename in the web app fails here, at
// load, instead of silently driving something else.
//
// Which parts are cards the user can act on is decided in React components
// (see `cardsOf`), so that one rule is mirrored here from the web predicates
// it is built on, and `chat-web-client.test.ts` pins the mirror to them.

const WEB_CHAT_RUNTIME_URL = new URL(
  "../../../../web/src/features/chat/chat-runtime.ts",
  import.meta.url,
).href;
const WEB_CHAT_UI_TOOLS_URL = new URL(
  "../../../../web/src/components/chat/chat-ui-tools.ts",
  import.meta.url,
).href;
const WEB_CHAT_SUBAGENT_PARTS_URL = new URL(
  "../../../../web/src/components/chat/chat-subagent-parts.logic.ts",
  import.meta.url,
).href;
const WEB_CHAT_USER_ACTIONS_URL = new URL(
  "../../../../web/src/components/chat/chat-user-actions.ts",
  import.meta.url,
).href;
const WEB_CHAT_REPLAY_URL = new URL(
  "../../../../web/src/features/chat/hooks/edit-user-message.ts",
  import.meta.url,
).href;
const WEB_CHAT_THREAD_MODEL_WRITE_URL = new URL(
  "../../../../web/src/components/chat/chat-thread-model-write.ts",
  import.meta.url,
).href;
const WEB_CHAT_STARTED_HERE_URL = new URL(
  "../../../../web/src/features/chat/chat-started-here.ts",
  import.meta.url,
).href;
const WEB_CHAT_WEB_SEARCH_WRITE_URL = new URL(
  "../../../../web/src/features/chat/chat-web-search-write.ts",
  import.meta.url,
).href;
const WEB_CHAT_TOOL_GRANTS_URL = new URL(
  "../../../../web/src/features/chat/chat-tool-grants.ts",
  import.meta.url,
).href;
const WEB_CHAT_WAITING_CALL_INPUT_URL = new URL(
  "../../../../web/src/features/chat/waiting-call-input.ts",
  import.meta.url,
).href;
const WEB_CHAT_SHOWN_CALL_INPUTS_URL = new URL(
  "../../../../web/src/features/chat/shown-call-inputs.ts",
  import.meta.url,
).href;
const WEB_CHAT_QUERIES_URL = new URL(
  "../../../../web/src/features/chat/queries.ts",
  import.meta.url,
).href;
const WEB_CHAT_RUNTIME_REGISTRY_URL = new URL(
  "../../../../web/src/features/chat/chat-runtime-registry.ts",
  import.meta.url,
).href;
/** The query library as the web app resolves it, so its classes are the ones
 *  the web modules use. */
const WEB_REACT_QUERY_PATH = Bun.resolveSync(
  "@tanstack/react-query",
  fileURLToPath(new URL("../../../../web/", import.meta.url)),
);

/** The web app's API origin, which `setup-env.ts` sets before any web module loads. */
const webTestApiUrl = () =>
  process.env["VITE_API_URL"] ?? panic("setup-env.ts sets VITE_API_URL");

type WebChatSnapshot = {
  error: Error | undefined;
  isLoading: boolean;
  messages: UIMessage[];
  status: string;
  stop: { status: "failed" | "idle" | "pending" };
};

/** The runtime an action ran on, as the page last showed it. */
type ActedRuntime = {
  snapshot: WebChatSnapshot;
  /** Whether a newer read of the stored thread replaced it during the
   *  action. */
  replaced: boolean;
};

type WebChatRuntime = {
  subscribe: (listener: () => void) => () => void;
  addToolResult: (result: {
    output: unknown;
    tool: string;
    toolCallId: string;
  }) => Promise<void>;
  /** The question card's submit, for a question a run on the member's
   *  computer asked: whether the answer reached the run. */
  answerLocalRunQuestion: (
    requestId: string,
    answers: Record<string, string[]> | null,
  ) => Promise<string>;
  getSnapshot: () => WebChatSnapshot;
  reload: () => Promise<void>;
  resolveToolApproval: (response: {
    approved: boolean;
    id: string;
  }) => Promise<void>;
  stop: () => void;
  leave: () => void;
};

/** An assistant message's action, as `chat-user-actions.ts` offers it. */
type AssistantMessageActionGate = (state: {
  error: Error | undefined;
  isGenerating: boolean;
  messageId: string;
  messages: readonly UIMessage[];
}) => boolean;

/** The thread page's query of the stored thread, as `chatThreadOptions`
 *  builds it. Opaque here: only the web modules read it. */
type WebChatThreadQuery = { queryKey: readonly unknown[] };

/** A read of the stored thread (`ChatThreadFetched`), as the query holds it. */
type WebChatThreadRead = {
  /** The matters the thread draws from, as stored. */
  readonly contextMatterIds: readonly string[];
  readonly messages: readonly UIMessage[];
  /** Where the thread's turns run; none for stella at the default level. */
  readonly runTarget?: ChatRunTarget | undefined;
};

/** The card's read of what a waiting call will send. */
type WebWaitingCallQuery = { queryKey: readonly unknown[] };

type WebQueryClient = {
  clear: () => void;
  query: (query: WebWaitingCallQuery) => Promise<ChatWaitingCallInput>;
  isFetching: () => number;
};

type WebQueryObserver = {
  getCurrentResult: () => { data: WebChatThreadRead | undefined };
  subscribe: (listener: () => void) => () => void;
};

/** What became of an answer given again (`answerAskUserAgain`). */
type AnsweredAgain = { delivery: string; error: Error | undefined };

/** How sending an edited message ended (`UserMessageEditOutcome`). */
type EditedMessage = { type: string };

type WebChatThreadKey = { scope: "global"; threadId: string };

type WebChatModules = {
  /** `chat-started-here.ts`: what naming a new chat notes of it. */
  markChatStartedHere: (threadId: string) => void;
  /** `edit-user-message.ts`: the message editor's Send. */
  replaceUserMessage: (args: {
    chat: WebChatRuntime;
    edit: { attachments: readonly []; html: string };
    messageId: string;
    runTarget: ChatRunTarget;
    sendMode: ChatSendMode | undefined;
  }) => Promise<EditedMessage>;
  /** `chat-thread-model-write.ts`: the model picker's write. */
  writeChatThreadModel: (
    thread: WebChatThreadKey,
    selection: { model: string | null; reasoningEffort: null },
  ) => Promise<Result<void, Error>>;
  /** `chat-web-search-write.ts`: the web search toggle's write. */
  writeChatWebSearch: (
    thread: WebChatThreadKey,
    webSearchEnabled: boolean,
  ) => Promise<unknown>;
  /** `chat-tool-grants.ts`: a card's check before it answers itself. */
  confirmStoredChatToolGrant: (args: {
    activeOrganizationId: string;
    queryClient: WebQueryClient;
    threadId: string;
    toolName: string;
    userId: string;
  }) => Promise<boolean>;
  /** `queries.ts`: the page reads the thread again. */
  invalidateChatThread: (args: {
    queryClient: WebQueryClient;
    threadRef: WebChatThreadKey;
  }) => Promise<void>;
  /** `edit-user-message.ts`: the answered card's Edit answers and re-run. */
  answerAskUserAgain: (args: {
    chat: WebChatRuntime;
    output: unknown;
    runTarget: ChatRunTarget;
    sendMode: ChatSendMode | undefined;
    toolCallId: string;
  }) => Promise<AnsweredAgain>;
  /** `waiting-call-input.ts`: what a waiting call's card reads. */
  waitingCallInputOptions: (args: {
    activeOrganizationId: string;
    threadId: string;
    toolCallId: string;
    userId: string;
  }) => WebWaitingCallQuery;
  /** `shown-call-inputs.ts`: the card showed what is kept for its call. */
  recordShownCallInput: (threadId: string, toolCallId: string) => void;
  /** `queries.ts`: the thread page's query of the stored thread. */
  chatThreadOptions: (args: {
    activeOrganizationId: string;
    context: WebChatThreadContext;
    key: { scope: "global"; threadId: string };
  }) => WebChatThreadQuery;
  /** `chat-runtime-registry.ts`: the runtime the thread page renders. */
  acquireChatRuntime: (args: {
    activeOrganizationId: string;
    context: WebChatThreadContext;
    data: WebChatThreadRead;
    key: { scope: "global"; threadId: string };
    queryClient: WebQueryClient;
  }) => WebChatRuntime;
  createQueryClient: () => WebQueryClient;
  createQueryObserver: (
    client: WebQueryClient,
    query: WebChatThreadQuery,
  ) => WebQueryObserver;
  canForkAssistantMessage: AssistantMessageActionGate;
  canRetryAssistantMessage: AssistantMessageActionGate;
  /** `chat-ui-tools.ts`: the failure a stored turn outcome reports. */
  getChatAssistantTurnError: (message: UIMessage | null) => Error | undefined;
  /** `chat-ui-tools.ts`: the answer whose cards the page still waits on. */
  getAwaitedAssistantMessageId: (
    messages: readonly UIMessage[],
  ) => string | null;
  isChatTurnGenerating: (state: {
    hasError: boolean;
    messages: readonly UIMessage[];
    requestActive: boolean;
    sessionGenerating: boolean;
    stopStatus: WebChatSnapshot["stop"]["status"];
  }) => boolean;
  /** `chat-ui-tools.ts`: a tool part that renders as an approval card. */
  isApprovalPart: (part: unknown) => boolean;
  /** `chat-ui-tools.ts`: a stored call of a tool the web app does not know,
   *  rendered as a plain tool row. */
  isOpaquePersistedChatToolCallPart: (part: unknown) => boolean;
  createChatRuntime: (props: {
    activeTurnId: SafeId<"chatTurn"> | null;
    approvalCeiling: {
      read: () => undefined;
      subscribe: (listener: () => void) => () => void;
    };
    context: WebChatSurface;
    initialMessages: UIMessage[];
    key: { scope: "global"; threadId: string };
    onError: (error: Error) => void;
    onFinish: () => void;
    reloadThread: () => void;
    scheduleEmit?: (publish: () => void) => () => void;
  }) => WebChatRuntime;
  resetChatRequestStateForTests: () => void;
  sanitizeRunningToolCalls: (page: {
    activeTurnId: SafeId<"chatTurn"> | null;
    messages: readonly UIMessage[];
  }) => UIMessage[];
  sendThreadChatMessage: (
    runtime: WebChatRuntime,
    message: { content: string | ContentPart[]; id: string },
    options?: { body?: { sendMode?: ChatSendMode | undefined } | undefined },
  ) => Promise<void>;
  /** `chat-subagent-parts.logic.ts`: a message's parts, with those of each
   *  sub-agent run that waits on the user. */
  withWaitingSubagentRunParts: (
    parts: UIMessage["parts"],
  ) => UIMessage["parts"];
};

const hasFunction = <TName extends string>(
  value: unknown,
  name: TName,
): value is Record<TName, (...args: never[]) => unknown> =>
  typeof value === "object" &&
  value !== null &&
  typeof Reflect.get(value, name) === "function";

let loadedWebChat: WebChatModules | undefined;

/** The web app's chat modules, loaded once per process. */
export const loadWebChat = async (): Promise<WebChatModules> => {
  if (loadedWebChat !== undefined) {
    return loadedWebChat;
  }
  const runtime: unknown = await import(WEB_CHAT_RUNTIME_URL);
  const uiTools: unknown = await import(WEB_CHAT_UI_TOOLS_URL);
  const subagentParts: unknown = await import(WEB_CHAT_SUBAGENT_PARTS_URL);
  const userActions: unknown = await import(WEB_CHAT_USER_ACTIONS_URL);
  const replay: unknown = await import(WEB_CHAT_REPLAY_URL);
  const queries: unknown = await import(WEB_CHAT_QUERIES_URL);
  const modelWrite: unknown = await import(WEB_CHAT_THREAD_MODEL_WRITE_URL);
  const webSearchWrite: unknown = await import(WEB_CHAT_WEB_SEARCH_WRITE_URL);
  const startedHere: unknown = await import(WEB_CHAT_STARTED_HERE_URL);
  const toolGrants: unknown = await import(WEB_CHAT_TOOL_GRANTS_URL);
  const waitingCallInput: unknown = await import(
    WEB_CHAT_WAITING_CALL_INPUT_URL
  );
  const shownCallInputs: unknown = await import(WEB_CHAT_SHOWN_CALL_INPUTS_URL);
  const registry: unknown = await import(WEB_CHAT_RUNTIME_REGISTRY_URL);
  const reactQuery: unknown = await import(WEB_REACT_QUERY_PATH);
  if (
    !hasFunction(replay, "answerAskUserAgain") ||
    !hasFunction(replay, "replaceUserMessage") ||
    !hasFunction(modelWrite, "writeChatThreadModel") ||
    !hasFunction(webSearchWrite, "writeChatWebSearch") ||
    !hasFunction(startedHere, "markChatStartedHere") ||
    !hasFunction(toolGrants, "confirmStoredChatToolGrant") ||
    !hasFunction(waitingCallInput, "waitingCallInputOptions") ||
    !hasFunction(shownCallInputs, "recordShownCallInput") ||
    !hasFunction(queries, "invalidateChatThread") ||
    !hasFunction(queries, "chatThreadOptions") ||
    !hasFunction(registry, "acquireChatRuntime") ||
    !hasFunction(reactQuery, "QueryClient") ||
    !hasFunction(reactQuery, "QueryObserver")
  ) {
    return panic("The web chat modules no longer export the thread page");
  }
  const { QueryClient, QueryObserver } = asTestRaw<{
    QueryClient: new (config: unknown) => WebQueryClient;
    QueryObserver: new (
      client: WebQueryClient,
      query: WebChatThreadQuery,
    ) => WebQueryObserver;
  }>(reactQuery);
  if (
    !hasFunction(userActions, "canForkAssistantMessage") ||
    !hasFunction(userActions, "canRetryAssistantMessage") ||
    !hasFunction(userActions, "isChatTurnGenerating") ||
    !hasFunction(uiTools, "getChatAssistantTurnError")
  ) {
    return panic("The web chat modules no longer export the chat actions");
  }
  if (
    !hasFunction(runtime, "createChatRuntime") ||
    !hasFunction(runtime, "sendThreadChatMessage") ||
    !hasFunction(runtime, "resetChatRequestStateForTests") ||
    !hasFunction(uiTools, "sanitizeRunningToolCalls") ||
    !hasFunction(uiTools, "isApprovalPart") ||
    !hasFunction(uiTools, "getAwaitedAssistantMessageId") ||
    !hasFunction(uiTools, "isOpaquePersistedChatToolCallPart") ||
    !hasFunction(subagentParts, "withWaitingSubagentRunParts")
  ) {
    return panic("The web chat modules no longer export the chat runtime");
  }
  // The functions exist (checked above); their signatures are the web app's,
  // which this file states once in `WebChatModules`.
  loadedWebChat = asTestRaw<WebChatModules>({
    acquireChatRuntime: registry.acquireChatRuntime,
    answerAskUserAgain: replay.answerAskUserAgain,
    chatThreadOptions: queries.chatThreadOptions,
    confirmStoredChatToolGrant: toolGrants.confirmStoredChatToolGrant,
    invalidateChatThread: queries.invalidateChatThread,
    recordShownCallInput: shownCallInputs.recordShownCallInput,
    markChatStartedHere: startedHere.markChatStartedHere,
    replaceUserMessage: replay.replaceUserMessage,
    waitingCallInputOptions: waitingCallInput.waitingCallInputOptions,
    writeChatThreadModel: modelWrite.writeChatThreadModel,
    writeChatWebSearch: webSearchWrite.writeChatWebSearch,
    // As the thread page's DOM tests build it: a failed read is shown, not
    // retried.
    createQueryClient: () =>
      new QueryClient({ defaultOptions: { queries: { retry: false } } }),
    createQueryObserver: (client: WebQueryClient, query: WebChatThreadQuery) =>
      new QueryObserver(client, query),
    canForkAssistantMessage: userActions.canForkAssistantMessage,
    canRetryAssistantMessage: userActions.canRetryAssistantMessage,
    createChatRuntime: runtime.createChatRuntime,
    getAwaitedAssistantMessageId: uiTools.getAwaitedAssistantMessageId,
    getChatAssistantTurnError: uiTools.getChatAssistantTurnError,
    isChatTurnGenerating: userActions.isChatTurnGenerating,
    isApprovalPart: uiTools.isApprovalPart,
    isOpaquePersistedChatToolCallPart:
      uiTools.isOpaquePersistedChatToolCallPart,
    resetChatRequestStateForTests: runtime.resetChatRequestStateForTests,
    sanitizeRunningToolCalls: uiTools.sanitizeRunningToolCalls,
    sendThreadChatMessage: runtime.sendThreadChatMessage,
    withWaitingSubagentRunParts: subagentParts.withWaitingSubagentRunParts,
  });
  return loadedWebChat;
};

/** One card the user can act on in the live view. */
export type LiveCard =
  | {
      approvalId: string;
      kind: "approval";
      toolCallId: string;
      toolName: string;
    }
  | { kind: "answer"; toolCallId: string; toolName: string };

/**
 * The cards `messages` renders for the user to act on, in display order.
 *
 * A mirror of the web app's rendering, which has no pure selector for it:
 * `renderPart` in `apps/web/src/components/chat/chat-thread-messages.tsx`
 * shows an unknown tool's stored call as a plain row (line 1538), an
 * `ask-user` call as `AskUserCard` (line 1549), and any `isApprovalPart` call
 * as `ToolApprovalCard` (line 1623). `ToolApprovalCard` offers Allow and Deny
 * while the part is `approval-requested` (`tool-approval-card.tsx:732`);
 * `AskUserCard` offers its form once the input has streamed and until the
 * call is `complete` (`ask-user-card.tsx:164`). Either card offers its
 * controls only on the answer the page still waits on
 * (`getAwaitedAssistantMessageId`, the `isAwaitingUser` prop of both cards):
 * a later user message withdraws them. A suspended sub-agent run shows the
 * cards of its own calls the same way. The web predicates are called, not
 * copied.
 */
export const cardsOf = (
  web: Pick<
    WebChatModules,
    | "getAwaitedAssistantMessageId"
    | "isApprovalPart"
    | "isOpaquePersistedChatToolCallPart"
    | "withWaitingSubagentRunParts"
  >,
  messages: readonly UIMessage[],
): LiveCard[] => {
  const awaited = web.getAwaitedAssistantMessageId(messages);
  return messages.flatMap(({ id, parts }) =>
    id !== awaited
      ? []
      : web.withWaitingSubagentRunParts(parts).flatMap((part): LiveCard[] => {
          if (
            part.type !== "tool-call" ||
            web.isOpaquePersistedChatToolCallPart(part)
          ) {
            return [];
          }
          if (part.name === ASK_USER_TOOL_NAME) {
            return part.state !== "input-streaming" &&
              part.state !== "complete" &&
              part.input !== undefined &&
              part.input !== null
              ? [{ kind: "answer", toolCallId: part.id, toolName: part.name }]
              : [];
          }
          return web.isApprovalPart(part) &&
            part.state === "approval-requested" &&
            part.approval !== undefined
            ? [
                {
                  approvalId: part.approval.id,
                  kind: "approval",
                  toolCallId: part.id,
                  toolName: part.name,
                },
              ]
            : [];
        }),
  );
};

const QUIET_TICKS = 3;

const nextTick = async () => await sleep(0);

// Bun runs the web modules' server branches; give their API header hooks the
// same request scope a page has when those hooks run during server rendering.
export const inWebRequest = async (action: () => Promise<void>) =>
  await runInRequest(action, new Request(webTestApiUrl()));

export type WebChatClient = {
  /** The approval card's Allow or Deny. */
  approve: (toolCallId: string, approved: boolean) => Promise<void>;
  /** The ask-user card's submit. */
  answer: (toolCallId: string, output: unknown) => Promise<void>;
  /** The answered ask-user card's Edit answers and Re-run from here. */
  answerAgain: (toolCallId: string, output: unknown) => Promise<AnsweredAgain>;
  cards: () => LiveCard[];
  dispose: () => void;
  messages: () => UIMessage[];
  /**
   * The runtime the last action ran on, as the page last showed it: when a
   * newer read of the stored thread replaced it during the action, as it
   * stood then; otherwise as it stands now. What the SDK made of the action,
   * which a rebuild from the read would otherwise hide.
   */
  actedRuntime: () => ActedRuntime;
  /** Retry on the latest answer (the web app's resend). */
  resend: () => Promise<void>;
  /** Whether the runtime reports an error, has a request open, and where
   *  its Stop stands. */
  runtimeState: () => {
    error: Error | undefined;
    hasError: boolean;
    requestActive: boolean;
    stopStatus: WebChatSnapshot["stop"]["status"];
  };
  /** The message editor's Send on one of the user's own messages. */
  editUserMessage: (messageId: string, text: string) => Promise<EditedMessage>;
  /** An approval card's check whether a stored grant covers its tool. */
  checkStoredGrant: (toolName: string) => Promise<boolean>;
  /** The composer's matter picker: the page keeps the choice and names it
   *  with every request until it is loaded again. */
  selectMatters: (matterIds: readonly string[]) => void;
  /** The composer's model picker; null is Auto. */
  selectModel: (model: string | null) => Promise<void>;
  /** The composer's web search toggle. */
  setWebSearch: (enabled: boolean) => Promise<void>;
  sendUserMessage: (
    id: string,
    text: string,
    options?: { sendMode?: ChatSendMode | undefined },
  ) => Promise<void>;
  /** Sends a message whose content is parts, as the composer sends one with
   *  attachments (`buildChatRequestMessage`). */
  sendUserContent: (
    id: string,
    content: ContentPart[],
    options?: { sendMode?: ChatSendMode | undefined },
  ) => Promise<void>;
  /** Waits for a partial live view without waiting for turn settlement. */
  waitForMessages: (
    until: (messages: readonly UIMessage[]) => boolean,
  ) => Promise<void>;
  /** Sends a message and returns once the live view satisfies `until`,
   *  without waiting for the turn to end. */
  startUserMessage: (
    id: string,
    text: string,
    until: (messages: readonly UIMessage[]) => boolean,
  ) => Promise<void>;
  /** Answers a question again as `answerAgain` does, and returns once the
   *  live view satisfies `until`. */
  startAnswerAgain: (
    toolCallId: string,
    output: unknown,
    until: (messages: readonly UIMessage[]) => boolean,
  ) => Promise<void>;
  /** The page posts a client-executed tool's result on its own, with no
   *  card to answer (a drafted document). */
  runClientTool: (
    toolCallId: string,
    tool: string,
    output: unknown,
  ) => Promise<void>;
  /** The composer's Stop. */
  stop: () => Promise<void>;
  /** The page leaves the thread (a new chat), with no Stop. */
  leave: () => Promise<void>;
  /** Waits until no request is open and the runtime is idle. */
  settle: () => Promise<void>;
  /** Errors the runtime reported since the last call, cleared on read. */
  takeErrors: () => Error[];
};

/** What the page's composer adds to every request: the skill it has
 *  active (`chat-query-contract.ts`). */
export type WebChatContext = {
  getActiveSkill?: () => { skillId?: string; skillName: string } | undefined;
  /** The place and level the composer has picked; its default without one. */
  getRunTarget?: () => ChatRunTarget;
  /** The mode the composer sends in; its default without one. */
  getSendMode?: () => ChatSendMode;
};

/** What every surface that sends gives its runtime (`ChatSurfaceContext`):
 *  where its next turn runs. */
type WebChatSurface = Partial<WebChatContext> & {
  getRunTarget: () => ChatRunTarget;
};

/** The thread page's context: a thread that does not exist yet opens empty,
 *  and every request names the matters its picker shows. */
type WebChatThreadContext = WebChatSurface & {
  allowMissingThread: true;
  getContextMatterIds: () => string[];
};

/** Each tab is its own page, with its own runtime registry entries: the
 *  registry is keyed by organization, so each tab names its own. */
let openedTabs = 0;

/** Leaves the test most of its report margin when the read itself is stuck. */
const BUSY_REASON_TIMEOUT_MS = 3000;

type IdleFailureOptions = {
  error: unknown;
  /** What keeps the page from going idle, or null when nothing is known. */
  explainBusy: () => Promise<string | null>;
};

/**
 * What a wait for an idle page fails with: the reason the page stayed busy
 * when the wait ran out of time and the reason can be read, else the error
 * itself.
 */
export const idleFailure = async ({
  error,
  explainBusy,
}: IdleFailureOptions): Promise<unknown> => {
  if (!TimeoutError.is(error)) {
    return error;
  }
  const reason = await Result.tryPromise(
    async () =>
      await withTimeout(async () => await explainBusy(), {
        label: "Reading what keeps the page busy",
        timeoutMs: BUSY_REASON_TIMEOUT_MS,
      }),
  );
  return Result.isError(reason) || reason.value === null
    ? error
    : new TimeoutError({
        message: `${error.message}. ${reason.value}`,
        label: error.label,
        cause: error,
      });
};

/**
 * A browser tab on `threadId`, wired as the thread page wires it: its thread
 * query reads the stored thread through the API (`fetch`, which the harness
 * routes to the real handlers), and the runtime is the one the page's
 * registry hands out for each read (`acquireChatRuntime`). The page's own
 * code decides when a read rebuilds the runtime, after a turn finishes,
 * fails, is stopped or left; `inFlight` reports the harness's open requests,
 * so a step returns only once the runtime, the query and the server are idle.
 */
export const createWebChatClient = async ({
  context,
  explainBusy,
  inFlight,
  profile,
  startsChat = false,
  subscribeInFlight,
  threadId,
}: {
  /** What the composer adds to every request; none by default. */
  context?: WebChatContext | undefined;
  explainBusy: IdleFailureOptions["explainBusy"];
  inFlight: () => number;
  profile?: ChatHarnessProfile | undefined;
  /** The page named the chat, as "New chat" does; else it follows a link. */
  startsChat?: boolean | undefined;
  subscribeInFlight: (listener: () => void) => () => void;
  threadId: string;
}): Promise<WebChatClient> => {
  const web = await loadWebChat();
  if (startsChat) {
    web.markChatStartedHere(threadId);
  }
  const errors: Error[] = [];
  let disposed = false;
  const listeners = new Set<() => void>();
  const notify = () => {
    profile?.recordCounter("webIdleNotifications");
    for (const listener of listeners) {
      listener();
    }
  };
  const releaseInFlightSubscription = subscribeInFlight(notify);
  openedTabs += 1;
  const activeOrganizationId = `web-tab-${String(openedTabs)}`;
  let readRunTarget = (): ChatRunTarget | undefined => undefined;
  /** The matters picked on this page; the stored ones until then. */
  let pickedMatterIds: readonly string[] | undefined;
  let readMatterIds = (): readonly string[] => [];
  const threadContext: WebChatThreadContext = {
    allowMissingThread: true,
    // The page's Run on shows where the thread it read runs.
    getRunTarget: () => readRunTarget() ?? CHAT_CLOUD_RUN_TARGET,
    getContextMatterIds: () => [...(pickedMatterIds ?? readMatterIds())],
    ...context,
  };
  const key = { scope: "global", threadId } as const;
  const queryClient = web.createQueryClient();
  const threadQuery = web.chatThreadOptions({
    activeOrganizationId,
    context: threadContext,
    key,
  });
  const observer = web.createQueryObserver(queryClient, threadQuery);
  readRunTarget = () => observer.getCurrentResult().data?.runTarget;
  readMatterIds = () =>
    observer.getCurrentResult().data?.contextMatterIds ?? [];
  /** The runtime the page renders, once its thread has loaded. */
  let shown: WebChatRuntime | undefined;
  let releaseRuntime = (): void => undefined;
  /** The page renders: the runtime for the thread's latest read. */
  const acquire = (): WebChatRuntime | undefined => {
    const { data } = observer.getCurrentResult();
    return data === undefined
      ? undefined
      : web.acquireChatRuntime({
          activeOrganizationId,
          context: threadContext,
          data,
          key,
          queryClient,
        });
  };
  /** The error the page last showed, so each one it shows counts once. */
  let shownError: Error | undefined;
  /** The runtime the current action runs on, and its snapshot from when
   *  the page stopped showing it, if it has. */
  let acting:
    | { runtime: WebChatRuntime; replacedAt: WebChatSnapshot | undefined }
    | undefined;
  const render = (): void => {
    if (disposed) {
      return;
    }
    const next = acquire();
    if (next !== undefined && next !== shown) {
      if (acting !== undefined && acting.runtime === shown) {
        acting.replacedAt = shown.getSnapshot();
      }
      releaseRuntime();
      shown = next;
      releaseRuntime = next.subscribe(render);
    }
    const snapshot = shown?.getSnapshot();
    const error = snapshot?.error;
    if (error !== undefined && error !== shownError) {
      errors.push(error);
    }
    shownError = error;
    notify();
  };
  let releaseObserver = (): void => undefined;
  const runtime = (): WebChatRuntime =>
    shown ?? panic("The thread page has not loaded its thread");
  const waitForChange = async (signal: AbortSignal) => {
    if (signal.aborted) {
      return;
    }
    await new Promise<void>((resolve) => {
      const changed = () => {
        listeners.delete(changed);
        signal.removeEventListener("abort", changed);
        resolve();
      };
      listeners.add(changed);
      signal.addEventListener("abort", changed, { once: true });
    });
  };
  const waitForMessages = async (
    until: (messages: readonly UIMessage[]) => boolean,
  ) =>
    await withTimeout(
      async (signal) => {
        while (!signal.aborted) {
          if (until(messages())) {
            return;
          }
          await waitForChange(signal);
        }
      },
      {
        label: "The live view reaching the awaited state",
        timeoutMs: API_TEST_WAIT_TIMEOUT_MS,
      },
    );

  /**
   * Waits until no request is open and the runtime is idle. A page that never
   * gets there fails with what keeps it busy, when the harness can tell.
   */
  const waitForIdle = async () => {
    const idle = await Result.tryPromise({
      try: async () =>
        await withTimeout(
          async (signal) => {
            let quiet = 0;
            while (!signal.aborted) {
              const { isLoading, status } = runtime().getSnapshot();
              const busy =
                inFlight() > 0 ||
                queryClient.isFetching() > 0 ||
                isLoading ||
                status === "submitted" ||
                status === "streaming";
              if (busy) {
                quiet = 0;
                profile?.recordCounter("webIdleBusyWaits");
                await waitForChange(signal);
                continue;
              }
              // Keep the same quiet-stability barrier after the last notification.
              await nextTick();
              profile?.recordCounter("webIdleQuietTicks");
              const snapshot = runtime().getSnapshot();
              if (
                inFlight() > 0 ||
                queryClient.isFetching() > 0 ||
                snapshot.isLoading ||
                snapshot.status === "submitted" ||
                snapshot.status === "streaming"
              ) {
                quiet = 0;
                continue;
              }
              quiet += 1;
              if (quiet >= QUIET_TICKS) {
                profile?.recordCounter("webIdleTransitions");
                return;
              }
            }
          },
          {
            label: "The web chat runtime settling",
            timeoutMs: API_TEST_WAIT_TIMEOUT_MS,
          },
        ),
      catch: (cause) => cause,
    });
    if (Result.isError(idle)) {
      throw await idleFailure({ error: idle.error, explainBusy });
    }
  };
  const settle = async () =>
    profile === undefined
      ? await waitForIdle()
      : await profile.measure("webSettlement", waitForIdle);

  /**
   * Runs a user action the way a click does: without waiting on it. An
   * approval inside a batch resolves only once the whole batch is sent, so
   * the step ends when the runtime and the server are idle, and a rejection
   * lands in `errors` whenever it arrives.
   */
  const act = async (action: () => Promise<void>) =>
    await inWebRequest(async () => {
      if (disposed) {
        panic("The page was closed");
      }
      acting = { replacedAt: undefined, runtime: runtime() };
      void action().catch((error: unknown) => {
        errors.push(error instanceof Error ? error : new Error(String(error)));
      });
      await settle();
    });

  /** Runs a user action until the live view satisfies `until`, without
   *  waiting for its turn to end. */
  const start = async (
    action: () => Promise<unknown>,
    until: (messages: readonly UIMessage[]) => boolean,
  ) =>
    await inWebRequest(async () => {
      void action().catch((error: unknown) => {
        errors.push(error instanceof Error ? error : new Error(String(error)));
      });
      await waitForMessages(until);
    });

  await inWebRequest(
    async () =>
      await withTimeout(
        async (signal) => {
          // Observing the query reads the thread, as the page's query does
          // when it mounts.
          releaseObserver = observer.subscribe(render);
          const loaded = () => shown !== undefined;
          while (!signal.aborted && !loaded()) {
            await waitForChange(signal);
          }
        },
        {
          label: "The thread page loading its thread",
          timeoutMs: API_TEST_WAIT_TIMEOUT_MS,
        },
      ),
  );

  const messages = () => runtime().getSnapshot().messages;
  const cards = () => cardsOf(web, messages());
  const requireCard = (toolCallId: string): LiveCard =>
    cards().find((card) => card.toolCallId === toolCallId) ??
    panic(`The card for ${toolCallId} is not on screen`);

  /** The card of a connected service's call shows what is kept for it to
   *  send, as `ToolApprovalCard` does, before its member can answer. */
  const showWaitingInput = async ({ toolCallId }: LiveCard) => {
    const waiting = await queryClient.query(
      web.waitingCallInputOptions({
        activeOrganizationId,
        threadId,
        toolCallId,
        userId: activeOrganizationId,
      }),
    );
    if (waiting.type === "kept") {
      web.recordShownCallInput(threadId, toolCallId);
    }
  };

  return {
    approve: async (toolCallId, approved) => {
      const card = requireCard(toolCallId);
      const approvalId =
        card.kind === "approval"
          ? card.approvalId
          : panic(`${toolCallId} is not an approval card`);
      await act(async () => {
        // Any other card reads nothing, so its answer leaves at once.
        if (externalMcpConnectorSlugOf(card.toolName) !== null) {
          await showWaitingInput(card);
        }
        await runtime().resolveToolApproval({ approved, id: approvalId });
      });
    },
    answer: async (toolCallId, output) => {
      const card = requireCard(toolCallId);
      if (card.kind !== "answer") {
        panic(`${toolCallId} is not an answerable card`);
      }
      await act(
        async () =>
          await runtime().addToolResult({
            output,
            tool: card.toolName,
            toolCallId,
          }),
      );
    },
    answerAgain: async (toolCallId, output) => {
      let answered: AnsweredAgain | undefined;
      await act(async () => {
        answered = await web.answerAskUserAgain({
          chat: runtime(),
          runTarget: threadContext.getRunTarget(),
          output,
          sendMode: undefined,
          toolCallId,
        });
      });
      return answered ?? panic("The new answer never settled");
    },
    cards,
    // Closing a tab drops its page and its cached reads, which takes its
    // runtime out of the registry; it asks the server for nothing.
    dispose: () => {
      disposed = true;
      releaseRuntime();
      releaseObserver();
      queryClient.clear();
      releaseInFlightSubscription();
    },
    messages,
    actedRuntime: () => {
      const acted = acting ?? panic("The page has run no action");
      return acted.replacedAt === undefined
        ? { replaced: false, snapshot: acted.runtime.getSnapshot() }
        : { replaced: true, snapshot: acted.replacedAt };
    },
    resend: async () => {
      await act(async () => await runtime().reload());
    },
    runtimeState: () => {
      const {
        error,
        isLoading,
        messages: shownMessages,
        status,
        stop,
      } = runtime().getSnapshot();
      return {
        error,
        // What the page shows: the runtime's own error, or, once it was
        // rebuilt from the stored thread, the failed turn its last answer
        // stores.
        hasError:
          error !== undefined ||
          web.getChatAssistantTurnError(
            shownMessages.findLast(({ role }) => role === "assistant") ?? null,
          ) !== undefined,
        requestActive:
          isLoading || status === "submitted" || status === "streaming",
        stopStatus: stop.status,
      };
    },
    editUserMessage: async (messageId, text) => {
      let edited: EditedMessage | undefined;
      await act(async () => {
        edited = await web.replaceUserMessage({
          chat: runtime(),
          edit: { attachments: [], html: text },
          messageId,
          runTarget: threadContext.getRunTarget(),
          sendMode: undefined,
        });
      });
      return edited ?? panic("The edit never settled");
    },
    checkStoredGrant: async (toolName) => {
      let covered = false;
      await inWebRequest(async () => {
        covered = await web.confirmStoredChatToolGrant({
          activeOrganizationId,
          queryClient,
          threadId,
          toolName,
          userId: activeOrganizationId,
        });
        await settle();
      });
      return covered;
    },
    selectMatters: (matterIds) => {
      pickedMatterIds = [...matterIds];
    },
    selectModel: async (model) => {
      await act(async () => {
        const written = await web.writeChatThreadModel(key, {
          model,
          reasoningEffort: null,
        });
        if (Result.isError(written)) {
          throw written.error;
        }
      });
    },
    setWebSearch: async (enabled) => {
      await act(async () => {
        await web.writeChatWebSearch(key, enabled);
        await web.invalidateChatThread({ queryClient, threadRef: key });
      });
    },
    sendUserMessage: async (id, text, options) => {
      await act(
        async () =>
          await web.sendThreadChatMessage(
            runtime(),
            { content: text, id },
            options?.sendMode === undefined
              ? undefined
              : { body: { sendMode: options.sendMode } },
          ),
      );
    },
    sendUserContent: async (id, content, options) => {
      await act(
        async () =>
          await web.sendThreadChatMessage(
            runtime(),
            { content, id },
            options?.sendMode === undefined
              ? undefined
              : { body: { sendMode: options.sendMode } },
          ),
      );
    },
    runClientTool: async (toolCallId, tool, output) => {
      await act(
        async () => await runtime().addToolResult({ output, tool, toolCallId }),
      );
    },
    settle,
    waitForMessages,
    startAnswerAgain: async (toolCallId, output, until) =>
      await start(
        async () =>
          await web.answerAskUserAgain({
            chat: runtime(),
            runTarget: threadContext.getRunTarget(),
            output,
            sendMode: undefined,
            toolCallId,
          }),
        until,
      ),
    startUserMessage: async (id, text, until) =>
      await start(
        async () =>
          await web.sendThreadChatMessage(runtime(), { content: text, id }),
        until,
      ),
    stop: async () =>
      await inWebRequest(async () => {
        runtime().stop();
        await settle();
      }),
    leave: async () =>
      await inWebRequest(async () => {
        runtime().leave();
        await settle();
      }),
    takeErrors: () => errors.splice(0),
  };
};

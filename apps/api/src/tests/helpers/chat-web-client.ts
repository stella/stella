import type { ContentPart } from "@tanstack/ai";
import type { UIMessage } from "@tanstack/ai-client";
import { panic } from "better-result";

import type { ChatSendMode } from "@stll/anonymize-chat";
import { sleep } from "@stll/concurrency/sleep";
import { withTimeout } from "@stll/concurrency/with-timeout";
import { runInRequest } from "@stll/start-runtime/test-request";

import { ASK_USER_TOOL_NAME } from "@/api/handlers/chat/tools/native-chat-tool-names";
import type { SafeId } from "@/api/lib/branded-types";
import type { ChatHarnessProfile } from "@/api/tests/helpers/chat-harness-profile";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { API_TEST_TIMEOUT_MS } from "@/api/tests/test-timeouts";

// The browser side of a chat thread is the web app's own code, loaded from
// `apps/web`: `createChatRuntime` (TanStack's `ChatClient` over its SSE
// adapter, with the web app's request body, native interrupt resolution,
// rejected-continuation rollback and stop) and the page load's
// `sanitizeRunningToolCalls`. Nothing here re-implements them. What the page
// does around the runtime, reloading the thread once a turn it stopped or left
// settles,
// is the query layer's: `createWebChatClient` stands in for it.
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
const WEB_CHAT_USER_ACTIONS_URL = new URL(
  "../../../../web/src/components/chat/chat-user-actions.ts",
  import.meta.url,
).href;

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

type WebChatRuntime = {
  subscribe: (listener: () => void) => () => void;
  addToolResult: (result: {
    output: unknown;
    tool: string;
    toolCallId: string;
  }) => Promise<void>;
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

type WebChatModules = {
  /** `chat-user-actions.ts`: every action the thread page offers. */
  chatUserActions: readonly string[];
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
    context: WebChatContext | undefined;
    initialMessages: UIMessage[];
    key: { scope: "global"; threadId: string };
    onError: (error: Error) => void;
    onFinish: () => void;
    reloadThread: () => void;
  }) => WebChatRuntime;
  resetChatRequestStateForTests: () => void;
  sanitizeRunningToolCalls: (messages: readonly UIMessage[]) => UIMessage[];
  sendThreadChatMessage: (
    runtime: WebChatRuntime,
    message: { content: string | ContentPart[]; id: string },
    options?: { body?: { sendMode?: ChatSendMode | undefined } | undefined },
  ) => Promise<void>;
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
  const userActions: unknown = await import(WEB_CHAT_USER_ACTIONS_URL);
  const actionList: unknown =
    typeof userActions === "object" && userActions !== null
      ? Reflect.get(userActions, "CHAT_USER_ACTIONS")
      : undefined;
  if (
    typeof actionList !== "object" ||
    actionList === null ||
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
    !hasFunction(uiTools, "isOpaquePersistedChatToolCallPart")
  ) {
    return panic("The web chat modules no longer export the chat runtime");
  }
  // The functions exist (checked above); their signatures are the web app's,
  // which this file states once in `WebChatModules`.
  loadedWebChat = asTestRaw<WebChatModules>({
    canForkAssistantMessage: userActions.canForkAssistantMessage,
    canRetryAssistantMessage: userActions.canRetryAssistantMessage,
    chatUserActions: Object.keys(actionList),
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
 * a later user message withdraws them. The web predicates are called, not
 * copied.
 */
export const cardsOf = (
  web: Pick<
    WebChatModules,
    | "getAwaitedAssistantMessageId"
    | "isApprovalPart"
    | "isOpaquePersistedChatToolCallPart"
  >,
  messages: readonly UIMessage[],
): LiveCard[] => {
  const awaited = web.getAwaitedAssistantMessageId(messages);
  return messages.flatMap(({ id, parts }) =>
    id !== awaited
      ? []
      : parts.flatMap((part): LiveCard[] => {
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
const inWebRequest = async (action: () => Promise<void>) =>
  await runInRequest(action, new Request(webTestApiUrl()));

export type WebChatClient = {
  /** The approval card's Allow or Deny. */
  approve: (toolCallId: string, approved: boolean) => Promise<void>;
  /** The ask-user card's submit. */
  answer: (toolCallId: string, output: unknown) => Promise<void>;
  cards: () => LiveCard[];
  dispose: () => void;
  messages: () => UIMessage[];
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
  getActiveSkill: () => { skillId?: string; skillName: string } | undefined;
};

/** What a page load seeds the runtime with. */
type WebChatPage = {
  activeTurnId: SafeId<"chatTurn"> | null;
  messages: readonly UIMessage[];
};

/**
 * A browser tab on `threadId`: the web runtime seeded with `page`, as a page
 * load seeds it. `inFlight` reports the harness's open requests, so a step
 * returns only once the runtime and the server are both idle. Once a stopped
 * turn settles the tab rebuilds its runtime from `reload`, as the page's
 * thread query does when the runtime asks it to refetch.
 */
export const createWebChatClient = async ({
  context,
  inFlight,
  page,
  profile,
  reload,
  subscribeInFlight,
  threadId,
}: {
  /** What the composer adds to every request; none by default. */
  context?: WebChatContext | undefined;
  inFlight: () => number;
  page: WebChatPage;
  profile?: ChatHarnessProfile | undefined;
  reload: () => Promise<WebChatPage>;
  subscribeInFlight: (listener: () => void) => () => void;
  threadId: string;
}): Promise<WebChatClient> => {
  const web = await loadWebChat();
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
  /** The page's reload after a stop, a leave or a failure, until its
   *  runtime is rebuilt. */
  let reloading: Promise<void> | undefined;
  /** What the runtime shows was read from: its seed, or the last reload. */
  let shownPage = JSON.stringify(page);
  const createRuntime = (seed: WebChatPage): WebChatRuntime =>
    web.createChatRuntime({
      activeTurnId: seed.activeTurnId,
      context,
      initialMessages: [...seed.messages],
      key: { scope: "global", threadId },
      onError: (error) => {
        errors.push(error);
        notify();
      },
      onFinish: () => undefined,
      // As the page's thread query does: a read that holds nothing newer
      // than what the runtime was read from keeps the runtime, and its
      // error; any other rebuilds it from the read.
      reloadThread: () => {
        reloading = (async () => {
          const reloadedPage = await reload();
          const read = JSON.stringify(reloadedPage);
          if (read !== shownPage) {
            shownPage = read;
            releaseSubscription();
            runtime = createRuntime(reloadedPage);
            releaseSubscription = disposed
              ? () => undefined
              : runtime.subscribe(notify);
          }
          reloading = undefined;
          notify();
        })();
      },
    });
  let runtime = createRuntime(page);
  let releaseSubscription = runtime.subscribe(notify);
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
        timeoutMs: API_TEST_TIMEOUT_MS,
      },
    );

  /** Waits until no request is open and the runtime is idle. */
  const waitForIdle = async () =>
    await withTimeout(
      async (signal) => {
        let quiet = 0;
        while (!signal.aborted) {
          if (reloading !== undefined) {
            await reloading;
          }
          const { isLoading, status } = runtime.getSnapshot();
          const busy =
            inFlight() > 0 ||
            reloading !== undefined ||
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
          const snapshot = runtime.getSnapshot();
          if (
            inFlight() > 0 ||
            reloading !== undefined ||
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
        timeoutMs: API_TEST_TIMEOUT_MS,
      },
    );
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
      void action().catch((error: unknown) => {
        errors.push(error instanceof Error ? error : new Error(String(error)));
      });
      await settle();
    });

  const messages = () => runtime.getSnapshot().messages;
  const cards = () => cardsOf(web, messages());
  const requireCard = (toolCallId: string): LiveCard =>
    cards().find((card) => card.toolCallId === toolCallId) ??
    panic(`The card for ${toolCallId} is not on screen`);

  return {
    approve: async (toolCallId, approved) => {
      const card = requireCard(toolCallId);
      const approvalId =
        card.kind === "approval"
          ? card.approvalId
          : panic(`${toolCallId} is not an approval card`);
      await act(
        async () =>
          await runtime.resolveToolApproval({ approved, id: approvalId }),
      );
    },
    answer: async (toolCallId, output) => {
      const card = requireCard(toolCallId);
      if (card.kind !== "answer") {
        panic(`${toolCallId} is not an answerable card`);
      }
      await act(
        async () =>
          await runtime.addToolResult({
            output,
            tool: card.toolName,
            toolCallId,
          }),
      );
    },
    cards,
    // Closing a tab drops its page; it asks the server for nothing.
    dispose: () => {
      disposed = true;
      releaseSubscription();
      releaseInFlightSubscription();
    },
    messages,
    resend: async () => {
      // A failed turn refetches the stored page before the user retries.
      if (runtime.getSnapshot().error !== undefined) {
        releaseSubscription();
        const reloadedPage = await reload();
        shownPage = JSON.stringify(reloadedPage);
        runtime = createRuntime(reloadedPage);
        releaseSubscription = runtime.subscribe(notify);
        notify();
      }
      await act(async () => await runtime.reload());
    },
    runtimeState: () => {
      const {
        error,
        isLoading,
        messages: shown,
        status,
        stop,
      } = runtime.getSnapshot();
      return {
        error,
        // What the page shows: the runtime's own error, or, once it was
        // rebuilt from the stored thread, the failed turn its last answer
        // stores.
        hasError:
          error !== undefined ||
          web.getChatAssistantTurnError(
            shown.findLast(({ role }) => role === "assistant") ?? null,
          ) !== undefined,
        requestActive:
          isLoading || status === "submitted" || status === "streaming",
        stopStatus: stop.status,
      };
    },
    sendUserMessage: async (id, text, options) => {
      await act(
        async () =>
          await web.sendThreadChatMessage(
            runtime,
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
            runtime,
            { content, id },
            options?.sendMode === undefined
              ? undefined
              : { body: { sendMode: options.sendMode } },
          ),
      );
    },
    runClientTool: async (toolCallId, tool, output) => {
      await act(
        async () => await runtime.addToolResult({ output, tool, toolCallId }),
      );
    },
    settle,
    waitForMessages,
    startUserMessage: async (id, text, until) =>
      await inWebRequest(async () => {
        void web
          .sendThreadChatMessage(runtime, { content: text, id })
          .catch((error: unknown) => {
            errors.push(
              error instanceof Error ? error : new Error(String(error)),
            );
          });
        await waitForMessages(until);
      }),
    stop: async () =>
      await inWebRequest(async () => {
        runtime.stop();
        await settle();
      }),
    leave: async () =>
      await inWebRequest(async () => {
        runtime.leave();
        await settle();
      }),
    takeErrors: () => errors.splice(0),
  };
};

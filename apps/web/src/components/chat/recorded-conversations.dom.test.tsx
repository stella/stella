import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { INTERRUPT_BINDING_METADATA_KEY } from "@tanstack/ai/client";
import type { InterruptBinding } from "@tanstack/ai/client";
import type { QueryClient } from "@tanstack/react-query";
import { panic, Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import * as v from "valibot";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import type { ChatSendMode } from "@stll/anonymize-chat";
import { CHAT_RESPONSE_HEADER } from "@stll/api-contract/chat-response-headers";
import {
  CHAT_CLOUD_RUN_TARGET,
  CHAT_RUN_TARGET_SOURCE,
} from "@stll/api-contract/chat-run-target";
import {
  CHAT_TOOL_GRANT_SCOPES,
  externalMcpConnectorSlugOf,
} from "@stll/api-contract/chat-tool-grants";
import type { ChatWaitingCallInput } from "@stll/api-contract/chat-waiting-call-input";
import { compareCodeUnit } from "@stll/collation";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { ChatRouteHandoffMessage } from "@/features/chat/chat-runtime";
import type { ChatToolGrantsResponse } from "@/features/chat/chat-tool-grants";
import { browserStorage } from "@/lib/account/browser-storage";

const flushMicrotasks = async (turns = 4) => {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
};

const localArea = () =>
  browserStorage("local") ?? panic("Test requires local browser storage");
const sessionArea = () =>
  browserStorage("session") ?? panic("Test requires session browser storage");

// A DOM for this file only: the rendered chat is clicked and its effects run,
// which a static render cannot do. Everything that touches the DOM is loaded
// after it exists.
GlobalRegistrator.register({ url: "http://localhost:3000/chat" });

// The network, for this file: every request goes to the recorded server of
// the conversation on screen. Installed before the app loads, so a client
// that keeps a reference to `fetch` keeps this one.
const originalFetch = globalThis.fetch;
let routeRequest:
  | ((input: string | URL | Request, init?: RequestInit) => Promise<Response>)
  | undefined;
globalThis.fetch = Object.assign(
  async (input: string | URL | Request, init?: RequestInit) => {
    if (routeRequest === undefined) {
      // Between conversations (the app's session check at load) nothing
      // answers.
      return Response.json({ message: "No server" }, { status: 503 });
    }
    return await routeRequest(input, init);
  },
  { preconnect: () => undefined },
);

const testing = await import("@testing-library/react");
const { isApprovalToolName } = await import("@/components/chat/chat-ui-tools");
const { CHAT_USER_ACTIONS } =
  await import("@/components/chat/chat-user-actions");
const {
  CHAT_THREAD_DOM_USER_ID,
  isThreadPageSuspended,
  openChatThreadDomPage,
} = await import("@/components/chat/chat-thread-dom-page");
const { standingToolGrantsOptions } =
  await import("@/features/chat/chat-tool-grants");
const { __resetChatRequestStateForTests } =
  await import("@/features/chat/chat-runtime-registry");
const { toSafeId } = await import("@/lib/safe-id");
const { default: messages } = await import("@/i18n/langs/en.json");

const actEnvironment: unknown = Reflect.get(
  globalThis,
  "IS_REACT_ACT_ENVIRONMENT",
);
beforeAll(() => {
  // A recorded response streams in on its own schedule, as the network
  // delivers it, not inside a test's `act()`; the page is read once it has
  // settled.
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", false);
});

afterAll(async () => {
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", actEnvironment);
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

// Conversations the real send pipeline served, replayed through the chat a
// user sees: the thread page's own wiring (`chatThreadOptions`,
// `useChatThreadRuntime`, `useChatSession`, `ChatThreadMessages` and its
// approval, ask-user and draft cards), fed by the recorded SSE through a fake
// server. Nothing under test is mocked: the fake stands where the network is.
// The recordings come from `apps/api/src/handlers/chat/
// recorded-conversations*.integration.test.ts`, which fail when they drift
// from the server.

// --- Recordings ------------------------------------------------------------

type RecordedPage = {
  activeTurnId: string | null;
  lastActivityAt: string | null;
  messages: unknown[];
  olderCursor: string | null;
};
type RecordedExchange = {
  ended: "complete" | "connection-lost" | "disconnected" | "stopped";
  page: RecordedPage;
  request: Record<string, unknown>;
  response: { body: string; status: number; turnId: string | null };
  /** What the API answered for the input of each call that waits then. */
  waitingInputs?: Record<string, ChatWaitingCallInput>;
};
type RecordedAction =
  | { messageId: string; text: string; type: "send" }
  | {
      decision: "allow-in-conversation" | "allow-once" | "deny";
      toolCallId: string;
      type: "approve";
    }
  | { toolCallId: string; type: "auto-approve" }
  | { answer: string; toolCallId: string; type: "answer" }
  | { picked: string; reply: string; toolCallId: string; type: "reply" }
  | { tool: string; toolCallId: string; type: "client-tool" }
  | { type: "stop" }
  | { type: "drop-connection" }
  | { type: "reload" }
  | { type: "retry" }
  | { messageId: string; text: string; type: "continue" };
type RecordedConversation = {
  initialPage: RecordedPage;
  /** What the API answers for the calls that wait on `initialPage`. */
  initialWaitingInputs?: RecordedExchange["waitingInputs"];
  scenario: string;
  sendMode?: ChatSendMode;
  steps: { action: RecordedAction; exchanges: RecordedExchange[] }[];
  threadId: string;
};

const FIXTURE_DIR = path.join(
  import.meta.dir,
  "__fixtures__/recorded-conversations",
);
const RECORDING_EXTENSION = ".gen.json";

const readRecording = (scenario: string): RecordedConversation => {
  const parsed: unknown = JSON.parse(
    readFileSync(
      path.join(FIXTURE_DIR, `${scenario}${RECORDING_EXTENSION}`),
      "utf-8",
    ),
  );
  // SAFETY: the recorder writes exactly this shape (its
  // `RecordedConversation`); the step kinds and endings it may use are
  // checked below, so a recorder that adds one fails here, not silently.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see the SAFETY note above.
  const recording = parsed as RecordedConversation;
  for (const { action, exchanges } of recording.steps) {
    expect(STEP_KINDS, scenario).toContain(action.type);
    for (const { ended } of exchanges) {
      expect(EXCHANGE_ENDINGS, scenario).toContain(ended);
    }
  }
  return recording;
};

/** Every step kind and response ending this replay performs. */
const STEP_KINDS: readonly RecordedAction["type"][] = [
  "answer",
  "reply",
  "approve",
  "auto-approve",
  "client-tool",
  "continue",
  "drop-connection",
  "reload",
  "retry",
  "send",
  "stop",
];
const EXCHANGE_ENDINGS: readonly RecordedExchange["ended"][] = [
  "complete",
  "connection-lost",
  "disconnected",
  "stopped",
];

/**
 * A response that stays open after what the page read: cut off, or ended by
 * the server once the page's Stop reached it.
 */
const staysOpen = (ended: RecordedExchange["ended"]): boolean =>
  ended === "disconnected" || ended === "stopped";

// --- The fake server -------------------------------------------------------

const isJsonObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const ORGANIZATION_ID = "00000000-0000-7000-8000-00000000ffff";
const API_ORIGIN = "http://localhost:3001";
const isSuspended = isThreadPageSuspended;

type Posted = { body: Record<string, unknown>; exchange: RecordedExchange };

/**
 * Answers the page's chat requests with the recorded responses, in order, and
 * serves the message page as it stood after the latest answered request. A
 * response recorded as cut off streams what the page read before the cut and
 * then stays open until the page stops it or `dropConnection` drops it.
 */
const createRecordedServer = (
  recording: RecordedConversation,
  initialGrants: StoredToolGrant[],
) => {
  const exchanges = recording.steps.flatMap((step) => step.exchanges);
  /** The approvals the API holds for this conversation. */
  const grants = [...initialGrants];
  const grantWrites: unknown[] = [];
  const posted: Posted[] = [];
  const unexpected: string[] = [];
  let page = recording.initialPage;
  let revision = 0;
  let drop: (() => void) | undefined;
  let cancel: { close: () => void; turnId: string | null } | undefined;
  /** Responses the page is still reading. */
  let streaming = 0;
  /** A cut-off response has delivered all it will. */
  let stalled = false;

  const threadPage = () =>
    Response.json({
      ...page,
      attachedFiles: { fileCount: 0, files: [] },
      context: null,
      contextMatterIds: [],
      forkProvenance: { type: "none" },
      model: null,
      reasoningEffort: null,
      // Every settled request writes the thread, which moves its revision.
      threadRevision: `revision-${String(revision)}`,
      activeSkill: null,
      access: { type: "owner", sharing: "private" },
      threadExists: page.messages.length > 0,
      usedAnonymization: false,
      runTarget: CHAT_CLOUD_RUN_TARGET,
      runTargetSource: CHAT_RUN_TARGET_SOURCE.chat,
      webSearchAvailable: false,
      webSearchEnabled: false,
    });

  const settle = (exchange: RecordedExchange) => {
    page = exchange.page;
    revision += 1;
  };

  const answerChat = (
    body: Record<string, unknown>,
    signal: AbortSignal | null | undefined,
  ): Response => {
    const exchange = exchanges[posted.length];
    if (exchange === undefined) {
      // A request the recorded page never sent. It is left unanswered, so
      // the finding is this request rather than what the page makes of an
      // error answer.
      unexpected.push(`POST /chat #${String(posted.length + 1)}`);
      return new Response(new ReadableStream<Uint8Array>(), {
        headers: { "content-type": "text/event-stream" },
      });
    }
    posted.push({ body, exchange });
    if (exchange.ended === "connection-lost") {
      // The process serving it died: the request fails with no response.
      settle(exchange);
      throw new TypeError("Failed to fetch");
    }
    if (exchange.response.status !== 200) {
      settle(exchange);
      // A refusal that names a turn (a replayed command) names it here.
      const refusedTurnId = exchange.response.turnId;
      return new Response(exchange.response.body, {
        headers: {
          "content-type": "application/json",
          ...(refusedTurnId === null
            ? {}
            : { [CHAT_RESPONSE_HEADER.turnId]: refusedTurnId }),
        },
        status: exchange.response.status,
      });
    }
    // The server answers under the run id it was asked for.
    const recordedRunId = exchange.request["runId"];
    const runId = body["runId"];
    const sse =
      typeof recordedRunId === "string" && typeof runId === "string"
        ? exchange.response.body.replaceAll(recordedRunId, () => runId)
        : exchange.response.body;
    const events = sse.split(/(?<=\n\n)/u).filter((event) => event !== "");
    const encoder = new TextEncoder();
    const servedTurnId = exchange.response.turnId;
    let index = 0;
    let open = true;
    streaming += 1;
    const close = () => {
      open = false;
      streaming -= 1;
      stalled = false;
    };
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        const cut = (error: Error) => {
          if (!open) {
            return;
          }
          close();
          settle(exchange);
          controller.error(error);
        };
        signal?.addEventListener(
          "abort",
          () => {
            cut(new DOMException("The page aborted", "AbortError"));
          },
          { once: true },
        );
        drop = () => {
          cut(new TypeError("The connection dropped"));
        };
        cancel = {
          turnId: servedTurnId,
          close: () => {
            if (!open) {
              return;
            }
            close();
            settle(exchange);
            controller.close();
          },
        };
      },
      pull: async (controller) => {
        // One event per read, a task apart, as a network delivers them.
        await flushMicrotasks();
        if (!open) {
          return;
        }
        const event = events[index];
        index += 1;
        const last = index === events.length;
        if (event !== undefined) {
          if (last && exchange.ended === "complete") {
            // The server has stored the turn by the time its last event is
            // written, so a page load it triggers reads the settled thread.
            settle(exchange);
          }
          controller.enqueue(encoder.encode(event));
          stalled = last && staysOpen(exchange.ended);
          return;
        }
        if (exchange.ended === "complete") {
          close();
          controller.close();
          return;
        }
        // A cut-off response stays open: nothing more arrives.
        stalled = true;
        await new Promise<void>(() => {
          // Never settles: the page ends this response, not the server.
        });
      },
    });
    return new Response(stream, {
      headers: {
        "content-type": "text/event-stream",
        ...(servedTurnId === null
          ? {}
          : { [CHAT_RESPONSE_HEADER.turnId]: servedTurnId }),
      },
    });
  };

  /** The server keeps a call's input before its card reaches the page, so
   *  the latest request's answers hold from its first event on. */
  const waitingInputs = () =>
    (
      posted.at(-1)?.exchange ?? {
        waitingInputs: recording.initialWaitingInputs,
      }
    ).waitingInputs ?? {};
  const answerWaitingCall = (url: URL, method: string): Response | null => {
    const call =
      /^\/v1\/chat\/threads\/(?<threadId>[^/]+)\/waiting-calls\/(?<toolCallId>[^/]+)\/input$/u.exec(
        url.pathname,
      )?.groups;
    if (
      url.origin !== API_ORIGIN ||
      method !== "GET" ||
      call?.["threadId"] !== recording.threadId
    ) {
      return null;
    }
    const answer = waitingInputs()[call["toolCallId"] ?? ""];
    return answer === undefined ? null : Response.json(answer);
  };

  const fetch = async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    await Promise.resolve();
    const request = input instanceof Request ? input : undefined;
    const url = new URL(input instanceof Request ? input.url : input);
    const method = init?.method ?? request?.method ?? "GET";
    if (url.origin === API_ORIGIN && url.pathname === "/v1/chat") {
      const text =
        typeof init?.body === "string" ? init.body : await request?.text();
      const body: unknown = JSON.parse(text ?? "null");
      if (!isJsonObject(body)) {
        unexpected.push("POST /chat without a JSON body");
        return Response.json({}, { status: 400 });
      }
      return answerChat(body, init?.signal);
    }
    if (
      url.origin === API_ORIGIN &&
      method === "GET" &&
      url.pathname === `/v1/chat/threads/${recording.threadId}/messages`
    ) {
      return threadPage();
    }
    // The recorder queues nothing: the chat's queue is empty.
    if (
      url.origin === API_ORIGIN &&
      method === "GET" &&
      url.pathname === `/v1/chat/threads/${recording.threadId}/queue`
    ) {
      return Response.json({ hold: null, items: [] });
    }
    const waitingCall = answerWaitingCall(url, method);
    if (waitingCall !== null) {
      return waitingCall;
    }
    if (
      url.origin === API_ORIGIN &&
      url.pathname === "/v1/chat/tool-grants/coverage"
    ) {
      const toolName = url.searchParams.get("toolName") ?? "";
      const connector = externalMcpConnectorSlugOf(toolName);
      return Response.json({
        covered: grants.some((grant) =>
          connector === null
            ? grant.toolName === toolName
            : grant.mcpConnectorToolNamespace === connector,
        ),
      });
    }
    if (url.origin === API_ORIGIN && url.pathname === "/v1/chat/tool-grants") {
      if (method === "GET") {
        return Response.json({ grants });
      }
      const text =
        typeof init?.body === "string" ? init.body : await request?.text();
      const body: unknown = JSON.parse(text ?? "null");
      grantWrites.push(body);
      const parsed = v.safeParse(
        v.strictObject({
          scope: v.picklist(CHAT_TOOL_GRANT_SCOPES),
          threadId: v.literal(recording.threadId),
          toolName: v.string(),
        }),
        body,
      );
      if (method !== "POST" || !parsed.success) {
        unexpected.push("Invalid chat tool grant");
        return Response.json({}, { status: 400 });
      }
      const grant = storedToolGrant(parsed.output);
      grants.push(grant);
      return Response.json({
        created: true,
        mcpConnectorId: grant.mcpConnectorId,
        scope: grant.scope,
        toolName: grant.toolName,
      });
    }
    const turnRoute =
      /^\/v1\/chat\/threads\/(?<threadId>[^/]+)\/turns\/(?<turnId>[^/]+)\/(?<action>resume|join|cancel)$/u.exec(
        url.pathname,
      )?.groups;
    if (
      url.origin === API_ORIGIN &&
      turnRoute?.["threadId"] === recording.threadId &&
      exchanges
        .slice(0, posted.length)
        .some(({ response }) => response.turnId === turnRoute["turnId"])
    ) {
      if (method === "POST" && turnRoute["action"] === "cancel") {
        if (cancel !== undefined && cancel.turnId === turnRoute["turnId"]) {
          cancel.close();
        }
        return Response.json({ turn: { status: "cancelled" } });
      }
      if (
        method === "GET" &&
        (turnRoute["action"] === "resume" || turnRoute["action"] === "join")
      ) {
        const latest = page.messages.at(-1);
        const metadata = isJsonObject(latest) ? latest["metadata"] : undefined;
        const resumeSnapshot = isJsonObject(metadata)
          ? metadata["resumeSnapshot"]
          : undefined;
        return Response.json({
          type: "transcript",
          turnId: turnRoute["turnId"],
          ...(resumeSnapshot === undefined ? {} : { resumeSnapshot }),
        });
      }
    }
    unexpected.push(`${method} ${url.pathname}`);
    return Response.json({ message: "Not recorded" }, { status: 404 });
  };

  return {
    /**
     * Ids the page minted for a message the recording sent under another id
     * (a paused turn's Continue), mapped to the recorded id.
     */
    idAliases: new Map<string, string>(),
    /** The approvals the API holds now; a page opens with them loaded. */
    grants,
    grantWrites,
    dropConnection: () => {
      (drop ?? expect.unreachable("No response is streaming"))();
    },
    fetch,
    posted,
    /** The thread's page as the server would serve it now. */
    page: () => page,
    /** Whether a cut-off response has delivered all it will. */
    stalled: () => stalled,
    /** Responses the page is still reading. */
    streaming: () => streaming,
    unexpected,
    waitingInputs,
  };
};

// --- The page ------------------------------------------------------------

/** A tab on the recorded thread, loaded the way the page loads it. */
/** The grants of the conversation on screen, as the API holds them. */
let openGrants: StoredToolGrant[] = [];

const openPage = async (
  recording: RecordedConversation,
  {
    organizationId = ORGANIZATION_ID,
    routeHandoff,
    seedQueries,
  }: {
    organizationId?: string;
    routeHandoff?: ChatRouteHandoffMessage;
    seedQueries?: (queryClient: QueryClient) => void;
  } = {},
) =>
  await openChatThreadDomPage({
    getSendMode: () => recording.sendMode ?? CHAT_SEND_MODE.rawOverride,
    organizationId,
    routeHandoff,
    seedQueries,
    threadId: recording.threadId,
    toolGrants: [...openGrants],
  });

afterEach(() => {
  testing.cleanup();
  routeRequest = undefined;
  __resetChatRequestStateForTests();
  sessionArea().clear();
  localArea().clear();
});

const { act, fireEvent, waitFor, within } = testing;

/** Lets the page finish what the last event started: renders, effects and
 *  the page load a finished turn triggers. */
const flush = async () => {
  for (let round = 0; round < 5; round += 1) {
    await act(async () => {
      await flushMicrotasks();
    });
  }
};

// --- What the user sees ------------------------------------------------------

/** The chat as the user sees it: which cards ask for an answer, which calls
 *  show as approved or denied, how many folded step lists the turns show, and
 *  whether anything still looks busy. */
type ScreenState = {
  actionable: string[];
  approved: string[];
  busy: boolean;
  denied: string[];
  stepLists: number;
};

const ALLOW_ONCE = messages.chat.approval.allowOnce;
const ALLOW_IN_CONVERSATION = messages.chat.approval.allowInConversation;
const DENY = messages.chat.approval.deny;
const ALLOWED = messages.chat.approval.allowed;
const DENIED = messages.chat.approval.denied;
const SUBMIT_ANSWERS = messages.chat.askUser.submit;
const ANSWER_PLACEHOLDER = messages.chat.askUser.placeholder;
const CONTINUE_PAUSED_TURN = messages.chat.turnPaused.continue;
const ASK_USER_TITLE = messages.chat.tool["ask-user"];
const BUSY_TEXTS = [messages.chat.thinking, messages.chat.analyzingSources];
/** The approval tool the recordings call; its one input is the call's id. */
const CALL_ID_PATTERN = /^call-\d+$/u;
/**
 * Every card frame on screen. A card is the bordered box a tool call renders
 * in (`ToolApprovalCard`, `AskUserCard`), found by the text a user reads in
 * it: an approval card lists its request (the recorded calls send their own
 * id), an ask-user card carries its title.
 */
const cardFrames = (container: HTMLElement) =>
  [...container.querySelectorAll<HTMLElement>("div.rounded-lg.border")].filter(
    (frame) =>
      (frame.parentElement?.closest("div.rounded-lg.border") ?? null) === null,
  );

const approvalCallId = (frame: HTMLElement): string | null =>
  [...frame.querySelectorAll("dd")]
    .map((cell) => cell.textContent.trim())
    .find((text) => CALL_ID_PATTERN.test(text)) ?? null;

const hasButton = (frame: HTMLElement, name: string) =>
  within(frame).queryByRole("button", { name }) !== null;

const readScreen = (container: HTMLElement): ScreenState => {
  const state: ScreenState = {
    actionable: [],
    approved: [],
    busy:
      container.querySelector('[aria-busy="true"], [data-slot="skeleton"]') !==
        null || BUSY_TEXTS.some((text) => container.textContent.includes(text)),
    denied: [],
    // Counted by structure: the summary's text names what the run did and
    // changes with the copy.
    stepLists: container.querySelectorAll('[data-slot="chat-step-list"]')
      .length,
  };
  let askUserIndex = 0;
  for (const frame of cardFrames(container)) {
    const callId = approvalCallId(frame);
    if (callId !== null) {
      if (hasButton(frame, ALLOW_ONCE) && hasButton(frame, DENY)) {
        state.actionable.push(callId);
      }
      // The card's status mark, by the name it announces.
      if (within(frame).queryByRole("img", { name: ALLOWED }) !== null) {
        state.approved.push(callId);
      }
      if (within(frame).queryByRole("img", { name: DENIED }) !== null) {
        state.denied.push(callId);
      }
      continue;
    }
    if (frame.textContent.includes(ASK_USER_TITLE)) {
      askUserIndex += 1;
      if (hasButton(frame, SUBMIT_ANSWERS)) {
        state.actionable.push(`ask-user-${String(askUserIndex)}`);
      }
    }
  }
  return state;
};

/** A stored tool call, as the message page serves it. */
type PageToolCall = {
  approval?: { approved?: boolean; id: string } | undefined;
  id: string;
  input?: unknown;
  name: string;
  output?: unknown;
  state: string;
};

const isPageToolCall = (part: unknown): part is PageToolCall =>
  typeof part === "object" &&
  part !== null &&
  Reflect.get(part, "type") === "tool-call" &&
  typeof Reflect.get(part, "id") === "string";

/** Tools whose calls render as their own card rather than as a step. */
const CARD_TOOL_NAMES = new Set(["ask-user", "create-document"]);

/**
 * How a stored part reads in a turn: a step the turn folds into its step list
 * (a thought, or a call of a tool that asks nothing), a transport companion
 * the user never sees (a call's result), or content that ends a step list.
 */
const partRole = (part: unknown): "content" | "step" | "unseen" => {
  if (!isJsonObject(part)) {
    return "content";
  }
  if (part["type"] === "tool-result") {
    return "unseen";
  }
  if (part["type"] === "thinking") {
    const content = part["content"];
    return typeof content === "string" && content.trim() !== ""
      ? "step"
      : "unseen";
  }
  if (isPageToolCall(part)) {
    return part.approval === undefined && !CARD_TOOL_NAMES.has(part.name)
      ? "step"
      : "content";
  }
  return "content";
};

const partsOf = (message: unknown): unknown[] => {
  const parts: unknown =
    typeof message === "object" && message !== null
      ? Reflect.get(message, "parts")
      : undefined;
  return Array.isArray(parts) ? parts : [];
};

/** A turn's step lists: its runs of steps, however many results sit between
 *  them. */
const countStepLists = (parts: readonly unknown[]): number => {
  let lists = 0;
  let inList = false;
  for (const part of parts) {
    const role = partRole(part);
    if (role === "step" && !inList) {
      lists += 1;
    }
    if (role !== "unseen") {
      inList = role === "step";
    }
  }
  return lists;
};

/**
 * What the server's stored thread says the user must see once the page is
 * idle: every open approval and question as a card to answer, every denied
 * call denied, every approved call that ran approved, each run of a turn's
 * steps in one list, and nothing busy. Read from the stored page alone, never
 * from what the web app made of it.
 */
const expectedScreen = (page: RecordedPage): ScreenState => {
  const state: ScreenState = {
    actionable: [],
    approved: [],
    busy: false,
    denied: [],
    stepLists: page.messages.reduce(
      (total: number, message) => total + countStepLists(partsOf(message)),
      0,
    ),
  };
  let askUserIndex = 0;
  for (const message of page.messages) {
    for (const part of partsOf(message)) {
      if (!isPageToolCall(part)) {
        continue;
      }
      if (part.name === "ask-user") {
        askUserIndex += 1;
        // A question waits only while its input is complete and unanswered;
        // a replaced turn stores it as an error.
        if (part.state === "input-complete" && part.output === undefined) {
          state.actionable.push(`ask-user-${String(askUserIndex)}`);
        }
        continue;
      }
      if (part.approval === undefined) {
        continue;
      }
      if (part.state === "approval-requested") {
        state.actionable.push(part.id);
      } else if (part.approval.approved === false) {
        state.denied.push(part.id);
      } else if (part.approval.approved === true && part.state === "complete") {
        state.approved.push(part.id);
      }
    }
  }
  return state;
};

// --- Requests ------------------------------------------------------------------

const CLIENT_ID_PATTERN = /(?:run|msg)-(?:recorded-\d+|\d{13}-[0-9a-z]{6})/gu;
const INSTANT_PATTERN = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/gu;

const sortKeys = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value.map(sortKeys);
  }
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value)
        .toSorted(([left], [right]) => (left < right ? -1 : 1))
        .map(([key, entry]) => [key, sortKeys(entry)]),
    );
  }
  return value;
};

/**
 * A conversation's request bodies with the values a page mints for itself
 * made comparable: its run and message ids keep their identity across the
 * whole conversation (named by first appearance), instants are dropped, and
 * object keys are sorted. Every other value, the thread's and messages' ids
 * included, must be equal.
 */
/** `text` with each page-minted id replaced by the recorded one. */
const withAliases = (text: string, idAliases: ReadonlyMap<string, string>) => {
  let aliased = text;
  for (const [minted, recorded] of idAliases) {
    aliased = aliased.replaceAll(minted, () => recorded);
  }
  return aliased;
};

/** The id of the Continue message a posted body sends, if it sends one. */
const continuedMessageId = (body: unknown): string | undefined => {
  const sent: unknown =
    typeof body === "object" && body !== null
      ? Reflect.get(body, "messages")
      : undefined;
  if (!Array.isArray(sent)) {
    return undefined;
  }
  const message: unknown = sent.at(-1);
  if (typeof message !== "object" || message === null) {
    return undefined;
  }
  const id: unknown = Reflect.get(message, "id");
  return Reflect.get(message, "content") === CONTINUE_PAUSED_TURN &&
    typeof id === "string"
    ? id
    : undefined;
};

const comparableRequests = (
  bodies: readonly unknown[],
  idAliases: ReadonlyMap<string, string> = new Map(),
): unknown[] => {
  const names = new Map<string, string>();
  const rename = (match: string) => {
    const known = names.get(match);
    if (known !== undefined) {
      return known;
    }
    const next = `${match.slice(0, 3)}-${String(names.size + 1)}`;
    names.set(match, next);
    return next;
  };
  // Whether the page has seen the chat stored is the tab's own knowledge, not
  // part of the conversation: `chat-thread-presence` tests own it.
  return bodies.map((body): unknown =>
    JSON.parse(
      withAliases(
        JSON.stringify(sortKeys(body), (field, value: unknown) =>
          field === "expectedThread" ? undefined : value,
        ),
        idAliases,
      )
        .replaceAll(CLIENT_ID_PATTERN, rename)
        .replaceAll(INSTANT_PATTERN, "<instant>"),
    ),
  );
};

// --- Replaying a recording -----------------------------------------------------

const RELOAD_ORGANIZATION_ID = "00000000-0000-7000-8000-00000000fffd";
/** A stored grant as the API lists it. */
type StoredToolGrant = ChatToolGrantsResponse["grants"][number];

const EXTERNAL_CONNECTOR_ID = "00000000-0000-7000-8000-00000000c0de";
let storedToolGrantCount = 0;

/** What the API stores for a grant on `toolName`: a connector tool is
 *  covered through its connector, any other tool by name. */
const storedToolGrant = ({
  threadId,
  toolName,
  scope,
}: {
  threadId: string;
  toolName: string;
  scope: StoredToolGrant["scope"];
}): StoredToolGrant => {
  const connector = externalMcpConnectorSlugOf(toolName);
  const stored = {
    id: toSafeId<"chatToolGrant">(
      `00000000-0000-7000-8000-${String((storedToolGrantCount += 1)).padStart(12, "0")}`,
    ),
    scope,
    chatThreadId:
      scope === "conversation" ? toSafeId<"chatThread">(threadId) : null,
    offByOrganization: false,
  };
  return connector === null
    ? {
        ...stored,
        toolName,
        mcpConnectorId: null,
        mcpConnectorToolNamespace: null,
        mcpConnectorName: null,
        mcpConnectorCovers: null,
      }
    : {
        ...stored,
        toolName: null,
        mcpConnectorId: toSafeId<"mcpConnector">(EXTERNAL_CONNECTOR_ID),
        mcpConnectorToolNamespace: connector,
        mcpConnectorName: connector,
        mcpConnectorCovers: "everything",
      };
};

type SettledScreenOptions = {
  check?: string;
  container: HTMLElement;
  expected: Partial<ScreenState>;
};

/**
 * The screen once the page has settled. The page handles the end of an answer
 * after the server has sent it, so a quiet server does not mean a settled
 * page. This waits for what the page must show, lets the page finish, and
 * reads again: a page that never gets there fails here, one that moves on
 * fails the caller's own comparison.
 */
const readSettledScreen = async ({
  check,
  container,
  expected,
}: SettledScreenOptions): Promise<ScreenState> => {
  await waitFor(() => {
    expect(readScreen(container), check).toMatchObject(expected);
  });
  await flush();
  return readScreen(container);
};

type ReadReloadOptions = {
  check: string;
  expected: ScreenState;
  recording: RecordedConversation;
};

/** Opens a second tab on the thread as it is stored now and reads it. */
const readReload = async ({
  check,
  expected,
  recording,
}: ReadReloadOptions): Promise<ScreenState> => {
  const reload = await openPage(recording, {
    organizationId: RELOAD_ORGANIZATION_ID,
  });
  const { container } = reload.view;
  const state = await readSettledScreen({ check, container, expected });
  reload.view.unmount();
  return state;
};

/** The approval card showing `toolCallId`, with its buttons. */
const approvalCard = (container: HTMLElement, toolCallId: string) =>
  cardFrames(container).find((frame) => approvalCallId(frame) === toolCallId) ??
  expect.unreachable(`No approval card shows ${toolCallId}`);

/** Steps the page completes on its own, with no user action. */
const isAutomatic = (action: RecordedAction) =>
  action.type === "auto-approve" || action.type === "client-tool";

const storedToolCalls = (recording: RecordedConversation) =>
  recording.steps
    .flatMap(({ exchanges }) => exchanges)
    .flatMap(({ page }) => page.messages)
    .flatMap((message) => {
      const parts: unknown =
        typeof message === "object" && message !== null
          ? Reflect.get(message, "parts")
          : undefined;
      return Array.isArray(parts) ? parts.filter(isPageToolCall) : [];
    });

/** Derive both the opening grants and the expected writes from the recorded user decisions. */
const grantPlan = (recording: RecordedConversation) => {
  const calls = storedToolCalls(recording);
  const toolOf = (toolCallId: string) =>
    (
      calls.find(({ id }) => id === toolCallId) ??
      expect.unreachable(`No stored call ${toolCallId}`)
    ).name;
  const writes = recording.steps.flatMap(({ action }) =>
    action.type === "approve" && action.decision === "allow-in-conversation"
      ? [
          {
            scope: "conversation",
            threadId: recording.threadId,
            toolName: toolOf(action.toolCallId),
          },
        ]
      : [],
  );
  const allowedOnScreen = new Set(writes.map(({ toolName }) => toolName));
  const granted = new Set(
    recording.steps.flatMap(({ action }) =>
      action.type === "auto-approve" &&
      !allowedOnScreen.has(toolOf(action.toolCallId))
        ? [toolOf(action.toolCallId)]
        : [],
    ),
  );
  const initial = [...granted].map((name) =>
    isApprovalToolName(name)
      ? storedToolGrant({
          threadId: recording.threadId,
          toolName: name,
          scope: "conversation",
        })
      : expect.unreachable(`${name} is not an approval tool`),
  );
  return { initial, writes };
};

/** The requests a posted body answers: the interrupt ids it resumes. */
const resumedInterrupts = (body: Record<string, unknown>): string[] => {
  const resume = body["resume"];
  return Array.isArray(resume)
    ? resume.flatMap((item: unknown) => {
        const id: unknown =
          typeof item === "object" && item !== null
            ? Reflect.get(item, "interruptId")
            : undefined;
        return typeof id === "string" ? [id] : [];
      })
    : [];
};

/** A message that answers a card is never stored under an id of its own. */
const REPLY_MESSAGE_ID = "00000000-0000-7000-8000-00000000abcd";

const performAction = async ({
  action,
  container,
  live,
  server,
  pendingActions,
}: {
  action: RecordedAction;
  container: HTMLElement;
  live: Awaited<ReturnType<typeof openPage>>;
  server: ReturnType<typeof createRecordedServer>;
  pendingActions: Promise<Result<void, unknown>>[];
}) => {
  switch (action.type) {
    case "send": {
      // A recorded send never goes over a turn that waits on the member: the
      // server refuses that, and the page queues it instead.
      expect(live.session().turnAwaitsMember).toBe(false);
      // What the composer hands the session on submit.
      await act(async () => {
        pendingActions.push(
          Result.tryPromise({
            try: async () => {
              await live.session().sendMessage(
                {
                  content: action.text,
                  id: toSafeId<"chatMessage">(action.messageId),
                },
                live.session().sendDestinationOf("send"),
              );
            },
            catch: (cause: unknown) => cause,
          }),
        );
        await flushMicrotasks();
      });
      return;
    }
    case "approve": {
      const name = {
        "allow-in-conversation": ALLOW_IN_CONVERSATION,
        "allow-once": ALLOW_ONCE,
        deny: DENY,
      }[action.decision];
      fireEvent.click(
        within(approvalCard(container, action.toolCallId)).getByRole("button", {
          name,
        }),
      );
      return;
    }
    case "answer": {
      fireEvent.change(
        within(container).getByPlaceholderText(ANSWER_PLACEHOLDER),
        { target: { value: action.answer } },
      );
      fireEvent.click(
        within(container).getByRole("button", { name: SUBMIT_ANSWERS }),
      );
      return;
    }
    case "reply": {
      // An option picked on the card, then a message from the composer.
      fireEvent.click(
        within(container).getByRole("button", { name: action.picked }),
      );
      await act(async () => {
        pendingActions.push(
          Result.tryPromise({
            try: async () => {
              expect(live.session().messageAnswers?.type).toBe("ask-user");
              expect(
                await live.session().sendMessage(
                  {
                    content: `<p>${action.reply}</p>`,
                    id: toSafeId<"chatMessage">(REPLY_MESSAGE_ID),
                  },
                  live.session().sendDestinationOf("send"),
                ),
              ).toEqual({ kind: "sent" });
            },
            catch: (cause: unknown) => cause,
          }),
        );
        await flushMicrotasks();
      });
      return;
    }
    case "continue": {
      // The paused answer's Continue, which sends the recorded message under
      // an id the page mints itself.
      const before = server.posted.length;
      fireEvent.click(
        within(container).getByRole("button", { name: CONTINUE_PAUSED_TURN }),
      );
      await waitFor(() => {
        expect(server.posted.length).toBeGreaterThan(before);
      });
      const minted = continuedMessageId(server.posted.at(before)?.body);
      if (minted !== undefined) {
        server.idAliases.set(minted, action.messageId);
      }
      return;
    }
    case "retry": {
      // The latest answer's Retry.
      await act(async () => {
        pendingActions.push(
          Result.tryPromise({
            try: async () => await live.session().resendLatestMessage(),
            catch: (cause: unknown) => cause,
          }),
        );
        await flushMicrotasks();
      });
      return;
    }
    case "stop": {
      // The composer's Stop.
      act(() => {
        live.session().stop();
      });
      return;
    }
    case "drop-connection": {
      act(() => {
        server.dropConnection();
      });
      return;
    }
    case "auto-approve":
    case "client-tool":
    case "reload": {
      // The page acts on its own, or the replay reloads it (see `replay`).
      return;
    }
    default: {
      action satisfies never;
      expect.unreachable("A recorded step this replay cannot perform");
    }
  }
};

/**
 * The checks this file runs, by the ids the chat mutation matrix
 * (`apps/api/scripts/chat-mutation-matrix.json`) names: a failure message
 * carries its check's id, so the matrix can tell a check that caught a
 * mutation from a test that broke for another reason.
 */
const RENDER_ORACLE = {
  /** The page shows what the stored thread says: open cards, marks, step
   *  lists, and nothing busy once idle. */
  cardsMatchStored: "chat.render.cards-match-stored",
  /** A second tab loading the thread shows what the live page shows. */
  reloadMatchesLive: "chat.render.reload-matches-live",
  /** The page posts exactly the recorded requests, and only those. */
  requestsMatchRecorded: "chat.render.requests-match-recorded",
  /** A conversation grant answers each matching approval exactly once. */
  grantAnswersOnce: "chat.render.grant-answers-once",
} as const;

const finding = (
  oracle: (typeof RENDER_ORACLE)[keyof typeof RENDER_ORACLE],
  where: string,
) => JSON.stringify({ oracle, where });

/** Every text in a call's arguments. */
const textsOf = (value: unknown): string[] => {
  if (typeof value === "string") {
    return [value];
  }
  return typeof value === "object" && value !== null
    ? Object.values(value).flatMap(textsOf)
    : [];
};

/** Each waiting card shows what its call will send: the arguments the server
 *  keeps for it, or else the conversation's own. */
const expectWaitingInputs = ({
  check,
  container,
  server,
}: {
  check: string;
  container: HTMLElement;
  server: ReturnType<typeof createRecordedServer>;
}) => {
  const stored = server.page().messages.flatMap(partsOf).filter(isPageToolCall);
  for (const [toolCallId, waiting] of Object.entries(server.waitingInputs())) {
    const input =
      waiting.type === "kept"
        ? waiting.input
        : stored.find(({ id }) => id === toolCallId)?.input;
    const card = approvalCard(container, toolCallId).textContent;
    expect(
      textsOf(input).filter((text) => !card.includes(text)),
      check,
    ).toEqual([]);
  }
};

/** Where a conversation's first message is typed. */
const FIRST_SEND = {
  /** On the thread page, which then sends it. */
  threadPage: "thread-page",
  /** On the new-chat route, which starts its stream and hands the running
   *  runtime to the thread page. */
  routeHandoff: "route-handoff",
} as const;
type FirstSend = (typeof FIRST_SEND)[keyof typeof FIRST_SEND];

/** The new-chat route's first message: the recording's opening send. */
const routeHandoffMessage = (
  recording: RecordedConversation,
): ChatRouteHandoffMessage => {
  const first = recording.steps.at(0)?.action;
  if (first?.type !== "send") {
    return expect.unreachable(
      `${recording.scenario} does not open with a message`,
    );
  }
  return {
    content: first.text,
    id: toSafeId<"chatMessage">(first.messageId),
  };
};

/**
 * Replays `scenario` through the rendered chat. After every step the user
 * could look at, what the page shows must be what the stored thread says,
 * and a second tab loading the thread must show the same; at the end the page
 * must have posted exactly the recorded requests.
 */
const replay = async (
  scenario: string,
  firstSend: FirstSend = FIRST_SEND.threadPage,
) => {
  const recording = readRecording(scenario);
  const { initial, writes } = grantPlan(recording);
  const server = createRecordedServer(recording, initial);
  routeRequest = server.fetch;
  openGrants = server.grants;
  let live = await openPage(
    recording,
    firstSend === FIRST_SEND.routeHandoff
      ? { routeHandoff: routeHandoffMessage(recording) }
      : {},
  );
  /** Cards answered since the last request, held by the page alone. */
  const answeredLocally: string[] = [];
  const pendingActions: Promise<Result<void, unknown>>[] = [];
  for (const [index, { action, exchanges }] of recording.steps.entries()) {
    const expectedPosts = recording.steps
      .slice(0, index + 1)
      .reduce((total, step) => total + step.exchanges.length, 0);
    if (action.type === "reload") {
      // A reload is a fresh page in the same tab: the app's module state
      // starts over, the tab's session storage stays.
      live.view.unmount();
      __resetChatRequestStateForTests();
      live = await openPage(recording);
    }
    const container = live.view.container;
    // The new-chat route already sent the opening message.
    if (index > 0 || firstSend === FIRST_SEND.threadPage) {
      await performAction({ action, container, live, server, pendingActions });
    }
    const next = recording.steps[index + 1];
    if (next !== undefined && isAutomatic(next.action)) {
      // The page answers on its own; the check comes once it has.
      continue;
    }
    const where = `${scenario}, step ${String(index + 1)} (${action.type})`;
    const requests = finding(RENDER_ORACLE.requestsMatchRecorded, where);
    const lastEnded = exchanges.at(-1)?.ended;
    const midStream =
      lastEnded !== undefined && staysOpen(lastEnded) && next !== undefined;
    await waitFor(() => {
      expect(server.posted.length, requests).toBe(expectedPosts);
      expect(
        midStream ? server.stalled() : server.streaming() === 0,
        requests,
      ).toBe(true);
      expect(isSuspended(container)).toBe(false);
    });
    await flush();
    // Only the recorded requests, and nothing the recording did not serve.
    expect(server.posted.length, requests).toBe(expectedPosts);
    expect(server.unexpected, requests).toEqual([]);
    if (midStream) {
      continue;
    }
    const stored = expectedScreen(server.page());
    const cards = finding(RENDER_ORACLE.cardsMatchStored, where);
    if (exchanges.length === 0 && action.type === "approve") {
      // An answer inside a batch stays on the page until the batch is sent:
      // that card no longer asks, the others still do, and nothing runs yet.
      answeredLocally.push(action.toolCallId);
      const expected = {
        actionable: stored.actionable.filter(
          (id) => !answeredLocally.includes(id),
        ),
        busy: false,
      };
      const { actionable, busy } = await readSettledScreen({
        check: cards,
        container,
        expected,
      });
      expect({ actionable, busy }, cards).toEqual(expected);
      continue;
    }
    answeredLocally.length = 0;
    const shown = await readSettledScreen({
      check: cards,
      container,
      expected: stored,
    });
    expect(shown, cards).toEqual(stored);
    expectWaitingInputs({ check: cards, container, server });
    const reloaded = await readReload({
      check: cards,
      expected: stored,
      recording,
    });
    expect(reloaded, cards).toEqual(stored);
    expect(reloaded, finding(RENDER_ORACLE.reloadMatchesLive, where)).toEqual(
      shown,
    );
  }
  for (const outcome of await Promise.all(pendingActions)) {
    expect(outcome, scenario).toEqual(Result.ok(undefined));
  }
  expect(server.grantWrites, scenario).toEqual(writes);
  // The page posted what the recorded page posted, request for request.
  expect(
    comparableRequests(
      server.posted.map(({ body }) => body),
      server.idAliases,
    ),
    finding(RENDER_ORACLE.requestsMatchRecorded, scenario),
  ).toEqual(
    comparableRequests(server.posted.map(({ exchange }) => exchange.request)),
  );
  return { recording, server };
};

/**
 * How the recordings perform each action the chat page offers
 * (`CHAT_USER_ACTIONS`): by a recorded step, or not at all, and why.
 */
type RecordedCoverage =
  | { performs: (action: RecordedAction) => boolean; type: "recorded" }
  | { reason: string; type: "not-recorded" };

const recordedAs = (
  performs: (action: RecordedAction) => boolean,
): RecordedCoverage => ({ performs, type: "recorded" });
const approvedAs =
  (decision: "allow-in-conversation" | "allow-once" | "deny") =>
  (action: RecordedAction) =>
    action.type === "approve" && action.decision === decision;
const notRecorded = (reason: string): RecordedCoverage => ({
  reason,
  type: "not-recorded",
});
const OUTSIDE_THE_CONVERSATION = notRecorded(
  "It changes the page or the thread's settings, not the conversation the server records.",
);
/** The queue's own actions: the queue is the server's, with routes of its
 *  own that the recorder does not drive. */
const QUEUE_ACTION = notRecorded(
  "The queue is the server's; the recorder does not drive its routes.",
);

const RECORDED_ACTIONS: Record<string, RecordedCoverage> = {
  "allow-in-conversation": recordedAs(approvedAs("allow-in-conversation")),
  "allow-once": recordedAs(approvedAs("allow-once")),
  "allow-website-for-run": notRecorded(
    "Only a run on the member's computer asks it, and the recorder runs cloud turns only; tool-approval-card.dom.test.tsx drives it through the card.",
  ),
  "always-allow": notRecorded(
    "The recorder only grants for a conversation. The always-allow test clicks the same waiting card directly.",
  ),
  "answer-local-question": notRecorded(
    "The recorder runs cloud turns only; local-run-question-card.dom.test.tsx drives a local run's question through the page.",
  ),
  "answer-question": recordedAs(({ type }) => type === "answer"),
  "attach-files": notRecorded(
    "The recorder posts text messages only; attachments need stored files.",
  ),
  "check-saved-private-input": OUTSIDE_THE_CONVERSATION,
  "check-stored-grant": OUTSIDE_THE_CONVERSATION,
  "continue-paused-turn": recordedAs(({ type }) => type === "continue"),
  "continue-private-input": notRecorded(
    "The recorder posts text messages only; private input cards submit through their own endpoint.",
  ),
  "continue-connector-request": notRecorded(
    "The recorder posts text messages only; connector cards submit through their own endpoint.",
  ),
  copy: OUTSIDE_THE_CONVERSATION,
  "delete-thread": OUTSIDE_THE_CONVERSATION,
  deny: recordedAs(approvedAs("deny")),
  "edit-answer": notRecorded(
    "The recorder drives the chat runtime, not the session hook that edits and reruns an answer.",
  ),
  "edit-queued-message": QUEUE_ACTION,
  "edit-message": notRecorded(
    "The recorder drives the chat runtime, not the session hook that edits a sent message and runs it again.",
  ),
  export: OUTSIDE_THE_CONVERSATION,
  fork: notRecorded(
    "A fork opens another thread; the conversation property test covers it (ForkFrom).",
  ),
  "hold-queue-for-message-edit": notRecorded(
    "The recorder drives the chat runtime, not the session queue an open message editor holds.",
  ),
  "improve-prompt": OUTSIDE_THE_CONVERSATION,
  "load-older": OUTSIDE_THE_CONVERSATION,
  "move-queued-message": QUEUE_ACTION,
  "move-to-side": OUTSIDE_THE_CONVERSATION,
  "new-chat": OUTSIDE_THE_CONVERSATION,
  "open-created-document": OUTSIDE_THE_CONVERSATION,
  "open-draft": OUTSIDE_THE_CONVERSATION,
  "open-message-editor": notRecorded(
    "Opening the editor only stops a running turn, which the recorder records as its own stop step.",
  ),
  "open-playbook": OUTSIDE_THE_CONVERSATION,
  "pause-queue": QUEUE_ACTION,
  "refresh-edited-answer": notRecorded(
    "It reloads the canonical answer after a revision write or conflict; the recorder does not drive answer revisions.",
  ),
  "remove-queued-message": QUEUE_ACTION,
  "rename-thread": OUTSIDE_THE_CONVERSATION,
  "route-send": OUTSIDE_THE_CONVERSATION,
  "replace-with-queued-message": QUEUE_ACTION,
  "resend-without-anonymization": notRecorded(
    "Offered only after the anonymization boundary refuses a turn, which the recorder's raw boundary never does.",
  ),
  "resolve-draft": OUTSIDE_THE_CONVERSATION,
  "resume-queue": QUEUE_ACTION,
  retry: recordedAs(({ type }) => type === "retry"),
  "run-client-tool": recordedAs(({ type }) => type === "client-tool"),
  "select-matters": OUTSIDE_THE_CONVERSATION,
  "select-model": notRecorded(
    "The recorder scripts one model; a model switch needs a second one.",
  ),
  queue: QUEUE_ACTION,
  send: recordedAs(({ type }) => type === "send"),
  "submit-connector-request": notRecorded(
    "The recorder posts text messages only; connector cards submit through their own endpoint.",
  ),
  "submit-private-input": notRecorded(
    "The recorder posts text messages only; private input cards submit through their own endpoint.",
  ),
  "send-queued-message-now": QUEUE_ACTION,
  stop: recordedAs(({ type }) => type === "stop"),
  "toggle-anonymization": OUTSIDE_THE_CONVERSATION,
  "toggle-web-search": OUTSIDE_THE_CONVERSATION,
};

const SCENARIOS = readdirSync(FIXTURE_DIR)
  .filter((file) => file.endsWith(RECORDING_EXTENSION))
  .map((file) => file.slice(0, -RECORDING_EXTENSION.length));
/** A stored interrupt without a readable binding kind. */
const UNBOUND_INTERRUPT = "unbound";

/** The interrupts a recording's first turn ends in, by binding kind. */
const firstTurnInterruptKinds = (recording: RecordedConversation): string[] => {
  const stored = recording.steps.at(0)?.exchanges.at(-1)?.page.messages.at(-1);
  const metadata = isJsonObject(stored) ? stored["metadata"] : undefined;
  const resumeSnapshot = isJsonObject(metadata)
    ? metadata["resumeSnapshot"]
    : undefined;
  const pending = isJsonObject(resumeSnapshot)
    ? resumeSnapshot["pendingInterrupts"]
    : undefined;
  return Array.isArray(pending)
    ? pending.map((interrupt: unknown) => {
        const interruptMetadata = isJsonObject(interrupt)
          ? interrupt["metadata"]
          : undefined;
        const binding = isJsonObject(interruptMetadata)
          ? interruptMetadata[INTERRUPT_BINDING_METADATA_KEY]
          : undefined;
        const kind = isJsonObject(binding) ? binding["kind"] : undefined;
        return typeof kind === "string" ? kind : UNBOUND_INTERRUPT;
      })
    : [];
};

/**
 * Whether a recording's first turn ends in each interrupt the SDK can bind,
 * so the new-chat route replays hand each one to the thread page mid-turn.
 */
const FIRST_TURN_INTERRUPT_COVERAGE = {
  "client-tool-execution": { type: "recorded" },
  generic: {
    reason: "The server defines no generic interrupt; its tools bind theirs.",
    type: "not-recorded",
  },
  "tool-approval": { type: "recorded" },
} as const satisfies Record<
  InterruptBinding["kind"],
  { type: "recorded" } | { reason: string; type: "not-recorded" }
>;

describe("a recorded conversation, rendered", () => {
  test.each(SCENARIOS)(
    "%s shows what the server stored, live and in a second tab",
    async (scenario) => {
      await replay(scenario);
    },
  );

  test.each(SCENARIOS)(
    "%s, its first message sent from the new-chat route, shows what the server stored, live and in a second tab",
    async (scenario) => {
      await replay(scenario, FIRST_SEND.routeHandoff);
    },
  );

  test("a first turn sent from the new-chat route ends in every interrupt kind the server binds", () => {
    const reached = new Set(
      SCENARIOS.flatMap((scenario) =>
        firstTurnInterruptKinds(readRecording(scenario)),
      ),
    );
    const recorded = Object.entries(FIRST_TURN_INTERRUPT_COVERAGE).flatMap(
      ([kind, coverage]) => (coverage.type === "recorded" ? [kind] : []),
    );
    expect([...reached].toSorted(compareCodeUnit)).toEqual(
      recorded.toSorted(compareCodeUnit),
    );
  });

  test("always-allow sends the tool and thread of the waiting card with persistent scope", async () => {
    const recording = readRecording("allow-in-conversation");
    const server = createRecordedServer(recording, []);
    routeRequest = server.fetch;
    openGrants = server.grants;
    // The list was read earlier, while nothing was always allowed.
    let standingListIsStale = () => false;
    const live = await openPage(recording, {
      routeHandoff: routeHandoffMessage(recording),
      seedQueries: (queryClient) => {
        const { queryKey } = standingToolGrantsOptions({
          activeOrganizationId: ORGANIZATION_ID,
          userId: CHAT_THREAD_DOM_USER_ID,
        });
        queryClient.setQueryData(queryKey, { grants: [] });
        standingListIsStale = () =>
          queryClient.getQueryState(queryKey)?.isInvalidated === true;
      },
    });
    expect(standingListIsStale()).toBe(false);
    fireEvent.click(
      await live.view.findByRole("button", {
        name: messages.chat.approval.alwaysAllow,
      }),
    );
    await waitFor(() => {
      expect(server.posted).toHaveLength(
        recording.steps.flatMap(({ exchanges }) => exchanges).length,
      );
      expect(server.streaming()).toBe(0);
    });
    await flush();
    expect(server.grantWrites).toEqual([
      {
        scope: "always",
        threadId: recording.threadId,
        toolName: "mcp__external__delete",
      },
    ]);
    expect(standingListIsStale()).toBe(true);
    expect(server.unexpected).toEqual([]);
  });

  test("a conversation grant answers each matching approval exactly once, without a click", async () => {
    const { recording, server } = await replay("conversation-grant");
    const autoApproved = recording.steps.flatMap(({ action }) =>
      action.type === "auto-approve" ? [action.toolCallId] : [],
    );
    // The fixture must reach the grant: two approvals, neither clicked.
    expect(autoApproved).toEqual(["call-1", "call-2"]);
    const answered = server.posted.flatMap(({ body }) =>
      resumedInterrupts(body),
    );
    for (const toolCallId of autoApproved) {
      const interruptId = storedToolCalls(recording).find(
        ({ id }) => id === toolCallId,
      )?.approval?.id;
      expect(
        answered.filter((id) => id === interruptId),
        finding(RENDER_ORACLE.grantAnswersOnce, toolCallId),
      ).toHaveLength(1);
    }
  });

  test("a reopened thread whose waiting card a grant covers starts no tool call until the user answers", async () => {
    const recording = readRecording("conversation-grant");
    const [sent, ...later] = recording.steps;
    const { page: waiting, waitingInputs: initialWaitingInputs = {} } =
      sent?.exchanges.at(-1) ??
      expect.unreachable("The recording must start with a send");
    // The page opens the thread as the first turn left it: call-1 waits,
    // and the conversation grant covers its tool.
    const reopened = {
      ...recording,
      initialPage: waiting,
      initialWaitingInputs,
      steps: later,
    };
    const grants = grantPlan(recording).initial;
    // The fixture must reach the fault: a grant, and the page answered
    // the same card on its own while it watched the turn ask.
    expect(grants).not.toEqual([]);
    expect(later.at(0)?.action).toEqual({
      toolCallId: "call-1",
      type: "auto-approve",
    });
    const server = createRecordedServer(reopened, grants);
    routeRequest = server.fetch;
    openGrants = server.grants;
    const live = await openPage(reopened);
    await flush();

    expect(
      server.posted,
      finding(RENDER_ORACLE.requestsMatchRecorded, "reopen"),
    ).toEqual([]);
    const liveScreen = await readSettledScreen({
      container: live.view.container,
      expected: { actionable: ["call-1"] },
    });
    expect(liveScreen.actionable).toEqual(["call-1"]);

    // The user's own click is what resumes the turn.
    fireEvent.click(
      within(approvalCard(live.view.container, "call-1")).getByRole("button", {
        name: ALLOW_ONCE,
      }),
    );
    await waitFor(() => {
      expect(server.posted).toHaveLength(1);
    });
  });

  test("a reopened page whose kept runtime watched a card arrive starts no tool call until the user answers", async () => {
    const recording = readRecording("conversation-grant");
    const sent =
      recording.steps.at(0)?.action ??
      expect.unreachable("The recording must start with a send");
    // No grant yet: the card that arrives while the page is open waits.
    const server = createRecordedServer(recording, []);
    routeRequest = server.fetch;
    openGrants = server.grants;
    const first = await openPage(recording);
    const pendingActions: Promise<Result<void, unknown>>[] = [];
    await performAction({
      action: sent,
      container: first.view.container,
      live: first,
      server,
      pendingActions,
    });
    await flush();
    const firstScreen = await readSettledScreen({
      container: first.view.container,
      expected: { actionable: ["call-1"] },
    });
    expect(firstScreen.actionable).toEqual(["call-1"]);
    // The user leaves without answering; the registry keeps the runtime that
    // still waits on the card. Then a grant comes to cover its tool.
    first.view.unmount();
    server.grants.push(...grantPlan(recording).initial);
    const posted = server.posted.length;
    const reopened = await openPage(recording);
    await flush();

    expect(
      server.posted.length,
      finding(RENDER_ORACLE.requestsMatchRecorded, "reattach"),
    ).toBe(posted);
    const reopenedScreen = await readSettledScreen({
      container: reopened.view.container,
      expected: { actionable: ["call-1"] },
    });
    expect(reopenedScreen.actionable).toEqual(["call-1"]);
  });

  test("a recording performs every action the page offers, or says why not", () => {
    const performed = SCENARIOS.flatMap((scenario) =>
      readRecording(scenario).steps.map(({ action }) => action),
    );
    const uncovered = Object.keys(CHAT_USER_ACTIONS).filter((action) => {
      const coverage =
        RECORDED_ACTIONS[action] ??
        expect.unreachable(`No recorded coverage for ${action}`);
      return coverage.type === "recorded" && !performed.some(coverage.performs);
    });
    expect(uncovered).toEqual([]);
    expect(Object.keys(RECORDED_ACTIONS).toSorted()).toEqual(
      Object.keys(CHAT_USER_ACTIONS).toSorted(),
    );
  });

  test("the recordings cover every kind of step", () => {
    const kinds = new Set(
      SCENARIOS.flatMap((scenario) =>
        readRecording(scenario).steps.map(({ action }) => action.type),
      ),
    );
    expect([...kinds].toSorted()).toEqual(STEP_KINDS.toSorted());
  });
});

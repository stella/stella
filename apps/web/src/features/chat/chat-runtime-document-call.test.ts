import { QueryClient } from "@tanstack/react-query";
import { afterEach, expect, test } from "bun:test";

import { CHAT_LOCAL_RUN_DOCUMENT_CALL_EVENT } from "@stll/api-contract/chat-local-run-document-call";
import { CHAT_CLOUD_RUN_TARGET } from "@stll/api-contract/chat-run-target";

import { createRunDocumentCalls } from "@/components/ai-suggestions/run-document-calls";
import type { PersistedChatMessage } from "@/components/chat/chat-ui-tools";
import type { ChatSurfaceContext } from "@/features/chat/chat-query-contract";
import {
  __resetChatRequestStateForTests,
  acquireChatRuntime,
} from "@/features/chat/chat-runtime-registry";
import { UNREAD_APPROVAL_CEILING } from "@/features/chat/chat-test-fixtures";
import { listenToRunDocumentCalls } from "@/features/chat/local-run-document-calls";
import { buildThreadData } from "@/features/chat/member-wait-test-fixtures";
import { toChatThreadId } from "@/lib/chat-thread-ref";
import { toSafeId } from "@/lib/safe-id";

import {
  createChatRuntime,
  resetChatRequestStateForTests,
} from "./chat-runtime";

const realFetch = globalThis.fetch;
const realSetTimeout = globalThis.setTimeout;
const realSetInterval = globalThis.setInterval;
const realRequestAnimationFrame = globalThis.requestAnimationFrame;
afterEach(() => {
  globalThis.fetch = realFetch;
  globalThis.setTimeout = realSetTimeout;
  globalThis.setInterval = realSetInterval;
  globalThis.requestAnimationFrame = realRequestAnimationFrame;
  resetChatRequestStateForTests();
});

const RUN_ID = "run-local";
const THREAD_ID = "thread-local";
const THREAD = toChatThreadId(THREAD_ID);
const CALL = {
  callId: "018f0000-0000-7000-8000-0000000000a1",
  document: {
    workspaceId: "018f0000-0000-7000-8000-000000000001",
    entityId: "018f0000-0000-7000-8000-000000000002",
    fileFieldId: "018f0000-0000-7000-8000-000000000003",
  },
};
const QUESTION: PersistedChatMessage = {
  id: "question",
  role: "user",
  parts: [{ type: "text", content: "Make the notice period ten days." }],
};

/** A tab nobody looks at: no timer fires and no frame is drawn. */
const hideTab = () => {
  const never = Object.assign(() => 0, { __promisify__: undefined });
  Object.assign(globalThis, {
    setTimeout: never,
    setInterval: never,
    requestAnimationFrame: never,
  });
};

/** The server: a turn still running, whose stream the page joins. */
const serveRunningTurn = () => {
  const encoder = new TextEncoder();
  const joined =
    Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL) => {
      await Promise.resolve();
      const url = input instanceof Request ? input.url : input.toString();
      return url.includes("/join")
        ? new Response(
            new ReadableStream<Uint8Array>({
              start: (controller) => {
                joined.resolve(controller);
              },
            }),
            { headers: { "Content-Type": "text/event-stream" } },
          )
        : Response.json({
            type: "running",
            turnId: "turn-local",
            runId: RUN_ID,
          });
    },
    { preconnect: () => undefined },
  );
  return {
    /** Sends the run's call down the joined stream, then ends it. */
    sendCall: (controller: ReadableStreamDefaultController<Uint8Array>) => {
      const events = [
        { type: "RUN_STARTED", runId: RUN_ID, threadId: THREAD_ID },
        {
          type: "CUSTOM",
          name: CHAT_LOCAL_RUN_DOCUMENT_CALL_EVENT,
          value: CALL,
        },
      ];
      for (const [id, event] of events.entries()) {
        controller.enqueue(
          encoder.encode(
            `id: ${String(id)}\ndata: ${JSON.stringify(event)}\n\n`,
          ),
        );
      }
    },
    joined: joined.promise,
  };
};

test("a tab in the background claims and makes a run's change with no timer or frame", async () => {
  const { joined, sendCall } = serveRunningTurn();
  const answered = Promise.withResolvers<readonly string[]>();
  const calls = createRunDocumentCalls({
    createId: () => "claim-1",
    nowMs: () => 0,
    // A hidden tab may never be woken: nothing here may need a pause.
    wait: async () => await Promise.reject(new Error("waited for a timer")),
    shown: () => ({ type: "editable" }),
    claim: async () =>
      await Promise.resolve({
        type: "claimed",
        toolName: "suggest_changes",
        input: {},
      }),
    run: () => ({ output: { ok: true }, stored: Promise.resolve(["stored"]) }),
    answer: async (_callId, { suggestionIds }) => {
      answered.resolve(suggestionIds);
      return await Promise.resolve(true);
    },
  });
  const runtime = createChatRuntime({
    approvalCeiling: UNREAD_APPROVAL_CEILING,
    activeTurnId: toSafeId<"chatTurn">("018f0000-0000-7000-8000-00000000000b"),
    context: { getRunTarget: () => CHAT_CLOUD_RUN_TARGET },
    initialMessages: [QUESTION],
    key: { scope: "global", threadId: THREAD },
    onError: () => undefined,
    onFinish: () => undefined,
    reloadThread: () => undefined,
  });
  const close = listenToRunDocumentCalls(THREAD, (value) => {
    calls.onEvent(THREAD, value).catch(answered.reject);
  });
  const unsubscribe = runtime.subscribe(() => undefined);
  try {
    const controller = await joined;
    hideTab();
    sendCall(controller);
    expect(await answered.promise).toEqual(["stored"]);
    controller.close();
  } finally {
    unsubscribe();
    close();
  }
});

test("the page beside the document hears the call when another surface showed the chat last", async () => {
  const { joined, sendCall } = serveRunningTurn();
  const queryClient = new QueryClient();
  const key = { scope: "global", threadId: THREAD } as const;
  const getRunTarget = () => CHAT_CLOUD_RUN_TARGET;
  const show = (context: ChatSurfaceContext) =>
    acquireChatRuntime({
      activeOrganizationId: "org-document-call",
      context,
      data: buildThreadData({
        activeTurnId: toSafeId<"chatTurn">(
          "018f0000-0000-7000-8000-00000000000b",
        ),
        messages: [QUESTION],
      }),
      key,
      queryClient,
    });
  const heard = Promise.withResolvers<unknown>();
  const beside = show({
    allowMissingThread: true,
    getActiveFile: () => undefined,
    getRunTarget,
  });
  const close = listenToRunDocumentCalls(THREAD, heard.resolve);
  const unsubscribe = beside.subscribe(() => undefined);
  try {
    const controller = await joined;
    // The same chat in a side tab, which shows no document.
    expect(show({ getRunTarget })).toBe(beside);
    hideTab();
    sendCall(controller);
    expect(await heard.promise).toEqual(CALL);
    controller.close();
  } finally {
    unsubscribe();
    close();
    __resetChatRequestStateForTests();
  }
});

import { afterEach, expect, test } from "bun:test";

import { CHAT_LOCAL_RUN_DOCUMENT_CALL_EVENT } from "@stll/api-contract/chat-local-run-document-call";
import { CHAT_CLOUD_RUN_TARGET } from "@stll/api-contract/chat-run-target";

import { createRunDocumentCalls } from "@/components/ai-suggestions/run-document-calls";
import type { PersistedChatMessage } from "@/components/chat/chat-ui-tools";
import { UNREAD_APPROVAL_CEILING } from "@/features/chat/chat-test-fixtures";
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

test("a tab in the background claims and makes a run's change with no timer or frame", async () => {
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
    context: {
      getRunTarget: () => CHAT_CLOUD_RUN_TARGET,
      onLocalRunDocumentCall: (value) => {
        calls.onEvent(value).catch(answered.reject);
      },
    },
    initialMessages: [QUESTION],
    key: { scope: "global", threadId: toChatThreadId(THREAD_ID) },
    onError: () => undefined,
    onFinish: () => undefined,
    reloadThread: () => undefined,
  });
  const unsubscribe = runtime.subscribe(() => undefined);
  try {
    const controller = await joined.promise;
    hideTab();
    const events = [
      { type: "RUN_STARTED", runId: RUN_ID, threadId: THREAD_ID },
      { type: "CUSTOM", name: CHAT_LOCAL_RUN_DOCUMENT_CALL_EVENT, value: CALL },
    ];
    for (const [id, event] of events.entries()) {
      controller.enqueue(
        encoder.encode(`id: ${String(id)}\ndata: ${JSON.stringify(event)}\n\n`),
      );
    }
    expect(await answered.promise).toEqual(["stored"]);
    controller.close();
  } finally {
    unsubscribe();
  }
});

import { afterEach, expect, test } from "bun:test";

import { ChatReconnectError } from "@stll/chat/durable-transport";

import { CLOUD_CHAT_SURFACE } from "@/__fixtures__/chat-surface-context";
import type { PersistedChatMessage } from "@/components/chat/chat-ui-tools-types";
import { UNREAD_APPROVAL_CEILING } from "@/features/chat/chat-test-fixtures";
import { toChatThreadId } from "@/lib/chat-thread-ref";
import { toSafeId } from "@/lib/safe-id";

import { createChatRuntime } from "./chat-runtime";
import { showOlderChatMessages } from "./chat-runtime-registry";

const previousFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = previousFetch;
});

/** Wakes `awaitCondition` whenever the fixture server, the page's reload
 *  or a runtime the test subscribes to changes. */
const changeListeners = new Set<() => void>();
const notifyChange = () => {
  for (const listener of changeListeners) {
    listener();
  }
};

const DRAFTING = {
  id: "partial",
  role: "assistant",
  parts: [{ type: "text", content: "Drafting" }],
} satisfies PersistedChatMessage;

const openLoadedTurn = (answer: PersistedChatMessage = DRAFTING) => {
  const errors: Error[] = [];
  let memberWaits = 0;
  let reloads = 0;
  const runtime = createChatRuntime({
    approvalCeiling: UNREAD_APPROVAL_CEILING,
    activeTurnId: toSafeId<"chatTurn">("018f0000-0000-7000-8000-00000000000a"),
    context: CLOUD_CHAT_SURFACE,
    initialMessages: [answer],
    key: { scope: "global", threadId: toChatThreadId("thread-rejoin") },
    onError: (error) => {
      errors.push(error);
    },
    onFinish: () => undefined,
    onMemberWait: () => {
      memberWaits += 1;
    },
    reloadThread: () => {
      reloads += 1;
      notifyChange();
    },
  });
  return {
    runtime,
    errors,
    memberWaits: () => memberWaits,
    reloads: () => reloads,
  };
};

const awaitProbe = async (
  runtime: ReturnType<typeof openLoadedTurn>["runtime"],
) => {
  const settled = Promise.withResolvers<undefined>();
  const unsubscribe = runtime.subscribe(() => {
    if (!runtime.getSnapshot().reconnecting) {
      settled.resolve(undefined);
    }
  });
  await settled.promise;
  unsubscribe();
};

test("a running turn rejoins when its page mounts after the runtime was created", async () => {
  const RUN_ID = "run-rejoin";
  let joins = 0;
  const joined = Promise.withResolvers<undefined>();
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : input.toString();
      if (url.includes("/join")) {
        joins += 1;
        joined.resolve(undefined);
        return new Response(
          [
            { type: "RUN_STARTED", runId: RUN_ID, threadId: "thread-rejoin" },
            { type: "RUN_FINISHED", runId: RUN_ID, threadId: "thread-rejoin" },
          ]
            .map((event, id) => `id: ${id}\ndata: ${JSON.stringify(event)}\n\n`)
            .join(""),
          { headers: { "Content-Type": "text/event-stream" } },
        );
      }
      return Response.json({
        type: "running",
        turnId: "turn-rejoin",
        runId: RUN_ID,
      });
    },
    { preconnect: () => undefined },
  );
  const page = openLoadedTurn();
  // Hydration subscribes well after the loader built the runtime.
  for (let i = 0; i < 4; i += 1) {
    await Promise.resolve();
  }
  const unsubscribe = page.runtime.subscribe(() => undefined);
  try {
    await joined.promise;
    expect(joins).toBe(1);
    expect(page.errors).toEqual([]);
  } finally {
    unsubscribe();
  }
});

test("a missing running turn refreshes settled history once after its loader probe", async () => {
  let probes = 0;
  globalThis.fetch = Object.assign(
    async () => {
      probes += 1;
      if (probes > 1) {
        return Response.json({ type: "transcript", turnId: "turn-rejoin" });
      }
      return Response.json({ message: "Unknown turn" }, { status: 404 });
    },
    { preconnect: () => undefined },
  );
  const page = openLoadedTurn();
  await awaitProbe(page.runtime);
  expect(probes).toBe(1);
  expect(page.reloads()).toBe(1);
  expect(page.errors).toEqual([]);
  expect(page.runtime.getSnapshot().turnAbandoned).toBe(true);
});

test("unauthorized rejoin probes stop immediately without retrying or presenting a settled transcript", async () => {
  for (const status of [401, 403]) {
    let probes = 0;
    globalThis.fetch = Object.assign(
      async () => {
        probes += 1;
        if (probes > 1) {
          return Response.json({ type: "transcript", turnId: "turn-rejoin" });
        }
        return Response.json({ message: "Access refused" }, { status });
      },
      { preconnect: () => undefined },
    );
    const page = openLoadedTurn();
    await awaitProbe(page.runtime);
    expect(probes).toBe(1);
    expect(page.reloads()).toBe(0);
    expect(page.errors).toHaveLength(1);
    expect(page.errors.at(0)).toBeInstanceOf(ChatReconnectError);
    expect(page.errors.at(0)).toMatchObject({ code: "refused" });
  }
});

test("a transient server failure retries the runtime probe before refreshing settled history", async () => {
  let probes = 0;
  globalThis.fetch = Object.assign(
    async () => {
      probes += 1;
      if (probes === 1) {
        return Response.json(
          { message: "Temporarily unavailable" },
          { status: 500 },
        );
      }
      return Response.json({ message: "Unknown turn" }, { status: 404 });
    },
    { preconnect: () => undefined },
  );
  const page = openLoadedTurn();
  await awaitProbe(page.runtime);
  expect(probes).toBe(2);
  expect(page.reloads()).toBe(1);
  expect(page.errors).toEqual([]);
  expect(page.runtime.getSnapshot().turnAbandoned).toBe(true);
});

test.each([
  { ending: "RUN_FINISHED", waits: 1 },
  { ending: "RUN_ERROR", waits: 0 },
])(
  "a rejoined run's question waits on the member unless the run failed: $ending",
  async ({ ending, waits }) => {
    const run = { runId: "run-question", threadId: "thread-rejoin" };
    const call = { toolCallId: "ask", toolCallName: "ask-user" };
    const events = [
      { type: "RUN_STARTED", ...run },
      { type: "TEXT_MESSAGE_START", messageId: "partial", role: "assistant" },
      {
        type: "TEXT_MESSAGE_CONTENT",
        messageId: "partial",
        delta: "Drafting",
      },
      { type: "TOOL_CALL_START", ...call, parentMessageId: "partial" },
      { type: "TOOL_CALL_ARGS", toolCallId: "ask", delta: '{"questions":[]}' },
      { type: "TOOL_CALL_END", ...call, input: { questions: [] } },
      { type: ending, ...run, message: "Run failed" },
    ];
    globalThis.fetch = Object.assign(
      async (input: RequestInfo | URL) => {
        await Promise.resolve();
        const url = input instanceof Request ? input.url : input.toString();
        return url.includes("/join")
          ? new Response(
              events
                .map(
                  (event, id) =>
                    `id: ${id}\ndata: ${JSON.stringify(event)}\n\n`,
                )
                .join(""),
              { headers: { "Content-Type": "text/event-stream" } },
            )
          : Response.json({ type: "running", turnId: "turn-ask", ...run });
      },
      { preconnect: () => undefined },
    );
    const page = openLoadedTurn();
    const joined = Promise.withResolvers<undefined>();
    let loaded = false;
    const unsubscribe = page.runtime.subscribe(() => {
      const { isLoading } = page.runtime.getSnapshot();
      loaded ||= isLoading;
      if (loaded && !isLoading) {
        joined.resolve(undefined);
      }
    });
    await joined.promise;
    unsubscribe();
    expect(
      page.runtime
        .getSnapshot()
        .messages.at(-1)
        ?.parts.some((part) => part.type === "tool-call"),
    ).toBe(true);
    expect(page.memberWaits()).toBe(waits);
  },
);

/** A search as its tool answered it, and as the database reads it back: the
 *  same value, its keys in another order. */
const SEARCH_RESULT = { title: "Nájem Karlín", until: "2027-04-30", id: 7 };
const STORED_SEARCH_RESULT = {
  id: 7,
  title: "Nájem Karlín",
  until: "2027-04-30",
};

const SEARCH_TOOL_NAME = "mcp__test__search_matters";

/** A running turn whose stream replays a finished search and the text after
 *  it, then ends. */
const installRunningSearchServer = () => {
  const RUN_ID = "run-search";
  const call = { toolCallId: "search", toolCallName: SEARCH_TOOL_NAME };
  const events = [
    { type: "RUN_STARTED", runId: RUN_ID, threadId: "thread-rejoin" },
    { type: "TEXT_MESSAGE_START", messageId: "partial", role: "assistant" },
    { type: "TOOL_CALL_START", ...call, parentMessageId: "partial" },
    {
      type: "TOOL_CALL_ARGS",
      toolCallId: "search",
      delta: '{"query":"lease"}',
    },
    { type: "TOOL_CALL_END", toolCallId: "search" },
    {
      type: "TOOL_CALL_RESULT",
      messageId: "result-search",
      toolCallId: "search",
      content: JSON.stringify(SEARCH_RESULT),
    },
    {
      type: "TEXT_MESSAGE_CONTENT",
      messageId: "partial",
      delta: "It runs until April.",
    },
    { type: "TEXT_MESSAGE_END", messageId: "partial" },
    { type: "RUN_FINISHED", runId: RUN_ID, threadId: "thread-rejoin" },
  ];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL) => {
      await Promise.resolve();
      const url = input instanceof Request ? input.url : input.toString();
      return url.includes("/join")
        ? new Response(
            events
              .map(
                (event, id) => `id: ${id}\ndata: ${JSON.stringify(event)}\n\n`,
              )
              .join(""),
            { headers: { "Content-Type": "text/event-stream" } },
          )
        : Response.json({
            type: "running",
            turnId: "turn-rejoin",
            runId: RUN_ID,
          });
    },
    { preconnect: () => undefined },
  );
};

test("a page opened in the middle of a turn shows the text that follows a result stored with its keys in another order", async () => {
  expect(STORED_SEARCH_RESULT).toEqual(SEARCH_RESULT);
  expect(JSON.stringify(STORED_SEARCH_RESULT)).not.toBe(
    JSON.stringify(SEARCH_RESULT),
  );
  installRunningSearchServer();
  const page = openLoadedTurn({
    id: "partial",
    role: "assistant",
    parts: [
      {
        type: "tool-call",
        id: "search",
        name: SEARCH_TOOL_NAME,
        arguments: '{"query":"lease"}',
        input: { query: "lease" },
        output: STORED_SEARCH_RESULT,
        state: "complete",
      },
      {
        type: "tool-result",
        toolCallId: "search",
        content: JSON.stringify(STORED_SEARCH_RESULT),
        state: "complete",
      },
    ],
  });
  const shownWhileRunning: string[] = [];
  let ran = false;
  const unsubscribe = page.runtime.subscribe(() => {
    const { isLoading, messages } = page.runtime.getSnapshot();
    if (isLoading) {
      ran = true;
      shownWhileRunning.push(
        ...(messages.at(-1)?.parts ?? []).flatMap((part) =>
          part.type === "text" ? [part.content] : [],
        ),
      );
    }
    notifyChange();
  });
  try {
    await awaitCondition(() => ran && !page.runtime.getSnapshot().isLoading);
    expect(shownWhileRunning).toContain("It runs until April.");
    expect(page.errors).toEqual([]);
  } finally {
    unsubscribe();
  }
});

/** A thread whose loaded turn is still being prepared when the page mounts,
 *  and runs once the test lets its second probe answer. */
const installPreparingThenRunningServer = () => {
  const RUN_ID = "run-prepared";
  const probes: string[] = [];
  const joins: string[] = [];
  const running = Promise.withResolvers<undefined>();
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : input.toString();
      if (url.includes("/join")) {
        joins.push(url);
        notifyChange();
        return new Response(
          [
            { type: "RUN_STARTED", runId: RUN_ID, threadId: "thread-rejoin" },
            {
              type: "TEXT_MESSAGE_START",
              messageId: "partial",
              role: "assistant",
            },
            {
              type: "TEXT_MESSAGE_CONTENT",
              messageId: "partial",
              delta: "Drafting the reply",
            },
            { type: "TEXT_MESSAGE_END", messageId: "partial" },
            { type: "RUN_FINISHED", runId: RUN_ID, threadId: "thread-rejoin" },
          ]
            .map((event, id) => `id: ${id}\ndata: ${JSON.stringify(event)}\n\n`)
            .join(""),
          { headers: { "Content-Type": "text/event-stream" } },
        );
      }
      probes.push(url);
      notifyChange();
      if (probes.length === 1) {
        return Response.json({ type: "preparing", turnId: "turn-rejoin" });
      }
      await running.promise;
      return Response.json({
        type: "running",
        turnId: "turn-rejoin",
        runId: RUN_ID,
      });
    },
    { preconnect: () => undefined },
  );
  return { joins, probes, run: () => running.resolve(undefined) };
};

const awaitCondition = async (condition: () => boolean) => {
  if (condition()) {
    return;
  }
  const done = Promise.withResolvers<undefined>();
  const listener = () => {
    if (condition()) {
      done.resolve(undefined);
    }
  };
  changeListeners.add(listener);
  try {
    await done.promise;
  } finally {
    changeListeners.delete(listener);
  }
};

test("a running turn rejoins even when older history is prepended while its probe is pending", async () => {
  const server = installPreparingThenRunningServer();
  const page = openLoadedTurn();
  const unsubscribe = page.runtime.subscribe(notifyChange);
  try {
    await awaitCondition(() => server.probes.length === 2);
    // The fixture must reach the fault: the first probe found the turn still
    // being prepared, and the page is reconnecting while it asks again.
    expect(server.probes).toHaveLength(2);
    expect(page.runtime.getSnapshot().reconnecting).toBe(true);
    showOlderChatMessages(page.runtime, [
      {
        id: "older",
        role: "user",
        parts: [{ type: "text", content: "An earlier question" }],
      },
    ]);
    server.run();
    await awaitCondition(
      () => server.joins.length === 1 && !page.runtime.getSnapshot().isLoading,
    );

    expect(server.joins).toHaveLength(1);
    const shown = page.runtime.getSnapshot();
    expect(shown.reconnecting).toBe(false);
    expect(shown.messages.map(({ id }) => id)).toEqual(["older", "partial"]);
    expect(shown.messages.at(-1)?.parts).toEqual([
      { type: "text", content: "Drafting the reply" },
    ]);
    expect(page.reloads()).toBe(0);
    expect(page.errors).toEqual([]);
  } finally {
    unsubscribe();
  }
});

test("a running turn found after the page left reloads instead of reconnecting forever", async () => {
  const server = installPreparingThenRunningServer();
  const page = openLoadedTurn();
  const unsubscribe = page.runtime.subscribe(notifyChange);
  await awaitCondition(() => server.probes.length === 2);
  expect(page.runtime.getSnapshot().reconnecting).toBe(true);
  // The last view goes while the probe is pending: nobody tails the turn.
  unsubscribe();
  server.run();
  await awaitCondition(() => page.reloads() > 0);

  expect(server.joins).toHaveLength(0);
  expect(page.runtime.getSnapshot()).toMatchObject({
    reconnecting: false,
    turnAbandoned: true,
  });
  expect(page.reloads()).toBe(1);
  expect(page.errors).toEqual([]);
});

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { EventType } from "@tanstack/ai";
import { afterAll, afterEach, expect, test } from "bun:test";

import { CHAT_SEND_MODE, type ChatSendMode } from "@stll/anonymize-chat";
import type { ChatLocalRunTarget } from "@stll/api-contract/chat-run-target";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { EMPTY_CHAT_CONTEXT } from "@/__fixtures__/chat-context";
import type { WebApiRoutes } from "@/lib/api-contract";
import type { ChatThreadId, ChatThreadRef } from "@/lib/chat-thread-ref";

GlobalRegistrator.register({ url: "http://localhost:3000/chat" });
const previousFetch = globalThis.fetch;

const { waitFor } = await import("@testing-library/react");
const { QueryClient } = await import("@tanstack/react-query");
const { __resetChatRequestStateForTests, isChatSendUnderway } =
  await import("@/features/chat/chat-runtime-registry");
const { dropEndedMatterAnswers } =
  await import("@/lib/workspaces/delete-matter-queries");
const { createChatThreadId } = await import("@/lib/chat-thread-ref");
const { startNewThreadCommandHandoff } =
  await import("./start-new-thread-command-handoff");

const ORGANIZATION_ID = "00000000-0000-7000-8000-00000000ffff";

const CODEX = {
  kind: "local",
  harness: "codex",
  model: "gpt-5-codex",
  approvals: "ask",
  reasoningEffort: null,
} as const satisfies ChatLocalRunTarget;

type ThreadResponse =
  WebApiRoutes["chat"]["threads"][":threadId"]["messages"]["get"]["response"][200];

const NEW_THREAD: ThreadResponse = {
  access: { type: "owner" as const, sharing: "private" as const },
  authorship: { type: "owner" as const },
  activeSkill: null,
  activeTurnId: null,
  activeTurnSteering: "not_steerable",
  activeTurnApprovals: null,
  attachedFiles: { fileCount: 0, files: [] },
  context: EMPTY_CHAT_CONTEXT,
  contextMatterIds: [],
  forkProvenance: { type: "none" },
  lastActivityAt: null,
  messages: [],
  model: null,
  olderCursor: null,
  reasoningEffort: null,
  runTarget: { kind: "cloud", approvals: "ask" },
  runTargetSource: "available",
  threadExists: false,
  threadRevision: "2026-10-10T12:00:00.000Z",
  usedAnonymization: false,
  webSearchAvailable: false,
  webSearchEnabled: false,
};

/** The server: a thread nobody wrote to yet, and a send that answers once. */
const serve = (thread: ThreadResponse = NEW_THREAD) => {
  const sends: unknown[] = [];
  const unexpected: string[] = [];
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      const { pathname } = new URL(request.url);
      if (/\/chat\/threads\/[^/]+\/messages$/u.test(pathname)) {
        return Response.json(thread);
      }
      if (pathname.endsWith("/chat") && request.method === "POST") {
        const body: unknown = await request.json();
        sends.push(body);
        const runId =
          typeof body === "object" &&
          body !== null &&
          "runId" in body &&
          typeof body.runId === "string"
            ? body.runId
            : "run";
        const at = 1_791_633_600_000;
        const events = [
          {
            type: EventType.RUN_STARTED,
            runId,
            threadId: "thread",
            timestamp: at,
          },
          {
            type: EventType.RUN_FINISHED,
            runId,
            threadId: "thread",
            timestamp: at,
            finishReason: "stop",
          },
        ];
        return new Response(
          events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
          {
            headers: { "Content-Type": "text/event-stream" },
          },
        );
      }
      unexpected.push(`${request.method} ${pathname}`);
      return Response.json(
        { message: `Unexpected request: ${pathname}` },
        { status: 500 },
      );
    },
    { preconnect: previousFetch.preconnect },
  );
  return { sends, unexpected };
};

const clients: InstanceType<typeof QueryClient>[] = [];

afterEach(() => {
  for (const client of clients) {
    client.clear();
  }
  clients.length = 0;
  __resetChatRequestStateForTests();
  globalThis.fetch = previousFetch;
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

/** `/new <message>` from a composer whose turns run on `runTarget`. */
const startNewThread = async (
  runTarget: ChatLocalRunTarget | undefined,
  sendMode: ChatSendMode = CHAT_SEND_MODE.rawOverride,
  toThreadRef: (threadId: ChatThreadId) => ChatThreadRef = (threadId) => ({
    scope: "global",
    threadId,
  }),
) => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  clients.push(queryClient);
  const threadId = createChatThreadId();
  const result = await startNewThreadCommandHandoff({
    activeOrganizationId: ORGANIZATION_ID,
    context: {
      allowMissingThread: true,
      getContextMatterIds: () => [],
      getSendMode: () => sendMode,
    },
    files: [],
    html: "<p>Run the tests</p>",
    queryClient,
    runTarget,
    threadRef: toThreadRef(threadId),
  });
  return { queryClient, result, threadId };
};

test("a new thread started from a chat on the member's computer sends its first turn there", async () => {
  const server = serve();
  const { result, threadId } = await startNewThread(CODEX);

  expect(result.isOk()).toBe(true);
  await waitFor(() => expect(server.sends).toHaveLength(1));
  expect(server.sends.at(0)).toMatchObject({
    threadId,
    forwardedProps: { runTarget: CODEX },
  });
  expect(server.unexpected).toEqual([]);
});

const ON_COMPUTER: ThreadResponse = {
  ...NEW_THREAD,
  runTarget: CODEX,
  runTargetSource: "available",
};

test("a question asked where there is no composer runs where the server starts the chat, and is sent once", async () => {
  for (const [thread, sendMode, runTarget] of [
    [ON_COMPUTER, CHAT_SEND_MODE.rawOverride, CODEX],
    [NEW_THREAD, CHAT_SEND_MODE.rawOverride, NEW_THREAD.runTarget],
    // Only stella's own models anonymize.
    [ON_COMPUTER, CHAT_SEND_MODE.anonymized, NEW_THREAD.runTarget],
  ] as const) {
    const server = serve(thread);
    const { result } = await startNewThread(undefined, sendMode);

    expect(result.isOk()).toBe(true);
    await waitFor(() => expect(server.sends).toHaveLength(1));
    expect(server.sends.at(0)).toMatchObject({ forwardedProps: { runTarget } });
    expect(server.unexpected).toEqual([]);
  }
});

/** A server that reads the chat but leaves every send on its way. */
const serveWithoutAnswer = () => {
  serve();
  const answer = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      return request.method === "POST" && request.url.endsWith("/chat")
        ? await Promise.withResolvers<Response>().promise
        : await answer(request);
    },
    { preconnect: previousFetch.preconnect },
  );
};

test("a matter that ends keeps the chat whose first message is on its way", async () => {
  serveWithoutAnswer();
  const { queryClient, threadId } = await startNewThread(undefined);
  expect(isChatSendUnderway(threadId)).toBe(true);

  dropEndedMatterAnswers(queryClient, "ended-matter");

  expect(isChatSendUnderway(threadId)).toBe(true);
});

test("a chat goes with the matter it is in, its message on its way or not", async () => {
  serveWithoutAnswer();
  const { queryClient, threadId } = await startNewThread(
    undefined,
    undefined,
    (id) => ({ scope: "workspace", threadId: id, workspaceId: "ended-matter" }),
  );
  expect(isChatSendUnderway(threadId)).toBe(true);

  dropEndedMatterAnswers(queryClient, "ended-matter");

  expect(isChatSendUnderway(threadId)).toBe(false);
});

test("a visitor who leaves takes the chat along, its message on its way or not", async () => {
  serveWithoutAnswer();
  const { queryClient, threadId } = await startNewThread(undefined);
  expect(isChatSendUnderway(threadId)).toBe(true);

  queryClient.removeQueries();

  expect(isChatSendUnderway(threadId)).toBe(false);
});

import { panic } from "better-result";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";

import { CHAT_CLOUD_RUN_TARGET } from "@stll/api-contract/chat-run-target";
import { CHAT_THREAD_EXPECTATION } from "@stll/api-contract/chat-thread-state";
import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

import type { ChatThreadId } from "@/lib/chat-thread-ref";

registerDomEnvironment();

const { QueryClient } = await import("@tanstack/react-query");
const { CLOUD_CHAT_SURFACE } =
  await import("@/__fixtures__/chat-surface-context");
const {
  createChatRuntime,
  resetChatRequestStateForTests,
  sendThreadChatMessage,
} = await import("@/features/chat/chat-runtime");
const { UNREAD_APPROVAL_CEILING } =
  await import("@/features/chat/chat-test-fixtures");
const { expectedChatThread, isChatThreadGone, watchChatThreadRead } =
  await import("@/features/chat/chat-thread-presence");
const { fileChatThreadOptions, materializeFileChatThread } =
  await import("@/features/chat/queries");
const { browserStateStorage } = await import("@/lib/account/browser-storage");
const { assignUserStorage, releaseUserStorage, storageOwner, userStorageKey } =
  await import("@/lib/account/user-scoped-storage");
const {
  chatAcceptedByServer,
  markChatStartedHere,
  MAX_STARTED_CHATS,
  startChatThread,
} = await import("@/features/chat/chat-started-here");
const { createChatThreadId } = await import("@/lib/chat-thread-ref");
const { toSafeId } = await import("@/lib/safe-id");

const { new: startsChat, stored: storedChat } = CHAT_THREAD_EXPECTATION;
const previousFetch = globalThis.fetch;

const area = browserStateStorage("local");
const markKeyOf = (threadId: string) =>
  userStorageKey(`stella.chat.startedHere:${threadId}`);
const keysKept = () =>
  Array.from({ length: area.length }, (_, index) => area.key(index) ?? "");

const serve = (answer: (request: Request) => Promise<Response> | Response) => {
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) =>
      await answer(new Request(input, init)),
    { preconnect: previousFetch.preconnect },
  );
};

beforeEach(() => {
  assignUserStorage("user-a");
  resetChatRequestStateForTests();
});
afterEach(() => {
  globalThis.fetch = previousFetch;
  releaseUserStorage();
  for (const key of keysKept()) {
    area.removeItem(key);
  }
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const MISSING = { messages: [], threadExists: false };
const NO_MESSAGE_YET = { messages: [], threadExists: true };
const ANSWERED = { messages: [{}], threadExists: true };

describe("what a write says of the chat it goes to", () => {
  test("a chat named here is new until the server takes its first message", () => {
    const threadId = startChatThread();
    expect(expectedChatThread(threadId)).toBe(startsChat);
    chatAcceptedByServer(threadId, storageOwner());
    expect(expectedChatThread(threadId)).toBe(storedChat);
  });

  test("any other id is a stored chat's, though nothing of it was read", () => {
    const threadId = createChatThreadId();
    expect(expectedChatThread(threadId)).toBe(storedChat);
    watchChatThreadRead(threadId)(MISSING);
    expect(isChatThreadGone(threadId)).toBe(true);
    expect(expectedChatThread(threadId)).toBe(storedChat);
    // Theirs to open again since.
    watchChatThreadRead(threadId)(ANSWERED);
    expect(isChatThreadGone(threadId)).toBe(false);
  });

  test("a chat read before its first message was accepted may still be taken back", () => {
    const threadId = startChatThread();
    watchChatThreadRead(threadId)(NO_MESSAGE_YET);
    expect(expectedChatThread(threadId)).toBe(startsChat);
    watchChatThreadRead(threadId)(MISSING);
    expect(isChatThreadGone(threadId)).toBe(false);
    expect(expectedChatThread(threadId)).toBe(startsChat);
  });

  test("a first message whose answer was lost counts once a read shows it", () => {
    const threadId = startChatThread();
    watchChatThreadRead(threadId)(ANSWERED);
    expect(expectedChatThread(threadId)).toBe(storedChat);
  });

  test("a read that set out before the first message was accepted finds nothing gone", () => {
    const threadId = startChatThread();
    const land = watchChatThreadRead(threadId);
    chatAcceptedByServer(threadId, storageOwner());
    land(MISSING);
    expect(isChatThreadGone(threadId)).toBe(false);
  });

  test("another tab sees the mark, and sees it go", () => {
    const threadId = startChatThread();
    // What the other tab does when its send is accepted.
    area.removeItem(markKeyOf(threadId));
    expect(expectedChatThread(threadId)).toBe(storedChat);
  });

  test("a chat this page knows the server to hold is not new again, though another tab names it", () => {
    const threadId = startChatThread();
    chatAcceptedByServer(threadId, storageOwner());
    // The same draft opened again here, and in another tab.
    markChatStartedHere(threadId);
    expect(keysKept()).not.toContain(markKeyOf(threadId));
    area.setItem(markKeyOf(threadId), "2026-01-01T00:00:00.000Z");
    expect(expectedChatThread(threadId)).toBe(storedChat);
    watchChatThreadRead(threadId)(MISSING);
    expect(isChatThreadGone(threadId)).toBe(true);
  });

  test("chats are started also where the browser keeps nothing", () => {
    const kept =
      Object.getOwnPropertyDescriptor(window, "localStorage") ??
      panic("The window has no storage to block");
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      get: () => {
        throw new DOMException("Blocked", "SecurityError");
      },
    });
    try {
      const threadId = startChatThread();
      expect(area.getItem(markKeyOf(threadId))).toBeNull();
      expect(expectedChatThread(threadId)).toBe(startsChat);
      chatAcceptedByServer(threadId, storageOwner());
      expect(expectedChatThread(threadId)).toBe(storedChat);
    } finally {
      Object.defineProperty(window, "localStorage", kept);
    }
  });

  test("the marks kept are bounded", () => {
    const newest = startChatThread();
    for (let index = 0; index < MAX_STARTED_CHATS; index += 1) {
      area.setItem(
        markKeyOf(`older-${String(index)}`),
        `2020-01-01T00:00:00.${String(index).padStart(3, "0")}Z`,
      );
    }
    startChatThread();
    expect(
      keysKept().filter((name) => name.includes("startedHere")),
    ).toHaveLength(MAX_STARTED_CHATS);
    // The oldest went first.
    expect(expectedChatThread(newest)).toBe(startsChat);
  });
});

const openRuntime = (threadId: ChatThreadId) =>
  createChatRuntime({
    approvalCeiling: UNREAD_APPROVAL_CEILING,
    activeTurnId: null,
    context: CLOUD_CHAT_SURFACE,
    initialMessages: [],
    key: { scope: "global", threadId },
    onError: () => undefined,
    onFinish: () => undefined,
    reloadThread: () => undefined,
  });
const FIRST_MESSAGE = {
  content: "Which leases end this year?",
  id: toSafeId<"chatMessage">("018f0000-0000-7000-8000-0000000000c1"),
};

describe("another account in the same tab", () => {
  test("starts without the marks and the gone chats of the one before", () => {
    const started = startChatThread();
    const gone = createChatThreadId();
    watchChatThreadRead(gone)(MISSING);
    const readLate = createChatThreadId();
    const land = watchChatThreadRead(readLate);

    assignUserStorage("user-b");
    expect(expectedChatThread(started)).toBe(storedChat);
    expect(isChatThreadGone(gone)).toBe(false);
    land(MISSING);
    expect(isChatThreadGone(readLate)).toBe(false);
  });

  test("leaves the marks of the one before to them, for when they sign in again", async () => {
    const threadId = startChatThread();
    const sent: unknown[] = [];
    serve(async (request) => {
      sent.push(await request.json());
      return Response.json({ queued: true }, { status: 202 });
    });

    releaseUserStorage();
    expect(expectedChatThread(threadId)).toBe(storedChat);
    assignUserStorage("user-b");
    expect(expectedChatThread(threadId)).toBe(storedChat);
    // However many chats the other one starts.
    for (let index = 0; index < MAX_STARTED_CHATS; index += 1) {
      area.setItem(
        markKeyOf(`theirs-${String(index)}`),
        "2099-01-01T00:00:00.000Z",
      );
    }
    startChatThread();

    releaseUserStorage();
    assignUserStorage("user-a");
    watchChatThreadRead(threadId)(MISSING);
    expect(isChatThreadGone(threadId)).toBe(false);
    const runtime = openRuntime(threadId);
    await sendThreadChatMessage(runtime, FIRST_MESSAGE);
    runtime.leave();
    expect(sent).toMatchObject([
      { forwardedProps: { expectedThread: startsChat } },
    ]);
    expect(expectedChatThread(threadId)).toBe(storedChat);
  });

  test("is not touched by a send of the one before that is answered late", async () => {
    const threadId = startChatThread();
    const posted = Promise.withResolvers<undefined>();
    const answered = Promise.withResolvers<Response>();
    serve(async () => {
      posted.resolve(undefined);
      return await answered.promise;
    });
    const runtime = openRuntime(threadId);
    const sent = sendThreadChatMessage(runtime, FIRST_MESSAGE);
    await posted.promise;

    assignUserStorage("user-b");
    markChatStartedHere(threadId);
    answered.resolve(Response.json({ queued: true }, { status: 202 }));
    await sent;
    runtime.leave();
    expect(expectedChatThread(threadId)).toBe(startsChat);

    // The one who sent it finds the chat stored.
    assignUserStorage("user-a");
    expect(expectedChatThread(threadId)).toBe(storedChat);
  });
});

describe("a document's chat", () => {
  const key = {
    entityId: "entity",
    fieldId: "field",
    userId: "user-a",
    workspaceId: "matter",
  };
  const page = {
    activeTurnApprovals: null,
    activeTurnId: null,
    attachedFiles: { fileCount: 0, files: [] },
    context: null,
    contextMatterIds: [],
    lastActivityAt: null,
    messages: [],
    model: null,
    olderCursor: null,
    reasoningEffort: null,
    runTarget: CHAT_CLOUD_RUN_TARGET,
    runTargetSource: "available",
    usedAnonymization: false,
    webSearchAvailable: false,
    webSearchEnabled: false,
  };
  const options = {
    activeOrganizationId: "org",
    hasDocxEditSurface: false,
    key,
  };

  test("found with its document is stored, though its own page was never read", async () => {
    const threadId = createChatThreadId();
    serve(({ url }) =>
      Response.json(
        url.includes("file-thread") ? { ...page, threadId } : { grants: [] },
      ),
    );
    const binding = await new QueryClient().query(
      fileChatThreadOptions(options),
    );
    expect(binding).toEqual({ threadExists: true, threadId });
    expect(expectedChatThread(threadId)).toBe(storedChat);
  });

  test("not there yet is started here, until it is stored with its document", async () => {
    const client = new QueryClient();
    let stored: string | null = null;
    serve(async (request) => {
      if (request.method === "POST") {
        ({ threadId: stored } = await request.json());
      }
      return Response.json({ ...page, threadId: stored });
    });
    const { threadExists, threadId } = await client.query(
      fileChatThreadOptions(options),
    );
    expect(threadExists).toBe(false);
    expect(expectedChatThread(threadId)).toBe(startsChat);

    await materializeFileChatThread({
      ...options,
      client,
      draftThreadId: threadId,
    });
    expect(expectedChatThread(threadId)).toBe(storedChat);
  });
});

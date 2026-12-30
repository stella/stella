import { expect, test } from "bun:test";

import { createChatCommandLedger } from "@stll/api-contract/chat-command-ledger";
import { CHAT_THREAD_EXPECTATION } from "@stll/api-contract/chat-thread-state";

import {
  createAccessTokenSource,
  createSessionStore,
  type StoredSession,
} from "@/connection/session";

import {
  continueChatTurn,
  editChatTurn,
  regenerateChatTurn,
  sendChatMessage,
} from "./chat-stream";

const SESSION: StoredSession = {
  serverUrl: "https://stella.example.com",
  issuer: "https://stella.example.com/api/auth",
  clientId:
    "https://stella.example.com/v1/mcp/oauth/mobile-client-metadata.json",
  tokenEndpoint: "https://stella.example.com/api/auth/oauth2/token",
  resource: "https://stella.example.com/v1",
  signInId: "sign-in-1",
  refreshToken: "refresh-1",
  userId: "user-1",
};
const MESSAGE_ID = "00000000-0000-7000-8000-000000000001";

const sourceOf = (capabilities: unknown) => {
  const store = createSessionStore({
    read: async () => SESSION,
    write: async () => {},
    prepareClear: async () => {},
    clear: async () => {},
  });
  return createAccessTokenSource({
    fetch: async () => Response.json(capabilities),
    initialAccess: { token: "access-0", expiresAt: Number.MAX_SAFE_INTEGER },
    now: () => 0,
    session: SESSION,
    store,
    generation: store.generation(),
  });
};

const openChat = (source: ReturnType<typeof sourceOf>) => {
  const posted: unknown[] = [];
  return {
    posted,
    thread: {
      anonymized: false,
      fetch: async (_url: string, init: { body?: string }) => {
        posted.push(JSON.parse(init.body ?? "null"));
        return await Promise.resolve(new Response("{}", { status: 503 }));
      },
      matterId: undefined,
      onEvent: () => {},
      onTurn: () => {},
      runId: "00000000-0000-7000-8000-000000000003",
      signal: new AbortController().signal,
      source,
      threadId: "00000000-0000-7000-8000-000000000002",
    },
  };
};
type Thread = ReturnType<typeof openChat>["thread"];

const commands = () =>
  createChatCommandLedger({ digest: async (content) => content });

/** Every request that starts a turn, and what it says of the thread. */
const requests = [
  {
    name: "a message",
    expected: CHAT_THREAD_EXPECTATION.new,
    post: async (thread: Thread) =>
      await sendChatMessage({
        ...thread,
        commands: commands(),
        expectedThread: CHAT_THREAD_EXPECTATION.new,
        newMessageId: MESSAGE_ID,
        onMessageId: () => {},
        text: "Hello",
      }),
  },
  {
    name: "an answer",
    expected: CHAT_THREAD_EXPECTATION.stored,
    post: async (thread: Thread) =>
      await continueChatTurn({
        ...thread,
        commands: commands(),
        continuation: {
          messageId: MESSAGE_ID,
          parentRunId: null,
          parts: [],
          resume: [],
          shownCallInputs: [],
        },
        newCommandId: "command-1",
        runTarget: undefined,
      }),
  },
  {
    name: "a retry",
    expected: CHAT_THREAD_EXPECTATION.stored,
    post: async (thread: Thread) =>
      await regenerateChatTurn({
        ...thread,
        retry: { answerId: MESSAGE_ID, messageId: MESSAGE_ID, parts: [] },
      }),
  },
  {
    name: "an edit",
    expected: CHAT_THREAD_EXPECTATION.stored,
    post: async (thread: Thread) =>
      await editChatTurn({ ...thread, messageId: MESSAGE_ID, parts: [] }),
  },
];

for (const { expected, name, post } of requests) {
  test(`${name} says what the phone knows of the thread once the server takes that`, async () => {
    const source = sourceOf({ requestFields: ["chat.expectedThread"] });
    const { posted, thread } = openChat(source);

    // Not read yet, so left out.
    await post(thread);
    const unread = posted.at(-1);
    expect(JSON.stringify(unread)).toContain(MESSAGE_ID);
    expect(JSON.stringify(unread)).not.toContain("expectedThread");

    await source.requestFields.read();
    await post(thread);
    expect(posted.at(-1)).toMatchObject({
      forwardedProps: { expectedThread: expected },
      data: { expectedThread: expected },
    });
  });

  test(`${name} leaves that out for a server that does not name it`, async () => {
    const source = sourceOf({ emailOtp: true });
    await source.requestFields.read();
    const { posted, thread } = openChat(source);
    await post(thread);
    expect(posted.length).toBeGreaterThan(0);
    expect(JSON.stringify(posted)).toContain(MESSAGE_ID);
    expect(JSON.stringify(posted)).not.toContain("expectedThread");
  });
}

for (const { capabilities, server } of [
  { capabilities: null, server: "a server whose fields are not read yet" },
  { capabilities: { emailOtp: true }, server: "a server that names no fields" },
  {
    capabilities: { requestFields: ["chat.expectedThread"] },
    server: "a server that names other fields",
  },
]) {
  test(`an answer names the calls whose card showed what they send to ${server}`, async () => {
    const source = sourceOf(capabilities);
    if (capabilities !== null) {
      await source.requestFields.read();
    }
    const { posted, thread } = openChat(source);
    await continueChatTurn({
      ...thread,
      commands: commands(),
      continuation: {
        messageId: MESSAGE_ID,
        parentRunId: null,
        parts: [],
        resume: [],
        shownCallInputs: ["call-1"],
      },
      newCommandId: "command-1",
      runTarget: undefined,
    });
    expect(posted.length).toBeGreaterThan(0);
    for (const body of posted) {
      expect(body).toMatchObject({
        forwardedProps: { shownCallInputs: ["call-1"] },
        data: { shownCallInputs: ["call-1"] },
      });
    }
  });
}

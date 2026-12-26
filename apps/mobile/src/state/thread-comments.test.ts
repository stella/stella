import { Result } from "better-result";
import { expect, test } from "bun:test";

import type { Fetch } from "@/connection/http";
import {
  createAccessTokenSource,
  createSessionStore,
  type StoredSession,
} from "@/connection/session";

import { createPutIntent } from "./api-request";
import { createThreadComment } from "./thread-comments";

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

const sourceFor = (fetch: Fetch) => {
  const store = createSessionStore({
    read: async () => SESSION,
    write: async () => {},
    prepareClear: async () => {},
    clear: async () => {},
  });
  return createAccessTokenSource({
    fetch,
    initialAccess: { token: "access-0", expiresAt: Number.MAX_SAFE_INTEGER },
    now: () => 0,
    session: SESSION,
    store,
    generation: store.generation(),
  });
};

const CONTENT = {
  body: "@Eva Nova please look",
  mentions: [{ userId: "eva", start: 0, end: 9 }],
};

test("a comment that shares the chat is one request of its own kind, stored once however often it is sent", async () => {
  const sent: { path: string; body: unknown; key: string | null }[] = [];
  let reachable = false;
  const fetch: Fetch = async (input, init) => {
    const request = new Request(input, init);
    sent.push({
      path: new URL(request.url).pathname,
      body: await request.json(),
      key: request.headers.get("Idempotency-Key"),
    });
    return reachable
      ? Response.json({ id: "comment-1" })
      : new Response(null, { status: 503 });
  };
  const target = { fetch, source: sourceFor(fetch), threadId: "thread-1" };
  const intent = createPutIntent(() => crypto.randomUUID());
  const write = async (shareWith: readonly string[]) =>
    await createThreadComment(target, {
      content: CONTENT,
      intent,
      messageId: "message-1",
      shareWith,
    });

  expect(Result.isError(await write(["eva"]))).toBe(true);
  reachable = true;
  expect(Result.isOk(await write(["eva"]))).toBe(true);
  expect(Result.isOk(await write([]))).toBe(true);

  const [failed, stored, plain] = sent;
  expect(stored).toEqual({
    path: "/v1/chat/threads/thread-1/shares/messages/message-1/comments",
    body: { ...CONTENT, shareWith: ["eva"] },
    key: expect.any(String),
  });
  expect(failed).toEqual(stored);
  expect(plain).toMatchObject({
    path: "/v1/chat/threads/thread-1/messages/message-1/comments",
    body: CONTENT,
  });
  expect(plain?.key).not.toBe(stored?.key);
});

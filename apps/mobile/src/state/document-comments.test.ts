import { expect, test } from "bun:test";

import type { Fetch } from "@/connection/http";
import {
  createAccessTokenSource,
  createSessionStore,
} from "@/connection/session";
import type { StoredSession } from "@/connection/session";

import { sendCommentMentions } from "./document-comments";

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

const send = async (respond: () => Response) => {
  const calls: unknown[] = [];
  const fetch: Fetch = async (input, init) => {
    calls.push({
      url: input,
      method: init?.method,
      body: await new Response(init?.body).json(),
    });
    return respond();
  };
  const store = createSessionStore({
    read: async () => SESSION,
    write: async () => {},
    prepareClear: async () => {},
    clear: async () => {},
  });
  const result = await sendCommentMentions({
    commentId: 7,
    fetch,
    mentions: [{ label: "@Eva Nova", userId: "eva" }],
    sessionId: "session-1",
    source: createAccessTokenSource({
      fetch,
      initialAccess: { token: "access-0", expiresAt: Number.MAX_SAFE_INTEGER },
      now: () => 0,
      session: SESSION,
      generation: store.generation(),
      store,
    }),
    workspaceId: "matter/1",
  });
  return { calls, result };
};

test("whom a document's comment names goes with the edit the comment was written in", async () => {
  const { calls, result } = await send(() => Response.json({ kept: true }));
  expect(result.isOk()).toBe(true);
  expect(calls).toEqual([
    {
      url: "https://stella.example.com/v1/entities/matter%2F1/comment-mentions",
      method: "POST",
      body: {
        commentId: 7,
        holder: { type: "session", sessionId: "session-1" },
        mentions: [{ label: "@Eva Nova", userId: "eva" }],
      },
    },
  ]);
});

test("a refusal is told apart from names that were kept", async () => {
  const { result } = await send(() =>
    Response.json(
      { code: "comment_mention_document_closed", message: "Closed" },
      { status: 409 },
    ),
  );
  expect(result.isErr()).toBe(true);
});

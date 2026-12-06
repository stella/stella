import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import type {
  ChatThreadAccess,
  ChatThreadAuthorship,
} from "@stll/api-contract/chat-thread-shares";

import type { Fetch } from "@/connection/http";
import {
  createAccessTokenSource,
  createSessionStore,
  type StoredSession,
} from "@/connection/session";

import {
  chatThreadAccessSchema,
  chatThreadAuthorshipSchema,
  continueInOwnChat,
} from "./chat-thread-shares";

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

const OWNER = {
  type: "member",
  id: "user-2",
  name: "Petra Harbrook",
  image: null,
} as const;

describe("how a reader reaches a thread", () => {
  test("reads a share through a colleague or a matter, and a share by someone who left", () => {
    const accesses: ChatThreadAccess[] = [
      { type: "owner", sharing: "private" },
      { type: "owner", sharing: "shared" },
      { type: "participant", role: "view", owner: OWNER, via: "member" },
      {
        type: "participant",
        role: "cowork",
        owner: { type: "former_member", id: "user-3" },
        via: "matter",
      },
    ];
    for (const access of accesses) {
      expect(v.parse(chatThreadAccessSchema, access)).toEqual(access);
    }
  });

  test("refuses a role or a share this build does not know, rather than guessing", () => {
    for (const access of [
      { type: "participant", role: "edit", owner: OWNER, via: "member" },
      { type: "participant", role: "view", owner: OWNER, via: "team" },
      { type: "guest" },
    ]) {
      expect(v.is(chatThreadAccessSchema, access)).toBe(false);
    }
  });

  test("reads who wrote each message of a shared page", () => {
    const authorship: ChatThreadAuthorship = {
      type: "shared",
      owner: OWNER,
      authors: [
        { messageId: "m1", author: OWNER, rewrite: null },
        {
          messageId: "m2",
          author: OWNER,
          rewrite: {
            rewriteId: "r1",
            kind: "edit",
            editor: null,
            editedAt: "2026-12-01T09:00:00.000Z",
          },
        },
      ],
    };
    expect(v.parse(chatThreadAuthorshipSchema, authorship)).toEqual(authorship);
  });
});

describe("continuing a shared chat in the reader's own", () => {
  test("asks for the copy under the id the phone picked, naming the chat's matter", async () => {
    const calls: { url: string; method: string; body: unknown }[] = [];
    const fetch: Fetch = async (input, init) => {
      calls.push({
        url: input,
        method: init?.method ?? "GET",
        body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
      });
      return Response.json({
        status: "ready",
        threadId: "copy-1",
        title: "Lease review",
      });
    };
    const copy = await continueInOwnChat({
      fetch,
      matterId: "matter 1",
      newThreadId: "copy-1",
      source: sourceFor(fetch),
      threadId: "t 1",
    });
    expect(copy.isOk() ? copy.value : copy.error._tag).toEqual({
      threadId: "copy-1",
      title: "Lease review",
    });
    expect(calls).toEqual([
      {
        url: "https://stella.example.com/v1/chat/threads/t%201/fork?workspaceId=matter%201",
        method: "POST",
        body: { newThreadId: "copy-1" },
      },
    ]);
  });

  test("says the copy failed when the server refuses it", async () => {
    const fetch: Fetch = async () =>
      Response.json({ error: "not_found" }, { status: 404 });
    const copy = await continueInOwnChat({
      fetch,
      matterId: undefined,
      newThreadId: "copy-1",
      source: sourceFor(fetch),
      threadId: "t1",
    });
    expect(copy.isOk() ? copy.value : copy.error._tag).toBe("ApiRequestError");
  });
});

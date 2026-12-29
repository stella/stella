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

import { ApiRequestError } from "./api-request";
import { sendRefusal } from "./chat-attachments";
import {
  changeChatThreadShares,
  chatThreadAccessSchema,
  chatThreadAuthorshipSchema,
  chatThreadPersonOf,
  type ChatThreadShareChange,
  continueInOwnChat,
  namedPeople,
  readChatThreadShares,
  sharedChatRefusalOf,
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
      type: "members",
      owner: OWNER,
      authors: [
        { messageId: "m1", author: OWNER, edit: null, rewrite: null },
        {
          messageId: "m2",
          author: OWNER,
          edit: {
            rewriteId: "r1",
            editor: null,
            editedAt: "2026-12-01T09:00:00.000Z",
          },
          rewrite: {
            rewriteId: "r2",
            kind: "regenerate",
            editor: OWNER,
            editedAt: "2026-12-01T09:05:00.000Z",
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

describe("managing who can read a chat", () => {
  test("reads the owner's shares, a matter share included", async () => {
    const fetch: Fetch = async () =>
      Response.json({
        requiredMatters: {
          visible: [{ id: "matter-1", name: "Lease", color: null }],
          unavailableCount: 1,
        },
        participants: [
          {
            userId: "user-2",
            name: "Petra Harbrook",
            email: "petra@example.com",
            role: "cowork",
            invitedByUserId: "user-1",
            createdAt: "2026-12-01T08:00:00.000Z",
          },
        ],
        matterShare: {
          workspaceId: "matter-1",
          role: "view",
          invitedByUserId: "user-1",
          createdAt: "2026-12-01T08:00:00.000Z",
        },
      });
    const shares = await readChatThreadShares({
      fetch,
      matterId: "matter-1",
      source: sourceFor(fetch),
      threadId: "t1",
    });
    expect(shares.isOk() ? shares.value : shares.error._tag).toEqual({
      requiredMatters: {
        visible: [{ id: "matter-1", name: "Lease", color: null }],
        unavailableCount: 1,
      },
      participants: [
        {
          userId: "user-2",
          name: "Petra Harbrook",
          email: "petra@example.com",
          role: "cowork",
        },
      ],
      matterShare: { workspaceId: "matter-1", role: "view" },
    });
  });

  test("an earlier response leaves the matter audience unknown", async () => {
    const fetch: Fetch = async () =>
      Response.json({ participants: [], matterShare: null });
    const result = await readChatThreadShares({
      fetch,
      matterId: "matter-1",
      source: sourceFor(fetch),
      threadId: "t1",
    });
    expect(
      result.isOk() ? result.value.requiredMatters : result.error._tag,
    ).toBeUndefined();
  });

  test("sends each change to its own route, naming the chat's matter", async () => {
    const calls: string[] = [];
    const fetch: Fetch = async (input, init) => {
      const body = typeof init?.body === "string" ? init.body : "-";
      calls.push(`${init?.method ?? "GET"} ${input} ${body}`);
      return Response.json({});
    };
    const changes: ChatThreadShareChange[] = [
      { type: "addMember", userId: "user-2", role: "view" },
      { type: "changeMemberRole", userId: "user-2", role: "cowork" },
      { type: "removeMember", userId: "user-2" },
      { type: "shareWithMatter", role: "cowork" },
      { type: "stopSharingWithMatter" },
      { type: "leave" },
    ];
    for (const change of changes) {
      const done = await changeChatThreadShares({
        change,
        fetch,
        matterId: "matter-1",
        source: sourceFor(fetch),
        threadId: "t1",
      });
      expect(done.isOk()).toBe(true);
    }
    const base = "https://stella.example.com/v1/chat/threads/t1";
    const scope = "?workspaceId=matter-1";
    expect(calls).toEqual([
      `POST ${base}/shares${scope} {"userId":"user-2","role":"view"}`,
      `PATCH ${base}/shares/members/user-2${scope} {"role":"cowork"}`,
      `DELETE ${base}/shares/members/user-2${scope} -`,
      `PUT ${base}/shares/matter${scope} {"role":"cowork"}`,
      `DELETE ${base}/shares/matter${scope} -`,
      `DELETE ${base}/shares/me${scope} -`,
    ]);
  });
});

describe("a shared chat's refusals", () => {
  const refused = (code: string | undefined, refusal?: unknown) =>
    new ApiRequestError({ message: "refused", status: 400, code, refusal });

  test("names the matters a colleague cannot open", () => {
    expect(
      sharedChatRefusalOf(
        refused("chat_share_invitee_lacks_matter_access", {
          code: "chat_share_invitee_lacks_matter_access",
          matters: [{ id: "m2", name: "Kupní smlouva" }],
        }),
      ),
    ).toEqual({
      type: "shared-chat",
      code: "chat_share_invitee_lacks_matter_access",
      matters: ["Kupní smlouva"],
    });
  });

  test("takes a sender's full queue as a shared chat's refusal, and anything else as none", () => {
    expect(sharedChatRefusalOf(refused("chat_queue_sender_full"))).toEqual({
      type: "shared-chat",
      code: "chat_queue_sender_full",
      matters: [],
    });
    expect(sharedChatRefusalOf(refused("some_other_code"))).toBeNull();
    expect(sharedChatRefusalOf(refused(undefined))).toBeNull();
  });

  test("tells a refused send apart from a plain failure", () => {
    expect(
      sendRefusal(
        { error: refused("chat_share_view_only"), undelivered: "not_sent" },
        false,
      ),
    ).toEqual({
      type: "shared-chat",
      code: "chat_share_view_only",
      matters: [],
    });
    expect(
      sendRefusal(
        { error: refused(undefined), undelivered: "not_sent" },
        false,
      ),
    ).toBe("failed");
  });
});

describe("who a shared chat names", () => {
  const petra = {
    type: "member",
    id: "user-2",
    name: "Petra Harbrook",
    image: null,
  } as const;
  const named = namedPeople(new Map(), {
    type: "members",
    owner: petra,
    authors: [
      {
        messageId: "m1",
        author: { type: "former_member", id: "user-9" },
        edit: null,
        rewrite: null,
      },
    ],
  });

  test("names a member as the organization lists them first", () => {
    expect(
      chatThreadPersonOf({
        members: [
          {
            userId: "user-2",
            name: "Petra Harbrook-Nová",
            email: "petra@example.com",
            image: null,
          },
        ],
        named,
        userId: "user-2",
      }),
    ).toEqual({
      type: "member",
      id: "user-2",
      name: "Petra Harbrook-Nová",
      image: null,
    });
  });

  test("falls back on the chat's own pages when the organization's list cannot be read", () => {
    expect(
      chatThreadPersonOf({ members: null, named, userId: "user-2" }),
    ).toEqual(petra);
    expect(
      chatThreadPersonOf({ members: null, named, userId: "user-3" }),
    ).toBeUndefined();
  });

  test("takes someone the read list does not hold for someone who left", () => {
    expect(
      chatThreadPersonOf({ members: [], named, userId: "user-3" }),
    ).toEqual({ type: "former_member", id: "user-3" });
  });

  test("believes a page that says someone left over the list read before it", () => {
    expect(
      chatThreadPersonOf({
        members: [
          {
            userId: "user-9",
            name: "Jana Svobodová",
            email: "jana@example.com",
            image: null,
          },
        ],
        named,
        userId: "user-9",
      }),
    ).toEqual({ type: "former_member", id: "user-9" });
  });

  test("keeps everyone earlier pages named, a private read adding no one", () => {
    expect(namedPeople(named, { type: "owner" })).toBe(named);
    expect([...named.keys()].toSorted()).toEqual(["user-2", "user-9"]);
  });
});

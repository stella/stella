import { describe, expect, test } from "bun:test";

import type { Fetch } from "@/connection/http";
import {
  createAccessTokenSource,
  createSessionStore,
  type StoredSession,
} from "@/connection/session";

import { createPutIntent, needsConsent } from "./api-request";
import {
  createMatter,
  listMatters,
  listMemberCandidates,
  newMatterMembers,
} from "./matters";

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

const MATTER = {
  id: "matter-1",
  name: "Novák v. Svoboda",
  reference: "2026/014",
  lastActivityAt: "2026-10-20T09:30:00.000Z",
  client: { id: "contact-1", displayName: "Novák" },
  // Fields the app does not show ride along and are ignored.
  openTaskCount: 3,
};

/** A server whose matters route answers with `respond`, and whose token endpoint mints numbered tokens. */
const server = (respond: (token: string) => Response) => {
  const calls: string[] = [];
  let minted = 0;
  const fetch: Fetch = async (input, init) => {
    if (input === SESSION.tokenEndpoint) {
      minted += 1;
      calls.push(`token`);
      return Response.json({
        access_token: `access-${minted}`,
        expires_in: 900,
        refresh_token: `refresh-${minted + 1}`,
        token_type: "Bearer",
      });
    }
    const token = new Headers(init?.headers).get("authorization") ?? "";
    calls.push(`${input} ${token}`);
    return respond(token.replace(/^Bearer /u, ""));
  };
  return { fetch, calls };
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
    generation: store.generation(),
    store,
  });
};

const outcome = async (fetch: Fetch) => {
  const result = await listMatters({ fetch, source: sourceFor(fetch) });
  return result.isOk() ? result.value : result.error._tag;
};

describe("listing matters", () => {
  test("reads the REST route with the held token and keeps the fields it shows", async () => {
    const { fetch, calls } = server(() =>
      Response.json({ workspaces: [MATTER] }),
    );
    expect(await outcome(fetch)).toEqual([
      {
        id: "matter-1",
        name: "Novák v. Svoboda",
        reference: "2026/014",
        lastActivityAt: "2026-10-20T09:30:00.000Z",
        client: { id: "contact-1", displayName: "Novák" },
      },
    ]);
    expect(calls).toEqual([
      "https://stella.example.com/v1/workspaces Bearer access-0",
    ]);
  });

  test("a rejected token is replaced once, then the server's answer stands", async () => {
    const retried = server((token) =>
      token === "access-0"
        ? new Response(null, { status: 401 })
        : Response.json({ workspaces: [] }),
    );
    expect(await outcome(retried.fetch)).toEqual([]);
    expect(retried.calls).toEqual([
      "https://stella.example.com/v1/workspaces Bearer access-0",
      "token",
      "https://stella.example.com/v1/workspaces Bearer access-1",
    ]);

    const refused = server(() => new Response(null, { status: 401 }));
    expect(await outcome(refused.fetch)).toBe("ApiRequestError");
    expect(refused.calls).toHaveLength(3);
  });

  test("a response in a shape this build cannot read is an error, not an empty list", async () => {
    const { fetch } = server(() => Response.json({ workspaces: [{ id: 7 }] }));
    expect(await outcome(fetch)).toBe("ApiRequestError");
  });

  test("the archived ones come from the same route, filtered by status", async () => {
    const { fetch, calls } = server(() =>
      Response.json({ workspaces: [MATTER] }),
    );
    const archived = await listMatters({
      fetch,
      source: sourceFor(fetch),
      status: "archived",
    });
    expect(archived.isOk() ? archived.value.map(({ id }) => id) : []).toEqual([
      "matter-1",
    ]);
    expect(calls).toEqual([
      "https://stella.example.com/v1/workspaces?status=archived Bearer access-0",
    ]);
  });
});

describe("opening a matter", () => {
  test("opens the matter under the id the server mints, keyed by the app's request", async () => {
    const bodies: unknown[] = [];
    const keys: (string | null)[] = [];
    const { fetch, calls } = server(() => Response.json({ id: "matter-9" }));
    const recording: Fetch = async (input, init) => {
      if (init?.method === "PUT" && typeof init.body === "string") {
        bodies.push(JSON.parse(init.body));
        keys.push(new Headers(init.headers).get("Idempotency-Key"));
      }
      return await fetch(input, init);
    };
    const created = await createMatter({
      clientId: null,
      fetch: recording,
      memberUserIds: ["user-2"],
      name: "Harbor lease renewal",
      intent: createPutIntent(() => "request-9"),
      source: sourceFor(recording),
    });
    expect(created.isOk() ? created.value : created.error).toBe("matter-9");
    expect(calls).toEqual([
      "https://stella.example.com/v1/workspaces Bearer access-0",
    ]);
    expect(keys).toEqual(["request-9"]);
    // Without a client the matter is personal: no one else is sent. The
    // server names the documents column.
    expect(bodies).toEqual([{ name: "Harbor lease renewal" }]);
  });

  test("a client matter carries its client and the people it is shared with", async () => {
    const bodies: unknown[] = [];
    const { fetch } = server(() => Response.json({ id: "matter-9" }));
    const recording: Fetch = async (input, init) => {
      if (init?.method === "PUT" && typeof init.body === "string") {
        bodies.push(JSON.parse(init.body));
      }
      return await fetch(input, init);
    };
    const open = async (memberUserIds: readonly string[]) =>
      await createMatter({
        clientId: "contact-1",
        fetch: recording,
        memberUserIds,
        name: "Harbor lease renewal",
        intent: createPutIntent(() => "request-9"),
        source: sourceFor(recording),
      });
    await open(["user-2", "user-3"]);
    await open([]);
    expect(bodies).toEqual([
      {
        clientId: "contact-1",
        memberUserIds: ["user-2", "user-3"],
        name: "Harbor lease renewal",
      },
      {
        clientId: "contact-1",
        name: "Harbor lease renewal",
      },
    ]);
  });

  test("a sign-in without the write scope asks for consent", async () => {
    const { fetch } = server(
      () =>
        new Response(null, {
          status: 403,
          headers: { "WWW-Authenticate": 'Bearer error="insufficient_scope"' },
        }),
    );
    const created = await createMatter({
      clientId: null,
      fetch,
      memberUserIds: [],
      name: "Harbor lease renewal",
      intent: createPutIntent(() => "request-9"),
      source: sourceFor(fetch),
    });
    expect(created.isErr() && needsConsent(created.error)).toBe(true);
  });
});

describe("who a new matter is shared with", () => {
  const chosen = new Set(["user-1", "user-2", "user-3"]);

  test("everyone chosen but the creator, who is on every matter they open", () => {
    expect(
      newMatterMembers({ chosen, clientId: "contact-1", creatorId: "user-1" }),
    ).toEqual(["user-2", "user-3"]);
  });

  test("no one on a personal matter, whoever was chosen before the client was cleared", () => {
    expect(
      newMatterMembers({ chosen, clientId: null, creatorId: "user-1" }),
    ).toEqual([]);
  });
});

describe("the people a matter can be shared with", () => {
  test("reads the organization's members from their own route", async () => {
    const { fetch, calls } = server(() =>
      Response.json({
        members: [
          {
            userId: "user-2",
            name: "Eva Dvořáková",
            email: "eva@example.com",
            image: null,
          },
        ],
      }),
    );
    const members = await listMemberCandidates({
      fetch,
      source: sourceFor(fetch),
    });
    expect(members.isOk() ? members.value : members.error).toEqual([
      {
        userId: "user-2",
        name: "Eva Dvořáková",
        email: "eva@example.com",
        image: null,
      },
    ]);
    expect(calls).toEqual([
      "https://stella.example.com/v1/workspaces/member-candidates Bearer access-0",
    ]);
  });
});

test("member selection order cannot turn a matter retry into another create", async () => {
  let sequence = 0;
  const intent = createPutIntent(() => String(++sequence));
  const keys: (string | null)[] = [];
  const bodies: unknown[] = [];
  const fetch: Fetch = async (_url, init) => {
    keys.push(new Headers(init?.headers).get("Idempotency-Key"));
    bodies.push(init?.body);
    return new Response(null, { status: 503 });
  };
  const input = {
    intent,
    fetch,
    source: sourceFor(fetch),
    name: "Appeal",
    clientId: "client",
  };
  await createMatter({ ...input, memberUserIds: ["a", "b"] });
  await createMatter({ ...input, memberUserIds: ["b", "a"] });
  expect(keys).toEqual(["1", "1"]);
  expect(bodies.at(1)).toEqual(bodies.at(0));
});

import {
  InfiniteQueryObserver,
  QueryClient,
  QueryObserver,
} from "@tanstack/react-query";
import { isRedirect } from "@tanstack/react-router";
import { afterAll, describe, expect } from "bun:test";
import { readFileSync } from "node:fs";
import nodePath from "node:path";
import { setImmediate as nextMacrotask } from "node:timers/promises";

import { requestTest as test } from "@stll/start-runtime/test-request";

import { memberSessionFor } from "@/lib/account/auth-session.test-fixtures";

// The network these reads go to: the signed-in member (or nobody) answers.
let signedIn: string | null = "member-a";
let activeOrganizationId = "org-x";
const threadListRequests: (string | null)[] = [];
/** The member the server found for each member read, answered on `release`. */
const memberReads: { asked: string | null; release: () => void }[] = [];

const ROLE_OF: Record<string, string> = {
  "member-a": "owner",
  "member-b": "member",
};

const sessionBody = () => {
  const member = signedIn;
  return member === null
    ? null
    : {
        session: { userId: member, activeOrganizationId },
        user: { id: member, email: "member@example.test", name: "" },
      };
};

const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    await Promise.resolve();
    if (url.pathname.endsWith("/api/auth/get-session")) {
      return Response.json(sessionBody());
    }
    if (url.pathname.endsWith("/organization/get-active-member-role")) {
      return Response.json({ role: ROLE_OF[signedIn ?? ""] ?? null });
    }
    if (url.pathname.endsWith("/organization/get-active-member")) {
      const asked = signedIn;
      const answer = Promise.withResolvers<Response>();
      const response =
        asked === null
          ? Response.json(null, { status: 401 })
          : Response.json({ role: ROLE_OF[asked], billingAccess: true });
      memberReads.push({
        asked,
        release: () => {
          answer.resolve(response);
        },
      });
      return await answer.promise;
    }
    if (url.pathname === "/v1/chat/threads") {
      threadListRequests.push(signedIn);
      return Response.json({
        global: [{ id: "thread", title: "Notes" }],
        workspaces: [],
        nextCursor: null,
      });
    }
    return Response.json(null, { status: 404 });
  },
  { preconnect: () => undefined },
);

const { activeMemberOptions, refreshAuthQueries, roleOptions } =
  await import("@/lib/auth-queries");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { groupedChatThreadsOptions } =
  await import("@/features/chat/grouped-threads-query");
const { clientKeyedState } = await import("@/lib/account/query-client-state");
const { isAuthFlowPathname } = await import("@/lib/redirect");
const {
  installSessionCacheGuard,
  isCurrentDocumentSession,
  requireFreshDocument,
  resetAuthTransition,
  showMemberPage,
  signOutOfTab,
} = await import("@/lib/session-cache-guard");

afterAll(() => {
  globalThis.fetch = originalFetch;
});

const threadsOptions = groupedChatThreadsOptions({
  activeOrganizationId: "org-x",
  userId: "member-a",
});

/** A client as the app builds it, with a page on screen and a record of the
 *  document loads it asks for. */
const createClient = (
  page: string,
  { answer = "leave" }: { answer?: "leave" | "stay" } = {},
) => {
  const queryClient = new QueryClient();
  const reloads: string[] = [];
  /** The page each load names as the one to come back to. */
  const shownPages: (string | undefined)[] = [];
  /** Who each load says the next document is for. */
  const loadedFor: string[] = [];
  const location = { pathname: page };
  installSessionCacheGuard(queryClient, {
    isAuthFlowPage: () => isAuthFlowPathname(location.pathname),
    reloadDocument: (nextFor) => {
      reloads.push(location.pathname);
      loadedFor.push(nextFor);
    },
    reloadDocumentAt: (href, { shown, onStay, nextFor }) => {
      reloads.push(href);
      shownPages.push(shown);
      loadedFor.push(nextFor);
      if (answer === "stay") {
        onStay();
      }
    },
  });
  return { queryClient, reloads, shownPages, loadedFor, location };
};

/** What a sidebar shows first for the list (the cached pages, if any), then
 *  the read it makes when there are none. */
const readThreads = async (queryClient: QueryClient) => {
  const shownFirst = JSON.stringify(
    queryClient.getQueryData(threadsOptions.queryKey)?.pages ?? null,
  );
  await queryClient.infiniteQuery(threadsOptions);
  return shownFirst;
};

const cachedKeys = (queryClient: QueryClient) =>
  queryClient
    .getQueryCache()
    .getAll()
    .map((query) => JSON.stringify(query.queryKey))
    .toSorted();

const SESSION_ONLY = [JSON.stringify(["session"])];

test("document actions require the successfully cached member to match the just-read identity", () => {
  const queryClient = new QueryClient();
  expect(isCurrentDocumentSession(queryClient, "member-a")).toBe(true);
  queryClient.setQueryData(
    sessionOptions.queryKey,
    memberSessionFor({ userId: "member-a", locale: "en" }),
  );
  expect(isCurrentDocumentSession(queryClient, "member-a")).toBe(true);
  expect(isCurrentDocumentSession(queryClient, "member-b")).toBe(false);
  expect(isCurrentDocumentSession(queryClient, null)).toBe(false);
  queryClient.clear();
});

/** Signs `member` in the way every sign-in step does, from the sign-in page. */
const signInAs = async (
  client: ReturnType<typeof createClient>,
  member: string,
) => {
  signedIn = null;
  client.location.pathname = "/auth";
  await refreshAuthQueries(client.queryClient);
  signedIn = member;
  client.location.pathname = "/auth/otp";
  await refreshAuthQueries(client.queryClient);
};

/** What the next navigation's root guard does: `"stay"`, or `"pending"` while
 *  the page loads as a new document. */
const nextNavigation = async (
  queryClient: QueryClient,
  location: { pathname: string; hash?: string },
) => {
  const hash = location.hash ?? "";
  const guard = requireFreshDocument({
    queryClient,
    location: {
      pathname: location.pathname,
      publicHref: `${location.pathname}${hash === "" ? "" : `#${hash}`}`,
    },
  });
  let result: unknown = "pending";
  void (async () => {
    try {
      await guard;
      result = "stay";
    } catch (error: unknown) {
      result = error;
    }
  })();
  for (let i = 0; i < 4; i += 1) {
    await Promise.resolve();
  }
  return result;
};

/** The client with member-a's reads cached. */
const clientWithMemberA = async (page: string) => {
  signedIn = "member-a";
  activeOrganizationId = "org-x";
  const client = createClient(page);
  await client.queryClient.query(sessionOptions);
  await client.queryClient.query(roleOptions);
  await readThreads(client.queryClient);
  return client;
};

describe("sign-in and the client cache", () => {
  test("a different member signing in starts with an empty client cache", async () => {
    threadListRequests.length = 0;
    const client = await clientWithMemberA("/chat");

    // The session changes to member-b.
    await signInAs(client, "member-b");

    expect(cachedKeys(client.queryClient)).toEqual(SESSION_ONLY);
    expect(client.reloads).toEqual([]);
    expect((await client.queryClient.query(sessionOptions))?.user.id).toBe(
      "member-b",
    );
    // The role is read again for the member now signed in.
    expect(await client.queryClient.query(roleOptions)).toBe("member");

    // The first page after the sign-in steps loads as a new document; the
    // steps in between do not.
    expect(
      await nextNavigation(client.queryClient, {
        pathname: "/auth/organization",
      }),
    ).toBe("stay");
    client.reloads.length = 0;
    expect(
      await nextNavigation(client.queryClient, { pathname: "/chat" }),
    ).toBe("pending");
    expect(client.reloads).toEqual(["/chat"]);

    // The next list read starts from nothing cached and asks the server.
    expect(await readThreads(client.queryClient)).toBe("null");
    expect(threadListRequests).toEqual(["member-a", "member-b"]);
  });

  test("a different member's session read outside the sign-in pages reloads with only the session cached", async () => {
    const client = await clientWithMemberA("/chat");

    signedIn = "member-b";
    await client.queryClient.refetchQueries({
      queryKey: sessionOptions.queryKey,
    });

    expect(client.reloads).toEqual(["/chat"]);
    expect(cachedKeys(client.queryClient)).toEqual(SESSION_ONLY);
    client.reloads.length = 0;
    expect(
      await nextNavigation(client.queryClient, { pathname: "/chat" }),
    ).toBe("pending");
    expect(client.reloads).toEqual(["/chat"]);
    expect(client.loadedFor).toEqual(["another-person", "another-person"]);
  });

  test("whoever stays with unsaved work keeps the page they had, and only that one", async () => {
    signedIn = "member-a";
    const client = createClient("/chat", { answer: "stay" });
    await refreshAuthQueries(client.queryClient);
    expect(
      await nextNavigation(client.queryClient, { pathname: "/chat" }),
    ).toBe("stay");
    await signInAs(client, "member-b");
    client.reloads.length = 0;

    const goOn = async () =>
      await nextNavigation(client.queryClient, { pathname: "/workspaces" });
    const kept = await goOn();
    expect(isRedirect(kept) ? kept.options : kept).toMatchObject({
      href: "/chat",
      replace: true,
    });
    expect(
      await nextNavigation(client.queryClient, { pathname: "/chat" }),
    ).toBe("stay");
    await goOn();
    expect(client.reloads).toEqual(["/workspaces", "/workspaces"]);
    expect(client.shownPages).toEqual(["/chat", "/chat"]);
  });

  test("a page named with a fragment reloads at that address", async () => {
    const client = await clientWithMemberA("/chat");
    await signInAs(client, "member-b");

    expect(
      await nextNavigation(client.queryClient, {
        pathname: "/workspaces/ws-1",
        hash: "notes",
      }),
    ).toBe("pending");
    expect(client.reloads).toEqual(["/workspaces/ws-1#notes"]);
  });

  test("signing back in as the first member starts over again", async () => {
    const client = await clientWithMemberA("/chat");
    await signInAs(client, "member-b");
    await readThreads(client.queryClient);
    expect(cachedKeys(client.queryClient)).not.toEqual(SESSION_ONLY);

    await signInAs(client, "member-a");

    expect(cachedKeys(client.queryClient)).toEqual(SESSION_ONLY);
    expect(await client.queryClient.query(roleOptions)).toBe("owner");
  });

  test("the same member signing in again keeps working with their cache", async () => {
    const client = await clientWithMemberA("/chat");

    await signInAs(client, "member-a");

    expect(client.reloads).toEqual([]);
    expect(
      client.queryClient
        .getQueryCache()
        .find({ queryKey: threadsOptions.queryKey })?.state.data,
    ).toBeDefined();
    expect(await client.queryClient.query(roleOptions)).toBe("owner");
    expect(
      await nextNavigation(client.queryClient, { pathname: "/chat" }),
    ).toBe("stay");
  });

  test("the first sign-in in a page changes nothing", async () => {
    signedIn = null;
    const client = createClient("/auth");
    await client.queryClient.query(sessionOptions);
    signedIn = "member-a";
    client.location.pathname = "/auth/otp";
    await refreshAuthQueries(client.queryClient);

    expect(client.reloads).toEqual([]);
    expect((await client.queryClient.query(sessionOptions))?.user.id).toBe(
      "member-a",
    );
    expect(
      await nextNavigation(client.queryClient, { pathname: "/chat" }),
    ).toBe("stay");
  });

  test("the first page after signing in keeps the reads its loaders started", async () => {
    // A signed-out visitor opens a member page and is sent to sign in.
    signedIn = null;
    const client = createClient("/workspaces");
    await client.queryClient.query(sessionOptions);
    client.location.pathname = "/auth/otp";
    signedIn = "member-a";
    await refreshAuthQueries(client.queryClient);

    // The destination's loader starts its read, then the member frame mounts
    // for the visitor now signed in, as the frame host does on first show.
    client.location.pathname = "/workspaces";
    const response = Promise.withResolvers<string>();
    const loaderRead = client.queryClient.query({
      queryKey: ["workspaces", "org-x"],
      queryFn: async () => await response.promise,
    });
    await resetAuthTransition(client.queryClient, "member:member-a:org-x");
    response.resolve("matters");

    expect(await loaderRead).toBe("matters");
  });
});

describe("a member's page on screen when the session ends", () => {
  const MEMBER_PAGE = { userId: "member-a", organizationId: "org-x" };

  /** Member A's page, reading its threads and role; the matters list is
   *  cached from a page before it. */
  const clientWithOpenPage = async () => {
    const client = await clientWithMemberA("/chat");
    const { queryClient } = client;
    queryClient.setQueryData(["matters"], ["Matter"]);
    const reads = [
      new InfiniteQueryObserver(queryClient, threadsOptions),
      new QueryObserver(queryClient, roleOptions),
    ];
    const stops = reads.map((read) => read.subscribe(() => undefined));
    const release = showMemberPage(queryClient, MEMBER_PAGE);
    return {
      ...client,
      leave: () => {
        for (const stop of stops) {
          stop();
        }
        release();
      },
    };
  };
  const readSession = async (queryClient: QueryClient) => {
    await queryClient.query({ ...sessionOptions, staleTime: 0 });
  };
  const settle = async () => {
    for (let i = 0; i < 6; i += 1) {
      await nextMacrotask();
    }
  };
  const role = (queryClient: QueryClient) =>
    queryClient.getQueryData(roleOptions.queryKey);

  test("keeps what the page reads until the page leaves, and nothing after", async () => {
    const { queryClient, leave } = await clientWithOpenPage();
    const before = cachedKeys(queryClient);

    signedIn = null;
    await readSession(queryClient);
    await readSession(queryClient);
    expect(cachedKeys(queryClient)).toEqual(before);

    leave();
    expect(cachedKeys(queryClient)).toEqual(SESSION_ONLY);
  });

  test("reads everything afresh once the same member is back", async () => {
    const { queryClient, leave } = await clientWithOpenPage();
    signedIn = null;
    await readSession(queryClient);
    threadListRequests.length = 0;
    ROLE_OF["member-a"] = "admin";

    signedIn = "member-a";
    await readSession(queryClient);
    // Shown until the new answers are in: the page never has to load again.
    expect(role(queryClient)).toBe("owner");
    expect(queryClient.getQueryData(["matters"])).toBeUndefined();
    await settle();

    expect(role(queryClient)).toBe("admin");
    expect(threadListRequests).toEqual(["member-a"]);
    // A later read of the same session keeps the fresh values.
    await readSession(queryClient);
    expect(role(queryClient)).toBe("admin");
    ROLE_OF["member-a"] = "owner";
    leave();
  });

  test("a first read still under way is asked again once the same member is back", async () => {
    const { queryClient, leave } = await clientWithOpenPage();
    memberReads.length = 0;
    const lists: { asked: string | null; answer: (names: string[]) => void }[] =
      [];
    const reads = [
      new QueryObserver(queryClient, activeMemberOptions),
      new QueryObserver(queryClient, {
        queryKey: ["lists"],
        queryFn: async () => {
          const names = Promise.withResolvers<string[]>();
          lists.push({ asked: signedIn, answer: names.resolve });
          return await names.promise;
        },
        retry: false,
      }),
    ] as const;
    const stops = reads.map((read) => read.subscribe(() => undefined));
    await settle();
    expect(memberReads).toHaveLength(1);

    signedIn = null;
    await readSession(queryClient);
    signedIn = "member-a";
    ROLE_OF["member-a"] = "admin";
    await readSession(queryClient);
    await settle();
    // The answers to the earlier session arrive last.
    for (const { release } of memberReads.toReversed()) {
      release();
      await settle();
    }
    for (const [index, { answer }] of [...lists.entries()].toReversed()) {
      answer([`read ${index + 1}`]);
      await settle();
    }

    const [member, list] = reads.map((read) => read.getCurrentResult());
    expect(member).toMatchObject({
      status: "success",
      fetchStatus: "idle",
      data: { role: "admin", billingAccess: true },
    });
    expect(list).toMatchObject({ status: "success", data: ["read 2"] });
    ROLE_OF["member-a"] = "owner";
    for (const stop of stops) {
      stop();
    }
    leave();
  });

  test("another member finds nothing of it, page still on screen or not", async () => {
    const { queryClient, reloads, leave } = await clientWithOpenPage();
    signedIn = null;
    await readSession(queryClient);

    signedIn = "member-b";
    await readSession(queryClient);

    expect(cachedKeys(queryClient)).toEqual(SESSION_ONLY);
    expect(reloads).toEqual(["/chat"]);
    leave();
  });

  test("the same member in another organization finds nothing of it", async () => {
    const { queryClient, leave } = await clientWithOpenPage();
    signedIn = null;
    await readSession(queryClient);

    queryClient.setQueryData(
      sessionOptions.queryKey,
      memberSessionFor({ userId: "member-a", locale: "en" }),
    );

    expect(cachedKeys(queryClient)).toEqual(SESSION_ONLY);
    leave();
  });

  const signOutTakesPage = async (queryClient: QueryClient) => {
    const signedOut = signOutOfTab(queryClient);
    expect(cachedKeys(queryClient)).toEqual(SESSION_ONLY);
    await signedOut;
    expect(queryClient.getQueryData(sessionOptions.queryKey)).toBeNull();
  };

  test("a sign-out takes it at once", async () => {
    const { queryClient, leave } = await clientWithOpenPage();
    signedIn = null;
    await signOutTakesPage(queryClient);
    leave();
  });

  test("a sign-out takes it at once after the session was read as ended", async () => {
    const { queryClient, leave } = await clientWithOpenPage();
    signedIn = null;
    await readSession(queryClient);
    await signOutTakesPage(queryClient);
    leave();
  });
});

describe("state kept per key beside the cache", () => {
  const drafts = clientKeyedState(() => ({ written: false }));
  const key = ["invoices", "one"];

  /** Whether member-a's state is still there once the session is read again. */
  const keptAfter = async (next: {
    member: string | null;
    organization: string;
  }) => {
    const { queryClient } = await clientWithMemberA("/chat");
    drafts(queryClient, key).written = true;
    signedIn = next.member;
    activeOrganizationId = next.organization;
    await queryClient.refetchQueries({ queryKey: sessionOptions.queryKey });
    return drafts(queryClient, key).written;
  };

  test("it stays while the same member works in the same organization", async () => {
    expect(await keptAfter({ member: "member-a", organization: "org-x" })).toBe(
      true,
    );
  });

  test("it is released when the member opens another organization", async () => {
    expect(await keptAfter({ member: "member-a", organization: "org-y" })).toBe(
      false,
    );
  });

  test("it is released when the member signs out", async () => {
    expect(await keptAfter({ member: null, organization: "org-x" })).toBe(
      false,
    );
  });

  test("it is released when another member signs in", async () => {
    expect(await keptAfter({ member: "member-b", organization: "org-x" })).toBe(
      false,
    );
  });

  test("what the leaving frame still writes is released once it is gone", async () => {
    const { queryClient } = await clientWithMemberA("/chat");
    activeOrganizationId = "org-y";
    await queryClient.refetchQueries({ queryKey: sessionOptions.queryKey });
    drafts(queryClient, key).written = true;

    await resetAuthTransition(queryClient, "member:member-a:org-y");

    expect(drafts(queryClient, key).written).toBe(false);
  });

  test("it stays with a member's page that outlives the session, and goes with it", async () => {
    const { queryClient } = await clientWithMemberA("/chat");
    const leavePage = showMemberPage(queryClient, {
      userId: "member-a",
      organizationId: "org-x",
    });
    drafts(queryClient, key).written = true;

    signedIn = null;
    await queryClient.refetchQueries({ queryKey: sessionOptions.queryKey });
    expect(drafts(queryClient, key).written).toBe(true);
    signedIn = "member-a";
    await queryClient.refetchQueries({ queryKey: sessionOptions.queryKey });
    expect(drafts(queryClient, key).written).toBe(true);

    signedIn = null;
    await queryClient.refetchQueries({ queryKey: sessionOptions.queryKey });
    leavePage();
    expect(drafts(queryClient, key).written).toBe(false);
  });

  /** Whether the next visitor finds the state of a page kept for member-a. */
  const foundAfterKeptPage = async (next: {
    member: string;
    organization: string;
  }) => {
    const { queryClient } = await clientWithMemberA("/chat");
    const leavePage = showMemberPage(queryClient, {
      userId: "member-a",
      organizationId: "org-x",
    });
    drafts(queryClient, key).written = true;
    signedIn = null;
    await queryClient.refetchQueries({ queryKey: sessionOptions.queryKey });
    expect(drafts(queryClient, key).written).toBe(true);

    signedIn = next.member;
    activeOrganizationId = next.organization;
    await queryClient.refetchQueries({ queryKey: sessionOptions.queryKey });
    const found = drafts(queryClient, key).written;
    leavePage();
    return found;
  };

  test("another member after a page kept for its member does not find it", async () => {
    expect(
      await foundAfterKeptPage({ member: "member-b", organization: "org-x" }),
    ).toBe(false);
  });

  test("the same member in another organization after a kept page does not find it", async () => {
    expect(
      await foundAfterKeptPage({ member: "member-a", organization: "org-y" }),
    ).toBe(false);
  });

  test("a sign-out takes it with the page still on screen", async () => {
    const { queryClient } = await clientWithMemberA("/chat");
    const leavePage = showMemberPage(queryClient, {
      userId: "member-a",
      organizationId: "org-x",
    });
    drafts(queryClient, key).written = true;
    signedIn = null;
    await queryClient.refetchQueries({ queryKey: sessionOptions.queryKey });

    await signOutOfTab(queryClient);

    expect(drafts(queryClient, key).written).toBe(false);
    leavePage();
  });

  test("the same member signing in again finds it", async () => {
    const client = await clientWithMemberA("/chat");
    drafts(client.queryClient, key).written = true;

    await signInAs(client, "member-a");

    expect(drafts(client.queryClient, key).written).toBe(true);
  });
});

describe("the app wires the guard in", () => {
  const webSource = (path: string) =>
    readFileSync(nodePath.resolve(import.meta.dir, "..", path), "utf-8");

  test("the router installs it on the client it creates", () => {
    // oxlint-disable-next-line no-source-text-assertion/no-source-text-assertion -- creating the router starts every listener of the app, so only this call is read; the guard itself runs above
    const router = webSource("router.tsx");
    expect(router).toContain("installSessionCacheGuard(queryClient, {");
    expect(router).toContain("reloadDocumentAt: startDocument,");
  });

  test("the root route checks every navigation", () => {
    // oxlint-disable-next-line no-source-text-assertion/no-source-text-assertion -- an older check, still to be replaced by a navigation through the real root route; the guard itself runs above
    const root = webSource("routes/__root.tsx");
    expect(root).toContain("await requireFreshDocument({");
    // Warming a link never loads a document.
    expect(root).toContain("if (!preload) {");
  });
});

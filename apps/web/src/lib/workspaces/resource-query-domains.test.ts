import {
  hashKey,
  type InferDataFromTag,
  InfiniteQueryObserver,
  QueryClient,
  QueryObserver,
} from "@tanstack/react-query";
import { afterEach, expect, spyOn, test } from "bun:test";

import {
  RESOURCE_TYPE,
  resourceSetUpdatedRealtimeEvent,
  type ResourceType,
} from "@stll/api-contract";
import { SIGNAL_VIEW } from "@stll/api-contract/signals";
import { deferred } from "@stll/test-kit";

import { captureSessionQueryOwner } from "@/lib/account/auth-query-owner";
import { MEMBER_SESSION } from "@/lib/account/auth-session.test-fixtures";
import { readSessionForPage } from "@/lib/account/page-document";
import {
  claimPageForSession,
  installPageDocument,
} from "@/lib/account/page-document-install";
import { testPageHost } from "@/lib/account/page-document.test-fixtures";
import { roleOptions } from "@/lib/auth-queries";
import { sessionOptions } from "@/lib/auth-query-options";
import { inboxCountOptions, inboxSignalOptions } from "@/lib/inbox/queries";
import { organizationListOptions } from "@/lib/organization/list-options";
import { installSessionCacheGuard } from "@/lib/session-cache-guard";
import {
  getWorkspaceRealtimeQueryActions,
  organizationResourceQueryActions,
  resourceMutation,
  WORKSPACE_REALTIME_QUERY_ACTION,
} from "@/lib/workspace-realtime";
import { applyWorkspaceRealtimeQueryActions } from "@/lib/workspace-sse";
import {
  workspacesOptions,
  workspacesRouteOptions,
} from "@/lib/workspaces/queries";
import type { WorkspacesData } from "@/lib/workspaces/queries";
import { entityViewRowsOptions } from "@/lib/workspaces/queries/entity-views";
import { legalListActivityOptions } from "@/lib/workspaces/queries/legal-lists";
import { getRealtimeRefreshScheduler } from "@/lib/workspaces/realtime-refresh";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

const ORGANIZATION = MEMBER_SESSION.session.activeOrganizationId;
const USER = MEMBER_SESSION.user.id;
const INBOX_LAYOUT = {
  version: 1,
  type: "table",
  filters: [],
  sorts: [],
  hiddenProperties: [],
  calculations: [],
  columnOrder: [],
  columnPinning: [],
} as const satisfies Parameters<typeof entityViewRowsOptions>[0]["layout"];
const clients: { client: QueryClient; uninstall: () => void }[] = [];
const unsubscribes: (() => void)[] = [];
const createClient = ({ authenticated = true } = {}) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  const uninstall = installSessionCacheGuard(client, {
    isAuthFlowPage: () => false,
    reloadDocument: () => undefined,
    reloadDocumentAt: () => undefined,
  });
  clients.push({ client, uninstall });
  if (authenticated) {
    client.setQueryData(sessionOptions.queryKey, MEMBER_SESSION);
  }
  return client;
};
afterEach(() => {
  for (const unsubscribe of unsubscribes.splice(0)) {
    unsubscribe();
  }
  for (const { client, uninstall } of clients.splice(0)) {
    uninstall();
    client.clear();
  }
});
const observeList = (client: QueryClient, organizationId: string) => {
  const base = workspacesRouteOptions(organizationId);
  let response: WorkspacesData = {
    creationCapacity: { canCreate: true, limit: 1000 },
    workspaces: [],
  };
  let reads = 0;
  const settled = deferred();
  const read = async () => {
    reads += 1;
    return response;
  };
  const observer = new QueryObserver(client, {
    ...base,
    initialData: response,
    staleTime: Infinity,
    queryFn: read,
  });
  unsubscribes.push(
    observer.subscribe((result) => {
      if (reads > 0 && !result.isFetching) {
        settled.resolve();
      }
    }),
  );
  return {
    queryKey: base.queryKey,
    changeCapacity: () => {
      response = {
        ...response,
        creationCapacity: { canCreate: false, limit: 1000 },
      };
    },
    reads: () => reads,
    settled: settled.promise,
  };
};

test.each([
  { resource: RESOURCE_TYPE.WORKSPACE },
  { resource: RESOURCE_TYPE.ENTITY },
  { resource: RESOURCE_TYPE.FIELD },
  { resource: RESOURCE_TYPE.ENTITY_VERSION },
  { resource: RESOURCE_TYPE.CONTACT },
  { resource: RESOURCE_TYPE.USER },
])(
  "a workspace list projection refreshes for its declared $resource dependency without fetching a foreign organization",
  async ({ resource }) => {
    const client = createClient();
    const own = observeList(client, ORGANIZATION);
    const foreign = observeList(client, "other-organization");
    applyWorkspaceRealtimeQueryActions(
      client,
      getWorkspaceRealtimeQueryActions(
        resourceSetUpdatedRealtimeEvent(resource),
        {
          workspaceId: "workspace-one",
          queryClient: client,
          owner: captureSessionQueryOwner(client),
        },
      ),
    );
    await own.settled;
    expect(own.reads()).toBe(1);
    expect(foreign.reads()).toBe(0);
    expect(client.getQueryState(foreign.queryKey)?.isInvalidated).toBe(false);
  },
);

test("workspace list route and mounted options retain their distinct freshness policies", () => {
  const route = workspacesRouteOptions(ORGANIZATION);
  const mounted = workspacesOptions(ORGANIZATION);
  expect([...mounted.queryKey]).toEqual([...route.queryKey]);
  expect(mounted.queryFn).toBeDefined();
  expect(route.staleTime).toBe(300_000);
  expect(mounted.staleTime).toBe(0);
  expect(mounted.refetchOnMount).toBe("always");
});

test("same-organization foreign-user projections become stale without fetching either active or inactive identities", async () => {
  const client = createClient();
  const observe = ({ userId, active }: { userId: string; active: boolean }) => {
    const base = inboxCountOptions(ORGANIZATION, userId);
    let reads = 0;
    const read = async () => {
      reads += 1;
      return { needsYou: reads, later: 0, withOthers: 0 };
    };
    const options = {
      ...base,
      initialData: { needsYou: 0, later: 0, withOthers: 0 },
      staleTime: Infinity,
      refetchInterval: false as const,
      queryFn: read,
    };
    const observer = new QueryObserver(client, options);
    if (active) {
      unsubscribes.push(observer.subscribe(() => undefined));
    }
    return {
      reads: () => reads,
      stale: () => client.getQueryState(base.queryKey)?.isInvalidated,
    };
  };
  const own = observe({ userId: USER, active: true });
  const activeForeign = observe({ userId: "another-user", active: true });
  const inactiveForeign = observe({ userId: "previous-user", active: false });
  const scheduler = getRealtimeRefreshScheduler(client);
  await Promise.all(
    organizationResourceQueryActions({
      queryClient: client,
      organizationId: ORGANIZATION,
      resources: [RESOURCE_TYPE.ENTITY],
      owner: captureSessionQueryOwner(client),
    }).map(
      async ({ queryKey, ...context }) =>
        await scheduler.invalidateImmediately(queryKey, context),
    ),
  );
  expect(own.reads()).toBe(1);
  expect(activeForeign.reads()).toBe(0);
  expect(inactiveForeign.reads()).toBe(0);
  expect(activeForeign.stale()).toBe(true);
  expect(inactiveForeign.stale()).toBe(true);
});

test("the organization membership list is user-wide but cannot fetch another user's key", async () => {
  const client = createClient();
  const observe = (userId: string) => {
    const base = organizationListOptions(userId);
    const initialData: InferDataFromTag<never, typeof base.queryKey> = [];
    let reads = 0;
    const read = async () => {
      reads += 1;
      return initialData;
    };
    const observer = new QueryObserver(client, {
      ...base,
      initialData,
      staleTime: Infinity,
      queryFn: read,
    });
    unsubscribes.push(observer.subscribe(() => undefined));
    return () => reads;
  };
  const ownReads = observe(USER);
  const otherReads = observe("another-user");
  const scheduler = getRealtimeRefreshScheduler(client);
  await Promise.all(
    organizationResourceQueryActions({
      queryClient: client,
      organizationId: ORGANIZATION,
      resources: [RESOURCE_TYPE.ORGANIZATION],
      owner: captureSessionQueryOwner(client),
    }).map(
      async ({ queryKey, ...context }) =>
        await scheduler.invalidateImmediately(queryKey, context),
    ),
  );
  expect(ownReads()).toBe(1);
  expect(otherReads()).toBe(0);
});

test("current-session refresh requires the actual accepted bootstrap Query binding", async () => {
  const client = createClient();
  let roleReads = 0;
  const preconnect = globalThis.fetch.preconnect;
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: Parameters<typeof fetch>[0]) => {
        const url = new URL(
          input instanceof Request ? input.url : String(input),
        );
        expect(url.pathname).toEndWith("/get-active-member-role");
        roleReads += 1;
        return Response.json({ role: "member" });
      },
      { preconnect },
    ),
  );
  try {
    await client.query(roleOptions);
    const observer = new QueryObserver(client, {
      ...roleOptions,
      staleTime: Infinity,
    });
    unsubscribes.push(observer.subscribe(() => undefined));
    let unboundReads = 0;
    const readUnbound = async () => {
      unboundReads += 1;
      return "member";
    };
    const unbound = new QueryObserver(
      client,
      resourceQueryOptions(
        {
          queryKey: ["unbound-bootstrap"],
          initialData: "member",
          staleTime: Infinity,
          queryFn: readUnbound,
        },
        { resources: [RESOURCE_TYPE.USER], scope: { type: "current-session" } },
      ),
    );
    unsubscribes.push(unbound.subscribe(() => undefined));
    const scheduler = getRealtimeRefreshScheduler(client);
    await Promise.all(
      organizationResourceQueryActions({
        queryClient: client,
        organizationId: ORGANIZATION,
        resources: [RESOURCE_TYPE.USER],
        owner: captureSessionQueryOwner(client),
      }).map(
        async ({ queryKey, ...context }) =>
          await scheduler.invalidateImmediately(queryKey, context),
      ),
    );
    expect(roleReads).toBe(2);
    expect(unboundReads).toBe(0);
  } finally {
    fetchSpy.mockRestore();
  }
});

test("a mutation missing its initial owner cannot gain projection authority after sign-in", async () => {
  const client = createClient({ authenticated: false });
  const list = observeList(client, ORGANIZATION);
  const reached = deferred();
  const complete = deferred();
  const write = resourceMutation({
    mutation: "renameEntity",
    queryClient: client,
    mutationFn: async (_variables: {
      workspaceId: string;
      entityId: string;
    }) => {
      reached.resolve();
      await complete.promise;
    },
  })({ workspaceId: "workspace-one", entityId: "entity-one" });
  try {
    await reached.promise;
    client.setQueryData(sessionOptions.queryKey, MEMBER_SESSION);
    complete.resolve();
    await write;
    expect(list.reads()).toBe(0);
    expect(client.getQueryState(list.queryKey)?.isInvalidated).toBe(false);
  } finally {
    complete.resolve();
    await write;
  }
});

test("a colleague's new name reaches the task rows and the item history that show it", () => {
  const client = createClient();
  const matter = "workspace-one";
  const rows = entityViewRowsOptions({
    organizationId: ORGANIZATION,
    userId: USER,
    scope: { type: "matter", matterId: matter },
    layout: {
      version: 1,
      type: "table",
      filters: [],
      sorts: [],
      hiddenProperties: [],
      calculations: [],
      columnOrder: [],
      columnPinning: [],
    },
    inboxView: SIGNAL_VIEW.OPEN,
  });
  const history = legalListActivityOptions({
    workspaceId: matter,
    listId: "list-one",
    itemEntityId: "item-one",
    viewer: { organizationId: ORGANIZATION, userId: USER },
  });
  for (const { queryKey, meta } of [rows, history]) {
    client.getQueryCache().build(client, { queryKey, meta });
  }
  const reached = organizationResourceQueryActions({
    queryClient: client,
    organizationId: ORGANIZATION,
    resources: [RESOURCE_TYPE.USER],
    owner: captureSessionQueryOwner(client),
  }).map(({ queryKey }) => hashKey(queryKey));
  expect(reached).toContain(hashKey(rows.queryKey));
  expect(reached).toContain(hashKey(history.queryKey));
});

test("the Inbox badge counts a signal announced while it is open", async () => {
  const client = createClient();
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async () => Response.json({ needsYou: 3, later: 0, withOthers: 0 }),
      {
        preconnect: () => undefined,
      },
    ),
  );
  const count = inboxCountOptions(ORGANIZATION, USER);
  client.setQueryData(count.queryKey, { needsYou: 2, later: 0, withOthers: 0 });
  const settled = deferred();
  unsubscribes.push(
    new QueryObserver(client, count).subscribe(({ data }) => {
      if (data?.needsYou === 3) {
        settled.resolve();
      }
    }),
  );
  try {
    applyWorkspaceRealtimeQueryActions(
      client,
      organizationResourceQueryActions({
        queryClient: client,
        organizationId: ORGANIZATION,
        resources: [RESOURCE_TYPE.SIGNAL],
        owner: captureSessionQueryOwner(client),
      }).map((action) => ({
        type: WORKSPACE_REALTIME_QUERY_ACTION.INVALIDATE,
        ...action,
      })),
    );
    await settled.promise;
    expect(client.getQueryData(count.queryKey)?.needsYou).toBe(3);
  } finally {
    fetchSpy.mockRestore();
  }
});

test.each([
  { scope: { type: "organization" } },
  { scope: { type: "matter", matterId: "workspace-one" } },
] as const)(
  "the open $scope.type rows are read again when a signal is announced",
  async ({ scope }) => {
    const client = createClient();
    let reads = 0;
    const settled = deferred();
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async () => {
          reads += 1;
          return Response.json({
            items: [],
            nextCursor: null,
            total: reads,
          });
        },
        { preconnect: () => undefined },
      ),
    );
    const rows = entityViewRowsOptions({
      organizationId: ORGANIZATION,
      userId: USER,
      scope,
      layout: {
        version: 1,
        type: "table",
        filters: [],
        sorts: [],
        hiddenProperties: [],
        calculations: [],
        columnOrder: [],
        columnPinning: [],
      },
      inboxView: SIGNAL_VIEW.OPEN,
    });
    try {
      await client.infiniteQuery(rows);
      expect(reads).toBe(1);
      unsubscribes.push(
        new InfiniteQueryObserver(client, rows).subscribe(({ isFetching }) => {
          if (reads === 2 && !isFetching) {
            settled.resolve();
          }
        }),
      );
      applyWorkspaceRealtimeQueryActions(
        client,
        organizationResourceQueryActions({
          queryClient: client,
          organizationId: ORGANIZATION,
          resources: [RESOURCE_TYPE.SIGNAL],
          owner: captureSessionQueryOwner(client),
        }).map((action) => ({
          type: WORKSPACE_REALTIME_QUERY_ACTION.INVALIDATE,
          ...action,
        })),
      );
      await settled.promise;
      expect(reads).toBe(2);
    } finally {
      fetchSpy.mockRestore();
    }
  },
);

/** The Inbox reads that an announcement of the organization reaches. */
const inboxReadsReachedBy = (resources: readonly ResourceType[]) => {
  const client = createClient();
  const inbox = {
    rows: entityViewRowsOptions({
      organizationId: ORGANIZATION,
      userId: USER,
      scope: { type: "organization" },
      layout: INBOX_LAYOUT,
      inboxView: SIGNAL_VIEW.OPEN,
    }),
    badge: inboxCountOptions(ORGANIZATION, USER),
    signal: inboxSignalOptions(ORGANIZATION, USER, "signal-one"),
  };
  for (const { queryKey, meta } of Object.values(inbox)) {
    client.getQueryCache().build(client, { queryKey, meta });
  }
  const reached = new Set(
    organizationResourceQueryActions({
      queryClient: client,
      organizationId: ORGANIZATION,
      resources,
      owner: captureSessionQueryOwner(client),
    }).map(({ queryKey }) => hashKey(queryKey)),
  );
  return Object.entries(inbox)
    .filter(([, { queryKey }]) => reached.has(hashKey(queryKey)))
    .map(([read]) => read);
};

test.each([
  { change: "a signal or a deleted skill", resource: RESOURCE_TYPE.SIGNAL },
  { change: "a deleted matter", resource: RESOURCE_TYPE.WORKSPACE },
])(
  "$change reaches the Inbox rows, its badge and an open signal",
  ({ resource }) => {
    expect(inboxReadsReachedBy([resource])).toEqual([
      "rows",
      "badge",
      "signal",
    ]);
  },
);

test("a skill's text, drafts, files and comments cause no Inbox read", () => {
  const skillSets = Object.values(RESOURCE_TYPE).filter((type) =>
    type.startsWith(RESOURCE_TYPE.AGENT_SKILL),
  );
  expect(skillSets).toContain(RESOURCE_TYPE.AGENT_SKILL_COMMENT);
  expect(inboxReadsReachedBy(skillSets)).toEqual([]);
});

test("a member who leaves reaches the Inbox rows and the signal that name them", () => {
  expect(inboxReadsReachedBy([RESOURCE_TYPE.ORGANIZATION])).toEqual([
    "rows",
    "signal",
  ]);
});

test.each([RESOURCE_TYPE.USER, RESOURCE_TYPE.WORKSPACE])(
  "a held page waits until reopening to read a %s change once",
  async (resource) => {
    const client = createClient();
    unsubscribes.push(
      installPageDocument(
        client,
        testPageHost({ isTypedTextHeld: () => true }),
      ),
    );
    claimPageForSession(client);
    const list = observeList(client, ORGANIZATION);
    const choose = async (activeOrganizationId: string) =>
      await readSessionForPage({
        shown: () => MEMBER_SESSION,
        read: async () => ({
          ...MEMBER_SESSION,
          session: { ...MEMBER_SESSION.session, activeOrganizationId },
        }),
      });
    await choose("other");
    const owner = captureSessionQueryOwner(client);
    const actions = getWorkspaceRealtimeQueryActions(
      resourceSetUpdatedRealtimeEvent(resource),
      { workspaceId: "workspace-one", queryClient: client, owner },
    );
    applyWorkspaceRealtimeQueryActions(client, actions);
    expect(list.reads()).toBe(0);
    expect(client.getQueryState(list.queryKey)?.isInvalidated).toBe(true);
    let preparations = 0;
    getRealtimeRefreshScheduler(client).refresh(
      list.queryKey,
      () => {
        preparations += 1;
      },
      { owner },
    );
    list.changeCapacity();
    await getRealtimeRefreshScheduler(client).invalidateImmediately(
      list.queryKey,
      { owner },
    );
    expect(list.reads()).toBe(0);
    await choose(ORGANIZATION);
    await list.settled;
    expect(list.reads()).toBe(1);
    expect(preparations).toBe(1);
    expect(client.getQueryData(list.queryKey)?.creationCapacity).toEqual({
      canCreate: false,
      limit: 1000,
    });
    expect(client.getQueryState(list.queryKey)?.isInvalidated).toBe(false);
  },
);

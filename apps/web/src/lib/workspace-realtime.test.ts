import {
  hashKey,
  QueryClient,
  type QueryKey,
  QueryObserver,
} from "@tanstack/react-query";
import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import {
  REALTIME_EVENT_TYPE,
  RESOURCE_TYPE,
  type ResourceType,
} from "@stll/api-contract";

import { fileContentByFieldQueryRoot } from "@/lib/files/file-metadata-query.logic";
import {
  contactsQueryRoot,
  workspaceMembersQueryRoot,
} from "@/lib/resource-query-roots.logic";
import {
  applyWorkspaceRealtimeQueryActions,
  createWorkspaceQueryActionBatch,
} from "@/lib/workspace-sse";
import { workspacesKeys } from "@/lib/workspaces/queries.logic";
import {
  entitySummariesCountOptions,
  entitySummariesOptions,
  workspaceFilesOptions,
  workspaceFoldersOptions,
} from "@/lib/workspaces/queries/entities";
import { entitiesKeys } from "@/lib/workspaces/queries/entities.logic";

import {
  type ChangedEntities,
  getWorkspaceRealtimeQueryActions,
  getWorkspaceReconnectQueryActions,
  isWorkspaceQueryKey,
  parseWorkspaceRealtimeMessage,
  resourceMutation,
  WORKSPACE_REALTIME_QUERY_ACTION,
} from "./workspace-realtime";
import {
  type ResourceQueryMeta,
  resourceQueryOptions,
} from "./workspaces/resource-query-options";

const WORKSPACE_ID = "workspace-1";

const parseEvent = (value: unknown) =>
  parseWorkspaceRealtimeMessage(JSON.stringify(value));

describe("workspace realtime policy", () => {
  test("maps entity updates and deletions without producer-owned query keys", () => {
    const updated = parseEvent({
      type: REALTIME_EVENT_TYPE.RESOURCE_UPDATED,
      resource: { type: RESOURCE_TYPE.ENTITY, id: "entity-1" },
    });
    const deleted = parseEvent({
      type: REALTIME_EVENT_TYPE.RESOURCE_DELETED,
      resource: { type: RESOURCE_TYPE.ENTITY, id: "entity-1" },
    });

    expect(updated).not.toBeNull();
    expect(deleted).not.toBeNull();
    if (!(updated && deleted)) {
      return;
    }

    expect(
      getWorkspaceRealtimeQueryActions(updated, {
        workspaceId: WORKSPACE_ID,
        queryClient: new QueryClient(),
      }),
    ).toEqual([
      {
        type: WORKSPACE_REALTIME_QUERY_ACTION.INVALIDATE,
        queryKey: ["entities", WORKSPACE_ID],
      },
      {
        type: WORKSPACE_REALTIME_QUERY_ACTION.INVALIDATE,
        queryKey: ["my-work"],
      },
      {
        type: WORKSPACE_REALTIME_QUERY_ACTION.INVALIDATE,
        queryKey: ["tasks", WORKSPACE_ID],
      },
      {
        type: WORKSPACE_REALTIME_QUERY_ACTION.INVALIDATE,
        queryKey: ["workspaces", WORKSPACE_ID, "overview"],
      },
    ]);
    expect(
      getWorkspaceRealtimeQueryActions(deleted, {
        workspaceId: WORKSPACE_ID,
        queryClient: new QueryClient(),
      }),
    ).toEqual([
      {
        type: WORKSPACE_REALTIME_QUERY_ACTION.REMOVE_PREFIX,
        queryKey: ["entities", WORKSPACE_ID, "entity-1"],
      },
      {
        type: WORKSPACE_REALTIME_QUERY_ACTION.INVALIDATE,
        queryKey: ["entities", WORKSPACE_ID],
      },
      {
        type: WORKSPACE_REALTIME_QUERY_ACTION.INVALIDATE,
        queryKey: ["my-work"],
      },
      {
        type: WORKSPACE_REALTIME_QUERY_ACTION.INVALIDATE,
        queryKey: ["tasks", WORKSPACE_ID],
      },
      {
        type: WORKSPACE_REALTIME_QUERY_ACTION.INVALIDATE,
        queryKey: ["workspaces", WORKSPACE_ID, "overview"],
      },
    ]);
  });

  test("maps view changes and refreshes activity for resource facts", () => {
    const view = parseEvent({
      type: REALTIME_EVENT_TYPE.RESOURCE_UPDATED,
      resource: { type: RESOURCE_TYPE.WORKSPACE_VIEW, id: "view-1" },
    });
    const memory = parseEvent({
      type: REALTIME_EVENT_TYPE.RESOURCE_UPDATED,
      resource: { type: RESOURCE_TYPE.AI_MEMORY, id: "memory-1" },
    });

    expect(view).not.toBeNull();
    expect(memory).not.toBeNull();
    if (!(view && memory)) {
      return;
    }

    expect(
      getWorkspaceRealtimeQueryActions(view, {
        workspaceId: WORKSPACE_ID,
        queryClient: new QueryClient(),
      }),
    ).toEqual([
      {
        type: WORKSPACE_REALTIME_QUERY_ACTION.INVALIDATE,
        queryKey: ["views", WORKSPACE_ID],
      },
      {
        type: WORKSPACE_REALTIME_QUERY_ACTION.INVALIDATE,
        queryKey: workspacesKeys.overviewActivityAll(WORKSPACE_ID),
      },
    ]);
    expect(
      getWorkspaceRealtimeQueryActions(memory, {
        workspaceId: WORKSPACE_ID,
        queryClient: new QueryClient(),
      }),
    ).toEqual([
      {
        type: WORKSPACE_REALTIME_QUERY_ACTION.INVALIDATE,
        queryKey: workspacesKeys.overviewActivityAll(WORKSPACE_ID),
      },
    ]);
  });

  test("maps field changes to entity and field-file caches", () => {
    const updated = parseEvent({
      type: REALTIME_EVENT_TYPE.RESOURCE_UPDATED,
      resource: { type: RESOURCE_TYPE.FIELD, id: "field-1" },
    });
    const deleted = parseEvent({
      type: REALTIME_EVENT_TYPE.RESOURCE_DELETED,
      resource: { type: RESOURCE_TYPE.FIELD, id: "field-1" },
    });

    expect(updated).not.toBeNull();
    expect(deleted).not.toBeNull();
    if (!(updated && deleted)) {
      return;
    }

    expect(
      getWorkspaceRealtimeQueryActions(updated, {
        workspaceId: WORKSPACE_ID,
        queryClient: new QueryClient(),
      }),
    ).toEqual([
      {
        type: WORKSPACE_REALTIME_QUERY_ACTION.INVALIDATE,
        queryKey: ["entities", WORKSPACE_ID],
        changed: RESOURCE_TYPE.FIELD,
      },
      {
        type: WORKSPACE_REALTIME_QUERY_ACTION.INVALIDATE,
        queryKey: workspacesKeys.overviewActivityAll(WORKSPACE_ID),
      },
      {
        type: WORKSPACE_REALTIME_QUERY_ACTION.INVALIDATE,
        queryKey: ["files", WORKSPACE_ID, "field-1"],
      },
      {
        type: WORKSPACE_REALTIME_QUERY_ACTION.INVALIDATE,
        queryKey: ["files", "metadata", WORKSPACE_ID, "field-1"],
      },
    ]);
    expect(
      getWorkspaceRealtimeQueryActions(deleted, {
        workspaceId: WORKSPACE_ID,
        queryClient: new QueryClient(),
      }),
    ).toEqual([
      {
        type: WORKSPACE_REALTIME_QUERY_ACTION.INVALIDATE,
        queryKey: ["entities", WORKSPACE_ID],
        changed: RESOURCE_TYPE.FIELD,
      },
      {
        type: WORKSPACE_REALTIME_QUERY_ACTION.INVALIDATE,
        queryKey: workspacesKeys.overviewActivityAll(WORKSPACE_ID),
      },
      {
        type: WORKSPACE_REALTIME_QUERY_ACTION.REMOVE_PREFIX,
        queryKey: ["files", WORKSPACE_ID, "field-1"],
      },
      {
        type: WORKSPACE_REALTIME_QUERY_ACTION.REMOVE_PREFIX,
        queryKey: ["files", "metadata", WORKSPACE_ID, "field-1"],
      },
    ]);
  });

  test("a field change refreshes the reads that show field values, an entity change all of them", () => {
    const staleAfter = (resourceType: ResourceType) => {
      const client = new QueryClient();
      const cache = client.getQueryCache();
      const build = ({
        queryKey,
        meta,
      }: {
        queryKey: QueryKey;
        meta?: ResourceQueryMeta;
      }) =>
        cache.build(client, {
          queryKey,
          ...(meta === undefined ? {} : { meta }),
        });
      const reads = {
        files: build(workspaceFilesOptions(WORKSPACE_ID)),
        folders: build(workspaceFoldersOptions(WORKSPACE_ID)),
        names: build(entitySummariesOptions(WORKSPACE_ID)),
        count: build(entitySummariesCountOptions(WORKSPACE_ID)),
        undeclared: build({
          queryKey: ["entities", WORKSPACE_ID, "undeclared"],
        }),
      };
      applyWorkspaceRealtimeQueryActions(
        client,
        getWorkspaceRealtimeQueryActions(
          { type: REALTIME_EVENT_TYPE.RESOURCE_SET_UPDATED, resourceType },
          { workspaceId: WORKSPACE_ID, queryClient: client },
        ),
      );
      const stale = Object.entries(reads).flatMap(([name, { state }]) =>
        state.isInvalidated ? [name] : [],
      );
      client.clear();
      return stale;
    };

    expect(staleAfter(RESOURCE_TYPE.FIELD)).toEqual(["files", "undeclared"]);
    expect(staleAfter(RESOURCE_TYPE.ENTITY)).toEqual([
      "files",
      "folders",
      "names",
      "count",
      "undeclared",
    ]);
  });

  test("deduplicates cache actions from bounded resource batches", () => {
    const event = parseEvent({
      type: REALTIME_EVENT_TYPE.RESOURCES_CHANGED,
      changes: [
        {
          change: "updated",
          resource: { type: RESOURCE_TYPE.ENTITY, id: "entity-1" },
        },
        {
          change: "updated",
          resource: { type: RESOURCE_TYPE.ENTITY, id: "entity-2" },
        },
        {
          change: "updated",
          resource: { type: RESOURCE_TYPE.FIELD, id: "field-1" },
        },
      ],
    });

    expect(event).not.toBeNull();
    if (!event) {
      return;
    }

    expect(
      getWorkspaceRealtimeQueryActions(event, {
        workspaceId: WORKSPACE_ID,
        queryClient: new QueryClient(),
      }),
    ).toEqual([
      {
        type: WORKSPACE_REALTIME_QUERY_ACTION.INVALIDATE,
        queryKey: ["entities", WORKSPACE_ID],
      },
      {
        type: WORKSPACE_REALTIME_QUERY_ACTION.INVALIDATE,
        queryKey: ["my-work"],
      },
      {
        type: WORKSPACE_REALTIME_QUERY_ACTION.INVALIDATE,
        queryKey: ["tasks", WORKSPACE_ID],
      },
      {
        type: WORKSPACE_REALTIME_QUERY_ACTION.INVALIDATE,
        queryKey: ["workspaces", WORKSPACE_ID, "overview"],
      },
      {
        type: WORKSPACE_REALTIME_QUERY_ACTION.INVALIDATE,
        queryKey: ["files", WORKSPACE_ID, "field-1"],
      },
      {
        type: WORKSPACE_REALTIME_QUERY_ACTION.INVALIDATE,
        queryKey: ["files", "metadata", WORKSPACE_ID, "field-1"],
      },
    ]);
  });

  test("maps whole-resource-set changes without synthetic resource ids", () => {
    const entitySet = parseEvent({
      type: REALTIME_EVENT_TYPE.RESOURCE_SET_UPDATED,
      resourceType: RESOURCE_TYPE.ENTITY,
    });
    const flowRunSet = parseEvent({
      type: REALTIME_EVENT_TYPE.RESOURCE_SET_UPDATED,
      resourceType: RESOURCE_TYPE.FLOW_RUN,
    });

    expect(entitySet).not.toBeNull();
    expect(flowRunSet).not.toBeNull();
    if (!(entitySet && flowRunSet)) {
      return;
    }

    expect(
      getWorkspaceRealtimeQueryActions(entitySet, {
        workspaceId: WORKSPACE_ID,
        queryClient: new QueryClient(),
      }),
    ).toEqual([
      {
        type: WORKSPACE_REALTIME_QUERY_ACTION.INVALIDATE,
        queryKey: ["entities", WORKSPACE_ID],
      },
      {
        type: WORKSPACE_REALTIME_QUERY_ACTION.INVALIDATE,
        queryKey: ["my-work"],
      },
      {
        type: WORKSPACE_REALTIME_QUERY_ACTION.INVALIDATE,
        queryKey: ["tasks", WORKSPACE_ID],
      },
      {
        type: WORKSPACE_REALTIME_QUERY_ACTION.INVALIDATE,
        queryKey: ["workspaces", WORKSPACE_ID, "overview"],
      },
    ]);
    expect(
      getWorkspaceRealtimeQueryActions(flowRunSet, {
        workspaceId: WORKSPACE_ID,
        queryClient: new QueryClient(),
      }),
    ).toEqual([
      {
        type: WORKSPACE_REALTIME_QUERY_ACTION.INVALIDATE,
        queryKey: ["flow-runs", WORKSPACE_ID],
      },
      {
        type: WORKSPACE_REALTIME_QUERY_ACTION.INVALIDATE,
        queryKey: ["workspaces", WORKSPACE_ID, "workflow"],
      },
      {
        type: WORKSPACE_REALTIME_QUERY_ACTION.INVALIDATE,
        queryKey: ["workspaces", WORKSPACE_ID, "justifications"],
      },
      {
        type: WORKSPACE_REALTIME_QUERY_ACTION.INVALIDATE,
        queryKey: ["entities", WORKSPACE_ID],
      },
      {
        type: WORKSPACE_REALTIME_QUERY_ACTION.INVALIDATE,
        queryKey: workspacesKeys.overviewActivityAll(WORKSPACE_ID),
      },
    ]);
  });

  test("organization settings events refresh correspondence across matters", () => {
    const event = parseEvent({
      type: REALTIME_EVENT_TYPE.RESOURCE_SET_UPDATED,
      resourceType: RESOURCE_TYPE.ORGANIZATION,
    });
    expect(event).not.toBeNull();
    if (event === null) {
      return;
    }
    for (const workspaceId of [WORKSPACE_ID, "workspace-2"]) {
      expect(
        getWorkspaceRealtimeQueryActions(event, {
          workspaceId,
          queryClient: new QueryClient(),
        }),
      ).toContainEqual({
        type: WORKSPACE_REALTIME_QUERY_ACTION.INVALIDATE,
        queryKey: ["correspondence"],
      });
    }
  });

  test("maps every migrated resource domain to a server-owned query root", () => {
    const cases = [
      [RESOURCE_TYPE.AGENT_SKILL, ["skills"]],
      [RESOURCE_TYPE.BILLING_CODE, ["billingCodes", WORKSPACE_ID]],
      [RESOURCE_TYPE.CONTACT, ["contacts"]],
      [RESOURCE_TYPE.EXPENSE, ["expenses", WORKSPACE_ID]],
      [RESOURCE_TYPE.INVOICE, ["invoices", WORKSPACE_ID]],
      [RESOURCE_TYPE.LEGAL_LIST, ["legal-lists", WORKSPACE_ID]],
      [RESOURCE_TYPE.MCP_CONNECTOR, ["mcp"]],
      [RESOURCE_TYPE.ORGANIZATION, ["organization"]],
      [RESOURCE_TYPE.PROPERTY, ["properties", WORKSPACE_ID]],
      [RESOURCE_TYPE.RATE_TABLE, ["rates", WORKSPACE_ID]],
      [RESOURCE_TYPE.TIME_ENTRY, ["timeEntries", WORKSPACE_ID]],
      [RESOURCE_TYPE.WORKSPACE, ["workspaces"]],
    ] as const;

    for (const [resourceType, expectedQueryKey] of cases) {
      const event = parseEvent({
        type: REALTIME_EVENT_TYPE.RESOURCE_SET_UPDATED,
        resourceType,
      });
      expect(event).not.toBeNull();
      if (!event) {
        continue;
      }
      expect(
        getWorkspaceRealtimeQueryActions(event, {
          workspaceId: WORKSPACE_ID,
          queryClient: new QueryClient(),
        }),
      ).toContainEqual({
        type: WORKSPACE_REALTIME_QUERY_ACTION.INVALIDATE,
        queryKey: expectedQueryKey,
      });
    }
  });

  test("rejects malformed JSON, unknown events, and malformed resources", () => {
    expect(parseWorkspaceRealtimeMessage("not-json")).toBeNull();
    expect(parseEvent({ type: "unknown", data: null })).toBeNull();
    expect(
      parseEvent({
        type: REALTIME_EVENT_TYPE.RESOURCE_UPDATED,
        resource: { type: RESOURCE_TYPE.ENTITY, id: "" },
      }),
    ).toBeNull();
  });

  test("makes non-invalidation event behavior explicit", () => {
    const event = parseEvent({
      type: REALTIME_EVENT_TYPE.FLOW_RUN_UPDATE,
      data: {
        runId: "run-1",
        status: "running",
        currentStepIndex: 0,
        steps: [],
      },
    });

    expect(event).not.toBeNull();
    if (!event) {
      return;
    }
    expect(
      getWorkspaceRealtimeQueryActions(event, {
        workspaceId: WORKSPACE_ID,
        queryClient: new QueryClient(),
      }),
    ).toEqual([]);
  });
});

describe("matter refresh after a reconnect", () => {
  // Invalidation matches by key prefix, so a refresh covers a key when one of
  // its invalidated keys is a prefix of it.
  const covers = (refreshKeys: readonly QueryKey[], queryKey: QueryKey) =>
    refreshKeys.some(
      (refreshKey) =>
        refreshKey.length <= queryKey.length &&
        hashKey(queryKey.slice(0, refreshKey.length)) === hashKey(refreshKey),
    );

  test("covers every query any missed event could have changed", () => {
    const refreshActions = getWorkspaceReconnectQueryActions({
      workspaceId: WORKSPACE_ID,
      queryClient: new QueryClient(),
    });
    expect(
      refreshActions.every(
        ({ type }) => type === WORKSPACE_REALTIME_QUERY_ACTION.INVALIDATE,
      ),
    ).toBe(true);
    const refreshKeys = refreshActions.map(({ queryKey }) => queryKey);

    const missedEvents = Object.values(RESOURCE_TYPE).flatMap(
      (resourceType) => [
        {
          type: REALTIME_EVENT_TYPE.RESOURCE_SET_UPDATED,
          resourceType,
        },
        {
          type: REALTIME_EVENT_TYPE.RESOURCE_UPDATED,
          resource: { type: resourceType, id: "resource-1" },
        },
        {
          type: REALTIME_EVENT_TYPE.RESOURCE_DELETED,
          resource: { type: resourceType, id: "resource-1" },
        },
      ],
    );
    for (const missed of missedEvents) {
      const event = parseEvent(missed);
      expect([missed, event]).not.toEqual([missed, null]);
      if (!event) {
        continue;
      }
      for (const { queryKey } of getWorkspaceRealtimeQueryActions(event, {
        workspaceId: WORKSPACE_ID,
        queryClient: new QueryClient(),
      })) {
        expect([missed, queryKey, covers(refreshKeys, queryKey)]).toEqual([
          missed,
          queryKey,
          true,
        ]);
      }
    }
  });
});

describe("matter query ownership", () => {
  test("selects every cached query naming the matter and no other", () => {
    const matter = "01975d0c-0000-7000-8000-00000000000a";
    const otherMatter = "01975d0c-0000-7000-8000-00000000000b";
    const queryClient = new QueryClient();
    const keysOf = (workspaceId: string) => [
      entitiesKeys.all(workspaceId),
      workspacesKeys.byId(workspaceId),
      workspacesKeys.overview(workspaceId),
      workspaceMembersQueryRoot(workspaceId),
      fileContentByFieldQueryRoot({ workspaceId, fieldId: "field-1" }),
    ];
    const organizationWide = [
      workspacesKeys.list("organization-1"),
      contactsQueryRoot(),
      // A list across matters, filtered to these two.
      ["search", { workspaceIds: [matter, otherMatter] }],
    ];
    for (const queryKey of [
      ...keysOf(matter),
      ...keysOf(otherMatter),
      ...organizationWide,
    ]) {
      queryClient.setQueryData(queryKey, { cached: true });
    }

    queryClient.removeQueries({
      predicate: (query) => isWorkspaceQueryKey(query.queryKey, matter),
    });

    const remaining = queryClient
      .getQueryCache()
      .getAll()
      .map((query) => hashKey(query.queryKey))
      .toSorted();
    expect(remaining).toEqual(
      [...keysOf(otherMatter), ...organizationWide].map(hashKey).toSorted(),
    );
  });
});

for (const rowCount of [10, 100]) {
  test(`mixed entity and list events refresh overview activity once with ${rowCount} rows`, async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { staleTime: Infinity, retry: false } },
    });
    const starts = new Map<string, number>();
    const keys = [
      workspacesKeys.overview(WORKSPACE_ID),
      workspacesKeys.overviewActivityAll(WORKSPACE_ID),
    ];
    const subscriptions = keys.map((queryKey) => {
      client.setQueryData(
        queryKey,
        Array.from({ length: rowCount }, (_, id) => id),
      );
      return new QueryObserver(client, {
        queryKey,
        queryFn: async () => {
          const hash = hashKey(queryKey);
          starts.set(hash, (starts.get(hash) ?? 0) + 1);
          return [];
        },
      }).subscribe(() => undefined);
    });
    const refreshes: Promise<void>[] = [];
    const batch = createWorkspaceQueryActionBatch(
      (actions) => {
        for (const action of actions) {
          if (action.type === WORKSPACE_REALTIME_QUERY_ACTION.INVALIDATE) {
            refreshes.push(
              client.invalidateQueries({ queryKey: action.queryKey }),
            );
          }
        }
      },
      () => () => undefined,
    );
    try {
      for (const resourceType of [
        RESOURCE_TYPE.ENTITY,
        RESOURCE_TYPE.LEGAL_LIST,
      ]) {
        batch.add(
          getWorkspaceRealtimeQueryActions(
            {
              type: REALTIME_EVENT_TYPE.RESOURCE_SET_UPDATED,
              resourceType,
            },
            { workspaceId: WORKSPACE_ID, queryClient: client },
          ),
        );
      }
      batch.cancel();
      await Promise.all(refreshes);
      expect(keys.map((key) => starts.get(hashKey(key)) ?? 0)).toEqual([1, 1]);
    } finally {
      batch.cancel();
      for (const unsubscribe of subscriptions) {
        unsubscribe();
      }
      client.clear();
    }
  });
}

const NAMED_ENTITY = "00000000-0000-4000-8000-0000000000e1";
const OTHER_ENTITY = "00000000-0000-4000-8000-0000000000e2";
const LOST_REPLY = new TypeError("Failed to fetch");

test.each<{
  name: string;
  answer: ChangedEntities | typeof LOST_REPLY;
  otherIsStale: boolean;
}>([
  {
    name: "names the changed entities",
    answer: { type: "named", entityIds: [NAMED_ENTITY] },
    otherIsStale: false,
  },
  {
    name: "cannot name them",
    answer: { type: "unknown" },
    otherIsStale: true,
  },
  { name: "is lost", answer: LOST_REPLY, otherIsStale: true },
])(
  "a write whose answer $name refreshes the entities that may have changed",
  async ({ answer, otherIsStale }) => {
    const client = new QueryClient();
    const named = entitiesKeys.detail(WORKSPACE_ID, NAMED_ENTITY);
    const other = entitiesKeys.detail(WORKSPACE_ID, OTHER_ENTITY);
    const list = entitiesKeys.folders(WORKSPACE_ID);
    for (const queryKey of [named, other, list]) {
      client.setQueryData(queryKey, { seeded: true });
    }
    try {
      const outcome = await Result.tryPromise(
        async () =>
          await resourceMutation({
            mutation: "translateAnswers",
            queryClient: client,
            mutationFn: async (_variables: { workspaceId: string }) => {
              if (answer instanceof TypeError) {
                throw answer;
              }
              return { changedEntities: answer };
            },
          })({ workspaceId: WORKSPACE_ID }),
      );
      expect(Result.isError(outcome)).toBe(answer === LOST_REPLY);
      const isStale = (queryKey: QueryKey) =>
        client.getQueryState(queryKey)?.isInvalidated;
      expect(isStale(named)).toBe(true);
      expect(isStale(list)).toBe(true);
      expect(isStale(other)).toBe(otherIsStale);
    } finally {
      client.clear();
    }
  },
);

test.each(["local", "event", "reconnect"])(
  "workspace-set readers become stale only for a contained workspace on %s",
  async (delivery) => {
    const client = new QueryClient();
    const batch = (name: string, workspaceIds: readonly string[]) => {
      const options = resourceQueryOptions(
        {
          queryKey: ["workspace-set-reader", name],
          initialData: 0,
          queryFn: async () => 1,
        },
        {
          resources: [RESOURCE_TYPE.ENTITY],
          scope: { type: "workspace-set", workspaceIds },
        },
      );
      client.getQueryCache().build(client, options);
      return () => client.getQueryState(options.queryKey)?.isInvalidated;
    };
    const containing = batch("containing", [WORKSPACE_ID, "workspace-2"]);
    const alsoContaining = batch("also-containing", [
      "workspace-3",
      WORKSPACE_ID,
    ]);
    const unrelated = batch("unrelated", ["workspace-2", "workspace-3"]);
    const empty = batch("empty", []);
    try {
      if (delivery === "local") {
        await resourceMutation({
          mutation: "renameEntity",
          queryClient: client,
          mutationFn: async (_variables: {
            workspaceId: string;
            entityId: string;
          }) => undefined,
        })({ workspaceId: WORKSPACE_ID, entityId: "entity" });
      } else {
        const actions =
          delivery === "reconnect"
            ? getWorkspaceReconnectQueryActions({
                workspaceId: WORKSPACE_ID,
                queryClient: client,
              })
            : getWorkspaceRealtimeQueryActions(
                {
                  type: REALTIME_EVENT_TYPE.RESOURCE_SET_UPDATED,
                  resourceType: RESOURCE_TYPE.ENTITY,
                },
                { workspaceId: WORKSPACE_ID, queryClient: client },
              );
        applyWorkspaceRealtimeQueryActions(client, actions);
      }
      expect(containing()).toBe(true);
      expect(alsoContaining()).toBe(true);
      expect(unrelated()).toBe(false);
      expect(empty()).toBe(false);
    } finally {
      client.clear();
    }
  },
);

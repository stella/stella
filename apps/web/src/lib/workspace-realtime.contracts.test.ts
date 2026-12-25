import {
  QueryClient,
  type QueryKey,
  type QueryMeta,
  QueryObserver,
  queryOptions,
} from "@tanstack/react-query";
import { revokeOtherSessions, updateUser } from "better-auth/api";
import { organization } from "better-auth/plugins";
import { panic } from "better-result";
import { expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import * as v from "valibot";

import {
  REALTIME_EVENT_TYPE,
  RESOURCE_TYPE,
  type ResourceType,
} from "@stll/api-contract";
import {
  SESSION_SIGN_IN_MAP_PATH,
  SESSION_SIGN_IN_REVIEW_PATH,
  SESSION_SIGN_INS_PATH,
} from "@stll/api-contract/session-sign-ins";
import { SIGNAL_VIEW } from "@stll/api-contract/signals";
import { rejectionOf } from "@stll/property-testing/rejection";
import {
  type ArrowFunctionExpression,
  type Function as OxcFunction,
  type Node,
  type ParsedSource,
  parseSource,
  walk,
} from "@stll/scripts/src/syntax-tree";

import {
  avtKeys,
  reviewHistoryOptions,
  verificationRunOptions,
} from "@/features/avt/queries";
import { linkIconOptions } from "@/features/chat/link-icons";
import { MEMBER_SESSION } from "@/lib/account/auth-session.test-fixtures";
import { getAnalytics } from "@/lib/analytics/provider";
import { rootKeys, sessionOptions } from "@/lib/auth-query-options";
import { APIError, apiErrorOrigin } from "@/lib/errors/api";
import { fileMetadataOptions } from "@/lib/files/file-metadata-query";
import { fileMetadataByFieldQueryRoot } from "@/lib/files/file-metadata-query.logic";
import { fileOptions, textFileOptions } from "@/lib/files/queries";
import {
  inboxCountOptions,
  inboxKeys,
  inboxSignalOptions,
} from "@/lib/inbox/queries";
import { INVOICE_PREFILL_PERMISSION } from "@/lib/organization/permissions/permission-grant";
import { ownerGrant } from "@/lib/organization/permissions/permission-grant.test-fixtures";
import {
  agentSkillsQueryRoot,
  catalogueQueryRoot,
  legalListsQueryRoot,
  mcpQueryRoot,
} from "@/lib/resource-query-roots.logic";
import type { ViewLayout } from "@/lib/types";
import {
  getWorkspaceRealtimeQueryActions,
  getWorkspaceReconnectQueryActions,
  RESOURCE_MUTATION_CONTRACTS,
  resourceMutation,
} from "@/lib/workspace-realtime";
import { workspacesKeys } from "@/lib/workspaces/queries.logic";
import { entityOptions } from "@/lib/workspaces/queries/entities";
import { entitiesKeys } from "@/lib/workspaces/queries/entities.logic";
import { entityVersionsOptions } from "@/lib/workspaces/queries/entity-versions";
import {
  entityViewKeys,
  entityViewRowsOptions,
} from "@/lib/workspaces/queries/entity-views";
import {
  invoiceByIdOptions,
  invoicePrefillOptions,
  invoicesInfiniteOptions,
  invoicesKeys,
} from "@/lib/workspaces/queries/invoices";
import { legalListKeys } from "@/lib/workspaces/queries/legal-lists";
import { myWorkKeys } from "@/lib/workspaces/queries/my-work";
import { taskKeys } from "@/lib/workspaces/queries/tasks";
import {
  timeEntriesKeys,
  timeEntriesOptions,
} from "@/lib/workspaces/queries/time-entries";
import { RESOURCE_MUTATION_WRITES } from "@/lib/workspaces/realtime-mutation-writes";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";
import { applyResourceQueryActions } from "@/testing/resource-query-actions.test-fixtures";

const WORKSPACE_ID = "workspace-rename";
const OTHER_WORKSPACE_ID = "workspace-other";
const FIELD_ID = "field-file";
const RUN_ID = "00000000-0000-4000-8000-0000000000a1";
const ENTITY_ID = "00000000-0000-4000-8000-0000000000e1";
const ORGANIZATION_ID = "organization-rename";
const USER_ID = "user-rename";
const CONTRACT_SESSION = {
  ...MEMBER_SESSION,
  user: { ...MEMBER_SESSION.user, id: USER_ID },
  session: {
    ...MEMBER_SESSION.session,
    userId: USER_ID,
    activeOrganizationId: ORGANIZATION_ID,
  },
} satisfies typeof MEMBER_SESSION;
const coverageLayout = {
  version: 1,
  type: "table",
  filters: [],
  sorts: [],
  hiddenProperties: [],
  calculations: [],
  columnOrder: [],
  columnPinning: [],
} as const satisfies ViewLayout;

// Frozen when each write moved onto resourceMutation; regenerating the
// census never rewrites it.
const migratedTargetsSchema = v.object({
  migratedMutationTargets: v.record(v.string(), v.array(v.string())),
});

type PreviousInvalidation = {
  target: QueryKey;
  readers: { queryKey: QueryKey; meta?: QueryMeta }[];
};

// Historical factory names are resolved with current production keys and reader metadata.
const previousInvalidationFor = (factory: string): PreviousInvalidation => {
  switch (factory) {
    case "agentSkillsQueryRoot": {
      const target = agentSkillsQueryRoot();
      return { target, readers: [{ queryKey: target }] };
    }
    case "catalogueKeys.all": {
      const target = catalogueQueryRoot();
      return { target, readers: [{ queryKey: target }] };
    }
    case "knowledgeKeys.mcp.all":
    case "mcpQueryRoot": {
      const target = mcpQueryRoot();
      return { target, readers: [{ queryKey: target }] };
    }
    case "invoicesKeys.all": {
      const target = invoicesKeys.all(WORKSPACE_ID);
      const grant = ownerGrant(INVOICE_PREFILL_PERMISSION);
      const readers = [
        invoiceByIdOptions(grant, {
          workspaceId: WORKSPACE_ID,
          invoiceId: "invoice-coverage",
        }),
        invoicePrefillOptions(grant, { workspaceId: WORKSPACE_ID }),
        invoicesInfiniteOptions(grant, {
          workspaceId: WORKSPACE_ID,
          limit: 20,
          documentType: null,
        }),
      ];
      return {
        target,
        readers: readers.map((reader) => ({
          queryKey: reader.queryKey,
          meta: reader.meta,
        })),
      };
    }
    case "timeEntriesKeys.all": {
      const target = timeEntriesKeys.all(WORKSPACE_ID);
      const { queryKey, meta } = timeEntriesOptions(WORKSPACE_ID, USER_ID);
      return { target, readers: [{ queryKey, meta }] };
    }
    case "taskKeys.all": {
      const target = taskKeys.all(WORKSPACE_ID);
      return { target, readers: [{ queryKey: target }] };
    }
    case "myWorkKeys.all": {
      const target = myWorkKeys.all;
      return { target, readers: [{ queryKey: target }] };
    }
    case "workspacesKeys.overview": {
      const target = workspacesKeys.overview(WORKSPACE_ID);
      return { target, readers: [{ queryKey: target }] };
    }
    case "legalListsQueryRoot": {
      const target = legalListsQueryRoot(WORKSPACE_ID);
      return { target, readers: [{ queryKey: target }] };
    }
    case "legalListKeys.items": {
      const target = legalListKeys.items(WORKSPACE_ID, "list-coverage");
      return { target, readers: [{ queryKey: target }] };
    }
    case "entitiesKeys.all": {
      const target = entitiesKeys.all(WORKSPACE_ID);
      return { target, readers: [{ queryKey: target }] };
    }
    case "entityViewKeys.all": {
      const target = entityViewKeys.all(ORGANIZATION_ID, USER_ID);
      const readers = [
        entityViewRowsOptions({
          organizationId: ORGANIZATION_ID,
          userId: USER_ID,
          scope: { type: "matter", matterId: WORKSPACE_ID },
          layout: coverageLayout,
          inboxView: SIGNAL_VIEW.OPEN,
        }),
        entityViewRowsOptions({
          organizationId: ORGANIZATION_ID,
          userId: USER_ID,
          scope: { type: "organization" },
          layout: coverageLayout,
          inboxView: SIGNAL_VIEW.OPEN,
        }),
      ];
      return {
        target,
        readers: readers.map(({ queryKey, meta }) => ({ queryKey, meta })),
      };
    }
    case "inboxKeys.all": {
      const target = inboxKeys.all(ORGANIZATION_ID, USER_ID);
      const readers = [
        inboxCountOptions(ORGANIZATION_ID, USER_ID),
        inboxSignalOptions(ORGANIZATION_ID, USER_ID, "signal-rename"),
      ];
      return {
        target,
        readers: readers.map(({ queryKey, meta }) => ({ queryKey, meta })),
      };
    }
    case "fileMetadataByFieldQueryRoot": {
      const target = fileMetadataByFieldQueryRoot({
        workspaceId: WORKSPACE_ID,
        fieldId: FIELD_ID,
      });
      const { queryKey, meta } = fileMetadataOptions({
        workspaceId: WORKSPACE_ID,
        fieldId: FIELD_ID,
      });
      return { target, readers: [{ queryKey, meta }] };
    }
    case "avtKeys.reviewHistoryOfRun": {
      const target = avtKeys.reviewHistoryOfRun(WORKSPACE_ID, RUN_ID);
      const { queryKey, meta } = reviewHistoryOptions({
        workspaceId: WORKSPACE_ID,
        runId: RUN_ID,
      });
      return { target, readers: [{ queryKey, meta }] };
    }
    case "avtKeys.run": {
      const target = avtKeys.run(WORKSPACE_ID, RUN_ID);
      const { queryKey, meta } = verificationRunOptions(WORKSPACE_ID, RUN_ID);
      return { target, readers: [{ queryKey, meta }] };
    }
    default:
      throw new TypeError(`No production key resolver for ${factory}`);
  }
};

/** Whether a reader declares that this write keeps its cache current in
 *  place, so the write's commit leaves it fresh. */
const keptCurrentBy = (meta: QueryMeta | undefined, mutation: string) => {
  const reads = meta?.resourceReads;
  return (
    reads !== undefined &&
    !("type" in reads) &&
    reads.keptCurrentBy?.some((name) => name === mutation) === true
  );
};

const isQueryKeyPrefix = (prefix: QueryKey, key: QueryKey) =>
  prefix.length <= key.length &&
  prefix.every(
    (part, index) => JSON.stringify(part) === JSON.stringify(key[index]),
  );

test("independent readers stay fresh across every resource event and reconnect", async () => {
  const queryClient = new QueryClient();
  const independent = resourceQueryOptions(
    queryOptions({
      queryKey: ["immutable-plan"],
      queryFn: async () => "plan",
      staleTime: Infinity,
    }),
    { type: "independent" },
  );
  const icon = linkIconOptions("example.test");
  for (const { queryKey, meta } of [independent, icon]) {
    queryClient.getQueryCache().build(queryClient, {
      queryKey,
      meta,
      queryFn: async () => null,
    });
  }
  try {
    for (const resourceType of Object.values(RESOURCE_TYPE)) {
      await applyResourceQueryActions(
        queryClient,
        getWorkspaceRealtimeQueryActions(
          {
            type: REALTIME_EVENT_TYPE.RESOURCE_SET_UPDATED,
            resourceType,
          },
          { queryClient, workspaceId: WORKSPACE_ID },
        ),
      );
    }
    await applyResourceQueryActions(
      queryClient,
      getWorkspaceReconnectQueryActions({
        queryClient,
        workspaceId: WORKSPACE_ID,
      }),
    );
    expect(queryClient.getQueryState(independent.queryKey)?.isInvalidated).toBe(
      false,
    );
    expect(queryClient.getQueryState(icon.queryKey)?.isInvalidated).toBe(false);
  } finally {
    queryClient.clear();
  }
});

const isContractName = (
  name: string,
): name is keyof typeof RESOURCE_MUTATION_CONTRACTS =>
  Object.hasOwn(RESOURCE_MUTATION_CONTRACTS, name);

test("each migrated mutation still invalidates every prior cache target", async () => {
  const root = path.resolve(import.meta.dir, "../../../../");
  const { migratedMutationTargets } = v.parse(
    migratedTargetsSchema,
    JSON.parse(
      readFileSync(
        path.join(root, "scripts/mutation-query-invalidation-baseline.json"),
        "utf-8",
      ),
    ),
  );
  const migrated = Object.entries(migratedMutationTargets);
  expect(migrated.length).toBeGreaterThan(0);
  for (const [mutation, factories] of migrated) {
    if (
      !isContractName(mutation) ||
      mutation === "updateUser" ||
      isPublicTokenMutation(mutation)
    ) {
      throw new TypeError(`Frozen targets name no contract: ${mutation}`);
    }
    expect({ mutation, factories: factories.length > 0 }).toEqual({
      mutation,
      factories: true,
    });
    const targets = factories.map(previousInvalidationFor);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    queryClient.setQueryData(sessionOptions.queryKey, CONTRACT_SESSION);
    try {
      for (const { target, readers } of targets) {
        expect(readers.length).toBeGreaterThan(0);
        for (const { queryKey, meta } of readers) {
          expect(isQueryKeyPrefix(target, queryKey)).toBe(true);
          queryClient.getQueryCache().build(queryClient, {
            queryKey,
            ...(meta ? { meta } : {}),
            queryFn: async () => null,
          });
          expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(
            false,
          );
        }
      }
      const write = resourceMutation({
        mutation,
        queryClient,
        mutationFn: async ({
          workspaceId,
          entityId,
        }: {
          workspaceId: string;
          entityId: string;
        }) => ({
          workspaceId,
          changedEntities: { type: "named" as const, entityIds: [entityId] },
        }),
      });
      await write({ workspaceId: WORKSPACE_ID, entityId: ENTITY_ID });
      // A prior target is still covered: marked stale, or kept current in
      // place by the write itself (the reader names it), never dropped.
      for (const { readers } of targets) {
        for (const { queryKey, meta } of readers) {
          const inPlace = keptCurrentBy(meta, mutation);
          expect({
            mutation,
            queryKey,
            invalidated: queryClient.getQueryState(queryKey)?.isInvalidated,
          }).toEqual({ mutation, queryKey, invalidated: !inPlace });
        }
      }
    } finally {
      queryClient.clear();
    }
  }
});

test.each([
  { answer: "confirmed", readAgain: false },
  { answer: "lost", readAgain: true },
])(
  "a reader a write keeps current is read again: $readAgain, with its answer $answer",
  async ({ answer, readAgain }) => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(sessionOptions.queryKey, CONTRACT_SESSION);
    const { queryKey, meta } = resourceQueryOptions(
      queryOptions({ queryKey: ["kept-current"], queryFn: async () => null }),
      {
        resources: [RESOURCE_TYPE.CLAUSE],
        scope: { type: "organization", organizationId: ORGANIZATION_ID },
        keptCurrentBy: ["deleteClause"],
      },
    );
    queryClient.getQueryCache().build(queryClient, { queryKey, meta });
    const remove = resourceMutation({
      mutation: "deleteClause",
      queryClient,
      scope: { type: "organization" },
      mutationFn: async () => {
        if (answer === "lost") {
          throw new APIError({
            status: 0,
            transportKind: "network",
            message: "Answer lost",
          });
        }
        return await Promise.resolve(null);
      },
    });
    try {
      const outcome = await Promise.allSettled([remove()]);
      expect(outcome[0].status).toBe(readAgain ? "rejected" : "fulfilled");
      expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(
        readAgain,
      );
    } finally {
      queryClient.clear();
    }
  },
);

test("organization mutations invalidate organization readers without touching workspace readers", async () => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  queryClient.setQueryData(sessionOptions.queryKey, CONTRACT_SESSION);
  const organizationReader = resourceQueryOptions(
    queryOptions({
      queryKey: ["mcp", "organization"],
      queryFn: async () => "organization",
    }),
    {
      resources: [RESOURCE_TYPE.MCP_CONNECTOR],
      scope: { type: "organization", organizationId: ORGANIZATION_ID },
    },
  );
  const workspaceReader = resourceQueryOptions(
    queryOptions({
      queryKey: ["mcp", "workspace", WORKSPACE_ID],
      queryFn: async () => "workspace",
    }),
    {
      resources: [RESOURCE_TYPE.MCP_CONNECTOR],
      scope: { type: "workspace", workspaceId: WORKSPACE_ID },
    },
  );
  try {
    await Promise.all([
      queryClient.query(organizationReader),
      queryClient.query(workspaceReader),
    ]);
    const update = resourceMutation({
      mutation: "updateNativeTool",
      queryClient,
      scope: { type: "organization" },
      mutationFn: async (enabled: boolean) => enabled,
    });

    await update(true);

    expect(
      queryClient.getQueryState(organizationReader.queryKey)?.isInvalidated,
    ).toBe(true);
    expect(
      queryClient.getQueryState(workspaceReader.queryKey)?.isInvalidated,
    ).toBe(false);
    expect(
      queryClient
        .getQueryCache()
        .getAll()
        .some(({ queryKey }) => queryKey.includes(ORGANIZATION_ID)),
    ).toBe(false);
  } finally {
    queryClient.clear();
  }
});

// A public page's token write has no member session to refresh.
// The page each one serves, so the list names its writes on its own.
const PUBLIC_TOKEN_MUTATIONS = {
  openInvoiceLinkFile: "/invoice-link",
  unsubscribeFromEmail: "/unsubscribe",
} as const;
type PublicTokenMutation = keyof typeof PUBLIC_TOKEN_MUTATIONS;
const isPublicTokenMutation = (name: string): name is PublicTokenMutation =>
  Object.hasOwn(PUBLIC_TOKEN_MUTATIONS, name);

test("every contract has its writes, and every writes entry a contract", () => {
  expect(Object.keys(RESOURCE_MUTATION_WRITES).toSorted()).toEqual(
    Object.keys(RESOURCE_MUTATION_CONTRACTS).toSorted(),
  );
  for (const writes of Object.values(RESOURCE_MUTATION_WRITES)) {
    expect(writes.length).toBeGreaterThan(0);
  }
});

test("public token contracts write only public routes", () => {
  for (const [name, writes] of Object.entries(RESOURCE_MUTATION_WRITES)) {
    expect(writes.every(({ route }) => route.startsWith("/public/"))).toBe(
      isPublicTokenMutation(name),
    );
  }
});

test("a public token write settles without touching any session query", async () => {
  const queryClient = new QueryClient();
  queryClient.setQueryData(rootKeys.session, {
    user: { id: "profile-user" },
    session: { activeOrganizationId: "profile-organization" },
  });
  queryClient.getQueryCache().build(queryClient, {
    queryKey: ["registered-reader", "invoice"],
    queryFn: async () => null,
    meta: {
      resourceReads: {
        resources: [RESOURCE_TYPE.INVOICE],
        scope: { type: "workspace", workspaceId: WORKSPACE_ID },
      },
    },
  });
  const invalidate = spyOn(queryClient, "invalidateQueries");
  const committed = new Blob(["invoice"]);
  try {
    const write = resourceMutation({
      mutation: "openInvoiceLinkFile",
      queryClient,
      scope: { type: "public-token" },
      mutationFn: async ({ token }: { token: string }) =>
        token === "link-token" ? committed : panic("Unexpected link token"),
    });
    expect(await write({ token: "link-token" })).toBe(committed);
    expect(invalidate).not.toHaveBeenCalled();
  } finally {
    invalidate.mockRestore();
    queryClient.clear();
  }
});

test.each([
  { name: "the same organization", organizationId: "profile-organization" },
  { name: "no organization", organizationId: null },
])(
  "a contact change under $name reaches only a read that names one",
  async ({ organizationId }) => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(rootKeys.session, {
      user: { id: "profile-user" },
      session: { activeOrganizationId: organizationId },
    });
    const queryKey = ["registered-reader", "names"];
    queryClient.getQueryCache().build(queryClient, {
      queryKey,
      queryFn: async () => null,
      meta: {
        resourceReads: {
          resources: [RESOURCE_TYPE.ENTITY],
          scope: { type: "workspace", workspaceId: WORKSPACE_ID },
          organizationReads: {
            organizationId,
            resources: [RESOURCE_TYPE.CONTACT],
          },
        },
      },
    });
    queryClient.setQueryData(queryKey, null);
    await resourceMutation({
      mutation: "updateContact",
      queryClient,
      scope: { type: "organization" },
      mutationFn: async () => null,
    })();
    expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(
      organizationId !== null,
    );
    queryClient.clear();
  },
);

test("cache invalidation failures preserve every registered mutation's committed result", async () => {
  const mutationNames = Object.keys(RESOURCE_MUTATION_CONTRACTS).filter(
    (
      name,
    ): name is Exclude<
      keyof typeof RESOURCE_MUTATION_CONTRACTS,
      PublicTokenMutation
    > =>
      Object.hasOwn(RESOURCE_MUTATION_CONTRACTS, name) &&
      !isPublicTokenMutation(name),
  );
  for (const mutation of mutationNames) {
    const queryClient = new QueryClient();
    queryClient.setQueryData(rootKeys.session, {
      user: { id: "profile-user" },
      session: { activeOrganizationId: "profile-organization" },
    });
    // A registered reader of what the write changes, so every contract has
    // something to refresh, including one whose resource has no static scope.
    const [resource, ...resources] =
      RESOURCE_MUTATION_CONTRACTS[mutation].resources;
    queryClient.getQueryCache().build(queryClient, {
      queryKey: ["registered-reader", mutation],
      queryFn: async () => null,
      meta: {
        resourceReads: {
          resources: [resource, ...resources],
          scope: { type: "workspace", workspaceId: WORKSPACE_ID },
          ...(mutation === "updateUser"
            ? {
                organizationReads: {
                  organizationId: "profile-organization",
                  resources: [RESOURCE_TYPE.USER],
                },
              }
            : {}),
        },
      },
    });
    const failure = new TypeError("Cache invalidation unavailable");
    const invalidate = spyOn(
      queryClient,
      "invalidateQueries",
    ).mockRejectedValue(failure);
    const capture = spyOn(getAnalytics(), "captureError");
    const committed = {
      workspaceId: WORKSPACE_ID,
      name: "confirmed",
      changedEntities: { type: "named" as const, entityIds: [ENTITY_ID] },
    };
    const write =
      mutation === "updateUser"
        ? resourceMutation({
            mutation,
            queryClient,
            scope: {
              type: "organization-projection",
              userId: "profile-user",
              organizationId: "profile-organization",
            },
            mutationFn: async () => committed,
          })
        : resourceMutation({
            mutation,
            queryClient,
            mutationFn: async () => committed,
          });
    try {
      expect(
        await write({ workspaceId: WORKSPACE_ID, entityId: ENTITY_ID }),
      ).toBe(committed);
      expect(invalidate).toHaveBeenCalled();
      expect(capture).toHaveBeenCalledWith(
        expect.objectContaining({ cause: failure }),
        {
          fingerprintKey: "detached:resource-query.invalidate",
          scope: {
            type: "handler",
            handlerId: "detached:resource-query.invalidate",
          },
          context: {
            type: "detached",
            operation: "resource-query.invalidate",
          },
        },
      );
    } finally {
      invalidate.mockRestore();
      capture.mockRestore();
      queryClient.clear();
    }
  }
});

test("entity-view and inbox readers register rename dependencies and preserve work-family refresh", async () => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  queryClient.setQueryData(sessionOptions.queryKey, CONTRACT_SESSION);
  const layout = {
    version: 1,
    type: "table",
    filters: [],
    sorts: [],
    hiddenProperties: [],
    calculations: [],
    columnOrder: [],
    columnPinning: [],
  } as const satisfies ViewLayout;
  const matterView = (matterId: string) =>
    entityViewRowsOptions({
      organizationId: ORGANIZATION_ID,
      userId: USER_ID,
      scope: { type: "matter", matterId },
      layout,
      inboxView: SIGNAL_VIEW.OPEN,
    });
  const readers = [
    matterView(WORKSPACE_ID),
    matterView(OTHER_WORKSPACE_ID),
    entityViewRowsOptions({
      organizationId: ORGANIZATION_ID,
      userId: USER_ID,
      scope: { type: "organization" },
      layout,
      inboxView: SIGNAL_VIEW.OPEN,
    }),
    inboxCountOptions(ORGANIZATION_ID, USER_ID),
    inboxSignalOptions(ORGANIZATION_ID, USER_ID, "signal"),
  ];
  const isolated = fileMetadataOptions({
    workspaceId: OTHER_WORKSPACE_ID,
    fieldId: FIELD_ID,
  });
  const seed = async ({ queryKey, meta }: FileReaderIdentity) =>
    queryClient.query(
      queryOptions({
        queryKey,
        meta,
        queryFn: async () => ({ name: "Original" }),
      }),
    );
  try {
    for (const { meta } of readers) {
      expect(meta.resourceReads.resources).toContain(RESOURCE_TYPE.ENTITY);
    }
    expect(readers.at(0)?.meta.resourceReads.scope).toEqual({
      type: "workspace",
      workspaceId: WORKSPACE_ID,
    });
    await Promise.all([...readers, isolated].map(seed));
    for (const { queryKey } of [...readers, isolated]) {
      expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(false);
    }
    const rename = resourceMutation({
      mutation: "renameEntity",
      queryClient,
      mutationFn: async ({
        name,
      }: {
        workspaceId: string;
        entityId: string;
        name: string;
      }) => ({
        name,
      }),
    });
    await rename({
      workspaceId: WORKSPACE_ID,
      entityId: ENTITY_ID,
      name: "Renamed",
    });
    // The existing work-family prefix refreshes all its matter and organization projections.
    for (const { queryKey } of readers) {
      expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(true);
    }
    expect(queryClient.getQueryState(isolated.queryKey)?.isInvalidated).toBe(
      false,
    );
  } finally {
    queryClient.clear();
  }
});

const textOf = (source: ParsedSource, node: Node) =>
  source.sourceText.slice(node.start, node.end);

/** oxc wraps an optional chain in a node of its own; the reads look through it. */
const unchain = (node: Node): Node =>
  node.type === "ChainExpression" ? node.expression : node;

const syntaxValue = (node: Node): Node => {
  if (
    node.type === "TSAsExpression" ||
    node.type === "TSSatisfiesExpression" ||
    node.type === "ParenthesizedExpression"
  ) {
    return syntaxValue(node.expression);
  }
  return unchain(node);
};

/** A plain property key as written; a computed key never equals a plain name. */
const propertyKeyText = (source: ParsedSource, property: Node) =>
  property.type === "Property" && !property.computed
    ? textOf(source, property.key)
    : undefined;

/** A `key: value` entry: not a shorthand, a method or an accessor. */
const isKeyValue = (property: Node | undefined) =>
  property?.type === "Property" &&
  property.kind === "init" &&
  !property.method &&
  !property.shorthand;

/** A member's name; a private name keeps its `#`. */
const memberName = (node: Node) => {
  if (node.type !== "MemberExpression" || node.computed) {
    return undefined;
  }
  return node.property.type === "PrivateIdentifier"
    ? `#${node.property.name}`
    : node.property.name;
};

const propertyValue = (source: ParsedSource, node: Node, name: string) => {
  const value = syntaxValue(node);
  if (value.type !== "ObjectExpression") {
    throw new TypeError("Contract metadata must be an object literal");
  }
  const property = value.properties.find(
    (item) => propertyKeyText(source, item) === name,
  );
  if (property?.type !== "Property" || !isKeyValue(property)) {
    throw new TypeError(`Contract metadata lacks ${name}`);
  }
  return syntaxValue(property.value);
};

/** A module-level statement, an exported one included. */
const declarationOf = (statement: Node) =>
  statement.type === "ExportNamedDeclaration" ||
  statement.type === "ExportDefaultDeclaration"
    ? statement.declaration
    : statement;

type FunctionNode = ArrowFunctionExpression | OxcFunction;

const declarations = (source: ParsedSource) => {
  const values = new Map<string, Node>();
  const functions = new Map<string, FunctionNode>();
  for (const statement of source.program.body) {
    const declaration = declarationOf(statement);
    if (
      (declaration?.type === "FunctionDeclaration" ||
        declaration?.type === "TSDeclareFunction") &&
      declaration.id
    ) {
      functions.set(declaration.id.name, declaration);
      continue;
    }
    if (declaration?.type !== "VariableDeclaration") {
      continue;
    }
    for (const item of declaration.declarations) {
      if (item.id.type === "Identifier" && item.init) {
        values.set(item.id.name, item.init);
      }
    }
  }
  return { functions, values };
};

const imports = (source: ParsedSource) => {
  const bindings = new Map<string, { module: string; name: string }>();
  for (const statement of source.program.body) {
    if (statement.type !== "ImportDeclaration") {
      continue;
    }
    for (const binding of statement.specifiers) {
      if (binding.type === "ImportDefaultSpecifier") {
        bindings.set(binding.local.name, {
          module: statement.source.value,
          name: "default",
        });
      }
      if (binding.type === "ImportSpecifier") {
        bindings.set(binding.local.name, {
          module: statement.source.value,
          name:
            binding.imported.type === "Identifier"
              ? binding.imported.name
              : binding.imported.value,
        });
      }
    }
  }
  return bindings;
};

const stringValue = (node: Node | null | undefined) =>
  node?.type === "Literal" && typeof node.value === "string"
    ? node.value
    : undefined;

type AuthEndpointRoutesOptions = {
  sources: readonly ParsedSource[];
  /** The contract constants a path may name instead of a literal. */
  constants: ReadonlyMap<string, string>;
};

/**
 * The route and method of every `createAuthEndpoint(path, { method })` the
 * sources declare; the path is a literal or a named contract constant.
 */
const authEndpointRoutes = ({
  sources,
  constants,
}: AuthEndpointRoutesOptions) => {
  const routes = new Map<string, string>();
  for (const source of sources) {
    walk(source.program, (node) => {
      if (
        node.type !== "CallExpression" ||
        textOf(source, node.callee) !== "createAuthEndpoint"
      ) {
        return;
      }
      const pathNode = node.arguments.at(0);
      const options = node.arguments.at(1);
      let route = stringValue(pathNode);
      if (route === undefined && pathNode?.type === "Identifier") {
        route = constants.get(pathNode.name);
      }
      if (route === undefined || !options) {
        throw new TypeError(
          `Auth endpoint path must be a literal or a contract constant: ${textOf(source, node)}`,
        );
      }
      const method = stringValue(propertyValue(source, options, "method"));
      if (method === undefined) {
        throw new TypeError(`Auth endpoint ${route} must name its method`);
      }
      routes.set(route, method);
    });
  }
  return routes;
};

const exportedSafeHandlerConstructors = (source: ParsedSource) => {
  const names = new Set<string>();
  for (const statement of source.program.body) {
    if (
      statement.type !== "ExportNamedDeclaration" &&
      statement.type !== "ExportDefaultDeclaration"
    ) {
      continue;
    }
    const { declaration } = statement;
    let exportedNames: string[] = [];
    if (
      declaration?.type === "FunctionDeclaration" ||
      declaration?.type === "TSDeclareFunction"
    ) {
      exportedNames = declaration.id ? [declaration.id.name] : [];
    } else if (declaration?.type === "VariableDeclaration") {
      exportedNames = declaration.declarations.flatMap(({ id }) =>
        id.type === "Identifier" ? [id.name] : [],
      );
    }
    for (const name of exportedNames) {
      if (name.startsWith("createSafe")) {
        names.add(name);
      }
    }
  }
  return names;
};

const MAX_HANDLER_FACTORY_DEPTH = 12;

type HandlerResolverState = {
  seen: ReadonlySet<string>;
  depth: number;
  shadowed: ReadonlySet<string>;
};

type HandlerConfigurationCandidate = {
  configuration: Node | undefined;
};

const singleReturnExpression = (functionNode: FunctionNode) => {
  const { body } = functionNode;
  if (!body) {
    return undefined;
  }
  if (body.type !== "BlockStatement") {
    return body;
  }
  const [statement] = body.body;
  return body.body.length === 1 && statement?.type === "ReturnStatement"
    ? (statement.argument ?? undefined)
    : undefined;
};

const bindingNamesOf = (name: Node): string[] => {
  if (name.type === "Identifier") {
    return [name.name];
  }
  if (name.type === "TSParameterProperty") {
    return bindingNamesOf(name.parameter);
  }
  if (name.type === "AssignmentPattern") {
    return bindingNamesOf(name.left);
  }
  if (name.type === "RestElement") {
    return bindingNamesOf(name.argument);
  }
  if (name.type === "ObjectPattern") {
    return name.properties.flatMap((property) =>
      bindingNamesOf(
        property.type === "RestElement" ? property : property.value,
      ),
    );
  }
  if (name.type === "ArrayPattern") {
    return name.elements.flatMap((element) =>
      element === null ? [] : bindingNamesOf(element),
    );
  }
  return [];
};

const nextHandlerResolverState = (
  state: HandlerResolverState,
  localNames: readonly string[],
): HandlerResolverState => ({
  seen: state.seen,
  depth: state.depth + 1,
  shadowed: new Set([...state.shadowed, ...localNames]),
});

/** `export default <expression>` or `export = <expression>`. */
const exportedExpression = (source: ParsedSource) => {
  for (const statement of source.program.body) {
    if (statement.type === "TSExportAssignment") {
      return statement.expression;
    }
    if (
      statement.type === "ExportDefaultDeclaration" &&
      statement.declaration.type !== "FunctionDeclaration" &&
      statement.declaration.type !== "TSDeclareFunction" &&
      statement.declaration.type !== "ClassDeclaration" &&
      statement.declaration.type !== "TSInterfaceDeclaration"
    ) {
      return statement.declaration;
    }
  }
  return undefined;
};

const realtimeConfigurationOfHandler = (
  source: ParsedSource,
  safeHandlerConstructors: ReadonlySet<string>,
): Node | undefined => {
  const { functions, values } = declarations(source);
  const imported = imports(source);
  const exported = exportedExpression(source);
  if (!exported) {
    return undefined;
  }

  const configurationFrom = (expression: Node | undefined) => {
    if (!expression) {
      return undefined;
    }
    const value = syntaxValue(expression);
    return value.type === "Identifier" && values.has(value.name)
      ? values.get(value.name)
      : value;
  };

  const resolveFunction = (
    functionNode: FunctionNode,
    state: HandlerResolverState,
  ): HandlerConfigurationCandidate[] => {
    const returned = singleReturnExpression(functionNode);
    if (!returned) {
      return [];
    }
    const localNames = functionNode.params.flatMap(bindingNamesOf);
    const branch = resolve(
      returned,
      nextHandlerResolverState(state, localNames),
    );
    return branch.length === 1 ? branch : [];
  };

  const resolveLocal = (
    name: string,
    state: HandlerResolverState,
  ): HandlerConfigurationCandidate[] => {
    if (state.seen.has(name)) {
      return [];
    }
    const nextState = {
      ...state,
      seen: new Set(state.seen).add(name),
      depth: state.depth + 1,
    };
    const functionNode = functions.get(name);
    if (functionNode) {
      return resolveFunction(functionNode, nextState);
    }
    const initializer = values.get(name);
    return initializer ? resolve(initializer, nextState) : [];
  };

  const resolve = (
    expression: Node,
    state: HandlerResolverState,
  ): HandlerConfigurationCandidate[] => {
    if (state.depth > MAX_HANDLER_FACTORY_DEPTH) {
      return [];
    }
    const value = syntaxValue(expression);
    if (value.type === "Identifier") {
      if (state.shadowed.has(value.name)) {
        return [];
      }
      return resolveLocal(value.name, state);
    }
    if (
      value.type === "ArrowFunctionExpression" ||
      value.type === "FunctionExpression"
    ) {
      return resolveFunction(value, state);
    }
    if (value.type !== "CallExpression") {
      return [];
    }
    const callee = syntaxValue(value.callee);
    if (callee.type !== "Identifier") {
      return [];
    }
    if (state.shadowed.has(callee.name)) {
      return [];
    }
    const importBinding = imported.get(callee.name);
    if (
      importBinding?.module === "@/api/lib/api-handlers" &&
      safeHandlerConstructors.has(importBinding.name)
    ) {
      const argument = value.arguments.at(0);
      const argumentValue = argument ? syntaxValue(argument) : undefined;
      const resolvedArgument =
        argumentValue?.type === "Identifier" &&
        state.shadowed.has(argumentValue.name)
          ? undefined
          : configurationFrom(argument);
      return [{ configuration: resolvedArgument }];
    }
    return resolveLocal(callee.name, state);
  };

  const exportExpression =
    exported.type === "Identifier"
      ? (values.get(exported.name) ?? exported)
      : exported;
  const candidates = resolve(exportExpression, {
    seen: new Set(),
    depth: 0,
    shadowed: new Set(),
  });
  if (candidates.length !== 1) {
    return undefined;
  }
  const configuration = candidates.at(0)?.configuration;
  if (!configuration) {
    return undefined;
  }
  const value = syntaxValue(configuration);
  if (
    value.type !== "ObjectExpression" ||
    !value.properties.some(
      (property) => propertyKeyText(source, property) === "realtime",
    )
  ) {
    return undefined;
  }
  return value;
};

const handlerConfigurationFixture = (configuration: string) =>
  parseSource(
    "handler.fixture.ts",
    `import { createSafeHandler } from "@/api/lib/api-handlers";
import { entityRealtimeUpdates, organizationRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
const unrelatedConfiguration = { realtime: organizationRealtimeUpdates };
function registeredHandlerFactory() {
  return createSafeHandler(${configuration}, async () => undefined);
}
const routeHandler = () => registeredHandlerFactory();
export default routeHandler();`,
  );

const organizationPluginIsRegistered = (source: ParsedSource) => {
  const imported = imports(source);
  if (
    imported.get("organization")?.module !== "better-auth/plugins" ||
    imported.get("organization")?.name !== "organization" ||
    imported.get("betterAuth")?.module !== "better-auth" ||
    imported.get("betterAuth")?.name !== "betterAuth"
  ) {
    return false;
  }
  const evidence = new Set<"created" | "registered">();
  walk(source.program, (node) => {
    const initializer =
      node.type === "VariableDeclarator" && node.init
        ? unchain(node.init)
        : undefined;
    if (
      node.type === "VariableDeclarator" &&
      node.id.type === "Identifier" &&
      node.id.name === "organizationPlugin" &&
      initializer?.type === "CallExpression" &&
      initializer.callee.type === "Identifier" &&
      initializer.callee.name === "organization"
    ) {
      evidence.add("created");
    }
    if (
      node.type !== "CallExpression" ||
      node.callee.type !== "Identifier" ||
      node.callee.name !== "betterAuth"
    ) {
      return;
    }
    const options = node.arguments.at(0);
    if (options?.type !== "ObjectExpression") {
      return;
    }
    const plugins = options.properties.find(
      (property) =>
        isKeyValue(property) && propertyKeyText(source, property) === "plugins",
    );
    if (
      plugins?.type === "Property" &&
      plugins.value.type === "ArrayExpression"
    ) {
      const registered = plugins.value.elements.some(
        (plugin) =>
          plugin?.type === "Identifier" && plugin.name === "organizationPlugin",
      );
      if (registered) {
        evidence.add("registered");
      } else {
        evidence.delete("registered");
      }
    }
  });
  return evidence.has("created") && evidence.has("registered");
};

test("registered handler configuration follows local factory wrappers and keeps its realtime owner", () => {
  const apiRoot = path.resolve(import.meta.dir, "../../../../apps/api/src");
  const apiHandlers = parseSource(
    "api-handlers.ts",
    readFileSync(path.join(apiRoot, "lib/api-handlers.ts"), "utf-8"),
  );
  const safeHandlerConstructors = exportedSafeHandlerConstructors(apiHandlers);

  const valid = handlerConfigurationFixture(
    "{ realtime: entityRealtimeUpdates }",
  );
  const validConfiguration = realtimeConfigurationOfHandler(
    valid,
    safeHandlerConstructors,
  );
  if (!validConfiguration) {
    throw new TypeError("Factory fixture did not resolve its handler config");
  }
  const realtime = propertyValue(valid, validConfiguration, "realtime");
  if (realtime.type !== "Identifier") {
    throw new TypeError("Factory fixture lost its realtime identifier");
  }
  expect(realtime.name).toBe("entityRealtimeUpdates");
  expect(imports(valid).get("entityRealtimeUpdates")).toEqual({
    module: "@/api/handlers/realtime-resource-sets",
    name: "entityRealtimeUpdates",
  });

  const missing = handlerConfigurationFixture("{ permissions: {} }");
  expect(
    realtimeConfigurationOfHandler(missing, safeHandlerConstructors),
  ).toBeUndefined();

  const shadowed = parseSource(
    "handler-shadow.fixture.ts",
    `import { createSafeHandler } from "@/api/lib/api-handlers";
import { entityRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
const config = { realtime: entityRealtimeUpdates };
function registeredHandlerFactory(config: unknown) {
  return createSafeHandler(config, async () => undefined);
}
const routeHandler = () => registeredHandlerFactory({ permissions: {} });
export default routeHandler();`,
  );
  expect(
    realtimeConfigurationOfHandler(shadowed, safeHandlerConstructors),
  ).toBeUndefined();

  const shadowedImporter = parseSource(
    "handler-import-shadow.fixture.ts",
    `import { createSafeHandler } from "@/api/lib/api-handlers";
import { entityRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
const routeHandler = (createSafeHandler: unknown) => createSafeHandler({ realtime: entityRealtimeUpdates }, async () => undefined);
export default routeHandler(undefined);`,
  );
  expect(
    realtimeConfigurationOfHandler(shadowedImporter, safeHandlerConstructors),
  ).toBeUndefined();

  const misdirected = handlerConfigurationFixture(
    "{ realtime: organizationRealtimeUpdates }",
  );
  const misdirectedConfiguration = realtimeConfigurationOfHandler(
    misdirected,
    safeHandlerConstructors,
  );
  if (!misdirectedConfiguration) {
    throw new TypeError("Misdirected fixture did not resolve its config");
  }
  const misdirectedRealtime = propertyValue(
    misdirected,
    misdirectedConfiguration,
    "realtime",
  );
  if (misdirectedRealtime.type !== "Identifier") {
    throw new TypeError("Misdirected fixture lost its realtime identifier");
  }
  expect(imports(misdirected).get(misdirectedRealtime.name)?.name).not.toBe(
    "entityRealtimeUpdates",
  );
});

/** Handlers named directly in a `mount([routes({ … })], { prefix })` table. */
const mountedRouteHandlers = (source: ParsedSource) => {
  const mounted: { key: string; handler: string }[] = [];
  walk(source.program, (node) => {
    if (
      node.type !== "CallExpression" ||
      textOf(source, node.callee) !== "mount"
    ) {
      return;
    }
    const [tables, options] = node.arguments;
    if (!tables || options?.type !== "ObjectExpression") {
      return;
    }
    const prefixProperty = options.properties.find(
      (property) => propertyKeyText(source, property) === "prefix",
    );
    const prefix =
      prefixProperty?.type === "Property"
        ? stringValue(prefixProperty.value)
        : undefined;
    if (prefix === undefined) {
      return;
    }
    walk(tables, (table) => {
      const paths =
        table.type === "CallExpression" &&
        textOf(source, table.callee) === "routes"
          ? table.arguments.at(0)
          : undefined;
      if (paths?.type !== "ObjectExpression") {
        return;
      }
      for (const entry of paths.properties) {
        if (
          entry.type !== "Property" ||
          entry.value.type !== "ObjectExpression"
        ) {
          continue;
        }
        const suffix = stringValue(entry.key);
        for (const method of entry.value.properties) {
          const verb = propertyKeyText(source, method);
          if (
            suffix !== undefined &&
            verb !== undefined &&
            method.type === "Property" &&
            method.value.type === "Identifier"
          ) {
            mounted.push({
              key: `${verb} ${`${prefix}${suffix}`.replace(/\/$/u, "")}`,
              handler: method.value.name,
            });
          }
        }
      }
    });
  });
  return mounted;
};

test("every mutation resource declaration agrees with its registered backend route and realtime metadata", () => {
  const apiSourceRoot = path.resolve(
    import.meta.dir,
    "../../../../apps/api/src",
  );
  const readSource = (file: string) =>
    parseSource(file, readFileSync(path.resolve(apiSourceRoot, file), "utf-8"));
  const localImportFile = (specifier: string, sourceFile: string) => {
    if (specifier.startsWith("@/api/")) {
      return `${specifier.slice("@/api/".length)}.ts`;
    }
    if (specifier.startsWith(".")) {
      return path.posix.join(path.posix.dirname(sourceFile), `${specifier}.ts`);
    }
    throw new TypeError(
      `Realtime metadata import must be repository owned: ${specifier}`,
    );
  };
  const registeredRoutes = new Map<string, string[]>();
  const expectedRoutes = new Set(
    Object.values(RESOURCE_MUTATION_WRITES).flatMap((writes) =>
      writes.flatMap((write) =>
        write.type === "handler-route"
          ? [`${write.method} ${write.route}`]
          : [],
      ),
    ),
  );
  // A contract served only by route tables is skipped below. One that also
  // writes through the auth server is checked whole, so its tables are read.
  const expectedTableRoutes = new Set(
    Object.values(RESOURCE_MUTATION_WRITES).flatMap((writes) =>
      writes.some((write) => write.type !== "handler-route")
        ? writes.flatMap((write) =>
            write.type === "handler-route"
              ? [`${write.method} ${write.route}`]
              : [],
          )
        : [],
    ),
  );
  const routeFiles = [
    ...new Bun.Glob("handlers/**/routes.ts").scanSync({ cwd: apiSourceRoot }),
  ].toSorted();
  expect(routeFiles.length).toBeGreaterThan(0);
  for (const file of routeFiles) {
    const source = readSource(file);
    const bindings = imports(source);
    for (const { key, handler } of mountedRouteHandlers(source)) {
      const imported = bindings.get(handler);
      if (!expectedTableRoutes.has(key) || !imported) {
        continue;
      }
      if (imported.name !== "default") {
        throw new TypeError(
          `Registered handler must have an explicit default import: ${key}`,
        );
      }
      registeredRoutes.set(key, [
        ...(registeredRoutes.get(key) ?? []),
        localImportFile(imported.module, file),
      ]);
    }
    walk(source.program, (node) => {
      if (node.type !== "CallExpression") {
        return;
      }
      const method = memberName(node.callee)?.toUpperCase();
      const suffix = stringValue(node.arguments.at(0));
      const handlerArgument = node.arguments.at(1);
      const handler = handlerArgument ? unchain(handlerArgument) : undefined;
      if (
        node.callee.type !== "MemberExpression" ||
        method === undefined ||
        suffix === undefined ||
        handler?.type !== "MemberExpression" ||
        memberName(handler) !== "handler" ||
        handler.object.type !== "Identifier"
      ) {
        return;
      }
      let owner: Node = node.callee.object;
      while (
        owner.type === "CallExpression" &&
        memberName(owner.callee) !== undefined &&
        owner.callee.type === "MemberExpression"
      ) {
        owner = owner.callee.object;
      }
      if (owner.type !== "NewExpression") {
        return;
      }
      const options = owner.arguments.at(0);
      const imported = bindings.get(handler.object.name);
      if (options?.type !== "ObjectExpression" || !imported) {
        return;
      }
      const prefixProperty = options.properties.find(
        (property) => propertyKeyText(source, property) === "prefix",
      );
      const prefix =
        prefixProperty?.type === "Property" && isKeyValue(prefixProperty)
          ? stringValue(syntaxValue(prefixProperty.value))
          : undefined;
      if (prefix === undefined) {
        return;
      }
      const route =
        `${prefix.replace(/\/$/u, "")}/${suffix.replace(/^\//u, "")}`.replace(
          /\/$/u,
          "",
        );
      const key = `${method} ${route}`;
      if (!expectedRoutes.has(key)) {
        return;
      }
      const handlers = registeredRoutes.get(key) ?? [];
      if (imported.name !== "default") {
        throw new TypeError(
          `Registered handler must have an explicit default import: ${key}`,
        );
      }
      handlers.push(localImportFile(imported.module, file));
      registeredRoutes.set(key, handlers);
    });
  }
  const safeHandlerConstructors = exportedSafeHandlerConstructors(
    readSource("lib/api-handlers.ts"),
  );
  const organizationEndpoints = organization().endpoints;
  expect(organizationPluginIsRegistered(readSource("lib/auth.ts"))).toBe(true);
  // The API's own account session endpoints (`sessionSignInsClient`).
  const sessionSignInsEndpoints = authEndpointRoutes({
    sources: [
      readSource("lib/auth/session-lifetime.ts"),
      readSource("lib/auth/session-sign-ins-plugin.ts"),
    ],
    constants: new Map([
      ["SESSION_SIGN_IN_MAP_PATH", SESSION_SIGN_IN_MAP_PATH],
      ["SESSION_SIGN_IN_REVIEW_PATH", SESSION_SIGN_IN_REVIEW_PATH],
      ["SESSION_SIGN_INS_PATH", SESSION_SIGN_INS_PATH],
    ]),
  });
  for (const [name, writes] of Object.entries(RESOURCE_MUTATION_WRITES)) {
    if (!isContractName(name)) {
      throw new TypeError(`Writes without a contract: ${name}`);
    }
    const contract = RESOURCE_MUTATION_CONTRACTS[name];
    expect(writes.length).toBeGreaterThan(0);
    const observedResources = new Set<ResourceType>();
    let registeredWriteCount = 0;
    for (const write of writes) {
      if (
        write.type === "auth-core-endpoint" &&
        write.endpoint === "revokeOtherSessions"
      ) {
        expect(write.method).toBe(revokeOtherSessions.options.method);
        expect(write.route).toBe(revokeOtherSessions.path);
        expect(contract.resources).toEqual([RESOURCE_TYPE.USER]);
        observedResources.add(RESOURCE_TYPE.USER);
        registeredWriteCount += 1;
        continue;
      }
      if (write.type === "auth-core-endpoint") {
        const endpoint = updateUser();
        expect(write.endpoint).toBe("updateUser");
        expect(write.method).toBe(endpoint.options.method);
        expect(write.route).toBe(endpoint.path);
        expect(contract.resources).toEqual([RESOURCE_TYPE.USER]);
        const authSource = readSource("lib/auth.ts");
        expect(
          imports(authSource).get("createUserProjectionUpdateHook"),
        ).toEqual({
          module: "@/api/lib/auth/user-projection-updates",
          name: "createUserProjectionUpdateHook",
        });
        const registrations: string[] = [];
        walk(authSource.program, (node) => {
          if (
            node.type !== "CallExpression" ||
            textOf(authSource, node.callee) !== "betterAuth"
          ) {
            return;
          }
          const options = node.arguments.at(0);
          if (!options) {
            throw new TypeError("Auth options are missing");
          }
          const hook = propertyValue(
            authSource,
            propertyValue(
              authSource,
              propertyValue(
                authSource,
                propertyValue(authSource, options, "databaseHooks"),
                "user",
              ),
              "update",
            ),
            "after",
          );
          if (hook.type !== "CallExpression") {
            throw new TypeError(
              "User update after hook must register its owner",
            );
          }
          registrations.push(textOf(authSource, hook.callee));
        });
        expect(registrations).toHaveLength(1);
        expect(registrations.at(0)).toBe("createUserProjectionUpdateHook");
        observedResources.add(RESOURCE_TYPE.USER);
        registeredWriteCount += 1;
        continue;
      }
      if (
        write.type === "auth-plugin-endpoint" &&
        write.plugin === "session-sign-ins"
      ) {
        expect(sessionSignInsEndpoints.get(write.route)).toBe(write.method);
        expect(contract.resources).toEqual([RESOURCE_TYPE.USER]);
        observedResources.add(RESOURCE_TYPE.USER);
        registeredWriteCount += 1;
        continue;
      }
      if (write.type === "auth-plugin-endpoint") {
        const endpoint = organizationEndpoints[write.endpoint];
        expect(contract.resources).toEqual([RESOURCE_TYPE.ORGANIZATION]);
        expect(write.plugin).toBe("organization");
        expect(write.method).toBe(endpoint.options.method);
        expect(write.route).toBe(endpoint.path);
        observedResources.add(RESOURCE_TYPE.ORGANIZATION);
        registeredWriteCount += 1;
        continue;
      }
      const handlers = registeredRoutes.get(`${write.method} ${write.route}`);
      if (!handlers) {
        continue;
      }
      registeredWriteCount += 1;
      expect(handlers).toHaveLength(1);
      const handlerPath = handlers.at(0);
      if (!handlerPath) {
        throw new TypeError(
          `Mutation route has no unique backend handler: ${write.route}`,
        );
      }
      const handler = readSource(handlerPath);
      const config = realtimeConfigurationOfHandler(
        handler,
        safeHandlerConstructors,
      );
      if (!config) {
        throw new TypeError(
          `Handler has no explicit realtime configuration for ${write.method} ${write.route}`,
        );
      }
      const realtime = propertyValue(handler, config, "realtime");
      if (realtime.type !== "Identifier") {
        throw new TypeError(
          "Handler must name its realtime resource-set declaration",
        );
      }
      const realtimeImport = imports(handler).get(realtime.name);
      if (!realtimeImport) {
        throw new TypeError(
          "Handler realtime declaration must have an explicit import",
        );
      }
      const realtimeSource = readSource(
        localImportFile(realtimeImport.module, handlerPath),
      );
      const declared = declarations(realtimeSource).values.get(
        realtimeImport.name,
      );
      const realtimeDeclaration = declared ? unchain(declared) : undefined;
      if (realtimeDeclaration?.type !== "CallExpression") {
        throw new TypeError(
          "Realtime resources must be declared by a resource-set helper",
        );
      }
      const realtimeHelper = textOf(realtimeSource, realtimeDeclaration.callee);
      expect(realtimeHelper).toMatch(
        /^(?:workspace|organization)ResourceSetUpdates$/u,
      );
      expect(imports(realtimeSource).get(realtimeHelper)?.module).toBe(
        "@/api/lib/resource-set-realtime",
      );
      expect(imports(realtimeSource).get("RESOURCE_TYPE")).toEqual({
        module: "@stll/api-contract",
        name: "RESOURCE_TYPE",
      });
      const argument = realtimeDeclaration.arguments.at(0);
      if (!argument) {
        throw new TypeError("Realtime resource set has no resources");
      }
      const resourceNodes =
        argument.type === "ArrayExpression" ? argument.elements : [argument];
      const resources = resourceNodes.map((element) => {
        const resourceNode = element ? unchain(element) : undefined;
        const resourceName = resourceNode && memberName(resourceNode);
        if (
          resourceNode?.type !== "MemberExpression" ||
          resourceName === undefined ||
          textOf(realtimeSource, resourceNode.object) !== "RESOURCE_TYPE"
        ) {
          throw new TypeError(
            "Realtime resource must use the shared resource type owner",
          );
        }
        const resource = Object.entries(RESOURCE_TYPE).find(
          ([key]) => key === resourceName,
        );
        if (!resource) {
          throw new TypeError(
            `Unknown realtime resource type: ${resourceName}`,
          );
        }
        return resource[1];
      });
      const declaredResources: readonly string[] = contract.resources;
      for (const resource of resources) {
        observedResources.add(resource);
        expect(declaredResources).toContain(resource);
      }
    }
    if (registeredWriteCount === 0) {
      continue;
    }
    expect(registeredWriteCount).toBe(writes.length);
    expect([...observedResources].toSorted()).toEqual(
      [...contract.resources].toSorted(),
    );
  }
});

type FileReaderIdentity = { queryKey: QueryKey; meta: QueryMeta };

const fileReaderFixture = async () => {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Infinity, gcTime: Infinity },
    },
  });
  const names = new Map([
    [WORKSPACE_ID, "Original.pdf"],
    [OTHER_WORKSPACE_ID, "Other.pdf"],
  ]);
  let pendingRead = Promise.resolve(undefined);
  const optionsFor = (workspaceId: string) => {
    const key = { workspaceId, fieldId: FIELD_ID };
    // The storage boundary is fake; factory keys, metadata, cache and observers are real.
    const queryFn = async () => {
      await pendingRead;
      const fileName = names.get(workspaceId);
      if (!fileName) {
        throw new TypeError("Fixture matter has no file name");
      }
      return {
        fileId: "file-1",
        fileName,
        mimeType: "application/pdf",
        originalMimeType: "application/pdf",
        buffer: new ArrayBuffer(0),
        text: "File content",
      };
    };
    const options = ({ queryKey, meta }: FileReaderIdentity) =>
      queryOptions({ queryKey, meta, queryFn });
    return [
      options(fileOptions(key)),
      options(textFileOptions(key)),
      options(fileMetadataOptions(key)),
    ];
  };
  const readers = optionsFor(WORKSPACE_ID);
  const otherReaders = optionsFor(OTHER_WORKSPACE_ID);
  await Promise.all(
    [...readers, ...otherReaders].map(
      async (options) => await queryClient.query(options),
    ),
  );
  return {
    queryClient,
    readers,
    otherReaders,
    rename: (fileName: string) => names.set(WORKSPACE_ID, fileName),
    blockReads: () => {
      const pending = Promise.withResolvers<undefined>();
      pendingRead = pending.promise;
      return () => pending.resolve(undefined);
    },
  };
};

test("a committed entity rename marks actual file, text and metadata readers stale only in its matter", async () => {
  const fixture = await fileReaderFixture();
  const { queryClient, readers, otherReaders } = fixture;
  try {
    for (const { queryKey } of [...readers, ...otherReaders]) {
      expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(false);
    }
    const rename = resourceMutation({
      mutation: "renameEntity",
      queryClient,
      mutationFn: async ({
        name,
      }: {
        workspaceId: string;
        entityId: string;
        name: string;
      }) => {
        fixture.rename(name);
        return { name };
      },
    });
    expect(
      await rename({
        workspaceId: WORKSPACE_ID,
        entityId: ENTITY_ID,
        name: "Renamed.pdf",
      }),
    ).toEqual({ name: "Renamed.pdf" });
    for (const { queryKey } of readers) {
      expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(true);
    }
    for (const { queryKey } of otherReaders) {
      expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(false);
    }
    await queryClient.refetchQueries({ stale: true });
    for (const { queryKey } of readers) {
      expect(queryClient.getQueryData(queryKey)?.fileName).toBe("Renamed.pdf");
    }
    for (const { queryKey } of otherReaders) {
      expect(queryClient.getQueryData(queryKey)?.fileName).toBe("Other.pdf");
    }
  } finally {
    queryClient.clear();
  }
});

test.each([
  { transportKind: "network", status: 0, committed: true, refresh: true },
  { transportKind: "network", status: 0, committed: false, refresh: true },
  { transportKind: "timeout", status: 0, committed: true, refresh: true },
  { transportKind: "aborted", status: 0, committed: false, refresh: false },
  { transportKind: undefined, status: 409, committed: false, refresh: false },
] as const)(
  "a failed rename ($transportKind, $status, committed $committed) preserves the failure and reconciles only uncertain results in its own matter",
  async ({ transportKind, status, committed, refresh }) => {
    const fixture = await fileReaderFixture();
    const { queryClient, readers, otherReaders } = fixture;
    const failure = new APIError({
      ...apiErrorOrigin({ status, transportKind }),
      message: "Rename not confirmed",
    });
    try {
      const rename = resourceMutation({
        mutation: "renameEntity",
        queryClient,
        mutationFn: async () => {
          if (committed) {
            fixture.rename("Renamed.pdf");
          }
          throw failure;
        },
      });
      const rejected = await rejectionOf(
        rename({ workspaceId: WORKSPACE_ID, entityId: ENTITY_ID }),
      );
      expect(rejected).toBe(failure);
      for (const { queryKey } of readers) {
        expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(
          refresh,
        );
      }
      for (const { queryKey } of otherReaders) {
        expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(false);
      }
      await queryClient.refetchQueries({ stale: true });
      for (const { queryKey } of readers) {
        expect(queryClient.getQueryData(queryKey)?.fileName).toBe(
          committed ? "Renamed.pdf" : "Original.pdf",
        );
      }
    } finally {
      queryClient.clear();
    }
  },
);

test("a rejected rename leaves every actual file reader fresh", async () => {
  const { queryClient, readers, otherReaders } = await fileReaderFixture();
  try {
    const rename = resourceMutation({
      mutation: "renameEntity",
      queryClient,
      mutationFn: async () => {
        throw new TypeError("Rename was refused");
      },
    });
    const rejected = await rejectionOf(
      rename({ workspaceId: WORKSPACE_ID, entityId: ENTITY_ID }),
    );
    expect(rejected).toBeInstanceOf(TypeError);
    expect(rejected).toHaveProperty("message", "Rename was refused");
    for (const { queryKey } of [...readers, ...otherReaders]) {
      expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(false);
    }
    for (const { queryKey } of readers) {
      expect(queryClient.getQueryData(queryKey)?.fileName).toBe("Original.pdf");
    }
  } finally {
    queryClient.clear();
  }
});

test("a committed entity rename marks its entity and every entity collection stale, never another entity", async () => {
  const queryClient = new QueryClient();
  const otherEntityId = "00000000-0000-4000-8000-0000000000e2";
  const renamedKeys = [
    entitiesKeys.detail(WORKSPACE_ID, ENTITY_ID),
    entitiesKeys.versions(WORKSPACE_ID, ENTITY_ID),
  ];
  // Keys spanning many entities, including aggregates no collection list names.
  const collectionKeys = [
    entitiesKeys.all(WORKSPACE_ID),
    entitiesKeys.window({ workspaceId: WORKSPACE_ID, filters: [], sorts: [] }),
    entitiesKeys.folders(WORKSPACE_ID),
    entitiesKeys.files(WORKSPACE_ID),
    entitiesKeys.summariesCount(WORKSPACE_ID),
    workspacesKeys.activityAll(WORKSPACE_ID),
  ];
  const untouchedKeys = [
    entitiesKeys.detail(WORKSPACE_ID, otherEntityId),
    entitiesKeys.versions(WORKSPACE_ID, otherEntityId),
    entitiesKeys.detail(OTHER_WORKSPACE_ID, ENTITY_ID),
    entitiesKeys.files(OTHER_WORKSPACE_ID),
  ];
  for (const queryKey of [
    ...renamedKeys,
    ...collectionKeys,
    ...untouchedKeys,
  ]) {
    queryClient.setQueryData(queryKey, { seeded: true });
  }
  try {
    const rename = resourceMutation({
      mutation: "renameEntity",
      queryClient,
      mutationFn: async ({
        name,
      }: {
        workspaceId: string;
        entityId: string;
        name: string;
      }) => ({ name }),
    });
    await rename({
      workspaceId: WORKSPACE_ID,
      entityId: ENTITY_ID,
      name: "Renamed",
    });
    const stale = (queryKey: QueryKey) => ({
      queryKey,
      invalidated: queryClient.getQueryState(queryKey)?.isInvalidated,
    });
    for (const queryKey of [...renamedKeys, ...collectionKeys]) {
      expect(stale(queryKey)).toEqual({ queryKey, invalidated: true });
    }
    for (const queryKey of untouchedKeys) {
      expect(stale(queryKey)).toEqual({ queryKey, invalidated: false });
    }
  } finally {
    queryClient.clear();
  }
});

test("a committed entity rename leaves another entity's registered detail reader fresh", async () => {
  const queryClient = new QueryClient();
  const otherEntityId = "00000000-0000-4000-8000-0000000000e2";
  const renamed = entityOptions(WORKSPACE_ID, ENTITY_ID);
  const other = entityOptions(WORKSPACE_ID, otherEntityId);
  for (const [entityId, options] of [
    [ENTITY_ID, renamed],
    [otherEntityId, other],
  ] as const) {
    const queryKey = entitiesKeys.detail(WORKSPACE_ID, entityId);
    expect<QueryKey>(options.queryKey).toEqual(queryKey);
    expect(options.meta.resourceReads.resources).toContain(
      RESOURCE_TYPE.ENTITY,
    );
    // The factory's own key and reader metadata, without its fetch.
    queryClient
      .getQueryCache()
      .build(queryClient, { queryKey, meta: options.meta });
  }
  try {
    await resourceMutation({
      mutation: "renameEntity",
      queryClient,
      mutationFn: async (_variables: {
        workspaceId: string;
        entityId: string;
      }) => undefined,
    })({ workspaceId: WORKSPACE_ID, entityId: ENTITY_ID });
    expect(queryClient.getQueryState(renamed.queryKey)?.isInvalidated).toBe(
      true,
    );
    expect(queryClient.getQueryState(other.queryKey)?.isInvalidated).toBe(
      false,
    );
  } finally {
    queryClient.clear();
  }
});

test("an incoming entity rename refetches active file readers to the new filename without touching another matter", async () => {
  const fixture = await fileReaderFixture();
  const { queryClient, readers, otherReaders } = fixture;
  const subscriptions = readers.map((options) => {
    const observer = new QueryObserver(queryClient, options);
    return observer.subscribe(() => {});
  });
  const unblock = fixture.blockReads();
  try {
    fixture.rename("Remote rename.pdf");
    const actions = getWorkspaceRealtimeQueryActions(
      {
        type: REALTIME_EVENT_TYPE.RESOURCE_SET_UPDATED,
        resourceType: RESOURCE_TYPE.ENTITY,
      },
      { workspaceId: WORKSPACE_ID, queryClient },
    );
    await applyResourceQueryActions(queryClient, actions);
    for (const { queryKey } of readers) {
      expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(true);
    }
    for (const { queryKey } of otherReaders) {
      expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(false);
    }
    const completed = new Promise<void>((resolve) => {
      const unsubscribe = queryClient.getQueryCache().subscribe(() => {
        if (
          !readers.every(
            ({ queryKey }) =>
              queryClient.getQueryData(queryKey)?.fileName ===
              "Remote rename.pdf",
          )
        ) {
          return;
        }
        unsubscribe();
        resolve();
      });
    });
    unblock();
    await completed;
    for (const { queryKey } of readers) {
      expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(false);
      expect(queryClient.getQueryData(queryKey)?.fileName).toBe(
        "Remote rename.pdf",
      );
    }
    for (const { queryKey } of otherReaders) {
      expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(false);
      expect(queryClient.getQueryData(queryKey)?.fileName).toBe("Other.pdf");
    }
  } finally {
    unblock();
    for (const unsubscribe of subscriptions) {
      unsubscribe();
    }
    queryClient.clear();
  }
});

test("a SharePoint push refreshes only the linked document's registered version readers", async () => {
  const queryClient = new QueryClient();
  const document = { workspaceId: WORKSPACE_ID, entityId: ENTITY_ID };
  const affected = [
    entityVersionsOptions(document),
    entityVersionsOptions({
      ...document,
      filePropertyId: "00000000-0000-4000-8000-0000000000e3",
    }),
  ];
  const unrelated = [
    entityVersionsOptions({
      ...document,
      entityId: "00000000-0000-4000-8000-0000000000e2",
    }),
    entityVersionsOptions({ ...document, workspaceId: OTHER_WORKSPACE_ID }),
  ];
  try {
    for (const { queryKey, meta } of [...affected, ...unrelated]) {
      expect(meta.resourceReads.resources).toContain(
        RESOURCE_TYPE.ENTITY_VERSION,
      );
      queryClient.getQueryCache().build(queryClient, { queryKey, meta });
    }
    await resourceMutation({
      mutation: "pushSharepointLink",
      queryClient,
      mutationFn: async (_variables: typeof document) => undefined,
    })(document);
    for (const { queryKey } of affected) {
      expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(true);
    }
    for (const { queryKey } of unrelated) {
      expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(false);
    }
  } finally {
    queryClient.clear();
  }
});

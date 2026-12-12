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
import ts from "typescript6";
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
  avtKeys,
  reviewHistoryOptions,
  verificationRunOptions,
} from "@/features/avt/queries";
import { linkIconOptions } from "@/features/chat/link-icons";
import { MEMBER_SESSION } from "@/lib/account/auth-session.test-fixtures";
import { getAnalytics } from "@/lib/analytics/provider";
import { rootKeys, sessionOptions } from "@/lib/auth-query-options";
import { fileMetadataOptions } from "@/lib/files/file-metadata-query";
import { fileMetadataByFieldQueryRoot } from "@/lib/files/file-metadata-query.logic";
import { fileOptions, textFileOptions } from "@/lib/files/queries";
import {
  inboxCountOptions,
  inboxKeys,
  inboxSignalOptions,
} from "@/lib/inbox/queries";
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
      const readers = [
        invoiceByIdOptions(WORKSPACE_ID, "invoice-coverage"),
        invoicePrefillOptions(WORKSPACE_ID),
        invoicesInfiniteOptions(WORKSPACE_ID, 20, null),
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
      return { target, readers: [{ queryKey, ...(meta ? { meta } : {}) }] };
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
        }: {
          workspaceId: string;
          entityId: string;
        }) => ({
          workspaceId,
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
const PUBLIC_TOKEN_MUTATIONS = ["openInvoiceLinkFile"] as const;
type PublicTokenMutation = (typeof PUBLIC_TOKEN_MUTATIONS)[number];
const isPublicTokenMutation = (name: string): name is PublicTokenMutation =>
  PUBLIC_TOKEN_MUTATIONS.some((mutation) => mutation === name);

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
    const committed = { workspaceId: WORKSPACE_ID, name: "confirmed" };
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

const syntaxValue = (node: ts.Node): ts.Node => {
  if (
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isParenthesizedExpression(node)
  ) {
    return syntaxValue(node.expression);
  }
  return node;
};

const propertyValue = (node: ts.Node, name: string) => {
  const value = syntaxValue(node);
  if (!ts.isObjectLiteralExpression(value)) {
    throw new TypeError("Contract metadata must be an object literal");
  }
  const property = value.properties.find(
    (item) => item.name?.getText() === name,
  );
  if (!property || !ts.isPropertyAssignment(property)) {
    throw new TypeError(`Contract metadata lacks ${name}`);
  }
  return syntaxValue(property.initializer);
};

const declarations = (source: ts.SourceFile) => {
  const values = new Map<string, ts.Expression>();
  const functions = new Map<string, ts.FunctionDeclaration>();
  for (const statement of source.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name) {
      functions.set(statement.name.text, statement);
      continue;
    }
    if (!ts.isVariableStatement(statement)) {
      continue;
    }
    for (const declaration of statement.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name) && declaration.initializer) {
        values.set(declaration.name.text, declaration.initializer);
      }
    }
  }
  return { functions, values };
};

const imports = (source: ts.SourceFile) => {
  const bindings = new Map<string, { module: string; name: string }>();
  for (const statement of source.statements) {
    if (
      !ts.isImportDeclaration(statement) ||
      !ts.isStringLiteral(statement.moduleSpecifier)
    ) {
      continue;
    }
    if (statement.importClause?.name) {
      bindings.set(statement.importClause.name.text, {
        module: statement.moduleSpecifier.text,
        name: "default",
      });
    }
    const named = statement.importClause?.namedBindings;
    if (named && ts.isNamedImports(named)) {
      for (const binding of named.elements) {
        bindings.set(binding.name.text, {
          module: statement.moduleSpecifier.text,
          name: (binding.propertyName ?? binding.name).text,
        });
      }
    }
  }
  return bindings;
};

type AuthEndpointRoutesOptions = {
  sources: readonly ts.SourceFile[];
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
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      node.expression.getText() === "createAuthEndpoint"
    ) {
      const pathNode = node.arguments.at(0);
      const options = node.arguments.at(1);
      let route: string | undefined;
      if (pathNode && ts.isStringLiteral(pathNode)) {
        route = pathNode.text;
      } else if (pathNode && ts.isIdentifier(pathNode)) {
        route = constants.get(pathNode.text);
      }
      if (route === undefined || !options) {
        throw new TypeError(
          `Auth endpoint path must be a literal or a contract constant: ${node.getText()}`,
        );
      }
      const method = propertyValue(options, "method");
      if (!ts.isStringLiteral(method)) {
        throw new TypeError(`Auth endpoint ${route} must name its method`);
      }
      routes.set(route, method.text);
    }
    ts.forEachChild(node, visit);
  };
  for (const source of sources) {
    visit(source);
  }
  return routes;
};

const exportedSafeHandlerConstructors = (source: ts.SourceFile) => {
  const names = new Set<string>();
  for (const statement of source.statements) {
    const modifiers = ts.canHaveModifiers(statement)
      ? ts.getModifiers(statement)
      : undefined;
    if (
      !modifiers?.some(({ kind }) => kind === ts.SyntaxKind.ExportKeyword) ||
      (!ts.isFunctionDeclaration(statement) &&
        !ts.isVariableStatement(statement))
    ) {
      continue;
    }
    let exportedNames: ts.Identifier[];
    if (ts.isFunctionDeclaration(statement)) {
      exportedNames = statement.name ? [statement.name] : [];
    } else {
      exportedNames = statement.declarationList.declarations.flatMap(
        ({ name }) => (ts.isIdentifier(name) ? [name] : []),
      );
    }
    for (const declaration of exportedNames) {
      if (declaration.text.startsWith("createSafe")) {
        names.add(declaration.text);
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
  configuration: ts.Expression | undefined;
};

const singleReturnExpression = (
  functionNode: ts.FunctionLikeDeclaration,
): ts.Expression | undefined => {
  const body = functionNode.body;
  if (!body) {
    return undefined;
  }
  if (ts.isArrowFunction(functionNode) && !ts.isBlock(body)) {
    return body;
  }
  if (!ts.isBlock(body)) {
    return undefined;
  }
  const [statement] = body.statements;
  return body.statements.length === 1 &&
    statement &&
    ts.isReturnStatement(statement)
    ? statement.expression
    : undefined;
};

const bindingNamesOf = (name: ts.BindingName): string[] => {
  if (ts.isIdentifier(name)) {
    return [name.text];
  }
  return name.elements.flatMap((element) =>
    ts.isOmittedExpression(element) ? [] : bindingNamesOf(element.name),
  );
};

const nextHandlerResolverState = (
  state: HandlerResolverState,
  localNames: readonly string[],
): HandlerResolverState => ({
  seen: state.seen,
  depth: state.depth + 1,
  shadowed: new Set([...state.shadowed, ...localNames]),
});

const realtimeConfigurationOfHandler = (
  source: ts.SourceFile,
  safeHandlerConstructors: ReadonlySet<string>,
): ts.Expression | undefined => {
  const { functions, values } = declarations(source);
  const imported = imports(source);
  const exported = source.statements.find(ts.isExportAssignment);
  if (!exported) {
    return undefined;
  }

  const configurationFrom = (
    expression: ts.Expression | undefined,
  ): ts.Expression | undefined => {
    if (!expression) {
      return undefined;
    }
    const value = syntaxValue(expression);
    if (!ts.isExpression(value)) {
      return undefined;
    }
    return ts.isIdentifier(value) && values.has(value.text)
      ? values.get(value.text)
      : value;
  };

  const resolveFunction = (
    functionNode: ts.FunctionLikeDeclaration,
    state: HandlerResolverState,
  ): HandlerConfigurationCandidate[] => {
    const returned = singleReturnExpression(functionNode);
    if (!returned) {
      return [];
    }
    const localNames = functionNode.parameters.flatMap(({ name }) =>
      bindingNamesOf(name),
    );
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
    expression: ts.Expression,
    state: HandlerResolverState,
  ): HandlerConfigurationCandidate[] => {
    if (state.depth > MAX_HANDLER_FACTORY_DEPTH) {
      return [];
    }
    const value = syntaxValue(expression);
    if (ts.isIdentifier(value)) {
      if (state.shadowed.has(value.text)) {
        return [];
      }
      return resolveLocal(value.text, state);
    }
    if (ts.isArrowFunction(value) || ts.isFunctionExpression(value)) {
      return resolveFunction(value, state);
    }
    if (!ts.isCallExpression(value)) {
      return [];
    }
    const callee = syntaxValue(value.expression);
    if (!ts.isIdentifier(callee)) {
      return [];
    }
    if (state.shadowed.has(callee.text)) {
      return [];
    }
    const importBinding = imported.get(callee.text);
    if (
      importBinding?.module === "@/api/lib/api-handlers" &&
      safeHandlerConstructors.has(importBinding.name)
    ) {
      const argument = value.arguments.at(0);
      const argumentValue = argument ? syntaxValue(argument) : undefined;
      const resolvedArgument =
        argumentValue &&
        ts.isIdentifier(argumentValue) &&
        state.shadowed.has(argumentValue.text)
          ? undefined
          : configurationFrom(argument);
      return [{ configuration: resolvedArgument }];
    }
    return resolveLocal(callee.text, state);
  };

  const exportExpression = ts.isIdentifier(exported.expression)
    ? (values.get(exported.expression.text) ?? exported.expression)
    : exported.expression;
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
    !ts.isObjectLiteralExpression(value) ||
    !value.properties.some(
      (property) => property.name?.getText() === "realtime",
    )
  ) {
    return undefined;
  }
  return value;
};

const handlerConfigurationFixture = (configuration: string) =>
  ts.createSourceFile(
    "handler.fixture.ts",
    `import { createSafeHandler } from "@/api/lib/api-handlers";
import { entityRealtimeUpdates, organizationRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
const unrelatedConfiguration = { realtime: organizationRealtimeUpdates };
function registeredHandlerFactory() {
  return createSafeHandler(${configuration}, async () => undefined);
}
const routeHandler = () => registeredHandlerFactory();
export default routeHandler();`,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );

const organizationPluginIsRegistered = (source: ts.SourceFile) => {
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
  const visit = (node: ts.Node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === "organizationPlugin" &&
      node.initializer &&
      ts.isCallExpression(node.initializer) &&
      ts.isIdentifier(node.initializer.expression) &&
      node.initializer.expression.text === "organization"
    ) {
      evidence.add("created");
    }
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "betterAuth"
    ) {
      const options = node.arguments.at(0);
      if (options && ts.isObjectLiteralExpression(options)) {
        const plugins = options.properties.find(
          (property) =>
            ts.isPropertyAssignment(property) &&
            property.name.getText() === "plugins",
        );
        if (
          plugins &&
          ts.isPropertyAssignment(plugins) &&
          ts.isArrayLiteralExpression(plugins.initializer)
        ) {
          const registered = plugins.initializer.elements.some(
            (plugin) =>
              ts.isIdentifier(plugin) && plugin.text === "organizationPlugin",
          );
          if (registered) {
            evidence.add("registered");
          } else {
            evidence.delete("registered");
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return evidence.has("created") && evidence.has("registered");
};

test("registered handler configuration follows local factory wrappers and keeps its realtime owner", () => {
  const apiRoot = path.resolve(import.meta.dir, "../../../../apps/api/src");
  const apiHandlers = ts.createSourceFile(
    "api-handlers.ts",
    readFileSync(path.join(apiRoot, "lib/api-handlers.ts"), "utf-8"),
    ts.ScriptTarget.Latest,
    true,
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
  const realtime = propertyValue(validConfiguration, "realtime");
  if (!ts.isIdentifier(realtime)) {
    throw new TypeError("Factory fixture lost its realtime identifier");
  }
  expect(realtime.text).toBe("entityRealtimeUpdates");
  expect(imports(valid).get("entityRealtimeUpdates")).toEqual({
    module: "@/api/handlers/realtime-resource-sets",
    name: "entityRealtimeUpdates",
  });

  const missing = handlerConfigurationFixture("{ permissions: {} }");
  expect(
    realtimeConfigurationOfHandler(missing, safeHandlerConstructors),
  ).toBeUndefined();

  const shadowed = ts.createSourceFile(
    "handler-shadow.fixture.ts",
    `import { createSafeHandler } from "@/api/lib/api-handlers";
import { entityRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
const config = { realtime: entityRealtimeUpdates };
function registeredHandlerFactory(config: unknown) {
  return createSafeHandler(config, async () => undefined);
}
const routeHandler = () => registeredHandlerFactory({ permissions: {} });
export default routeHandler();`,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  expect(
    realtimeConfigurationOfHandler(shadowed, safeHandlerConstructors),
  ).toBeUndefined();

  const shadowedImporter = ts.createSourceFile(
    "handler-import-shadow.fixture.ts",
    `import { createSafeHandler } from "@/api/lib/api-handlers";
import { entityRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
const routeHandler = (createSafeHandler: unknown) => createSafeHandler({ realtime: entityRealtimeUpdates }, async () => undefined);
export default routeHandler(undefined);`,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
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
    misdirectedConfiguration,
    "realtime",
  );
  if (!ts.isIdentifier(misdirectedRealtime)) {
    throw new TypeError("Misdirected fixture lost its realtime identifier");
  }
  expect(imports(misdirected).get(misdirectedRealtime.text)?.name).not.toBe(
    "entityRealtimeUpdates",
  );
});

test("every mutation resource declaration agrees with its registered backend route and realtime metadata", () => {
  const apiSourceRoot = path.resolve(
    import.meta.dir,
    "../../../../apps/api/src",
  );
  const readSource = (file: string) =>
    ts.createSourceFile(
      file,
      readFileSync(path.resolve(apiSourceRoot, file), "utf-8"),
      ts.ScriptTarget.Latest,
      true,
    );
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
  const routeFiles = [
    ...new Bun.Glob("handlers/**/routes.ts").scanSync({ cwd: apiSourceRoot }),
  ].toSorted();
  expect(routeFiles.length).toBeGreaterThan(0);
  for (const file of routeFiles) {
    const source = readSource(file);
    const bindings = imports(source);
    const register = (node: ts.Node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression)
      ) {
        const method = node.expression.name.text.toUpperCase();
        const suffix = node.arguments.at(0);
        const handler = node.arguments.at(1);
        if (
          suffix &&
          ts.isStringLiteral(suffix) &&
          handler &&
          ts.isPropertyAccessExpression(handler) &&
          handler.name.text === "handler" &&
          ts.isIdentifier(handler.expression)
        ) {
          let owner: ts.Expression = node.expression.expression;
          while (
            ts.isCallExpression(owner) &&
            ts.isPropertyAccessExpression(owner.expression)
          ) {
            owner = owner.expression.expression;
          }
          if (ts.isNewExpression(owner)) {
            const options = owner.arguments?.at(0);
            const imported = bindings.get(handler.expression.text);
            if (options && imported && ts.isObjectLiteralExpression(options)) {
              const prefixProperty = options.properties.find(
                (property) => property.name?.getText() === "prefix",
              );
              const prefix =
                prefixProperty && ts.isPropertyAssignment(prefixProperty)
                  ? syntaxValue(prefixProperty.initializer)
                  : undefined;
              if (!prefix || !ts.isStringLiteral(prefix)) {
                return;
              }
              const route =
                `${prefix.text.replace(/\/$/u, "")}/${suffix.text.replace(/^\//u, "")}`.replace(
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
            }
          }
        }
      }
    };
    const visit = (node: ts.Node) => {
      register(node);
      ts.forEachChild(node, visit);
    };
    visit(source);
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
        const registrations: ts.CallExpression[] = [];
        const visitAuth = (node: ts.Node) => {
          if (
            ts.isCallExpression(node) &&
            node.expression.getText() === "betterAuth"
          ) {
            const options = node.arguments.at(0);
            if (!options) {
              throw new TypeError("Auth options are missing");
            }
            const hook = propertyValue(
              propertyValue(
                propertyValue(propertyValue(options, "databaseHooks"), "user"),
                "update",
              ),
              "after",
            );
            if (!ts.isCallExpression(hook)) {
              throw new TypeError(
                "User update after hook must register its owner",
              );
            }
            registrations.push(hook);
          }
          ts.forEachChild(node, visitAuth);
        };
        visitAuth(authSource);
        expect(registrations).toHaveLength(1);
        expect(registrations.at(0)?.expression.getText()).toBe(
          "createUserProjectionUpdateHook",
        );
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
      const realtime = propertyValue(config, "realtime");
      if (!ts.isIdentifier(realtime)) {
        throw new TypeError(
          "Handler must name its realtime resource-set declaration",
        );
      }
      const realtimeImport = imports(handler).get(realtime.text);
      if (!realtimeImport) {
        throw new TypeError(
          "Handler realtime declaration must have an explicit import",
        );
      }
      const realtimeSource = readSource(
        localImportFile(realtimeImport.module, handlerPath),
      );
      const realtimeDeclaration = declarations(realtimeSource).values.get(
        realtimeImport.name,
      );
      if (!realtimeDeclaration || !ts.isCallExpression(realtimeDeclaration)) {
        throw new TypeError(
          "Realtime resources must be declared by a resource-set helper",
        );
      }
      expect(realtimeDeclaration.expression.getText()).toMatch(
        /^(?:workspace|organization)ResourceSetUpdates$/u,
      );
      expect(
        imports(realtimeSource).get(realtimeDeclaration.expression.getText())
          ?.module,
      ).toBe("@/api/lib/resource-set-realtime");
      expect(imports(realtimeSource).get("RESOURCE_TYPE")).toEqual({
        module: "@stll/api-contract",
        name: "RESOURCE_TYPE",
      });
      const argument = realtimeDeclaration.arguments.at(0);
      if (!argument) {
        throw new TypeError("Realtime resource set has no resources");
      }
      const resourceNodes = ts.isArrayLiteralExpression(argument)
        ? [...argument.elements]
        : [argument];
      const resources = resourceNodes.map((resourceNode) => {
        if (
          !ts.isPropertyAccessExpression(resourceNode) ||
          resourceNode.expression.getText() !== "RESOURCE_TYPE"
        ) {
          throw new TypeError(
            "Realtime resource must use the shared resource type owner",
          );
        }
        const resource = Object.entries(RESOURCE_TYPE).find(
          ([key]) => key === resourceNode.name.text,
        );
        if (!resource) {
          throw new TypeError(
            `Unknown realtime resource type: ${resourceNode.name.text}`,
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

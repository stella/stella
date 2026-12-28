import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import { compareCodeUnit } from "@stll/collation";

import {
  type MethodDefinition,
  type Node,
  parseSource,
} from "../packages/scripts/src/syntax-tree.ts";
import {
  inspectMutationQuerySources,
  installedQueryLibrary,
  isMutationQueryCensusSource,
  queryLibraryGaps,
} from "./mutation-query-census";

const OWNER = {
  file: "apps/web/src/lib/workspace-realtime.ts",
  text: `export const resourceMutation = (options) => options.mutationFn;
export const useResourceMutation = (options) => options;`,
};
const inspectDeclared = (
  sources: Parameters<typeof inspectMutationQuerySources>[0],
) => inspectMutationQuerySources([OWNER, ...sources]);

test("census source selection excludes test files and whole fixture directory segments", () => {
  const cases = [
    ["apps/web/src/view.ts", true],
    ["apps/web/src/view.tsx", true],
    ["apps/web/src/view.test.ts", false],
    ["apps/web/src/view.spec.tsx", false],
    ["apps/web/src/view.type-test.ts", false],
    ["apps/web/src/view.fixture.js", false],
    ["apps/web/src/view.fixtures.mjs", false],
    ["apps/web/src/view.test-fixtures.ctsx", false],
    ["apps/web/src/view-test-fixtures.ts", false],
    ["apps/web/src/-test-fixtures.jsx", false],
    ["apps/web/src/view test-fixtures.ts", true],
    ["apps/web/src/view name-test-fixtures.ts", true],
    ["apps/web/src/view name.test-fixtures.ts", false],
    ["apps/web/src/view.d.ts", false],
    ["apps/web/src/__tests__/view.ts", false],
    ["apps/web/src/__fixtures__/view.ts", false],
    ["apps/web/src/fixtures/view.ts", false],
    ["apps/web/src/test-fixtures/view.ts", false],
    ["apps/web/src/e2e/view.ts", false],
    ["apps/web/src/fixtures-other/view.ts", true],
  ] as const;
  for (const [file, included] of cases) {
    expect({ file, included: isMutationQueryCensusSource(file) }).toEqual({
      file,
      included,
    });
  }
});

test("transitive reader wrappers retain bound keys and routes without classifying option factories as executing wrappers", () => {
  const census = inspectMutationQuerySources([
    {
      file: "apps/web/src/read-through.ts",
      text: `
        import { queryOptions } from "@tanstack/react-query";
        export const read = (options) => queryClient.query(options);
        export const through = (options) => read(options);
        export const withClient = (client, options) => run(async () => client.query({ ...options, staleTime: "static" }));
        export const factory = (id) => queryOptions({ queryKey: ["factory", id], queryFn: externalRead });
      `,
    },
    {
      file: "apps/web/src/consumer.ts",
      text: `
        import { through as load, withClient, factory } from "./read-through";
        import { api } from "@/api";
        load({ queryKey: ["documents", id], queryFn: () => api.documents({ id }).get() });
        load(withResources({ resources: ["entity"] }, { queryKey: ["tagged"], queryFn: () => api.documents.get() }));
        withClient(queryClient, { queryKey: ["callback"], queryFn: () => api.documents.get() });
        factory(id);
      `,
    },
  ]);
  const wrappers = census.readers.filter(({ kind }) => kind === "wrapper");
  expect(wrappers.map(({ callee }) => callee).toSorted()).toEqual([
    "load",
    "load",
    "read",
    "withClient",
  ]);
  expect(wrappers.find(({ callee }) => callee === "load")).toMatchObject({
    key: { staticPrefix: ["documents"] },
    routes: [{ route: "/documents/:id", method: "get" }],
    wrapperOf: ["apps/web/src/read-through.ts:read:queryClient.query"],
  });
  expect(wrappers.find(({ callee }) => callee === "withClient")).toMatchObject({
    key: { staticPrefix: ["callback"] },
    routes: [{ route: "/documents", method: "get" }],
  });
  expect(wrappers.filter(({ callee }) => callee === "load")).toHaveLength(2);
  expect(census.readers.some(({ callee }) => callee === "factory")).toBe(false);
});

test("route reader helpers census their options argument", () => {
  const census = inspectMutationQuerySources([
    {
      file: "apps/web/src/route.ts",
      text: `
        import { ensureRouteInfiniteQueryData, ensureRouteQueryData, prefetchNonCriticalInfiniteQuery } from "@/lib/react-query";
        const tagged = { queryKey: ["organization", "settings"], queryFn: async () => null };
        ensureRouteQueryData(queryClient, tagged);
        ensureRouteInfiniteQueryData(queryClient, { queryKey: ["organization", "pages"], queryFn: async () => null });
        prefetchNonCriticalInfiniteQuery(queryClient, { queryKey: ["organization", "rows"], queryFn: async () => null }, () => undefined);
      `,
    },
  ]);
  expect(
    census.readers
      .map(({ callee, key }) => ({ callee, key }))
      .toSorted((left, right) => compareCodeUnit(left.callee, right.callee)),
  ).toEqual([
    {
      callee: "ensureRouteInfiniteQueryData",
      key: expect.objectContaining({ staticPrefix: ["organization", "pages"] }),
    },
    {
      callee: "ensureRouteQueryData",
      key: expect.objectContaining({
        staticPrefix: ["organization", "settings"],
      }),
    },
    {
      callee: "prefetchNonCriticalInfiniteQuery",
      key: expect.objectContaining({ staticPrefix: ["organization", "rows"] }),
    },
  ]);
});

test("installed QueryClient read methods retain readers and exclude resolved key factories", () => {
  const reactQueryEntry = Bun.resolveSync(
    "@tanstack/react-query",
    path.resolve(import.meta.dir, "../apps/web"),
  );
  const queryCoreManifest = Bun.resolveSync(
    "@tanstack/query-core/package.json",
    path.dirname(reactQueryEntry),
  );
  const { program, sourceText } = parseSource(
    "queryClient.ts",
    readFileSync(
      path.join(path.dirname(queryCoreManifest), "src/queryClient.ts"),
      "utf-8",
    ),
  );
  const textOf = (node: Node) => sourceText.slice(node.start, node.end);
  const client = program.body
    .map((statement) =>
      statement.type === "ExportNamedDeclaration" ||
      statement.type === "ExportDefaultDeclaration"
        ? statement.declaration
        : statement,
    )
    .find(
      (statement) =>
        statement?.type === "ClassDeclaration" &&
        statement.id?.name === "QueryClient",
    );
  if (client?.type !== "ClassDeclaration") {
    throw new TypeError("Installed query-core must declare QueryClient");
  }
  // Methods and their overload signatures, as TypeScript's MethodDeclaration.
  const methodMembers = client.body.body.filter(
    (member): member is MethodDefinition =>
      (member.type === "MethodDefinition" ||
        member.type === "TSAbstractMethodDefinition") &&
      member.kind === "method",
  );
  const methodName = ({ computed, key }: MethodDefinition) =>
    computed ? `[${textOf(key)}]` : textOf(key);
  const methods = methodMembers
    .map(methodName)
    .filter((name) =>
      /^(?:query|infiniteQuery|(?:fetch|prefetch|ensure)(?:Infinite)?Query(?:Data)?)$/u.test(
        name,
      ),
    );
  expect(methods).toContain("query");
  expect(methods).toContain("infiniteQuery");
  for (const method of methodMembers) {
    if (!methods.includes(methodName(method))) {
      continue;
    }
    expect(
      method.value.params.some(
        (parameter) =>
          !(parameter.type === "Identifier" && parameter.name === "this") &&
          !("optional" in parameter && parameter.optional) &&
          parameter.type !== "AssignmentPattern" &&
          parameter.type !== "RestElement",
      ),
    ).toBe(true);
  }
  const census = inspectMutationQuerySources([
    {
      file: "apps/web/src/readers.ts",
      text: `
        import { QueryClient as Client, useQueryClient as useClient } from "@tanstack/react-query";
        import { api } from "@/api";
        const client = new Client();
        const hookClient = useClient();
        const alias = hookClient;
        ${methods.map((method) => `client.${method}({ queryKey: ["documents"], queryFn: () => api.documents.get() });`).join("\n")}
        alias.query({ queryKey: ["hook"], queryFn: () => api.documents.get() });
        const searchKeys = { query: (term) => ["search", term] };
        searchKeys.query("words");
        unknownClient.query({ queryKey: ["unknown"], queryFn: externalRead });
      `,
    },
  ]);
  expect(census.readers).toHaveLength(methods.length + 2);
  expect(census.readers.map(({ kind }) => kind).toSorted()).toEqual(
    [...methods, "query", "query"].toSorted(),
  );
  expect(
    census.readers.find(({ callee }) => callee === "alias.query")?.unresolved,
  ).toEqual([]);
  expect(
    census.readers.find(({ callee }) => callee === "unknownClient.query")
      ?.unresolved,
  ).toContainEqual({
    reason: "unresolved-query-client-receiver",
    expression: "unknownClient.query",
    file: "apps/web/src/readers.ts",
  });
  expect(
    census.readers.some(({ callee }) => callee === "searchKeys.query"),
  ).toBe(false);
});

test("zero-argument platform queries do not hide real cache readers or their wrappers", () => {
  const census = inspectMutationQuerySources([
    {
      file: "apps/web/src/readers.ts",
      text: `
        import { QueryClient, useQueryClient } from "@tanstack/react-query";
        const client = new QueryClient();
        const hookClient = useQueryClient();
        locks.query();
        unknownClient.infiniteQuery();
        client.query();
        hookClient.infiniteQuery();
        unknownClient.query({ queryKey: ["unknown"], queryFn: externalRead });
        const read = () => unknownClient.query({ queryKey: ["real"], queryFn: externalRead });
        read();
        const shadowedPlatform = (navigator) => navigator.query({ queryKey: ["shadowed"], queryFn: externalRead });
      `,
    },
  ]);
  expect(census.readers.map(({ callee }) => callee).toSorted()).toEqual([
    "client.query",
    "hookClient.infiniteQuery",
    "navigator.query",
    "read",
    "unknownClient.query",
    "unknownClient.query",
  ]);
  expect(census.readers.find(({ callee }) => callee === "read")?.kind).toBe(
    "wrapper",
  );
  expect(
    census.readers.find(({ callee }) => callee === "navigator.query")
      ?.unresolved,
  ).toContainEqual({
    reason: "unresolved-query-client-receiver",
    expression: "navigator.query",
    file: "apps/web/src/readers.ts",
  });
});

test("the idempotent mutation hook's options are read in place, from its own module only", () => {
  const readerOf = (module: string) =>
    inspectMutationQuerySources([
      {
        file: `apps/web/src/${module}.ts`,
        text: `
        import { useMutation } from "@tanstack/react-query";
        export const useIdempotentMutation = ({ mutationFn, ...options }) =>
          useMutation({ ...options, mutationFn: async (submission) => await submission.execute() });
      `,
      },
      {
        file: "apps/web/src/consumer.ts",
        text: `
        import { useQuery } from "@tanstack/react-query";
        import { useIdempotentMutation as useSubmit } from "@/${module}";
        const useEditor = () => {
          useSubmit({ mutationFn: async (input) => await externalWrite(input) });
          return useQuery({ queryKey: ["documents"], queryFn: async () => [] });
        };
        useEditor();
      `,
      },
    ]).readers.find(({ callee }) => callee === "useEditor");
  expect(
    readerOf("lib/idempotency/use-idempotent-mutation")?.unresolved,
  ).toEqual([]);
  expect(readerOf("lib/other-mutation")?.unresolved).not.toEqual([]);
});

test("reader factories, API chain elements resolve without executing modules", () => {
  const census = inspectMutationQuerySources([
    {
      file: "apps/web/src/keys.ts",
      text: `
      export const keys = { all: ["documents"], detail: (id) => [...keys.all, id] };
    `,
    },
    {
      file: "apps/web/src/queries.ts",
      text: `
      import { queryOptions, useQuery } from "@tanstack/react-query";
      import { api } from "@/api";
      import { keys } from "./keys";
      export const documentOptions = (id) => queryOptions({
        queryKey: keys.detail(id), queryFn: () => api.documents({ id })["name-preview"].get(),
      });
      useQuery(documentOptions(id));
    `,
    },
  ]);
  expect(census.readers).toHaveLength(2);
  expect(
    census.readers.every(({ key }) => key?.staticPrefix.at(0) === "documents"),
  ).toBe(true);
  expect(
    census.readers.every(({ routes }) =>
      routes.some(({ route }) => route === "/documents/:id/name-preview"),
    ),
  ).toBe(true);
});

test("namespace destructuring, local aliases and re-exported wrapper calls cannot disappear", () => {
  const census = inspectMutationQuerySources([
    {
      file: "apps/web/src/base.ts",
      text: `
      import * as Query from "@tanstack/react-query";
      const { useQuery: read } = Query;
      const alias = read;
      const load = (options) => alias(options);
      export { load as useLoad };
    `,
    },
    {
      file: "apps/web/src/barrel.ts",
      text: `export { useLoad as useRead } from "./base";`,
    },
    {
      file: "apps/web/src/view.ts",
      text: `
      import { useRead } from "./barrel";
      useRead(dynamicOptions);
    `,
    },
  ]);
  expect(census.readers.map(({ callee }) => callee).toSorted()).toEqual([
    "alias",
    "useRead",
  ]);
  expect(census.readers.every(({ unresolved }) => unresolved.length > 0)).toBe(
    true,
  );
});

test("package export maps and external primitive reexports retain reader callers", () => {
  const census = inspectMutationQuerySources(
    [
      {
        file: "packages/reader/src/public.ts",
        text: `export { useQuery as read } from "@tanstack/react-query";`,
      },
      {
        file: "apps/web/src/view.ts",
        text: `import { read } from "@stll/reader"; read(options);`,
      },
    ],
    new Map([["@stll/reader", "packages/reader/src/public.ts"]]),
  );
  expect(census.readers).toHaveLength(1);
  expect(census.readers.at(0)).toMatchObject({
    callee: "read",
    kind: "useQuery",
  });
});

test("a mutation is declared only by the canonical owner's own export", () => {
  const owners = (text: string) =>
    inspectDeclared([
      { file: "apps/web/src/other.ts", text: OWNER.text },
      {
        file: "apps/web/src/save.ts",
        text: `import { api } from "@/lib/api";\n${text}`,
      },
    ]).declaredMutations.map(({ owner, writes }) => ({
      owner,
      routes: writes.map(({ route }) => route),
    }));
  const options = "{ mutationFn: () => api.items.post({}) }";
  for (const [owner, text] of [
    [
      "resourceMutation",
      `import { resourceMutation as write } from "@/lib/workspace-realtime"; write(${options});`,
    ],
    [
      "useResourceMutation",
      `import * as realtime from "@/lib/workspace-realtime"; realtime.useResourceMutation(${options});`,
    ],
  ] as const) {
    expect(owners(text)).toEqual([{ owner, routes: ["/items"] }]);
  }
  for (const text of [
    `import { resourceMutation } from "./other"; resourceMutation(${options});`,
    `import { resourceMutation } from "@/lib/workspace-realtime"; const save = (resourceMutation) => resourceMutation(${options});`,
    `import { useMutation } from "@tanstack/react-query"; useMutation(${options});`,
  ]) {
    expect({ text, owners: owners(text) }).toEqual({ text, owners: [] });
  }
});

test("a query primitive inside a declared mutation keeps its write", () => {
  const census = inspectDeclared([
    {
      file: "apps/web/src/save.ts",
      text: `import { api } from "@/lib/api";
      import { resourceMutation } from "@/lib/workspace-realtime";
      const load = () => queryClient.fetchQuery({ queryKey: ["documents"], queryFn: () => api.documents({ id }).patch({ name }) });
      export const save = resourceMutation({ mutationFn: async () => { await load(); await api.items.post({}); } });`,
    },
  ]);
  expect(
    census.declaredMutations.flatMap(({ writes }) =>
      writes.map(({ route }) => route),
    ),
  ).toEqual(["/documents/:id", "/items"]);
});

test("unknown options and computed writes remain explicit in a declared mutation", () => {
  const census = inspectDeclared([
    {
      file: "apps/web/src/editor.ts",
      text: `
    import { useResourceMutation } from "@/lib/workspace-realtime";
    const useEditor = () => useResourceMutation({
      ...dynamicOptions,
      mutationFn: externalWrite,
      onSuccess: () => {
        const unused = () => client.invalidateQueries({ queryKey: ["unrelated"] });
        return result;
      },
    });
  `,
    },
  ]);
  expect(census.declaredMutations).toHaveLength(1);
  expect(
    census.declaredMutations
      .at(0)
      ?.unresolved.map(({ reason }) => reason)
      .toSorted(),
  ).toEqual([
    "dynamic-operation-function",
    "dynamic-options-spread",
    "no-static-write-route",
  ]);
});

test("declaration-based ids and facts survive line shifts deterministically", () => {
  const text = `import { useResourceMutation } from "@/lib/workspace-realtime";
    export const useSave = () => useResourceMutation({ mutationFn: unknownWrite });`;
  const analyze = (source: string) =>
    inspectDeclared([{ file: "apps/web/src/save.ts", text: source }]);
  const original = analyze(text);
  const shifted = analyze(`\n\n${text}`);
  expect(shifted.declaredMutations.map(({ id }) => id)).toEqual(
    original.declaredMutations.map(({ id }) => id),
  );
  expect(analyze(text)).toEqual(original);
  expect(original.declaredMutations.at(0)?.id).toBe(
    "apps/web/src/save.ts:useSave:useResourceMutation",
  );
});

test("route census preserves parameter segments through stable receiver aliases", () => {
  const inspect = (declarations: string, receiver: string) =>
    inspectDeclared([
      {
        file: "apps/web/src/receiver.ts",
        text: `import { api } from "@/lib/api";
          import { queryOptions } from "@tanstack/react-query";
          import { useResourceMutation } from "@/lib/workspace-realtime";
          ${declarations}
          export const options = queryOptions({ queryKey: ["items"], queryFn: () => ${receiver}["long-route"].get() });
          export const useSave = () => useResourceMutation({ mutationFn: () => ${receiver}["long-route"].post({}) });`,
      },
    ]);
  const direct = inspect(
    "",
    "api.workspaces({ workspaceId }).entities({ entityId })",
  );
  const aliased = inspect(
    "const workspace = api.workspaces({ workspaceId }); const entity = workspace.entities({ entityId }); const alias = entity;",
    "alias",
  );
  const routes = (census: ReturnType<typeof inspect>) =>
    [
      ...census.readers.flatMap((reader) => reader.routes),
      ...census.declaredMutations.flatMap((mutation) => mutation.writes),
    ].map(({ route, method }) => ({ route, method }));
  expect(routes(direct)).toEqual([
    {
      route: "/workspaces/:workspaceId/entities/:entityId/long-route",
      method: "get",
    },
    {
      route: "/workspaces/:workspaceId/entities/:entityId/long-route",
      method: "post",
    },
  ]);
  expect(routes(aliased)).toEqual(routes(direct));
  for (const declaration of [
    "const alias = api.workspaces({ workspaceId }).options();",
    'const method = "get"; const alias = api.workspaces({ workspaceId })[method]();',
    "const request = api.workspaces({ workspaceId }).get; const alias = request();",
    "const alias = await api.workspaces({ workspaceId }).get();",
    "const alias = api.workspaces({ workspaceId }).post({});",
    "let alias = api.workspaces({ workspaceId }); alias = localClient;",
    "const alias = localClient.workspaces({ workspaceId });",
    "const alias = other; const other = alias;",
  ]) {
    expect({
      declaration,
      routes: routes(inspect(declaration, "alias")),
    }).toEqual({ declaration, routes: [] });
  }
});

test("route census respects receiver shadows", () => {
  const census = inspectMutationQuerySources([
    {
      file: "apps/web/src/receiver.ts",
      text: `import { api } from "@/lib/api";
        import { queryOptions } from "@tanstack/react-query";
        const route = api.workspaces({ workspaceId });
        export const local = (route) => queryOptions({ queryKey: ["local"], queryFn: () => route.get() });
        export const remote = queryOptions({ queryKey: ["remote"], queryFn: () => route.get() });`,
    },
  ]);
  expect(
    census.readers.map(({ key, routes }) => ({
      prefix: key?.staticPrefix,
      routes: routes.map(({ route }) => route),
    })),
  ).toEqual([
    { prefix: ["local"], routes: [] },
    { prefix: ["remote"], routes: ["/workspaces/:workspaceId"] },
  ]);
});

test("route census retains canonical API roots inside their owner without accepting shadows", () => {
  const census = inspectDeclared([
    {
      file: "apps/web/src/lib/api.ts",
      text: `import { createApiClient } from "@stll/api-client";
        import { queryOptions } from "@tanstack/react-query";
        export const apiClient = createApiClient(origin, options);
        export const api = apiClient.v1;
        export const connect = (slug) => api.mcp.connectors({ slug }).connect.post({});
        export const own = queryOptions({ queryKey: ["owned"], queryFn: () => api.entities.get() });
        export const local = (api) => queryOptions({ queryKey: ["parameter"], queryFn: () => api.entities.get() });
        export const shadow = () => {
          const api = localClient;
          return queryOptions({ queryKey: ["shadow"], queryFn: () => api.entities.get() });
        };`,
    },
    {
      file: "apps/web/src/consumer.ts",
      text: `import { useResourceMutation } from "@/lib/workspace-realtime";
        import { connect } from "@/lib/api";
        export const useConnect = () => useResourceMutation({ mutationFn: () => connect(slug) });`,
    },
  ]);
  expect(census.declaredMutations[0]?.writes).toMatchObject([
    { route: "/mcp/connectors/:slug/connect", method: "post" },
  ]);
  expect(census.declaredMutations[0]?.unresolved).toEqual([]);
  expect(
    census.readers.map(({ key, routes }) => ({
      prefix: key?.staticPrefix,
      routes: routes.map(({ route }) => route),
    })),
  ).toEqual([
    { prefix: ["parameter"], routes: [] },
    { prefix: ["owned"], routes: ["/entities"] },
    { prefix: ["shadow"], routes: [] },
  ]);
});

test("transparent options spreads retain reads and eager writes without blessing opaque factories", () => {
  type FactoryCall = { factory: string; argument?: string };
  const inspect = ({ factory, argument = "id" }: FactoryCall) =>
    inspectMutationQuerySources([
      {
        file: "apps/web/src/lib/workspace-realtime.ts",
        text: OWNER.text,
      },
      {
        file: "apps/web/src/options.ts",
        text: `import { queryOptions } from "@tanstack/react-query";
      import { api } from "@/lib/api";
      import { resourceMutation } from "@/lib/workspace-realtime";
      export const options = ${factory};`,
      },
      {
        file: "apps/web/src/consumer.ts",
        text: `import { useResourceMutation } from "@/lib/workspace-realtime";
      import { api } from "@/lib/api";
      import { options } from "./options";
      export const useWrite = () => useResourceMutation({ mutationFn: async () => {
        const value = await queryClient.query({ ...options(${argument}), staleTime: 0 });
        return api.items.post(value);
      } });`,
      },
    ]).declaredMutations.find(({ owner }) => owner === "useResourceMutation");
  const transparent =
    "(id) => queryOptions({ queryKey: ['item', id], queryFn: () => api.items({ id }).get() })";
  expect(inspect({ factory: transparent })?.unresolved).toEqual([]);
  expect(
    inspect({ factory: transparent })?.writes.map(({ route }) => route),
  ).toEqual(["/items"]);
  expect(
    inspect({
      factory: transparent,
      argument: "api.side.post({})",
    })?.writes.map(({ route }) => route),
  ).toContain("/side");
  const eager = inspect({
    factory:
      "(id) => { api.side.post({}); return queryOptions({ queryKey: ['item', id], queryFn: () => api.items.get() }); }",
  });
  expect(eager?.writes.map(({ route }) => route)).toContain("/side");
  for (const factory of [
    "(id) => unknownOptions(id)",
    "(id) => mutable(id); const original = (id) => queryOptions({ queryKey: ['item', id] }); let mutable = original",
    "(id) => alias(id); const original = (id) => queryOptions({ queryKey: ['item', id] }); let mutable = original; const alias = mutable",
    "(id) => alias(id); const original = (id) => queryOptions({ queryKey: ['item', id] }); let alias = original",

    "async (id) => queryOptions({ queryKey: ['item', id], queryFn: () => api.items.get() })",
    "function*(id) { return queryOptions({ queryKey: ['item', id], queryFn: () => api.items.get() }); }",
    "(id = api.side.post({})) => queryOptions({ queryKey: ['item', id], queryFn: () => api.items.get() })",
    "(id) => { if (id) return unknownOptions(id); return queryOptions({ queryKey: ['item'], queryFn: () => api.items.get() }); }",
    "(id) => api.items({ id }).get()",
    "(id) => resourceMutation({ mutationFn: () => api.items.post(id) })",
    "(id) => options(id)",
    "(queryOptions) => queryOptions({ queryKey: ['item'], queryFn: () => api.items.get() })",
  ]) {
    expect({
      factory,
      unresolved: inspect({ factory })?.unresolved.some(
        ({ reason }) => reason === "dynamic-options-spread",
      ),
    }).toEqual({ factory, unresolved: true });
  }
});

test("promise chains retain the executing reader and its bound query options", () => {
  const census = inspectMutationQuerySources([
    {
      file: "apps/web/src/chained-reader.ts",
      text: `
        import { QueryClient } from "@tanstack/react-query";
        import { api } from "@/api";
        const client = new QueryClient();
        const load = (options) => client.query(options).then(value => value).finally(() => {});
        load({ queryKey: ["documents"], queryFn: () => api.documents.get() });
      `,
    },
  ]);
  const reader = census.readers.find(({ callee }) => callee === "load");
  expect(reader).toMatchObject({
    kind: "wrapper",
    key: { staticPrefix: ["documents"] },
    routes: [{ route: "/documents", method: "get" }],
    wrapperOf: ["apps/web/src/chained-reader.ts:load:client.query"],
    unresolved: [],
  });
});

test("a chained request remains a write of its declared mutation", () => {
  const census = inspectDeclared([
    {
      file: "apps/web/src/chained-write.ts",
      text: `
        import { useResourceMutation } from "@/lib/workspace-realtime";
        import { api } from "@/api";
        useResourceMutation({ mutationFn: () => api.documents.post({ name: "Draft" }).then(response => response) });
      `,
    },
  ]);
  expect(census.declaredMutations).toHaveLength(1);
  expect(census.declaredMutations.at(0)?.writes).toMatchObject([
    { route: "/documents", method: "post" },
  ]);
});

test("an immediately invoked receiver binds options before following a query chain", () => {
  const census = inspectMutationQuerySources([
    {
      file: "apps/web/src/invoked-reader.ts",
      text: `
        import { QueryClient } from "@tanstack/react-query";
        import { api } from "@/api";
        const client = new QueryClient();
        const load = () => ((options) => client.query(options))({
          queryKey: ["bound"], queryFn: () => api.documents.get(),
        }).then(value => value);
        load();
      `,
    },
  ]);
  expect(census.readers.find(({ callee }) => callee === "load")).toMatchObject({
    key: { staticPrefix: ["bound"] },
    routes: [{ route: "/documents", method: "get" }],
    unresolved: [],
  });
});

test("chaining an ambiguous query receiver does not make it a recognized client", () => {
  const census = inspectMutationQuerySources([
    {
      file: "apps/web/src/shadowed-reader.ts",
      text: `
        import { QueryClient } from "@tanstack/react-query";
        const client = new QueryClient();
        const load = (client) => client.query({ queryKey: ["unknown"], queryFn: externalRead }).then(value => value);
        load(otherClient);
      `,
    },
  ]);
  expect(
    census.readers.find(({ callee }) => callee === "client.query")?.unresolved,
  ).toContainEqual({
    reason: "unresolved-query-client-receiver",
    expression: "client.query",
    file: "apps/web/src/shadowed-reader.ts",
  });
});

test("operation consumers still inspect callbacks returned by ordinary option factories", () => {
  const census = inspectDeclared([
    {
      file: "apps/web/src/returned-options.ts",
      text: `
        import { useQuery } from "@tanstack/react-query";
        import { useResourceMutation } from "@/lib/workspace-realtime";
        import { api } from "@/api";
        const options = () => ({ queryKey: ["documents"], queryFn: () => api.documents.get() });
        const write = () => {
          return async () => {
            await api.uploads({ workspaceId }).presign.post({});
            await api.uploads({ workspaceId })({ uploadId }).abort.post({});
            await api.uploads({ workspaceId })({ uploadId }).finalize.post({});
          };
        };
        useQuery(options());
        useResourceMutation({ mutationFn: write() });
      `,
    },
  ]);
  const reader = census.readers.find(({ callee }) => callee === "useQuery");
  const mutation = census.declaredMutations.find(
    ({ callee }) => callee === "useResourceMutation",
  );
  expect({
    routes: reader?.routes,
    writes: mutation?.writes,
  }).toMatchObject({
    routes: [{ route: "/documents", method: "get" }],
    writes: [
      { route: "/uploads/:workspaceId/presign", method: "post" },
      { route: "/uploads/:workspaceId/:uploadId/abort", method: "post" },
      { route: "/uploads/:workspaceId/:uploadId/finalize", method: "post" },
    ],
  });
  expect(mutation?.writes).toHaveLength(3);
});

test("consecutive parameter calls retain identical direct and bound route ownership", () => {
  const inspect = (declaration: string, receiver: string) =>
    inspectDeclared([
      {
        file: "apps/web/src/receiver.ts",
        text: `import { api } from "@/lib/api";
      import { queryOptions } from "@tanstack/react-query";
          import { useResourceMutation } from "@/lib/workspace-realtime";
      ${declaration}
      export const read = queryOptions({ queryKey: ["items"], queryFn: () => ${receiver}.items.get() });
      export const save = () => useResourceMutation({ mutationFn: () => ${receiver}.items.post({}) });`,
      },
    ]);
  const routes = (census: ReturnType<typeof inspect>) =>
    [
      ...census.readers.flatMap(({ routes: reads }) => reads),
      ...census.declaredMutations.flatMap(({ writes }) => writes),
    ].map(({ route, method }) => ({ route, method }));
  const direct = routes(inspect("", "api.lists({ workspaceId })({ listId })"));
  expect(direct).toEqual([
    { route: "/lists/:workspaceId/:listId/items", method: "get" },
    { route: "/lists/:workspaceId/:listId/items", method: "post" },
  ]);
  for (const receiver of [
    "api.lists({ workspaceId })({ listId })",
    "(api.lists({ workspaceId }))({ listId })",
    'api["lists"]({ workspaceId })({ listId })',
  ]) {
    expect(routes(inspect(`const list = ${receiver};`, "list"))).toEqual(
      direct,
    );
  }
  for (const declaration of [
    "const list = api.lists({ workspaceId }).get()({ listId });",
    "const list = api.lists({ workspaceId })({ listId }).post({});",
    "const list = await api.lists({ workspaceId })({ listId }).get();",
    "const list = opaqueFactory({ workspaceId })({ listId });",
    "const list = api.lists({ workspaceId })({ listId })[method]();",
  ]) {
    expect({
      declaration,
      routes: routes(inspect(declaration, "list")),
    }).toEqual({ declaration, routes: [] });
  }
});

test("named function self-bindings cannot inherit the outer mutation's writes", () => {
  const inspect = (adapter: string) =>
    inspectDeclared([
      {
        file: "apps/web/src/adapter.ts",
        text: `import { api } from "@/lib/api";
      import { useResourceMutation } from "@/lib/workspace-realtime";
      const write = (input) => api.entities({ workspaceId }).rename.patch(input);
      export const save = () => useResourceMutation({mutationFn: ${adapter}});`,
      },
    ]);
  expect(
    inspect("function save(input) { return write(input); }")
      .declaredMutations.flatMap(({ writes }) => writes)
      .map(({ route }) => route),
  ).toEqual(["/entities/:workspaceId/rename"]);
  for (const adapter of [
    "function write(input) { return write(input); }",
    "async function write(input) { return await write(input); }",
  ]) {
    const census = inspect(adapter);
    expect({
      adapter,
      writes: census.declaredMutations.flatMap(({ writes }) => writes),
    }).toEqual({ adapter, writes: [] });
    expect(
      census.declaredMutations.flatMap(({ unresolved }) => unresolved).length,
    ).toBeGreaterThan(0);
  }
});

test("a named function's callback parameter takes precedence over its self-binding", () => {
  const census = inspectDeclared([
    {
      file: "apps/web/src/adapter.ts",
      text: `import { api } from "@/lib/api";
      import { useResourceMutation } from "@/lib/workspace-realtime";
      const adapter = function write(write) { api.audit.post({}); return write(); };
      const request = () => api.entities({ workspaceId }).rename.patch({});
      export const save = () => useResourceMutation({mutationFn: () => adapter(request)});`,
    },
  ]);
  expect(
    census.declaredMutations
      .flatMap(({ writes }) => writes)
      .map(({ route }) => route),
  ).toEqual(["/audit", "/entities/:workspaceId/rename"]);
});

const installedLibrary = await installedQueryLibrary(
  path.resolve(import.meta.dir, ".."),
);

test("every export of the query library is a known reader or none", () => {
  expect(queryLibraryGaps(installedLibrary)).toEqual([]);
});

test("a new, a renamed and a removed query primitive are reported", () => {
  expect(
    queryLibraryGaps({
      exports: [
        ...installedLibrary.exports.filter((name) => name !== "useQueries"),
        "useManyQueries",
      ],
      clientMethods: [...installedLibrary.clientMethods, "streamQuery"],
      observerMethods: [...installedLibrary.observerMethods, "setQuery"],
    }),
  ).toEqual([
    "@tanstack/react-query useManyQueries is not classified as a reader or not",
    "@tanstack/react-query useQueries no longer exists",
    "QueryClient streamQuery is not classified as a reader or not",
    "A query observer's setQuery is not classified as a reader or not",
  ]);
});

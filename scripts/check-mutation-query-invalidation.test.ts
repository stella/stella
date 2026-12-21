import { panic } from "better-result";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import {
  checkBaseline,
  checkMigratedMutationTargets,
  inspectMutationQueryInvalidation,
} from "./check-mutation-query-invalidation.ts";
import { inspectMutationQuerySources } from "./mutation-query-census.ts";

const validSources = [
  {
    file: "packages/api-contract/src/resource-ref.ts",
    text: `export const RESOURCE_TYPE = { WORKSPACE: "workspace", ENTITY: "entity" } as const;`,
  },
  {
    file: "apps/web/src/lib/workspace-realtime.ts",
    text: `
import { RESOURCE_TYPE } from "@stll/api-contract";
export const resourceMutation = (options: { mutationFn: () => unknown }) => options.mutationFn;
export const useResourceMutation = (options: { resource: unknown; mutationFn: () => unknown }) => options;
export const useResourceQuery = (options: { queryKey: unknown; queryFn?: () => unknown; resourceReads: unknown }) => options;
export const resourceQueryOptions = (options: unknown) => options;
export const RESOURCE_MUTATION_CONTRACTS = {
  renameEntity: {
    resources: [RESOURCE_TYPE.ENTITY],
  },
} as const;
`,
  },
  {
    file: "apps/web/src/lib/workspaces/realtime-mutation-writes.ts",
    text: `
export const RESOURCE_MUTATION_WRITES = {
  renameEntity: [{ method: "PATCH", route: "/entities/:workspaceId/rename" }],
} as const;
`,
  },
  {
    file: "apps/web/src/lib/files/queries.ts",
    text: `
import { queryOptions } from "@tanstack/react-query";
import { RESOURCE_TYPE } from "@stll/api-contract";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";
export const fileOptions = (props: { id: string }) => resourceQueryOptions(
  queryOptions({ queryKey: ["file", props.id], queryFn: async () => props.id }),
  { resources: [RESOURCE_TYPE.ENTITY], scope: { type: "organization", organizationId } },
);
export const textFileOptions = (props: { id: string }) => resourceQueryOptions(
  queryOptions({ queryKey: ["text-file", props.id], queryFn: async () => props.id }),
  { resources: [RESOURCE_TYPE.ENTITY], scope: { type: "organization", organizationId } },
);
`,
  },
  {
    file: "apps/web/src/lib/files/file-metadata-query.ts",
    text: `
import { RESOURCE_TYPE } from "@stll/api-contract";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";
export const fileMetadataQueryOptions = (props: { id: string }) => resourceQueryOptions(
  { queryKey: ["file-metadata", props.id], queryFn: async () => props.id },
  { resources: [RESOURCE_TYPE.ENTITY], scope: props.workspaceId
    ? { type: "workspace", workspaceId: props.workspaceId }
    : { type: "organization", organizationId: props.organizationId } },
);
export const fileMetadataOptions = fileMetadataQueryOptions;
`,
  },
  {
    file: "apps/web/src/features.ts",
    text: `
import { queryOptions } from "@tanstack/react-query";
import { useMutation } from "@tanstack/react-query";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";
import { resourceMutation } from "@/lib/workspace-realtime";
import { RESOURCE_TYPE } from "@stll/api-contract";
import { useQuery } from "@tanstack/react-query";
import { fileOptions, textFileOptions } from "@/lib/files/queries";
import { fileMetadataOptions } from "@/lib/files/file-metadata-query";
const queryClient = { prefetchQuery: (options: unknown) => options };
import { api } from "@/lib/api";
const renameEntityRequest = () => api.entities({ workspaceId: "123" }).rename.patch({ entityId: "123" });
export const saveWorkspace = () => useMutation({ mutationFn: resourceMutation({
  mutation: "renameEntity",
  queryClient,
  mutationFn: renameEntityRequest,
}) });
export const workspacesQuery = () => resourceQueryOptions(
  queryOptions({ queryKey: ["workspaces"], queryFn: async () => [] }),
  { resources: [RESOURCE_TYPE.WORKSPACE], scope: { type: "organization", organizationId } },
);
export const fileQuery = () => useQuery(fileOptions({ id: "file" }));
export const textFileQuery = () => useQuery(textFileOptions({ id: "text" }));
export const fileMetadataQuery = () => useQuery(fileMetadataOptions({ id: "meta" }));
const aliasedFileOptions = fileOptions({ id: "alias" });
const makeFileOptions = (id: string) => fileOptions({ id });
export const aliasedFileQuery = () => useQuery(aliasedFileOptions);
export const returnedFileQuery = () => useQuery(makeFileOptions("returned"));
export const prefetchedTextFile = () => queryClient.prefetchQuery(textFileOptions({ id: "prefetch" }));
const useRegisteredFileQuery = (id: string) => useQuery(fileOptions({ id }));
export const registeredFileQuery = () => useRegisteredFileQuery("registered");
`,
  },
];

const violations = (sources: typeof validSources) =>
  inspectMutationQueryInvalidation(
    inspectMutationQuerySources(sources),
    sources,
  );

const assertInvalidCannotBeBaselined = (
  findings: ReturnType<typeof violations>,
) => {
  const invalid = findings.filter(
    ({ disposition }) => disposition === "invalid-declaration",
  );
  expect(invalid.length).toBeGreaterThan(0);
  const recorded = Object.fromEntries(
    invalid.map(({ id, reason }) => [id, reason]),
  );
  expect(
    checkBaseline({
      observed: invalid,
      recorded,
      committed: recorded,
      write: true,
    }).ok,
  ).toBe(false);
};

test("the canonical mutation and reader helpers satisfy the AST guard", () => {
  expect(violations(validSources)).toEqual([]);
});

test("a contract without its writes, or writes without a contract, reads as no contracts", () => {
  const WRITES_FILE = "apps/web/src/lib/workspaces/realtime-mutation-writes.ts";
  const withWrites = (text: string) =>
    validSources.map((source) =>
      source.file === WRITES_FILE ? { ...source, text } : source,
    );
  for (const sources of [
    withWrites("export const RESOURCE_MUTATION_WRITES = {} as const;"),
    withWrites(`export const RESOURCE_MUTATION_WRITES = {
  renameEntity: [{ method: "PATCH", route: "/entities/:workspaceId/rename" }],
  archiveEntity: [{ method: "POST", route: "/entities/:workspaceId/archive" }],
} as const;`),
    validSources.filter(({ file }) => file !== WRITES_FILE),
  ]) {
    assertInvalidCannotBeBaselined(violations(sources));
  }
});

const organizationWrites = [
  {
    type: "auth-plugin-endpoint",
    plugin: "organization",
    endpoint: "deleteOrganization",
    method: "POST",
    route: "/organization/delete",
  },
  {
    type: "auth-plugin-endpoint",
    plugin: "organization",
    endpoint: "leaveOrganization",
    method: "POST",
    route: "/organization/leave",
  },
];

const authPluginSources = ({
  operation,
  writes = organizationWrites,
  imported = 'import { authClient } from "@/lib/auth-client";',
  parameter = 'action: "delete" | "leave"',
}: {
  operation: string;
  writes?: {
    type: string;
    plugin?: string;
    endpoint: string;
    method: string;
    route: string;
  }[];
  imported?: string;
  parameter?: string;
}) => [
  ...validSources.slice(0, 3).map((source) => ({
    ...source,
    text: source.file.endsWith("resource-ref.ts")
      ? source.text.replace(
          'WORKSPACE: "workspace",',
          'ORGANIZATION: "organization", WORKSPACE: "workspace",',
        )
      : source.text
          .replace(
            "export const RESOURCE_MUTATION_CONTRACTS = {",
            "export const RESOURCE_MUTATION_CONTRACTS = { deleteOrganization: { resources: [RESOURCE_TYPE.ORGANIZATION] },",
          )
          .replace(
            "export const RESOURCE_MUTATION_WRITES = {",
            () =>
              `export const RESOURCE_MUTATION_WRITES = { deleteOrganization: ${JSON.stringify(writes)},`,
          ),
  })),
  {
    file: "apps/web/src/features.ts",
    text: `
import { useMutation } from "@tanstack/react-query";
import { resourceMutation } from "@/lib/workspace-realtime";
${imported}
const queryClient = {};
export const removeOrganization = () => useMutation({
  mutationFn: resourceMutation({
    mutation: "deleteOrganization", queryClient, scope: { type: "organization" },
    mutationFn: async (${parameter}) => ${operation},
  }),
});`,
  },
];

test("auth plugin mutations use both actual RPC paths and their typed endpoint methods", () => {
  for (const client of ["authClient", "authAlias"]) {
    const sources = authPluginSources({
      imported: `import { authClient as ${client} } from "@/lib/auth-client";`,
      operation: `action === "delete" ? await ${client}.organization.delete({ organizationId }) : await ${client}.organization.leave({ organizationId })`,
    });
    const census = inspectMutationQuerySources(sources);
    expect(
      census.mutations
        .flatMap(({ writes }) =>
          writes.map(({ method, route }) => `${method} ${route}`),
        )
        .toSorted(),
    ).toEqual(["post /organization/delete", "post /organization/leave"]);
    expect(violations(sources)).toEqual([]);
  }
  expect(
    violations(
      authPluginSources({
        imported: 'import * as authNamespace from "@/lib/auth-client";',
        operation:
          'action === "delete" ? await authNamespace.authClient.organization.delete({ organizationId }) : await authNamespace.authClient.organization.leave({ organizationId })',
      }),
    ),
  ).toEqual([]);
});

test("the census reads auth routes from a revision with the writes registry and from one that predates it", () => {
  const WRITES_FILE = "apps/web/src/lib/workspaces/realtime-mutation-writes.ts";
  const registry = authPluginSources({
    operation:
      'action === "delete" ? await authClient.organization.delete({ organizationId }) : await authClient.organization.leave({ organizationId })',
  });
  // Before the registry, each contract carried its own writes.
  const embedded = registry
    .filter(({ file }) => file !== WRITES_FILE)
    .map((source) => ({
      ...source,
      text: source.text.replace(
        "deleteOrganization: { resources: [RESOURCE_TYPE.ORGANIZATION] },",
        () =>
          `deleteOrganization: { resources: [RESOURCE_TYPE.ORGANIZATION], writes: ${JSON.stringify(organizationWrites)} },`,
      ),
    }));
  expect(embedded.some(({ text }) => text.includes("writes: ["))).toBe(true);
  const writesOf = (sources: typeof registry) =>
    inspectMutationQuerySources(sources)
      .mutations.flatMap(({ writes }) =>
        writes.map(({ method, route }) => `${method} ${route}`),
      )
      .toSorted();
  expect(writesOf(registry)).toEqual([
    "post /organization/delete",
    "post /organization/leave",
  ]);
  expect(writesOf(embedded)).toEqual(writesOf(registry));
});

test("auth plugin contracts cannot hide a missing conditional write or unknown receiver", () => {
  for (const sources of [
    authPluginSources({
      writes: organizationWrites.slice(0, 1),
      operation:
        'action === "delete" ? await authClient.organization.delete({ organizationId }) : await authClient.organization.leave({ organizationId })',
    }),
    authPluginSources({
      operation: "authClient.organization.destroy({ organizationId })",
    }),
    authPluginSources({
      parameter: "authClient: unknown",
      operation: "authClient.organization.delete({ organizationId })",
    }),
    authPluginSources({
      imported: 'import { authClient } from "@/lib/untrusted-client";',
      operation: "authClient.organization.delete({ organizationId })",
    }),
    authPluginSources({
      imported: 'import * as client from "@/lib/auth-client";',
      operation: "client.unknownClient.organization.delete({ organizationId })",
    }),
    authPluginSources({
      operation: "authClient.organization[endpointName]({ organizationId })",
    }),
  ]) {
    const census = inspectMutationQuerySources(sources);
    expect(
      census.mutations
        .flatMap(({ unresolved }) => unresolved)
        .some(({ reason }) => reason === "unresolved-auth-plugin-endpoint"),
    ).toBe(true);
    assertInvalidCannotBeBaselined(violations(sources));
  }
});

test("a session read before a declared write is no unresolved operation, and only from the canonical client", () => {
  const sessionThenDelete =
    '{ await authClient.getSession({ query: { disableCookieCache: true } }); return action === "delete" ? await authClient.organization.delete({ organizationId }) : await authClient.organization.leave({ organizationId }); }';
  for (const sources of [
    authPluginSources({ operation: sessionThenDelete }),
    authPluginSources({
      imported: "",
      operation: sessionThenDelete.replace(
        "{ ",
        '{ const { authClient } = await import("@/lib/auth-client"); ',
      ),
    }),
  ]) {
    const census = inspectMutationQuerySources(sources);
    expect(census.mutations.flatMap(({ unresolved }) => unresolved)).toEqual(
      [],
    );
    expect(violations(sources)).toEqual([]);
  }
  const writes =
    'return action === "delete" ? await authClient.organization.delete({ organizationId }) : await authClient.organization.leave({ organizationId });';
  for (const [read, operation] of [
    [
      "other.getSession()",
      `{ const { authClient: other } = await import("@/lib/untrusted-client"); await other.getSession(); ${writes} }`,
    ],
    [
      "authClient.getSession()",
      `{ { const { authClient } = await import("@/lib/untrusted-client"); await authClient.getSession(); } ${writes} }`,
    ],
    [
      "authClient.getSession()",
      `{ { const { authClient = fallback } = await import("@/lib/auth-client"); await authClient.getSession(); } ${writes} }`,
    ],
    [
      "authClient.getSession()",
      `{ const read = async ({ authClient }: Clients) => authClient.getSession(); await read(clients); ${writes} }`,
    ],
    [
      "authClient.updateSession({})",
      `{ await authClient.updateSession({}); ${writes} }`,
    ],
  ] as const) {
    const sources = authPluginSources({ operation });
    expect(
      inspectMutationQuerySources(sources)
        .mutations.flatMap(({ unresolved }) => unresolved)
        .map(({ reason, expression }) => `${reason} ${expression}`),
    ).toEqual([`unresolved-auth-plugin-endpoint ${read}`]);
    assertInvalidCannotBeBaselined(violations(sources));
  }
});

test("auth plugin route normalization covers declared camel-case RPC methods as a class", () => {
  for (const [member, route] of [
    ["updateMemberRole", "/organization/update-member-role"],
    ["inviteMember", "/organization/invite-member"],
    ["removeMember", "/organization/remove-member"],
    ["setActive", "/organization/set-active"],
  ] as const) {
    const sources = authPluginSources({
      writes: [
        {
          type: "auth-plugin-endpoint",
          plugin: "organization",
          endpoint: member,
          method: "POST",
          route,
        },
      ],
      operation: `authClient.organization.${member}({ organizationId })`,
    });
    expect(
      inspectMutationQuerySources(sources)
        .mutations.flatMap(({ writes }) => writes)
        .map(({ method, route: writeRoute }) => `${method} ${writeRoute}`),
    ).toEqual([`post ${route}`]);
    expect(violations(sources)).toEqual([]);
  }
});

test("chained query receivers preserve the executing reader call", () => {
  for (const receiver of [
    "useQueryClient()",
    "getClient()",
    "getClient().nested()",
  ]) {
    for (const method of ["fetchQuery", "ensureQueryData", "prefetchQuery"]) {
      const sources = [
        ...validSources.slice(0, 3),
        {
          file: "apps/web/src/features.ts",
          text: `
import { RESOURCE_TYPE } from "@stll/api-contract";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";
export const read = () => ${receiver}.${method}(resourceQueryOptions(
  { queryKey: ["reader"], queryFn: async () => [] },
  { resources: [RESOURCE_TYPE.ENTITY], scope: { type: "organization", organizationId } },
));`,
        },
      ];
      const census = inspectMutationQuerySources(sources);
      expect(
        census.readers.some(({ callee }) => callee === `${receiver}.${method}`),
      ).toBe(true);
      expect(inspectMutationQueryInvalidation(census, sources)).toEqual([]);
    }
  }
});

test("resource-independent readers require an explicit closed declaration", () => {
  for (const config of [
    { text: '{ type: "independent" }', valid: true },
    { text: "{ type: 'independent' }", valid: true },
    { text: '{ type: "unknown" }', valid: false },
    { text: '{ type: "independent", resources: [] }', valid: false },
    {
      text: '{ resources: [], scope: { type: "organization", organizationId } }',
      valid: false,
    },
  ]) {
    const sources = [
      ...validSources.slice(0, 3),
      {
        file: "apps/web/src/features.ts",
        text: `
import { queryOptions } from "@tanstack/react-query";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";
export const options = resourceQueryOptions(queryOptions({ queryKey: ["immutable"], queryFn: async () => [] }), ${config.text});`,
      },
    ];
    if (config.valid) {
      expect(violations(sources)).toEqual([]);
      continue;
    }
    assertInvalidCannotBeBaselined(violations(sources));
  }
});

test("an unwrapped mutation fails the guard", () => {
  const wrongFixture = [
    ...validSources.slice(0, 3),
    {
      file: "apps/web/src/features.ts",
      text: `
import { useMutation } from "@tanstack/react-query";
import { api } from "@/lib/api";
export const saveWorkspace = () => useMutation({ mutationFn: () => api.workspaces({}).post({}) });
`,
    },
  ];
  expect(
    violations(wrongFixture).some(
      ({ file }) => file === "apps/web/src/features.ts",
    ),
  ).toBe(true);
});

test("an unknown resource member and a direct query factory fail the guard", () => {
  const wrongFixture = [
    ...validSources.slice(0, 3),
    {
      file: "apps/web/src/features.ts",
      text: `
import { queryOptions } from "@tanstack/react-query";
import { useMutation } from "@tanstack/react-query";
import { resourceMutation } from "@/lib/workspace-realtime";
import { api } from "@/lib/api";
export const saveWorkspace = () => useMutation({ mutationFn: resourceMutation({
  mutation: "unknownMutation",
  queryClient: {},
  mutationFn: () => api.workspaces({}).post({}),
}) });
export const workspacesQuery = () => queryOptions({ queryKey: ["workspaces"], queryFn: async () => [] });
`,
    },
  ];
  const findings = violations(wrongFixture);
  expect(findings).toHaveLength(2);
  const invalidMutation = findings.find(({ reason }) =>
    reason.includes("unknown contract"),
  );
  expect(invalidMutation?.disposition).toBe("invalid-declaration");
  assertInvalidCannotBeBaselined(findings);
});

test("a known contract cannot bless a different observed write route", () => {
  const wrongFixture = [
    ...validSources.slice(0, 3),
    {
      file: "apps/web/src/features.ts",
      text: `
import { resourceMutation } from "@/lib/workspace-realtime";
import { useMutation } from "@tanstack/react-query";
import { api } from "@/lib/api";
export const rename = () => useMutation({ mutationFn: resourceMutation({
  mutation: "renameEntity",
  queryClient: {},
  mutationFn: () => api.entities({ workspaceId: "123" }).delete.patch({ entityId: "123" }),
}) });
`,
    },
  ];
  const findings = violations(wrongFixture);
  expect(
    findings.filter(({ file }) => file === "apps/web/src/features.ts"),
  ).toHaveLength(1);
  assertInvalidCannotBeBaselined(findings);
});

test("every query reader kind must consume tagged options", () => {
  const wrongFixture = [
    ...validSources.slice(0, 3),
    {
      file: "apps/web/src/features.ts",
      text: `
import { useQuery } from "@tanstack/react-query";
const queryClient = { fetchQuery: (options: unknown) => options };
const inlineOptions = { queryKey: ["untagged"], queryFn: async () => [] };
const returnedOptions = () => ({ queryKey: ["unregistered"], queryFn: async () => [] });
export const directRead = () => queryClient.fetchQuery({ queryKey: ["direct"], queryFn: async () => [] });
export const aliasRead = () => useQuery(inlineOptions);
export const factoryRead = () => useQuery(returnedOptions());
`,
    },
  ];
  expect(
    violations(wrongFixture).filter(
      ({ file }) => file === "apps/web/src/features.ts",
    ),
  ).toHaveLength(3);
});

test("a new custom query wrapper cannot inherit an untagged reader definition", () => {
  const wrongFixture = [
    ...validSources.slice(0, 3),
    {
      file: "apps/web/src/features.ts",
      text: `
import { useQuery } from "@tanstack/react-query";
const usePlainQuery = (options: { queryKey: string[]; queryFn: () => Promise<unknown> }) => useQuery(options);
export const plainWrapperRead = () => usePlainQuery({ queryKey: ["plain"], queryFn: async () => [] });
`,
    },
  ];
  expect(
    violations(wrongFixture).filter(
      ({ file }) => file === "apps/web/src/features.ts",
    ),
  ).toHaveLength(2);
});

test("custom query wrapper coverage requires tagged options to reach every reader", () => {
  const fixture = (wrapper: string) => [
    ...validSources.slice(0, 3),
    {
      file: "apps/web/src/features.ts",
      text: `
import { useQuery } from "@tanstack/react-query";
import { RESOURCE_TYPE } from "@stll/api-contract";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";
${wrapper}
const tagged = resourceQueryOptions(
  { queryKey: ["tagged"], queryFn: async () => [] },
  { resources: [RESOURCE_TYPE.ENTITY], scope: { type: "organization", organizationId } },
);
export const wrappedRead = () => useWrappedQuery(tagged);
`,
    },
  ];
  const ignoring = fixture(
    `const useWrappedQuery = (_options: unknown) => useQuery({ queryKey: ["plain"], queryFn: async () => [] });`,
  );
  const forwarding = fixture(
    `const useWrappedQuery = (options: unknown) => useQuery({ ...options, enabled: true });`,
  );
  const ignoringFindings = violations(ignoring).map(({ id }) => id);
  const forwardingFindings = violations(forwarding).map(({ id }) => id);
  const callerId =
    "apps/web/src/features.ts:wrappedRead:useWrappedQuery:reader";
  expect(ignoringFindings).toContain(callerId);
  expect(forwardingFindings).not.toContain(callerId);
  expect(forwardingFindings).toEqual([
    "apps/web/src/features.ts:useWrappedQuery:useQuery:reader",
  ]);
});

test("query wrappers lose coverage when their options parameter or aliases are mutated", () => {
  const fixture = (mutation: string) => [
    ...validSources.slice(0, 3),
    {
      file: "apps/web/src/features.ts",
      text: `
import { useQuery } from "@tanstack/react-query";
import { RESOURCE_TYPE } from "@stll/api-contract";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";
const useWrappedQuery = (options: unknown) => {
  const alias = options;
  ${mutation}
  return useQuery(options);
};
const tagged = resourceQueryOptions(
  { queryKey: ["tagged"], queryFn: async () => [] },
  { resources: [RESOURCE_TYPE.ENTITY], scope: { type: "organization", organizationId } },
);
export const wrappedRead = () => useWrappedQuery(tagged);
`,
    },
  ];
  for (const mutation of [
    'options = { queryKey: ["other"], queryFn: async () => [] };',
    "options.meta = {};",
    "alias.meta.resourceReads = undefined;",
  ]) {
    const findings = violations(fixture(mutation)).map(({ id }) => id);
    expect(findings).toContain(
      "apps/web/src/features.ts:wrappedRead:useWrappedQuery:reader",
    );
  }
});

test("query wrappers require every nested wrapper to forward tagged options", () => {
  const sources = [
    ...validSources.slice(0, 3),
    {
      file: "apps/web/src/features.ts",
      text: `
import { useQuery } from "@tanstack/react-query";
import { RESOURCE_TYPE } from "@stll/api-contract";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";
const useForwardingQuery = (options: unknown) => useQuery(options);
const useIgnoringQuery = (_options: unknown) => useQuery({ queryKey: ["plain"], queryFn: async () => [] });
const useBothQueries = (options: unknown) => {
  useForwardingQuery(options);
  return useIgnoringQuery();
};
const tagged = resourceQueryOptions(
  { queryKey: ["tagged"], queryFn: async () => [] },
  { resources: [RESOURCE_TYPE.ENTITY], scope: { type: "organization", organizationId } },
);
export const wrappedRead = () => useBothQueries(tagged);
`,
    },
  ];
  expect(violations(sources).map(({ id }) => id)).toContain(
    "apps/web/src/features.ts:wrappedRead:useBothQueries:reader",
  );
});

test("invalid resource reader metadata cannot be seeded into the baseline", () => {
  const wrongFixture = [
    ...validSources.slice(0, 3),
    {
      file: "apps/web/src/features.ts",
      text: `
import { queryOptions } from "@tanstack/react-query";
import { useQuery } from "@tanstack/react-query";
import { RESOURCE_TYPE } from "@stll/api-contract";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";
export const invalidQuery = () => useQuery(resourceQueryOptions(
  queryOptions({ queryKey: ["invalid"], queryFn: async () => [] }),
  { resources: [RESOURCE_TYPE.MISSING], scope: { type: "organization", organizationId } },
));
`,
    },
  ];
  const findings = violations(wrongFixture);
  const invalidHelper = findings.find(
    ({ disposition }) => disposition === "invalid-declaration",
  );
  expect(invalidHelper?.disposition).toBe("invalid-declaration");
  assertInvalidCannotBeBaselined(findings);
});

test("a reader is kept current in place only by registered writes it names literally", () => {
  const keptCurrent = (kept: string) => [
    ...validSources.slice(0, 3),
    {
      file: "apps/web/src/features.ts",
      text: `
import { queryOptions } from "@tanstack/react-query";
import { useQuery } from "@tanstack/react-query";
import { RESOURCE_TYPE } from "@stll/api-contract";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";
export const runQuery = () => useQuery(resourceQueryOptions(
  queryOptions({ queryKey: ["run"], queryFn: async () => [] }),
  {
    resources: [RESOURCE_TYPE.ENTITY],
    scope: { type: "workspace", workspaceId: "workspace" },
    keptCurrentBy: ${kept},
  },
));
`,
    },
  ];
  expect(violations(keptCurrent('["renameEntity"]'))).toEqual([]);
  for (const kept of [
    '["unknownWrite"]',
    "[]",
    '["renameEntity", "renameEntity"]',
    "[...writes]",
    "[renameEntityName]",
    "writes",
  ]) {
    const findings = violations(keptCurrent(kept));
    expect({
      kept,
      invalid: findings.some(
        ({ disposition }) => disposition === "invalid-declaration",
      ),
    }).toEqual({ kept, invalid: true });
    assertInvalidCannotBeBaselined(findings);
  }
});

test("conditional reader scope is accepted only when both branches are valid", () => {
  const invalidFixture = [
    ...validSources.slice(0, 3),
    {
      file: "apps/web/src/features.ts",
      text: `
import { RESOURCE_TYPE } from "@stll/api-contract";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";
export const invalidQuery = () => resourceQueryOptions(
  { queryKey: ["invalid"], queryFn: async () => [] },
  { resources: [RESOURCE_TYPE.ENTITY], scope: isMatter
    ? { type: "workspace", workspaceId: "workspace" }
    : { type: "workspace" } },
);
`,
    },
  ];
  const findings = violations(invalidFixture);
  expect(
    findings.some(({ disposition }) => disposition === "invalid-declaration"),
  ).toBe(true);
  expect(violations(validSources)).toEqual([]);
});

test("mutable helper aliases and caller-selected mutation scopes fail closed", () => {
  const wrongFixture = [
    ...validSources.slice(0, 3),
    {
      file: "apps/web/src/features.ts",
      text: `
import { resourceMutation } from "@/lib/workspace-realtime";
import { useMutation } from "@tanstack/react-query";
import { api } from "@/lib/api";
const fakeMutation = (options: { mutationFn: () => unknown }) => options.mutationFn;
let mutableMutation = resourceMutation;
mutableMutation = fakeMutation;
export const reassignedAlias = () => useMutation({ mutationFn: mutableMutation({
  mutation: "renameEntity",
  queryClient: {},
  mutationFn: () => api.entities({ workspaceId: "123" }).rename.patch({ entityId: "123" }),
}) });
export const callerScope = () => useMutation({ mutationFn: resourceMutation({
  mutation: "renameEntity",
  queryClient: {},
  scope: () => ({ type: "organization" }),
  mutationFn: () => api.entities({ workspaceId: "123" }).rename.patch({ entityId: "123" }),
}) });
export const spreadOptions = () => useMutation({ mutationFn: resourceMutation({
  ...{
    mutation: "renameEntity",
    queryClient: {},
    mutationFn: () => api.entities({ workspaceId: "123" }).rename.patch({ entityId: "123" }),
  },
}) });
`,
    },
  ];
  const findings = violations(wrongFixture);
  expect(
    findings.filter(({ file }) => file === "apps/web/src/features.ts"),
  ).toHaveLength(3);
  assertInvalidCannotBeBaselined(findings);
});

test("only the executed mutationFn can satisfy the mutation contract", () => {
  const rawRequest = `import { api } from "@/lib/api";\nconst renameEntityRequest = () => api.entities({ workspaceId: "123" }).rename.patch({ entityId: "123" });`;
  const fixture = (body: string) => [
    ...validSources.slice(0, 3),
    {
      file: "apps/web/src/features.ts",
      text: `\nimport { resourceMutation } from "@/lib/workspace-realtime";\nimport { useMutation } from "@tanstack/react-query";\n${rawRequest}\n${body}\n`,
    },
  ];
  const invalidBodies = [
    `export const discarded = () => useMutation({ mutationFn: renameEntityRequest, onSuccess: () => resourceMutation({ mutation: "renameEntity", queryClient: {}, mutationFn: renameEntityRequest }) });`,
    `const wrapped = resourceMutation({ mutation: "renameEntity", queryClient: {}, mutationFn: renameEntityRequest });\nexport const overridden = () => useMutation({ ...{ mutationFn: wrapped }, mutationFn: renameEntityRequest });`,
    `const options = { mutationFn: resourceMutation({ mutation: "renameEntity", queryClient: {}, mutationFn: renameEntityRequest }) };\nconst alias = options;\nalias.mutationFn = renameEntityRequest;\nexport const mutatedAlias = () => useMutation(options);`,
    `const options = { mutationFn: resourceMutation({ mutation: "renameEntity", queryClient: {}, mutationFn: renameEntityRequest }) };\nlet alias = options;\nalias.mutationFn = renameEntityRequest;\nexport const mutatedLetAlias = () => useMutation(options);`,
  ];
  for (const body of invalidBodies) {
    const findings = violations(fixture(body));
    expect(
      findings.some(
        ({ file, disposition }) =>
          file === "apps/web/src/features.ts" &&
          disposition === "invalid-declaration",
      ),
    ).toBe(true);
    assertInvalidCannotBeBaselined(findings);
  }

  const unwrapped = violations(
    fixture(
      `const wrapped = resourceMutation({ mutation: "renameEntity", queryClient: {}, mutationFn: renameEntityRequest });\nexport const spreadFunction = () => useMutation({ ...wrapped });`,
    ),
  );
  expect(
    unwrapped.filter(({ file }) => file === "apps/web/src/features.ts"),
  ).toHaveLength(1);

  const covered = violations(
    fixture(
      `const wrapped = resourceMutation({ mutation: "renameEntity", queryClient: {}, mutationFn: renameEntityRequest });\nconst options = { mutationFn: wrapped };\nexport const covered = () => useMutation({ mutationFn: wrapped });\nexport const coveredSpread = () => useMutation({ ...options, onSuccess: () => {} });`,
    ),
  );
  expect(covered).toEqual([]);
});

test("mutation wrappers require empty owned writes and valid nested mutations", () => {
  const sources = [
    ...validSources.slice(0, 3),
    {
      file: "apps/web/src/wrappers.ts",
      text: `
import { useMutation } from "@tanstack/react-query";
import { resourceMutation } from "@/lib/workspace-realtime";
import { api } from "@/lib/api";
const renameEntityRequest = () => api.entities({ workspaceId: "123" }).rename.patch({ entityId: "123", name: "renamed" });
const renameMutation = resourceMutation({ mutation: "renameEntity", queryClient: {}, mutationFn: renameEntityRequest });
const useRegisteredRename = () => useMutation({ mutationFn: renameMutation });
const usePlainWrapper = () => useRegisteredRename();
const useDifferentRoute = () => { useRegisteredRename(); return api.entities({ workspaceId: "123" }).delete.delete({ entityId: "123" }); };
const useSameRequest = () => { useRegisteredRename(); return renameEntityRequest(); };
const useInvalidMiddle = () => { useRegisteredRename(); return renameEntityRequest(); };
const useOuter = () => useInvalidMiddle();
export const invokePlain = () => usePlainWrapper();
export const invokeDifferentRoute = () => useDifferentRoute();
export const invokeSameRequest = () => useSameRequest();
export const invokeOuter = () => useOuter();
`,
    },
  ];
  const census = inspectMutationQuerySources(sources);
  const findings = violations(sources);
  const wrapperEntry = (callee: string) =>
    census.mutations.find(
      (entry) => entry.kind === "wrapper" && entry.callee === callee,
    );
  const plain = wrapperEntry("usePlainWrapper");
  const differentRoute = wrapperEntry("useDifferentRoute");
  const sameRequest = wrapperEntry("useSameRequest");
  const middle = wrapperEntry("useInvalidMiddle");
  const outer = wrapperEntry("useOuter");
  expect(plain).toBeDefined();
  if (!plain) {
    return;
  }
  expect(differentRoute?.ownWrites).toHaveLength(1);
  expect(sameRequest?.ownWrites).toHaveLength(1);
  expect(middle?.ownWrites).toHaveLength(1);
  expect(outer?.ownWrites).toHaveLength(1);
  expect(findings.map(({ id }) => id)).not.toContain(`${plain.id}:mutation`);
  for (const entry of [differentRoute, sameRequest, middle, outer]) {
    expect(entry).toBeDefined();
    if (!entry) {
      continue;
    }
    expect(findings.map(({ id }) => id)).toContain(`${entry.id}:mutation`);
  }
  assertInvalidCannotBeBaselined(findings);
});

test("initial baseline seeding records a reason for each current site", () => {
  const disposition: "legacy" | "invalid-declaration" = "legacy";
  const finding = {
    id: "apps/web/src/a.ts:save:useMutation",
    file: "apps/web/src/a.ts",
    reason: "Pending migration.",
    disposition,
  };
  const observed = [finding];
  expect(
    checkBaseline({ observed, recorded: {}, committed: null, write: true }),
  ).toEqual({
    ok: true,
    entries: { [finding.id]: finding.reason },
    errors: [],
  });
});

test("duplicate observed finding IDs block baseline seeding", () => {
  const disposition: "legacy" | "invalid-declaration" = "legacy";
  const finding = {
    id: "apps/web/src/a.ts:read:useQuery:reader",
    file: "apps/web/src/a.ts",
    reason: "Pending migration.",
    disposition,
  };
  expect(
    checkBaseline({
      observed: [finding, finding],
      recorded: {},
      committed: null,
      write: true,
    }),
  ).toEqual({
    ok: false,
    entries: {},
    errors: [`Duplicate observed finding ID: ${finding.id}`],
  });
});

test("a committed baseline cannot gain sites or rewrite reasons, and can shrink", () => {
  const committed = {
    "apps/web/src/a.ts:save:useMutation": "Pending migration.",
  };
  const added = {
    ...committed,
    "apps/web/src/b.ts:save:useMutation": "Also pending.",
  };
  expect(
    checkBaseline({ observed: [], recorded: added, committed, write: true }).ok,
  ).toBe(false);
  expect(
    checkBaseline({
      observed: [],
      recorded: {
        ...committed,
        "apps/web/src/a.ts:save:useMutation": "Reworded.",
      },
      committed,
      write: true,
    }).ok,
  ).toBe(false);
  expect(
    checkBaseline({
      observed: [],
      recorded: committed,
      committed,
      write: true,
    }),
  ).toEqual({ ok: true, entries: {}, errors: [] });
});

test("check mode fails for new and stale entries", () => {
  const result = checkBaseline({
    observed: [
      {
        id: "apps/web/src/b.ts:save:useMutation",
        file: "apps/web/src/b.ts",
        reason: "Pending migration.",
        disposition: "legacy",
      },
    ],
    recorded: { "apps/web/src/a.ts:save:useMutation": "Pending migration." },
    committed: { "apps/web/src/a.ts:save:useMutation": "Pending migration." },
    write: false,
  });
  expect(result.ok).toBe(false);
  expect(result.errors).toEqual([
    "New unclassified site: apps/web/src/b.ts:save:useMutation",
    "Stale baseline entry: apps/web/src/a.ts:save:useMutation",
  ]);
});

test("reader options retain coverage only while every alias is untouched", () => {
  const fixture = (mutation: string) => [
    ...validSources.slice(0, 3),
    {
      file: "apps/web/src/features.ts",
      text: `
import { queryOptions, useQuery } from "@tanstack/react-query";
import { RESOURCE_TYPE } from "@stll/api-contract";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";
const options = resourceQueryOptions(
  queryOptions({ queryKey: ["entities"], queryFn: async () => [] }),
  { resources: [RESOURCE_TYPE.ENTITY], scope: { type: "organization", organizationId } },
);
const alias = options;
${mutation}
export const readEntities = () => useQuery(alias);
`,
    },
  ];
  expect(violations(fixture(""))).toEqual([]);
  for (const mutation of [
    "alias.meta = {};",
    "alias.meta.resourceReads = undefined;",
    "const metadata = options.meta; delete metadata.resourceReads;",
    "delete options.meta;",
    "Object.assign(options, { meta: {} });",
  ]) {
    const sources = fixture(mutation);
    const census = inspectMutationQuerySources(sources);
    const reader = census.readers.find(({ callee }) => callee === "useQuery");
    expect(reader).toBeDefined();
    if (!reader) {
      continue;
    }
    const findings = inspectMutationQueryInvalidation(census, sources);
    expect(findings.map(({ id }) => id)).toEqual([`${reader.id}:reader`]);
  }
});

test("tagged reader spreads allow only explicit non-computed overrides", () => {
  const fixture = (overrides: string, declarations = "") => [
    ...validSources.slice(0, 3),
    {
      file: "apps/web/src/features.ts",
      text: `
import { queryOptions, useQuery } from "@tanstack/react-query";
import { RESOURCE_TYPE } from "@stll/api-contract";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";
const options = resourceQueryOptions(
  queryOptions({ queryKey: ["entities"], queryFn: async () => [] }),
  { resources: [RESOURCE_TYPE.ENTITY], scope: { type: "organization", organizationId } },
);
${declarations}
export const readEntities = () => useQuery({ ...options, ${overrides} });
`,
    },
  ];
  for (const override of [
    '["meta"]: {}',
    '["enabled"]: false',
    "meta: {}",
    "retryFutureMode: true",
    "enabled: false, ...options",
    "...{ ...options, meta: {} }",
  ]) {
    const findings = violations(fixture(override));
    expect(findings.some(({ id }) => id.endsWith(":reader"))).toBe(true);
  }
  expect(violations(fixture("enabled: false"))).toEqual([]);
  expect(
    violations(fixture('staleTime: 0, retry: false, networkMode: "always"')),
  ).toEqual([]);
  expect(
    violations(fixture('networkMode: "always", queryKey: ["other"]')),
  ).not.toEqual([]);
  expect(
    violations(
      fixture(`enabled: config !== null,
    ...(config !== null && JSON.stringify(providers) === JSON.stringify(storedProviders)
      ? { initialData: { defaultModels: projectDefaultRoleModels(config.defaultModels) } }
      : {})`),
    ),
  ).toEqual([]);
  expect(
    violations(
      fixture(
        "...{ ...(ready ? { initialData: [], ...{ enabled: true } } : {}) }",
      ),
    ),
  ).toEqual([]);
  for (const overrides of [
    "...(ready ? { meta: {} } : { initialData: [] })",
    "...(ready ? { initialData: [] } : { queryFn: async () => [] })",
    "...(ready ? { queryKey: ['other'] } : {})",
    "...(ready ? { ['enabled']: true } : {})",
    "...(ready ? { initialData: [] } : opaque)",
    "...{ ...(ready ? { initialData: [] } : opaque) }",
    "...(ready ? { initialData: [], ...opaque } : {})",
  ]) {
    expect(
      violations(fixture(overrides)).some(({ id }) => id.endsWith(":reader")),
    ).toBe(true);
  }
  for (const declarations of [
    "const overrides = { initialData: [] };",
    "const overrides = { initialData: [] }; opaqueMutator(overrides);",
    "let overrides = { initialData: [] };",
    "const overrides = { initialData: [] }; overrides.meta = {};",
    "const overrides = other; const other = overrides;",
  ]) {
    expect(
      violations(fixture("...overrides", declarations)).some(
        ({ id }) => id.includes(":readEntities:") && id.endsWith(":reader"),
      ),
    ).toBe(true);
  }
});

test("tagged mutation spreads use the same closed override rule", () => {
  const fixture = (overrides: string) => [
    ...validSources.slice(0, 3),
    {
      file: "apps/web/src/features.ts",
      text: `
import { resourceMutation } from "@/lib/workspace-realtime";
import { useMutation } from "@tanstack/react-query";
import { api } from "@/lib/api";
const renameEntityRequest = () => api.entities({ workspaceId: "123" }).rename.patch({ entityId: "123" });
const wrapped = resourceMutation({ mutation: "renameEntity", queryClient: {}, mutationFn: renameEntityRequest });
const options = { mutationFn: wrapped };
export const rename = () => useMutation({ ...options, ${overrides} });
`,
    },
  ];
  for (const override of [
    '["onSuccess"]: () => {}',
    '["meta"]: {}',
    "meta: true",
    "onSuccess: () => {}, ...options",
    "...{ ...options, ...{} }",
  ]) {
    const findings = violations(fixture(override));
    expect(
      findings.some(
        ({ file, disposition }) =>
          file === "apps/web/src/features.ts" &&
          disposition === "invalid-declaration",
      ),
    ).toBe(true);
    assertInvalidCannotBeBaselined(findings);
  }
  expect(violations(fixture("onSuccess: () => {}"))).toEqual([]);
});

test("frozen migration targets may gain a contract but never change or lose one", () => {
  const committed = {
    renameEntity: ["entitiesKeys.all", "inboxKeys.all"],
    addMcpServer: ["catalogueKeys.all"],
  };
  expect(
    checkMigratedMutationTargets({ recorded: committed, committed: null }),
  ).toEqual([]);
  expect(
    checkMigratedMutationTargets({
      recorded: { ...committed, saveMcpToken: ["catalogueKeys.all"] },
      committed,
    }),
  ).toEqual([]);
  expect(
    checkMigratedMutationTargets({
      recorded: {
        renameEntity: ["entitiesKeys.all"],
        saveMcpToken: ["catalogueKeys.all"],
      },
      committed,
    }),
  ).toEqual([
    "Changed frozen migration targets: addMcpServer",
    "Changed frozen migration targets: renameEntity",
  ]);
});

test("bound scope adapters must return their sole resource mutation promise", () => {
  const fixture = (adapter: string) => [
    ...validSources.slice(0, 3),
    {
      file: "apps/web/src/features.ts",
      text: `import { api } from "@/lib/api";
        import { useMutation } from "@tanstack/react-query";
        import { resourceMutation } from "@/lib/workspace-realtime";
        const workspaceId = "workspace";
        const write = resourceMutation({ mutation: "renameEntity", queryClient: {},
          mutationFn: ({ input }) => api.entities({ workspaceId }).rename.patch(input),
        });
        export const useRename = () => useMutation({ mutationFn: ${adapter} });`,
    },
  ];
  for (const adapter of [
    "(input) => write({ workspaceId, input })",
    "(input) => write({ workspaceId, input: input.taskId })",
    "async (input) => await write({ workspaceId, input })",
    "(input) => { return write({ workspaceId, input }); }",
    "async function(input) { return await write({ workspaceId, input }); }",
    "function save(input) { return write({ workspaceId, input }); }",
  ]) {
    expect({ adapter, findings: violations(fixture(adapter)) }).toEqual({
      adapter,
      findings: [],
    });
  }
  for (const adapter of [
    "(input) => { write({ workspaceId, input }); }",
    "function*(input) { return write({ workspaceId, input }); }",
    "(input) => { write({ workspaceId, input }); return undefined; }",
    "(input) => input ? write({ workspaceId, input }) : undefined",
    "(input) => { api.entities({ workspaceId }).rename.patch(input); return write({ workspaceId, input }); }",
    "(input) => write({ workspaceId, input: api.entities({ workspaceId }).rename.patch(input) })",
    "(write) => write({ workspaceId, input })",
    "function write(input) { return write({ workspaceId, input }); }",
    "async function write(input) { return await write({ workspaceId, input }); }",
    "(input) => write({ workspaceId, input: input[getKey()] })",
    "(input) => write({ workspaceId, input: input.taskId() })",
    "(input = api.entities({ workspaceId }).rename.patch({})) => write({ workspaceId, input })",
  ]) {
    const findings = violations(fixture(adapter));
    expect({ adapter, covered: findings.length === 0 }).toEqual({
      adapter,
      covered: false,
    });
  }
});

test("a parameter factory shadows its function expression's tagged return", () => {
  const sources = [
    ...validSources.slice(0, 3),
    {
      file: "apps/web/src/features.ts",
      text: `import { useQuery } from "@tanstack/react-query";
        import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";
        import { RESOURCE_TYPE } from "@stll/api-contract";
        export const build = function options(options) {
          useQuery(options());
          return resourceQueryOptions(
            {queryKey: ["owned"], queryFn: async () => []},
            {resources: [RESOURCE_TYPE.ENTITY], scope: {type: "organization", organizationId}},
          );
        };`,
    },
  ];
  const census = inspectMutationQuerySources(sources);
  const reader = census.readers.find(({ callee }) => callee === "useQuery");
  expect(reader).toBeDefined();
  if (!reader) {
    throw new TypeError("Fixture must contain its executing query reader");
  }
  expect(violations(sources).map(({ id }) => id)).toContain(
    `${reader.id}:reader`,
  );
});

test("core auth update ownership follows the canonical client and rejects unproven receivers", () => {
  const sourcesFor = (
    imported: string,
    operation: string,
    parameter = "input: unknown",
  ) =>
    authPluginSources({
      imported,
      operation,
      parameter,
      writes: [
        {
          type: "auth-core-endpoint",
          endpoint: "updateUser",
          method: "POST",
          route: "/update-user",
        },
      ],
    }).map((source) => ({
      ...source,
      text: source.text
        .replaceAll("deleteOrganization", "updateUser")
        .replaceAll("RESOURCE_TYPE.ORGANIZATION", "RESOURCE_TYPE.USER")
        .replace('ORGANIZATION: "organization"', 'USER: "user"'),
    }));
  const sources = sourcesFor(
    'import { authClient } from "@/lib/auth-client";',
    "authClient.updateUser(input)",
  );
  expect(
    inspectMutationQuerySources(sources)
      .mutations.flatMap(({ writes }) => writes)
      .map(({ route }) => route),
  ).toEqual(["/update-user"]);
  expect(violations(sources)).toEqual([]);
  for (const invalid of [
    sourcesFor(
      'import { authClient } from "@/lib/other-client";',
      "authClient.updateUser(input)",
    ),
    sourcesFor(
      'import { authClient } from "@/lib/auth-client";',
      "authClient.updateUser(input)",
      "authClient: unknown",
    ),
    sourcesFor(
      'import { authClient } from "@/lib/auth-client";',
      "authClient[operation](input)",
    ),
    sourcesFor(
      'import { authClient } from "@/lib/auth-client";',
      "authClient.deleteUser(input)",
    ),
  ]) {
    assertInvalidCannotBeBaselined(violations(invalid));
  }
});

test("secondary organization dependencies require an explicit owner and valid resources", () => {
  const sourcesFor = (organizationReads: string) =>
    validSources.map((source) => ({
      ...source,
      text:
        source.file === "apps/web/src/features.ts"
          ? source.text.replace(
              '{ resources: [RESOURCE_TYPE.WORKSPACE], scope: { type: "organization", organizationId } }',
              () =>
                `{ resources: [RESOURCE_TYPE.WORKSPACE], scope: { type: "organization", organizationId }, organizationReads: ${organizationReads} }`,
            )
          : source.text,
    }));
  expect(
    violations(
      sourcesFor("{ organizationId, resources: [RESOURCE_TYPE.ENTITY] }"),
    ),
  ).toEqual([]);
  for (const invalid of [
    "{ resources: [RESOURCE_TYPE.ENTITY] }",
    "{ organizationId, resources: [] }",
    "{ organizationId, resources: [RESOURCE_TYPE.MISSING] }",
    "{ organizationId, resources: [RESOURCE_TYPE.ENTITY], wildcard: true }",
  ]) {
    assertInvalidCannotBeBaselined(violations(sourcesFor(invalid)));
  }
});

const mutationFactorySources = ({
  factory = `export const createRename = ({ queryClient }) => resourceMutation({ mutation: "renameEntity", queryClient, mutationFn: () => api.entities({ workspaceId: "123" }).rename.patch({ entityId: "123" }) });`,
  imported = 'import { resourceMutation } from "@/lib/workspace-realtime";',
  argument = "{ queryClient: {} }",
  parameter = "",
  prelude = "",
}: {
  factory?: string;
  imported?: string;
  argument?: string;
  parameter?: string;
  prelude?: string;
} = {}) => [
  ...validSources.slice(0, 3),
  {
    file: "apps/web/src/lib/rename.ts",
    text: `
${imported}
import { api } from "@/lib/api";
const rename = () => api.entities({ workspaceId: "123" }).rename.patch({ entityId: "123" });
${factory}
`,
  },
  {
    file: "apps/web/src/features.ts",
    text: `
import { useMutation } from "@tanstack/react-query";
import { createRename } from "@/lib/rename";
import { api } from "@/lib/api";
const rename = () => api.entities({ workspaceId: "123" }).rename.patch({ entityId: "123" });
${prelude}
export const save = (${parameter}) => useMutation({ mutationFn: createRename(${argument}) });
`,
  },
];

test("a stable imported factory returns the canonical mutation owner directly", () => {
  const sources = mutationFactorySources();
  const census = inspectMutationQuerySources(sources);
  expect(
    census.mutations.some(
      ({ kind, writes }) =>
        kind === "useMutation" &&
        writes.some(({ route }) => route === "/entities/:workspaceId/rename"),
    ),
  ).toBe(true);
  expect(violations(sources)).toEqual([]);
});

test.each([
  {
    name: "eager body write",
    factory: `export const createRename = ({ queryClient }) => { rename(); return resourceMutation({ mutation: "renameEntity", queryClient, mutationFn: () => api.entities({ workspaceId: "123" }).rename.patch({ entityId: "123" }) }); };`,
  },
  { name: "eager argument write", argument: "{ queryClient: rename() }" },
  {
    name: "eager owner options",
    factory: `export const createRename = ({ queryClient }) => resourceMutation({ mutation: "renameEntity", queryClient: rename(), mutationFn: () => api.entities({ workspaceId: "123" }).rename.patch({ entityId: "123" }) });`,
  },
  {
    name: "parameter default",
    factory: `export const createRename = ({ queryClient } = rename()) => resourceMutation({ mutation: "renameEntity", queryClient, mutationFn: () => api.entities({ workspaceId: "123" }).rename.patch({ entityId: "123" }) });`,
  },
  {
    name: "binding default",
    factory: `export const createRename = ({ queryClient = rename() }) => resourceMutation({ mutation: "renameEntity", queryClient, mutationFn: () => api.entities({ workspaceId: "123" }).rename.patch({ entityId: "123" }) });`,
  },
  {
    name: "opaque returned function",
    factory: `export const createRename = ({ queryClient }) => async () => resourceMutation({ mutation: "renameEntity", queryClient, mutationFn: () => api.entities({ workspaceId: "123" }).rename.patch({ entityId: "123" }) })();`,
  },
  {
    name: "mutable factory",
    factory: `export let createRename = ({ queryClient }) => resourceMutation({ mutation: "renameEntity", queryClient, mutationFn: () => api.entities({ workspaceId: "123" }).rename.patch({ entityId: "123" }) });`,
  },
  {
    name: "reassigned declaration",
    factory: `export function createRename({ queryClient }) { return resourceMutation({ mutation: "renameEntity", queryClient, mutationFn: () => api.entities({ workspaceId: "123" }).rename.patch({ entityId: "123" }) }); } createRename = () => rename;`,
  },
  { name: "shadowed factory", parameter: "createRename: unknown" },
  {
    name: "foreign owner import",
    imported: 'import { resourceMutation } from "@/lib/foreign-owner";',
  },
])("mutation factories cannot conceal $name", ({ name: _name, ...options }) => {
  const findings = violations(mutationFactorySources(options));
  if (_name === "shadowed factory") {
    expect(findings.length).toBeGreaterThan(0);
  } else {
    assertInvalidCannotBeBaselined(findings);
  }
});

const mixedOwnedMutationSources = ({
  operation = "await runOwned(input)",
  factoryParameters = "input",
  factoryBody = `resourceMutation({ mutation: "renameEntity", queryClient: {}, mutationFn: () => renameRequest(input) })`,
}: {
  operation?: string;
  factoryBody?: string;
  factoryParameters?: string;
} = {}) => [
  ...validSources.slice(0, 3),
  {
    file: "apps/web/src/account.ts",
    text: `
import { resourceMutation } from "@/lib/workspace-realtime";
import { api } from "@/lib/api";
export const renameRequest = (input) => api.entities({ workspaceId: input.workspaceId }).rename.patch(input);
export const createRename = (${factoryParameters}) => ${factoryBody};
const execute = ({ run }) => run();
export const runOwned = async (input) => await execute({ run: async () => await createRename(input)() });
`,
  },
  {
    file: "apps/web/src/features.ts",
    text: `
import { useMutation } from "@tanstack/react-query";
import { authClient } from "@/lib/auth-client";
import { api } from "@/lib/api";
import { resourceMutation } from "@/lib/workspace-realtime";
import { createRename, renameRequest, runOwned } from "./account";
export const verify = () => useMutation({ mutationFn: async (input) => {
  await authClient.$fetch("/sign-in/email-otp", { method: "POST", body: input });
  ${operation};
} });
`,
  },
];

test("mixed auth mutations retain legacy status while executed nested owners keep exact contract evidence", () => {
  const sources = mixedOwnedMutationSources();
  const census = inspectMutationQuerySources(sources);
  const entry =
    census.mutations.find(({ id }) => id.includes("verify:useMutation")) ??
    panic("Expected the fixture mutation primitive");
  const findings = inspectMutationQueryInvalidation(census, sources);
  expect(findings).toEqual([
    expect.objectContaining({
      id: `${entry.id}:mutation`,
      disposition: "legacy",
    }),
  ]);
  expect(entry.writes.map(({ route }) => route).toSorted()).toEqual([
    "/entities/:workspaceId/rename",
  ]);
  expect(entry.ownWrites).toEqual([]);
  expect(entry.ownUnresolved).toEqual(entry.unresolved);
  expect(entry.unresolved).toEqual([
    expect.objectContaining({
      reason: "unresolved-auth-plugin-endpoint",
      expression: expect.stringContaining("authClient.$fetch"),
    }),
  ]);
  expect(entry.resourceMutations).toMatchObject([
    {
      file: "apps/web/src/account.ts",
      writes: [{ route: "/entities/:workspaceId/rename" }],
    },
  ]);
});

test("nested resource ownership never covers raw siblings or unproven execution and declarations", () => {
  const cases = [
    { operation: "await runOwned(input); await renameRequest(input)" },
    {
      factoryParameters: "input = renameRequest({ workspaceId: 'workspace' })",
    },
    {
      factoryParameters:
        "{ input = renameRequest({ workspaceId: 'workspace' }) }",
    },
    { operation: "createRename(input); await renameRequest(input)" },
    {
      factoryBody: `{ resourceMutation({ mutation: "renameEntity", queryClient: {}, mutationFn: () => renameRequest(input) }); return () => renameRequest(input); }`,
    },
    {
      factoryBody: `{ resourceMutation({ mutation: "renameEntity", queryClient: {}, mutationFn: () => renameRequest(input) }); }`,
    },
    { operation: "await createRename(await renameRequest(input))()" },
    {
      operation:
        "const opaque = externalFactory(input); await opaque(); await renameRequest(input)",
    },
    {
      factoryBody: `resourceMutation({ mutation: "renameEntity", queryClient: {}, mutationFn: () => renameRequest(input) }, renameRequest(input))`,
    },
    {
      factoryBody: `resourceMutation({ mutation: "missingContract", queryClient: {}, mutationFn: () => renameRequest(input) })`,
    },
    {
      factoryBody: `resourceMutation({ mutation: "renameEntity", queryClient: {}, scope: () => ({ type: "organization" }), mutationFn: () => renameRequest(input) })`,
    },
    {
      factoryBody: `resourceMutation({ mutation: "renameEntity", queryClient: {}, mutationFn: () => api.entities({ workspaceId: input.workspaceId }).delete.delete(input) })`,
    },
    {
      factoryBody: `resourceMutation({ mutation: "renameEntity", queryClient: {}, mutationFn: unknownWrite })`,
    },
    {
      operation: `const resourceMutation = (options) => options.mutationFn; await resourceMutation({ mutation: "renameEntity", queryClient: {}, mutationFn: () => renameRequest(input) })()`,
    },
  ];
  for (const fixture of cases) {
    const findings = violations(mixedOwnedMutationSources(fixture));
    expect({
      fixture,
      invalid: findings.some(
        ({ disposition }) => disposition === "invalid-declaration",
      ),
    }).toEqual({ fixture, invalid: true });
    assertInvalidCannotBeBaselined(findings);
  }
});

test("effective nested owner factories retain their eager argument writes", () => {
  const sources = mixedOwnedMutationSources().map((source) =>
    source.file === "apps/web/src/features.ts"
      ? {
          ...source,
          text: `
import { useMutation } from "@tanstack/react-query";
import { createRename, renameRequest } from "./account";
export const verify = () => useMutation({ mutationFn: createRename(renameRequest({ workspaceId: "workspace" })) });
`,
        }
      : source,
  );
  const census = inspectMutationQuerySources(sources);
  const entry = census.mutations.find(({ id }) =>
    id.includes("verify:useMutation"),
  );
  expect(entry?.ownWrites.map(({ route }) => route)).toEqual([
    "/entities/:workspaceId/rename",
  ]);
  assertInvalidCannotBeBaselined(
    inspectMutationQueryInvalidation(census, sources),
  );
});

test("the post-sign-in timezone closure retains its actual user owner and refusal boundary", () => {
  const sources = [
    ...validSources.slice(0, 3).map((source) => ({
      ...source,
      text: source.file.endsWith("resource-ref.ts")
        ? source.text.replace(
            'ENTITY: "entity"',
            'ENTITY: "entity", USER: "user"',
          )
        : source.text
            .replace("renameEntity:", "updateUser:")
            .replace(
              '[{ method: "PATCH", route: "/entities/:workspaceId/rename" }]',
              '[{ type: "auth-core-endpoint", endpoint: "updateUser", method: "POST", route: "/update-user" }]',
            )
            .replace(
              "resources: [RESOURCE_TYPE.ENTITY]",
              "resources: [RESOURCE_TYPE.USER]",
            ),
    })),
    ...["lib/account/update-user.ts", "lib/errors/query-result.ts"].map(
      (relative) => ({
        file: `apps/web/src/${relative}`,
        text: readFileSync(
          new URL(`../apps/web/src/${relative}`, import.meta.url),
          "utf-8",
        ),
      }),
    ),
    {
      file: "apps/web/src/features.ts",
      text: `
import { useMutation } from "@tanstack/react-query";
import { Result } from "better-result";
import { authClient } from "@/lib/auth-client";
import { updateUserResource } from "@/lib/account/update-user";
export const verify = () => useMutation({ mutationFn: async (input) => {
  await authClient.$fetch("/sign-in/email-otp", { method: "POST", body: input });
  authClient.getSession().then(async ({ data: freshSession }) => {
    if (freshSession?.user.timezoneId !== "UTC") return;
    const updated = await updateUserResource({
      queryClient: {}, input: { timezoneId: "Europe/Prague" },
      owner: { userId: freshSession.user.id, organizationId: freshSession.session.activeOrganizationId ?? null },
    });
    if (Result.isError(updated)) throw updated.error;
  }).catch(reportError);
} });`,
    },
  ];
  const census = inspectMutationQuerySources(sources);
  const entry =
    census.mutations.find(({ id }) => id.includes("verify:useMutation")) ??
    panic("Expected the fixture mutation primitive");
  expect(inspectMutationQueryInvalidation(census, sources)).toEqual([
    expect.objectContaining({
      id: `${entry.id}:mutation`,
      disposition: "legacy",
    }),
  ]);
  expect(entry.writes.map(({ route }) => route)).toEqual(["/update-user"]);
  expect(entry.ownWrites).toEqual([]);
  expect(entry.ownUnresolved).toEqual(entry.unresolved);
  expect(entry.unresolved.length).toBeGreaterThan(0);
  expect(entry.resourceMutations).toMatchObject([
    {
      file: "apps/web/src/lib/account/update-user.ts",
      writes: [{ route: "/update-user" }],
      unresolved: [],
    },
  ]);
});

test("unused nested owner declarations give raw sibling writes no execution credit", () => {
  const sources = mixedOwnedMutationSources({
    operation:
      "const unused = () => createRename(input)(); await renameRequest(input)",
  });
  const census = inspectMutationQuerySources(sources);
  const entry = census.mutations.find(({ id }) =>
    id.includes("verify:useMutation"),
  );
  expect(entry?.resourceMutations ?? []).toEqual([]);
  expect(entry?.ownWrites).toEqual(entry?.writes);
  assertInvalidCannotBeBaselined(
    inspectMutationQueryInvalidation(census, sources),
  );
});

test("calling a factory without invoking its returned callback gives no nested execution credit", () => {
  const sources = mixedOwnedMutationSources({
    factoryBody: `async () => resourceMutation({ mutation: "renameEntity", queryClient: {}, mutationFn: () => renameRequest(input) })()`,
    operation: "createRename(input); await renameRequest(input)",
  });
  const census = inspectMutationQuerySources(sources);
  const entry = census.mutations.find(({ id }) =>
    id.includes("verify:useMutation"),
  );
  expect(entry?.resourceMutations ?? []).toEqual([]);
  expect(entry?.ownWrites).toEqual(entry?.writes);
  assertInvalidCannotBeBaselined(
    inspectMutationQueryInvalidation(census, sources),
  );
});

test("task action closures preserve their eager registered mutation boundary", () => {
  const sources = [
    ...validSources.slice(0, 3).map((source) => ({
      ...source,
      text: source.text
        .replace("renameEntity:", "updateTask:")
        .replace("/entities/:workspaceId/rename", "/tasks/:workspaceId"),
    })),
    {
      file: "apps/web/src/components/workspaces/tasks/task-status-menu.tsx",
      text: readFileSync(
        new URL(
          "../apps/web/src/components/workspaces/tasks/task-status-menu.tsx",
          import.meta.url,
        ),
        "utf-8",
      ),
    },
    {
      file: "apps/web/src/features.ts",
      text: `import { useTaskStatusAction } from "@/components/workspaces/tasks/task-status-menu";
export const useTaskConsumer = () => useTaskStatusAction("workspace");`,
    },
  ];
  const census = inspectMutationQuerySources(sources);
  const entry =
    census.mutations.find(({ id }) =>
      id.includes("useTaskConsumer:useTaskStatusAction"),
    ) ?? panic("Expected the task action caller wrapper");
  expect(entry.writes.map(({ route }) => route)).toEqual([
    "/tasks/:workspaceId",
  ]);
  expect(entry.wrapperOf.length).toBeGreaterThan(0);
  expect(entry.ownWrites).toEqual([]);
  expect(inspectMutationQueryInvalidation(census, sources)).toEqual([]);
});

test("workspace-set reader scopes require their exact identity without becoming mutation scopes", () => {
  const readerSources = (scope: string) => [
    ...validSources.slice(0, 3),
    {
      file: "apps/web/src/batch-reader.ts",
      text: `
      import { queryOptions } from "@tanstack/react-query";
      import { RESOURCE_TYPE } from "@stll/api-contract";
      import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";
      export const batchOptions = (workspaceIds: readonly string[]) => resourceQueryOptions(
        queryOptions({ queryKey: ["batch", workspaceIds], queryFn: async () => [] }),
        { resources: [RESOURCE_TYPE.WORKSPACE], scope: ${scope} },
      );
    `,
    },
  ];
  expect(
    violations(readerSources('{ type: "workspace-set", workspaceIds }')),
  ).toEqual([]);
  expect(
    violations(
      readerSources('{ type: "workspace-set", workspaceIds: ["workspace"] }'),
    ),
  ).toEqual([]);
  for (const scope of [
    '{ type: "workspace-set" }',
    '{ type: "workspace-set", workspaceId: "workspace" }',
    '{ type: "workspace-set", workspaceIds, organizationId: "organization" }',
    '{ type: "unknown", workspaceIds }',
  ]) {
    expect(
      violations(readerSources(scope)).some(
        ({ disposition }) => disposition === "invalid-declaration",
      ),
    ).toBe(true);
  }
  const mutationSources = [
    ...validSources.slice(0, 3),
    {
      file: "apps/web/src/batch-mutation.ts",
      text: `
      import { useMutation } from "@tanstack/react-query";
      import { resourceMutation } from "@/lib/workspace-realtime";
      import { api } from "@/lib/api";
      export const rename = () => useMutation({ mutationFn: resourceMutation({
        mutation: "renameEntity", queryClient,
        scope: { type: "workspace-set", workspaceIds: ["workspace"] },
        mutationFn: async ({ workspaceId, entityId }) => api.entities({ workspaceId }).rename.patch({ entityId }),
      }) });
    `,
    },
  ];
  expect(
    violations(mutationSources).some(({ reason }) =>
      reason.includes("scope must name a closed primary scope"),
    ),
  ).toBe(true);
});

test("public token mutations write only public routes and invalidate no session", () => {
  const sourcesFor = ({
    mutation,
    scope,
    request,
  }: {
    mutation: string;
    scope: string | null;
    request: string;
  }) => [
    validSources[0] ?? panic("Missing resource type fixture"),
    {
      file: "apps/web/src/lib/workspace-realtime.ts",
      text: `
import { RESOURCE_TYPE } from "@stll/api-contract";
export const resourceMutation = (options: { mutationFn: () => unknown }) => options.mutationFn;
export const resourceQueryOptions = (options: unknown) => options;
export const RESOURCE_MUTATION_CONTRACTS = {
  renameEntity: {
    resources: [RESOURCE_TYPE.ENTITY],
  },
  openLinkFile: {
    resources: [RESOURCE_TYPE.ENTITY],
  },
} as const;
`,
    },
    {
      file: "apps/web/src/lib/workspaces/realtime-mutation-writes.ts",
      text: `
export const RESOURCE_MUTATION_WRITES = {
  renameEntity: [{ method: "PATCH", route: "/entities/:workspaceId/rename" }],
  openLinkFile: [{ method: "POST", route: "/public/links/download" }],
} as const;
`,
    },
    {
      file: "apps/web/src/link-page.ts",
      text: `
import { useMutation } from "@tanstack/react-query";
import { resourceMutation } from "@/lib/workspace-realtime";
import { api, apiClient } from "@/lib/api";
export const openFile = () => useMutation({ mutationFn: resourceMutation({
  mutation: "${mutation}",
  queryClient,${scope === null ? "" : `\n  scope: ${scope},`}
  mutationFn: async ({ token }: { token: string }) => ${request},
}) });
`,
    },
  ];
  const publicRequest = "apiClient.public.links.download.post({ token })";
  expect(
    violations(
      sourcesFor({
        mutation: "openLinkFile",
        scope: '{ type: "public-token" }',
        request: publicRequest,
      }),
    ),
  ).toEqual([]);
  const reasons = (sources: typeof validSources) =>
    violations(sources).map(({ reason }) => reason);
  expect(
    reasons(
      sourcesFor({
        mutation: "openLinkFile",
        scope: null,
        request: publicRequest,
      }),
    ),
  ).toEqual([
    "A contract whose writes are public routes must use the public token scope.",
  ]);
  expect(
    reasons(
      sourcesFor({
        mutation: "renameEntity",
        scope: '{ type: "public-token" }',
        request:
          'api.entities({ workspaceId: "123" }).rename.patch({ entityId: token })',
      }),
    ),
  ).toEqual([
    "A public token resourceMutation must name a contract whose writes are all public routes.",
  ]);
  assertInvalidCannotBeBaselined(
    violations(
      sourcesFor({
        mutation: "openLinkFile",
        scope: '{ type: "public-token", token: "secret" }',
        request: publicRequest,
      }),
    ),
  );
});

test("identity-owned readers require their exact declared identity domain", () => {
  const sourcesFor = (scope: string) =>
    validSources.map((source) => ({
      ...source,
      text:
        source.file === "apps/web/src/features.ts"
          ? source.text.replace(
              'scope: { type: "organization", organizationId }',
              () => `scope: ${scope}`,
            )
          : source.text,
    }));
  for (const scope of [
    '{ type: "organization", organizationId }',
    '{ type: "organization", organizationId, userId }',
    '{ type: "user", userId }',
    '{ type: "current-session" }',
  ]) {
    expect(violations(sourcesFor(scope))).toEqual([]);
  }
  for (const scope of [
    '{ type: "organization" }',
    '{ type: "organization", organizationId: null }',
    '{ type: "organization", organizationId: "" }',
    '{ type: "organization", organizationId, userId: undefined }',
    '{ type: "user" }',
    '{ type: "user", userId: 1 }',
    '{ type: "current-session", organizationId }',
  ]) {
    assertInvalidCannotBeBaselined(violations(sourcesFor(scope)));
  }
});

const importedAuthReaderSources = ({
  owner = "export const",
  metadata = '{ resources: [RESOURCE_TYPE.ENTITY], scope: { type: "current-session" } }',
  ownerAfter = "",
  consumerBefore = "",
  consumer = "useQuery(roleOptions); useQuery({ ...activeMemberOptions, enabled: false });",
}: {
  owner?: string;
  metadata?: string;
  ownerAfter?: string;
  consumerBefore?: string;
  consumer?: string;
} = {}) => [
  ...validSources.slice(0, 3),
  {
    file: "apps/web/src/lib/auth-queries.ts",
    text: `
import { queryOptions } from "@tanstack/react-query";
import { RESOURCE_TYPE } from "@stll/api-contract";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";
${owner} roleOptions = resourceQueryOptions(queryOptions({
  queryKey: ["role"], queryFn: async () => "member",
}), ${metadata});
export const activeMemberOptions = resourceQueryOptions(queryOptions({
  queryKey: ["active-organization-member"], queryFn: async () => ({ billingAccess: true }),
}), { resources: [RESOURCE_TYPE.ENTITY], scope: { type: "current-session" } });
${ownerAfter}
`,
  },
  {
    file: "apps/web/src/features.ts",
    text: `
import { useQuery } from "@tanstack/react-query";
import { roleOptions, activeMemberOptions } from "@/lib/auth-queries";
${consumerBefore}
export const read = () => { ${consumer} };
`,
  },
];

test("primitive readers use actual immutable imported authentication options", () => {
  expect(violations(importedAuthReaderSources())).toEqual([]);
  expect(
    violations(
      importedAuthReaderSources({
        consumer:
          "const options = roleOptions; useQuery({ ...options, enabled: false });",
      }),
    ),
  ).toEqual([]);
});

test("imported option ownership rejects mutation, shadowing and effective overrides", () => {
  for (const options of [
    { owner: "export let" },
    { ownerAfter: "roleOptions.queryFn = async () => 'changed';" },
    {
      ownerAfter:
        "const alias = roleOptions; Object.assign(alias, { meta: {} });",
    },
    { consumerBefore: "roleOptions.queryFn = async () => 'changed';" },
    { consumerBefore: "const alias = roleOptions; delete alias.meta;" },
    { consumer: "const roleOptions = {}; useQuery(roleOptions);" },
    { consumer: "((roleOptions) => useQuery(roleOptions))({});" },
    {
      consumer: "useQuery({ ...roleOptions, queryFn: async () => 'changed' });",
    },
    { consumer: "useQuery({ ...roleOptions, meta: {} });" },
    { metadata: '{ resources: [], scope: { type: "current-session" } }' },
    {
      metadata:
        '{ resources: [RESOURCE_TYPE.ENTITY], scope: { type: "organization" } }',
    },
  ]) {
    expect({
      options,
      covered: violations(importedAuthReaderSources(options)).length === 0,
    }).toEqual({ options, covered: false });
  }
});

test("a separate importer cannot mutate options credited to another reader", () => {
  const sources = [
    ...importedAuthReaderSources(),
    {
      file: "apps/web/src/other.ts",
      text: `import { roleOptions as options } from "@/lib/auth-queries";
        const alias = options; Object.assign(alias, { queryFn: async () => "changed" });`,
    },
  ];
  expect(violations(sources).length).toBeGreaterThan(0);
});

test("cyclic exported option constants cannot earn reader ownership", () => {
  const sources = importedAuthReaderSources().map((source) =>
    source.file === "apps/web/src/lib/auth-queries.ts"
      ? {
          ...source,
          text: "export const roleOptions = activeMemberOptions; export const activeMemberOptions = roleOptions;",
        }
      : source,
  );
  expect(violations(sources).length).toBeGreaterThan(0);
});

test("reader identity domains do not extend mutation scope declarations", () => {
  for (const scope of [
    '{ type: "user", userId }',
    '{ type: "current-session" }',
    '{ type: "organization", organizationId }',
  ]) {
    const sources = validSources.map((source) => ({
      ...source,
      text:
        source.file === "apps/web/src/features.ts"
          ? source.text.replace(
              "  queryClient,\n  mutationFn:",
              () => `  queryClient,\n  scope: ${scope},\n  mutationFn:`,
            )
          : source.text,
    }));
    assertInvalidCannotBeBaselined(violations(sources));
  }
});

test("useResourceMutation validates resource contracts and explicit opt-outs natively", () => {
  const sources = [
    ...validSources.slice(0, 3),
    {
      file: "apps/web/src/features.ts",
      text: `
import { useResourceMutation } from "@/lib/workspace-realtime";
import { api } from "@/lib/api";
export const rename = () => useResourceMutation({
  resource: { mutation: "renameEntity" },
  mutationFn: () => api.entities({ workspaceId: "123" }).rename.patch({ entityId: "123" }),
});
export const draftPrompt = () => useResourceMutation({
  resource: { type: "none", reason: "Drafts a prompt without changing cached resources." },
  mutationFn: () => api.properties({ workspaceId: "123" })["suggest-prompt"].post({ name: "Col" }),
});
`,
    },
  ];
  expect(violations(sources)).toEqual([]);
});

test("useResourceMutation rejects missing, malformed, or mismatched resource declarations without baselining", () => {
  for (const body of [
    `export const missing = () => useResourceMutation({
      mutationFn: () => api.entities({ workspaceId: "123" }).rename.patch({ entityId: "123" }),
    });`,
    `export const emptyReason = () => useResourceMutation({
      resource: { type: "none", reason: "   " },
      mutationFn: () => api.properties({ workspaceId: "123" })["suggest-prompt"].post({ name: "Col" }),
    });`,
    `export const noneOnRegistered = () => useResourceMutation({
      resource: { type: "none", reason: "Should not bypass registered contract." },
      mutationFn: () => api.entities({ workspaceId: "123" }).rename.patch({ entityId: "123" }),
    });`,
    `export const unknownContract = () => useResourceMutation({
      resource: { mutation: "doesNotExist" },
      mutationFn: () => api.entities({ workspaceId: "123" }).rename.patch({ entityId: "123" }),
    });`,
    `export const mismatchedRoute = () => useResourceMutation({
      resource: { mutation: "renameEntity" },
      mutationFn: () => api.properties({ workspaceId: "123" })["suggest-prompt"].post({ name: "Col" }),
    });`,
    `export const nestedHelper = () => useResourceMutation({
      resource: { mutation: "renameEntity" },
      mutationFn: resourceMutation({
        mutation: "renameEntity",
        queryClient,
        mutationFn: () => api.entities({ workspaceId: "123" }).rename.patch({ entityId: "123" }),
      }),
    });`,
  ]) {
    const sources = [
      ...validSources.slice(0, 3),
      {
        file: "apps/web/src/features.ts",
        text: `
import { resourceMutation, useResourceMutation } from "@/lib/workspace-realtime";
import { api } from "@/lib/api";
const queryClient = {};
${body}
`,
      },
    ];
    assertInvalidCannotBeBaselined(violations(sources));
  }
});

test("useResourceQuery validates resourceReads metadata and independent declarations natively", () => {
  const sources = [
    ...validSources.slice(0, 3),
    {
      file: "apps/web/src/features.ts",
      text: `
import { RESOURCE_TYPE } from "@stll/api-contract";
import { useResourceQuery } from "@/lib/workspace-realtime";
import { api } from "@/lib/api";
export const useEntities = (workspaceId: string) => useResourceQuery({
  queryKey: ["entities", workspaceId],
  queryFn: () => api.entities({ workspaceId }).get(),
  resourceReads: {
    resources: [RESOURCE_TYPE.ENTITY],
    scope: { type: "workspace", workspaceId },
    keptCurrentBy: ["renameEntity"],
  },
});
export const usePreview = () => useResourceQuery({
  queryKey: ["preview"],
  queryFn: () => Promise.resolve("ok"),
  resourceReads: { type: "independent" },
});
export const useWrappedEntities = (workspaceId: string) => useEntities(workspaceId);
`,
    },
  ];
  expect(violations(sources)).toEqual([]);
});

test("useResourceQuery rejects missing, malformed, unknown-contract, or nested resourceQueryOptions declarations without baselining", () => {
  for (const body of [
    `export const missing = (workspaceId: string) => useResourceQuery({
      queryKey: ["entities", workspaceId],
      queryFn: () => api.entities({ workspaceId }).get(),
    });`,
    `export const emptyResources = (workspaceId: string) => useResourceQuery({
      queryKey: ["entities", workspaceId],
      queryFn: () => api.entities({ workspaceId }).get(),
      resourceReads: { resources: [], scope: { type: "workspace", workspaceId } },
    });`,
    `export const unknownKeptCurrent = (workspaceId: string) => useResourceQuery({
      queryKey: ["entities", workspaceId],
      queryFn: () => api.entities({ workspaceId }).get(),
      resourceReads: {
        resources: [RESOURCE_TYPE.ENTITY],
        scope: { type: "workspace", workspaceId },
        keptCurrentBy: ["unknownContract"],
      },
    });`,
    `export const nestedHelper = (workspaceId: string) => useResourceQuery({
      ...resourceQueryOptions(
        {
          queryKey: ["entities", workspaceId],
          queryFn: () => api.entities({ workspaceId }).get(),
        },
        { resources: [RESOURCE_TYPE.ENTITY], scope: { type: "workspace", workspaceId } },
      ),
      resourceReads: { resources: [RESOURCE_TYPE.ENTITY], scope: { type: "workspace", workspaceId } },
    });`,
    `export const dynamicReads = (workspaceId: string, reads: unknown) => useResourceQuery({
      queryKey: ["entities", workspaceId],
      queryFn: () => api.entities({ workspaceId }).get(),
      resourceReads: reads,
    });`,
  ]) {
    const sources = [
      ...validSources.slice(0, 3),
      {
        file: "apps/web/src/features.ts",
        text: `
import { RESOURCE_TYPE } from "@stll/api-contract";
import { resourceQueryOptions, useResourceQuery } from "@/lib/workspace-realtime";
import { api } from "@/lib/api";
${body}
`,
      },
    ];
    assertInvalidCannotBeBaselined(violations(sources));
  }
});

test("useResourceQuery rejects mutated resourceReads aliases while accepting untouched aliases", () => {
  const validAliasSources = [
    ...validSources.slice(0, 3),
    {
      file: "apps/web/src/features.ts",
      text: `
import { RESOURCE_TYPE } from "@stll/api-contract";
import { useResourceQuery } from "@/lib/workspace-realtime";
import { api } from "@/lib/api";
export const useEntities = (workspaceId: string) => {
  const reads = {
    resources: [RESOURCE_TYPE.ENTITY],
    scope: { type: "workspace", workspaceId },
  };
  return useResourceQuery({
    queryKey: ["entities", workspaceId],
    queryFn: () => api.entities({ workspaceId }).get(),
    resourceReads: reads,
  });
};
`,
    },
  ];
  expect(violations(validAliasSources)).toEqual([]);

  const mutatedAliasSources = [
    ...validSources.slice(0, 3),
    {
      file: "apps/web/src/features.ts",
      text: `
import { RESOURCE_TYPE } from "@stll/api-contract";
import { useResourceQuery } from "@/lib/workspace-realtime";
import { api } from "@/lib/api";
export const useEntities = (workspaceId: string) => {
  const reads = {
    resources: [RESOURCE_TYPE.ENTITY],
    scope: { type: "workspace", workspaceId },
  };
  reads.scope = { type: "workspace", workspaceId: "other" };
  return useResourceQuery({
    queryKey: ["entities", workspaceId],
    queryFn: () => api.entities({ workspaceId }).get(),
    resourceReads: reads,
  });
};
`,
    },
  ];
  assertInvalidCannotBeBaselined(violations(mutatedAliasSources));
});

test("invalid useResourceQuery callers are never suppressed by internal useQuery wrapper coverage", () => {
  const realtimeWithRealHook = {
    file: "apps/web/src/lib/workspace-realtime.ts",
    text: `
import { useQuery } from "@tanstack/react-query";
import { RESOURCE_TYPE } from "@stll/api-contract";
export const resourceMutation = (options: { mutationFn: () => unknown }) => options.mutationFn;
export const resourceQueryOptions = (options: unknown, _reads: unknown) => options;
export const useResourceQuery = ({ resourceReads, ...options }: { queryKey: unknown; queryFn?: () => unknown; resourceReads: unknown }) =>
  useQuery(resourceQueryOptions(options, resourceReads));
export const RESOURCE_MUTATION_CONTRACTS = {
  renameEntity: {
    resources: [RESOURCE_TYPE.ENTITY],
  },
};
`,
  };
  const writesModule = {
    file: "apps/web/src/lib/workspaces/realtime-mutation-writes.ts",
    text: `
export const RESOURCE_MUTATION_WRITES = {
  renameEntity: [{ type: "handler-route", method: "PATCH", route: "/entities/:workspaceId/rename" }],
};
`,
  };
  const sources = [
    ...validSources.slice(0, 1),
    realtimeWithRealHook,
    writesModule,
    {
      file: "apps/web/src/features.ts",
      text: `
import { useResourceQuery } from "@/lib/workspace-realtime";
import { api } from "@/lib/api";
export const broken = (workspaceId: string) => useResourceQuery({
  queryKey: ["entities", workspaceId],
  queryFn: () => api.entities({ workspaceId }).get(),
  resourceReads: { type: "none" },
});
`,
    },
  ];
  assertInvalidCannotBeBaselined(violations(sources));
});

test.each([
  ["time-policy", 1],
  ["organization-instructions", 1],
  ["matter-numbering", 2],
  ["time-zone", 1],
] as const)(
  "%s saves declare every organization settings write",
  (card, count) => {
    const root = "apps/web/src/routes/_protected.settings/organization";
    const file = `${root}/-components/organization/${card}-card.tsx`;
    const sources = [
      file,
      `${root}/-hooks/use-settings-mutation.ts`,
      "apps/web/src/lib/idempotency/use-idempotent-mutation.ts",
      "apps/web/src/lib/workspace-realtime.ts",
      "apps/web/src/lib/workspaces/realtime-mutation-writes.ts",
      "packages/api-contract/src/resource-ref.ts",
    ].map((path) => ({
      file: path,
      text: readFileSync(new URL(`../${path}`, import.meta.url), "utf-8"),
    }));
    const census = inspectMutationQuerySources(sources);
    const saves = census.mutations.filter(
      (entry) =>
        entry.file === file && entry.id.includes(":useSettingsMutation"),
    );
    expect(saves).toHaveLength(count);
    const findings = inspectMutationQueryInvalidation(census, sources);
    expect(
      findings.filter(({ id }) =>
        saves.some((save) => id === `${save.id}:mutation`),
      ),
    ).toEqual([]);
  },
);

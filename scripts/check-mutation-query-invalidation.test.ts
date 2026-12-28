import { panic } from "better-result";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import {
  checkBaseline,
  checkMigratedMutationTargets,
  inspectMutationQueryInvalidation,
  rolledOutFindings,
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
      census.declaredMutations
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
      .declaredMutations.flatMap(({ writes }) =>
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
      census.declaredMutations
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
    expect(
      census.declaredMutations.flatMap(({ unresolved }) => unresolved),
    ).toEqual([]);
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
        .declaredMutations.flatMap(({ unresolved }) => unresolved)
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
        .declaredMutations.flatMap(({ writes }) => writes)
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
    { text: '{ type: "no-live-refresh" }', valid: true },
    { text: '{ type: "no-live-refresh", resources: [] }', valid: false },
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
  expect(violations(wrongFixture).map(({ id }) => id)).toEqual([
    "apps/web/src/features.ts:plainWrapperRead:usePlainQuery:reader",
  ]);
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
  expect(forwardingFindings).toEqual([]);
});

const FEATURES = "apps/web/src/features.ts";
const HELPERS = "apps/web/src/helpers.ts";
const TAGGED_READ = `resourceQueryOptions(
  { queryKey: ["tagged"], queryFn: async () => [] },
  { resources: [RESOURCE_TYPE.ENTITY], scope: { type: "organization", organizationId } },
)`;
const PLAIN_READ = `({ queryKey: ["plain"], queryFn: async () => [] })`;

/** The entries found in a module of helpers and in the module that uses it. */
const helperFindings = (helpers: string, features: string) => {
  const imports = `
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { RESOURCE_TYPE } from "@stll/api-contract";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";
`;
  return violations([
    ...validSources.slice(0, 3),
    { file: HELPERS, text: `${imports}${helpers}` },
    { file: FEATURES, text: `${imports}${features}` },
  ]).map(({ id }) => id);
};

const FORWARDING_READ = `${HELPERS}:useForwarded:useQuery:reader`;

test.each([
  {
    name: "returns the options",
    fresh: `(options) => options`,
    findings: [],
  },
  {
    name: "returns the options with an allowed override",
    fresh: `(options) => {
  if (options.staleTime === 0) {
    return options;
  }
  return { ...options, staleTime: 1 };
}`,
    findings: [],
  },
  {
    name: "drops the declaration",
    fresh: `(options) => ({ queryKey: options.queryKey, queryFn: options.queryFn })`,
    findings: [FORWARDING_READ],
  },
  {
    name: "drops the declaration on one way out",
    fresh: `(options) => {
  if (options.staleTime === 0) {
    return { queryKey: options.queryKey, queryFn: options.queryFn };
  }
  return options;
}`,
    findings: [FORWARDING_READ],
  },
  {
    name: "replaces the declaration",
    fresh: `(options) => ({ ...options, meta: {} })`,
    findings: [FORWARDING_READ],
  },
  {
    name: "can end without a return",
    fresh: `(options) => {
  if (options.staleTime === 0) {
    return options;
  }
}`,
    findings: [FORWARDING_READ],
  },
])(
  "a read through a helper that $name reports $findings",
  ({ fresh, findings }) => {
    expect(
      helperFindings(
        `
const fresh = ${fresh};
export const useForwarded = (options: unknown) => useQuery(fresh(options));
`,
        `
import { useForwarded } from "@/helpers";
export const read = () => useForwarded(${TAGGED_READ});
`,
      ),
    ).toEqual(
      findings.length === 0
        ? []
        : [`${FEATURES}:read:useForwarded:reader`, ...findings],
    );
  },
);

test.each([
  {
    name: "called with declared options",
    use: `export const read = () => useForwarded(${TAGGED_READ});`,
    findings: [],
  },
  {
    name: "called with plain options",
    use: `export const read = () => useForwarded(${PLAIN_READ});`,
    findings: [`${FEATURES}:read:useForwarded:reader`],
  },
  {
    name: "kept in an object",
    use: `export const readers = { useForwarded };`,
    findings: [FORWARDING_READ],
  },
  {
    name: "passed on as a value",
    use: `export const read = (run) => run(useForwarded);`,
    findings: [FORWARDING_READ],
  },
  {
    name: "exported again",
    use: `export { useForwarded as useOther } from "@/helpers";`,
    findings: [FORWARDING_READ],
  },
  {
    name: "reached through its module",
    use: `import * as helpers from "@/helpers";
export const read = () => helpers.useForwarded(${PLAIN_READ});`,
    findings: [FORWARDING_READ],
  },
  { name: "used nowhere", use: "", findings: [FORWARDING_READ] },
])("a forwarding helper $name reports $findings", ({ use, findings }) => {
  const found = helperFindings(
    `export const useForwarded = (options: unknown) => useQuery(options);`,
    `
import { useForwarded } from "@/helpers";
${use}
`,
  );
  for (const finding of findings) {
    expect(found).toContain(finding);
  }
  expect(found.length > 0).toBe(findings.length > 0);
});

test.each([
  {
    name: "falls back to options of its own",
    parameters: `options: unknown = ${PLAIN_READ}`,
    body: "useQuery(options)",
  },
  {
    name: "collects its arguments",
    parameters: "...options: unknown[]",
    body: "useQuery(options)",
  },
])("a forwarding helper that $name is not followed", ({ parameters, body }) => {
  expect(
    helperFindings(
      `export const useForwarded = (${parameters}) => ${body};`,
      `
import { useForwarded } from "@/helpers";
export const read = () => useForwarded(${TAGGED_READ});
`,
    ),
  ).toContain(FORWARDING_READ);
});

test("a forwarding helper another module loads with import() is not followed", () => {
  expect(
    helperFindings(
      `
export const useForwarded = (options: unknown) => useQuery(options);
export const read = () => useForwarded(${TAGGED_READ});
`,
      `
export const read = async () => {
  const { useForwarded } = await import("@/helpers");
  return useForwarded(${PLAIN_READ});
};
`,
    ),
  ).toContain(FORWARDING_READ);
});

const DECLARED_BARE = `resourceQueryOptions({}, { type: "independent" })`;

test.each([
  {
    name: "a key and function before a declaration without them",
    options: `{ queryKey: ["plain"], queryFn: async () => 1, ...${DECLARED_BARE} }`,
    isDeclared: false,
  },
  {
    name: "a computed name before the declaration",
    options: `{ ["query" + "Fn"]: async () => 1, ...${DECLARED_BARE} }`,
    isDeclared: false,
  },
  {
    name: "plain options spread before the declaration",
    options: `{ ...${PLAIN_READ}, ...${DECLARED_BARE} }`,
    isDeclared: false,
  },
  {
    name: "an unknown spread before the declaration",
    options: `{ ...unknownOptions, ...${DECLARED_BARE} }`,
    isDeclared: false,
  },
  {
    name: "allowed settings on both sides of the declaration",
    options: `{ initialDataUpdatedAt: 1, ...${TAGGED_READ}, enabled: false }`,
    isDeclared: true,
  },
])("a read with $name is declared: $isDeclared", ({ options, isDeclared }) => {
  expect(
    helperFindings("", `export const read = () => useQuery(${options});`),
  ).toEqual(isDeclared ? [] : [`${FEATURES}:read:useQuery:reader`]);
});

const LIST_READERS = [
  {
    callee: "useQueries",
    call: (list: string) => `useQueries({ queries: ${list} })`,
  },
  {
    callee: "useSuspenseQueries",
    call: (list: string) => `useSuspenseQueries({ queries: ${list} })`,
  },
  {
    callee: "QueriesObserver",
    call: (list: string) => `new QueriesObserver(client, ${list})`,
  },
];
const LISTS = [
  { name: "declared", list: `[${TAGGED_READ}]`, isDeclared: true },
  { name: "empty", list: "[]", isDeclared: true },
  {
    name: "partly plain",
    list: `[${TAGGED_READ}, ${PLAIN_READ}]`,
    isDeclared: false,
  },
  {
    name: "mapped to declared",
    list: `ids.map((id) => ({ ...${TAGGED_READ}, enabled: id !== null }))`,
    isDeclared: true,
  },
  {
    name: "mapped to plain",
    list: `ids.map(() => (${PLAIN_READ}))`,
    isDeclared: false,
  },
  {
    name: "mapped to plain on one way out",
    list: `ids.map((id) => { if (id) { return ${PLAIN_READ}; } return ${TAGGED_READ}; })`,
    isDeclared: false,
  },
  {
    name: "flat-mapped to declared",
    list: `ids.flatMap((id) => (id ? [${TAGGED_READ}] : []))`,
    isDeclared: true,
  },
  {
    name: "spread with plain",
    list: `[${TAGGED_READ}, ...(on ? [${PLAIN_READ}] : [])]`,
    isDeclared: false,
  },
  {
    name: "built elsewhere",
    list: `ids.map(optionsOf)`,
    isDeclared: false,
  },
];

test.each(
  LIST_READERS.flatMap((reader) =>
    LISTS.map((list) => ({ ...reader, ...list })),
  ),
)("$callee of a $name list is declared: $isDeclared", (args) => {
  const { callee, call, list, isDeclared } = args;
  expect(
    helperFindings("", `export const read = () => ${call(list)};`),
  ).toEqual(isDeclared ? [] : [`${FEATURES}:read:${callee}:reader`]);
});

test.each([
  { name: "only read", change: "", isDeclared: true },
  {
    name: "added to",
    change: `queries.push(${PLAIN_READ});`,
    isDeclared: false,
  },
  { name: "handed on", change: "fill(queries);", isDeclared: false },
])("a constant list that is $name is followed: $isDeclared", (args) => {
  expect(
    helperFindings(
      "",
      `
export const read = (list) => {
  const queries = [${TAGGED_READ}];
  ${args.change}
  other({ queries: list.queries });
  return useQueries({ queries });
};
`,
    ),
  ).toEqual(args.isDeclared ? [] : [`${FEATURES}:read:useQueries:reader`]);
});

test.each(["QueryObserver", "InfiniteQueryObserver"])(
  "a %s declares what it observes",
  (observer) => {
    const finding = `${FEATURES}:read:${observer}:reader`;
    const read = (options: string) =>
      helperFindings(
        "",
        `export const read = () => new ${observer}(client, ${options}).subscribe(noop);`,
      );
    expect(read(TAGGED_READ)).toEqual([]);
    expect(read(PLAIN_READ)).toEqual([finding]);
    expect(
      helperFindings(
        "",
        `
import { ${observer} as Observer } from "@tanstack/react-query";
export const read = () => new Observer(client, ${PLAIN_READ});
export const declared = () => new Observer(client, ${TAGGED_READ});
`,
      ),
    ).toEqual([`${FEATURES}:read:Observer:reader`]);
  },
);

test("an imported list reader keeps its shape under another name", () => {
  expect(
    helperFindings(
      "",
      `
import { useQueries as useLists } from "@tanstack/react-query";
export const declared = () => useLists({ queries: [${TAGGED_READ}] });
export const read = () => useLists({ queries: [${PLAIN_READ}] });
`,
    ),
  ).toEqual([`${FEATURES}:read:useLists:reader`]);
});

test.each([
  {
    name: "a list",
    use: `useQueries({ queries: [], ["que" + "ries"]: [${PLAIN_READ}] })`,
    finding: "useQueries",
  },
  {
    name: "a constant's member",
    use: "useQuery(rows.page)",
    finding: "useQuery",
  },
])("a computed name beside $name can replace it", ({ use, finding }) => {
  expect(
    helperFindings(
      "",
      `
const rows = { page: ${TAGGED_READ}, ["pa" + "ge"]: ${PLAIN_READ} } as const;
export const read = () => ${use};
`,
    ),
  ).toEqual([`${FEATURES}:read:${finding}:reader`]);
});

test("a computed name beside a scope's own can replace it", () => {
  const findings = helperFindings(
    "",
    `
export const read = () => useQuery(resourceQueryOptions(
  { queryKey: ["tagged"], queryFn: async () => [] },
  { resources: [RESOURCE_TYPE.ENTITY], scope: { type: "workspace", workspaceId, ["workspace" + "Id"]: other } },
));
`,
  );
  expect(findings).toContain(`${FEATURES}:read:useQuery:reader`);
});

test.each([
  {
    name: "new declared options",
    use: `observer.setOptions(${TAGGED_READ});`,
    method: undefined,
  },
  {
    name: "new plain options",
    use: `observer.setOptions(${PLAIN_READ});`,
    method: "observer.setOptions",
  },
  {
    name: "its own options",
    use: `const options = observer.options;
  observer.setOptions({ ...options, placeholderData: () => undefined });
  observer.setOptions(options);`,
    method: undefined,
  },
  {
    name: "its own options with another function",
    use: `observer.setOptions({ ...observer.options, queryFn: async () => 1 });`,
    method: "observer.setOptions",
  },
  {
    name: "another observer's options",
    use: `observer.setOptions(other.options);`,
    method: "observer.setOptions",
  },
  {
    name: "a plain list",
    use: `observer.setQueries([${PLAIN_READ}]);`,
    method: "observer.setQueries",
  },
  {
    name: "a declared list",
    use: `observer.setQueries([${TAGGED_READ}]);`,
    method: undefined,
  },
])("an observer given $name reports $method", ({ use, method }) => {
  for (const made of [
    `new QueryObserver(client, ${TAGGED_READ})`,
    "query.observers[0]",
    "makeObserver()",
  ]) {
    expect(
      helperFindings(
        "",
        `
export const read = (client, query, other) => {
  const observer = ${made};
  ${use}
};
`,
      ),
    ).toEqual(
      method === undefined ? [] : [`${FEATURES}:read:${method}:reader`],
    );
  }
});

test.each([
  {
    name: "another package made",
    source: `const editor = useEditor({});`,
    findings: [],
  },
  {
    name: "that can be replaced",
    source: `let editor = useEditor({});`,
    findings: [`${FEATURES}:read:editor.setOptions:reader`],
  },
])("setOptions of a value $name reports $findings", ({ source, findings }) => {
  expect(
    helperFindings(
      "",
      `
import { useEditor } from "@tiptap/react";
export const read = () => {
  ${source}
  editor.setOptions({});
};
`,
    ),
  ).toEqual([...findings]);
});

test("a list from an object's own map is not followed", () => {
  expect(
    helperFindings(
      "",
      `
const made = { map: () => [${PLAIN_READ}] };
export const read = () => useQueries({ queries: made.map(() => ${TAGGED_READ}) });
`,
    ),
  ).toEqual([`${FEATURES}:read:useQueries:reader`]);
});

test("a prefetch hook declares what it reads", () => {
  expect(
    helperFindings(
      "",
      `export const read = () => usePrefetchQuery(${PLAIN_READ});`,
    ),
  ).toEqual([`${FEATURES}:read:usePrefetchQuery:reader`]);
});

test.each([
  { name: "constant", rows: `{ page: declared } as const`, isFollowed: true },
  { name: "plain", rows: `{ page: plain } as const`, isFollowed: false },
  {
    name: "spread over",
    rows: `{ page: declared, ...other }`,
    isFollowed: false,
  },
  {
    name: "reassigned where it is written",
    rows: `{ page: declared }`,
    helpers: `rows.page = plain;`,
    isFollowed: false,
  },
  {
    name: "reassigned where it is imported",
    rows: `{ page: declared }`,
    features: `rows.page = plain;`,
    isFollowed: false,
  },
  {
    name: "replaced through Object.assign",
    rows: `{ page: declared }`,
    features: `Object.assign(rows, { page: plain });`,
    isFollowed: false,
  },
])(
  "options from a member of an object that is $name are followed: $isFollowed",
  ({ rows, helpers = "", features = "", isFollowed }) => {
    expect(
      helperFindings(
        `
const declared = () => ${TAGGED_READ};
export const plain = () => ${PLAIN_READ};
const other = { page: plain };
export const rows = ${rows};
${helpers}
`,
        `
import { plain, rows } from "@/helpers";
${features}
export const read = () => useQuery({ ...rows.page(), enabled: true });
`,
      ),
    ).toEqual(isFollowed ? [] : [`${FEATURES}:read:useQuery:reader`]);
  },
);

test.each([
  { name: "a declared read", second: TAGGED_READ, isCovered: true },
  { name: "one plain read", second: PLAIN_READ, isCovered: false },
])(
  "a hook whose returned function runs $name is covered: $isCovered",
  ({ second, isCovered }) => {
    const caller = `${FEATURES}:read:useStart:reader`;
    const found = helperFindings(
      `
export const useStart = () => {
  const queryClient = useQueryClient();
  const start = async () => {
    await queryClient.fetchQuery(${TAGGED_READ});
    await queryClient.fetchQuery(${second});
  };
  return { start };
};
`,
      `
import { useStart } from "@/helpers";
export const read = () => useStart();
`,
    );
    if (isCovered) {
      expect(found).toEqual([]);
    } else {
      expect(found).toContain(caller);
    }
  },
);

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

test("spread options and caller-selected mutation scopes fail closed", () => {
  const wrongFixture = [
    ...validSources.slice(0, 3),
    {
      file: "apps/web/src/features.ts",
      text: `
import { resourceMutation } from "@/lib/workspace-realtime";
import { useMutation } from "@tanstack/react-query";
import { api } from "@/lib/api";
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
  ).toHaveLength(2);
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
      .declaredMutations.flatMap(({ writes }) => writes)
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

const mutationFactorySources = (
  owner = `resourceMutation({ mutation: "renameEntity", queryClient, mutationFn: () => rename(input) })`,
) => [
  ...validSources.slice(0, 3),
  {
    file: "apps/web/src/lib/rename.ts",
    text: `
import { resourceMutation } from "@/lib/workspace-realtime";
import { api } from "@/lib/api";
const rename = (input) => api.entities({ workspaceId: "123" }).rename.patch(input);
export const createRename = ({ queryClient, input }) => ${owner};
`,
  },
];

test("a declaration is checked where it is written, inside a factory too", () => {
  const sources = mutationFactorySources();
  expect(
    inspectMutationQuerySources(sources).declaredMutations.flatMap(
      ({ writes }) => writes.map(({ route }) => route),
    ),
  ).toEqual(["/entities/:workspaceId/rename"]);
  expect(violations(sources)).toEqual([]);
  for (const owner of [
    `resourceMutation({ mutation: "missingContract", queryClient, mutationFn: () => rename(input) })`,
    `resourceMutation({ mutation: "renameEntity", queryClient, scope: () => ({ type: "organization" }), mutationFn: () => rename(input) })`,
    `resourceMutation({ mutation: "renameEntity", queryClient, mutationFn: () => api.entities({ workspaceId: "123" }).delete.delete(input) })`,
    `resourceMutation({ mutation: "renameEntity", queryClient, mutationFn: async () => { await rename(input); await api.entities({ workspaceId: "123" }).delete.delete(input); } })`,
    `resourceMutation({ mutation: "renameEntity", queryClient, mutationFn: unknownWrite })`,
    `resourceMutation({ mutation: "renameEntity", queryClient, mutationFn: input })`,
  ]) {
    assertInvalidCannotBeBaselined(violations(mutationFactorySources(owner)));
  }
});

test("the post-sign-in timezone write is declared by its user owner", () => {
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
  expect(inspectMutationQueryInvalidation(census, sources)).toEqual([]);
  expect(census.declaredMutations).toMatchObject([
    {
      file: "apps/web/src/lib/account/update-user.ts",
      writes: [{ route: "/update-user" }],
      unresolved: [],
    },
  ]);
});

test("the task status action declares its write", () => {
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
  ];
  const census = inspectMutationQuerySources(sources);
  expect(
    census.declaredMutations.flatMap(({ writes }) =>
      writes.map(({ route }) => route),
    ),
  ).toEqual(["/tasks/:workspaceId"]);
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

test("every save with an onMutate says which reads it shows ahead", () => {
  const save = (options: string, file = "apps/web/src/save.ts") => [
    ...validSources,
    {
      file,
      text: `
import { useMutation } from "@tanstack/react-query";
const store = (next) => { client.setQueryData(["title"], next); };
const showPick = (next) => { store(next); };
export const useSave = () => useMutation(${options});`,
    },
  ];
  const write = 'onMutate: () => { client.setQueryData(["title"], "New"); }';
  for (const { options, valid } of [
    { options: "{ mutationFn }", valid: true },
    {
      options: `{ mutationFn, meta: { showsAhead: [{ queryKey: ["title"] }] }, ${write} }`,
      valid: true,
    },
    {
      options:
        "{ mutationFn, meta: { showsAhead: [] }, onMutate: () => setPending(true) }",
      valid: true,
    },
    { options: `{ mutationFn, ${write} }`, valid: false },
    { options: "{ mutationFn, onMutate: prepare }", valid: false },
    { options: "{ mutationFn, onMutate }", valid: false },
    { options: "{ mutationFn, async onMutate() {} }", valid: false },
    { options: "{ mutationFn, meta: {}, onMutate: prepare }", valid: false },
    { options: "{ mutationFn, meta, onMutate: prepare }", valid: false },
    {
      options: `{ mutationFn, meta: { showsAhead: [] }, ${write} }`,
      valid: false,
    },
    {
      options:
        "{ mutationFn, meta: { showsAhead: [] }, onMutate() { client.setQueriesData(filters, next); } }",
      valid: false,
    },
    // The list has to be there to be read.
    {
      options:
        "{ mutationFn, meta: { showsAhead: undefined }, onMutate: prepare }",
      valid: false,
    },
    {
      options:
        "{ mutationFn, meta: { showsAhead: open ? [title] : [] }, onMutate: prepare }",
      valid: false,
    },
    {
      options:
        "{ mutationFn, meta: { showsAhead: titles }, onMutate: prepare }",
      valid: false,
    },
    // Behind a function of the module, called or handed over.
    {
      options:
        "{ mutationFn, meta: { showsAhead: [] }, onMutate: (next) => { showPick(next); } }",
      valid: false,
    },
    {
      options: "{ mutationFn, meta: { showsAhead: [] }, onMutate: showPick }",
      valid: false,
    },
  ]) {
    const findings = violations(save(options)).filter(({ id }) =>
      id.endsWith(":shows-ahead"),
    );
    expect({ options, findings: findings.length }).toEqual({
      options,
      findings: valid ? 0 : 1,
    });
    if (!valid) {
      assertInvalidCannotBeBaselined(findings);
    }
  }
  // The shared hook hands on what its caller declared.
  expect(
    violations(
      save(
        "{ ...options, onMutate }",
        "apps/web/src/lib/idempotency/use-idempotent-mutation.ts",
      ),
    ).filter(({ id }) => id.endsWith(":shows-ahead")),
  ).toEqual([]);
});

test("a save counts while its rollout is dated only where it was changed", () => {
  const sources = [
    ...validSources,
    {
      file: "apps/web/src/save.ts",
      text: `import { useMutation } from "@tanstack/react-query";
export const useSave = () => useMutation({
  mutationFn,
  meta: { showsAhead: [] },
  onMutate: () => {
    client.setQueryData(["title"], "New");
  },
});`,
    },
  ];
  const findings = violations(sources);
  expect(findings).toHaveLength(1);
  const whenChanged = (changed: number) =>
    rolledOutFindings({
      findings,
      enforces: ({ file, line }) =>
        file === "apps/web/src/save.ts" && line === changed,
    }).length;
  expect([1, 2, 3, 4, 5, 6, 7, 8].map(whenChanged)).toEqual([
    0, 0, 0, 1, 1, 1, 1, 0,
  ]);
  const always = findings.map(({ rollout: _rollout, ...finding }) => finding);
  expect(
    rolledOutFindings({ findings: always, enforces: () => false }),
  ).toHaveLength(1);
});

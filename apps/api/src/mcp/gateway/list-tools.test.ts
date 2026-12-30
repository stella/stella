import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { createTestState } from "@stll/test-state";

import type { CachedMcpToolDefinition } from "@/api/db/schema";
import { env } from "@/api/env";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { toSafeId } from "@/api/lib/branded-types";
import type { BusinessRegistrySlug } from "@/api/lib/business-registries/dispatch";
import { readPresent } from "@/api/lib/errors/read-outcome";
import {
  createFeatureAccessSnapshot,
  decideFeatureAccess,
} from "@/api/lib/feature-access/policy";
import { FEATURE_REGISTRY } from "@/api/lib/feature-access/registry";
import type { LoadedMcpConnection } from "@/api/lib/mcp-upstream/connections";
import { isSkillToolName } from "@/api/lib/mcp-upstream/namespace";
import type { McpCredentialType } from "@/api/mcp/auth";
import { MCP_ALL_RESOURCE_SCOPES, MCP_MODES } from "@/api/mcp/constants";
import type { ExternalGatewayDependencies } from "@/api/mcp/gateway/external-tools";
import {
  getGatewayMcpToolDefinition,
  listGatewayMcpToolDefinitions,
  toMcpTools,
} from "@/api/mcp/gateway/list-tools";
import { plannedRunDocument } from "@/api/mcp/run-document-calls";
import {
  DEFAULT_MCP_TOOL_DEFINITIONS,
  DOCUMENTS_MCP_TOOL_DEFINITIONS,
  getServedMcpToolDefinition,
} from "@/api/mcp/static-tool-definitions";
import type { McpToolDefinition } from "@/api/mcp/tool-types";
import {
  getMcpToolDefinition,
  getMcpToolRequiredScopesHint,
  handleMcpToolCall,
} from "@/api/mcp/tools";
import { hasMcpToolAuthority } from "@/api/mcp/write-tool-authority";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";
import { uncheckedMcpToolName } from "@/api/tests/helpers/mcp-tool-args";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { transactionDouble } from "@/api/tests/helpers/test-transaction";
import { enrolledTimeBillingSnapshot } from "@/api/tests/helpers/time-billing-enrolment";

const state = createTestState({ file: import.meta.path, config: env });

/** A member every registered feature is on for. */
const everyFeatureSnapshot = createFeatureAccessSnapshot({
  organizationId: "org_test",
  userId: "user_test",
  decisions: new Map(
    Object.keys(FEATURE_REGISTRY).map((featureId) => [
      featureId,
      decideFeatureAccess({
        registry: FEATURE_REGISTRY,
        featureId,
        organizationId: "org_test",
        userId: "user_test",
        membership: true,
        deploymentEnabled: true,
        user: { email: "member@example.test", emailVerified: true },
        grants: {
          [featureId]: [{ type: "organization", organizationId: "org_test" }],
        },
      }),
    ]),
  ),
});

// Only the registry loader and `memberRole` drive static visibility here.
// `scopes: ["stella:read"]` grants the read-scoped lookup tool while
// withholding stella:external_mcps / stella:skills, so the dynamic gateway
// loaders never run and no DB is touched.
const contextWith = (
  enabledRegistrySlugs: readonly BusinessRegistrySlug[] | undefined,
  memberRole: AuthorizedMcpRequestContext["memberRole"] = "owner",
): AuthorizedMcpRequestContext =>
  asTestRaw<AuthorizedMcpRequestContext>({
    ...(enabledRegistrySlugs === undefined
      ? {}
      : {
          loadEnabledRegistrySlugs: async () =>
            await Promise.resolve(readPresent(enabledRegistrySlugs)),
        }),
    grantedScopes: [],
    memberRole,
    // Billing tools are gated by enrolment; this caller is enrolled so role
    // visibility is what the tests observe.
    organizationId: "org_test",
    userId: "user_test",
    featureAccessSnapshot: enrolledTimeBillingSnapshot({
      organizationId: "org_test",
      userId: "user_test",
    }),
  });

// Snapshot the advertised registry enum into a fresh array. The unresolved and
// anonymized paths return the shared static definition by reference (correct:
// they must not narrow), so callers must never hand that object to a mutating
// matcher — copy the enum out and assert on the copy.
const registryEnumOf = (
  definitions: readonly McpToolDefinition[],
): string[] => {
  const registry = definitions.find(
    (definition) => definition.name === "lookup_business_registry",
  )?.inputSchema.properties?.["registry"];
  if (
    registry !== undefined &&
    registry !== null &&
    typeof registry === "object" &&
    "enum" in registry &&
    Array.isArray(registry.enum)
  ) {
    const values: string[] = registry.enum;
    return [...values];
  }
  return [];
};

const hasLookupTool = (definitions: readonly McpToolDefinition[]): boolean =>
  definitions.some(
    (definition) => definition.name === "lookup_business_registry",
  );

const tenantlessSkillContext = (): AuthorizedMcpRequestContext => {
  const builder = {
    from: () => builder,
    where: () => builder,
    orderBy: () => builder,
    limit: async () => [],
  };
  const safeDb: AuthorizedMcpRequestContext["safeDb"] = async (run) =>
    Result.ok(await run(transactionDouble({ select: () => builder })));
  return asTestRaw<AuthorizedMcpRequestContext>({
    grantedScopes: ["stella:skills", "stella:knowledge_write"],
    memberRole: "owner",
    organizationId: toSafeId<"organization">("org_no_skills"),
    recordAuditEvent: asTestRaw<AuditRecorder>(async () => undefined),
    safeDb,
    userId: toSafeId<"user">("user_no_skills"),
  });
};

const definitionWithSchema = (
  inputSchema: McpToolDefinition["inputSchema"],
): McpToolDefinition => ({
  access: "read",
  permissions: { type: "open-read", reason: "reads only fixture data" },
  readClass: "tenant",
  annotations: {
    title: "Test tool",
    destructiveHint: false,
    openWorldHint: false,
    readOnlyHint: true,
  },
  annotationReasons: {
    readOnlyHint: "Reads fixture data without modifying it.",
    destructiveHint: "The fixture changes no existing data.",
    openWorldHint: "The fixture reads local data only.",
  },
  anonymized: { exposure: "passthrough" },
  consumesServices: true,
  description: "Test schema conversion",
  inputSchema,
  name: "test_schema_conversion",
  scope: "stella:read",
});

const externalToolName = "mcp__registry__lookup";
const externalCachedTool = {
  exposedName: externalToolName,
  inputSchema: { type: "object", properties: {} },
  rawName: "lookup",
  readOnlyHint: true,
} satisfies CachedMcpToolDefinition;
const externalConnection = {
  responseDisposition: "normal",
  writePolicy: "ask_before_writing",
  allowedTools: null,
  connectorId: toSafeId<"mcpConnector">("connector_1"),
  description: "Registry connector",
  displayName: "Registry",
  slug: "registry",
  type: "none",
  url: "https://mcp.example.test",
  account: "1",
  accountRevision: 1,
  userConnectionId: toSafeId<"mcpUserConnection">("connection_1"),
} satisfies LoadedMcpConnection;
const externalGatewayDependencies = {
  consumeMcpGatewayRateLimit: async () => true,
  loadActiveMcpConnectionsForUser: async () => ({
    status: "loaded",
    connections: [externalConnection],
  }),
  proxyMcpToolCall: async () => ({ content: [] }),
  refreshCachedMcpToolsForConnection: async () => undefined,
} satisfies ExternalGatewayDependencies;

const contextWithExternalServer = (
  grantedScopes: readonly string[],
): AuthorizedMcpRequestContext => {
  const builder = {
    from: () => builder,
    innerJoin: () => builder,
    where: () => builder,
    orderBy: () => builder,
    limit: async () => [
      {
        allowedTools: null,
        cachedTools: [externalCachedTool],
        connectorId: externalConnection.connectorId,
        displayName: externalConnection.displayName,
        slug: externalConnection.slug,
        userConnectionId: externalConnection.userConnectionId,
      },
    ],
  };
  const safeDb: AuthorizedMcpRequestContext["safeDb"] = async (callback) =>
    Result.ok(await callback(transactionDouble({ select: () => builder })));
  return asTestRaw<AuthorizedMcpRequestContext>({
    ...contextWith(undefined),
    grantedScopes: [...grantedScopes],
    safeDb,
  });
};

describe("external gateway mode boundary", () => {
  test("a catalog filter can only narrow connector grants", async () => {
    const external = ["stella:external_mcps"];
    for (const projection of [
      { context: contextWithExternalServer([]) },
      { context: contextWithExternalServer([]), scopes: external },
      { context: contextWithExternalServer(external), scopes: [] },
    ]) {
      const definitions = await listGatewayMcpToolDefinitions({
        ...projection,
        mode: "advanced",
        externalGatewayDependencies,
      });
      expect(definitions.some(({ name }) => name === externalToolName)).toBe(
        false,
      );
    }
  });

  for (const scopes of [[], ["stella:external_mcps"]] as const) {
    const scopeLabel = scopes.length === 0 ? "without scope" : "with scope";

    test(`default mode exposes no external gateway tools ${scopeLabel}`, async () => {
      const context = contextWithExternalServer(scopes);
      const definitions = await listGatewayMcpToolDefinitions({
        context,
        mode: "default",
        scopes,
        externalGatewayDependencies,
      });
      const exact = await getGatewayMcpToolDefinition({
        context,
        mode: "default",
        toolName: externalToolName,
        externalGatewayDependencies,
      });

      expect(definitions.some(({ name }) => name === externalToolName)).toBe(
        false,
      );
      expect(exact).toBeUndefined();
    });

    test(`advanced mode applies the external gateway scope ${scopeLabel}`, async () => {
      const context = contextWithExternalServer(scopes);
      const definitions = await listGatewayMcpToolDefinitions({
        context,
        mode: "advanced",
        scopes,
        externalGatewayDependencies,
      });
      const exact = await getGatewayMcpToolDefinition({
        context: contextWithExternalServer(scopes),
        mode: "advanced",
        toolName: externalToolName,
        externalGatewayDependencies,
      });
      const expected = scopes.length > 0;

      expect(definitions.some(({ name }) => name === externalToolName)).toBe(
        expected,
      );
      expect(exact?.name === externalToolName).toBe(expected);
    });
  }
});

const skillFixtureContext = (
  sessionCredentialType: McpCredentialType | undefined,
): AuthorizedMcpRequestContext => {
  const builder = {
    from: () => builder,
    where: () => builder,
    orderBy: () => builder,
    limit: async () => [
      {
        id: toSafeId<"agentSkill">("skill_alpha"),
        scope: "private",
        userId: "user_test",
        slug: "alpha",
        name: "Alpha",
        description: "Fixture skill",
        version: "1.0.0",
        license: null,
        compatibility: null,
        metadata: {},
        body: "Fixture body",
        invocation: "auto",
        origin: "authored",
      },
    ],
  };
  const safeDb: AuthorizedMcpRequestContext["safeDb"] = async (callback) =>
    Result.ok(await callback(transactionDouble({ select: () => builder })));
  return asTestRaw<AuthorizedMcpRequestContext>({
    ...contextWith(undefined),
    userId: "user_test",
    grantedScopes: ["stella:skills", "stella:knowledge_write"],
    safeDb,
    ...(sessionCredentialType === undefined ? {} : { sessionCredentialType }),
  });
};

describe("skill gateway mode boundary", () => {
  test("skill discovery and lookup honor the session grant", async () => {
    const context = { ...skillFixtureContext(undefined), grantedScopes: [] };
    const definitions = await listGatewayMcpToolDefinitions({
      context,
      mode: "advanced",
      scopes: ["stella:skills"],
    });
    expect(definitions.some(({ name }) => name === "skill__alpha")).toBe(false);
    expect(
      await getGatewayMcpToolDefinition({
        context,
        mode: "advanced",
        toolName: "skill__alpha",
      }),
    ).toBeUndefined();
  });

  test("a direct default-surface skill call returns unknown_tool", async () => {
    const result = await handleMcpToolCall({
      args: {},
      context: contextWith(undefined),
      mode: "default",
      toolName: uncheckedMcpToolName(
        "skill__alpha",
        "a skill tool only the gateway dispatches",
      ),
    });
    expect(result.isError).toBe(true);
    const text = result.content.at(0);
    expect(text?.type).toBe("text");
    if (text?.type !== "text") {
      throw new TypeError("Expected the unknown-tool text envelope");
    }
    expect(JSON.parse(text.text)).toMatchObject({
      error: { code: "unknown_tool" },
    });
  });

  for (const mode of ["default", "advanced"] as const) {
    test(`${mode} skill discovery agrees with exact-name resolution`, async () => {
      const context = skillFixtureContext(undefined);
      const definitions = await listGatewayMcpToolDefinitions({
        context,
        mode,
        scopes: ["stella:skills"],
      });
      const exact = await getGatewayMcpToolDefinition({
        context,
        mode,
        toolName: "skill__alpha",
      });
      expect(definitions.some(({ name }) => name === "skill__alpha")).toBe(
        mode === "advanced",
      );
      expect(exact?.name === "skill__alpha").toBe(mode === "advanced");
    });
  }

  // An agent run (a coding agent on the member's computer or in the
  // sandbox) reaches stella on the default surface and gets its skills
  // there; any other credential still needs the advanced surface.
  for (const credential of [
    "agent_run",
    "oauth_client",
    "delegated_user",
    "personal_api_key",
  ] as const) {
    const served = credential === "agent_run";
    test(`default surface ${served ? "serves" : "withholds"} skill tools for a ${credential} session`, async () => {
      const context = skillFixtureContext(credential);
      const definitions = await listGatewayMcpToolDefinitions({
        context,
        mode: "default",
        scopes: ["stella:skills", "stella:knowledge_write"],
      });
      const exact = await getGatewayMcpToolDefinition({
        context,
        mode: "default",
        toolName: "skill__alpha",
      });
      const names = definitions.map(({ name }) => name);

      expect(names.includes("skill__alpha")).toBe(served);
      expect(exact?.name === "skill__alpha").toBe(served);
      // stella's own skills are tools for an agent run only.
      expect(names.includes("skill__playbook_builder")).toBe(served);
      // Skills ride on the advanced scope hint only where they are served.
      expect(
        getMcpToolRequiredScopesHint("skill__alpha", "default", {
          sessionCredentialType: credential,
        }),
      ).toEqual(served ? ["stella:skills"] : undefined);
    });
  }

  test("an agent run on the default surface without the skills scope lists none", async () => {
    const definitions = await listGatewayMcpToolDefinitions({
      context: skillFixtureContext("agent_run"),
      mode: "default",
      scopes: ["stella:read"],
    });
    expect(definitions.some(({ name }) => isSkillToolName(name))).toBe(false);
  });

  test("an agent run on the default surface still gets no connector tools", async () => {
    const context = asTestRaw<AuthorizedMcpRequestContext>({
      ...contextWithExternalServer(["stella:external_mcps", "stella:skills"]),
      sessionCredentialType: "agent_run",
    });
    const definitions = await listGatewayMcpToolDefinitions({
      context,
      mode: "default",
      scopes: ["stella:external_mcps"],
      externalGatewayDependencies,
    });
    const exact = await getGatewayMcpToolDefinition({
      context,
      mode: "default",
      toolName: externalToolName,
      externalGatewayDependencies,
    });

    expect(definitions.some(({ name }) => name === externalToolName)).toBe(
      false,
    );
    expect(exact).toBeUndefined();
    expect(
      getMcpToolRequiredScopesHint(externalToolName, "default", {
        sessionCredentialType: "agent_run",
      }),
    ).toBeUndefined();
  });
});

describe("a tool served to agent runs beyond the published surface", () => {
  const SESSIONS = [
    undefined,
    "agent_run",
    "delegated_user",
    "machine_api_key",
    "oauth_client",
    "personal_api_key",
  ] as const satisfies readonly (McpCredentialType | undefined)[];

  // Every scope but the two that load dynamic families from the database.
  const STATIC_SCOPES = MCP_ALL_RESOURCE_SCOPES.filter(
    (scope) => scope !== "stella:skills" && scope !== "stella:external_mcps",
  );

  test("listing, lookup, scope hint and call agree for every tool, surface and credential", async () => {
    state.setConfig("FEATURE_AI_MEMORY", true);
    const runOnly = new Set<string>();
    for (const mode of MCP_MODES) {
      for (const sessionCredentialType of SESSIONS) {
        const context = asTestRaw<AuthorizedMcpRequestContext>({
          ...contextWith(["ares"]),
          featureAccessSnapshot: everyFeatureSnapshot,
          grantedScopes: STATIC_SCOPES,
          runDocumentCalls: plannedRunDocument({
            workspaceId: "018f0000-0000-7000-8000-000000000001",
            entityId: "018f0000-0000-7000-8000-000000000002",
            fileFieldId: "018f0000-0000-7000-8000-000000000003",
          }),
          sessionCredentialType,
        });
        const listed = new Set(
          (
            await listGatewayMcpToolDefinitions({
              context,
              mode,
              scopes: STATIC_SCOPES,
            })
          ).map(({ name }) => name),
        );
        for (const { name } of DEFAULT_MCP_TOOL_DEFINITIONS) {
          const label = `${name} on ${mode} for ${String(sessionCredentialType)}`;
          const served = getServedMcpToolDefinition(name, {
            mode,
            session: context,
          });
          const published = getServedMcpToolDefinition(name, {
            mode,
            session: {},
          });
          expect(
            getMcpToolRequiredScopesHint(name, mode, context) !== undefined,
            label,
          ).toBe(served !== undefined);
          const offered = await getMcpToolDefinition(name, context, mode);
          // A lookup answers what a listing offers, scopes aside.
          if (listed.has(name)) {
            expect(offered, label).toBeDefined();
            expect(served, label).toBeDefined();
          }
          if (served === undefined) {
            expect(listed.has(name), label).toBe(false);
            expect(offered, label).toBeUndefined();
            const refused = await handleMcpToolCall({
              args: {},
              context,
              mode,
              toolName: uncheckedMcpToolName(
                name,
                "the call is refused before its input is read",
              ),
            });
            expect(refused.isError, label).toBe(true);
          }
          if (served !== undefined && published === undefined) {
            expect(sessionCredentialType, label).toBe("agent_run");
            expect(mode, label).toBe(served.agentRunSurface ?? "law");
            expect(listed.has(name), label).toBe(true);
            runOnly.add(name);
          }
        }
      }
    }
    expect([...runOnly].toSorted()).toEqual([
      "read_library_section",
      "remember",
      "search_library",
      "search_memory",
      "suggest_changes",
    ]);
  });
});

describe("listGatewayMcpToolDefinitions business-registry narrowing", () => {
  test("narrows the default-surface enum to the org's enabled registries", async () => {
    const definitions = await listGatewayMcpToolDefinitions({
      context: contextWith(["orsr", "rpo", "vies"]),
      mode: "default",
      scopes: ["stella:read"],
    });

    expect(registryEnumOf(definitions)).toEqual(["orsr", "rpo", "vies"]);
    expect(
      definitions.find(({ name }) => name === "lookup_business_registry")
        ?.inputSchema.properties?.["registry"],
    ).toMatchObject({
      description: expect.stringContaining(
        "Use rpo for ordinary Slovak company lookups. Select orsr only for full commercial-register history or filing metadata",
      ),
    });
  });

  test("does not describe ORSR to an organization with RPO alone", async () => {
    const definitions = await listGatewayMcpToolDefinitions({
      context: contextWith(["rpo"]),
      mode: "default",
      scopes: ["stella:read"],
    });

    expect(registryEnumOf(definitions)).toEqual(["rpo"]);
    const selection = definitions.find(
      ({ name }) => name === "lookup_business_registry",
    );
    expect(JSON.stringify(selection?.inputSchema)).not.toMatch(/orsr/iu);
  });

  test("drops the tool on the default surface when no registry is enabled", async () => {
    const definitions = await listGatewayMcpToolDefinitions({
      context: contextWith([]),
      mode: "default",
      scopes: ["stella:read"],
    });

    expect(hasLookupTool(definitions)).toBe(false);
  });

  test("keeps the full enum when the enabled set is unresolved", async () => {
    const definitions = await listGatewayMcpToolDefinitions({
      context: contextWith(undefined),
      mode: "default",
      scopes: ["stella:read"],
    });

    const registryEnum = registryEnumOf(definitions);
    expect(registryEnum).toContain("ares");
    expect(registryEnum).toContain("vies");
  });

  test("loads the reachable registries only for a projection that offers the registry tool", async () => {
    let loads = 0;
    const context = asTestRaw<AuthorizedMcpRequestContext>({
      ...contextWith(undefined),
      loadEnabledRegistrySlugs: async () => {
        loads += 1;
        return await Promise.resolve(readPresent(["orsr"]));
      },
    });

    // No scope grants the registry tool, and the anonymized projection never
    // narrows: neither reads the organization's registries.
    await listGatewayMcpToolDefinitions({
      context,
      mode: "default",
      scopes: [],
    });
    await listGatewayMcpToolDefinitions({ context, mode: "anonymized" });
    expect(loads).toBe(0);

    await listGatewayMcpToolDefinitions({
      context,
      mode: "default",
      scopes: ["stella:read"],
    });
    expect(loads).toBe(1);
  });

  test("never narrows the tenant-neutral anonymized projection", async () => {
    // The anonymized tools/list must stay tenant-neutral: even when the context
    // resolved a subset, the anonymized schema keeps the full enum so it cannot
    // leak the org's practice-jurisdiction / native-tool settings.
    const definitions = await listGatewayMcpToolDefinitions({
      context: contextWith(["orsr", "vies"]),
      mode: "anonymized",
    });

    const registryEnum = registryEnumOf(definitions);
    expect(registryEnum).toContain("ares");
    expect(registryEnum).toContain("vies");
  });
});

describe("listGatewayMcpToolDefinitions restricted surfaces", () => {
  test("keeps documents discovery static even when dynamic scopes are granted", async () => {
    const definitions = await listGatewayMcpToolDefinitions({
      context: contextWith(undefined),
      mode: "documents",
      scopes: [
        "stella:read",
        "stella:documents_write",
        "stella:matters_write",
        "stella:external_mcps",
        "stella:skills",
      ],
    });

    expect(definitions.map(({ name }) => name)).toEqual(
      DOCUMENTS_MCP_TOOL_DEFINITIONS.map(({ name }) => name),
    );
  });
});

describe("listGatewayMcpToolDefinitions skill guidance", () => {
  test("does not expose shipped skills as tools", async () => {
    const definitions = await listGatewayMcpToolDefinitions({
      context: tenantlessSkillContext(),
      mode: "default",
      scopes: ["stella:skills", "stella:knowledge_write"],
    });

    expect(definitions.some(({ name }) => name.startsWith("skill__"))).toBe(
      false,
    );
  });
});

describe("listGatewayMcpToolDefinitions compound scope discovery", () => {
  test("keeps compound tools discoverable when an additional grant is missing", async () => {
    const withoutTemplateConsent = await listGatewayMcpToolDefinitions({
      context: contextWith(undefined),
      mode: "default",
      scopes: ["stella:documents_write"],
    });
    const withoutPrimaryConsent = await listGatewayMcpToolDefinitions({
      context: contextWith(undefined),
      mode: "default",
      scopes: ["stella:templates"],
    });
    const withBothConsents = await listGatewayMcpToolDefinitions({
      context: contextWith(undefined),
      mode: "default",
      scopes: ["stella:documents_write", "stella:templates"],
    });

    expect(
      withoutTemplateConsent.some(
        (definition) => definition.name === "save_filled_template",
      ),
    ).toBe(true);
    expect(
      withoutPrimaryConsent.some(
        (definition) => definition.name === "save_filled_template",
      ),
    ).toBe(false);
    expect(
      withBothConsents.some(
        (definition) => definition.name === "save_filled_template",
      ),
    ).toBe(true);
  });
});

describe("listGatewayMcpToolDefinitions role visibility", () => {
  test("hides rate resolution from roles that cannot read billing rates", async () => {
    const ownerDefinitions = await listGatewayMcpToolDefinitions({
      context: contextWith(undefined, "owner"),
      mode: "default",
      scopes: ["stella:read"],
    });
    const memberDefinitions = await listGatewayMcpToolDefinitions({
      context: contextWith(undefined, "member"),
      mode: "default",
      scopes: ["stella:read"],
    });

    expect(ownerDefinitions.some(({ name }) => name === "resolve_rate")).toBe(
      true,
    );
    expect(memberDefinitions.some(({ name }) => name === "resolve_rate")).toBe(
      false,
    );
  });

  test("resolves a named rate tool so dispatch can return a typed grant refusal", async () => {
    const ownerDefinition = await getGatewayMcpToolDefinition({
      context: contextWith(undefined, "owner"),
      mode: "default",
      toolName: "resolve_rate",
    });
    const memberDefinition = await getGatewayMcpToolDefinition({
      context: contextWith(undefined, "member"),
      mode: "default",
      toolName: "resolve_rate",
    });

    expect(ownerDefinition?.name).toBe("resolve_rate");
    expect(memberDefinition?.name).toBe("resolve_rate");
    if (!memberDefinition) {
      return;
    }
    expect(
      hasMcpToolAuthority(contextWith(undefined, "member"), memberDefinition),
    ).toBe(false);
    expect(
      hasMcpToolAuthority(
        { ...contextWith(undefined, "member"), billingAccess: true },
        memberDefinition,
      ),
    ).toBe(true);
  });

  test("hides time-entry lists from external roles", async () => {
    const ownerDefinitions = await listGatewayMcpToolDefinitions({
      context: contextWith(undefined, "owner"),
      mode: "default",
      scopes: ["stella:read"],
    });
    const externalDefinitions = await listGatewayMcpToolDefinitions({
      context: contextWith(undefined, "external"),
      mode: "default",
      scopes: ["stella:read"],
    });
    const guessedDefinition = await getGatewayMcpToolDefinition({
      context: contextWith(undefined, "external"),
      mode: "default",
      toolName: "list_time_entries",
    });

    expect(
      ownerDefinitions.some(({ name }) => name === "list_time_entries"),
    ).toBe(true);
    expect(
      externalDefinitions.some(({ name }) => name === "list_time_entries"),
    ).toBe(false);
    expect(guessedDefinition).toBeUndefined();
  });

  test("hides every time-entry mutation from external roles", async () => {
    const ownerDefinitions = await listGatewayMcpToolDefinitions({
      context: contextWith(undefined, "owner"),
      mode: "default",
      scopes: ["stella:billing_write"],
    });
    const externalDefinitions = await listGatewayMcpToolDefinitions({
      context: contextWith(undefined, "external"),
      mode: "default",
      scopes: ["stella:billing_write"],
    });

    expect(
      ownerDefinitions.some(({ name }) => name === "save_time_entry"),
    ).toBe(true);
    expect(
      ownerDefinitions.some(({ name }) => name === "delete_time_entry"),
    ).toBe(true);
    expect(
      externalDefinitions.some(({ name }) => name === "save_time_entry"),
    ).toBe(false);
    expect(
      externalDefinitions.some(({ name }) => name === "delete_time_entry"),
    ).toBe(false);
  });
});

describe("toMcpTools input schema conversion", () => {
  const unsupportedValues = [
    ["undefined", undefined],
    ["function", () => null],
    ["symbol", Symbol("schema")],
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
  ] as const;

  for (const [label, value] of unsupportedValues) {
    test(`rejects ${label} instead of changing it to null`, () => {
      const inputSchema = asTestRaw<McpToolDefinition["inputSchema"]>({
        properties: {
          value: { description: value, type: "string" },
        },
        type: "object",
      });

      expect(() => toMcpTools([definitionWithSchema(inputSchema)])).toThrow(
        "MCP tool input schema contains a non-JSON value",
      );
    });
  }

  test("preserves valid null and boolean schema literals", () => {
    const inputSchema = {
      properties: {
        value: { anyOf: [false, { const: null }, { type: "string" }] },
      },
      type: "object",
    } as const satisfies McpToolDefinition["inputSchema"];

    expect(
      JSON.stringify(
        toMcpTools([definitionWithSchema(inputSchema)]).at(0)?.inputSchema,
      ),
    ).toBe(JSON.stringify(inputSchema));
  });
});

describe("MCP app-only discovery", () => {
  test("host discovery preserves app-only metadata", () => {
    const definition = {
      ...definitionWithSchema({ type: "object" }),
      _meta: { ui: { visibility: ["app"] } },
    };
    const wire = toMcpTools([definition]);
    expect(wire.map(({ name }) => name)).toEqual([definition.name]);
    expect(wire.at(0)?._meta).toEqual({
      ...definition._meta,
      schemaVersion: expect.stringMatching(/^[a-f0-9]{16}$/u),
    });
  });
});

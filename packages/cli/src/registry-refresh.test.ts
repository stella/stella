import { panic, Result } from "better-result";
import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdtemp,
  readFile,
  rm,
  stat,
  truncate,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { readCapabilityCatalog } from "./capability-catalog-data.js";
import { parseCapabilityCatalog } from "./capability-catalog-load.js";
import { projectDeploymentCommands } from "./deployment-command-projection.js";
import { projectFeatureCommands } from "./feature-command-projection.js";
import { insertCapabilities } from "./generate-capability-tree.js";
import { CLI_VERSION } from "./generated/cli-version.js";
import { MCP_CAPABILITY_CATALOG } from "./generated/mcp-contract.js";
import { generatedRouteMap } from "./generated/route-map.js";
import { generatedToolAnnotations } from "./generated/tool-annotations.js";
import { McpClientError } from "./mcp-client.js";
import {
  CACHE_SCHEMA_VERSION,
  cachePathFor,
  readCacheFile,
  type RegistryCacheFile,
  writeCacheFile,
} from "./registry-cache.js";
import {
  PROJECTION_TTL_MS,
  projectionCachePath,
  readProjectionCache,
  writeProjectionCache,
} from "./registry-projection-cache.js";
import {
  type CapabilityCatalogState,
  type CurrentRegistry,
  refreshRegistryCache,
  resolveCommandTree,
} from "./registry-refresh.js";
import {
  MAX_LISTING_BYTES,
  validateFetchedToolsList,
} from "./registry-trust.js";
import type { RegistryToolListing, RouteNode } from "./route-types.js";
import { sha256Hex } from "./sha256.js";

const repositoryCapabilityCatalog = readCapabilityCatalog();

const capabilityCatalog = parseCapabilityCatalog(repositoryCapabilityCatalog);
if (capabilityCatalog === null) {
  panic("Invalid committed refresh-test capability catalog");
}
const catalogText = JSON.stringify(repositoryCapabilityCatalog);
const loadedCatalog = {
  status: "loaded",
  catalog: { digest: sha256Hex(catalogText), entries: capabilityCatalog },
} as const satisfies CapabilityCatalogState;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
/** A `batch` reaches every capability, so it builds every capability command. */
const EVERY_CAPABILITY = ["batch"] as const;
/** The curated tree plus every capability command, as the runtime builds it. */
const fullTree = insertCapabilities({
  tree: structuredClone(generatedRouteMap),
  entries: capabilityCatalog,
}).tree;
const gatedCapabilityIds = new Set(
  capabilityCatalog
    .filter((entry) => entry.featureAccess === "required")
    .map(({ id }) => id),
);
const admittedFeatures = {
  capabilities: capabilityCatalog
    .filter((entry) => entry.featureId !== undefined)
    .map(({ id }) => id),
  tools: Object.entries(generatedToolAnnotations).flatMap(
    ([name, annotation]) => (annotation.featureId === undefined ? [] : [name]),
  ),
};

const ORIGIN = "https://api.example.com";
const tempDirs: string[] = [];

const makeCacheEnv = async (): Promise<{ XDG_CACHE_HOME: string }> => {
  const dir = await mkdtemp(path.join(tmpdir(), "stella-refresh-"));
  tempDirs.push(dir);
  return { XDG_CACHE_HOME: dir };
};

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map(async (dir) => {
      await rm(dir, { recursive: true, force: true });
    }),
  );
});

const listing = (name: string): RegistryToolListing => ({
  name,
  description: "d",
  inputSchema: { type: "object", properties: {} },
});

/** Count leaves of one kind (curated `leaf` vs generated `capability-leaf`). */
const countLeavesOfKind = (
  node: RouteNode,
  kind: "leaf" | "capability-leaf",
): number => {
  if (node.kind === kind) {
    return 1;
  }
  if (node.kind !== "route") {
    return 0;
  }
  let count = 0;
  for (const child of Object.values(node.children)) {
    count += countLeavesOfKind(child, kind);
  }
  return count;
};

const capabilityLeafIds = (node: RouteNode): string[] => {
  switch (node.kind) {
    case "capability-leaf":
      return [node.spec.capabilityId];
    case "leaf":
      return [];
    case "route":
      return Object.values(node.children).flatMap(capabilityLeafIds);
    default: {
      node satisfies never;
      return panic("Unexpected command node");
    }
  }
};

const curatedLeavesForTool = (
  node: RouteNode,
  toolName: string,
): Extract<RouteNode, { kind: "leaf" }>["spec"][] => {
  if (node.kind === "leaf") {
    return node.spec.toolName === toolName ? [node.spec] : [];
  }
  if (node.kind !== "route") {
    return [];
  }
  return Object.values(node.children).flatMap((child) =>
    curatedLeavesForTool(child, toolName),
  );
};

const toolsBody = (names: readonly string[]): string =>
  JSON.stringify({
    result: {
      tools: names.map((name) => ({
        name,
        description: "d",
        inputSchema: { type: "object", properties: {} },
      })),
    },
  });

const okFetch =
  (
    raw: string,
    headers: {
      cliMinimum?: string;
      grantedScopes?: readonly string[];
      scopeOmittedTools?: readonly string[];
      featureOmittedTools?: readonly string[];
      featureOmittedCapabilities?: readonly string[];
    } = {},
  ) =>
  async () =>
    await Promise.resolve(Result.ok({ rawBody: raw, ...headers }));
/** A `resources/read` of the catalog that answers with `text`, counting reads. */
const serveCatalog = (text: string, reads?: { count: number }) => async () => {
  if (reads !== undefined) {
    reads.count += 1;
  }
  return await Promise.resolve(
    Result.ok({
      contents: [{ uri: MCP_CAPABILITY_CATALOG.resourceUri, text }],
    }),
  );
};
const errFetch = () => async () =>
  await Promise.resolve(
    Result.err(new McpClientError({ kind: "transport", message: "offline" })),
  );

const writeCache = async (
  env: { XDG_CACHE_HOME: string },
  over: Partial<RegistryCacheFile & CurrentRegistry>,
): Promise<CurrentRegistry> => {
  const filePath = cachePathFor(ORIGIN, env);
  const file = {
    version: CACHE_SCHEMA_VERSION,
    serverOrigin: ORIGIN,
    fetchedAt: new Date().toISOString(),
    ttlSeconds: 86_400,
    toolsListHash: "h",
    listings: [listing("list_matters")],
    delta: { added: [], removed: [], changed: [] },
    featureOmittedTools: [],
    featureOmittedCapabilities: [],
    capabilityCatalog: loadedCatalog,
    ...over,
  };
  await writeCacheFile(filePath, file);
  return file;
};

describe("resolveCommandTree (S5.3)", () => {
  test("feature admission projects the caller tree without reporting registry drift", async () => {
    const env = await makeCacheEnv();
    const toolName = "save_time_entry";
    const spec = curatedLeavesForTool(generatedRouteMap, toolName).at(0);
    if (spec?.featureId === undefined) {
      panic("Missing real feature-gated command fixture");
    }
    const bakedTree = { kind: "leaf", spec } as const satisfies RouteNode;
    const registry = await writeCache(env, {
      listings: [
        {
          ...listing(toolName),
          featureId: spec.featureId,
          inputSchema: spec.inputSchema,
        },
      ],
      delta: { added: [], removed: [], changed: [] },
    });
    for (const featureAccess of [
      undefined,
      { capabilities: [], tools: [] },
      admittedFeatures,
    ]) {
      const resolved = await resolveCommandTree({
        argv: EVERY_CAPABILITY,
        serverOrigin: ORIGIN,
        env,
        registry,
        bakedTree,
        ...(featureAccess === undefined ? {} : { featureAccess }),
      });
      const visible = curatedLeavesForTool(resolved.tree, toolName);
      expect(visible.length).toBe(featureAccess === admittedFeatures ? 1 : 0);
      if (featureAccess === admittedFeatures) {
        expect(visible.at(0)?.featureId).toBe(spec.featureId);
        expect(visible.at(0)?.inputSchema).toEqual(spec.inputSchema);
      }
      expect(resolved.drift).toBeUndefined();
    }
  });

  test("fresh admission metadata retains every emitted capability for an enrolled and granted caller", async () => {
    const env = await makeCacheEnv();
    const snapshot = validateFetchedToolsList(
      await Bun.file(
        new URL("generated/registry-snapshot.json", import.meta.url),
      ).text(),
    );
    if (!snapshot.ok) {
      panic(`Invalid committed refresh-test registry: ${snapshot.violation}`);
    }
    const outcome = await refreshRegistryCache({
      serverOrigin: ORIGIN,
      token: "admitted-caller",
      env,
      force: true,
      bakedListings: snapshot.listings,
      fetchRaw: okFetch(
        JSON.stringify({
          result: {
            tools: snapshot.listings.map((entry) => {
              const featureId = generatedToolAnnotations[entry.name]?.featureId;
              return {
                ...entry,
                ...(featureId === undefined ? {} : { _meta: { featureId } }),
              };
            }),
            _meta: {
              featureAccess: admittedFeatures,
              capabilityCatalog: { digest: loadedCatalog.catalog.digest },
            },
          },
        }),
        { featureOmittedTools: [], featureOmittedCapabilities: [] },
      ),
      loadCapabilityCatalog: true,
      readCatalog: serveCatalog(catalogText),
    });
    if (outcome.status !== "refreshed") {
      panic("Expected authenticated refresh fixture");
    }
    expect(outcome.featureAccess).toEqual(admittedFeatures);
    const resolved = await resolveCommandTree({
      argv: EVERY_CAPABILITY,
      serverOrigin: ORIGIN,
      env,
      registry: outcome.registry,
      ...(outcome.featureAccess === undefined
        ? {}
        : { featureAccess: outcome.featureAccess }),
    });
    expect(capabilityLeafIds(resolved.tree).toSorted()).toEqual(
      capabilityLeafIds(fullTree).toSorted(),
    );
    expect(capabilityLeafIds(resolved.tree).length).toBeGreaterThan(200);
    expect(resolved.drift).toBeUndefined();
  });

  test("no cache hides deployment and caller feature commands without drift", async () => {
    const env = await makeCacheEnv();
    const { tree, drift } = await resolveCommandTree({
      argv: EVERY_CAPABILITY,
      serverOrigin: ORIGIN,
      env,
    });
    expect(tree).toEqual(
      projectDeploymentCommands({
        tree: projectFeatureCommands({
          tree: generatedRouteMap,
          featureAccess: undefined,
        }),
        featureOmittedTools: undefined,
        featureOmittedCapabilities: undefined,
      }),
    );
    expect(drift).toBeUndefined();
  });

  test("feature-omitted tools and capabilities leave the command tree", async () => {
    const env = await makeCacheEnv();
    const registry = await writeCache(env, {
      featureOmittedTools: ["search_case_law", "get_usage"],
      featureOmittedCapabilities: ["usage.entitlement.get"],
    });
    const { tree } = await resolveCommandTree({
      argv: EVERY_CAPABILITY,
      serverOrigin: ORIGIN,
      env,
      registry,
    });
    expect(tree).toEqual(
      projectDeploymentCommands({
        tree: projectFeatureCommands({
          tree: fullTree,
          featureAccess: undefined,
        }),
        featureOmittedTools: registry.featureOmittedTools,
        featureOmittedCapabilities: registry.featureOmittedCapabilities,
      }),
    );
    expect(curatedLeavesForTool(tree, "get_usage")).toHaveLength(0);
    expect(capabilityLeafIds(tree)).not.toContain("usage.entitlement.get");
  });

  test("empty delta -> baked-in tree", async () => {
    const env = await makeCacheEnv();
    const registry = await writeCache(env, {
      delta: { added: [], removed: [], changed: [] },
    });
    const { tree, drift } = await resolveCommandTree({
      argv: EVERY_CAPABILITY,
      serverOrigin: ORIGIN,
      env,
      registry,
    });
    expect(tree).toEqual(
      projectFeatureCommands({
        tree: fullTree,
        featureAccess: undefined,
      }),
    );
    expect(drift).toBeUndefined();
  });

  test("non-empty delta -> current-listings tree + the delta to report", async () => {
    const env = await makeCacheEnv();
    const registry = await writeCache(env, {
      listings: [listing("list_widgets")],
      delta: { added: ["list_widgets"], removed: [], changed: [] },
    });
    const { tree, drift } = await resolveCommandTree({
      argv: EVERY_CAPABILITY,
      serverOrigin: ORIGIN,
      env,
      registry,
    });
    expect(tree).not.toBe(generatedRouteMap);
    // Handed back whole: how much of it anyone sees is `registry-drift.ts`'s
    // decision, so this path never formats or truncates it.
    expect(drift).toEqual({
      added: ["list_widgets"],
      removed: [],
      changed: [],
    });
  });

  test("a rebuilt (diverged) tree still carries the capability leaves", async () => {
    const env = await makeCacheEnv();
    const registry = await writeCache(env, {
      listings: [listing("list_widgets")],
      delta: { added: ["list_widgets"], removed: [], changed: [] },
    });
    const { tree } = await resolveCommandTree({
      argv: EVERY_CAPABILITY,
      serverOrigin: ORIGIN,
      env,
      registry,
    });
    expect(tree).not.toBe(generatedRouteMap);
    // The fetched curated tool is present...
    expect(countLeavesOfKind(tree, "leaf")).toBeGreaterThan(0);
    // Registry divergence preserves ordinary capability leaves; feature
    // commands require this invocation's authenticated projection.
    const capabilityLeaves = countLeavesOfKind(tree, "capability-leaf");
    expect(capabilityLeaves).toBe(
      capabilityLeafIds(fullTree).filter((id) => !gatedCapabilityIds.has(id))
        .length,
    );
    expect(capabilityLeaves).toBeGreaterThan(200);
  });

  test("a scoped refresh retains baked compound commands for local preflight", async () => {
    const env = await makeCacheEnv();
    const registry = await writeCache(env, {
      // Models a default read/search token: tools that require neither grant
      // are absent from the server's authorization-projected listing.
      listings: [listing("list_matters")],
      delta: {
        added: [],
        removed: ["save_filled_template"],
        changed: [],
      },
      scopeOmittedTools: ["save_filled_template"],
    });

    const { tree } = await resolveCommandTree({
      argv: EVERY_CAPABILITY,
      serverOrigin: ORIGIN,
      env,
      registry,
    });
    const retained = curatedLeavesForTool(tree, "save_filled_template");

    expect(retained).toHaveLength(2);
    expect(
      retained.map(({ additionalScopes, scope }) => ({
        additionalScopes,
        scope,
      })),
    ).toEqual([
      { additionalScopes: ["templates"], scope: "documents_write" },
      { additionalScopes: ["templates"], scope: "documents_write" },
    ]);
  });

  test("a single-scope omission prunes the command without reporting drift", async () => {
    const env = await makeCacheEnv();
    const registry = await writeCache(env, {
      // `save_document` needs only `documents_write`, so there is no local
      // all-scopes preflight to keep reachable: the token cannot call it.
      listings: [listing("list_matters")],
      delta: { added: [], removed: [], changed: [] },
      scopeOmittedTools: ["save_document"],
    });

    const { tree, drift } = await resolveCommandTree({
      argv: EVERY_CAPABILITY,
      serverOrigin: ORIGIN,
      env,
      registry,
    });

    expect(tree).not.toBe(generatedRouteMap);
    expect(curatedLeavesForTool(tree, "save_document")).toHaveLength(0);
    // The registry itself did not diverge, so nothing to report.
    expect(drift).toBeUndefined();
  });

  test("a compound-only scope omission keeps the baked tree", async () => {
    const env = await makeCacheEnv();
    const registry = await writeCache(env, {
      listings: [listing("list_matters")],
      delta: { added: [], removed: [], changed: [] },
      scopeOmittedTools: ["save_filled_template"],
    });

    const { tree, drift } = await resolveCommandTree({
      argv: EVERY_CAPABILITY,
      serverOrigin: ORIGIN,
      env,
      registry,
    });

    expect(tree).toEqual(
      projectFeatureCommands({
        tree: fullTree,
        featureAccess: undefined,
      }),
    );
    expect(drift).toBeUndefined();
  });

  test("a feature-omitted command stays hidden when the registry diverges", async () => {
    const env = await makeCacheEnv();
    const registry = await writeCache(env, {
      listings: [listing("list_matters"), listing("list_widgets")],
      delta: { added: ["list_widgets"], removed: [], changed: [] },
      featureOmittedTools: ["search_case_law"],
    });

    const { tree } = await resolveCommandTree({
      argv: EVERY_CAPABILITY,
      serverOrigin: ORIGIN,
      env,
      registry,
    });

    expect(curatedLeavesForTool(tree, "search_case_law")).toHaveLength(0);
  });

  test("a fully authorized omission does not restore a removed compound tool", async () => {
    const env = await makeCacheEnv();
    const registry = await writeCache(env, {
      listings: [listing("list_matters")],
      delta: {
        added: [],
        removed: ["save_filled_template"],
        changed: [],
      },
      scopeOmittedTools: [],
    });

    const { tree } = await resolveCommandTree({
      argv: EVERY_CAPABILITY,
      serverOrigin: ORIGIN,
      env,
      registry,
    });

    expect(curatedLeavesForTool(tree, "save_filled_template")).toHaveLength(0);
  });

  test("an unattested omission does not restore a compound tool", async () => {
    const env = await makeCacheEnv();
    const registry = await writeCache(env, {
      listings: [listing("list_matters")],
      delta: {
        added: [],
        removed: ["save_filled_template"],
        changed: [],
      },
    });

    const { tree } = await resolveCommandTree({
      argv: EVERY_CAPABILITY,
      serverOrigin: ORIGIN,
      env,
      registry,
    });

    expect(curatedLeavesForTool(tree, "save_filled_template")).toHaveLength(0);
  });

  test("grants-only evidence from an older server does not restore an unsupported tool", async () => {
    const env = await makeCacheEnv();
    const registry = await writeCache(env, {
      listings: [listing("list_matters")],
      delta: {
        added: [],
        removed: ["save_filled_template"],
        changed: [],
      },
      grantedScopes: ["stella:read", "stella:search"],
    });

    const { tree } = await resolveCommandTree({
      argv: EVERY_CAPABILITY,
      serverOrigin: ORIGIN,
      env,
      registry,
    });

    expect(curatedLeavesForTool(tree, "save_filled_template")).toHaveLength(0);
  });

  test("provenance pin: a cache for a different origin is ignored (rule 5)", async () => {
    const env = await makeCacheEnv();
    // Write a file whose stored origin differs from the one we resolve for.
    const registry = await writeCache(env, {
      serverOrigin: "https://other.example",
      listings: [listing("list_widgets")],
      delta: { added: ["list_widgets"], removed: [], changed: [] },
    });
    // The cache path is keyed by ORIGIN's hash, so plant the mismatched file there.
    const { tree, drift } = await resolveCommandTree({
      argv: EVERY_CAPABILITY,
      serverOrigin: ORIGIN,
      env,
      registry,
    });
    expect(tree).toEqual(
      projectDeploymentCommands({
        tree: projectFeatureCommands({
          tree: generatedRouteMap,
          featureAccess: undefined,
        }),
        featureOmittedTools: undefined,
        featureOmittedCapabilities: undefined,
      }),
    );
    expect(drift).toBeUndefined();
  });
});

describe("refreshRegistryCache (S5.3/S5.5)", () => {
  test("skips (no network) when no cache exists and not forced", async () => {
    const env = await makeCacheEnv();
    const outcome = await refreshRegistryCache({
      serverOrigin: ORIGIN,
      token: "t",
      env,
      fetchRaw: () => {
        throw new Error("must not fetch");
      },
    });
    expect(outcome).toEqual({ status: "skipped", reason: "no-cache" });
  });

  test("an unreadable cache left by an older schema version is refreshed, not skipped", async () => {
    const env = await makeCacheEnv();
    await writeCache(env, {});
    const filePath = cachePathFor(ORIGIN, env);
    // Simulate a file written by a CLI with a previous cache schema version.
    await writeFile(
      filePath,
      JSON.stringify({
        version: CACHE_SCHEMA_VERSION - 1,
        serverOrigin: ORIGIN,
      }),
    );
    const outcome = await refreshRegistryCache({
      serverOrigin: ORIGIN,
      token: "t",
      env,
      fetchRaw: okFetch(toolsBody(["list_matters"])),
      bakedListings: [listing("list_matters")],
    });
    expect(outcome).toMatchObject({ status: "refreshed", deltaEmpty: true });
    const writtenRead = await readCacheFile(filePath);
    const written = writtenRead.status === "ok" ? writtenRead.file : undefined;
    expect(written?.version).toBe(CACHE_SCHEMA_VERSION);
  });

  test("skips a fresh existing cache when not forced", async () => {
    const env = await makeCacheEnv();
    await writeCache(env, { fetchedAt: new Date().toISOString() });
    const outcome = await refreshRegistryCache({
      serverOrigin: ORIGIN,
      token: "t",
      env,
      fetchRaw: () => {
        throw new Error("must not fetch");
      },
    });
    expect(outcome).toEqual({ status: "skipped", reason: "fresh" });
  });

  test("force fetches, validates, diffs, and writes the cache", async () => {
    const env = await makeCacheEnv();
    const outcome = await refreshRegistryCache({
      serverOrigin: ORIGIN,
      token: "t",
      env,
      force: true,
      fetchRaw: okFetch(toolsBody(["list_matters", "list_widgets"]), {
        grantedScopes: ["stella:read", "stella:search"],
        scopeOmittedTools: ["save_filled_template"],
      }),
      bakedListings: [listing("list_matters")],
    });
    expect(outcome).toMatchObject({ status: "refreshed", deltaEmpty: false });
    const writtenRead = await readCacheFile(cachePathFor(ORIGIN, env));
    const written = writtenRead.status === "ok" ? writtenRead.file : undefined;
    expect(written?.serverOrigin).toBe(ORIGIN);
    if (outcome.status !== "refreshed") {
      throw new Error("Expected fresh registry");
    }
    expect(outcome.registry.delta.added).toEqual(["list_widgets"]);
    expect(outcome.registry.grantedScopes).toEqual([
      "stella:read",
      "stella:search",
    ]);
    expect(outcome.registry.scopeOmittedTools).toEqual([
      "save_filled_template",
    ]);
    expect(outcome.registry.toolsListHash).toMatch(/^[0-9a-f]{64}$/u);
    expect(written).not.toHaveProperty("listings");
    expect(written).not.toHaveProperty("grantedScopes");
  });

  test("an attested deployment-gated projection reconciles to an empty delta", async () => {
    const env = await makeCacheEnv();
    // The shape a deployment with its feature flags off serves: the baked tools
    // are absent from tools/list, and the response attests why. Without that
    // evidence they read as removals and drift is reported on every invocation.
    const outcome = await refreshRegistryCache({
      serverOrigin: ORIGIN,
      token: "t",
      env,
      force: true,
      fetchRaw: okFetch(toolsBody(["list_matters"]), {
        grantedScopes: ["stella:read", "stella:search"],
        scopeOmittedTools: [],
        featureOmittedTools: ["list_time_entries", "search_case_law"],
        featureOmittedCapabilities: ["time-entries.csv.export"],
      }),
      bakedListings: [
        listing("list_matters"),
        listing("list_time_entries"),
        listing("search_case_law"),
      ],
    });

    expect(outcome).toMatchObject({ status: "refreshed", deltaEmpty: true });
    const writtenRead = await readCacheFile(cachePathFor(ORIGIN, env));
    const written = writtenRead.status === "ok" ? writtenRead.file : undefined;
    expect(written).not.toHaveProperty("delta");
    expect(written?.featureOmittedTools).toEqual([
      "list_time_entries",
      "search_case_law",
    ]);
    expect(written?.featureOmittedCapabilities).toEqual([
      "time-entries.csv.export",
    ]);
    const { tree, drift } = await resolveCommandTree({
      argv: EVERY_CAPABILITY,
      serverOrigin: ORIGIN,
      env,
    });
    expect(drift).toBeUndefined();
    expect(tree).toEqual(
      projectDeploymentCommands({
        tree: projectFeatureCommands({
          tree: generatedRouteMap,
          featureAccess: undefined,
        }),
        featureOmittedTools: written?.featureOmittedTools,
        featureOmittedCapabilities: written?.featureOmittedCapabilities,
      }),
    );
  });

  test("an unattested absence is still a removal (older self-hosted server)", async () => {
    const env = await makeCacheEnv();
    const outcome = await refreshRegistryCache({
      serverOrigin: ORIGIN,
      token: "t",
      env,
      force: true,
      fetchRaw: okFetch(toolsBody(["list_matters"])),
      bakedListings: [listing("list_matters"), listing("search_case_law")],
    });

    expect(outcome).toMatchObject({ status: "refreshed", deltaEmpty: false });
    const writtenRead = await readCacheFile(cachePathFor(ORIGIN, env));
    const written = writtenRead.status === "ok" ? writtenRead.file : undefined;
    if (outcome.status !== "refreshed") {
      throw new Error("Expected fresh registry");
    }
    expect(outcome.registry.delta.removed).toEqual(["search_case_law"]);
    expect(written).not.toHaveProperty("delta");
  });

  test("empty delta still refreshes (fetchedAt bumped) with deltaEmpty=true", async () => {
    const env = await makeCacheEnv();
    const outcome = await refreshRegistryCache({
      serverOrigin: ORIGIN,
      token: "t",
      env,
      force: true,
      fetchRaw: okFetch(toolsBody(["list_matters"])),
      bakedListings: [listing("list_matters")],
    });
    expect(outcome).toMatchObject({ status: "refreshed", deltaEmpty: true });
  });

  test("fail closed: an invalid body is rejected and NOT written (rule 6)", async () => {
    const env = await makeCacheEnv();
    const outcome = await refreshRegistryCache({
      serverOrigin: ORIGIN,
      token: "t",
      env,
      force: true,
      fetchRaw: okFetch(toolsBody(["Bad Name"])), // invalid tool name
      bakedListings: [listing("list_matters")],
    });
    expect(outcome.status).toBe("failed");
    expect(await readCacheFile(cachePathFor(ORIGIN, env))).toEqual({
      status: "unavailable",
    });
  });

  test("fail closed: a transport error is rejected and NOT written (rule 6)", async () => {
    const env = await makeCacheEnv();
    const outcome = await refreshRegistryCache({
      serverOrigin: ORIGIN,
      token: "t",
      env,
      force: true,
      fetchRaw: errFetch(),
      bakedListings: [listing("list_matters")],
    });
    expect(outcome.status).toBe("failed");
    expect(await readCacheFile(cachePathFor(ORIGIN, env))).toEqual({
      status: "unavailable",
    });
  });

  test("unknown fetched tools flow through the SAME generateRouteMap heuristics", async () => {
    const env = await makeCacheEnv();
    // A validated but unannotated tool: the current-listings tree must place it
    // via the S1 verb/domain heuristic (list_widgets -> `widgets list`).
    const outcome = await refreshRegistryCache({
      serverOrigin: ORIGIN,
      token: "t",
      env,
      force: true,
      fetchRaw: okFetch(toolsBody(["list_matters", "list_widgets"])),
      bakedListings: [listing("list_matters")],
    });
    if (outcome.status !== "refreshed") {
      throw new Error("Expected fresh registry");
    }
    const { tree } = await resolveCommandTree({
      argv: EVERY_CAPABILITY,
      serverOrigin: ORIGIN,
      env,
      registry: outcome.registry,
    });
    expect(tree.kind).toBe("route");
    if (tree.kind === "route") {
      const widgets = tree.children["widgets"];
      expect(widgets?.kind).toBe("route");
    }
  });
});

describe("CLI update nudge (spec 051 addendum)", () => {
  const refreshWith = async (over: {
    cliMinimum?: string;
    currentVersion: string;
    lastNudged?: string;
    npmLatest?: string;
  }) => {
    const env = await makeCacheEnv();
    if (over.lastNudged !== undefined) {
      await writeCache(env, {
        fetchedAt: new Date(0).toISOString(), // stale, so a non-forced path would refresh
        lastNudgedVersion: over.lastNudged,
      });
    }
    return {
      env,
      outcome: await refreshRegistryCache({
        serverOrigin: ORIGIN,
        token: "t",
        env,
        force: true,
        currentVersion: over.currentVersion,
        fetchRaw: okFetch(toolsBody(["list_matters"]), {
          ...(over.cliMinimum === undefined
            ? {}
            : { cliMinimum: over.cliMinimum }),
          ...(over.npmLatest === undefined
            ? {}
            : { cliLatest: over.npmLatest }),
        }),
        bakedListings: [listing("list_matters")],
      }),
    };
  };

  test("a newer npm-published version prints exactly one nudge line", async () => {
    const { outcome, env } = await refreshWith({
      currentVersion: "0.1.0",
      npmLatest: "0.2.0",
    });
    expect(outcome).toMatchObject({
      status: "refreshed",
      deltaEmpty: true,
      nudge: "update available: 0.1.0 -> 0.2.0, run npm i -g @stll/cli@latest",
    });
    // The anti-nag key is persisted for the next refresh.
    const writtenRead = await readCacheFile(cachePathFor(ORIGIN, env));
    const written = writtenRead.status === "ok" ? writtenRead.file : undefined;
    expect(written?.lastNudgedVersion).toBe("0.2.0");
  });

  test("the same or an older published version is silent", async () => {
    const same = await refreshWith({
      currentVersion: "0.2.0",
      npmLatest: "0.2.0",
    });
    expect(same.outcome).toMatchObject({
      status: "refreshed",
      deltaEmpty: true,
    });
    const older = await refreshWith({
      currentVersion: "0.3.0",
      npmLatest: "0.2.0",
    });
    expect(older.outcome).toMatchObject({
      status: "refreshed",
      deltaEmpty: true,
    });
  });

  test("a malformed published version is silent (fail-silent parse)", async () => {
    const { outcome } = await refreshWith({
      currentVersion: "0.1.0",
      npmLatest: "not-a-version",
    });
    expect(outcome).toMatchObject({ status: "refreshed", deltaEmpty: true });
  });

  test("a minimum above the current version warns it is unsupported", async () => {
    const { outcome } = await refreshWith({
      currentVersion: "0.1.0",
      npmLatest: "0.3.0",
      cliMinimum: "0.2.0",
    });
    expect(outcome.status).toBe("refreshed");
    if (outcome.status === "refreshed") {
      expect(outcome.nudge).toBe(
        "this CLI is too old for this server: 0.1.0 < 0.2.0; run npm i -g @stll/cli@latest",
      );
    }
  });

  test("an unsupported version still warns when npm is unreachable", async () => {
    const { outcome } = await refreshWith({
      currentVersion: "0.1.0",
      cliMinimum: "0.2.0",
    });
    expect(outcome.status).toBe("refreshed");
    if (outcome.status === "refreshed") {
      expect(outcome.nudge).toContain("too old for this server");
    }
  });

  test("anti-nag: the version already nudged is not nudged again within TTL", async () => {
    const { outcome } = await refreshWith({
      currentVersion: "0.1.0",
      npmLatest: "0.2.0",
      lastNudged: "0.2.0",
    });
    expect(outcome).toMatchObject({ status: "refreshed", deltaEmpty: true });
  });
});

describe("trusted projections survive separate invocations", () => {
  test("cache hits skip fetch, expiry refetches, corrupt or untrusted data recovers", async () => {
    const env = await makeCacheEnv();
    const configDir = env.XDG_CACHE_HOME;
    const now = 1_800_000_000_000;
    let fetches = 0;
    const fetchRaw = async () => {
      fetches += 1;
      return await okFetch(toolsBody(["list_matters"]), {
        featureOmittedTools: ["list_time_entries"],
      })();
    };
    const options = {
      serverOrigin: ORIGIN,
      token: "credential-a",
      configDir,
      env,
      now,
      fetchRaw,
      bakedListings: [listing("list_matters")],
    };
    const first = await refreshRegistryCache(options);
    const hit = await refreshRegistryCache(options);
    expect(first.status).toBe("refreshed");
    expect(hit).toEqual(first);
    expect(fetches).toBe(1);
    await refreshRegistryCache({ ...options, now: now + PROJECTION_TTL_MS });
    expect(fetches).toBe(2);
    const filePath = projectionCachePath({
      ...options,
      currentVersion: CLI_VERSION,
    });
    expect((await stat(filePath)).mode % 0o1000).toBe(0o600);
    expect((await stat(path.dirname(filePath))).mode % 0o1000).toBe(0o700);
    await writeFile(filePath, "{corrupt");
    await refreshRegistryCache(options);
    expect(fetches).toBe(3);
    const saved: unknown = JSON.parse(await readFile(filePath, "utf-8"));
    if (typeof saved !== "object" || saved === null || !("raw" in saved)) {
      panic("Missing projection cache");
    }
    await writeFile(
      filePath,
      JSON.stringify({
        ...saved,
        raw: { rawBody: toolsBody(["bad tool name"]) },
      }),
    );
    await refreshRegistryCache(options);
    expect(fetches).toBe(4);
  });

  test("an oversized projection cache is rejected by size", async () => {
    const env = await makeCacheEnv();
    const filePath = path.join(env.XDG_CACHE_HOME, "oversized.json");
    // A sparse file reports its size without occupying it.
    await writeFile(filePath, "");
    await truncate(filePath, MAX_LISTING_BYTES + 128 * 1024);
    expect(await readProjectionCache(filePath, 1_800_000_000_000)).toEqual({
      status: "invalid",
    });
  });

  test("credentials, server URLs and CLI versions never share caller projections", async () => {
    const env = await makeCacheEnv();
    let fetches = 0;
    const options = {
      serverOrigin: ORIGIN,
      token: "credential-a",
      configDir: env.XDG_CACHE_HOME,
      env,
      now: 1_800_000_000_000,
      fetchRaw: async () => {
        fetches += 1;
        return await okFetch(toolsBody(["list_matters"]))();
      },
      bakedListings: [listing("list_matters")],
    };
    await refreshRegistryCache(options);
    await refreshRegistryCache({ ...options, token: "credential-b" });
    await refreshRegistryCache({
      ...options,
      serverOrigin: "https://other.example",
    });
    await refreshRegistryCache({ ...options, currentVersion: "999.0.0" });
    expect(fetches).toBe(4);
    await refreshRegistryCache(options);
    expect(fetches).toBe(4);
  });
});

test("cached incompatible API protocol fails closed without fetching another registry", async () => {
  const env = await makeCacheEnv();
  const options = {
    serverOrigin: ORIGIN,
    token: "cached-protocol-token",
    configDir: env.XDG_CACHE_HOME,
    env,
    now: 1_800_000_000_000,
    currentVersion: CLI_VERSION,
  };
  const written = await writeProjectionCache({
    filePath: projectionCachePath(options),
    raw: { rawBody: toolsBody(["list_matters"]), apiProtocol: "999" },
    now: options.now,
  });
  expect(written.isOk()).toBe(true);
  let fetches = 0;
  const outcome = await refreshRegistryCache({
    ...options,
    fetchRaw: async () => {
      fetches += 1;
      return await okFetch(toolsBody(["list_matters"]))();
    },
  });
  expect(outcome).toEqual({
    status: "incompatible",
    cause: {
      type: "protocol-incompatible",
      message: "Server API protocol 999 is incompatible; this CLI supports 3.",
    },
  });
  expect(fetches).toBe(0);
});

describe("the caller's capability catalog", () => {
  const CONTACTS_CREATE = ["capability", "contacts", "create"] as const;

  /** The catalog text with one body field removed from `contacts.create`. */
  const withoutContactField = (field: string): string =>
    JSON.stringify(
      repositoryCapabilityCatalog.map((entry) => {
        const copy: unknown = structuredClone(entry);
        const inputSchema = isRecord(copy) ? copy["inputSchema"] : undefined;
        const body = isRecord(inputSchema) ? inputSchema["body"] : undefined;
        const properties = isRecord(body) ? body["properties"] : undefined;
        if (
          isRecord(copy) &&
          copy["id"] === "contacts.create" &&
          isRecord(body) &&
          isRecord(properties)
        ) {
          body["properties"] = Object.fromEntries(
            Object.entries(properties).filter(([name]) => name !== field),
          );
        }
        return copy;
      }),
    );

  const catalogFile = (env: { XDG_CACHE_HOME: string }, text: string) =>
    path.join(
      env.XDG_CACHE_HOME,
      "stella",
      "registry",
      "capability-catalog",
      `${sha256Hex(text)}.json`,
    );

  const advertising = (digest: string) =>
    okFetch(
      JSON.stringify({
        result: {
          tools: [
            {
              name: "list_matters",
              description: "d",
              inputSchema: { type: "object", properties: {} },
            },
          ],
          _meta: { capabilityCatalog: { digest } },
        },
      }),
    );

  /** One invocation of `capability contacts create`: refresh, then resolve. */
  const invoke = async ({
    env,
    text,
    reads,
  }: {
    env: { XDG_CACHE_HOME: string };
    text: string;
    reads: { count: number };
  }) => {
    const outcome = await refreshRegistryCache({
      serverOrigin: ORIGIN,
      token: "t",
      env,
      force: true,
      fetchRaw: advertising(sha256Hex(text)),
      bakedListings: [listing("list_matters")],
      loadCapabilityCatalog: true,
      readCatalog: serveCatalog(text, reads),
    });
    if (outcome.status !== "refreshed") {
      return panic("Expected a refreshed registry");
    }
    const { tree } = await resolveCommandTree({
      argv: CONTACTS_CREATE,
      serverOrigin: ORIGIN,
      env,
      registry: outcome.registry,
    });
    return { registry: outcome.registry, tree };
  };

  const contactsCreateFlags = (tree: RouteNode): readonly string[] => {
    let node: RouteNode | undefined = tree;
    for (const segment of CONTACTS_CREATE) {
      node = node?.kind === "route" ? node.children[segment] : undefined;
    }
    return node?.kind === "capability-leaf"
      ? node.spec.flags.map(({ flag }) => flag)
      : panic("Expected the contacts create command");
  };

  test("a removed input field changes the digest, the CLI reads the new catalog and the flag is gone", async () => {
    const env = await makeCacheEnv();
    const reads = { count: 0 };
    const before = await invoke({ env, text: catalogText, reads });
    expect(contactsCreateFlags(before.tree)).toContain("--notes");
    expect(reads.count).toBe(1);

    const changed = withoutContactField("notes");
    expect(sha256Hex(changed)).not.toBe(sha256Hex(catalogText));
    const after = await invoke({ env, text: changed, reads });
    expect(reads.count).toBe(2);
    expect(contactsCreateFlags(after.tree)).not.toContain("--notes");
    expect(contactsCreateFlags(after.tree)).toContain("--display-name");
    expect(after.registry.capabilityCatalog).toMatchObject({
      status: "loaded",
      catalog: { digest: sha256Hex(changed) },
    });
  });

  test("an unchanged digest builds from the persisted catalog without reading it again", async () => {
    const env = await makeCacheEnv();
    const reads = { count: 0 };
    const first = await invoke({ env, text: catalogText, reads });
    const second = await invoke({ env, text: catalogText, reads });
    expect(reads.count).toBe(1);
    expect(contactsCreateFlags(second.tree)).toEqual(
      contactsCreateFlags(first.tree),
    );
    const file = catalogFile(env, catalogText);
    expect(await readFile(file, "utf-8")).toBe(catalogText);
    expect(((await stat(file)).mode % 0o1000).toString(8)).toBe("600");
  });

  test("a cached catalog whose bytes no longer match its digest is read again", async () => {
    const env = await makeCacheEnv();
    const reads = { count: 0 };
    await invoke({ env, text: catalogText, reads });
    const file = catalogFile(env, catalogText);
    await truncate(file, 100);
    const again = await invoke({ env, text: catalogText, reads });
    expect(reads.count).toBe(2);
    expect(contactsCreateFlags(again.tree)).toContain("--notes");
    expect(await readFile(file, "utf-8")).toBe(catalogText);
  });

  test("a catalog with an unexpected entry shape builds no capability commands", async () => {
    const env = await makeCacheEnv();
    const text = JSON.stringify([{ id: "contacts.create" }]);
    const outcome = await refreshRegistryCache({
      serverOrigin: ORIGIN,
      token: "t",
      env,
      force: true,
      fetchRaw: advertising(sha256Hex(text)),
      bakedListings: [listing("list_matters")],
      loadCapabilityCatalog: true,
      readCatalog: serveCatalog(text),
    });
    if (outcome.status !== "refreshed") {
      return panic("Expected a refreshed registry");
    }
    expect(outcome.registry.capabilityCatalog).toEqual({
      status: "unavailable",
      reason: "capability catalog entries have an unexpected shape",
    });
    const { tree } = await resolveCommandTree({
      argv: CONTACTS_CREATE,
      serverOrigin: ORIGIN,
      env,
      registry: outcome.registry,
    });
    expect(capabilityLeafIds(tree)).toEqual([]);
  });

  test("a command that builds no capability commands only carries the digest", async () => {
    const env = await makeCacheEnv();
    const reads = { count: 0 };
    const outcome = await refreshRegistryCache({
      serverOrigin: ORIGIN,
      token: "t",
      env,
      force: true,
      fetchRaw: advertising(sha256Hex(catalogText)),
      bakedListings: [listing("list_matters")],
      readCatalog: serveCatalog(catalogText, reads),
    });
    expect(reads.count).toBe(0);
    expect(outcome).toMatchObject({
      status: "refreshed",
      registry: {
        capabilityCatalog: {
          status: "advertised",
          digest: sha256Hex(catalogText),
        },
      },
    });
  });

  test("a server that advertises no catalog leaves capability commands unavailable", async () => {
    const env = await makeCacheEnv();
    const outcome = await refreshRegistryCache({
      serverOrigin: ORIGIN,
      token: "t",
      env,
      force: true,
      fetchRaw: okFetch(toolsBody(["list_matters"])),
      bakedListings: [listing("list_matters")],
      loadCapabilityCatalog: true,
      readCatalog: () =>
        panic("a catalog that was not advertised is never read"),
    });
    expect(outcome).toMatchObject({
      status: "refreshed",
      registry: { capabilityCatalog: { status: "unavailable" } },
    });
  });
});

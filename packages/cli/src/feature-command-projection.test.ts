import { run } from "@stricli/core";
import { panic, Result } from "better-result";
import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { resolveEffectiveGrants } from "./auth/command-scopes.js";
import { buildApp } from "./build-cli-tree.js";
import { readCapabilityCatalog } from "./capability-catalog-data.js";
import { parseCapabilityCatalog } from "./capability-catalog-load.js";
import {
  hasFeatureCommands,
  projectFeatureCommands,
} from "./feature-command-projection.js";
import { buildCliRouteTree } from "./generate-capability-tree.js";
import { generateRouteMap } from "./generate-route-map.js";
import { MCP_CAPABILITY_CATALOG } from "./generated/mcp-contract.js";
import { generatedRouteMap } from "./generated/route-map.js";
import { generatedToolAnnotations } from "./generated/tool-annotations.js";
import {
  CACHE_SCHEMA_VERSION,
  cachePathFor,
  DEFAULT_TTL_SECONDS,
  readCacheFile,
  writeCacheFile,
} from "./registry-cache.js";
import {
  refreshRegistryCache,
  requiresFeatureAccessRefresh,
  resolveCommandTree,
} from "./registry-refresh.js";
import { validateFetchedToolsList } from "./registry-trust.js";
import type { RouteNode } from "./route-types.js";
import { sha256Hex } from "./sha256.js";

const repositoryCapabilityCatalog = readCapabilityCatalog();

const ORIGIN = "https://feature-projection.example";
const FEATURE = "list-verification";

test("generated views have no CLI discovery entry", () => {
  const generatedViewToolName = "show_visual";
  expect(Object.hasOwn(generatedToolAnnotations, generatedViewToolName)).toBe(
    false,
  );
  expect(JSON.stringify(generatedRouteMap)).not.toContain(
    generatedViewToolName,
  );
});
const CAPABILITY = "lists.verifications.get";
// List verification uses capability adapters; the curated tool exercises time billing.
const TOOL = "list_time_entries";
const catalog = parseCapabilityCatalog(repositoryCapabilityCatalog);
if (catalog === null || !catalog.some((entry) => entry.id === CAPABILITY)) {
  throw new Error("Real catalog fixture is incomplete");
}
const entries = catalog;
const rawSnapshot: unknown = await Bun.file(
  new URL("generated/registry-snapshot.json", import.meta.url),
).json();
const baked = validateFetchedToolsList(JSON.stringify(rawSnapshot));
if (!baked.ok || !baked.listings.some((listing) => listing.name === TOOL)) {
  throw new Error("Real tool fixture is incomplete");
}
const listings = baked.listings;
const annotations = generatedToolAnnotations;
const tree = buildCliRouteTree({ listings, entries, annotations }).tree;
/** What the CLI ships: capability commands come from the served catalog. */
const curatedTree = generateRouteMap(listings, annotations);
const catalogText = JSON.stringify(repositoryCapabilityCatalog);
const serveCatalog = async () =>
  await Promise.resolve(
    Result.ok({
      contents: [
        { uri: MCP_CAPABILITY_CATALOG.resourceUri, text: catalogText },
      ],
    }),
  );
const enabled = { capabilities: [CAPABILITY], tools: [TOOL] };
const hidden = { capabilities: [], tools: [] };
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(
    dirs
      .splice(0)
      .map(async (dir) => await rm(dir, { recursive: true, force: true })),
  );
});

const cacheEnv = async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "stella-feature-projection-"));
  dirs.push(dir);
  return { XDG_CACHE_HOME: dir };
};
const leafIds = (node: RouteNode): string[] => {
  switch (node.kind) {
    case "leaf":
      return [node.spec.toolName];
    case "capability-leaf":
      return [node.spec.capabilityId];
    case "route":
      return Object.values(node.children).flatMap(leafIds);
    default: {
      node satisfies never;
      return panic("Unexpected command node");
    }
  }
};

const invokeHelp = async (commandTree: RouteNode, argv: string[]) => {
  const stdout: string[] = [];
  const stderr: string[] = [];
  await run(buildApp(commandTree), argv, {
    forCommand: () => ({
      process,
      configDir: "",
      serverUrl: undefined,
      token: undefined,
      effectiveGrants: resolveEffectiveGrants({}),
    }),
    process: {
      stdout: {
        write: (text: string) => {
          stdout.push(text);
        },
      },
      stderr: {
        write: (text: string) => {
          stderr.push(text);
        },
      },
    },
  });
  return { stdout: stdout.join(""), stderr: stderr.join("") };
};
const body = (snapshot: typeof enabled | undefined) =>
  JSON.stringify({
    result: {
      tools: listings.flatMap((listing) => {
        const featureId =
          annotations[listing.name]?.featureId ?? listing.featureId;
        if (
          featureId !== undefined &&
          !snapshot?.tools.includes(listing.name)
        ) {
          return [];
        }
        return [
          {
            name: listing.name,
            description: listing.description,
            inputSchema: listing.inputSchema,
            annotations: listing.annotations,
            _meta: featureId === undefined ? undefined : { featureId },
          },
        ];
      }),
      _meta: {
        ...(snapshot === undefined ? {} : { featureAccess: snapshot }),
        capabilityCatalog: { digest: sha256Hex(catalogText) },
      },
    },
  });

test("the real catalog parser and route generator preserve feature ownership", () => {
  const parsed = parseCapabilityCatalog(entries);
  expect(parsed?.find((entry) => entry.id === CAPABILITY)?.featureId).toBe(
    FEATURE,
  );
  expect(parsed?.find((entry) => entry.id === CAPABILITY)?.featureAccess).toBe(
    "required",
  );
  expect(annotations[TOOL]?.featureId).toBe("time-billing");
  expect(hasFeatureCommands(tree)).toBe(true);
  expect(leafIds(tree)).toContain(CAPABILITY);
  expect(leafIds(tree)).toContain(TOOL);
  const invalid = structuredClone(entries);
  for (const entry of invalid) {
    if (entry.id === CAPABILITY) {
      entry.featureId = "";
    }
  }
  expect(parseCapabilityCatalog(invalid)).toBeNull();
  const incomplete = structuredClone(entries);
  for (const entry of incomplete) {
    delete entry.featureAccess;
  }
  expect(parseCapabilityCatalog(incomplete)).toBeNull();
});

test("conditional catalog commands retain their ordinary projected schema without a snapshot", () => {
  const conditionalEntries = structuredClone(entries);
  for (const entry of conditionalEntries) {
    if (entry.id === CAPABILITY) {
      entry.featureAccess = "conditional";
    }
  }
  const parsed = parseCapabilityCatalog(conditionalEntries);
  if (parsed === null) {
    throw new Error("Conditional real catalog fixture is invalid");
  }
  expect(parsed.find((entry) => entry.id === CAPABILITY)?.featureAccess).toBe(
    "conditional",
  );
  const conditionalTree = buildCliRouteTree({
    listings: baked.listings,
    entries: parsed,
    annotations: generatedToolAnnotations,
  }).tree;
  expect(
    leafIds(
      projectFeatureCommands({
        tree: conditionalTree,
        featureAccess: undefined,
      }),
    ),
  ).toContain(CAPABILITY);
});

for (const featureAccess of [undefined, hidden]) {
  test(`a ${featureAccess === undefined ? "missing" : "hidden"} current snapshot prunes real commands and help`, async () => {
    const projected = projectFeatureCommands({ tree, featureAccess });
    const ids = leafIds(projected);
    expect(ids).not.toContain(CAPABILITY);
    expect(ids).not.toContain(TOOL);
    expect(ids).toContain("list_matters");
    const help = await invokeHelp(projected, ["capability", "lists", "--help"]);
    expect(help.stdout).not.toContain("verifications-get");
    const suggestion = await invokeHelp(projected, [
      "capability",
      "lists",
      "verifications-gte",
    ]);
    expect(suggestion.stderr).not.toContain("verifications-get");
    const output: string[] = [];
    const writer = spyOn(process.stdout, "write").mockImplementation(
      (chunk) => {
        output.push(String(chunk));
        return true;
      },
    );
    try {
      await run(buildApp(projected), ["tools", "list"], {
        forCommand: () => ({
          process,
          configDir: "",
          serverUrl: undefined,
          token: undefined,
          effectiveGrants: resolveEffectiveGrants({}),
        }),
        process: { stdout: process.stdout, stderr: process.stderr },
      });
    } finally {
      writer.mockRestore();
    }
    expect(output.join("")).not.toContain(CAPABILITY);
    expect(output.join("")).not.toContain(`(${TOOL})`);
  });
}

test("an enabled current snapshot permits the real commands and their help", async () => {
  const projected = projectFeatureCommands({ tree, featureAccess: enabled });
  expect(leafIds(projected)).toContain(CAPABILITY);
  expect(leafIds(projected)).toContain(TOOL);
  expect(
    (await invokeHelp(projected, ["capability", "lists", "--help"])).stdout,
  ).toContain("verifications-get");
});

test("only a current authenticated response enables feature commands over the cache", async () => {
  const env = await cacheEnv();
  const outcome = await refreshRegistryCache({
    serverOrigin: ORIGIN,
    token: "caller-a",
    env,
    force: true,
    fetchRaw: async () =>
      Result.ok({
        rawBody: body(enabled),
        featureOmittedTools: [],
        featureOmittedCapabilities: [],
      }),
    bakedListings: listings,
    loadCapabilityCatalog: true,
    readCatalog: serveCatalog,
  });
  expect(outcome.status).toBe("refreshed");
  if (outcome.status !== "refreshed") {
    throw new Error("Expected authenticated fixture response");
  }
  expect(outcome.featureAccess).toEqual(enabled);
  if (outcome.featureAccess === undefined) {
    throw new Error("Expected enabled fixture snapshot");
  }
  const read = await readCacheFile(cachePathFor(ORIGIN, env));
  expect(read.status).toBe("ok");
  const file = read.status === "ok" ? read.file : undefined;
  expect(file).not.toHaveProperty("credentialFingerprint");
  expect(file).not.toHaveProperty("listings");
  expect(file).not.toHaveProperty("delta");
  expect(file).not.toHaveProperty("toolsListHash");
  expect(file).not.toHaveProperty("grantedScopes");
  expect(file).not.toHaveProperty("scopeOmittedTools");
  expect(file).not.toHaveProperty("featureAccess");
  const args = {
    serverOrigin: ORIGIN,
    env,
    bakedTree: curatedTree,
    argv: ["batch"],
    annotations,
  };
  const current = await resolveCommandTree({
    ...args,
    featureAccess: outcome.featureAccess,
    registry: outcome.registry,
  });
  expect(leafIds(current.tree)).toContain(CAPABILITY);
  const offline = await resolveCommandTree(args);
  expect(leafIds(offline.tree)).not.toContain(CAPABILITY);
  expect(leafIds(offline.tree)).not.toContain(TOOL);
  const snapshotWithoutResponse = await resolveCommandTree({
    ...args,
    featureAccess: enabled,
  });
  expect(leafIds(snapshotWithoutResponse.tree)).not.toContain(CAPABILITY);
  expect(leafIds(snapshotWithoutResponse.tree)).not.toContain(TOOL);
  const denied = await resolveCommandTree({ ...args, featureAccess: hidden });
  expect(leafIds(denied.tree)).not.toContain(CAPABILITY);
  expect(leafIds(denied.tree)).not.toContain(TOOL);
  expect(requiresFeatureAccessRefresh(tree)).toBe(true);
});

test("callers and same-credential grant changes use fresh projections without credential-derived cache data", async () => {
  const env = await cacheEnv();
  const fetchedTokens: string[] = [];
  const cases = [
    { token: "caller-a", snapshot: enabled },
    { token: "caller-b", snapshot: hidden },
    { token: "caller-a", snapshot: hidden },
    { token: "caller-a", snapshot: enabled },
  ];
  const projections: string[][] = [];
  const persisted: string[] = [];
  for (const { token, snapshot } of cases) {
    const outcome = await refreshRegistryCache({
      serverOrigin: ORIGIN,
      token,
      env,
      force: requiresFeatureAccessRefresh(tree),
      now: Date.parse("2026-10-02T10:00:00.000Z"),
      fetchRaw: async () => {
        fetchedTokens.push(token);
        return Result.ok({
          rawBody: body(snapshot),
          grantedScopes: ["stella:read"],
          scopeOmittedTools: ["save_document"],
          featureOmittedTools: [],
          featureOmittedCapabilities: [],
        });
      },
      bakedListings: listings,
      loadCapabilityCatalog: true,
      readCatalog: serveCatalog,
    });
    if (outcome.status !== "refreshed" || outcome.featureAccess === undefined) {
      throw new Error("Expected current authenticated response");
    }
    const current = await resolveCommandTree({
      serverOrigin: ORIGIN,
      env,
      registry: outcome.registry,
      featureAccess: outcome.featureAccess,
      bakedTree: curatedTree,
      argv: ["batch"],
      annotations,
    });
    projections.push(leafIds(current.tree));
    const filePath = cachePathFor(ORIGIN, env);
    const contents = await Bun.file(filePath).text();
    persisted.push(`${filePath}\n${contents}`);
    expect(JSON.parse(contents)).toEqual({
      version: CACHE_SCHEMA_VERSION,
      serverOrigin: ORIGIN,
      fetchedAt: "2026-10-02T10:00:00.000Z",
      ttlSeconds: DEFAULT_TTL_SECONDS,
      featureOmittedTools: [],
      featureOmittedCapabilities: [],
    });
    expect(leafIds(current.tree).includes(CAPABILITY)).toBe(
      snapshot === enabled,
    );
    expect(leafIds(current.tree).includes(TOOL)).toBe(snapshot === enabled);
    const offline = await resolveCommandTree({
      serverOrigin: ORIGIN,
      env,
      bakedTree: curatedTree,
      argv: ["batch"],
      annotations,
    });
    expect(leafIds(offline.tree)).not.toContain(CAPABILITY);
    expect(leafIds(offline.tree)).not.toContain(TOOL);
  }
  expect(fetchedTokens).toEqual(cases.map(({ token }) => token));
  expect(new Set(persisted).size).toBe(1);
  expect(projections.at(0)).not.toEqual(projections.at(1));
  expect(projections.at(0)).not.toEqual(projections.at(2));
  expect(projections.at(0)).toEqual(projections.at(3));
  const filePath = cachePathFor(ORIGIN, env);
  const contents = await Bun.file(filePath).text();
  for (const forbidden of [
    "caller-a",
    "caller-b",
    "credentialFingerprint",
    "listings",
    "delta",
    "toolsListHash",
    "grantedScopes",
    "scopeOmittedTools",
    "featureAccess",
    "1bb2f624760cce059070bbf91a6c734f27fcd97f6c19e202dbbaa3eece237347",
    "G7L2JHYMzgWQcLv5GmxzTyf82X9sGeIC27qj7s4jc0c=",
    "2b23c61d3bd148e1ea26278e7ae41a989b754ef68dcc18210d9583f37b98667a",
    "KyPGHTvRSOHqJieOeuQamJt1TvaNzBghDZWD83uYZno=",
  ]) {
    expect(`${filePath}\n${contents}`).not.toContain(forbidden);
  }
});

test("legacy caller projection caches cannot enable feature commands offline", async () => {
  const env = await cacheEnv();
  const filePath = cachePathFor(ORIGIN, env);
  await writeCacheFile(filePath, {
    version: 4,
    serverOrigin: ORIGIN,
    fetchedAt: "2026-10-02T10:00:00.000Z",
    ttlSeconds: 86_400,
  });
  await Bun.write(
    filePath,
    JSON.stringify({
      version: 4,
      serverOrigin: ORIGIN,
      fetchedAt: "2026-10-02T10:00:00.000Z",
      ttlSeconds: DEFAULT_TTL_SECONDS,
      credentialFingerprint: "legacy-caller",
      listings,
      delta: { added: [], removed: [], changed: [] },
      toolsListHash: "legacy-hash",
      featureAccess: enabled,
    }),
  );
  expect(await readCacheFile(filePath)).toEqual({ status: "unavailable" });
  const offline = await resolveCommandTree({
    serverOrigin: ORIGIN,
    env,
    bakedTree: curatedTree,
    argv: ["batch"],
    annotations,
  });
  expect(leafIds(offline.tree)).not.toContain(CAPABILITY);
  expect(leafIds(offline.tree)).not.toContain(TOOL);
});

test("invalid feature metadata rejects fetched registry admission", () => {
  const raw: unknown = JSON.parse(body(enabled));
  expect(validateFetchedToolsList(JSON.stringify(raw)).ok).toBe(true);
  for (const featureAccess of [
    { tools: [], capabilities: "invalid" },
    { tools: ["Bad Tool"], capabilities: [] },
    null,
  ]) {
    expect(
      validateFetchedToolsList(
        JSON.stringify({ result: { tools: [], _meta: { featureAccess } } }),
      ),
    ).toEqual({ ok: false, violation: "feature access snapshot is invalid" });
  }
});

test("the real legal-list catalogue projects every granted command", () => {
  const actualEntries = parseCapabilityCatalog(repositoryCapabilityCatalog);
  if (actualEntries === null) {
    panic("Capability catalogue required");
  }
  const legal = actualEntries.filter((entry) => entry.id.startsWith("lists."));
  expect(legal.length).toBeGreaterThan(0);
  const actualTree = buildCliRouteTree({
    listings: [],
    entries: actualEntries,
    annotations: {},
  }).tree;
  for (const features of [
    [],
    ["legal-lists"],
    ["legal-lists", "list-verification"],
  ]) {
    const enabledEntries = legal.filter((entry) =>
      features.includes(entry.featureId ?? ""),
    );
    const projected = leafIds(
      projectFeatureCommands({
        tree: actualTree,
        featureAccess: {
          capabilities: enabledEntries.map((entry) => entry.id),
          tools: [],
        },
      }),
    );
    for (const entry of legal) {
      expect(entry.featureAccess).toBe("required");
      expect(projected.includes(entry.id)).toBe(
        features.includes(entry.featureId ?? ""),
      );
    }
  }
});

test("vendor annotations preserve authenticated feature projection while unsupported constraints fall back closed", async () => {
  const env = await cacheEnv();
  for (const keyword of ["x-ai-input", "unsupportedConstraint"]) {
    const response = {
      result: {
        tools: listings.map((listing, index) => ({
          ...listing,
          inputSchema:
            index === 0
              ? { ...listing.inputSchema, [keyword]: { kind: "annotation" } }
              : listing.inputSchema,
        })),
        _meta: {
          featureAccess: enabled,
          capabilityCatalog: { digest: sha256Hex(catalogText) },
        },
      },
    };
    const outcome = await refreshRegistryCache({
      serverOrigin: ORIGIN,
      token: "caller-a",
      env,
      force: true,
      fetchRaw: async () =>
        Result.ok({
          rawBody: JSON.stringify(response),
          featureOmittedTools: [],
          featureOmittedCapabilities: [],
        }),
      bakedListings: listings,
      loadCapabilityCatalog: true,
      readCatalog: serveCatalog,
    });
    expect(outcome.status).toBe(
      keyword === "x-ai-input" ? "refreshed" : "failed",
    );
    const current = await resolveCommandTree({
      serverOrigin: ORIGIN,
      env,
      bakedTree: curatedTree,
      argv: ["batch"],
      annotations,
      ...(outcome.status === "refreshed"
        ? {
            registry: outcome.registry,
            featureAccess: outcome.featureAccess,
          }
        : {}),
    });
    expect(leafIds(current.tree).includes(CAPABILITY)).toBe(
      keyword === "x-ai-input",
    );
    expect(leafIds(current.tree).includes(TOOL)).toBe(keyword === "x-ai-input");
    expect(leafIds(current.tree)).toContain("list_matters");
  }
});

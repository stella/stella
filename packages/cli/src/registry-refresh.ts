import { panic, Result } from "better-result";
// Runtime and disk-backed caller listings cross the same registry trust boundary.
// Short-lived projections are bound to the server, organization, CLI version and
// credential generation; deployment metadata has a separate origin cache.
// Both paths share the build-time route generator and annotation table.
import { access, readFile, rm } from "node:fs/promises";
import { Temporal } from "temporal-polyfill/full";

import type { CliActionAdmissionRefusal } from "./action-admission-refusal.js";
import { buildVersionNudge } from "./cli-version-nudge.js";
import { projectDeploymentCommands } from "./deployment-command-projection.js";
import {
  hasFeatureCommands,
  projectFeatureCommands,
} from "./feature-command-projection.js";
import type { CallerFeatureAccess } from "./feature-command-projection.js";
import { CAPABILITY_NAMESPACE } from "./generate-capability-tree.js";
import { generateRouteMap } from "./generate-route-map.js";
import { CLI_SUPPORTED_API_PROTOCOLS } from "./generated/api-contract.js";
import { CLI_VERSION } from "./generated/cli-version.js";
import { MCP_CAPABILITY_CATALOG } from "./generated/mcp-contract.js";
import { generatedRouteMap } from "./generated/route-map.js";
import { generatedToolAnnotations as TOOL_ANNOTATIONS } from "./generated/tool-annotations.js";
import {
  type LiveCapabilityCatalog,
  loadLiveCapabilityCatalog,
  withCapabilityCommands,
} from "./live-capability-catalog.js";
import {
  fetchToolsListRaw,
  type McpClientError,
  type RawToolsList,
  readResource,
  type ReadResourceResult,
} from "./mcp-client.js";
import {
  CACHE_SCHEMA_VERSION,
  type CacheEnv,
  cachePathFor,
  computeDelta,
  DEFAULT_TTL_SECONDS,
  isCacheStale,
  isDeltaEmpty,
  readCacheFile,
  type RegistryCacheFile,
  type RegistryDelta,
  writeCacheFile,
} from "./registry-cache.js";
import {
  projectionCachePath,
  readProjectionCache,
  writeProjectionCache,
} from "./registry-projection-cache.js";
import {
  type TrustResult,
  validateFetchedToolsList,
} from "./registry-trust.js";
import type {
  RegistryToolListing,
  RouteNode,
  ToolAnnotation,
} from "./route-types.js";
import { runtimeAssetUrl } from "./runtime-asset-url.js";
import type { CommandUnavailableCause } from "./unavailable-command.js";

const SNAPSHOT_URL = runtimeAssetUrl(
  new URL("generated/registry-snapshot.json", import.meta.url),
  "registry-snapshot.json",
);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const cacheFileExists = async (filePath: string): Promise<boolean> =>
  Result.isOk(await Result.tryPromise(async () => await access(filePath)));

/** Load the baked-in listings (the committed snapshot) for the delta diff. */
const loadBakedListings = async (): Promise<readonly RegistryToolListing[]> => {
  const parsed = await Result.tryPromise({
    try: async (): Promise<unknown> =>
      JSON.parse(await readFile(SNAPSHOT_URL, "utf-8")),
    catch: (cause) => cause,
  });
  const listings: RegistryToolListing[] = [];
  if (Result.isOk(parsed) && Array.isArray(parsed.value)) {
    for (const entry of parsed.value) {
      // The snapshot is committed, trusted data; project the diff-relevant fields
      // (name identity + schema shape) with plain guards, no casts.
      if (!isRecord(entry)) {
        continue;
      }
      const name = entry["name"];
      const inputSchema = entry["inputSchema"];
      const description = entry["description"];
      const cli = entry["cli"];
      const meta = entry["_meta"];
      const cliFeatureId = isRecord(cli) ? cli["featureId"] : undefined;
      const metaFeatureId = isRecord(meta) ? meta["featureId"] : undefined;
      const featureId =
        typeof cliFeatureId === "string" ? cliFeatureId : metaFeatureId;
      if (typeof name === "string" && isRecord(inputSchema)) {
        listings.push({
          name,
          ...(typeof featureId === "string" ? { featureId } : {}),
          description: typeof description === "string" ? description : "",
          inputSchema,
        });
      }
    }
  }
  return listings;
};

/** A tool whose invocation needs its own scope plus at least one more. */
const isCompoundTool = (name: string): boolean => {
  const annotation = TOOL_ANNOTATIONS[name];
  const additionalScopes = annotation?.additionalScopes;
  return (
    annotation?.scope !== undefined &&
    additionalScopes !== undefined &&
    additionalScopes.length > 0
  );
};

/**
 * A `tools/list` response is a projection, not proof that a baked tool was
 * removed from the server. Restore a baked listing the response attested it
 * omitted for scope, so compound tools' local all-scopes preflight stays
 * reachable. Single-scope tools follow the live projection.
 *
 * Attestation is required: grants alone are insufficient, because an older
 * server may lack the tool entirely while echoing the same limited grants.
 * Unknown live tools survive either way.
 */
const retainAttestedScopeListings = ({
  fetched,
  baked,
  scopeOmittedTools,
}: {
  fetched: readonly RegistryToolListing[];
  baked: readonly RegistryToolListing[];
  scopeOmittedTools: readonly string[] | undefined;
}): readonly RegistryToolListing[] => {
  const retainable = new Set<string>();
  for (const name of scopeOmittedTools ?? []) {
    if (isCompoundTool(name)) {
      retainable.add(name);
    }
  }
  if (retainable.size === 0) {
    return fetched;
  }
  const names = new Set(fetched.map((listing) => listing.name));
  const retained = baked.filter(
    (listing) => !names.has(listing.name) && retainable.has(listing.name),
  );
  return retained.length === 0 ? fetched : [...fetched, ...retained];
};

export const requiresFeatureAccessRefresh = (
  tree: RouteNode = generatedRouteMap,
): boolean => hasFeatureCommands(tree);

/** Validated caller projection fetched now or restored from its bounded cache. */
export type CurrentRegistry = {
  serverOrigin: string;
  listings: readonly RegistryToolListing[];
  delta: RegistryDelta;
  toolsListHash: string;
  grantedScopes?: readonly string[];
  scopeOmittedTools?: readonly string[];
  featureOmittedTools?: readonly string[];
  featureOmittedCapabilities?: readonly string[];
  /** The caller's capability catalog, or why this invocation has none. */
  capabilityCatalog: CapabilityCatalogState;
};

/**
 * `loaded` when this invocation builds capability commands; `advertised` when
 * it only needs the digest its capability calls carry.
 */
export type CapabilityCatalogState =
  | { status: "loaded"; catalog: LiveCapabilityCatalog }
  | { status: "advertised"; digest: string }
  | { status: "unavailable"; reason: string };

/** The catalog the server advertised, read only when the invocation needs it. */
const resolveCapabilityCatalog = async ({
  digest,
  load,
  env,
  readCatalog,
}: {
  digest: string | undefined;
  load: boolean;
  env: CacheEnv;
  readCatalog: ReadCatalog;
}): Promise<{ state: CapabilityCatalogState; cacheWarning?: string }> => {
  if (digest === undefined) {
    return {
      state: {
        status: "unavailable",
        reason: "the server offers this sign-in no capability catalog",
      },
    };
  }
  if (!load) {
    return { state: { status: "advertised", digest } };
  }
  const loaded = await loadLiveCapabilityCatalog({ digest, env, readCatalog });
  if (Result.isError(loaded)) {
    return { state: { status: "unavailable", reason: loaded.error } };
  }
  return {
    state: { status: "loaded", catalog: loaded.value.catalog },
    ...(loaded.value.cacheWarning === undefined
      ? {}
      : { cacheWarning: loaded.value.cacheWarning }),
  };
};

export type ResolvedCommandTree = {
  tree: RouteNode;
  /**
   * What diverged from the baked-in tree, when anything did. Reporting is
   * the shell's job: this path takes no network and writes no disk, so it
   * states the fact and leaves who-hears-about-it to the shell.
   */
  drift?: RegistryDelta;
  /** Why capability commands could not be built from a loaded catalog. */
  capabilityProblem?: string;
  /** Every command this invocation knows of, before caller and deployment projection. */
  known: RouteNode;
};

/**
 * The baked commands plus the capability commands this invocation built: a
 * baked command the caller cannot reach stays known, so its absence is
 * attributed (scope, feature) rather than reported as unknown.
 */
const withCapabilityNamespace = ({
  baked,
  built,
}: {
  baked: RouteNode;
  built: RouteNode;
}): RouteNode => {
  const namespace =
    built.kind === "route" ? built.children[CAPABILITY_NAMESPACE] : undefined;
  if (baked.kind !== "route" || namespace?.kind !== "route") {
    return baked;
  }
  const bakedNamespace = baked.children[CAPABILITY_NAMESPACE];
  return {
    ...baked,
    children: {
      ...baked.children,
      [CAPABILITY_NAMESPACE]: {
        ...namespace,
        children: {
          ...(bakedNamespace?.kind === "route" ? bakedNamespace.children : {}),
          ...namespace.children,
        },
      },
    },
  };
};

/**
 * Resolve this invocation without network. A current same-origin response can
 * rebuild and prune the curated tree by caller scope and supplies the
 * caller's capability catalog, the only source of capability commands; disk
 * supplies deployment metadata only. Caller feature admission projects the
 * resolved tree using only the current response; missing or invalid live data
 * hides caller-feature commands. Deployment features require current
 * same-origin omission evidence or a same-origin cache still within its TTL.
 * Each projection can hide a command.
 */
export const resolveCommandTree = async ({
  serverOrigin,
  env,
  registry,
  featureAccess,
  argv,
  bakedTree = generatedRouteMap,
  annotations = TOOL_ANNOTATIONS,
  now = Temporal.Now.instant().epochMilliseconds,
}: {
  serverOrigin: string | undefined;
  env: CacheEnv;
  registry?: CurrentRegistry;
  featureAccess?: CallerFeatureAccess;
  /** The invocation, which decides which capability commands are built. */
  argv: readonly string[];
  bakedTree?: RouteNode;
  annotations?: Readonly<Record<string, ToolAnnotation>>;
  now?: number;
}): Promise<ResolvedCommandTree> => {
  const file =
    serverOrigin !== undefined && registry?.serverOrigin === serverOrigin
      ? registry
      : undefined;
  const currentAccess = file === undefined ? undefined : featureAccess;
  const cachedRead =
    file === undefined && serverOrigin !== undefined
      ? await readCacheFile(cachePathFor(serverOrigin, env))
      : undefined;
  const cached = cachedRead?.status === "ok" ? cachedRead.file : undefined;
  const deployment =
    file ??
    (cached !== undefined &&
    cached.serverOrigin === serverOrigin &&
    !isCacheStale(cached, now)
      ? cached
      : undefined);
  const project = (tree: RouteNode) =>
    projectDeploymentCommands({
      tree: projectFeatureCommands({ tree, featureAccess: currentAccess }),
      featureOmittedTools: deployment?.featureOmittedTools,
      featureOmittedCapabilities: deployment?.featureOmittedCapabilities,
    });
  if (file === undefined) {
    return { tree: project(bakedTree), known: bakedTree };
  }
  const prunedByScope = (file.scopeOmittedTools ?? []).some(
    (name) => !isCompoundTool(name),
  );
  const featureListings = file.listings.some(
    (listing) => listing.featureId !== undefined,
  );
  const enabledTools = new Set(currentAccess?.tools);
  const hiddenTools = new Set(
    Object.entries(annotations).flatMap(([name, annotation]) =>
      annotation.featureId !== undefined && !enabledTools.has(name)
        ? [name]
        : [],
    ),
  );
  for (const listing of file.listings) {
    if (listing.featureId !== undefined && !enabledTools.has(listing.name)) {
      hiddenTools.add(listing.name);
    }
  }
  const delta: RegistryDelta = {
    added: file.delta.added.filter((name) => !hiddenTools.has(name)),
    removed: file.delta.removed.filter((name) => !hiddenTools.has(name)),
    changed: file.delta.changed.filter((name) => !hiddenTools.has(name)),
  };
  const curated = await (async (): Promise<RouteNode> => {
    if (isDeltaEmpty(file.delta) && !prunedByScope && !featureListings) {
      return bakedTree;
    }
    // Rebuild the curated commands through the SAME generator codegen uses. A
    // tree that fails to build falls back to the baked-in one (rule 6).
    const listings = retainAttestedScopeListings({
      fetched: file.listings,
      baked: await loadBakedListings(),
      scopeOmittedTools: file.scopeOmittedTools,
    });
    return Result.try(() => generateRouteMap(listings, annotations)).unwrapOr(
      bakedTree,
    );
  })();
  // Capability commands exist only as the caller's catalog describes them.
  const withCapabilities =
    file.capabilityCatalog.status === "loaded"
      ? withCapabilityCommands({
          tree: curated,
          catalog: file.capabilityCatalog.catalog,
          argv,
        })
      : Result.ok(curated);
  const built = withCapabilities.unwrapOr(curated);
  return {
    tree: project(built),
    known: withCapabilityNamespace({ baked: bakedTree, built }),
    ...(isDeltaEmpty(delta) ? {} : { drift: delta }),
    ...(Result.isError(withCapabilities)
      ? { capabilityProblem: withCapabilities.error }
      : {}),
  };
};

/** The outcome of a cache-refresh attempt (spec S5.3/S5.5 + addendum nudge). */
export type RefreshOutcome =
  | {
      status: "incompatible";
      cause: Extract<
        CommandUnavailableCause,
        { type: "protocol-incompatible" }
      >;
    }
  | { status: "skipped"; reason: "no-cache" | "fresh" }
  | { status: "failed"; warning: string }
  | { status: "admission-refused"; refusal: CliActionAdmissionRefusal }
  | {
      status: "refreshed";
      deltaEmpty: boolean;
      cacheWarning?: string;
      nudge?: string;
      unsupported?: boolean;
      featureAccess?: CallerFeatureAccess;
      registry: CurrentRegistry;
    };

/**
 * Forget this credential's cached caller projection, so the next command
 * reads `tools/list` and the catalog digest it advertises afresh.
 */
export const discardRegistryProjection = async ({
  configDir,
  serverOrigin,
  token,
  currentVersion = CLI_VERSION,
}: {
  configDir: string;
  serverOrigin: string;
  token: string;
  currentVersion?: string;
}): Promise<void> => {
  // Best effort: a projection that stays expires on its own.
  (
    await Result.tryPromise(
      async () =>
        await rm(
          projectionCachePath({
            configDir,
            serverOrigin,
            token,
            currentVersion,
          }),
          { force: true },
        ),
    )
  ).unwrapOr(undefined);
};

type FetchRaw = () => Promise<Result<RawToolsList, McpClientError>>;
type ReadCatalog = () => Promise<Result<ReadResourceResult, McpClientError>>;

const cachedVersionPolicy = (raw: RawToolsList) => ({
  ...(raw.cliMinimum === undefined ? {} : { cliMinimum: raw.cliMinimum }),
  ...(raw.cliLatest === undefined ? {} : { cliLatest: raw.cliLatest }),
});

/**
 * Refresh the per-origin cache (spec S5.3). Force-refreshes on `auth login`;
 * otherwise only refreshes an existing cache once it is stale (a missing cache
 * stays offline-instant and is seeded at login). Fails closed on any transport
 * or trust-boundary violation, keeping the baked-in tree (rule 6).
 */
export const refreshRegistryCache = async ({
  serverOrigin,
  token,
  env,
  now = Temporal.Now.instant().epochMilliseconds,
  force = false,
  ttlSeconds = DEFAULT_TTL_SECONDS,
  currentVersion = CLI_VERSION,
  updateCommand,
  fetchRaw,
  readCatalog,
  loadCapabilityCatalog = false,
  bakedListings,
  configDir,
}: {
  serverOrigin: string;
  token: string;
  configDir?: string;
  env: CacheEnv;
  now?: number;
  force?: boolean;
  ttlSeconds?: number;
  currentVersion?: string;
  updateCommand?: string;
  fetchRaw?: FetchRaw;
  readCatalog?: ReadCatalog;
  /** Whether this invocation builds capability commands from the catalog. */
  loadCapabilityCatalog?: boolean;
  bakedListings?: readonly RegistryToolListing[];
}): Promise<RefreshOutcome> => {
  const filePath = cachePathFor(serverOrigin, env);
  const existingRead = await readCacheFile(filePath);
  const existing = existingRead.status === "ok" ? existingRead.file : undefined;

  if (!force && configDir === undefined) {
    if (existing === undefined) {
      // Only a genuinely absent cache stays offline-instant (seeded at login).
      // A file that exists but no longer validates (an older schema version
      // left behind by an upgrade, or corruption) would otherwise be skipped
      // forever, freezing the delta notice and the update nudge until the next
      // login; treat it as stale and rebuild it.
      if (!(await cacheFileExists(filePath))) {
        return { status: "skipped", reason: "no-cache" };
      }
    } else if (!isCacheStale(existing, now)) {
      return { status: "skipped", reason: "fresh" };
    }
  }

  const fetcher: FetchRaw =
    fetchRaw ??
    (async () => await fetchToolsListRaw({ serverUrl: serverOrigin, token }));
  const projectionPath =
    configDir === undefined
      ? undefined
      : projectionCachePath({ configDir, serverOrigin, token, currentVersion });
  const cachedProjection =
    projectionPath === undefined || force
      ? { status: "miss" as const }
      : await readProjectionCache(projectionPath, now);
  const { raw, projectionSource } = await (async () => {
    switch (cachedProjection.status) {
      case "hit":
        return {
          raw: Result.ok(cachedProjection.raw),
          projectionSource: "cache" as const,
        };
      case "miss":
      case "invalid":
      case "unreadable":
        return { raw: await fetcher(), projectionSource: "server" as const };
      default:
        cachedProjection satisfies never;
        return panic("Unexpected registry cache read outcome");
    }
  })();
  if (Result.isError(raw)) {
    if (raw.error.admission !== undefined) {
      return { status: "admission-refused", refusal: raw.error.admission };
    }
    return {
      status: "failed",
      warning: `registry refresh skipped: ${raw.error.message}`,
    };
  }

  const apiProtocol = raw.value.apiProtocol;
  if (
    apiProtocol !== undefined &&
    !CLI_SUPPORTED_API_PROTOCOLS.some(
      (supported) => String(supported) === apiProtocol,
    )
  ) {
    return {
      status: "incompatible",
      cause: {
        type: "protocol-incompatible",
        message: `Server API protocol ${apiProtocol} is incompatible; this CLI supports ${CLI_SUPPORTED_API_PROTOCOLS.join(", ")}.`,
      },
    };
  }

  const trust = validateFetchedToolsList(raw.value.rawBody);
  if (!trust.ok) {
    return {
      status: "failed",
      warning: `registry refresh rejected (using built-in commands): ${trust.violation}`,
    };
  }

  return await persistTrustedRegistry({
    filePath,
    existing,
    serverOrigin,
    raw: raw.value,
    trust,
    bakedListings,
    now,
    ttlSeconds,
    currentVersion,
    updateCommand,
    projectionPath,
    projectionSource,
    env,
    loadCapabilityCatalog,
    readCatalog:
      readCatalog ??
      (async () =>
        await readResource({
          serverUrl: serverOrigin,
          token,
          uri: MCP_CAPABILITY_CATALOG.resourceUri,
        })),
  });
};

type PersistTrustedRegistryOptions = {
  filePath: string;
  existing: RegistryCacheFile | undefined;
  serverOrigin: string;
  raw: RawToolsList;
  trust: Extract<TrustResult, { ok: true }>;
  bakedListings: readonly RegistryToolListing[] | undefined;
  now: number;
  ttlSeconds: number;
  currentVersion: string;
  updateCommand: string | undefined;
  projectionPath: string | undefined;
  projectionSource: "cache" | "server";
  env: CacheEnv;
  loadCapabilityCatalog: boolean;
  readCatalog: ReadCatalog;
};

/** Persist only trusted caller data and the independently reusable deployment metadata. */
const persistTrustedRegistry = async ({
  filePath,
  existing,
  serverOrigin,
  raw,
  trust,
  bakedListings,
  now,
  ttlSeconds,
  currentVersion,
  updateCommand,
  projectionPath,
  projectionSource,
  env,
  loadCapabilityCatalog,
  readCatalog,
}: PersistTrustedRegistryOptions): Promise<RefreshOutcome> => {
  const capabilityCatalog = await resolveCapabilityCatalog({
    digest: trust.capabilityCatalogDigest,
    load: loadCapabilityCatalog,
    env,
    readCatalog,
  });
  const baked = bakedListings ?? (await loadBakedListings());
  // Every omission the server attested, whatever the reason. Diffing against a
  // projection without them counts a tool the server still owns as removed, and
  // the delta then never reconciles: the notice fires on every invocation.
  const delta = computeDelta({
    baked,
    fetched: trust.listings,
    omittedTools: [
      ...(raw.scopeOmittedTools ?? []),
      ...(raw.featureOmittedTools ?? []),
    ],
  });

  const nudge = buildVersionNudge({
    current: currentVersion,
    updateCommand,
    latest: raw.cliLatest,
    minimum: raw.cliMinimum,
    lastNudged: existing?.lastNudgedVersion,
  });
  const lastNudgedVersion = nudge.nudgeVersion ?? existing?.lastNudgedVersion;

  const registry: CurrentRegistry = {
    serverOrigin,
    toolsListHash: trust.toolsListHash,
    listings: trust.listings,
    delta,
    ...(raw.grantedScopes === undefined
      ? {}
      : { grantedScopes: raw.grantedScopes }),
    ...(raw.scopeOmittedTools === undefined
      ? {}
      : { scopeOmittedTools: raw.scopeOmittedTools }),
    ...(raw.featureOmittedTools === undefined
      ? {}
      : { featureOmittedTools: raw.featureOmittedTools }),
    ...(raw.featureOmittedCapabilities === undefined
      ? {}
      : { featureOmittedCapabilities: raw.featureOmittedCapabilities }),
    capabilityCatalog: capabilityCatalog.state,
  };
  const file: RegistryCacheFile = {
    compatibility: existing?.compatibility,
    version: CACHE_SCHEMA_VERSION,
    serverOrigin,
    fetchedAt: Temporal.Instant.fromEpochMilliseconds(now).toString({
      fractionalSecondDigits: 3,
    }),
    ttlSeconds,
    ...(raw.featureOmittedTools === undefined
      ? {}
      : { featureOmittedTools: raw.featureOmittedTools }),
    ...(raw.featureOmittedCapabilities === undefined
      ? {}
      : { featureOmittedCapabilities: raw.featureOmittedCapabilities }),
    ...(lastNudgedVersion === undefined ? {} : { lastNudgedVersion }),
    ...cachedVersionPolicy(raw),
  };
  const savedMetadata = await Result.tryPromise(
    async () => await writeCacheFile(filePath, file),
  );
  const savedProjection =
    projectionPath !== undefined && projectionSource === "server"
      ? await writeProjectionCache({
          filePath: projectionPath,
          raw,
          now,
        })
      : Result.ok(undefined);
  const cacheWarning =
    savedMetadata.isErr() || savedProjection.isErr()
      ? "Registry cache could not be saved; a later command may fetch it again."
      : capabilityCatalog.cacheWarning;
  return {
    status: "refreshed",
    registry,
    ...(cacheWarning === undefined ? {} : { cacheWarning }),
    deltaEmpty: isDeltaEmpty(delta),
    ...(trust.featureAccess === undefined
      ? {}
      : { featureAccess: trust.featureAccess }),
    ...(nudge.line === undefined ? {} : { nudge: nudge.line }),
    ...(nudge.unsupported === undefined
      ? {}
      : { unsupported: nudge.unsupported }),
  };
};

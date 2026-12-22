import { Result } from "better-result";
import { randomUUID } from "node:crypto";
import {
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
// The per-origin XDG registry cache (spec 051 S5.3). One file per server origin
// under `$XDG_CACHE_HOME/stella/registry/<origin-hash>.json` (`~/.cache/...`
// fallback). Only deployment omissions and version-nudge metadata persist.
// Authenticated tool listings and caller scopes remain in the invocation.
//
// This module is I/O-bounded (reads/writes the cache file); pure helpers
// (`computeDelta`, `isCacheStale`, `isDeltaEmpty`) are exported for the runtime
// path and its tests. It stores no secrets: deployment and version metadata,
// and capability catalogs named by the digest of their content.
import path from "node:path";
import { Temporal } from "temporal-polyfill/full";

import {
  stableStringify,
  type StableStringifyInput,
} from "@stll/stable-stringify";

import type { JsonSchema, RegistryToolListing } from "./route-types.js";
import { sha256Hex as hashSha256Hex } from "./sha256.js";

// Version 5 accepts only deployment metadata; caller listings and credential
// identities from earlier files cannot participate in command resolution.
export const CACHE_SCHEMA_VERSION = 6;
/** Default time-to-live before deployment metadata is refreshed (spec S5.3). */
export const DEFAULT_TTL_SECONDS = 86_400;

/** The delta of a fetched registry vs the baked-in tree (spec S5.3). */
export type RegistryDelta = {
  added: readonly string[];
  removed: readonly string[];
  changed: readonly string[];
};

/** The on-disk cache file shape (spec S5.3). */
export type RegistryCacheFile = {
  compatibility?: { checkedAt: number; metadata: unknown } | undefined;
  version: number;
  serverOrigin: string;
  fetchedAt: string;
  ttlSeconds: number;
  /** Tool names the server attested are gated off in this deployment. */
  featureOmittedTools?: readonly string[];
  /** Capability ids the server attested are gated off in this deployment. */
  featureOmittedCapabilities?: readonly string[];
  /** The latest CLI version we last nudged about (update-nudge anti-nag key). */
  lastNudgedVersion?: string;
  cliMinimum?: string;
  cliLatest?: string;
};

/** The environment slice the cache directory resolution needs. */
export type CacheEnv = {
  XDG_CACHE_HOME?: string | undefined;
  HOME?: string | undefined;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The `stella/registry` cache directory (XDG, `~/.cache` fallback; spec S5.3). */
export const cacheDir = (env: CacheEnv): string => {
  const base =
    env.XDG_CACHE_HOME && env.XDG_CACHE_HOME.length > 0
      ? env.XDG_CACHE_HOME
      : path.join(env.HOME ?? ".", ".cache");
  return path.join(base, "stella", "registry");
};

/** A stable sha256 hex of the server origin, used as the cache filename. */
export const originHash = (serverOrigin: string): string =>
  hashSha256Hex(serverOrigin);

/** The cache file path for a given origin (one file per origin; spec S5.5 rule 5). */
export const cachePathFor = (serverOrigin: string, env: CacheEnv): string =>
  path.join(cacheDir(env), `${originHash(serverOrigin)}.json`);

/** True when the cache is older than its TTL and should be refetched. */
export const isCacheStale = (
  file: RegistryCacheFile,
  nowMs: number,
): boolean => {
  const fetchedAt = Result.try(() => Temporal.Instant.from(file.fetchedAt));
  if (fetchedAt.isErr()) {
    return true;
  }
  return nowMs - fetchedAt.value.epochMilliseconds > file.ttlSeconds * 1000;
};

/** True when a delta has no additions, removals, or changes. */
export const isDeltaEmpty = (delta: RegistryDelta): boolean =>
  delta.added.length === 0 &&
  delta.removed.length === 0 &&
  delta.changed.length === 0;

/**
 * A `JsonSchema` is parsed JSON, but its type (`Record<string, unknown>`) does
 * not say so and the fingerprint contract does. Restate the shape the wire
 * already guarantees. Anything outside it never reaches here; it reads as
 * `null` rather than serializing through its own keys and colliding with an
 * unrelated value.
 */
const toJsonValue = (value: unknown): StableStringifyInput => {
  if (
    value === null ||
    typeof value === "boolean" ||
    typeof value === "number" ||
    typeof value === "string"
  ) {
    return value;
  }

  if (Array.isArray(value)) {
    return value.map((item: unknown) => toJsonValue(item));
  }

  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, nested]) => [key, toJsonValue(nested)]),
    );
  }

  return null;
};

/** A schema's fingerprint, so a re-ordered schema is not a "change". */
const schemaFingerprint = (schema: JsonSchema): string =>
  stableStringify(toJsonValue(schema));

/**
 * Diff fetched listings against the baked-in listings (spec S5.3): a tool is
 * `changed` when its `inputSchema` shape (which drives generated flags, incl.
 * `required[]`) differs. Descriptions and annotations do not count as changes.
 *
 * `omittedTools` carries the server's own attestation of what this projection
 * left out (missing scope, deployment feature flag). An attested name is not a
 * removal: the tool still exists on the server, so counting it would leave a
 * delta that no refresh can ever reconcile. The argument is required precisely
 * so no call site can diff against a projection without stating its omissions;
 * a server that attests nothing passes an empty list and keeps plain-diff
 * behaviour.
 */
export const computeDelta = ({
  baked,
  fetched,
  omittedTools,
}: {
  baked: readonly RegistryToolListing[];
  fetched: readonly RegistryToolListing[];
  omittedTools: readonly string[];
}): RegistryDelta => {
  const bakedByName = new Map(baked.map((tool) => [tool.name, tool]));
  const fetchedByName = new Map(fetched.map((tool) => [tool.name, tool]));
  const attestedOmissions = new Set(omittedTools);

  const added: string[] = [];
  const removed: string[] = [];
  const changed: string[] = [];

  for (const tool of fetched) {
    if (!bakedByName.has(tool.name)) {
      added.push(tool.name);
    }
  }
  for (const tool of baked) {
    if (!fetchedByName.has(tool.name) && !attestedOmissions.has(tool.name)) {
      removed.push(tool.name);
    }
  }
  for (const tool of fetched) {
    const bakedTool = bakedByName.get(tool.name);
    if (bakedTool === undefined) {
      continue;
    }
    if (
      schemaFingerprint(bakedTool.inputSchema) !==
      schemaFingerprint(tool.inputSchema)
    ) {
      changed.push(tool.name);
    }
  }

  return { added, removed, changed };
};

/**
 * An optional string-array field: absent (the server attested nothing), present,
 * or malformed. A malformed one drops the whole file, so a locally tampered
 * cache cannot pass a partly-validated field through to the runtime tree.
 */
type OptionalNames =
  | { status: "absent" }
  | { status: "invalid" }
  | { status: "present"; names: readonly string[] };

const parseOptionalNames = (value: unknown): OptionalNames => {
  if (value === undefined) {
    return { status: "absent" };
  }
  if (!Array.isArray(value)) {
    return { status: "invalid" };
  }
  const names: string[] = [];
  for (const name of value) {
    if (typeof name !== "string") {
      return { status: "invalid" };
    }
    names.push(name);
  }
  return { status: "present", names };
};

type RegistryCacheRead =
  { status: "ok"; file: RegistryCacheFile } | { status: "unavailable" };

/**
 * Read and shape-validate the cache file for an origin. A missing, corrupt, or
 * wrong-version file returns `unavailable` (the caller falls back to baked-in).
 */
export const readCacheFile = async (
  filePath: string,
): Promise<RegistryCacheRead> => {
  const parsed = await Result.tryPromise({
    try: async (): Promise<unknown> =>
      JSON.parse(await readFile(filePath, "utf-8")),
    catch: (cause) => cause,
  });
  if (Result.isError(parsed)) {
    return { status: "unavailable" };
  }
  const value = parsed.value;
  if (!isRecord(value) || value["version"] !== CACHE_SCHEMA_VERSION) {
    return { status: "unavailable" };
  }
  const serverOrigin = value["serverOrigin"];
  const fetchedAt = value["fetchedAt"];
  const ttlSeconds = value["ttlSeconds"];
  if (
    typeof serverOrigin !== "string" ||
    typeof fetchedAt !== "string" ||
    typeof ttlSeconds !== "number"
  ) {
    return { status: "unavailable" };
  }
  const featureOmittedTools = parseOptionalNames(value["featureOmittedTools"]);
  const featureOmittedCapabilities = parseOptionalNames(
    value["featureOmittedCapabilities"],
  );
  if (
    featureOmittedTools.status === "invalid" ||
    featureOmittedCapabilities.status === "invalid"
  ) {
    return { status: "unavailable" };
  }
  const lastNudgedVersion = value["lastNudgedVersion"];
  const cliMinimum = value["cliMinimum"];
  const cliLatest = value["cliLatest"];
  return {
    status: "ok",
    file: {
      ...(isRecord(value["compatibility"]) &&
      typeof value["compatibility"]["checkedAt"] === "number"
        ? {
            compatibility: {
              checkedAt: value["compatibility"]["checkedAt"],
              metadata: value["compatibility"]["metadata"],
            },
          }
        : {}),
      version: CACHE_SCHEMA_VERSION,
      serverOrigin,
      fetchedAt,
      ttlSeconds,
      ...(featureOmittedTools.status === "present"
        ? { featureOmittedTools: featureOmittedTools.names }
        : {}),
      ...(featureOmittedCapabilities.status === "present"
        ? { featureOmittedCapabilities: featureOmittedCapabilities.names }
        : {}),
      ...(typeof lastNudgedVersion === "string" ? { lastNudgedVersion } : {}),
      ...(typeof cliMinimum === "string" ? { cliMinimum } : {}),
      ...(typeof cliLatest === "string" ? { cliLatest } : {}),
    },
  };
};

/** Write the cache file, creating the cache directory if needed. */
export const writeCacheFile = async (
  filePath: string,
  file: RegistryCacheFile,
): Promise<void> => {
  // `Bun.write` created missing parent directories implicitly; `node:fs`
  // `writeFile` does not, so mkdir the origin cache dir first (spec S5.3).
  await mkdir(path.dirname(filePath), { recursive: true });
  const metadata = {
    ...(file.compatibility === undefined
      ? {}
      : { compatibility: file.compatibility }),
    version: file.version,
    serverOrigin: file.serverOrigin,
    fetchedAt: file.fetchedAt,
    ttlSeconds: file.ttlSeconds,
    ...(file.featureOmittedTools === undefined
      ? {}
      : { featureOmittedTools: file.featureOmittedTools }),
    ...(file.featureOmittedCapabilities === undefined
      ? {}
      : { featureOmittedCapabilities: file.featureOmittedCapabilities }),
    ...(file.lastNudgedVersion === undefined
      ? {}
      : { lastNudgedVersion: file.lastNudgedVersion }),
    ...(file.cliMinimum === undefined ? {} : { cliMinimum: file.cliMinimum }),
    ...(file.cliLatest === undefined ? {} : { cliLatest: file.cliLatest }),
  };
  await writeFile(filePath, `${JSON.stringify(metadata, null, 2)}\n`);
};

/** Catalog files kept beside the registry cache; older ones are removed. */
const KEPT_CAPABILITY_CATALOGS = 8;
const CAPABILITY_CATALOG_FILE = /^[0-9a-f]{64}\.json$/u;

/** The capability catalog cache directory, beside the per-origin files. */
export const capabilityCatalogDir = (env: CacheEnv): string =>
  path.join(cacheDir(env), "capability-catalog");

/**
 * The cached catalog text with this digest, or `undefined`. A file is named
 * by the digest of its content, so one whose bytes do not hash to its name is
 * corrupt and is not read.
 */
export const readCapabilityCatalogFile = async (
  digest: string,
  env: CacheEnv,
): Promise<string | undefined> => {
  const filePath = path.join(capabilityCatalogDir(env), `${digest}.json`);
  const text = await Result.tryPromise(
    async () => await readFile(filePath, "utf-8"),
  );
  if (Result.isOk(text) && hashSha256Hex(text.value) === digest) {
    // A catalog in use stays among the kept ones: pruning goes by last use.
    // Best effort; a file another process just removed is read again later.
    const now = new Date();
    (
      await Result.tryPromise(async () => {
        await utimes(filePath, now, now);
      })
    ).unwrapOr(undefined);
    return text.value;
  }
  return undefined;
};

/**
 * Remove all but the most recently used catalogs. Best effort: another
 * process may prune the same directory at the same time.
 */
const pruneCapabilityCatalogs = async (directory: string): Promise<void> => {
  const names = (await readdir(directory)).filter((name) =>
    CAPABILITY_CATALOG_FILE.test(name),
  );
  const files = (
    await Promise.allSettled(
      names.map(async (name) => {
        const filePath = path.join(directory, name);
        return { filePath, used: (await stat(filePath)).mtimeMs };
      }),
    )
  ).flatMap((settled) =>
    settled.status === "fulfilled" ? [settled.value] : [],
  );
  for (const { filePath } of files
    .toSorted((left, right) => right.used - left.used)
    .slice(KEPT_CAPABILITY_CATALOGS)) {
    await rm(filePath, { force: true });
  }
};

/**
 * Cache catalog text under the digest of its content, written whole or not at
 * all, then keep only the most recently used catalogs.
 */
export const writeCapabilityCatalogFile = async (
  text: string,
  env: CacheEnv,
): Promise<void> => {
  const directory = capabilityCatalogDir(env);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const target = path.join(directory, `${hashSha256Hex(text)}.json`);
  const temp = `${target}.${randomUUID()}.tmp`;
  await writeFile(temp, text, { mode: 0o600, flag: "wx" });
  await rename(temp, target);
  // The catalog is cached once renamed; a failed prune leaves extra files.
  (
    await Result.tryPromise(async () => {
      await pruneCapabilityCatalogs(directory);
    })
  ).unwrapOr(undefined);
};

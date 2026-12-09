// The server owns every capability schema. The CLI builds its
// `stella capability <domain> <action>` commands from the caller's catalog,
// read in one request and cached under its sha256 digest. A changed digest on
// `tools/list` means a changed catalog, so the CLI reads it again; without a
// catalog there are no capability commands, never a guessed or built-in one.

import { Result } from "better-result";

import { parseCapabilityCatalog } from "./capability-catalog-load.js";
import {
  CAPABILITY_NAMESPACE,
  type CapabilityCatalogEntry,
  capabilityCommandPath,
  insertCapabilities,
} from "./generate-capability-tree.js";
import { MCP_CAPABILITY_CATALOG } from "./generated/mcp-contract.js";
import type { McpClientError, ReadResourceResult } from "./mcp-client.js";
import {
  type CacheEnv,
  readCapabilityCatalogFile,
  writeCapabilityCatalogFile,
} from "./registry-cache.js";
import type { RouteNode } from "./route-types.js";
import { sha256Hex } from "./sha256.js";

/** A catalog is client configuration read from the network: bound its size. */
export const MAX_CAPABILITY_CATALOG_BYTES: number = 32 * 1024 * 1024;
const MAX_CAPABILITY_CATALOG_ENTRIES = 5000;
const DIGEST_PATTERN = /^[0-9a-f]{64}$/u;

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** The caller's catalog, as validated entries and the digest of its text. */
export type LiveCapabilityCatalog = {
  readonly digest: string;
  readonly entries: readonly CapabilityCatalogEntry[];
};

export const isCapabilityCatalogDigest = (value: unknown): value is string =>
  typeof value === "string" && DIGEST_PATTERN.test(value);

/**
 * Validate catalog text down to entries the CLI can build commands from.
 * `full` also builds every command once, so a catalog that cannot become a
 * command tree is refused when it is read from the server rather than when a
 * command is invoked; a cached file passed that check when it was written.
 */
export const parseLiveCapabilityCatalog = (
  text: string,
  { full }: { full: boolean },
): Result<LiveCapabilityCatalog, string> => {
  if (Buffer.byteLength(text) > MAX_CAPABILITY_CATALOG_BYTES) {
    return Result.err(
      `capability catalog is larger than ${MAX_CAPABILITY_CATALOG_BYTES} bytes`,
    );
  }
  const json = Result.try((): unknown => JSON.parse(text));
  if (Result.isError(json)) {
    return Result.err("capability catalog is not valid JSON");
  }
  const entries = parseCapabilityCatalog(json.value);
  if (entries === null) {
    return Result.err("capability catalog entries have an unexpected shape");
  }
  if (entries.length > MAX_CAPABILITY_CATALOG_ENTRIES) {
    return Result.err(
      `capability catalog has more than ${MAX_CAPABILITY_CATALOG_ENTRIES} entries`,
    );
  }
  if (new Set(entries.map(({ id }) => id)).size !== entries.length) {
    return Result.err("capability catalog repeats a capability id");
  }
  if (full) {
    const built = Result.try({
      try: () =>
        insertCapabilities({ tree: { kind: "route", children: {} }, entries }),
      catch: errorText,
    });
    if (Result.isError(built)) {
      return Result.err(
        `capability catalog does not build commands: ${built.error}`,
      );
    }
  }
  return Result.ok({ digest: sha256Hex(text), entries });
};

type ReadCatalogResource = () => Promise<
  Result<ReadResourceResult, McpClientError>
>;

/**
 * The catalog the server advertised: from the cache when a file with that
 * digest is there and intact, otherwise read from the server and cached under
 * the digest of what was read. A catalog that changed between `tools/list` and
 * the read is used as read: its own digest is the one calls carry.
 */
export const loadLiveCapabilityCatalog = async ({
  digest,
  env,
  readCatalog,
}: {
  digest: string;
  env: CacheEnv;
  readCatalog: ReadCatalogResource;
}): Promise<
  Result<{ catalog: LiveCapabilityCatalog; cacheWarning?: string }, string>
> => {
  const cached = await readCapabilityCatalogFile(digest, env);
  if (cached !== undefined) {
    const parsed = parseLiveCapabilityCatalog(cached, { full: false });
    if (Result.isOk(parsed)) {
      return Result.ok({ catalog: parsed.value });
    }
  }
  const read = await readCatalog();
  if (Result.isError(read)) {
    return Result.err(
      `the capability catalog could not be read: ${read.error.message}`,
    );
  }
  const text = read.value.contents.find(
    (content) => content.uri === MCP_CAPABILITY_CATALOG.resourceUri,
  )?.text;
  if (text === undefined) {
    return Result.err("the server answered without a capability catalog");
  }
  const parsed = parseLiveCapabilityCatalog(text, { full: true });
  if (Result.isError(parsed)) {
    return Result.err(parsed.error);
  }
  const written = await Result.tryPromise(
    async () => await writeCapabilityCatalogFile(text, env),
  );
  return Result.ok({
    catalog: parsed.value,
    ...(Result.isError(written)
      ? {
          cacheWarning:
            "The capability catalog could not be cached; the next command reads it again.",
        }
      : {}),
  });
};

/** Curated commands that live beside the capability domains. */
const isCuratedCapabilityCommand = (tree: RouteNode, word: string): boolean => {
  if (tree.kind !== "route") {
    return false;
  }
  const namespace = tree.children[CAPABILITY_NAMESPACE];
  return (
    namespace?.kind === "route" &&
    Object.hasOwn(namespace.children, word) &&
    namespace.children[word]?.kind !== "route"
  );
};

/**
 * The command words of an invocation: positional arguments before the first
 * other flag or the `--` terminator, with every `--server` value skipped.
 */
export const commandWords = (argv: readonly string[]): readonly string[] => {
  const words: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined || arg === "--") {
      break;
    }
    if (arg === "--server") {
      index += 1;
      continue;
    }
    if (arg.startsWith("--server=")) {
      continue;
    }
    if (arg.startsWith("-")) {
      break;
    }
    words.push(arg);
  }
  return words;
};

/** The domain segment a capability's command lives under. */
const commandDomainOf = (id: string): string | undefined =>
  Result.try(() => capabilityCommandPath(id)[1]).unwrapOr(undefined);

/** Whether this invocation names a capability command rather than a curated one. */
export const invokesCapabilityCommand = ({
  argv,
  tree,
}: {
  argv: readonly string[];
  tree: RouteNode;
}): boolean => {
  const [first, second] = commandWords(argv);
  return (
    first === CAPABILITY_NAMESPACE &&
    second !== undefined &&
    !isCuratedCapabilityCommand(tree, second)
  );
};

/** Whether this invocation builds capability commands, so reads the catalog. */
export const buildsCapabilityCommands = ({
  argv,
  tree,
}: {
  argv: readonly string[];
  tree: RouteNode;
}): boolean => {
  const [first, second] = commandWords(argv);
  return (
    first === "batch" ||
    (first === CAPABILITY_NAMESPACE &&
      (second === undefined || !isCuratedCapabilityCommand(tree, second)))
  );
};

/**
 * The capabilities an invocation can reach. Building a command derives its
 * flags from the schema, so only the commands this invocation can dispatch to
 * are built: one domain for a domain command, every capability for the
 * namespace itself or a batch, none for anything else.
 */
const reachableEntries = ({
  argv,
  entries,
}: {
  argv: readonly string[];
  entries: readonly CapabilityCatalogEntry[];
}): readonly CapabilityCatalogEntry[] => {
  const [first, second] = commandWords(argv);
  if (first === "batch") {
    return entries;
  }
  if (first !== CAPABILITY_NAMESPACE) {
    return [];
  }
  if (second === undefined) {
    return entries;
  }
  const domain = entries.filter(
    (entry) => commandDomainOf(entry.id) === second,
  );
  return domain.length === 0 ? entries : domain;
};

/**
 * Merge the reachable capability commands into a copy of `tree`. The copy
 * shares every curated node: inserting a capability only replaces the root
 * and `capability` route objects it passes through.
 */
export const withCapabilityCommands = ({
  tree,
  catalog,
  argv,
}: {
  tree: RouteNode;
  catalog: LiveCapabilityCatalog;
  argv: readonly string[];
}): Result<RouteNode, string> => {
  if (tree.kind !== "route") {
    return Result.ok(tree);
  }
  const entries = reachableEntries({ argv, entries: catalog.entries });
  if (entries.length === 0) {
    return Result.ok(tree);
  }
  const namespace = tree.children[CAPABILITY_NAMESPACE];
  const copy: RouteNode = {
    ...tree,
    children: {
      ...tree.children,
      ...(namespace?.kind === "route"
        ? {
            [CAPABILITY_NAMESPACE]: {
              ...namespace,
              children: { ...namespace.children },
            },
          }
        : {}),
    },
  };
  const built = Result.try({
    try: () => insertCapabilities({ tree: copy, entries }),
    catch: errorText,
  });
  return Result.isError(built)
    ? Result.err(`capability commands could not be built: ${built.error}`)
    : Result.ok(built.value.tree);
};

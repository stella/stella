#!/usr/bin/env bun

// Decides whether a range of commits changes anything a deployed workspace
// package's build reads, so a push to main that cannot change the deployed
// site does not start a deploy. The landing and the Outlook add-in use it.
//
//   bun scripts/landing-deploy-scope.ts --package <name> --base <rev> [--head <rev>]
//
// Prints `true` when the package is affected and `false` when it is not, with
// the reason on stderr. The package's build reads:
//   - its own workspace and every workspace it depends on, transitively, as
//     the lockfile's workspace graph records them;
//   - the external packages that graph resolves to, so a lockfile change
//     counts only when it moves one of them;
//   - the files turbo.json declares as `$TURBO_ROOT$` inputs of
//     `<name>#build`, which is where a new read from outside the workspace
//     graph has to be declared.
// Anything the check cannot resolve counts as affected, and a command without
// `--package` fails. The script imports nothing outside the runtime so it runs
// before an install.

// Package version notes are release metadata. A site that consumes them
// directly still selects them through its explicit build root inputs.
export const isPackageChangelog = (file: string) =>
  /^packages\/[^/]+\/CHANGELOG\.md$/u.test(file);

export const LANDING_PACKAGE = "@stll/landing";
const TURBO_CONFIG = "turbo.json";
const TURBO_ROOT_INPUT_PREFIX = "$TURBO_ROOT$/";
const RECURSIVE_GLOB_SUFFIX = "/**";
const LOCKFILE = "bun.lock";
const ROOT_MANIFEST = "package.json";
const PATCH_DIRECTORY = "patches/";
const WORKSPACE_PROTOCOL = "@workspace:";
const EMPTY_REVISION = /^0+$/u;
// Root settings Bun reads on every install, and bunfig.toml on every run;
// any edit counts.
export const INSTALL_SETTINGS = ["bunfig.toml", ".npmrc"] as const;
export const WORKSPACE_DEPENDENCY_FIELDS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
] as const;
const PEER_DEPENDENCIES = "peerDependencies";
const PACKAGE_DEPENDENCY_FIELDS = [
  "dependencies",
  "optionalDependencies",
  PEER_DEPENDENCIES,
] as const;
// bun.lock lists the peers a package's peerDependenciesMeta marks optional.
const OPTIONAL_PEERS = "optionalPeers";

/**
 * Which peers a closure follows: every peer the install resolved, or only
 * those the package requires, since an optional peer is often installed for
 * another consumer (a TypeScript peer, say) and not loaded at run time.
 */
type PeerPolicy = "all-peers" | "required-peers";

type JsonRecord = Record<string, unknown>;

export type Lockfile = {
  readonly workspaces: Readonly<Record<string, JsonRecord>>;
  readonly packages: Readonly<Record<string, readonly unknown[]>>;
  readonly patchedDependencies?: Readonly<Record<string, string>>;
  readonly trustedDependencies?: readonly string[];
};

export type Decision =
  | { readonly affected: true; readonly reason: string }
  | { readonly affected: false; readonly reason: string };

const isRecord = (value: unknown): value is JsonRecord =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const dependencyNames = (
  record: JsonRecord,
  fields: readonly string[],
): readonly string[] =>
  fields.flatMap((field) => {
    const declared = record[field];
    return isRecord(declared) ? Object.keys(declared) : [];
  });

const workspaceDirectory = (entry: readonly unknown[]): string | undefined => {
  const ident = entry[0];
  if (typeof ident !== "string") {
    return undefined;
  }
  const marker = ident.lastIndexOf(WORKSPACE_PROTOCOL);
  return marker === -1
    ? undefined
    : ident.slice(marker + WORKSPACE_PROTOCOL.length);
};

/**
 * Bun keys a package installed below another as `parent/child`, so a
 * dependency resolves from the nearest enclosing key, as Node's module
 * resolution would find it.
 */
const resolveKey = (
  lock: Lockfile,
  parent: readonly string[],
  dependency: string,
): readonly string[] | undefined => {
  for (let depth = parent.length; depth >= 0; depth -= 1) {
    const path = [...parent.slice(0, depth), dependency];
    if (Object.hasOwn(lock.packages, path.join("/"))) {
      return path;
    }
  }
  return undefined;
};

export type WorkspaceClosure = {
  /** Workspace directories the package builds from, its own included. */
  readonly workspaceDirectories: ReadonlySet<string>;
  /** Lockfile package keys the package's graph resolves to. */
  readonly packageKeys: ReadonlySet<string>;
};

type DependencyWalk = {
  readonly lock: Lockfile;
  readonly peers: PeerPolicy;
  readonly workspaceDirectories: Set<string>;
  readonly packageKeys: Set<string>;
  readonly queue: {
    readonly path: readonly string[];
    readonly dependencies: readonly string[];
  }[];
};

/** The peers bun.lock marks optional for a package. */
const optionalPeers = (metadata: JsonRecord): ReadonlySet<string> => {
  const optional = metadata[OPTIONAL_PEERS];
  return new Set(
    Array.isArray(optional)
      ? optional.filter((name): name is string => typeof name === "string")
      : [],
  );
};

const packageDependencies = (
  metadata: JsonRecord,
  peers: PeerPolicy,
): readonly string[] => {
  const skipped =
    peers === "required-peers" ? optionalPeers(metadata) : new Set<string>();
  return [
    ...dependencyNames(
      metadata,
      PACKAGE_DEPENDENCY_FIELDS.filter((field) => field !== PEER_DEPENDENCIES),
    ),
    ...dependencyNames(metadata, [PEER_DEPENDENCIES]).filter(
      (name) => !skipped.has(name),
    ),
  ];
};

/** Adds a lockfile package and queues what it depends on. */
const visitPackage = (walk: DependencyWalk, path: readonly string[]) => {
  const key = path.join("/");
  if (walk.packageKeys.has(key)) {
    return;
  }
  walk.packageKeys.add(key);
  const entry = walk.lock.packages[key] ?? [];
  const directory = workspaceDirectory(entry);
  if (directory !== undefined) {
    walk.workspaceDirectories.add(directory);
    const workspace = walk.lock.workspaces[directory];
    if (workspace !== undefined) {
      walk.queue.push({
        path,
        dependencies: dependencyNames(workspace, WORKSPACE_DEPENDENCY_FIELDS),
      });
    }
    return;
  }
  const metadata = entry.find(isRecord);
  if (metadata !== undefined) {
    walk.queue.push({
      path,
      dependencies: packageDependencies(metadata, walk.peers),
    });
  }
};

const finishWalk = (walk: DependencyWalk): WorkspaceClosure => {
  for (
    let next = walk.queue.pop();
    next !== undefined;
    next = walk.queue.pop()
  ) {
    for (const dependency of next.dependencies) {
      const path = resolveKey(walk.lock, next.path, dependency);
      // An optional or peer dependency the install left out resolves nowhere.
      if (path !== undefined) {
        visitPackage(walk, path);
      }
    }
  }
  return {
    workspaceDirectories: walk.workspaceDirectories,
    packageKeys: walk.packageKeys,
  };
};

export const workspaceClosure = (
  lock: Lockfile,
  workspaceName: string,
): WorkspaceClosure | undefined => {
  const startingWorkspace = Object.entries(lock.workspaces).find(
    ([, workspace]) => workspace["name"] === workspaceName,
  );
  if (startingWorkspace === undefined) {
    return undefined;
  }
  return finishWalk({
    lock,
    peers: "all-peers",
    workspaceDirectories: new Set([startingWorkspace[0]]),
    packageKeys: new Set(),
    queue: [
      {
        path: [workspaceName],
        dependencies: dependencyNames(
          startingWorkspace[1],
          WORKSPACE_DEPENDENCY_FIELDS,
        ),
      },
    ],
  });
};

const SCOPE_PREFIX = "@";

/** A lockfile key's package names: `a/@scope/b` is `@scope/b` installed below `a`. */
const keyPath = (key: string): readonly string[] => {
  const path: string[] = [];
  const parts = key.split("/");
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index] ?? "";
    if (part.startsWith(SCOPE_PREFIX)) {
      path.push(`${part}/${parts[index + 1] ?? ""}`);
      index += 1;
    } else {
      path.push(part);
    }
  }
  return path;
};

export type PackageClosure =
  | { readonly type: "resolved"; readonly closure: WorkspaceClosure }
  | { readonly type: "missing"; readonly names: readonly string[] };

/**
 * Every installed copy of the named packages, at any nesting, and everything
 * those copies resolve to through dependencies and required peers. Taking
 * every copy covers whichever one an importer resolves without modelling
 * where it imports from. A name with no copy is reported, since the closure
 * could not cover what it loads.
 */
export const packageClosure = (
  lock: Lockfile,
  names: readonly string[],
): PackageClosure => {
  const wanted = new Set(names);
  const seeds = Object.keys(lock.packages)
    .map(keyPath)
    .filter((path) => wanted.has(path.at(-1) ?? ""));
  const found = new Set(seeds.map((path) => path.at(-1)));
  const missing = names.filter((name) => !found.has(name));
  if (missing.length > 0) {
    return { type: "missing", names: missing };
  }
  const walk: DependencyWalk = {
    lock,
    peers: "required-peers",
    workspaceDirectories: new Set(),
    packageKeys: new Set(),
    queue: [],
  };
  for (const path of seeds) {
    visitPackage(walk, path);
  }
  return { type: "resolved", closure: finishWalk(walk) };
};

/**
 * Everything the install gives a closure: its workspace manifests, every
 * resolved package with its version and integrity, and the patches and
 * install-script trust that apply to those packages. `patchContents` returns
 * the text of a patch file at the same revision as the lockfile.
 */
export const installFingerprint = ({
  lock,
  closure,
  patchContents,
}: {
  readonly lock: Lockfile;
  readonly closure: WorkspaceClosure;
  readonly patchContents: (patchPath: string) => string | undefined;
}): string => {
  const idents = new Set<string>();
  const names = new Set<string>();
  const packages: [string, unknown][] = [];
  for (const key of [...closure.packageKeys].toSorted()) {
    const entry = lock.packages[key] ?? [];
    packages.push([key, entry]);
    const ident = entry[0];
    if (typeof ident === "string") {
      idents.add(ident);
      names.add(ident.slice(0, ident.lastIndexOf("@")));
    }
  }
  const patches = Object.entries(lock.patchedDependencies ?? {})
    .filter(([ident]) => idents.has(ident))
    .toSorted(([left], [right]) => (left < right ? -1 : 1))
    .map(([ident, patchPath]) => [ident, patchPath, patchContents(patchPath)]);
  return JSON.stringify({
    workspaces: [...closure.workspaceDirectories]
      .toSorted()
      .map((directory) => [directory, lock.workspaces[directory]]),
    packages,
    patches,
    trusted: (lock.trustedDependencies ?? [])
      .filter((name) => names.has(name))
      .toSorted(),
  });
};

/** Turbo inputs here are an exact path or a `dir/**` subtree. */
export const matchesRootInput = (file: string, input: string): boolean => {
  if (!input.endsWith(RECURSIVE_GLOB_SUFFIX)) {
    return file === input;
  }
  const directory = input.slice(0, -RECURSIVE_GLOB_SUFFIX.length);
  return file.startsWith(`${directory}/`);
};

const buildTask = (packageName: string) => `${packageName}#build`;

export const buildRootInputs = (
  turboConfig: unknown,
  packageName: string,
): readonly string[] => {
  const tasks = isRecord(turboConfig) ? turboConfig["tasks"] : undefined;
  const task = isRecord(tasks) ? tasks[buildTask(packageName)] : undefined;
  const inputs = isRecord(task) ? task["inputs"] : undefined;
  if (!Array.isArray(inputs)) {
    return [];
  }
  return inputs
    .filter(
      (input): input is string =>
        typeof input === "string" && input.startsWith(TURBO_ROOT_INPUT_PREFIX),
    )
    .map((input) => input.slice(TURBO_ROOT_INPUT_PREFIX.length));
};

export const isInstallInput = (file: string): boolean =>
  file === LOCKFILE ||
  file === ROOT_MANIFEST ||
  file.startsWith(PATCH_DIRECTORY);

export type Revision = {
  readonly lock: Lockfile | undefined;
  readonly packageManager: unknown;
  readonly patchContents: (patchPath: string) => string | undefined;
};

export const decide = ({
  packageName,
  changedFiles,
  rootInputs,
  base,
  head,
}: {
  readonly packageName: string;
  readonly changedFiles: readonly string[];
  readonly rootInputs: readonly string[];
  readonly base: Revision;
  readonly head: Revision;
}): Decision => {
  const baseClosure = base.lock && workspaceClosure(base.lock, packageName);
  const headClosure = head.lock && workspaceClosure(head.lock, packageName);
  if (
    base.lock === undefined ||
    head.lock === undefined ||
    baseClosure === undefined ||
    headClosure === undefined
  ) {
    return {
      affected: true,
      reason: `the ${packageName} workspace graph is unknown`,
    };
  }
  const directories = new Set([
    ...baseClosure.workspaceDirectories,
    ...headClosure.workspaceDirectories,
  ]);
  let installChanged = false;
  for (const file of changedFiles) {
    for (const directory of directories) {
      if (file.startsWith(`${directory}/`) && !isPackageChangelog(file)) {
        return { affected: true, reason: `${file} is in ${directory}` };
      }
    }
    const input = rootInputs.find((candidate) =>
      matchesRootInput(file, candidate),
    );
    if (input !== undefined) {
      return {
        affected: true,
        reason: `${file} is a declared input of ${buildTask(packageName)}`,
      };
    }
    if (INSTALL_SETTINGS.some((setting) => setting === file)) {
      return { affected: true, reason: `${file} changes every install` };
    }
    installChanged ||= isInstallInput(file);
  }
  if (!installChanged) {
    return { affected: false, reason: `no ${packageName} input changed` };
  }
  const fingerprint = (
    { packageManager, patchContents }: Revision,
    lock: Lockfile,
    closure: WorkspaceClosure,
  ) =>
    JSON.stringify([
      packageManager,
      installFingerprint({ lock, closure, patchContents }),
    ]);
  return fingerprint(base, base.lock, baseClosure) ===
    fingerprint(head, head.lock, headClosure)
    ? {
        affected: false,
        reason: `the resolved packages of ${packageName} are unchanged`,
      }
    : {
        affected: true,
        reason: `the resolved packages of ${packageName} changed`,
      };
};

const git = (args: readonly string[]): string | undefined => {
  const result = Bun.spawnSync(["git", ...args], {
    stderr: "pipe",
    stdout: "pipe",
  });
  return result.exitCode === 0 ? result.stdout.toString() : undefined;
};

type ShowFile = (revision: string, file: string) => string | undefined;

/**
 * Reads files as revisions hold them, undefined when one holds none. A file a
 * revision lists (or whose tree cannot be listed) but Git cannot read goes in
 * `unreadable`, so it is never taken for a missing one.
 */
const createFileReader = () => {
  const unreadable: string[] = [];
  const showFile: ShowFile = (revision, file) => {
    const text = git(["show", `${revision}:${file}`]);
    if (
      text === undefined &&
      git(["ls-tree", "--name-only", revision, "--", file])?.trim() !== ""
    ) {
      unreadable.push(`${revision}:${file}`);
    }
    return text;
  };
  return { showFile, unreadable };
};

const parseJsonc = (text: string | undefined): unknown =>
  text === undefined ? undefined : Bun.JSONC.parse(text);

export const parseLockfile = (value: unknown): Lockfile | undefined => {
  if (
    !isRecord(value) ||
    !isRecord(value["workspaces"]) ||
    !isRecord(value["packages"])
  ) {
    return undefined;
  }
  const workspaces = Object.fromEntries(
    Object.entries(value["workspaces"]).flatMap(([directory, workspace]) =>
      isRecord(workspace) ? [[directory, workspace] as const] : [],
    ),
  );
  const packages = Object.fromEntries(
    Object.entries(value["packages"]).flatMap(([key, entry]) =>
      Array.isArray(entry) ? [[key, entry] as const] : [],
    ),
  );
  const patched = value["patchedDependencies"];
  const patchedDependencies = Object.fromEntries(
    Object.entries(isRecord(patched) ? patched : {}).flatMap(
      ([ident, patchPath]) =>
        typeof patchPath === "string" ? [[ident, patchPath] as const] : [],
    ),
  );
  const trusted = value["trustedDependencies"];
  return {
    workspaces,
    packages,
    patchedDependencies,
    trustedDependencies: Array.isArray(trusted)
      ? trusted.filter((name): name is string => typeof name === "string")
      : [],
  };
};

const readRevision = (showFile: ShowFile, revision: string): Revision => {
  const manifest = parseJsonc(showFile(revision, ROOT_MANIFEST));
  return {
    lock: parseLockfile(parseJsonc(showFile(revision, LOCKFILE))),
    packageManager: isRecord(manifest) ? manifest["packageManager"] : undefined,
    patchContents: (patchPath) => showFile(revision, patchPath),
  };
};

const readArgument = (
  args: readonly string[],
  name: string,
): string | undefined => {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
};

export type DeployRange = { readonly base: string; readonly head: string };

type DeployScope = DeployRange & { readonly packageName: string };

const resolveDecision = ({
  packageName,
  base,
  head,
}: DeployScope): Decision => {
  if (base === "" || EMPTY_REVISION.test(base)) {
    return { affected: true, reason: "there is no base revision to compare" };
  }
  // Without rename detection a moved file lists both paths, so a file moved
  // out of a package input still counts.
  const changed = git([
    "diff",
    "--name-only",
    "--no-renames",
    "-z",
    base,
    head,
    "--",
  ]);
  if (changed === undefined) {
    return { affected: true, reason: `cannot compare ${base} with ${head}` };
  }
  const { showFile, unreadable } = createFileReader();
  const decision = decide({
    packageName,
    changedFiles: changed.split("\0").filter((file) => file !== ""),
    rootInputs: buildRootInputs(
      parseJsonc(showFile(head, TURBO_CONFIG)),
      packageName,
    ),
    base: readRevision(showFile, base),
    head: readRevision(showFile, head),
  });
  const missed = unreadable.at(0);
  return missed === undefined
    ? decision
    : { affected: true, reason: `cannot read ${missed}` };
};

export const deployAffected = (scope: DeployScope): boolean => {
  const decision = resolveDecision(scope);
  console.error(
    `${scope.packageName} ${decision.affected ? "affected" : "unaffected"}: ${decision.reason}`,
  );
  return decision.affected;
};

if (import.meta.main) {
  const args = Bun.argv.slice(2);
  const packageName = readArgument(args, "--package");
  if (packageName === undefined || packageName === "") {
    console.error("usage: --package <name> --base <rev> [--head <rev>]");
    process.exit(2);
  }
  console.log(
    String(
      deployAffected({
        packageName,
        base: readArgument(args, "--base") ?? "",
        head: readArgument(args, "--head") ?? "HEAD",
      }),
    ),
  );
}

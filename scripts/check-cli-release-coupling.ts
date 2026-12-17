#!/usr/bin/env bun

// Release gate: a stable application tag may only be cut when the CLI that
// rides on it is settled.
//
// The API and `@stll/cli` share one contract, but they ship on two clocks:
// the API deploys from the `vX.Y.Z` tag, the CLI publishes from that same
// commit only after production serves it. Nothing used to connect the two, so
// a server change could deploy while its CLI changeset still sat in the
// pending Version Packages pull request. Production then spoke a contract the
// published CLI did not, and the compatible CLI had no version to publish
// under.
//
// This script decides, for the commit being tagged, which of two shapes the
// release has, and refuses anything else:
//
//   unchanged  the CLI version on the commit is npm's `latest`, and the
//              generated contract surface (capability catalog, registry
//              snapshot, API and MCP contract modules) equals the published
//              tarball's. The published CLI keeps working against this release.
//   coupled    the CLI version on the commit is newer than anything published.
//              publish-npm.yml publishes it right after promotion; until then
//              the published CLI may be incompatible, which is the bounded
//              window a breaking contract change costs.
//
// Refused: a pending `.changeset` entry naming `@stll/cli` (the coupled
// version does not exist yet), a CLI version behind npm, or a `latest`-versioned
// commit whose contract surface drifted from the published bytes.
//
// The published tarball is data, never code: its generated modules are read
// as text and parsed as literals, so nothing fetched from the registry runs
// inside the release job. This file uses only Bun and Node built-ins, so the
// verdicts that need no contract comparison run without `bun install`. The
// capability catalog is generated from API sources, never committed: the
// drift comparison derives the head's catalog in a child process, which needs
// the installed dependencies and fails the gate closed without them.
//
//   bun scripts/check-cli-release-coupling.ts --version 1.2.3
//   bun scripts/check-cli-release-coupling.ts --base origin/main

import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// Relative: CI runs this before the dependency install.
import { compareCodeUnit } from "../packages/collation/src/collation";
import { deriveRevisionCatalog } from "./capability-catalog-revision";
import { parseChangesetReleases } from "./changeset-entry";
import { isChangesetEntry } from "./changeset-guard";

// Computed filesystem reads retain these repository Markdown inputs.
export const CI_MARKDOWN_READER_INPUTS = [".changeset/*.md"];

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const CLI_PACKAGE_NAME = "@stll/cli";
const CLI_DIRECTORY = "packages/cli";
const CHANGESET_DIRECTORY = ".changeset";
const VERSION_FILE = "VERSION";
const STABLE_VERSION_PATTERN = /^\d+\.\d+\.\d+$/u;
const CHANGESET_FRONTMATTER_FENCE = "---";
/** `"@stll/cli": major`, quoted or bare, as Changesets writes the frontmatter. */
const CLI_CHANGESET_KEY = /^\s*["']?@stll\/cli["']?\s*:/u;

class CliReleaseCouplingError extends Error {
  readonly _tag = "CliReleaseCouplingError";

  constructor(message: string) {
    super(message);
    this.name = "CliReleaseCouplingError";
  }
}

export const panic = (message: string): never => {
  throw new CliReleaseCouplingError(message);
};

const parseStableVersion = (version: string): readonly number[] => {
  if (!STABLE_VERSION_PATTERN.test(version)) {
    return panic(`"${version}" is not a plain major.minor.patch version`);
  }
  return version.split(".").map(Number);
};

/** Negative when `a` precedes `b`, positive when it follows, zero when equal. */
export const compareStableVersions = (a: string, b: string): number => {
  const left = parseStableVersion(a);
  const right = parseStableVersion(b);
  for (const [index, part] of left.entries()) {
    const difference = part - (right[index] ?? 0);
    if (difference !== 0) {
      return difference;
    }
  }
  return 0;
};

/** The frontmatter package keys of one `.changeset/*.md` entry. */
export const changesetNamesCli = (entry: string): boolean => {
  const lines = entry.split("\n");
  if (lines.at(0)?.trim() !== CHANGESET_FRONTMATTER_FENCE) {
    return false;
  }
  for (const line of lines.slice(1)) {
    if (line.trim() === CHANGESET_FRONTMATTER_FENCE) {
      return false;
    }
    if (CLI_CHANGESET_KEY.test(line)) {
      return true;
    }
  }
  return false;
};

export type PublishedCli = {
  /** npm's `latest` dist-tag. */
  readonly latest: string;
  /** Every version npm has ever published under the package name. */
  readonly versions: readonly string[];
};

type ClassifyCliReleaseInput = {
  /** The application VERSION being released. */
  readonly version: string;
  /** `packages/cli/package.json` version on the release commit. */
  readonly cliVersion: string;
  /** Pending `.changeset` entries that name the CLI. */
  readonly pendingCliChangesets: readonly string[];
  readonly published: PublishedCli;
};

export type CliReleaseClassification =
  | { readonly status: "prerelease" }
  | {
      readonly status: "pending-changesets";
      readonly changesets: readonly string[];
    }
  | {
      readonly status: "behind-npm";
      readonly cliVersion: string;
      readonly latest: string;
    }
  | { readonly status: "published"; readonly cliVersion: string }
  | {
      readonly status: "coupled";
      readonly cliVersion: string;
      readonly latest: string;
    };

/**
 * The ordering rule. A pending CLI changeset dominates: whatever the versions
 * say, the commit does not carry the CLI that would have to ship with it.
 */
export const classifyCliRelease = ({
  version,
  cliVersion,
  pendingCliChangesets,
  published,
}: ClassifyCliReleaseInput): CliReleaseClassification => {
  if (!STABLE_VERSION_PATTERN.test(version)) {
    return { status: "prerelease" };
  }
  if (pendingCliChangesets.length > 0) {
    return { status: "pending-changesets", changesets: pendingCliChangesets };
  }
  const order = compareStableVersions(cliVersion, published.latest);
  if (order === 0) {
    return { status: "published", cliVersion };
  }
  if (order < 0 || published.versions.includes(cliVersion)) {
    return { status: "behind-npm", cliVersion, latest: published.latest };
  }
  return { status: "coupled", cliVersion, latest: published.latest };
};

/**
 * The generated files that decide whether a CLI can drive a server: the tool
 * catalog and registry it bakes in, the negotiated API contract, and the MCP
 * paths, scopes and error codes. The catalog retains its logical surface name
 * while its generated and newly published data lives in per-capability shards.
 */
const SURFACE_PARTS = [
  "capability-catalog.json",
  "src/generated/registry-snapshot.json",
  "src/generated/api-contract.ts",
  "src/generated/mcp-contract.ts",
] as const;

/** Logical surface names; the catalog is assembled from generated shards. */
export const CLI_CONTRACT_SURFACE_PATHS = SURFACE_PARTS;

export type CliContractSurfacePart = (typeof SURFACE_PARTS)[number];

type SurfacePartSource = {
  readonly kind: "json" | "constants";
  /** Published path (the catalog uses this only for pre-cutover versions). */
  readonly published: string;
};

export const CLI_CONTRACT_SURFACE = {
  "capability-catalog.json": {
    kind: "json",
    published: "capability-catalog.json",
  },
  "src/generated/registry-snapshot.json": {
    kind: "json",
    published: "dist/generated/registry-snapshot.json",
  },
  "src/generated/api-contract.ts": {
    kind: "constants",
    published: "dist/generated/api-contract.js",
  },
  "src/generated/mcp-contract.ts": {
    kind: "constants",
    published: "dist/generated/mcp-contract.js",
  },
} as const satisfies Record<CliContractSurfacePart, SurfacePartSource>;

/** Raw file text per surface part; parsed and canonicalised before comparing. */
export type CliContractSurface = Readonly<
  Record<CliContractSurfacePart, string>
>;

/** Total by construction: a new part in SURFACE_PARTS fails to compile here. */
const mapSurfaceParts = (
  read: (part: CliContractSurfacePart) => string,
): CliContractSurface => ({
  "capability-catalog.json": read("capability-catalog.json"),
  "src/generated/registry-snapshot.json": read(
    "src/generated/registry-snapshot.json",
  ),
  "src/generated/api-contract.ts": read("src/generated/api-contract.ts"),
  "src/generated/mcp-contract.ts": read("src/generated/mcp-contract.ts"),
});

const EXPORT_PREFIX = "export const ";
const AS_CONST = "as const";
const STATEMENT_END = ";";

const isIdentifierStart = (char: string): boolean => /[A-Za-z_$]/u.test(char);
const isIdentifierChar = (char: string): boolean => /[\w$]/u.test(char);
const isWhitespace = (char: string): boolean => /\s/u.test(char);

/**
 * Turns a generated object or array literal into JSON: trailing commas go,
 * bare object keys get quoted. Walks the text once, string-aware, so it stays
 * linear whatever the literal's size.
 */
const literalToJson = (literal: string): string => {
  let json = "";
  let inString = false;
  for (let index = 0; index < literal.length; index += 1) {
    const char = literal.charAt(index);
    if (inString) {
      json += char;
      if (char === "\\") {
        json += literal.charAt(index + 1);
        index += 1;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
      json += char;
      continue;
    }
    if (char === "," || char === "{") {
      let cursor = index + 1;
      while (cursor < literal.length && isWhitespace(literal.charAt(cursor))) {
        cursor += 1;
      }
      const next = literal.charAt(cursor);
      if (char === "," && (next === "]" || next === "}")) {
        continue;
      }
      json += char;
      if (isIdentifierStart(next)) {
        let end = cursor + 1;
        while (end < literal.length && isIdentifierChar(literal.charAt(end))) {
          end += 1;
        }
        let colon = end;
        while (colon < literal.length && isWhitespace(literal.charAt(colon))) {
          colon += 1;
        }
        if (literal.charAt(colon) === ":") {
          json += `${literal.slice(index + 1, cursor)}"${literal.slice(cursor, end)}"`;
          index = end - 1;
        }
      }
      continue;
    }
    json += char;
  }
  return json;
};

/**
 * Reads a generated constants module (TypeScript source or its compiled
 * JavaScript) as data. The generator only emits string, number, array and
 * flat object literals, so each `export const` statement becomes JSON once
 * `as const`, trailing commas and bare keys are gone. Anything else is a
 * generator change this parser must learn about, so it fails loudly.
 */
export const parseGeneratedConstants = (
  source: string,
): Readonly<Record<string, unknown>> => {
  const constants = new Map<string, unknown>();
  const lines = source.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (!line.startsWith(EXPORT_PREFIX)) {
      continue;
    }
    const assignment = line.indexOf("=");
    if (assignment === -1) {
      continue;
    }
    const name = line.slice(EXPORT_PREFIX.length, assignment).trim();
    let statement = line.slice(assignment + 1);
    while (
      !statement.trimEnd().endsWith(STATEMENT_END) &&
      index + 1 < lines.length
    ) {
      index += 1;
      statement += `\n${lines[index] ?? ""}`;
    }
    let literal = statement.trimEnd().slice(0, -STATEMENT_END.length).trim();
    if (literal.endsWith(AS_CONST)) {
      literal = literal.slice(0, -AS_CONST.length).trimEnd();
    }
    try {
      constants.set(name, JSON.parse(literalToJson(literal)) as unknown);
    } catch {
      panic(`generated constant ${name} is not a plain literal: ${literal}`);
    }
  }
  return Object.fromEntries(constants);
};

/** JSON with object keys sorted at every level, so key order never reads as drift. */
export const canonicalJson = (value: unknown): string => {
  if (Array.isArray(value)) {
    return `[${value.map((entry: unknown) => canonicalJson(entry)).join(",")}]`;
  }
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value)
      .toSorted(([a], [b]) => compareCodeUnit(a, b))
      .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value);
};

export const canonicalSurfacePart = (
  part: CliContractSurfacePart,
  text: string,
): string => {
  const { kind } = CLI_CONTRACT_SURFACE[part];
  switch (kind) {
    case "json":
      return canonicalJson(JSON.parse(text) as unknown);
    case "constants":
      return canonicalJson(parseGeneratedConstants(text));
    default: {
      kind satisfies never;
      throw new CliReleaseCouplingError(`Unhandled surface part: ${part}`);
    }
  }
};

type SurfaceComparison = {
  readonly head: CliContractSurface;
  readonly published: CliContractSurface;
};

/** Surface parts that differ; empty when the published CLI matches the commit. */
export const findSurfaceDrift = ({
  head,
  published,
}: SurfaceComparison): readonly CliContractSurfacePart[] =>
  SURFACE_PARTS.filter(
    (part) =>
      canonicalSurfacePart(part, head[part]) !==
      canonicalSurfacePart(part, published[part]),
  );

export type CliReleaseVerdict =
  | { readonly status: "not-a-release"; readonly reason: string }
  | { readonly status: "unchanged"; readonly cliVersion: string }
  | {
      readonly status: "coupled";
      readonly cliVersion: string;
      readonly latest: string;
    }
  | { readonly status: "blocked"; readonly message: string };

/** Versions what main brought into a cut release branch. */
export const REFRESH_COMMAND = "bun run release:maintenance --refresh";

const REMEDY_PENDING = `On the release branch, run \`${REFRESH_COMMAND}\` and commit its files (or revert the changeset); the release pull request's next head becomes the next candidate.`;

export const verdictFromClassification = (
  classification: CliReleaseClassification,
): CliReleaseVerdict => {
  switch (classification.status) {
    case "prerelease":
      return {
        status: "not-a-release",
        reason: "prerelease VERSION; the CLI publishes only from stable tags",
      };
    case "pending-changesets":
      return {
        status: "blocked",
        message: `pending changesets name ${CLI_PACKAGE_NAME} (${classification.changesets.join(", ")}), so the CLI this release needs has no version yet. ${REMEDY_PENDING}`,
      };
    case "behind-npm":
      return {
        status: "blocked",
        message: `the commit carries ${CLI_PACKAGE_NAME}@${classification.cliVersion} but npm's latest is ${classification.latest}; a release must not ship a CLI behind the one users install.`,
      };
    case "published":
      return { status: "unchanged", cliVersion: classification.cliVersion };
    case "coupled":
      return {
        status: "coupled",
        cliVersion: classification.cliVersion,
        latest: classification.latest,
      };
    default: {
      classification satisfies never;
      throw new CliReleaseCouplingError(
        `Unhandled classification: ${String(classification)}`,
      );
    }
  }
};

export const report = (verdict: CliReleaseVerdict): number => {
  switch (verdict.status) {
    case "not-a-release":
      process.stdout.write(
        `cli-release-coupling: skipped, ${verdict.reason}.\n`,
      );
      return 0;
    case "unchanged":
      process.stdout.write(
        `cli-release-coupling: ok, published ${CLI_PACKAGE_NAME}@${verdict.cliVersion} keeps its contract surface on this release.\n`,
      );
      return 0;
    case "coupled":
      process.stdout.write(
        `cli-release-coupling: ok, coupled release; ${CLI_PACKAGE_NAME}@${verdict.cliVersion} publishes after promotion and replaces ${verdict.latest}.\n`,
      );
      return 0;
    case "blocked":
      process.stderr.write(
        `::error::cli-release-coupling: ${verdict.message}\n`,
      );
      return 1;
    default: {
      verdict satisfies never;
      throw new CliReleaseCouplingError(
        `Unhandled verdict: ${String(verdict)}`,
      );
    }
  }
};

type CommandRun = { readonly ok: boolean; readonly stdout: string };

// Remote lookups that stall must fail, so the caller runs the full check.
const REMOTE_TIMEOUT_MS = 60_000;

const run = (
  command: readonly string[],
  cwd: string,
  timeoutMs?: number,
): CommandRun => {
  const result = Bun.spawnSync([...command], {
    cwd,
    stdout: "pipe",
    stderr: "inherit",
    maxBuffer: 64 * 1024 * 1024,
    ...(timeoutMs === undefined ? {} : { timeout: timeoutMs }),
  });
  return { ok: result.exitCode === 0, stdout: result.stdout.toString() };
};

type QueuedPullRequest = { readonly number: string };

const parseQueuedPullRequest = (ref: string): QueuedPullRequest | undefined => {
  const match =
    /^refs\/heads\/gh-readonly-queue\/(?:[A-Za-z0-9_.-]+\/)+pr-([1-9]\d*)-[0-9a-f]{40}$/u.exec(
      ref,
    );
  const number = match?.at(1);
  return number === undefined || match?.at(0) !== ref ? undefined : { number };
};

/** The history this run lands; squash merge groups do not contain the PR head. */
const landedCommit = (): string | undefined => {
  if (process.env["GITHUB_EVENT_NAME"] !== "merge_group") {
    return "HEAD";
  }
  const queued = parseQueuedPullRequest(process.env["GITHUB_REF"] ?? "");
  if (queued === undefined) {
    return undefined;
  }
  const ref = `refs/pull/${queued.number}/head`;
  const remote = run(
    ["git", "ls-remote", "origin", ref],
    REPO_ROOT,
    REMOTE_TIMEOUT_MS,
  );
  const match = /^([0-9a-f]{40})\t([^\s]+)\n?$/u.exec(remote.stdout);
  const commit = match?.at(1);
  if (!remote.ok || commit === undefined || match?.at(2) !== ref) {
    return undefined;
  }
  const local = run(["git", "cat-file", "-e", `${commit}^{commit}`], REPO_ROOT);
  if (!local.ok) {
    const fetched = run(
      ["git", "fetch", "--no-tags", "origin", commit],
      REPO_ROOT,
      REMOTE_TIMEOUT_MS,
    );
    if (!fetched.ok) {
      return undefined;
    }
  }
  return commit;
};

/**
 * The commit `v<version>` names, when that tag exists and the landed history
 * contains it. Any failed lookup returns undefined, so the caller runs the
 * full check.
 */
const releasedTagCommit = (
  version: string,
  landed: string,
): string | undefined => {
  const ref = `refs/tags/v${version}`;
  const local = run(
    ["git", "rev-parse", "--quiet", "--verify", `${ref}^{commit}`],
    REPO_ROOT,
  );
  let commit = local.ok ? local.stdout.trim() : "";
  if (commit === "") {
    // CI checkouts carry no tags; the remote still names them.
    const remote = run(
      ["git", "ls-remote", "origin", `${ref}^{}`, ref],
      REPO_ROOT,
      REMOTE_TIMEOUT_MS,
    );
    const lines = remote.ok ? remote.stdout.trim().split("\n") : [];
    const peeled = lines.find((line) => line.endsWith(`${ref}^{}`));
    commit = (peeled ?? lines.at(0) ?? "").split(/\s+/u).at(0) ?? "";
  }
  if (!/^[0-9a-f]{40}$/u.test(commit)) {
    return undefined;
  }
  const contained = run(
    ["git", "merge-base", "--is-ancestor", commit, landed],
    REPO_ROOT,
  );
  return contained.ok ? commit : undefined;
};

/**
 * Pending changesets that still bump a package, as Changesets reads them:
 * a release commit versions every entry, so on a release head these are
 * entries main brought in after the cut. Empty entries (a cut's
 * `release-vX.Y.Z.md` marker, a hand-prepared release's empty changeset)
 * bump nothing and pass. Only the exact release head is read: a merge
 * result also holds main's later entries, which wait for the next release.
 */
export const readUnversionedChangesets = (root: string): readonly string[] =>
  readdirSync(path.join(root, CHANGESET_DIRECTORY))
    .map((name) => `${CHANGESET_DIRECTORY}/${name}`)
    .filter(isChangesetEntry)
    .filter(
      (entry) =>
        parseChangesetReleases(readFileSync(path.join(root, entry), "utf-8"))
          .length > 0,
    )
    .toSorted();

const readPendingCliChangesets = (root: string): readonly string[] =>
  readdirSync(path.join(root, CHANGESET_DIRECTORY))
    .map((name) => `${CHANGESET_DIRECTORY}/${name}`)
    .filter(isChangesetEntry)
    .filter((entry) =>
      changesetNamesCli(readFileSync(path.join(root, entry), "utf-8")),
    )
    .toSorted();

const readCliVersion = (root: string): string => {
  const manifest: unknown = JSON.parse(
    readFileSync(path.join(root, CLI_DIRECTORY, "package.json"), "utf-8"),
  );
  if (
    typeof manifest !== "object" ||
    manifest === null ||
    !("version" in manifest) ||
    typeof manifest.version !== "string"
  ) {
    return panic(`${CLI_DIRECTORY}/package.json has no string version`);
  }
  return manifest.version;
};

const isStringArray = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string");

const readPublishedCli = (): PublishedCli => {
  const view = run(
    ["npm", "view", CLI_PACKAGE_NAME, "dist-tags.latest", "versions", "--json"],
    REPO_ROOT,
  );
  if (!view.ok) {
    return panic(`npm view ${CLI_PACKAGE_NAME} failed`);
  }
  const parsed: unknown = JSON.parse(view.stdout);
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("dist-tags.latest" in parsed) ||
    typeof parsed["dist-tags.latest"] !== "string" ||
    !("versions" in parsed) ||
    !isStringArray(parsed.versions)
  ) {
    return panic(`npm view ${CLI_PACKAGE_NAME} returned an unexpected shape`);
  }
  return { latest: parsed["dist-tags.latest"], versions: parsed.versions };
};

/** Canonical catalog text assembled from one directory of capability shards. */
export const readCapabilityShards = (directory: string): string => {
  if (!existsSync(directory)) {
    return panic(
      `${directory} is missing: the capability catalog is generated, never committed`,
    );
  }
  const entries = readdirSync(directory)
    .filter((file) => file.endsWith(".json"))
    .toSorted()
    .map((file) => {
      const entry: unknown = JSON.parse(
        readFileSync(path.join(directory, file), "utf-8"),
      );
      if (
        typeof entry !== "object" ||
        entry === null ||
        !("id" in entry) ||
        entry.id !== file.slice(0, -".json".length)
      ) {
        return panic(
          `capability shard ${file} must contain one entry matching its filename`,
        );
      }
      return entry;
    });
  return canonicalJson(entries);
};

const readSurface = (
  root: string,
  locate: (part: CliContractSurfacePart) => string,
  catalog: string,
): CliContractSurface =>
  mapSurfaceParts((part) =>
    part === "capability-catalog.json"
      ? catalog
      : readFileSync(path.join(root, locate(part)), "utf-8"),
  );

/** Reads the head's committed parts and the shards in `catalogDirectory`. */
export const readHeadSurface = (
  root: string,
  catalogDirectory = path.join(root, CLI_DIRECTORY, "capabilities"),
): CliContractSurface =>
  readSurface(
    path.join(root, CLI_DIRECTORY),
    (part) => part,
    readCapabilityShards(catalogDirectory),
  );

/** Derives the head revision's catalog without writing to the checkout. */
const generateHeadCatalog = (root: string): string => {
  const catalog = deriveRevisionCatalog({ repoRoot: root, revision: "HEAD" });
  if (catalog.status === "failed") {
    return panic(
      `${catalog.command} failed, so the head capability catalog cannot be compared`,
    );
  }
  return catalog.directory;
};

/** Published versions before the shard cutover contain the monolithic catalog. */
export const readPublishedPackageSurface = (root: string): CliContractSurface =>
  readSurface(
    root,
    (part) => CLI_CONTRACT_SURFACE[part].published,
    existsSync(path.join(root, "capabilities"))
      ? readCapabilityShards(path.join(root, "capabilities"))
      : readFileSync(path.join(root, "capability-catalog.json"), "utf-8"),
  );

/** Downloads the published tarball and reads the same surface parts from it. */
const readPublishedSurface = (version: string): CliContractSurface => {
  const workDir = mkdtempSync(path.join(tmpdir(), "stella-cli-release-"));
  const pack = run(
    [
      "npm",
      "pack",
      `${CLI_PACKAGE_NAME}@${version}`,
      "--pack-destination",
      workDir,
      "--silent",
    ],
    workDir,
  );
  const tarball = pack.stdout.trim().split("\n").at(-1);
  if (!pack.ok || !tarball) {
    return panic(`npm pack ${CLI_PACKAGE_NAME}@${version} failed`);
  }
  if (!run(["tar", "-xzf", path.join(workDir, tarball)], workDir).ok) {
    return panic(`could not extract ${tarball}`);
  }
  return readPublishedPackageSurface(path.join(workDir, "package"));
};

const readVersionFile = (root: string): string => {
  const file = path.join(root, VERSION_FILE);
  if (!existsSync(file)) {
    return panic(`${VERSION_FILE} file is missing`);
  }
  return readFileSync(file, "utf-8").trim();
};

type Args = { readonly version: string | null; readonly base: string | null };

const parseArgs = (args: readonly string[]): Args => {
  let version: string | null = null;
  let base: string | null = null;
  const argv = args.values();
  for (const flag of argv) {
    const value = argv.next().value;
    if (value === undefined) {
      return panic(`${flag} requires a value`);
    }
    if (flag === "--version") {
      version = value;
    } else if (flag === "--base") {
      base = value;
    } else {
      return panic(`Unknown argument: ${flag}`);
    }
  }
  return { version, base };
};

const main = (args: readonly string[]): number => {
  const { version: versionArg, base } = parseArgs(args);
  const version = versionArg ?? readVersionFile(REPO_ROOT);

  if (base !== null) {
    // CI may fetch a newer base than the merge checkout was built from.
    const mergeBase = run(["git", "merge-base", base, "HEAD"], REPO_ROOT);
    const previous = mergeBase.ok
      ? run(
          ["git", "show", `${mergeBase.stdout.trim()}:${VERSION_FILE}`],
          REPO_ROOT,
        )
      : mergeBase;
    if (previous.ok && previous.stdout.trim() === version) {
      return report({
        status: "not-a-release",
        reason: `${VERSION_FILE} unchanged against ${base}`,
      });
    }
    // A release candidate is tagged from its release pull request's head, and
    // release-tag runs this check on that exact commit. Landing the pull
    // request afterwards releases nothing: the merge result is never tagged.
    const landed = landedCommit();
    const released =
      landed === undefined ? undefined : releasedTagCommit(version, landed);
    // Only the PR head ships. The queue tree can already contain CLI work
    // for the next release, and merging early closes the staging retry path.
    if (
      process.env["GITHUB_EVENT_NAME"] === "merge_group" &&
      STABLE_VERSION_PATTERN.test(version) &&
      (released === undefined || released !== landed)
    ) {
      return report({
        status: "blocked",
        message: `Cannot verify final tag v${version} on the queued PR head. Keep the release PR open for staging and finalization. The tag workflow queues it automatically. If already finalized, check the tag and PR refs.`,
      });
    }
    if (released !== undefined) {
      return report({
        status: "not-a-release",
        reason: `v${version} is already tagged at ${released}, which release-tag checked`,
      });
    }
  }

  // The tag workflow passes no base: it reads the candidate head itself.
  if (base === null && STABLE_VERSION_PATTERN.test(version)) {
    const unversioned = readUnversionedChangesets(REPO_ROOT);
    if (unversioned.length > 0) {
      return report({
        status: "blocked",
        message: `release v${version} holds changesets it did not version (${unversioned.join(", ")}). Run \`${REFRESH_COMMAND}\` on release/v${version} and commit its files.`,
      });
    }
  }

  const classification = classifyCliRelease({
    version,
    cliVersion: readCliVersion(REPO_ROOT),
    pendingCliChangesets: readPendingCliChangesets(REPO_ROOT),
    published: STABLE_VERSION_PATTERN.test(version)
      ? readPublishedCli()
      : { latest: "0.0.0", versions: [] },
  });
  const verdict = verdictFromClassification(classification);
  if (verdict.status !== "unchanged") {
    return report(verdict);
  }

  const drift = findSurfaceDrift({
    head: readHeadSurface(REPO_ROOT, generateHeadCatalog(REPO_ROOT)),
    published: readPublishedSurface(verdict.cliVersion),
  });
  if (drift.length === 0) {
    return report(verdict);
  }
  return report({
    status: "blocked",
    message: `the commit carries ${CLI_PACKAGE_NAME}@${verdict.cliVersion}, the published version, but its contract surface differs from the published tarball (${drift.join(", ")}). Add a changeset so the CLI ships under a new version with this release.`,
  });
};

if (import.meta.main) {
  process.exit(main(process.argv.slice(2)));
}

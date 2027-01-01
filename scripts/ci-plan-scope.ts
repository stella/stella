#!/usr/bin/env bun

import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import { MODEL_CATALOG_INPUTS } from "../packages/scripts/src/generated-files";
import { requiresMalwareScan } from "./check-standalone-lockfiles";
import { ciBrowserScopePredicate } from "./ci-browser-scope";
import {
  directlyChangedSuiteSpecs,
  hostedSuiteSpecs,
  PRODUCTION_JOB,
} from "./ci-browser-suites";
import { type DependencyScope, dependencyScope } from "./ci-dependency-scope";
import {
  requiresDesktopBrowser,
  requiresLandingBuild,
  requiresPackageChecks,
} from "./ci-package-scope";
import {
  ENTRY_SCOPED_OUTPUTS,
  gitIsAncestor,
  narrowToEntry,
  readBranchRules,
  resolveEntryBase,
} from "./ci-queue-entry-scope";
import { cachedForRepository } from "./ci-repository-cache";
import {
  isNonRuntimeSourceFile,
  routeSmokeAffected,
  sourceImportClosure,
} from "./detect-route-smoke-changes";
import { planServiceSuites } from "./detect-service-suite-changes";
import {
  deployAffected,
  type DeployRange,
  INSTALL_SETTINGS,
  installFingerprint,
  isInstallInput,
  isPackageChangelog,
  LANDING_PACKAGE,
  type Lockfile,
  packageClosure,
  parseLockfile,
  WORKSPACE_DEPENDENCY_FIELDS,
} from "./landing-deploy-scope";
import { productionE2eChanged } from "./production-e2e-inputs.mjs";

const TRUE = "true";
const FALSE = "false";
const REPO_ROOT = path.resolve(import.meta.dir, "..");
const PLANNER_ENTRY = "scripts/ci-plan-scope.ts";
const BOTH_PLATFORMS =
  '[{"runner":"ubuntu-24.04-arm","platform":"linux/arm64"},{"runner":"ubuntu-24.04","platform":"linux/amd64"}]';
const ARM_PLATFORM = '[{"runner":"ubuntu-24.04-arm","platform":"linux/arm64"}]';

export const PERIODIC_RELEASE_TYPECHECK_EVENTS = ["schedule"] as const;

export type ChangedFileScopeInput = {
  changedFiles: readonly string[];
  comparisonBase: string;
  scopeUnknown: boolean;
  dependencyScope?: DependencyScope | undefined;
  eventName: string;
  suiteDepth: string;
  heavyOnly: boolean;
  prTitle: string;
  /** An armed pull request proves the queue-only suites at merge-group scope. */
  armed?: boolean;
  /** GitHub's own record that the pull request's head lives in a fork. */
  headRepoFork?: boolean;
  versionChangedInHead?: boolean;
  root?: string | undefined;
};

export type ChangedFileScope = Record<ScopeOutput, string>;

export type ChangedFileScopeDetectors = {
  packageChecks: (
    options: Parameters<typeof requiresPackageChecks>[0],
  ) => unknown;
  landingBuild: (
    options: Parameters<typeof requiresLandingBuild>[0],
  ) => unknown;
  landingDeploy: (range: DeployRange) => unknown;
  desktopBrowser: (
    options: Parameters<typeof requiresDesktopBrowser>[0],
  ) => unknown;
  desktopRustDefinition: (
    options: Parameters<typeof desktopRustDefinitionChanged>[0],
  ) => unknown;
  desktopRustPackages: (
    options: Parameters<typeof desktopRustPackagesChanged>[0],
  ) => unknown;
};

const CI_WORKFLOW = ".github/workflows/ci.yml";
const ROOT_MANIFEST = "package.json";
const DESKTOP_RUST_SCOPE = "needs.ci-plan.outputs.desktop_rust_checks_required";
// Workflow-level keys every job inherits.
const INHERITED_WORKFLOW_KEYS = ["defaults", "env", "permissions"] as const;
/**
 * The root package.json fields the gated jobs read: setup-bun's
 * `bun-version-file` takes Bun's version from `packageManager`, or else
 * `engines.bun`. check:desktop-rust-inputs holds this list to their steps.
 */
export const DESKTOP_RUST_MANIFEST_FIELDS = [
  "packageManager",
  "engines.bun",
] as const;
/**
 * The installed packages the gated jobs load: the desktop transport smoke
 * server runs against the installed node_modules. check:desktop-rust-inputs
 * derives this list and DESKTOP_RUST_WORKSPACES from their import closure
 * and fails until both match.
 */
export const DESKTOP_RUST_PACKAGES = [
  "@stll/time",
  "@tanstack/ai",
  "better-result",
  "valibot",
] as const;
/**
 * The directories of the workspace packages the gated jobs import by name,
 * with the export subpaths they import, and of those whose files import an
 * installed or workspace package; the install links each one's declared
 * dependencies.
 */
export const DESKTOP_RUST_WORKSPACES = {
  "apps/api": [],
  "packages/agent-input": ["./numeric-token"],
  "packages/api-contract": [
    ".",
    "./api-date",
    "./desktop-registry",
    "./desktop-runner",
    "./display-name",
    "./limits",
    "./mime-types",
    "./resource-id",
    "./safe-id",
    "./uuid",
  ],
  "packages/http-wire": ["./fields", "./routes", "./status"],
  "packages/legal-ast": ["./analysis", "./decision-identifier"],
  "packages/runtime-mode": ["."],
  "packages/text-normalize": ["."],
  "packages/uuid-codec": ["."],
} as const;
// The root workspace's directory as the check records it; bun.lock keys it "".
const ROOT_WORKSPACE = ".";
const MANIFEST_FILE = "package.json";
/**
 * The workspace package.json fields that decide how Bun resolves and loads
 * its modules, besides the `exports` entries for the imported subpaths. The
 * jobs run no workspace bin, so `bin` is left out.
 */
const WORKSPACE_MANIFEST_FIELDS = [
  "name",
  "imports",
  "main",
  "module",
  "type",
  "browser",
] as const;
const LOCKFILE = "bun.lock";
const GIT_SHOW_TIMEOUT_MS = 10_000;

class DesktopRustDefinitionError extends Error {
  override name = "DesktopRustDefinitionError";
  readonly _tag = "DesktopRustDefinitionError";
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const parsedWorkflow = (workflowText: string) => {
  const workflow: unknown = Bun.YAML.parse(workflowText);
  if (!isRecord(workflow) || !isRecord(workflow["jobs"])) {
    throw new DesktopRustDefinitionError(`${CI_WORKFLOW} has no jobs`);
  }
  return { workflow, jobs: workflow["jobs"] };
};

// `x['key']` and `x["key"]` index an expression object like `x.key`.
const INDEXED_PROPERTY = /\[\s*(["'])([\w-]+)\1\s*\]/gu;

/** A job's `if`, with indexed properties in dotted form. */
const jobCondition = (job: Record<string, unknown>) => {
  const condition = job["if"];
  return (
    typeof condition === "string" ? condition : JSON.stringify(condition ?? "")
  ).replaceAll(INDEXED_PROPERTY, (_index, _quote, key) => `.${String(key)}`);
};

const gatedJobs = (jobs: Record<string, unknown>) =>
  Object.fromEntries(
    Object.entries(jobs).filter(
      ([, job]) =>
        isRecord(job) && jobCondition(job).includes(DESKTOP_RUST_SCOPE),
    ),
  );

/** The ci.yml jobs whose `if` reads the desktop Rust scope, by name. */
export const desktopRustJobs = (workflowText: string) =>
  gatedJobs(parsedWorkflow(workflowText).jobs);

// JSON with object keys sorted, so key order alone is no change.
const stableJson = (value: unknown): string => {
  if (Array.isArray(value)) {
    return `[${value.map(stableJson).join(",")}]`;
  }
  if (isRecord(value)) {
    const entries = Object.keys(value)
      .toSorted()
      .map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value);
};

/** The value at a dotted field path, or null where the path ends early. */
const fieldAt = (record: Record<string, unknown>, field: string) => {
  let value: unknown = record;
  for (const key of field.split(".")) {
    value = isRecord(value) ? value[key] : undefined;
  }
  return value ?? null;
};

/** A package.json's values at the given fields; throws unless it parses. */
const manifestFieldValues = (
  manifestText: string,
  { file, fields }: { file: string; fields: readonly string[] },
) => {
  const manifest: unknown = JSON.parse(manifestText);
  if (!isRecord(manifest)) {
    throw new DesktopRustDefinitionError(`${file} is not an object`);
  }
  return {
    manifest,
    values: fields.map((field) => fieldAt(manifest, field)),
  };
};

/** What the gated jobs run, as far as ci.yml and package.json define it. */
const desktopRustDefinition = (workflowText: string, manifestText: string) => {
  const { workflow, jobs } = parsedWorkflow(workflowText);
  return stableJson({
    inherited: INHERITED_WORKFLOW_KEYS.map((key) => workflow[key] ?? null),
    jobs: gatedJobs(jobs),
    manifest: manifestFieldValues(manifestText, {
      file: ROOT_MANIFEST,
      fields: DESKTOP_RUST_MANIFEST_FIELDS,
    }).values,
  });
};

type RevisionReader = (revision: string, file: string) => string;

const gitRevisionReader =
  (root: string): RevisionReader =>
  (revision, file) => {
    const result = Bun.spawnSync(["git", "show", `${revision}:${file}`], {
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
      timeout: GIT_SHOW_TIMEOUT_MS,
    });
    if (result.exitCode !== 0 || result.exitedDueToTimeout === true) {
      throw new DesktopRustDefinitionError(
        `git show ${revision}:${file} failed: ${result.stderr.toString().trim()}`,
      );
    }
    return result.stdout.toString();
  };

type DesktopRustDefinitionRange = {
  base: string;
  head: string;
  root?: string | undefined;
  read?: RevisionReader;
};

/**
 * Whether the gated jobs, the workflow settings they inherit, or the
 * package.json fields they read differ between `base` and `head`. Throws
 * when either side cannot be read or parsed, so the planner fails closed.
 */
export const desktopRustDefinitionChanged = ({
  base,
  head,
  root = REPO_ROOT,
  read = gitRevisionReader(root),
}: DesktopRustDefinitionRange) => {
  if (base === "") {
    throw new DesktopRustDefinitionError(
      "no comparison base for the desktop Rust jobs",
    );
  }
  const definition = (revision: string) =>
    desktopRustDefinition(
      read(revision, CI_WORKFLOW),
      read(revision, ROOT_MANIFEST),
    );
  return definition(base) !== definition(head);
};

type DesktopRustWorkspaces = Readonly<Record<string, readonly string[]>>;

type DesktopRustPackagesRange = DesktopRustDefinitionRange & {
  packages?: readonly string[];
  workspaces?: DesktopRustWorkspaces;
};

const EXPORTS_FIELD = "exports";
const EXPORT_ROOT = ".";
const EXPORT_PATTERN = "*";
const EXPORT_FOLDER_SUFFIX = "/";

/** Whether an `exports` key can resolve a subpath. */
const exportKeyMatches = (key: string, subpath: string) => {
  if (key === subpath) {
    return true;
  }
  const star = key.indexOf(EXPORT_PATTERN);
  if (star !== -1) {
    const prefix = key.slice(0, star);
    const suffix = key.slice(star + EXPORT_PATTERN.length);
    return (
      subpath.length >= prefix.length + suffix.length &&
      subpath.startsWith(prefix) &&
      subpath.endsWith(suffix)
    );
  }
  return key.endsWith(EXPORT_FOLDER_SUFFIX) && subpath.startsWith(key);
};

/**
 * The `exports` entries that can resolve each imported subpath. Comparing
 * every candidate, not only the winner, still catches a new, more specific
 * key; an export added for a subpath the jobs never import changes nothing.
 */
const importedExports = (
  manifest: Record<string, unknown>,
  subpaths: readonly string[],
) => {
  const declared = manifest[EXPORTS_FIELD];
  if (declared === undefined) {
    return null;
  }
  const exports =
    isRecord(declared) &&
    Object.keys(declared).some((key) => key.startsWith(EXPORT_ROOT))
      ? declared
      : { [EXPORT_ROOT]: declared };
  return subpaths.toSorted().map((subpath) => [
    subpath,
    Object.entries(exports)
      .filter(([key]) => exportKeyMatches(key, subpath))
      .toSorted(([left], [right]) => (left < right ? -1 : 1)),
  ]);
};

/** A workspace's declared ranges for the loaded packages, by field. */
const loadedRanges = (
  declaring: Record<string, unknown>,
  loaded: ReadonlySet<string>,
) =>
  WORKSPACE_DEPENDENCY_FIELDS.map((field) => {
    const declared = declaring[field];
    return [
      field,
      Object.entries(isRecord(declared) ? declared : {})
        .filter(([dependency]) => loaded.has(dependency))
        .toSorted(([left], [right]) => (left < right ? -1 : 1)),
    ];
  });

type LoadedWorkspacesOptions = {
  lock: Lockfile;
  workspaces: DesktopRustWorkspaces;
  packages: readonly string[];
  manifestText: (file: string) => string;
};

/**
 * Each loaded workspace's lockfile entry, which places it; its declared
 * ranges for the loaded packages, in bun.lock and in its package.json, which
 * pick the copy it links; and the package.json fields and imported exports
 * that decide how its modules resolve. Ranges for packages the jobs never
 * load are left out:
 * following a workspace's whole dependency tree would select the jobs on
 * nearly every lockfile change. Throws when a workspace is missing or its
 * package.json does not parse, so the planner fails closed.
 */
const loadedWorkspaceEntries = ({
  lock,
  workspaces,
  packages,
  manifestText,
}: LoadedWorkspacesOptions) => {
  const sections = Object.entries(workspaces).map(([directory, subpaths]) => {
    const workspace =
      lock.workspaces[directory === ROOT_WORKSPACE ? "" : directory];
    const name = workspace?.["name"];
    if (workspace === undefined || typeof name !== "string") {
      throw new DesktopRustDefinitionError(
        `${LOCKFILE} has no named workspace in ${directory}`,
      );
    }
    return { directory, subpaths, workspace, name };
  });
  const loaded = new Set([...packages, ...sections.map(({ name }) => name)]);
  return sections.map(({ directory, subpaths, workspace, name }) => {
    const file = path.posix.join(directory, MANIFEST_FILE);
    const { manifest, values } = manifestFieldValues(manifestText(file), {
      file,
      fields: WORKSPACE_MANIFEST_FIELDS,
    });
    return [
      directory,
      lock.packages[name] ?? null,
      loadedRanges(workspace, loaded),
      values,
      importedExports(manifest, subpaths),
      loadedRanges(manifest, loaded),
    ];
  });
};

/**
 * Whether the lockfile resolves anything the gated jobs load differently
 * between `base` and `head`: every installed copy of DESKTOP_RUST_PACKAGES,
 * what those resolve to, their patches and install-script trust, and what
 * bun.lock and package.json say of DESKTOP_RUST_WORKSPACES. Throws when a
 * side cannot be read or parsed, or lacks a listed package or workspace, so
 * the planner fails closed.
 */
export const desktopRustPackagesChanged = ({
  base,
  head,
  root = REPO_ROOT,
  read = gitRevisionReader(root),
  packages = DESKTOP_RUST_PACKAGES,
  workspaces = DESKTOP_RUST_WORKSPACES,
}: DesktopRustPackagesRange) => {
  if (base === "") {
    throw new DesktopRustDefinitionError(
      "no comparison base for the desktop Rust packages",
    );
  }
  const fingerprint = (revision: string) => {
    const lock = parseLockfile(Bun.JSONC.parse(read(revision, LOCKFILE)));
    if (lock === undefined) {
      throw new DesktopRustDefinitionError(
        `${LOCKFILE} at ${revision} has no workspaces or packages`,
      );
    }
    const closure = packageClosure(lock, packages);
    if (closure.type === "missing") {
      throw new DesktopRustDefinitionError(
        `${LOCKFILE} at ${revision} installs no ${closure.names.join(", ")}`,
      );
    }
    return JSON.stringify([
      installFingerprint({
        lock,
        closure: closure.closure,
        patchContents: (patchPath) => read(revision, patchPath),
      }),
      loadedWorkspaceEntries({
        lock,
        workspaces,
        packages,
        manifestText: (file) => read(revision, file),
      }),
    ]);
  };
  return fingerprint(base) !== fingerprint(head);
};

export const DEFAULT_DETECTORS = {
  packageChecks: requiresPackageChecks,
  landingBuild: requiresLandingBuild,
  landingDeploy: (range) =>
    deployAffected({ ...range, packageName: LANDING_PACKAGE }),
  desktopBrowser: requiresDesktopBrowser,
  desktopRustDefinition: desktopRustDefinitionChanged,
  desktopRustPackages: desktopRustPackagesChanged,
} satisfies ChangedFileScopeDetectors;

const widenScope = (message: string) => {
  console.log(`::warning title=Changed-file scope::${message}`);
};

const reportDetectorCrash = (name: string, error: unknown) => {
  console.log(
    `::error title=Changed-file scope detector::kind=infra class=scope-detector detector=${JSON.stringify(name)} error=${JSON.stringify(String(error))}`,
  );
};

class MigrationDetectorError extends Error {
  override name = "MigrationDetectorError";
  readonly _tag = "MigrationDetectorError";
}

// A detector that throws or answers a non-boolean cannot prove a scope
// unaffected, so its checks run and the run says why. The planner runs before
// the dependency install, so this boundary catches without better-result.
const failClosedDetector = (name: string, detect: () => unknown) => {
  try {
    const answer = detect();
    if (typeof answer === "boolean") {
      return answer;
    }
    widenScope(
      `${name} detector failed (a non-boolean answer); running its checks`,
    );
  } catch (error) {
    reportDetectorCrash(name, error);
    widenScope(
      `${name} detector failed (${String(error)}); running its checks`,
    );
  }
  return true;
};

// The migration checks share their path predicate with the security workflow
// detector, so one script decides both.
const migrationsChanged = (files: readonly string[], root = REPO_ROOT) => {
  const result = Bun.spawnSync(
    [
      "bash",
      "scripts/detect-security-workflow-changes.sh",
      "migrations",
      "--files",
      ...files,
    ],
    { cwd: root, stdout: "pipe", stderr: "pipe" },
  );
  const answer = result.stdout.toString().trim();
  if (result.exitCode !== 0) {
    throw new MigrationDetectorError(
      `migration detector exited ${String(result.exitCode)}: ${result.stderr.toString().trim()}`,
    );
  }
  if (answer !== TRUE && answer !== FALSE) {
    throw new MigrationDetectorError(
      `migration detector returned ${JSON.stringify(answer)}`,
    );
  }
  return answer === TRUE;
};

// A service-suite detector failure cannot prove any suite unaffected.
export const failClosedServiceSuites = (
  files: readonly string[],
  root: string | undefined,
  detect = planServiceSuites,
) => {
  try {
    return detect(files, root, REPO_ROOT);
  } catch (error) {
    reportDetectorCrash("service suite", error);
    widenScope(
      `service suite detector failed (${String(error)}); running every service suite`,
    );
    return {
      postgres: true,
      corpus: true,
      valkey: true,
      collab: true,
      devSeed: true,
    };
  }
};

const bool = String;
const compiledShellPatterns = new Map<string, RegExp>();
const shellPattern = (pattern: string) => {
  const cached = compiledShellPatterns.get(pattern);
  if (cached !== undefined) {
    return cached;
  }
  const compiled = new RegExp(
    `^${pattern
      .replace(/[.+^${}()|[\]\\]/gu, "\\$&")
      .replaceAll("*", ".*")
      .replaceAll("?", ".")}$`,
    // Bash case wildcards match every character, newlines included.
    "su",
  );
  compiledShellPatterns.set(pattern, compiled);
  return compiled;
};
const matches = (file: string, patterns: readonly string[]) =>
  patterns.some((pattern) => shellPattern(pattern).test(file));
const anyMatches = (files: readonly string[], patterns: readonly string[]) =>
  files.some((file) => matches(file, patterns));

const CI_REGISTRY_INPUTS = [
  "scripts/ci-service-images.ts",
  "scripts/ci-service-images.json",
  "packages/scripts/src/git-tracked-paths.ts",
  "scripts/docker-login-action.ts",
  "scripts/registry-retry.ts",
];

export const LEGAL_ATLAS_IMAGE_INPUTS = [
  "apps/legal-atlas-runner/*",
  "apps/api/*",
  "apps/*/package.json",
  "packages/*",
  "patches/*",
  "bun.lock",
  "bunfig.toml",
  "package.json",
  ".npmrc",
  "turbo.json",
  "scripts/pull-base-images.sh",
  ...CI_REGISTRY_INPUTS,
  "scripts/retry.sh",
  "scripts/legal-atlas-image-scope*",
  "scripts/docker-source-closure*",
  "scripts/generated-imports*",
  "scripts/generated-files*",
  "scripts/install-free-ci*",
  "scripts/ci-job-classification/checkout-actions.ts",
  ".dockerignore",
  ".github/workflows/ci.yml",
] as const;

export const MODEL_CATALOG_DRIFT_INPUTS = MODEL_CATALOG_INPUTS;

export const ROUTE_TREE_INPUTS = [
  "apps/web/src/routes/*",
  "apps/web/vite.config.ts",
  "apps/web/route-tree.config.ts",
  "apps/web/scripts/route-template-manifest.ts",
  "apps/web/scripts/generate-route-tree.ts",
  "apps/web/package.json",
  "apps/web/src/routeTree.gen.ts",
  "apps/web/src/route-templates.gen.ts",
  "packages/scripts/src/prepared-generated-sources.ts",
  "packages/scripts/src/generated-input-identity.ts",
  "packages/scripts/src/git-tracked-paths.ts",
  "packages/scripts/src/generated-files.ts",
  "scripts/generated-files.ts",
  "bun.lock",
] as const;

export const STACK_REDACTION_BROWSER_INPUTS = [
  "apps/web/src/lib/analytics/posthog.ts",
  "apps/web/src/lib/analytics/stack-redaction.ts",
  "apps/web/src/lib/analytics/error-diagnostics.ts",
  "apps/web/e2e/stack-redaction/*",
  "apps/web/e2e/playwright.stack-redaction.config.ts",
  "apps/web/e2e/tsconfig.json",
  "apps/web/tsconfig.json",
  "apps/web/package.json",
  "scripts/retry.sh",
  ".github/actions/setup-playwright/*",
  "bunfig.toml",
  "package.json",
  "bun.lock",
  ".npmrc",
  ".github/workflows/ci.yml",
] as const;

const RUST_SETUP_INPUTS = [
  ".github/actions/setup-rust/*",
  "scripts/retry.sh",
] as const;

export const DESKTOP_WINDOWS_DRY_RUN_INPUTS = [
  "VERSION",
  "apps/desktop/*",
  "packages/agent-engine/package.json",
  "packages/agent-engine/scripts/build-sidecar.ts",
  "apps/desktop/scripts/build-pkcs11-helper.ts",
  "scripts/desktop-*",
  "scripts/*tauri*",
  "scripts/detect-desktop-*",
  "scripts/check-desktop-*",
  "scripts/ci-windows-dry-run-*",
  "scripts/wasm-*",
  "scripts/test-wasm-offline.sh",
  "scripts/ci-install*",
  "scripts/build-updater-manifest.sh",
  "scripts/promote-desktop-release.sh",
  "scripts/release-channel.sh",
  "scripts/rename-desktop-artifacts.sh",
  "scripts/check-api-deployment.ts",
  "scripts/check-release-publication-source.sh",
  "scripts/gh-retry.sh",
  ...RUST_SETUP_INPUTS,
  "scripts/build-desktop-dmg.sh",
  ".github/actions/desktop-windows-build/*",
  ".github/workflows/release-desktop.yml",
  ".github/workflows/ci.yml",
  "package.json",
  "bun.lock",
] as const;

/** The coarse legal-atlas image scope; pull requests narrow it by closure. */
export const legalAtlasImageSelected = (files: readonly string[]) =>
  anyMatches(files, LEGAL_ATLAS_IMAGE_INPUTS);

const commonE2e = [
  ".github/actions/ci-install/*",
  "scripts/ci-install.ts",
  "scripts/ci-install-store.ts",
  ".github/actions/setup-e2e-stack/*",
  ".github/actions/setup-production-e2e/*",
  ".github/actions/build-e2e-web/*",
  ".github/actions/setup-playwright/*",
  ".github/actions/marketing-capture/*",
  ".github/workflows/ci.yml",
  ".github/workflows/marketing-screenshots.yml",
  "scripts/detect-e2e-changes.sh",
  "bun.lock",
  "package.json",
  "patches/*",
] as const;
const e2eRequired = (scope: "core" | "landing", files: readonly string[]) => {
  if (anyMatches(files, commonE2e)) {
    return true;
  }
  if (scope === "core") {
    return files.some(
      (file) =>
        !matches(file, [
          "apps/web/e2e/marketing/*",
          "apps/web/e2e/playwright.marketing.config.ts",
          "packages/playwright-tools/*",
        ]) &&
        matches(file, [
          ".github/actions/prepare-network-baseline/*",
          "scripts/network-baseline-*",
          "apps/api/*",
          "apps/web/*",
          "packages/*",
          "docker-compose.yml",
        ]),
    );
  }
  return anyMatches(files, [
    "apps/landing/*",
    "packages/playwright-tools/*",
    "packages/ui/*",
    "packages/anonymize-*",
    "packages/locales/*",
  ]);
};

/**
 * Changes that select the desktop Rust jobs: the crate, files it embeds from
 * outside, and everything those jobs run. check:desktop-rust-inputs holds
 * every embed, and every file the jobs reach through scripts, local actions
 * and imports, to this list.
 */
const DESKTOP_RUST_INPUTS = [
  ...INSTALL_SETTINGS,
  ".github/actions/cargo-deny/*",
  ".github/actions/ci-install/*",
  ".github/actions/ci-store-save/*",
  ".github/actions/setup-vulkan-sdk/*",
  "apps/desktop/rust-toolchain.toml",
  "apps/desktop/src-tauri/*",
  "apps/desktop/fixtures/*",
  "apps/desktop/docs/activity-data-map.gen.md",
  "apps/desktop/src/i18n/langs/*",
  "apps/desktop/src/activity/preview-apps.json",
  "apps/desktop/src/activity/password-managers.json",
  "apps/desktop/src/activity/detail-scrub.json",
  "apps/desktop/src/shared/key-names.json",
  "apps/desktop/src/clipboard/clipboard-types.ts",
  "apps/desktop/src/mainview/settings-pages.ts",
  "packages/api-contract/src/desktop-account-link.fixtures.json",
  "packages/api-contract/src/desktop-account-policy.json",
  "packages/api-contract/src/desktop-dictation-cleanup.fixture.json",
  "packages/api-contract/src/desktop-dictation-cleanup.json",
  "packages/api-contract/src/desktop-dictation-cleanup.plausibility.json",
  "packages/api-contract/src/desktop-dictation-transcription.json",
  "packages/api-contract/src/dictation-learned-fixes.json",
  "packages/api-contract/src/dictation-custom-words.json",
  "packages/transcript/src/spelling.fixtures.json",
  "packages/transcript/src/corrections.fixtures.json",
  "packages/transcript/src/citations.rules.json",
  "packages/transcript/src/citations.fixtures.json",
  "packages/transcript/src/join.fixtures.json",
  "packages/api-contract/src/desktop-feature-access.json",
  "packages/api-contract/src/desktop-handoff.ts",
  "packages/api-contract/src/desktop-presence-policy.json",
  "packages/api-contract/src/desktop-presence-request.fixture.json",
  "packages/api-contract/src/desktop-presence-answer.fixture.json",
  "packages/api-contract/src/desktop-update-feed.json",
  "packages/api-contract/src/desktop-runner.fixtures.json",
  "packages/agent-engine/src/sidecar/protocol.fixtures.json",
  "packages/api-contract/src/desktop-edit-file-types.ts",
  "packages/api-contract/src/desktop-edit-responses.fixtures.json",
  "packages/api-contract/src/desktop-link-key.ts",
  "packages/api-contract/src/desktop-registry.ts",
  "packages/api-contract/src/desktop-rpc.gen.ts",
  "packages/api-contract/src/chat-local-run-step-content.fixtures.json",
  "packages/ui/generated/outcome-page.*.gen.html",
  "apps/api/scripts/desktop-registry-transport-smoke-server.ts",
  "packages/http-wire/src/fields.ts",
  "packages/http-wire/src/routes.ts",
  "packages/http-wire/src/status.ts",
  "apps/api/src/http/app.ts",
  "apps/api/src/http/context.ts",
  "apps/api/src/http/errors.ts",
  "apps/api/src/http/input.ts",
  "apps/api/src/http/request-body.ts",
  "apps/api/src/http/respond.ts",
  "apps/api/src/http/route-effect-probe.ts",
  "apps/api/src/http/route.ts",
  "apps/api/src/http/status.ts",
  "apps/api/src/http/websocket.ts",
  "apps/api/src/lib/branded-types.ts",
  "apps/api/src/lib/business-registries/desktop/config.ts",
  "apps/api/src/lib/business-registries/desktop/request-contract.ts",
  "apps/api/src/lib/custom-schema.ts",
  "apps/api/src/lib/deployment-feature-route.ts",
  "apps/api/src/lib/deployment-feature.ts",
  "apps/api/src/lib/feature-access/deployment-flag-binding.ts",
  "apps/api/src/lib/json-schema/utf8-byte-length.ts",
  "apps/api/src/lib/rate-limit/budget-config.ts",
  "apps/api/src/runtime-mode.ts",
  "packages/agent-input/src/numeric-token.ts",
  "packages/api-contract/src/agenda.ts",
  "packages/api-contract/src/agent-harness.ts",
  "packages/api-contract/src/agent-skills.ts",
  "packages/api-contract/src/ai-cell-settlement.ts",
  "packages/api-contract/src/ai-decision-provider.ts",
  "packages/api-contract/src/ai-errors.ts",
  "packages/api-contract/src/api-date.ts",
  "packages/api-contract/src/api-version.ts",
  "packages/api-contract/src/billing.ts",
  "packages/api-contract/src/browser-control-codes.ts",
  "packages/api-contract/src/browser-control.ts",
  "packages/api-contract/src/browser-site-grants.ts",
  "packages/api-contract/src/refusal-constants.ts",
  "packages/api-contract/src/browser-step-gate.ts",
  "packages/api-contract/src/business-registries.ts",
  "packages/api-contract/src/case-law-analysis-codes.ts",
  "packages/api-contract/src/case-law-analysis.ts",
  "packages/api-contract/src/case-law-research.ts",
  "packages/api-contract/src/chat-agent-permission-subject.ts",
  "packages/api-contract/src/chat-agent-permissions.ts",
  "packages/api-contract/src/chat-cell-citation.ts",
  "packages/api-contract/src/chat-corpus-scope.ts",
  "packages/api-contract/src/chat-decision-passage-link.ts",
  "packages/api-contract/src/chat-edit.ts",
  "packages/api-contract/src/chat-local-run-step-output.ts",
  "packages/api-contract/src/chat-local-run-tool.ts",
  "packages/api-contract/src/chat-references.ts",
  "packages/api-contract/src/chat-source-citations.ts",
  "packages/api-contract/src/chat-source-scope.ts",
  "packages/api-contract/src/chat-tool-policy.ts",
  "packages/api-contract/src/chat-ui-resources.ts",
  "packages/api-contract/src/chat.ts",
  "packages/api-contract/src/contact-import-labeled.ts",
  "packages/api-contract/src/contact-import.ts",
  "packages/api-contract/src/currency-code.ts",
  "packages/api-contract/src/decision-paragraph-range.ts",
  "packages/api-contract/src/decision-ruling-identity.ts",
  "packages/api-contract/src/desktop-presence.ts",
  "packages/api-contract/src/desktop-runner-answers.ts",
  "packages/api-contract/src/desktop-runner-stored.ts",
  "packages/api-contract/src/desktop-runner.ts",
  "packages/api-contract/src/display-name.ts",
  "packages/api-contract/src/document-properties.ts",
  "packages/api-contract/src/document-reference.ts",
  "packages/api-contract/src/document-version-upload.ts",
  "packages/api-contract/src/email-citations.ts",
  "packages/api-contract/src/entity-find.ts",
  "packages/api-contract/src/entity-kinds.ts",
  "packages/api-contract/src/entity-options.ts",
  "packages/api-contract/src/error.ts",
  "packages/api-contract/src/file-comparison.ts",
  "packages/api-contract/src/flow-status.ts",
  "packages/api-contract/src/folio-collab-codes.ts",
  "packages/api-contract/src/folio-collab.ts",
  "packages/api-contract/src/generated-visual.ts",
  "packages/api-contract/src/guide-progress.ts",
  "packages/api-contract/src/index.ts",
  "packages/api-contract/src/legal-reader-annotations.ts",
  "packages/api-contract/src/limits.ts",
  "packages/api-contract/src/local-run-network.ts",
  "packages/api-contract/src/matter-reference.ts",
  "packages/api-contract/src/matter-visibility.ts",
  "packages/api-contract/src/mcp-chat-tool-policy.gen.ts",
  "packages/api-contract/src/mcp.ts",
  "packages/api-contract/src/mime-types.ts",
  "packages/api-contract/src/ocr-export.ts",
  "packages/api-contract/src/office-citations.ts",
  "packages/api-contract/src/party-identifiers.ts",
  "packages/api-contract/src/property-sort.ts",
  "packages/api-contract/src/public-country-capability-codes.ts",
  "packages/api-contract/src/public-country-capability.ts",
  "packages/api-contract/src/realtime-events.ts",
  "packages/api-contract/src/resource-id.ts",
  "packages/api-contract/src/resource-link.ts",
  "packages/api-contract/src/resource-ref.ts",
  "packages/api-contract/src/review-flags.ts",
  "packages/api-contract/src/rfc3986.ts",
  "packages/api-contract/src/safe-id.ts",
  "packages/api-contract/src/saved-search.ts",
  "packages/api-contract/src/search.ts",
  "packages/api-contract/src/seller-profile-fields.ts",
  "packages/api-contract/src/stella-mcp-app.ts",
  "packages/api-contract/src/template-fill-headers.ts",
  "packages/api-contract/src/uuid.ts",
  "packages/api-contract/src/vat-rate-presets.ts",
  "packages/api-contract/src/view-layout.ts",
  "packages/api-contract/src/visual-preview.ts",
  "packages/api-contract/src/visual-sandbox.ts",
  "packages/api-contract/src/visual-theme.ts",
  "packages/api-contract/src/workspace-contacts.ts",
  "packages/legal-ast/src/analysis.ts",
  "packages/legal-ast/src/decision-identifier.ts",
  "packages/legal-ast/src/text-sanitize.ts",
  "packages/runtime-mode/src/index.ts",
  "packages/runtime-mode/src/secret-examples.generated.ts",
  "packages/scripts/src/child-exit-status.ts",
  "packages/sha256/src/bun.ts",
  "packages/sha256/src/node.ts",
  "packages/text-normalize/src/arabic.ts",
  "packages/text-normalize/src/ascii-fold-table.ts",
  "packages/text-normalize/src/ascii-fold.ts",
  "packages/text-normalize/src/court-words.ts",
  "packages/text-normalize/src/diacritics.ts",
  "packages/text-normalize/src/escape-regexp.ts",
  "packages/text-normalize/src/index.ts",
  "packages/text-normalize/src/letter-spacing.ts",
  "packages/text-normalize/src/normalize.ts",
  "packages/text-normalize/src/numeric-indices.ts",
  "packages/text-normalize/src/search-match.ts",
  "packages/text-normalize/src/slug.ts",
  "packages/text-normalize/src/unicode.ts",
  "packages/uuid-codec/src/index.ts",
  "scripts/ci-install-store.ts",
  "scripts/ci-install.ts",
  "scripts/ci-store-save.ts",
  "scripts/ci/desktop-license-audit.sh",
  "scripts/ci/install-signing-test-certs.ps1",
  "scripts/ci/name-unfinished-tests.sh",
  "scripts/ci/remove-signing-test-certs.ps1",
  "scripts/ci/require-passed-tests.sh",
  "scripts/ci/smoke-desktop-transport.sh",
  "scripts/ci/vulkan-sdk.sh",
  "scripts/env-dependency-readers.ts",
  ...RUST_SETUP_INPUTS,
  "scripts/rust-source-mask.ts",
  "scripts/source-line-number.ts",
];

export const desktopRustRequired = (files: readonly string[]) =>
  anyMatches(files, DESKTOP_RUST_INPUTS);

// Non-packaging desktop files (unit/e2e tests, locale JSONs, i18n baselines)
// are validated by fast JS/i18n checks and do not need a 23-minute Windows
// MSVC dry-run build.
const isDesktopWindowsDryRunExcluded = (file: string): boolean =>
  /\.mdx?$/u.test(file) ||
  file.startsWith("apps/desktop/tests/") ||
  file.startsWith("apps/desktop/e2e/") ||
  file.startsWith("apps/desktop/src/i18n/langs/") ||
  file === "apps/desktop/src/i18n/i18n-check-baseline.json" ||
  file === "apps/desktop/src/i18n/i18n-lint-baseline.json" ||
  file === "apps/desktop/src/i18n/i18n-source-lock.json";

const matchesDesktopWindowsDryRunInput = (file: string): boolean =>
  !isDesktopWindowsDryRunExcluded(file) &&
  matches(file, DESKTOP_WINDOWS_DRY_RUN_INPUTS);

const wideScope = (input: ChangedFileScopeInput): Record<string, string> => {
  const full = input.suiteDepth === "full";
  const desktopWindowsDryRun =
    input.eventName !== "merge_group" ||
    input.scopeUnknown ||
    input.changedFiles.some(matchesDesktopWindowsDryRunInput);
  const releaseTypecheck =
    input.heavyOnly &&
    (PERIODIC_RELEASE_TYPECHECK_EVENTS.some(
      (event) => event === input.eventName,
    ) ||
      input.versionChangedInHead === true);
  return {
    api_scope_unknown: bool(input.scopeUnknown),
    changed_files: JSON.stringify(input.changedFiles),
    comparison_base: input.comparisonBase,
    route_smoke_required: bool(
      input.eventName === "pull_request" ||
        input.eventName === "merge_group" ||
        input.heavyOnly,
    ),
    agent_sandbox_docker_required: TRUE,
    api_image_deps_required: TRUE,
    docker_checks_required: TRUE,
    docker_checks_pr_required: TRUE,
    api_image_platforms: BOTH_PLATFORMS,
    api_image_smoke_required: TRUE,
    postgres_suites_required: TRUE,
    dev_seed_required: TRUE,
    corpus_suites_required: TRUE,
    valkey_suites_required: TRUE,
    collaboration_suite_required: TRUE,
    service_suites_pr_required: TRUE,
    collab_redis_required: TRUE,
    desktop_rust_checks_required: TRUE,
    desktop_browser_required: TRUE,
    ci_browser_scope_required: TRUE,
    e2e_core_required: TRUE,
    e2e_production_required: bool(full),
    e2e_landing_required: TRUE,
    fix_tests_on_base_required: FALSE,
    // e2e-landing is planned here at every depth and builds the landing site
    // itself, so a separate landing build only repeats it.
    landing_build_required: FALSE,
    legal_atlas_image_required: TRUE,
    legal_atlas_image_pr_required: TRUE,
    dependency_malware_required: TRUE,
    // The dependency jobs run only for pull requests and merge groups.
    dependency_changes_required: bool(
      input.eventName === "pull_request" || input.eventName === "merge_group",
    ),
    lockfile_ages_required: FALSE,
    database_migrations_required: TRUE,
    migration_rehearsal_required: TRUE,
    mobile_build_required: TRUE,
    android_configure_required: TRUE,
    model_catalog_drift_required: TRUE,
    package_checks_required: TRUE,
    docs_checks_required: FALSE,
    docs_changed_files: "[]",
    published_exports_required: TRUE,
    release_typecheck_required: bool(releaseTypecheck),
    route_tree_required: TRUE,
    scan_engine_wasm_required: TRUE,
    stack_redaction_browsers_required: TRUE,
    web_api_types_required: TRUE,
    web_build_required: TRUE,
    web_image_smoke_required: TRUE,
    windows_scripts_required: TRUE,
    windows_cli_required: TRUE,
    windows_installer_required: TRUE,
    desktop_windows_dry_run_required: bool(desktopWindowsDryRun),
  };
};

// Every check is selected by this module and the modules it imports, so a
// change to any of them cannot be scoped by the planner's own answer.
const plannerClosures = new Map<string, ReadonlySet<string>>();
const WIDE_OWNED_OUTPUTS: ReadonlySet<ScopeOutput> = new Set([
  "api_image_platforms",
  "landing_build_required",
] as const satisfies readonly ScopeOutput[]);
const plannerChanged = ({
  changedFiles,
  root = REPO_ROOT,
}: ChangedFileScopeInput) => {
  const planner = cachedForRepository(
    plannerClosures,
    { root, key: root },
    () => sourceImportClosure([PLANNER_ENTRY], root),
  );
  return changedFiles.some((file) => planner.has(file));
};

type DetectedScopeOptions = {
  input: ChangedFileScopeInput;
  files: readonly string[];
  detectors: ChangedFileScopeDetectors;
};

// The jobs' inputs select them by path; a ci.yml or package.json change
// selects them only when it changes what those jobs run, and an install
// input or a workspace package.json only when it changes a package they
// load or how it resolves.
const desktopRustSelected = ({
  input,
  files,
  detectors,
}: DetectedScopeOptions) => {
  const range = {
    base: input.comparisonBase,
    head: "HEAD",
    root: input.root,
  };
  return (
    desktopRustRequired(files) ||
    (files.some((file) => file === CI_WORKFLOW || file === ROOT_MANIFEST) &&
      failClosedDetector("desktop Rust definition", () =>
        detectors.desktopRustDefinition(range),
      )) ||
    (files.some(
      (file) =>
        isInstallInput(file) || path.posix.basename(file) === MANIFEST_FILE,
    ) &&
      failClosedDetector("desktop Rust packages", () =>
        detectors.desktopRustPackages(range),
      ))
  );
};

const deriveScopeFacts = (
  input: ChangedFileScopeInput,
  detectors: ChangedFileScopeDetectors,
) => {
  if (
    input.eventName === "workflow_dispatch" ||
    input.scopeUnknown ||
    input.heavyOnly
  ) {
    return { type: "override", outputs: wideScope(input) } as const;
  }
  const files = input.changedFiles;
  if (files.length === 0) {
    const api = bool(input.suiteDepth === "full");
    return {
      type: "override",
      outputs: {
        api_scope_unknown: FALSE,
        changed_files: JSON.stringify(files),
        comparison_base: input.comparisonBase,
        agent_sandbox_docker_required: FALSE,
        api_image_deps_required: FALSE,
        docker_checks_required: FALSE,
        docker_checks_pr_required: FALSE,
        api_image_platforms: "[]",
        api_image_smoke_required: FALSE,
        postgres_suites_required: api,
        dev_seed_required: api,
        corpus_suites_required: api,
        valkey_suites_required: api,
        collaboration_suite_required: FALSE,
        service_suites_pr_required: FALSE,
        collab_redis_required: FALSE,
        desktop_rust_checks_required: FALSE,
        desktop_browser_required: FALSE,
        ci_browser_scope_required: FALSE,
        e2e_core_required: FALSE,
        e2e_production_required: FALSE,
        e2e_landing_required: FALSE,
        fix_tests_on_base_required: FALSE,
        landing_build_required: FALSE,
        legal_atlas_image_required: FALSE,
        legal_atlas_image_pr_required: FALSE,
        dependency_malware_required: FALSE,
        dependency_changes_required: FALSE,
        lockfile_ages_required: FALSE,
        database_migrations_required: FALSE,
        migration_rehearsal_required: FALSE,
        mobile_build_required: FALSE,
        android_configure_required: FALSE,
        model_catalog_drift_required: FALSE,
        package_checks_required: TRUE,
        docs_checks_required: FALSE,
        docs_changed_files: "[]",
        published_exports_required: FALSE,
        release_typecheck_required: FALSE,
        route_smoke_required: FALSE,
        route_tree_required: FALSE,
        scan_engine_wasm_required: FALSE,
        stack_redaction_browsers_required: FALSE,
        web_api_types_required: FALSE,
        web_build_required: FALSE,
        web_image_smoke_required: FALSE,
        windows_scripts_required: FALSE,
        windows_cli_required: FALSE,
        windows_installer_required: FALSE,
        desktop_windows_dry_run_required: FALSE,
      },
    } as const;
  }
  return {
    ...deriveNormalScopeFacts(input, detectors),
    desktopRust: desktopRustSelected({ input, files, detectors }),
  };
};

// The site also reads every workspace it depends on, transitively, and the
// external packages they resolve to; the deploy scope owns that graph.
const landingE2eRequired = ({
  input,
  files,
  detectors,
}: DetectedScopeOptions) =>
  e2eRequired("landing", files) ||
  failClosedDetector("landing deploy", () =>
    detectors.landingDeploy({ base: input.comparisonBase, head: "HEAD" }),
  );

const packageScopeFacts = (
  input: ChangedFileScopeInput,
  detectors: ChangedFileScopeDetectors,
) => {
  const root = input.root;
  const { changedFiles, dependencyScope: resolved } = input;
  const dependencyFiles =
    resolved?.type === "dev-tooling" || resolved?.type === "runtime"
      ? resolved.files
      : undefined;
  const packageFiles = dependencyFiles ?? changedFiles;
  const dependencyClass = resolved?.type ?? "none";
  let packageChecks = true;
  if (
    dependencyClass !== "dev-tooling" &&
    ["pull_request", "merge_group"].includes(input.eventName)
  ) {
    packageChecks = failClosedDetector("package checks", () =>
      detectors.packageChecks({ changed: packageFiles, root }),
    );
  }
  const docs = packageChecks
    ? []
    : changedFiles.filter((file) => /\.mdx?$/u.test(file));
  // Broad package globs describe source inputs. Keep each release note in
  // scope if its own readers need package checks, even in a mixed diff.
  const files = changedFiles.filter(
    (file) =>
      !isPackageChangelog(file) ||
      (packageChecks &&
        failClosedDetector("package checks", () =>
          detectors.packageChecks({ changed: [file], root }),
        )),
  );
  const scopeFiles = dependencyFiles ?? files;
  return { packageFiles, packageChecks, docs, files, scopeFiles };
};

const deriveNormalScopeFacts = (
  input: ChangedFileScopeInput,
  detectors: ChangedFileScopeDetectors,
) => {
  const root = input.root;
  const { packageFiles, packageChecks, docs, files, scopeFiles } =
    packageScopeFacts(input, detectors);
  const services = failClosedServiceSuites(scopeFiles, root);
  let desktopBrowser = failClosedDetector("desktop browser", () =>
    detectors.desktopBrowser({ changed: scopeFiles, root }),
  );
  if (!packageChecks) {
    desktopBrowser = false;
  }
  const full = input.suiteDepth === "full";
  // An armed pull request proves the queue-only suites at merge-group scope.
  const heavyScope =
    full || (input.eventName === "pull_request" && input.armed === true);
  const version = files.includes("VERSION");
  const imageInputs = anyMatches(files, [
    "*/Dockerfile",
    "*.Dockerfile",
    "*/package.json",
    "package.json",
    "bun.lock",
    "bunfig.toml",
    ".npmrc",
    "patches/*",
    "turbo.json",
    "scripts/pull-base-images.sh",
    ...CI_REGISTRY_INPUTS,
    "apps/legal-atlas-runner/*",
    "packages/legal-atlas/*",
    "packages/agent-engine/docker/*",
    ".dockerignore",
  ]);
  const p = (patterns: readonly string[]) => anyMatches(files, patterns);
  const runtimeAppFiles = files.filter((file) => !isNonRuntimeSourceFile(file));
  const runtimeE2eCoreFiles = files.filter(
    (file) => file.startsWith("apps/api/e2e/") || !isNonRuntimeSourceFile(file),
  );
  let e2eCore = e2eRequired("core", runtimeE2eCoreFiles);
  const collab = p([
    "apps/collab/*",
    "apps/api/src/handlers/folio-collab/*",
    "apps/api/src/handlers/entities/join-folio-collab-room.ts",
    "apps/api/src/lib/folio-collab-*",
    "apps/api/src/lib/configured-bearer-access*",
    "packages/api-contract/package.json",
    "packages/api-contract/src/folio-collab*",
    "bun.lock",
    ".github/workflows/ci.yml",
  ]);
  if (collab) {
    e2eCore = true;
  }
  const e2eLanding = landingE2eRequired({ input, files, detectors });
  const routeSmoke =
    ["pull_request", "merge_group"].includes(input.eventName) &&
    routeSmokeAffected(scopeFiles, root);
  let webBuild = anyMatches(runtimeAppFiles, [
    "apps/web/*",
    "packages/*",
    "patches/*",
    // The bundle gates run in web-build. A pull request builds the web app
    // only when browser specs or armed route smoke select it
    // (web_build_pr_required); these inputs select web-build for the merge
    // queue and main, where the gates block a regression before it lands.
    "scripts/bundle-baseline.ts",
    "scripts/bundle-baseline.json",
    "scripts/bundle-startup-*",
    "scripts/ci/web-startup-bundle-gates.sh",
    ".github/actions/build-e2e-web/*",
    "VERSION",
    "bun.lock",
    "bunfig.toml",
    "package.json",
    ".npmrc",
    ".github/workflows/ci.yml",
  ]);
  if (e2eCore || routeSmoke) {
    webBuild = true;
  }
  const landingPaths = () =>
    p([
      "apps/landing/*",
      "docs/changelog/*",
      "VERSION",
      "packages/*",
      "patches/*",
      "bun.lock",
      "package.json",
      ".github/workflows/ci.yml",
    ]);
  let landing =
    input.eventName === "pull_request"
      ? failClosedDetector("landing build", () =>
          detectors.landingBuild({ changed: packageFiles, root }),
        ) ||
        (heavyScope && landingPaths())
      : landingPaths();
  // e2e-landing runs the same landing build before it tests the preview.
  if (e2eLanding) {
    landing = false;
  }
  const apiDeps = p([
    "apps/api/*",
    "apps/collab/*",
    "apps/legal-atlas-runner/*",
    "packages/*",
    "patches/*",
    "bun.lock",
    "bunfig.toml",
    "package.json",
    ".npmrc",
    "turbo.json",
    ".github/workflows/ci.yml",
  ]);
  const sandbox = p([
    "scripts/ci/start-network-canary.sh",
    ".github/workflows/agent-sandbox-canary.yml",
    ".github/workflows/ci.yml",
    "packages/agent-engine/*",
    "package.json",
    "bun.lock",
    "scripts/pull-base-images.sh",
    ...CI_REGISTRY_INPUTS,
    "scripts/retry.sh",
  ]);
  const legal = legalAtlasImageSelected(files);
  const {
    postgres,
    devSeed,
    corpus,
    valkey,
    collab: collaboration,
  } = full
    ? {
        postgres: packageChecks,
        devSeed: packageChecks,
        corpus: packageChecks,
        valkey: packageChecks,
        collab,
      }
    : services;
  const servicePr =
    services.postgres || services.corpus || services.valkey || services.collab;
  const fixTest =
    input.eventName === "pull_request" &&
    /^fix(?:\([^)]*\))?!?:\s/u.test(input.prTitle) &&
    p([
      "apps/api/src/*.test.ts",
      "apps/api/src/*.test.tsx",
      "apps/api/evals/*.test.ts",
      "apps/api/evals/*.test.tsx",
      "apps/api/scripts/*.test.ts",
      "apps/api/scripts/*.test.tsx",
    ]);
  return {
    type: "normal",
    input,
    files,
    scopeFiles,
    packageChecks,
    docs,
    services,
    desktopBrowser,
    full,
    heavyScope,
    version,
    imageInputs,
    p,
    e2eCore,
    collab,
    e2eLanding,
    routeSmoke,
    webBuild,
    landing,
    apiDeps,
    sandbox,
    legal,
    postgres,
    devSeed,
    corpus,
    valkey,
    collaboration,
    servicePr,
    fixTest,
  } as const;
};

export const OUTPUT_ORDER = [
  "api_scope_unknown",
  "changed_files",
  "comparison_base",
  "agent_sandbox_docker_required",
  "api_image_deps_required",
  "docker_checks_required",
  "docker_checks_pr_required",
  "api_image_platforms",
  "api_image_smoke_required",
  "postgres_suites_required",
  "dev_seed_required",
  "corpus_suites_required",
  "valkey_suites_required",
  "collaboration_suite_required",
  "service_suites_pr_required",
  "collab_redis_required",
  "desktop_rust_checks_required",
  "desktop_browser_required",
  "ci_browser_scope_required",
  "e2e_core_required",
  "e2e_production_required",
  "e2e_landing_required",
  "fix_tests_on_base_required",
  "landing_build_required",
  "legal_atlas_image_required",
  "legal_atlas_image_pr_required",
  "dependency_malware_required",
  "dependency_changes_required",
  "lockfile_ages_required",
  "database_migrations_required",
  "migration_rehearsal_required",
  "mobile_build_required",
  "android_configure_required",
  "model_catalog_drift_required",
  "package_checks_required",
  "docs_checks_required",
  "docs_changed_files",
  "published_exports_required",
  "release_typecheck_required",
  "route_smoke_required",
  "route_tree_required",
  "scan_engine_wasm_required",
  "stack_redaction_browsers_required",
  "web_api_types_required",
  "web_build_required",
  "web_image_smoke_required",
  "windows_scripts_required",
  "windows_cli_required",
  "windows_installer_required",
  "desktop_windows_dry_run_required",
] as const;

export type ScopeOutput = (typeof OUTPUT_ORDER)[number];
type ScopeFacts = ReturnType<typeof deriveScopeFacts>;
type NormalScopeFacts = Extract<ScopeFacts, { type: "normal" }>;

const scopeRule = (
  facts: ScopeFacts,
  output: ScopeOutput,
  evaluate: (facts: NormalScopeFacts) => string,
) =>
  facts.type === "override" ? (facts.outputs[output] ?? "") : evaluate(facts);

/**
 * The standalone CLI and the scripts its compile runs first, without the API
 * sources these read. windows-cli-inputs.test.ts compares it with the imports.
 */
const WINDOWS_CLI_INPUTS = [
  "packages/cli/src/*",
  "packages/cli/scripts/*",
  "packages/cli/package.json",
  "packages/agent-input/src/*",
  "packages/api-contract/src/*",
  "packages/collections/src/*",
  "packages/decision-reader/package.json",
  "packages/fetch/src/*",
  "packages/html/src/*",
  "packages/stable-stringify/src/*",
  "packages/mcp-apps/scripts/*",
  "packages/mcp-apps/src/*",
  "packages/portable-path/src/*",
  "packages/runtime-mode/src/*",
  "packages/scripts/src/*",
  "packages/sha256/src/*",
  "packages/ui/package.json",
  "scripts/prepare-mcp-apps.ts",
  "scripts/mcp-app-build-inputs.ts",
  "scripts/generated-files.ts",
  "scripts/generated-artifacts.ts",
  "scripts/capability-catalog*.ts",
  "scripts/check-mcp-generated-tracking.ts",
  "apps/api/scripts/export-capability-catalog.ts",
  "apps/api/scripts/generate-capability-runtime.ts",
  "apps/api/scripts/generate-mcp-app-contracts.ts",
  "package.json",
  "bun.lock",
  ".github/workflows/ci.yml",
  ".github/workflows/publish-npm.yml",
] as const;

/** A test is compiled into no executable and run by no step of its build. */
export const isWindowsCliInput = (file: string): boolean =>
  !/\.test\.tsx?$/u.test(file) && anyMatches([file], WINDOWS_CLI_INPUTS);

const changesWindowsCli = ({ files }: NormalScopeFacts): boolean =>
  files.some(isWindowsCliInput);

/** What puts the CLI on a Windows machine, and the tests that run it there. */
const WINDOWS_INSTALLER_INPUTS = [
  "apps/landing/public/install.ps1",
  "scripts/ci/test-windows-installer.ps1",
  "packages/cli/src/commands/update.ts",
  "packages/cli/src/commands/update.test.ts",
] as const;

export const OUTPUT_RULES = {
  api_scope_unknown: (facts) =>
    scopeRule(facts, "api_scope_unknown", () => FALSE),
  changed_files: (facts) =>
    scopeRule(facts, "changed_files", ({ input }) =>
      JSON.stringify(input.changedFiles),
    ),
  comparison_base: (facts) =>
    scopeRule(facts, "comparison_base", ({ input }) => input.comparisonBase),
  agent_sandbox_docker_required: (facts) =>
    scopeRule(facts, "agent_sandbox_docker_required", ({ sandbox }) =>
      bool(sandbox),
    ),
  api_image_deps_required: (facts) =>
    scopeRule(facts, "api_image_deps_required", ({ apiDeps }) => bool(apiDeps)),
  docker_checks_required: (facts) =>
    scopeRule(facts, "docker_checks_required", ({ apiDeps, sandbox }) =>
      bool(sandbox || apiDeps),
    ),
  docker_checks_pr_required: (facts) =>
    scopeRule(
      facts,
      "docker_checks_pr_required",
      ({ imageInputs, apiDeps, sandbox }) =>
        bool((sandbox || apiDeps) && imageInputs),
    ),
  api_image_platforms: (facts) =>
    // Full depth, arming and a version change build every architecture.
    scopeRule(facts, "api_image_platforms", ({ heavyScope, version }) =>
      heavyScope || version ? BOTH_PLATFORMS : ARM_PLATFORM,
    ),
  api_image_smoke_required: (facts) =>
    scopeRule(facts, "api_image_smoke_required", ({ p }) =>
      bool(
        p([
          "VERSION",
          "apps/api/*",
          "apps/collab/*",
          "apps/legal-atlas-runner/*",
          "packages/*",
          "patches/*",
          "apps/*/package.json",
          "apps/landing/public/fonts/DMSans-Light.ttf",
          "docker/postgres/*.sql",
          "docker/postgres/*.conf",
          "scripts/configure-test-postgres.sh",
          ".gitmodules",
          "bun.lock",
          "bunfig.toml",
          "package.json",
          ".npmrc",
          "turbo.json",
          "scripts/ci-install*",
          "scripts/smoke-api-image.sh",
          "scripts/pull-base-images.sh",
          ...CI_REGISTRY_INPUTS,
          "scripts/retry.sh",
          ".dockerignore",
          ".github/workflows/ci.yml",
          ".github/workflows/release.yml",
        ]),
      ),
    ),
  postgres_suites_required: (facts) =>
    scopeRule(facts, "postgres_suites_required", ({ postgres }) =>
      bool(postgres),
    ),
  dev_seed_required: (facts) =>
    scopeRule(facts, "dev_seed_required", ({ devSeed }) => bool(devSeed)),
  corpus_suites_required: (facts) =>
    scopeRule(facts, "corpus_suites_required", ({ corpus }) => bool(corpus)),
  valkey_suites_required: (facts) =>
    scopeRule(facts, "valkey_suites_required", ({ valkey }) => bool(valkey)),
  collaboration_suite_required: (facts) =>
    scopeRule(facts, "collaboration_suite_required", ({ collaboration }) =>
      bool(collaboration),
    ),
  service_suites_pr_required: (facts) =>
    scopeRule(facts, "service_suites_pr_required", ({ servicePr }) =>
      bool(servicePr),
    ),
  collab_redis_required: (facts) =>
    scopeRule(facts, "collab_redis_required", ({ collab }) => bool(collab)),
  desktop_rust_checks_required: (facts) =>
    scopeRule(facts, "desktop_rust_checks_required", ({ desktopRust }) =>
      bool(desktopRust),
    ),
  desktop_browser_required: (facts) =>
    scopeRule(facts, "desktop_browser_required", ({ desktopBrowser }) =>
      bool(desktopBrowser),
    ),
  ci_browser_scope_required: (facts) =>
    scopeRule(facts, "ci_browser_scope_required", ({ input, scopeFiles }) =>
      bool(ciBrowserScopePredicate({ root: input.root })(scopeFiles)),
    ),
  e2e_core_required: (facts) =>
    scopeRule(facts, "e2e_core_required", ({ e2eCore }) => bool(e2eCore)),
  e2e_production_required: (facts) =>
    scopeRule(
      facts,
      "e2e_production_required",
      ({ input, files, full, e2eCore }) =>
        bool(
          full
            ? e2eCore
            : input.eventName === "pull_request" &&
                (failClosedDetector("production e2e", () =>
                  productionE2eChanged(files),
                ) ||
                  // The job also runs the suites it hosts; the e2e planner
                  // adds the changes their import graphs reach.
                  failClosedDetector(
                    "production browser suites",
                    () =>
                      hostedSuiteSpecs(
                        directlyChangedSuiteSpecs(files, input.root),
                        PRODUCTION_JOB,
                      ).length > 0,
                  )),
        ),
    ),
  e2e_landing_required: (facts) =>
    scopeRule(facts, "e2e_landing_required", ({ e2eLanding }) =>
      bool(e2eLanding),
    ),
  fix_tests_on_base_required: (facts) =>
    scopeRule(facts, "fix_tests_on_base_required", ({ fixTest }) =>
      bool(fixTest),
    ),
  landing_build_required: (facts) =>
    scopeRule(facts, "landing_build_required", ({ landing }) => bool(landing)),
  legal_atlas_image_required: (facts) =>
    scopeRule(facts, "legal_atlas_image_required", ({ legal }) => bool(legal)),
  legal_atlas_image_pr_required: (facts) =>
    scopeRule(
      facts,
      "legal_atlas_image_pr_required",
      ({ imageInputs, legal }) => bool(legal && imageInputs),
    ),
  dependency_malware_required: (facts) =>
    scopeRule(facts, "dependency_malware_required", ({ files }) =>
      bool(requiresMalwareScan(files)),
    ),
  dependency_changes_required: (facts) =>
    scopeRule(facts, "dependency_changes_required", ({ p }) =>
      bool(
        p([
          "scripts/dependency-audit*",
          "scripts/check-trusted-dependencies.ts",
          "scripts/retry.sh",
          "bun.lock",
          "*/bun.lock",
          "package.json",
          "*/package.json",
          "bunfig.toml",
          "*/bunfig.toml",
          "patches/*",
          ".github/workflows/*",
          "action.yml",
          "action.yaml",
          "*/action.yml",
          "*/action.yaml",
          "Cargo.toml",
          "*/Cargo.toml",
          "Cargo.lock",
          "*/Cargo.lock",
          "pyproject.toml",
          "*/pyproject.toml",
          "uv.lock",
          "*/uv.lock",
          "requirements*.txt",
          "*/requirements*.txt",
          "requirements*.in",
          "*/requirements*.in",
        ]),
      ),
    ),
  lockfile_ages_required: (facts) =>
    scopeRule(facts, "lockfile_ages_required", ({ p }) =>
      bool(
        p([
          "bun.lock",
          "*/bun.lock",
          "Cargo.lock",
          "*/Cargo.lock",
          "Cargo.toml",
          "*/Cargo.toml",
          ".cargo/config.toml",
          "scripts/check-lockfile-release-ages.ts",
          "scripts/check-lockfile-release-ages.test.ts",
          "scripts/check-stll-quarantine-excludes.ts",
          "scripts/bun-lock-text.ts",
          "scripts/crates-io-release-age.ts",
        ]),
      ),
    ),
  database_migrations_required: (facts) =>
    scopeRule(facts, "database_migrations_required", ({ files, input }) =>
      bool(
        failClosedDetector("migration change", () =>
          migrationsChanged(files, input.root),
        ),
      ),
    ),
  migration_rehearsal_required: (facts) =>
    scopeRule(facts, "migration_rehearsal_required", ({ p }) =>
      bool(
        p([
          "VERSION",
          "apps/api/drizzle/*",
          "apps/api/src/db/*",
          "apps/api/src/lib/db/*",
          // The OAuth resource policy the boot census and its online repair
          // compare the stored policy against.
          "apps/api/src/mcp/resource-policy-contract.ts",
          "apps/api/src/lib/auth/oauth-own-client-links.ts",
          "packages/api-contract/src/mcp.ts",
          "packages/api-contract/src/api-oauth-resource.ts",
          "apps/api/src/lib/decision-date-bounds-sql.ts",
          "apps/api/src/lib/case-law/citation-resolution.ts",
          "apps/api/src/scripts/*",
          "scripts/rehearse-migration-upgrade.sh",
          "scripts/resolve-promoted-release.ts",
          "scripts/migration-rehearsal-base.ts",
          "scripts/migration-rehearsal-db.ts",
          "scripts/migration-rehearsal-startup-refusal.ts",
          ".github/workflows/ci.yml",
        ]),
      ),
    ),
  mobile_build_required: (facts) =>
    scopeRule(facts, "mobile_build_required", ({ p }) =>
      bool(
        p([
          "apps/mobile/*",
          "packages/*",
          "patches/*",
          "bun.lock",
          "bunfig.toml",
          "package.json",
          ".npmrc",
          ".github/workflows/ci.yml",
        ]),
      ),
    ),
  android_configure_required: (facts) =>
    scopeRule(facts, "android_configure_required", ({ p }) =>
      bool(
        p([
          "apps/mobile/modules/*",
          "apps/mobile/src/i18n/langs/*",
          "apps/mobile/app.config.ts",
          "apps/mobile/package.json",
          "apps/mobile/scripts/configure-android.sh",
          "apps/mobile/scripts/test-android-keyboard.sh",
          "patches/*",
        ]),
      ),
    ),
  model_catalog_drift_required: (facts) =>
    scopeRule(facts, "model_catalog_drift_required", ({ p }) =>
      bool(p(MODEL_CATALOG_DRIFT_INPUTS)),
    ),
  package_checks_required: (facts) =>
    scopeRule(facts, "package_checks_required", ({ packageChecks }) =>
      bool(packageChecks),
    ),
  docs_checks_required: (facts) =>
    scopeRule(facts, "docs_checks_required", ({ docs }) =>
      bool(docs.length > 0),
    ),
  docs_changed_files: (facts) =>
    scopeRule(facts, "docs_changed_files", ({ docs }) => JSON.stringify(docs)),
  published_exports_required: (facts) =>
    scopeRule(facts, "published_exports_required", ({ full, p }) =>
      bool(
        full ||
          p([
            "packages/*",
            "patches/*",
            "scripts/check-published-exports.ts",
            "scripts/check-bun-library-outputs.sh",
            "scripts/prepare-publish.ts",
            "scripts/publish-declarations.ts",
            "scripts/pack-reproducibly.sh",
            "scripts/check-publish-reproducibility.sh",
            "scripts/publish-packages.ts",
            "scripts/generate-npm-release-jobs.ts",
            "scripts/stella-shared-ref.ts",
            "scripts/publish-manifest.ts",
            "scripts/published-export-guards.ts",
            "bun.lock",
            "bunfig.toml",
            "package.json",
            ".npmrc",
            ".github/workflows/ci.yml",
          ]),
      ),
    ),
  release_typecheck_required: (facts) =>
    scopeRule(facts, "release_typecheck_required", ({ version }) =>
      bool(version),
    ),
  route_smoke_required: (facts) =>
    scopeRule(facts, "route_smoke_required", ({ routeSmoke }) =>
      bool(routeSmoke),
    ),
  route_tree_required: (facts) =>
    scopeRule(facts, "route_tree_required", ({ full, p }) =>
      bool(full || p(ROUTE_TREE_INPUTS)),
    ),
  // Every Rust WebAssembly package shares the drift job.
  scan_engine_wasm_required: (facts) =>
    scopeRule(facts, "scan_engine_wasm_required", ({ p }) =>
      bool(
        p([
          "packages/scan-engine/*",
          "packages/heic-decoder/*",
          "packages/pst-reader/*",
          "packages/recording-wasm/*",
          "packages/pdf-engine/*",
          ...RUST_SETUP_INPUTS,
          "scripts/ci/prepare-wasm-rust.sh",
          "scripts/ci/wasm-locks.ts",
          "scripts/ci/wasm-rust.sh",
          ".cargo/config.toml",
          "packages/pdf-engine/fonts/DejaVuSans.ttf",
          "apps/desktop/src-tauri/crates/recording/*",
          ".github/actions/cargo-deny/*",
          "bun.lock",
          ".github/workflows/ci.yml",
        ]),
      ),
    ),
  stack_redaction_browsers_required: (facts) =>
    scopeRule(facts, "stack_redaction_browsers_required", ({ p }) =>
      bool(p(STACK_REDACTION_BROWSER_INPUTS)),
    ),
  web_api_types_required: (facts) =>
    scopeRule(facts, "web_api_types_required", ({ full, p }) =>
      bool(
        full ||
          // The web API types generator's complete cached input contract.
          p([
            "apps/api/src/*",
            "apps/api/scripts/*",
            "apps/api/package.json",
            "apps/api/tsconfig.json",
            "patches/*",
            "apps/web/package.json",
            "apps/web/src/generated/api-routes.gen.ts",
            "packages/ai-catalog/*",
            "packages/api-contract/*",
            "packages/boe/*",
            "packages/brand/*",
            "packages/cli/*",
            "packages/business-registries/*",
            "packages/chat-limits/*",
            "packages/country-codes/*",
            "packages/errors/*",
            "packages/http-wire/*",
            "packages/infosoud/*",
            "packages/money/*",
            "packages/permissions/*",
            "packages/portable-path/*",
            "packages/scripts/*",
            "packages/sha256/*",
            "packages/skills/*",
            "packages/template-packs/*",
            "packages/time/*",
            "packages/typescript-config/base.json",
            "scripts/generated-files.ts",
            "types/*",
            "bun.lock",
            "bunfig.toml",
            "package.json",
            ".npmrc",
            "turbo.json",
            ".github/workflows/ci.yml",
          ]),
      ),
    ),
  web_build_required: (facts) =>
    scopeRule(facts, "web_build_required", ({ webBuild }) => bool(webBuild)),
  web_image_smoke_required: (facts) =>
    scopeRule(facts, "web_image_smoke_required", ({ p }) =>
      bool(
        p([
          "VERSION",
          "apps/web/Dockerfile",
          "apps/web/src/runtime.ts",
          "apps/web/vite.config.ts",
          "packages/start-runtime/**",
          "packages/*/package.json",
          "scripts/stage-web-runtime.ts",
          "scripts/publish-manifest.ts",
          "scripts/web-runtime-closure.ts",
          "scripts/pull-base-images.sh",
          ...CI_REGISTRY_INPUTS,
          "scripts/retry.sh",
          "bun.lock",
          ".dockerignore",
          ".github/workflows/ci.yml",
        ]),
      ),
    ),
  windows_scripts_required: (facts) =>
    scopeRule(facts, "windows_scripts_required", (scope) =>
      bool(
        changesWindowsCli(scope) ||
          scope.p([
            ...WINDOWS_INSTALLER_INPUTS,
            "*.ps1",
            "scripts/ci/check-powershell-scripts.ts",
            "packages/scripts/*",
            "packages/portable-path/*",
            // Removing a folder that Windows still holds.
            "packages/concurrency/src/remove-folder*.ts",
            "apps/api/scripts/lib/compiler-input-stamp*.ts",
            // The agent's process tree on Windows, which only runs there.
            "packages/agent-engine/src/harness/process-tree.ts",
            "packages/agent-engine/src/harness/windows-process-job*.ts",
            // The paths an approval names and compares.
            "packages/agent-engine/src/harness/approval-paths*.ts",
            "packages/agent-engine/src/harness/step-output.ts",
            "packages/agent-engine/src/harness/acp/tool-calls.ts",
            "packages/agent-engine/src/harness/acp/turn.ts",
            "packages/agent-engine/src/harness/claude-code/turn.ts",
            "packages/agent-engine/src/harness/codex/turn.ts",
            // Both adapters' tests, with the stand-ins they start.
            "packages/agent-engine/src/harness/*",
            "packages/agent-engine/src/protocol-log.ts",
            "packages/agent-engine/src/slots.ts",
            "packages/agent-engine/src/sidecar/protocol.ts",
            "packages/agent-engine/src/sidecar/browser/*.ts",
            "packages/agent-engine/package.json",
            "packages/agent-engine/bunfig.toml",
            "packages/agent-engine/scripts/fake-*.ts",
            "packages/agent-engine/scripts/start*.ts",
            "packages/agent-engine/scripts/held-deadlines.ts",
            "packages/agent-engine/scripts/background-count.ts",
            "packages/api-contract/src/chat-local-run-approval-paths.ts",
            "packages/api-contract/src/chat-local-run-shown-text.ts",
            // The folders the pinned Codex reports there.
            "packages/agent-engine/scripts/fake-codex-app-server.ts",
            "packages/agent-engine/src/harness/codex/adapter.ts",
            "packages/agent-engine/src/harness/codex/adapter.test.ts",
            "packages/agent-engine/src/harness/codex/permissions-in-effect*.ts",
            "packages/agent-engine/src/harness/codex/thread.ts",
            "apps/desktop/src-tauri/harness/releases.gen.json",
            "scripts/ci/install-windows-codex.sh",
            "scripts/ci/test-windows-scripts.ps1",
            "scripts/ci-install*.ts",
            "scripts/desktop-starts/assets.py",
            "scripts/retry.sh",
            "package.json",
            "bun.lock",
            ".github/workflows/ci.yml",
          ]),
      ),
    ),
  windows_cli_required: (facts) =>
    scopeRule(facts, "windows_cli_required", (scope) =>
      bool(
        // The update test needs the workspace and sources of the compile.
        changesWindowsCli(scope) ||
          scope.p(["packages/cli/src/commands/update.test.ts"]),
      ),
    ),
  windows_installer_required: (facts) =>
    scopeRule(facts, "windows_installer_required", (scope) =>
      bool(scope.p(WINDOWS_INSTALLER_INPUTS)),
    ),
  desktop_windows_dry_run_required: (facts) =>
    scopeRule(
      facts,
      "desktop_windows_dry_run_required",
      ({ input, files, full }) =>
        bool(
          (full && input.eventName !== "merge_group") ||
            files.some(matchesDesktopWindowsDryRunInput),
        ),
    ),
} as const satisfies Record<ScopeOutput, (facts: ScopeFacts) => string>;

// Without the dependency install there is no better-result panic; this marks
// the same impossible state.
class ScopeOutputMissingError extends Error {
  override name = "ScopeOutputMissingError";
  readonly _tag = "ScopeOutputMissingError";
}

const isCompleteScope = (
  scope: Readonly<Record<string, string | undefined>>,
): scope is ChangedFileScope =>
  OUTPUT_ORDER.every((output) => typeof scope[output] === "string");

/**
 * The outputs whose jobs pull the organization's private images. A fork pull
 * request's token cannot read them, so those jobs leave the pull request and
 * run in the merge queue, whose token can. ci-plan.test.ts
 * requires every job that names one of those images to be planned by one.
 */
export const PRIVATE_IMAGE_OUTPUTS = [
  "migration_rehearsal_required",
] as const satisfies readonly ScopeOutput[];

const forkPullRequest = (input: ChangedFileScopeInput) =>
  input.eventName === "pull_request" && input.headRepoFork === true;

export const computeChangedFileScope = (
  input: ChangedFileScopeInput,
  detectors: ChangedFileScopeDetectors = DEFAULT_DETECTORS,
): ChangedFileScope => {
  const facts = deriveScopeFacts(input, detectors);
  const wide = plannerChanged(input) ? wideScope(input) : undefined;
  // A planner change keeps what its files select and adds every check the
  // wide scope runs, since the planner cannot narrow a change to itself.
  const scope = Object.fromEntries(
    OUTPUT_ORDER.map((output) => {
      const planned = OUTPUT_RULES[output](facts);
      // The wide scope also owns the image platforms and the landing build,
      // which its e2e-landing run already performs.
      const widened =
        wide !== undefined &&
        (wide[output] === TRUE || WIDE_OWNED_OUTPUTS.has(output));
      return [output, widened ? wide[output] : planned];
    }),
  );
  if (forkPullRequest(input)) {
    for (const output of PRIVATE_IMAGE_OUTPUTS) {
      scope[output] = FALSE;
    }
  }
  if (!isCompleteScope(scope)) {
    throw new ScopeOutputMissingError(
      "Changed-file scope is missing an output",
    );
  }
  return scope;
};

export const scopeOutputLines = (scope: ChangedFileScope) =>
  OUTPUT_ORDER.map((name) => `${name}=${scope[name]}`);

const git = (args: readonly string[]) => {
  const result = Bun.spawnSync(["git", ...args], {
    stdout: "pipe",
    stderr: "inherit",
  });
  return result.exitCode === 0 ? result.stdout : undefined;
};

/** The scope of everything that changed between `baseRef` and HEAD. */
const scopeSince = (baseRef: string) => {
  const eventName = Bun.env["EVENT_NAME"] ?? "";
  const heavyOnly = (Bun.env["HEAVY_ONLY"] ?? "false") === TRUE;
  let comparisonBase = "";
  let scopeUnknown = false;
  let changedFiles: string[] = [];
  if (eventName !== "workflow_dispatch" && !heavyOnly) {
    const mergeBase = git(["merge-base", baseRef, "HEAD"]);
    if (mergeBase === undefined) {
      scopeUnknown = true;
    } else {
      comparisonBase = mergeBase.toString().trim();
      const diff = git([
        "diff",
        "--name-only",
        "-z",
        "--no-renames",
        comparisonBase,
        "HEAD",
      ]);
      if (diff === undefined) {
        scopeUnknown = true;
      } else {
        changedFiles = diff.toString().split("\0").filter(Boolean);
      }
    }
  }
  const resolved =
    changedFiles.length === 0
      ? undefined
      : dependencyScope({ base: baseRef, head: "HEAD", changed: changedFiles });
  const versionChangedInHead =
    heavyOnly &&
    git(["diff", "--quiet", "HEAD^", "HEAD", "--", "VERSION"]) === undefined;
  const scope = computeChangedFileScope({
    changedFiles,
    comparisonBase,
    scopeUnknown,
    dependencyScope: resolved,
    eventName,
    suiteDepth: Bun.env["SUITE_DEPTH"] ?? "",
    heavyOnly,
    prTitle: Bun.env["PR_TITLE"] ?? "",
    armed: Bun.env["ARMED"] === TRUE,
    headRepoFork: Bun.env["HEAD_REPO_FORK"] === TRUE,
    versionChangedInHead,
  });
  return { scope, changedFiles, comparisonBase };
};

/** Drops the desktop jobs only the entries ahead in the merge queue need. */
const scopeForEntry = (target: ReturnType<typeof scopeSince>) => {
  const entryBase = Bun.env["ENTRY_BASE_SHA"] ?? "";
  if (ENTRY_SCOPED_OUTPUTS.every((output) => target.scope[output] !== TRUE)) {
    if (entryBase !== "") {
      console.log(
        `Desktop jobs: none needed since the target base ${target.comparisonBase}; the entry ahead is ${entryBase}.`,
      );
    }
    return target.scope;
  }
  const resolved = resolveEntryBase({
    eventName: Bun.env["EVENT_NAME"] ?? "",
    entryBase,
    targetBase: target.comparisonBase,
    isAncestor: gitIsAncestor,
    readRules: () => readBranchRules(Bun.env),
  });
  if (resolved.type === "target") {
    console.log(
      `Desktop jobs compare against the target base ${target.comparisonBase}, not the entry ahead ${entryBase || "(none)"}: ${resolved.reason}.`,
    );
    return target.scope;
  }
  const scope = narrowToEntry(target.scope, scopeSince(resolved.base).scope);
  const outcome = ENTRY_SCOPED_OUTPUTS.map(
    (output) => `${output} ${target.scope[output]} -> ${scope[output]}`,
  ).join(", ");
  console.log(
    `Desktop jobs compare against the entry ahead ${resolved.base}: ${outcome}.`,
  );
  return scope;
};

if (import.meta.main) {
  const target = scopeSince(
    Bun.env["BASE_SHA"] || `origin/${Bun.env["BASE_REF"] ?? "main"}`,
  );
  const runnerTemp = Bun.env["RUNNER_TEMP"] ?? ".";
  mkdirSync(runnerTemp, { recursive: true });
  writeFileSync(
    path.join(runnerTemp, "api-test-changed-paths"),
    target.changedFiles.length === 0
      ? ""
      : `${target.changedFiles.join("\0")}\0`,
  );
  const scope = scopeForEntry(target);
  const output = `${scopeOutputLines(scope).join("\n")}\n`;
  writeFileSync(
    path.join(runnerTemp, "changed-scope.json"),
    `${JSON.stringify(scope)}\n`,
  );
  if (Bun.env["GITHUB_OUTPUT"]) {
    await Bun.write(Bun.file(Bun.env["GITHUB_OUTPUT"]), output);
  } else {
    process.stdout.write(output);
  }
}

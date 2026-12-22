#!/usr/bin/env bun

// Typecheck coverage guard.
//
// A TypeScript file can run through Bun, Vite, Expo, or another loader without
// belonging to any project that CI typechecks. `bun check --listFilesOnly` is the
// compiler's source of truth for project membership, so this guard unions that
// output across every CI typecheck project and rejects repository .ts/.tsx
// files that are absent from the union.
//
// Oxlint fixtures are the sole explicit exemption because many contain
// intentionally invalid source patterns that the rules must detect.
//
// Usage:
//   bun scripts/typecheck-coverage.ts
//   bun scripts/typecheck-coverage.ts --self-test
//   bun scripts/typecheck-coverage.ts --autofix <changed-source>...

import { panic } from "better-result";
import {
  type Dirent,
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
} from "node:fs";
import { availableParallelism } from "node:os";
import path from "node:path";

import { mapWithConcurrency } from "@stll/concurrency";
import { isPathInside, repoRelativePath } from "@stll/portable-path";

import { workingTreePaths } from "../packages/scripts/src/git-tracked-paths";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const WORKSPACE_PARENTS = ["apps", "packages"] as const;
const EXEMPT_PREFIXES = [".oxlint-plugins/__fixtures__/"] as const;
const CONVENTIONAL_TSCONFIG = "tsconfig.json";
const ROOT_TSCONFIG = "tsconfig.json";
const TURBO_CONFIG = "turbo.json";
// Bun's per-project build info stays local to the checkout, outside Turbo outputs.
const TYPECHECK_CACHE_OUTPUTS = [] as const;
// Astro remains on its isolated TypeScript 6 checker. It does not invoke the
// native compiler or produce a build-info file for Turbo to restore.
const INCREMENTAL_EXEMPT_PROJECTS = new Set(["apps/landing/tsconfig.json"]);
// apps/web/public contains intentionally untyped static browser assets outside
// the combined Oxc target.
const OXC_DISCOVERY_EXEMPT_PREFIXES = ["apps/web/public/"] as const;
const PROJECT_ARGUMENT =
  /(?:^|\s)(?:-p|--project)(?:\s+|=)(["']?)([^\s"';&]+)\1/gu;

type OxcProjectProxy = {
  config: string;
  target: string;
};

type ProjectBuildInfo = {
  buildInfoFile: string;
  project: string;
};

type PathApi = Pick<typeof path, "isAbsolute" | "relative" | "resolve" | "sep">;

// Oxc discovers only tsconfig.json files while walking up from a source file.
// Keep every proxy beside the source subtree that its nonstandard native project
// covers. Root-only projects have no source subtree suitable for a proxy.
const OXC_PROJECT_PROXIES = [
  {
    config: ".claude/mcp/tsconfig.json",
    target: "tsconfig.tooling.json",
  },
  {
    config: "apps/api/contracts/tsconfig.json",
    target: "apps/api/tsconfig.contracts.json",
  },
  {
    config: "apps/api/scripts/tsconfig.json",
    target: "apps/api/tsconfig.scripts.json",
  },
  {
    config: "apps/api/evals/tsconfig.json",
    target: "apps/api/tsconfig.scripts.json",
  },
  {
    config: "apps/api/src/handlers/visual-sandbox/browser/tsconfig.json",
    target: "apps/api/tsconfig.visual-sandbox.json",
  },
  {
    config: "apps/api/e2e/tsconfig.json",
    target: "apps/api/tsconfig.visual-sandbox.json",
  },
  {
    config: "apps/desktop/scripts/tsconfig.json",
    target: "apps/desktop/tsconfig.test.json",
  },
  {
    config: "apps/desktop/tests/tsconfig.json",
    target: "apps/desktop/tsconfig.test.json",
  },
  {
    config: "apps/mobile/scripts/tsconfig.json",
    target: "apps/mobile/tsconfig.scripts.json",
  },
  {
    config: "apps/web/scripts/tsconfig.json",
    target: "tsconfig.tooling.json",
  },
  {
    config: "packages/catalogue/scripts/tsconfig.json",
    target: "tsconfig.tooling.json",
  },
  {
    config: "packages/skills/scripts/tsconfig.json",
    target: "tsconfig.tooling.json",
  },
  {
    config: "packages/template-packs/scripts/tsconfig.json",
    target: "tsconfig.tooling.json",
  },
] as const satisfies readonly OxcProjectProxy[];

const OXC_NATIVE_ONLY_PROJECTS = [
  "apps/api/tsconfig.src.json",
  "apps/api/tsconfig.tests.json",
  "tsconfig.scripts.json",
  "tsconfig.tooling.json",
  "tsconfig.oxlint-plugins.json",
] as const;

type Options = {
  selfTest: boolean;
};

const parseArgs = (args: string[]): Options => {
  let selfTest = false;

  for (const argument of args) {
    if (argument === "--self-test") {
      selfTest = true;
      continue;
    }
    panic(`Unknown argument: ${argument}`);
  }

  return { selfTest };
};

const normalizeRepoPath = (file: string): string =>
  file.split(path.sep).join("/");

const isTypeScriptFile = (file: string): boolean => /\.tsx?$/u.test(file);

const isOxcSourceFile = (file: string): boolean =>
  /\.(?:tsx?|jsx?)$/u.test(file);

const isOxcDiscoveryExempt = (file: string): boolean =>
  OXC_DISCOVERY_EXEMPT_PREFIXES.some((prefix) => file.startsWith(prefix));

const isConventionalProject = (project: string): boolean =>
  path.posix.basename(project) === CONVENTIONAL_TSCONFIG;

const isExempt = (file: string): boolean =>
  EXEMPT_PREFIXES.some((prefix) => file.startsWith(prefix));

const run = (command: string[]): string => {
  const result = Bun.spawnSync(command, {
    cwd: REPO_ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) {
    panic(
      `Command failed (${result.signalCode ?? result.exitCode ?? "unknown"}): ${command.join(" ")}\n${result.stderr.toString()}${result.stdout.toString()}`,
    );
  }
  return result.stdout.toString();
};

const PROJECT_CONCURRENCY = Math.max(1, Math.min(4, availableParallelism()));

const runAsync = async (command: string[]): Promise<string> => {
  const child = Bun.spawn(command, {
    cwd: REPO_ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (exitCode !== 0) {
    panic(
      `Command failed (${exitCode}): ${command.join(" ")}\n${stderr}${stdout}`,
    );
  }
  return stdout;
};

const lines = (output: string): string[] =>
  output
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

const listProjectFiles = (project: string) => [
  process.execPath,
  "check",
  "--no-script",
  "--listFilesOnly",
  "--project",
  project,
];

// Bun reports built-in declarations as bundled:///libs/... URLs. Only
// filesystem paths can own files in this checkout.
const projectMembership = (project: string): Set<string> =>
  new Set(
    lines(run(listProjectFiles(project)))
      .filter((file) => path.isAbsolute(file))
      .map(normalizeRepoPath),
  );

const supplementalProjects = (typecheckCommand: string): string[] => {
  const projects: string[] = [];
  for (const match of typecheckCommand.matchAll(PROJECT_ARGUMENT)) {
    const project = match[2];
    if (project) {
      projects.push(project);
    }
  }
  return projects;
};

// A config that is a symlink to a file counts like a file, as it does for
// nearestOxcConfig; a dangling link does not.
const isConfigFile = (directory: string, entry: Dirent): boolean =>
  entry.isFile() ||
  (entry.isSymbolicLink() &&
    (statSync(path.join(REPO_ROOT, directory, entry.name), {
      throwIfNoEntry: false,
    })?.isFile() ??
      false));

const projectsInDirectory = (directory: string): string[] =>
  readdirSync(path.join(REPO_ROOT, directory), { withFileTypes: true })
    .filter(
      (entry) =>
        /^tsconfig.*\.json$/u.test(entry.name) &&
        isConfigFile(directory, entry),
    )
    .map((entry) => normalizeRepoPath(path.join(directory, entry.name)))
    .toSorted((left, right) => {
      if (isConventionalProject(left) !== isConventionalProject(right)) {
        return isConventionalProject(left) ? -1 : 1;
      }
      if (left === right) {
        return 0;
      }
      return left < right ? -1 : 1;
    });

const typecheckProjects = (): string[] => {
  const projects = new Set<string>();

  const addProject = (project: string, owner: string): void => {
    const normalized = normalizeRepoPath(project);
    if (!existsSync(path.join(REPO_ROOT, normalized))) {
      panic(`${owner}'s typecheck script references missing ${project}`);
    }
    projects.add(normalized);
  };

  for (const parent of WORKSPACE_PARENTS) {
    const parentPath = path.join(REPO_ROOT, parent);
    for (const entry of readdirSync(parentPath, { withFileTypes: true })) {
      if (!entry.isDirectory()) {
        continue;
      }

      const workspace = path.join(parent, entry.name);
      const packagePath = path.join(REPO_ROOT, workspace, "package.json");
      if (!existsSync(packagePath)) {
        continue;
      }

      const packageJson = JSON.parse(readFileSync(packagePath, "utf-8"));
      const typecheck = packageJson.scripts?.typecheck;
      if (typeof typecheck !== "string") {
        continue;
      }

      addProject(path.join(workspace, "tsconfig.json"), workspace);

      for (const [name, command] of Object.entries(packageJson.scripts)) {
        if (name !== "typecheck" && !name.startsWith("typecheck:")) {
          continue;
        }
        if (
          name === "generate:typecheck-declarations" ||
          typeof command !== "string"
        ) {
          continue;
        }
        for (const project of supplementalProjects(command)) {
          addProject(path.join(workspace, project), workspace);
        }
      }
    }
  }

  const rootPackage = JSON.parse(
    readFileSync(path.join(REPO_ROOT, "package.json"), "utf-8"),
  );
  const repositoryTypecheck = rootPackage.scripts?.["typecheck:repo"];
  if (typeof repositoryTypecheck !== "string") {
    panic("root package.json must define the typecheck:repo script");
  }
  for (const project of supplementalProjects(repositoryTypecheck)) {
    addProject(project, "typecheck:repo");
  }

  return [...projects].toSorted();
};

const projectAccountingErrors = (
  projects: string[],
  proxies: readonly OxcProjectProxy[],
  nativeOnlyProjects: readonly string[],
): string[] => {
  const nonstandardProjects = new Set(
    projects.filter((project) => !isConventionalProject(project)),
  );
  const accountedProjects = new Set(nativeOnlyProjects);
  const errors: string[] = [];

  for (const { config, target } of proxies) {
    if (!isConventionalProject(config)) {
      errors.push(`Oxc proxy ${config} is not named ${CONVENTIONAL_TSCONFIG}`);
    }
    accountedProjects.add(target);
    if (!nonstandardProjects.has(target)) {
      errors.push(
        `Oxc proxy ${config} targets ${target}, which is not a nonstandard CI typecheck project`,
      );
    }
  }

  for (const project of nativeOnlyProjects) {
    if (!nonstandardProjects.has(project)) {
      errors.push(
        `Oxc native-only project ${project} is not a nonstandard CI typecheck project`,
      );
    }
  }

  for (const project of nonstandardProjects) {
    if (!accountedProjects.has(project)) {
      errors.push(
        `nonstandard CI typecheck project ${project} has no Oxc proxy or native-only entry`,
      );
    }
  }

  return errors;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const readJsonObject = (file: string): Record<string, unknown> => {
  const parsed = Bun.JSONC.parse(readFileSync(file, "utf-8"));
  if (!isRecord(parsed)) {
    panic(`${repoRelativePath(REPO_ROOT, file)} must contain an object`);
  }
  return parsed;
};

// Bun has already validated each config (including its extends graph) while
// listing files. Only these two inherited options enter the cache audit.
const incrementalOptions = (project: string) => {
  const root = path.join(REPO_ROOT, project);
  let incremental: boolean | undefined;
  let tsBuildInfoFile: string | undefined;
  const apply = (file: string): void => {
    const config = readJsonObject(file);
    const parents = config["extends"] ?? [];
    for (const parent of Array.isArray(parents) ? parents : [parents]) {
      if (typeof parent !== "string") {
        panic(`${file} has an invalid extends entry`);
      }
      const json = parent.endsWith(".json") ? parent : `${parent}.json`;
      apply(Bun.resolveSync(json, path.dirname(file)));
    }
    const options = config["compilerOptions"];
    if (!isRecord(options)) {
      return;
    }
    if ("incremental" in options) {
      const value = options["incremental"];
      incremental = typeof value === "boolean" ? value : undefined;
    }
    if ("tsBuildInfoFile" in options) {
      const value = options["tsBuildInfoFile"];
      // Inherited relative paths belong to their declaring config. TypeScript
      // expands ${configDir} against the consuming project instead.
      tsBuildInfoFile =
        typeof value === "string"
          ? path.resolve(
              path.dirname(file),
              value.replace(/^\$\{configDir\}/u, () => path.dirname(root)),
            )
          : undefined;
    }
  };
  apply(root);
  return { incremental, tsBuildInfoFile };
};

const duplicateBuildInfoErrors = (projects: ProjectBuildInfo[]): string[] => {
  const owners = new Map<string, string>();
  const errors: string[] = [];
  for (const { buildInfoFile, project } of projects) {
    const owner = owners.get(buildInfoFile);
    if (owner) {
      errors.push(
        `${project} and ${owner} share ${repoRelativePath(REPO_ROOT, buildInfoFile)}`,
      );
      continue;
    }
    owners.set(buildInfoFile, project);
  }
  return errors;
};

const incrementalProjectErrors = (projects: string[]) => {
  const buildInfoFiles: ProjectBuildInfo[] = [];
  const errors: string[] = [];
  for (const project of projects) {
    if (INCREMENTAL_EXEMPT_PROJECTS.has(project)) {
      continue;
    }
    const { incremental, tsBuildInfoFile: buildInfoFile } =
      incrementalOptions(project);
    if (incremental !== true) {
      errors.push(`${project} must enable incremental compilation`);
      continue;
    }
    if (typeof buildInfoFile !== "string") {
      errors.push(`${project} must set tsBuildInfoFile to a string path`);
      continue;
    }
    const relative = normalizeRepoPath(
      repoRelativePath(REPO_ROOT, buildInfoFile),
    );
    if (!/(?:^|\/)\.cache\/tsbuildinfo[^/]*\.json$/u.test(relative)) {
      errors.push(
        `${project} stores incremental state outside a .cache/tsbuildinfo*.json path: ${relative}`,
      );
    }
    buildInfoFiles.push({ buildInfoFile, project });
  }
  return errors.concat(duplicateBuildInfoErrors(buildInfoFiles));
};

const turboTypecheckOutputErrors = (
  turbo = readJsonObject(path.join(REPO_ROOT, TURBO_CONFIG)),
): string[] => {
  const tasks = turbo["tasks"];
  const typecheck = isRecord(tasks) ? tasks["typecheck"] : undefined;
  const outputs = isRecord(typecheck) ? typecheck["outputs"] : undefined;
  if (
    !Array.isArray(outputs) ||
    !outputs.every((entry) => typeof entry === "string")
  ) {
    return [`${TURBO_CONFIG} typecheck.outputs must be a string array`];
  }

  const expected = new Set<string>(TYPECHECK_CACHE_OUTPUTS);
  const actual = new Set(outputs);
  const errors: string[] = [];
  for (const output of expected) {
    if (!actual.has(output)) {
      errors.push(`${TURBO_CONFIG} typecheck.outputs is missing ${output}`);
    }
  }
  for (const output of actual) {
    if (!expected.has(output)) {
      errors.push(`${TURBO_CONFIG} typecheck.outputs has unexpected ${output}`);
    }
  }
  return errors;
};

const assertIncrementalProjectConfigs = (projects: string[]) => {
  const errors = [
    ...incrementalProjectErrors(projects),
    ...turboTypecheckOutputErrors(),
  ];
  assert(
    errors.length === 0,
    `TypeScript incremental configuration failed:\n${errors.join("\n")}`,
  );
};

const assertRootConfigIsEmpty = (): void => {
  const rootConfig = readJsonObject(path.join(REPO_ROOT, ROOT_TSCONFIG));
  const files = rootConfig["files"];
  assert(
    Array.isArray(files) && files.length === 0,
    `${ROOT_TSCONFIG} must set "files": [] so Oxc does not typecheck arbitrary root sources`,
  );
};

const assertProxyTargets = (proxies: readonly OxcProjectProxy[]): void => {
  for (const { config, target } of proxies) {
    const proxyPath = path.join(REPO_ROOT, config);
    assert(existsSync(proxyPath), `Oxc proxy config is missing: ${config}`);

    const extendsPath = readJsonObject(proxyPath)["extends"];
    assert(
      typeof extendsPath === "string",
      `Oxc proxy ${config} must directly extend ${target}`,
    );
    if (typeof extendsPath !== "string") {
      continue;
    }

    const resolvedTarget = normalizeRepoPath(
      repoRelativePath(
        REPO_ROOT,
        path.resolve(path.dirname(proxyPath), extendsPath),
      ),
    );
    assert(
      resolvedTarget === target,
      `Oxc proxy ${config} must extend ${target}, found ${extendsPath}`,
    );
  }
};

type NearestOxcConfigOptions = {
  file: string;
  configExists: (config: string) => boolean;
};

const nearestOxcConfig = ({
  file,
  configExists,
}: NearestOxcConfigOptions): string | null => {
  let directory = path.posix.dirname(file);
  while (true) {
    const config = path.posix.join(directory, CONVENTIONAL_TSCONFIG);
    if (configExists(config)) {
      return config;
    }
    if (directory === ".") {
      return null;
    }
    directory = path.posix.dirname(directory);
  }
};

const hasDiscoverableAncestorConfig = (
  file: string,
  discoverableConfigFiles: Map<string, Set<string>>,
  configExists: (config: string) => boolean,
): boolean => {
  const config = nearestOxcConfig({ file, configExists });
  return config === null
    ? false
    : (discoverableConfigFiles.get(config)?.has(file) ?? false);
};

// A changed-file Oxc pass filters compiler diagnostics to its targets. Compile
// complete selected projects, including unchanged dependencies, and prove
// membership before running any fixer. Root sources can belong to siblings of
// the empty conventional config; search outward from the nearest config.
const typecheckAutofixFiles = (files: readonly string[]): void => {
  if (files.length === 0) {
    panic("Autofix typecheck requires source files");
  }
  const projects = new Map<string, string[]>();
  const memberships = new Map<string, Set<string>>();
  const directoryProjects = new Map<string, string[]>();
  for (const rawFile of files) {
    const file = normalizeRepoPath(
      repoRelativePath(REPO_ROOT, path.resolve(REPO_ROOT, rawFile)),
    );
    if (file === ".." || file.startsWith("../") || path.isAbsolute(file)) {
      panic(`Autofix source is outside the repository: ${rawFile}`);
    }
    const nearest = nearestOxcConfig({
      file,
      configExists: (config) => existsSync(path.join(REPO_ROOT, config)),
    });
    if (nearest === null) {
      panic(`Autofix source has no TypeScript project: ${file}`);
    }
    // Start beside the source: a sibling config can sit below the nearest
    // conventional one.
    let directory = path.posix.dirname(file);
    const tried: string[] = [];
    let coveringProject: string | undefined;
    while (coveringProject === undefined) {
      let candidates = directoryProjects.get(directory);
      if (candidates === undefined) {
        candidates = projectsInDirectory(directory);
        directoryProjects.set(directory, candidates);
      }
      for (const project of candidates) {
        tried.push(project);
        let membership = memberships.get(project);
        if (membership === undefined) {
          membership = projectMembership(project);
          memberships.set(project, membership);
        }
        if (membership.has(normalizeRepoPath(path.resolve(REPO_ROOT, file)))) {
          coveringProject = project;
          break;
        }
      }
      if (coveringProject !== undefined || directory === ".") {
        break;
      }
      directory = path.posix.dirname(directory);
    }
    // Lint-rule fixtures are invalid on purpose; the ones no project includes
    // are skipped, as the coverage check exempts them. A fixture a project
    // does include (a declaration file) is type-checked like any source.
    if (coveringProject === undefined && isExempt(file)) {
      console.log(`Autofix types skipped (exempt fixture): ${file}`);
      continue;
    }
    if (coveringProject === undefined) {
      panic(
        `Autofix source is covered by no candidate project: ${file}. Candidates tried: ${tried.join(", ")}`,
      );
    }
    const targets = projects.get(coveringProject);
    if (targets === undefined) {
      projects.set(coveringProject, [file]);
    } else {
      targets.push(file);
    }
  }
  for (const [project, targets] of projects) {
    run([
      process.execPath,
      "check",
      "--no-pretty",
      "--all",
      `--project=${project}`,
    ]);
    console.log(
      `Autofix types checked: ${project} (${targets.length} targets)`,
    );
  }
};

const findSourcesWithoutDiscoverableConfig = (
  repositoryFiles: Set<string>,
  covered: Set<string>,
  discoverableConfigFiles: Map<string, Set<string>>,
  configExists: (config: string) => boolean,
): string[] =>
  [...repositoryFiles]
    .filter((file) =>
      WORKSPACE_PARENTS.some((parent) => file.startsWith(`${parent}/`)),
    )
    .filter((file) => covered.has(file))
    .filter(
      (file) =>
        !hasDiscoverableAncestorConfig(
          file,
          discoverableConfigFiles,
          configExists,
        ),
    )
    .toSorted();

const assertOxcProjectDiscovery = (projects: string[]): void => {
  const errors = projectAccountingErrors(
    projects,
    OXC_PROJECT_PROXIES,
    OXC_NATIVE_ONLY_PROJECTS,
  );
  assert(
    errors.length === 0,
    `Oxc project-discovery parity failed:\n${errors.join("\n")}`,
  );
  assertRootConfigIsEmpty();
  assertProxyTargets(OXC_PROJECT_PROXIES);
};

const discoverableConfigFiles = (
  projects: string[],
  filesByProject: Map<string, Set<string>>,
): Map<string, Set<string>> => {
  const configFiles = new Map<string, Set<string>>();

  const addConfig = (config: string, project: string): void => {
    const projectFiles = filesByProject.get(project);
    if (!projectFiles) {
      panic(`Missing file list for CI typecheck project ${project}`);
    }
    configFiles.set(config, projectFiles);
  };

  for (const project of projects) {
    if (isConventionalProject(project)) {
      addConfig(project, project);
    }
  }
  for (const { config, target } of OXC_PROJECT_PROXIES) {
    addConfig(config, target);
  }

  return configFiles;
};

const coveredFilesByProject = async (
  projects: string[],
): Promise<Map<string, Set<string>>> => {
  const entries = await mapWithConcurrency({
    limit: PROJECT_CONCURRENCY,
    items: projects,
    operation: async (project): Promise<[string, Set<string>]> => {
      const projectFiles = new Set<string>();
      const output = await runAsync(listProjectFiles(project));
      for (const file of lines(output)) {
        const relative = repositoryRelativeFile(REPO_ROOT, file, path);
        if (relative === null) {
          continue;
        }
        projectFiles.add(normalizeRepoPath(relative));
      }
      return [project, projectFiles];
    },
  });

  return new Map(entries);
};

const repositoryRelativeFile = (
  root: string,
  file: string,
  pathApi: PathApi,
): string | null => {
  if (!pathApi.isAbsolute(file)) {
    return null;
  }
  const absolute = pathApi.resolve(file);
  if (!isPathInside(root, absolute, pathApi)) {
    return null;
  }
  return repoRelativePath(root, absolute, pathApi);
};

const coveredFiles = (
  filesByProject: Map<string, Set<string>>,
): Set<string> => {
  const covered = new Set<string>();

  for (const projectFiles of filesByProject.values()) {
    for (const file of projectFiles) {
      covered.add(file);
    }
  }

  return covered;
};

const repositoryTypeScriptFiles = (): Set<string> =>
  new Set(
    workingTreePaths(REPO_ROOT, { pathspecs: ["*.ts", "*.tsx"] })
      .filter((file) => existsSync(path.join(REPO_ROOT, file)))
      .filter(isTypeScriptFile),
  );

const repositoryOxcFiles = (): Set<string> =>
  new Set(
    workingTreePaths(REPO_ROOT, {
      pathspecs: ["*.ts", "*.tsx", "*.js", "*.jsx"],
    })
      .filter((file) => existsSync(path.join(REPO_ROOT, file)))
      .filter(isOxcSourceFile),
  );

const findUncovered = (
  repositoryFiles: Set<string>,
  covered: Set<string>,
): string[] =>
  [...repositoryFiles]
    .filter((file) => !isExempt(file))
    .filter((file) => !covered.has(file))
    .toSorted();

const findOxcFilesWithoutProject = (
  repositoryFiles: Set<string>,
  covered: Set<string>,
): string[] =>
  [...repositoryFiles]
    .filter((file) =>
      WORKSPACE_PARENTS.some((parent) => file.startsWith(`${parent}/`)),
    )
    .filter((file) => !isOxcDiscoveryExempt(file))
    .filter((file) => !covered.has(file))
    .toSorted();

const assert = (condition: boolean, message: string): void => {
  if (!condition) {
    panic(message);
  }
};

const selfTestGeneratedProjects = (): void => {
  const generatedProject = "packages/example/src/generated/tsconfig.json";
  const generatedSources = new Set([
    "packages/example/src/generated/contracts.js",
    "packages/example/src/generated/contracts.d.ts",
  ]);
  assert(
    projectAccountingErrors(
      ["packages/example/tsconfig.json", generatedProject],
      [],
      [],
    ).length === 0,
    "must discover a supplemental conventional project without a proxy",
  );
  assert(
    findSourcesWithoutDiscoverableConfig(
      generatedSources,
      generatedSources,
      new Map([[generatedProject, generatedSources]]),
      (config) => config === generatedProject,
    ).length === 0,
    "must cover generated runtime JS and its declaration in their nearest conventional project",
  );
};

const selfTest = (): void => {
  assert(
    repositoryRelativeFile(REPO_ROOT, "bundled:///libs/lib.dom.d.ts", path) ===
      null,
    "Bun's built-in declarations must not enter the repository inventory",
  );
  assert(isTypeScriptFile("src/new-file.ts"), "must recognize .ts files");
  assert(isTypeScriptFile("src/env.d.ts"), "must recognize declaration files");
  assert(isTypeScriptFile("src/view.tsx"), "must recognize .tsx files");
  assert(!isTypeScriptFile("src/view.js"), "must ignore non-TypeScript files");
  assert(
    repositoryRelativeFile(
      String.raw`C:\repository`,
      String.raw`C:\outside\file.ts`,
      path.win32,
    ) === null,
    "must reject a Windows file outside the repository before normalizing separators",
  );
  assert(
    isOxcSourceFile("apps/web/file.js"),
    "must recognize .js files for Oxc",
  );
  assert(
    isOxcSourceFile("apps/web/view.jsx"),
    "must recognize .jsx files for Oxc",
  );

  const parsed = supplementalProjects(
    "bun check -i --no-pretty --all --project=tsconfig.test.json && bun check -i --no-pretty --all --project=e2e/tsconfig.json",
  );
  assert(
    parsed.join(",") === "tsconfig.test.json,e2e/tsconfig.json",
    "must discover supplemental typecheck projects",
  );

  assert(
    turboTypecheckOutputErrors({ tasks: { typecheck: { outputs: [] } } })
      .length === 0,
    "Bun checks must have no incremental Turbo outputs",
  );
  assert(
    turboTypecheckOutputErrors({
      tasks: { typecheck: { outputs: [".cache/tsbuildinfo*.json"] } },
    }).some((error) => error.includes("unexpected .cache/tsbuildinfo")),
    "must reject stale native compiler outputs for Bun checks",
  );

  const inherited = incrementalOptions("apps/mobile/tsconfig.json");
  assert(
    inherited.incremental === true &&
      inherited.tsBuildInfoFile ===
        path.join(REPO_ROOT, "apps/mobile/.cache/tsbuildinfo.json"),
    "multiple presets must resolve configDir at the consuming project",
  );
  assert(
    incrementalProjectErrors([
      "apps/api/tsconfig.json",
      "apps/api/tsconfig.scripts.json",
    ]).length === 0,
    "a project can override its inherited build-info path",
  );

  const duplicateCacheErrors = duplicateBuildInfoErrors([
    {
      buildInfoFile: path.join(
        REPO_ROOT,
        "apps/example/.cache/tsbuildinfo.json",
      ),
      project: "apps/example/tsconfig.json",
    },
    {
      buildInfoFile: path.join(
        REPO_ROOT,
        "apps/example/.cache/tsbuildinfo.json",
      ),
      project: "apps/example/tsconfig.test.json",
    },
  ]);
  assert(
    duplicateCacheErrors.length === 1 &&
      duplicateCacheErrors[0]?.includes("tsconfig.test.json") === true,
    "must reject TypeScript projects that share incremental state",
  );

  const unaccountedProjectErrors = projectAccountingErrors(
    ["apps/example/tsconfig.json", "apps/example/tsconfig.extra.json"],
    [],
    [],
  );
  assert(
    unaccountedProjectErrors.some((error) =>
      error.includes("tsconfig.extra.json"),
    ),
    "must reject a nonstandard CI project without an Oxc proxy or native-only entry",
  );

  const staleProxyErrors = projectAccountingErrors(
    ["apps/example/tsconfig.json"],
    [
      {
        config: "apps/example/scripts/tsconfig.json",
        target: "apps/example/tsconfig.extra.json",
      },
    ],
    [],
  );
  assert(
    staleProxyErrors.some((error) => error.includes("not a nonstandard CI")),
    "must reject an Oxc proxy whose target is no longer a CI project",
  );

  const discoverableConfigs = new Map([
    [
      "apps/example/tsconfig.json",
      new Set([
        "apps/example/src/covered.ts",
        "apps/example/scripts/mismatched.ts",
      ]),
    ],
    [
      "apps/example/scripts/tsconfig.json",
      new Set(["apps/example/scripts/tool.ts"]),
    ],
  ]);
  const sourcesWithoutConfig = findSourcesWithoutDiscoverableConfig(
    new Set([
      "apps/example/src/covered.ts",
      "apps/example/scripts/tool.ts",
      "apps/example/scripts/mismatched.ts",
      "apps/example/excluded.ts",
      "packages/missing/src/uncovered.ts",
    ]),
    new Set([
      "apps/example/src/covered.ts",
      "apps/example/scripts/tool.ts",
      "apps/example/scripts/mismatched.ts",
      "apps/example/excluded.ts",
      "packages/missing/src/uncovered.ts",
    ]),
    discoverableConfigs,
    (config) => discoverableConfigs.has(config),
  );
  assert(
    sourcesWithoutConfig.join(",") ===
      "apps/example/excluded.ts,apps/example/scripts/mismatched.ts,packages/missing/src/uncovered.ts",
    "must use Oxc's nearest config instead of accepting a higher config that covers the source",
  );

  const testProxySources = findSourcesWithoutDiscoverableConfig(
    new Set(["apps/desktop/tests/rpc.golden.test.ts"]),
    new Set(["apps/desktop/tests/rpc.golden.test.ts"]),
    new Map([
      [
        "apps/desktop/tests/tsconfig.json",
        new Set(["apps/desktop/tests/rpc.golden.test.ts"]),
      ],
    ]),
    (config) => config === "apps/desktop/tests/tsconfig.json",
  );
  assert(
    testProxySources.length === 0,
    "must accept a dedicated Oxc proxy for a co-located test project",
  );

  selfTestGeneratedProjects();

  const sourceMaskedByUnregisteredConfig = findSourcesWithoutDiscoverableConfig(
    new Set(["apps/example/scripts/unregistered.ts"]),
    new Set(["apps/example/scripts/unregistered.ts"]),
    new Map([
      [
        "apps/example/tsconfig.json",
        new Set(["apps/example/scripts/unregistered.ts"]),
      ],
    ]),
    (config) =>
      config === "apps/example/scripts/tsconfig.json" ||
      config === "apps/example/tsconfig.json",
  );
  assert(
    sourceMaskedByUnregisteredConfig.join(",") ===
      "apps/example/scripts/unregistered.ts",
    "must reject a nearer physical tsconfig that is absent from CI project discovery",
  );

  const oxcFilesWithoutProject = findOxcFilesWithoutProject(
    new Set([
      "apps/web/covered.js",
      "apps/web/missing.jsx",
      "apps/web/public/prepaint-init.js",
    ]),
    new Set(["apps/web/covered.js"]),
  );
  assert(
    oxcFilesWithoutProject.join(",") === "apps/web/missing.jsx",
    "must reject uncovered JS/JSX while exempting only intentional Oxc exclusions",
  );

  const repository = new Set([
    "src/covered.ts",
    "src/missing.tsx",
    ".oxlint-plugins/__fixtures__/intentionally-invalid.ts",
  ]);
  const covered = new Set(["src/covered.ts"]);
  const uncovered = findUncovered(repository, covered);
  assert(
    uncovered.length === 1 && uncovered[0] === "src/missing.tsx",
    "must reject an uncovered repository source while exempting oxlint fixtures",
  );

  console.log("typecheck-coverage --self-test: PASS");
};

const main = async (): Promise<void> => {
  if (process.argv.at(2) === "--autofix") {
    typecheckAutofixFiles(process.argv.slice(3));
    return;
  }
  const options = parseArgs(process.argv.slice(2));
  if (options.selfTest) {
    selfTest();
    return;
  }

  run([
    "bunx",
    "--bun",
    "--no-install",
    "turbo",
    "run",
    "generate:typecheck-declarations",
    "--filter=@stll/api",
  ]);

  run(["bun", "packages/scripts/src/api-typecheck-partition.ts", "--resolved"]);

  // Autofix checks supplied projects without loading the repository cache audit.
  const { typecheckCacheContractIssues } =
    await import("../packages/scripts/src/typecheck-cache-contract");
  const cacheIssues = await typecheckCacheContractIssues(REPO_ROOT);
  if (cacheIssues.length > 0) {
    panic(cacheIssues.join("\n"));
  }

  const projects = typecheckProjects();
  assertOxcProjectDiscovery(projects);
  const repositoryFiles = repositoryTypeScriptFiles();
  const oxcFiles = repositoryOxcFiles();
  const filesByProject = await coveredFilesByProject(projects);
  assertIncrementalProjectConfigs(projects);
  const covered = coveredFiles(filesByProject);
  const discoverableConfigs = discoverableConfigFiles(projects, filesByProject);
  const sourcesWithoutConfig = findSourcesWithoutDiscoverableConfig(
    oxcFiles,
    covered,
    discoverableConfigs,
    (config) => existsSync(path.join(REPO_ROOT, config)),
  );
  const oxcFilesWithoutProject = findOxcFilesWithoutProject(oxcFiles, covered);
  if (oxcFilesWithoutProject.length > 0) {
    console.error(
      "typecheck-coverage: Oxc workspace JS/JSX/TS/TSX files belong to no CI typecheck project:\n",
    );
    for (const file of oxcFilesWithoutProject) {
      console.error(`  - ${file}`);
    }
    console.error(
      "\nAdd each file to a CI typecheck project, or add a narrowly documented Oxc discovery exception.",
    );
    process.exit(1);
  }
  if (sourcesWithoutConfig.length > 0) {
    console.error(
      "typecheck-coverage: Covered workspace JS/JSX/TS/TSX files have no discoverable Oxc config:\n",
    );
    for (const file of sourcesWithoutConfig) {
      console.error(`  - ${file}`);
    }
    console.error(
      "\nAdd a conventional tsconfig.json ancestor that belongs to CI, or an explicit proxy for its nonstandard CI project.",
    );
    process.exit(1);
  }
  const uncovered = findUncovered(repositoryFiles, covered);

  if (uncovered.length > 0) {
    console.error(
      "typecheck-coverage: TypeScript files belong to no CI typecheck project:\n",
    );
    for (const file of uncovered) {
      console.error(`  - ${file}`);
    }
    console.error(
      "\nAdd each file to the appropriate tsconfig include (and ensure that " +
        "project is run by a CI typecheck script).",
    );
    process.exit(1);
  }

  const candidates = [...repositoryFiles].filter((file) => !isExempt(file));
  console.log(
    `typecheck-coverage: OK. ${candidates.length} TypeScript file(s) covered ` +
      `by ${projects.length} typecheck project(s).`,
  );
};

await main();

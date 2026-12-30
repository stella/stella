import { describe, expect, test } from "bun:test";
import { stat } from "node:fs/promises";
import path from "node:path";
import { setImmediate } from "node:timers/promises";

import {
  isPathInside,
  portablePath,
  repoRelativePath,
} from "@stll/portable-path";

import { flattenWorkflowSteps } from "../../../scripts/workflow-steps";

// Repo root, four levels up from this file (packages/property-testing/src).
const REPO_ROOT = path.resolve(import.meta.dir, "../../..");

/**
 * Guard: every environment variable a test suite reads to decide whether to
 * run (a "CI gate") must be turned on by a workflow that also runs that
 * suite, either directly or through a declared dynamic runner.
 *
 * Env-gated suites (`describe.skipIf(process.env["X"] !== "1")`, or an
 * `if (...) describe.skip else describe`) look like coverage but execute
 * nowhere unless a workflow sets the gate variable and invokes the file.
 * When neither happens, the suite is permanently skipped while still
 * counting as a passing test: an upstream-API drift canary or a Postgres
 * integration suite that never runs. This guard fails the moment a gated
 * file has no workflow that both sets its gate and runs it.
 *
 * Coverage is tracked per (gate, file), not per gate name alone: unrelated
 * suites elsewhere in the repo can reuse the same gate name while never being
 * invoked by any job. Matching only the gate name would treat those as covered
 * because a workflow happens to mention the same string for a different
 * file.
 *
 * Gates are discovered by pattern, not a hardcoded list. The comparison must
 * participate in a recognized skip predicate whose inverse makes the suite
 * active when the environment value equals the literal. Ambiguous inverse
 * gates fail this guard instead of treating a disabling value as activation.
 * Always-present config such as `DATABASE_URL` is not matched, because tests
 * read it without a literal comparison.
 *
 * Dynamic runners declare their gate, activation value, and discovery glob in
 * their workspace's `package.json#ciGateTestRunners`. The workflow must invoke
 * the matching package script from that workspace, or invoke the declared
 * runner directly with its gate activated in that step. The runner reads the same
 * declaration, so its runtime discovery and this guard cannot drift into
 * mirrored lists.
 * Grep discovery steps are matched by their own environment, search directory,
 * and include glob, so newly added matching suites need no exemption.
 *
 * Extension points:
 * - LOCAL_ONLY_GATES: a gate intentionally exercised only in local runs
 *   (never in CI). Documents the exemption instead of silently weakening
 *   the pattern.
 * - UNWIRED_TEST_FILES: a gated file that is not yet wired into any
 *   workflow by design (e.g. a live third-party API smoke suite that is a
 *   separate follow-up decision from the suite this change wires up).
 */
const LOCAL_ONLY_GATES = new Set<string>([
  // Intentional contract regeneration writes reviewed fixtures; CI runs the read-only check.
  "STELLA_UPDATE_PLAN_CONTRACTS",
  // Regenerates the reviewed role and policy censuses; CI runs the read-only comparison.
  // Physical statistics are a local comparison; CI reports the synthetic profile.
  "STELLA_QUERY_PLAN_SCALE_PROFILE",
  // Search timing records wall-clock time, which varies with the machine; it is a local measurement, never a CI gate.
  "SEARCH_TIMING",
]);

// Live-API smoke suites not wired into a workflow. Remove an entry once its
// workflow job exists; the test below rejects entries that no longer declare a
// gate, so this policy list cannot silently retain stale paths.
const UNWIRED_TEST_FILES = new Set<string>();

const TEST_FILE_GLOB = "{apps,packages}/**/*.test.{ts,tsx}";
const PACKAGE_JSON_GLOB = "{apps,packages}/*/package.json";
const WORKFLOW_GLOB = ".github/workflows/*.{yml,yaml}";

// process.env.NAME or process.env["NAME"], compared with ===, !==, ==, or !=
// against a string literal.
const GATE_PATTERN =
  /process\.env(?:\s*\.\s*([A-Z][A-Z0-9_]*)|\[\s*["']([A-Z][A-Z0-9_]*)["']\s*\])\s*(===|!==|==|!=)\s*["']([^"']*)["']/gu;

// This guard's own source names the gate variables in prose; skip it so it
// does not report itself as a gate declaration.
const SELF_PATH = "packages/property-testing/src/ci-gate-coverage.test.ts";

type GateDeclaration = { gate: string; gateValue: string; file: string };

type GateScanResult = {
  declarations: GateDeclaration[];
  unsupported: string[];
};

const directIfComparisonActivatesSuite = (
  sourceAfterComparison: string,
  comparisonTrueWhenEqual: boolean,
): boolean | undefined => {
  const branches =
    /^\s*\)\s*\{\s*(describe(?:\.skip)?)\b[\s\S]*?\}\s*else\s*\{\s*(describe(?:\.skip)?)\b/u.exec(
      sourceAfterComparison,
    );
  if (!branches) {
    return undefined;
  }
  const comparisonTrueSkips = branches[1] === "describe.skip";
  const comparisonFalseSkips = branches[2] === "describe.skip";
  if (comparisonTrueSkips === comparisonFalseSkips) {
    return undefined;
  }
  const activeWhenComparisonTrue = comparisonFalseSkips;
  return comparisonTrueWhenEqual === activeWhenComparisonTrue;
};

const comparisonLiteralActivatesSuite = (
  source: string,
  match: RegExpMatchArray,
): boolean => {
  const operator = match[3];
  const comparisonTrueWhenEqual = operator === "===" || operator === "==";
  const prefix = source.slice(0, match.index);
  if (/describe\s*\.skipIf\(\s*$/u.test(prefix)) {
    return !comparisonTrueWhenEqual;
  }
  if (/if\s*\(\s*$/u.test(prefix)) {
    const sourceAfterComparison = source.slice(
      (match.index ?? 0) + match[0].length,
    );
    return (
      directIfComparisonActivatesSuite(
        sourceAfterComparison,
        comparisonTrueWhenEqual,
      ) ?? false
    );
  }

  const assignment = /const\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*$/u.exec(prefix);
  const identifier = assignment?.[1];
  if (!identifier) {
    return false;
  }

  const skipWhenTrue = new RegExp(
    `describe\\s*\\.skipIf\\(\\s*${identifier}\\s*\\)`,
    "u",
  ).test(source);
  const skipWhenFalse =
    new RegExp(
      `describe\\s*\\.skipIf\\(\\s*!\\s*${identifier}\\s*\\)`,
      "u",
    ).test(source) ||
    new RegExp(
      `if\\s*\\([^)]*!\\s*${identifier}\\b[^)]*\\)\\s*\\{\\s*describe\\.skip`,
      "su",
    ).test(source);
  if (skipWhenTrue === skipWhenFalse) {
    return false;
  }
  const activeWhenComparisonTrue = skipWhenFalse;
  return comparisonTrueWhenEqual === activeWhenComparisonTrue;
};

type ScanGatesOptions = {
  file: string;
  source: string;
};

const scanGates = ({ file, source }: ScanGatesOptions): GateScanResult => {
  const declarations: GateDeclaration[] = [];
  const unsupported: string[] = [];
  for (const match of source.matchAll(GATE_PATTERN)) {
    const gate = match[1] || match[2];
    const gateValue = match[4];
    if (!gate || gateValue === undefined || LOCAL_ONLY_GATES.has(gate)) {
      continue;
    }
    if (!comparisonLiteralActivatesSuite(source, match)) {
      unsupported.push(`${gate} (declared in ${file})`);
      continue;
    }
    declarations.push({ gate, gateValue, file });
  }
  return { declarations, unsupported };
};

const collectGates = async (): Promise<GateScanResult> => {
  const glob = new Bun.Glob(TEST_FILE_GLOB);
  const declarations: GateDeclaration[] = [];
  const unsupported: string[] = [];
  const seen = new Set<string>();
  for await (const found of glob.scan({ cwd: REPO_ROOT })) {
    const relativePath = portablePath(found);
    if (relativePath.includes("node_modules") || relativePath === SELF_PATH) {
      continue;
    }
    const source = await Bun.file(path.resolve(REPO_ROOT, relativePath)).text();
    const scan = scanGates({ file: relativePath, source });
    unsupported.push(...scan.unsupported);
    for (const declaration of scan.declarations) {
      const key = `${declaration.gate} ${declaration.gateValue} ${relativePath}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      declarations.push(declaration);
    }
  }
  return { declarations, unsupported };
};

type WorkflowSource = { path: string; text: string };

type CiGateTestRunner = {
  gate: string;
  gateValue: string;
  packageRoot: string;
  runner: string;
  script: string;
  testFileGlob: string;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const requireString = (
  record: Record<string, unknown>,
  key: string,
  sourcePath: string,
): string => {
  const value = record[key];
  if (typeof value !== "string") {
    throw new TypeError(`${sourcePath} must declare a string ${key}`);
  }
  return value;
};

const isStandaloneRunnerPath = (runner: string): boolean =>
  runner === path.posix.normalize(runner) &&
  !path.posix.isAbsolute(runner) &&
  !runner.startsWith("../") &&
  /^(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+\.[cm]?[jt]sx?$/u.test(runner);

/**
 * A declared runner also names the service connection variables its suites
 * read (`requiredEnv`); runners built on `runGatedTests` refuse to start
 * without them, and every workflow step that runs one must set them.
 */
type DeclaredCiGateTestRunner = CiGateTestRunner & {
  requiredEnv: readonly string[];
};

const readCiGateTestRunners = async (): Promise<DeclaredCiGateTestRunner[]> => {
  const glob = new Bun.Glob(PACKAGE_JSON_GLOB);
  const runners: DeclaredCiGateTestRunner[] = [];
  for await (const found of glob.scan({ cwd: REPO_ROOT })) {
    const relativePath = portablePath(found);
    const packageJson: unknown = JSON.parse(
      await Bun.file(path.resolve(REPO_ROOT, relativePath)).text(),
    );
    if (!isRecord(packageJson)) {
      throw new TypeError(`${relativePath} must contain a JSON object`);
    }
    const runnerDeclarations = packageJson["ciGateTestRunners"];
    if (runnerDeclarations === undefined) {
      continue;
    }
    const scripts = packageJson["scripts"];
    if (!isRecord(runnerDeclarations) || !isRecord(scripts)) {
      throw new TypeError(
        `${relativePath} must declare ciGateTestRunners and scripts as objects`,
      );
    }
    const packageRoot = path.posix.dirname(relativePath);
    for (const [script, declaration] of Object.entries(runnerDeclarations)) {
      if (!isRecord(declaration)) {
        throw new TypeError(
          `${relativePath}#ciGateTestRunners.${script} must be an object`,
        );
      }
      const runner = requireString(declaration, "runner", relativePath);
      if (!isStandaloneRunnerPath(runner)) {
        throw new TypeError(
          `${relativePath}#ciGateTestRunners.${script}.runner must be a standalone relative script path`,
        );
      }
      const runnerPath = path.resolve(REPO_ROOT, packageRoot, runner);
      if (!(await stat(runnerPath)).isFile()) {
        throw new TypeError(
          `${relativePath}#ciGateTestRunners.${script}.runner must exist`,
        );
      }
      const scriptCommand = requireString(scripts, script, relativePath);
      if (scriptCommand !== `bun ${runner}`) {
        throw new TypeError(
          `${relativePath}#scripts.${script} must invoke its declared runner`,
        );
      }
      const requiredEnv = declaration["requiredEnv"];
      if (
        !Array.isArray(requiredEnv) ||
        !requiredEnv.every(
          (name): name is string =>
            typeof name === "string" && /^[A-Z][A-Z0-9_]*$/u.test(name),
        )
      ) {
        throw new TypeError(
          `${relativePath}#ciGateTestRunners.${script}.requiredEnv must list environment variable names`,
        );
      }
      runners.push({
        gate: requireString(declaration, "gate", relativePath),
        gateValue: requireString(declaration, "gateValue", relativePath),
        packageRoot,
        requiredEnv,
        runner,
        script,
        testFileGlob: requireString(declaration, "testFileGlob", relativePath),
      });
    }
  }
  return runners;
};

const readWorkflows = async (): Promise<Workflow[]> => {
  const glob = new Bun.Glob(WORKFLOW_GLOB);
  const workflows: Workflow[] = [];
  // `dot: true` so the scan descends into the hidden `.github` directory.
  for await (const found of glob.scan({ cwd: REPO_ROOT, dot: true })) {
    const relativePath = portablePath(found);
    workflows.push(
      compileWorkflow({
        path: relativePath,
        text: await Bun.file(path.resolve(REPO_ROOT, relativePath)).text(),
      }),
    );
    await setImmediate();
  }
  return workflows;
};

type WorkflowStep = {
  allowsFailure: boolean;
  env: unknown;
  /** Workflow- and job-level `env` the step inherits. */
  inheritedEnvironments: readonly unknown[];
  isUnconditional: boolean;
  run: string;
  workingDirectory: string;
};

type Workflow = {
  path: string;
  text: string;
  environments: unknown[];
  steps: WorkflowStep[];
};

const isDisabledWorkflowCondition = (condition: unknown): boolean =>
  condition === false ||
  (typeof condition === "string" &&
    (condition.trim() === "false" ||
      /^\$\{\{\s*false\s*\}\}$/u.test(condition.trim())));

// Expand YAML and pooled checks once per workflow. Every declaration then
// checks the same in-memory data without reparsing or doing filesystem I/O.
const compileWorkflow = ({
  path: workflowPath,
  text,
}: WorkflowSource): Workflow => {
  const parsed: unknown = Bun.YAML.parse(text);
  if (!isRecord(parsed)) {
    throw new TypeError(`${workflowPath} must contain a YAML object`);
  }
  const environments = [parsed["env"]];
  const steps: WorkflowStep[] = [];
  const jobs = parsed["jobs"];
  if (!isRecord(jobs)) {
    return { path: workflowPath, text, environments, steps };
  }

  for (const job of Object.values(jobs)) {
    if (!isRecord(job)) {
      continue;
    }
    environments.push(job["env"]);
    const inheritedEnvironments = [parsed["env"], job["env"]];
    const jobContinueOnError = job["continue-on-error"];
    const jobAllowsFailure =
      jobContinueOnError !== undefined && jobContinueOnError !== false;
    const jobCondition = job["if"];
    const jobDisabled = isDisabledWorkflowCondition(jobCondition);
    const jobIsUnconditional =
      jobCondition === undefined || jobCondition === true;
    const jobSteps = job["steps"];
    if (!Array.isArray(jobSteps)) {
      continue;
    }
    for (const step of flattenWorkflowSteps(jobSteps)) {
      const env = step["env"];
      environments.push(env);
      const run = step["run"];
      const workingDirectory = step["working-directory"];
      const stepCondition = step["if"];
      if (
        typeof run !== "string" ||
        typeof workingDirectory !== "string" ||
        jobDisabled ||
        isDisabledWorkflowCondition(stepCondition)
      ) {
        continue;
      }
      const stepContinueOnError = step["continue-on-error"];
      steps.push({
        env,
        inheritedEnvironments,
        allowsFailure:
          jobAllowsFailure ||
          (stepContinueOnError !== undefined && stepContinueOnError !== false),
        isUnconditional:
          jobIsUnconditional &&
          (stepCondition === undefined || stepCondition === true),
        run,
        workingDirectory,
      });
    }
  }
  return { path: workflowPath, text, environments, steps };
};

const environmentSetsGate = (
  environment: unknown,
  declaration: Pick<GateDeclaration, "gate" | "gateValue">,
): boolean => {
  if (!isRecord(environment)) {
    return false;
  }
  const value = environment[declaration.gate];
  if (
    typeof value !== "string" &&
    typeof value !== "number" &&
    typeof value !== "boolean"
  ) {
    return false;
  }
  return String(value) === declaration.gateValue;
};

const workflowRunsPackageScript = (
  workflow: Workflow,
  runner: CiGateTestRunner,
): boolean => {
  const invocation = `bun run ${runner.script}`;
  return workflow.steps.some(
    ({ allowsFailure, env, isUnconditional, run, workingDirectory }) =>
      !allowsFailure &&
      workingDirectory === runner.packageRoot &&
      ((isUnconditional && run.trim() === invocation) ||
        (run.trim() === `bun ${runner.runner}` &&
          environmentSetsGate(env, runner))),
  );
};

const commandInvokes = (run: string, command: string): boolean =>
  run
    .split("\n")
    .map((line) => line.trim())
    .some((line) => line === command || line.startsWith(`${command} `));

const environmentDefines = (environment: unknown, name: string): boolean => {
  if (!isRecord(environment)) {
    return false;
  }
  const value = environment[name];
  return (
    (typeof value === "string" && value.trim().length > 0) ||
    typeof value === "number"
  );
};

/**
 * Every step that runs a declared runner sets the service connection
 * variables its suites read, in its own, its job's or its workflow's `env`.
 * Without this, a job can run the suites with no service behind them: the
 * test environment's localhost default hides the missing variable and each
 * suite waits for its deadline instead of failing.
 */
type RunnerEnvironmentDeclaration = Pick<
  DeclaredCiGateTestRunner,
  "packageRoot" | "requiredEnv" | "runner" | "script"
>;

const stepsRunningRunner = (
  workflow: Workflow,
  runner: RunnerEnvironmentDeclaration,
): WorkflowStep[] =>
  workflow.steps.filter(
    ({ run, workingDirectory }) =>
      workingDirectory === runner.packageRoot &&
      (commandInvokes(run, `bun run ${runner.script}`) ||
        commandInvokes(run, `bun ${runner.runner}`)),
  );

const missingRunnerEnvironment = (
  workflow: Workflow,
  runner: RunnerEnvironmentDeclaration,
): string[] =>
  stepsRunningRunner(workflow, runner).flatMap(
    ({ env, inheritedEnvironments, run }) =>
      runner.requiredEnv
        .filter(
          (name) =>
            ![env, ...inheritedEnvironments].some((environment) =>
              environmentDefines(environment, name),
            ),
        )
        .map(
          (name) =>
            `${workflow.path}: \`${run.trim().split("\n", 1).join("")}\` needs ${name}`,
        ),
  );

type RunnerCoversOptions = {
  declaration: GateDeclaration;
  runner: CiGateTestRunner;
  workflows: Workflow[];
};

const runnerCovers = ({
  declaration,
  runner,
  workflows,
}: RunnerCoversOptions): boolean => {
  if (
    runner.gate !== declaration.gate ||
    runner.gateValue !== declaration.gateValue
  ) {
    return false;
  }
  const relativeFile = repoRelativePath(runner.packageRoot, declaration.file);
  if (!isPathInside(runner.packageRoot, declaration.file)) {
    return false;
  }
  return (
    new Bun.Glob(runner.testFileGlob).match(relativeFile) &&
    workflows.some((workflow) => workflowRunsPackageScript(workflow, runner))
  );
};

const workflowSetsGate = (
  workflow: Workflow,
  declaration: GateDeclaration,
): boolean =>
  workflow.environments.some((env) => environmentSetsGate(env, declaration));

const grepDiscoveryCovers = (
  step: WorkflowStep,
  declaration: GateDeclaration,
): boolean => {
  if (step.allowsFailure || !environmentSetsGate(step.env, declaration)) {
    return false;
  }
  // Recognize the literal discovery form used by CI: grep output collected
  // into an array that a `bun test` command in the same step runs. Dynamic
  // shell expressions cannot establish a static search scope.
  const commands = step.run
    .split("\n")
    .filter((line) => !/^\s*#/u.test(line))
    .join("\n");
  const discoveries = commands.matchAll(
    /^\s*mapfile\s+-t\s+([A-Za-z_][A-Za-z0-9_]*)\s+<\s+<\(grep\s+-rl\s+--include=(?:'([^']+)'|"([^"]+)"|([^\s'"|)]+))\s+([A-Z][A-Z0-9_]*)\s+([A-Za-z0-9_./-]+)(?=\s|\)|$)/gmu,
  );
  const testedArrays = new Set(
    commands
      .split("\n")
      .filter((line) => /^\s*bun\s+test\b/u.test(line))
      .flatMap((line) =>
        [...line.matchAll(/"\$\{([A-Za-z_][A-Za-z0-9_]*)\[@\]\}"/gu)].flatMap(
          (reference) => (reference[1] === undefined ? [] : [reference[1]]),
        ),
      ),
  );
  for (const match of discoveries) {
    const array = match[1];
    const include = match[2] ?? match[3] ?? match[4];
    const gate = match[5];
    const directory = match[6];
    if (
      !array ||
      !testedArrays.has(array) ||
      !include ||
      !directory ||
      gate !== declaration.gate
    ) {
      continue;
    }
    const searchRoot = path.posix.join(step.workingDirectory, directory);
    const relativeFile = repoRelativePath(searchRoot, declaration.file);
    if (!isPathInside(searchRoot, declaration.file)) {
      continue;
    }
    // GNU grep applies --include to each basename, including nested files.
    const included = new Bun.Glob(include).match(
      path.posix.basename(relativeFile),
    );
    if (included) {
      return true;
    }
  }
  return false;
};

// Suffixes of a repo-relative path, longest first, dropping at least one
// leading segment each step and stopping before the bare filename. Workflow
// steps run tests from a `working-directory` (e.g. `apps/api`), so the
// command text only ever contains a path relative to that directory, never
// the full repo-relative path. Requiring >= 2 segments avoids treating a
// coincidental filename mention (e.g. in a comment) as evidence the file
// actually runs.
const pathSuffixes = (file: string): string[] => {
  const segments = file.split("/");
  const suffixes: string[] = [];
  for (let dropped = 0; dropped < segments.length - 1; dropped++) {
    suffixes.push(segments.slice(dropped).join("/"));
  }
  return suffixes;
};

// A declaration is wired when some single workflow both sets the gate and
// runs the declaring file. Checking the gate name against the whole
// workflow corpus alone is not enough: see the UNWIRED_TEST_FILES doc above
// for why that produces false coverage.
type IsWiredOptions = {
  declaration: GateDeclaration;
  runners: CiGateTestRunner[];
  workflows: Workflow[];
};

const isWired = ({
  declaration,
  runners,
  workflows,
}: IsWiredOptions): boolean => {
  const suffixes = pathSuffixes(declaration.file);
  const directlyWired = workflows.some(
    (workflow) =>
      workflowSetsGate(workflow, declaration) &&
      suffixes.some((suffix) => workflow.text.includes(suffix)),
  );
  return (
    directlyWired ||
    workflows.some((workflow) =>
      workflow.steps.some((step) => grepDiscoveryCovers(step, declaration)),
    ) ||
    runners.some((runner) => runnerCovers({ declaration, runner, workflows }))
  );
};

describe("ci-gate coverage convention", () => {
  test("sees a gated runner nested in a parallel group and rejects a missing gate", () => {
    const declaration = {
      file: "apps/api/src/db/root.test.ts",
      gate: "STELLA_RUN_POSTGRES_TESTS",
      gateValue: "true",
    };
    const runner = {
      gate: declaration.gate,
      gateValue: declaration.gateValue,
      packageRoot: "apps/api",
      script: "test:postgres",
      runner: "scripts/run-postgres-tests.ts",
      testFileGlob: "src/**/*.test.ts",
    };
    const workflow = (gate: string | undefined) =>
      compileWorkflow({
        path: ".github/workflows/ci.yml",
        text: `jobs:
  postgres-suites:
    runs-on: ubuntu-latest
    steps:
      - parallel:
          - id: nested-runner
            working-directory: apps/api
            env:${gate ? `\n              ${gate}` : ""}
            run: bun scripts/run-postgres-tests.ts`,
      });

    expect(
      runnerCovers({
        declaration,
        runner,
        workflows: [workflow('STELLA_RUN_POSTGRES_TESTS: "true"')],
      }),
    ).toBe(true);
    expect(
      runnerCovers({
        declaration,
        runner,
        workflows: [workflow(undefined)],
      }),
    ).toBe(false);
  });

  test.each([
    {
      file: "apps/api/src/new-corpus-suite.test.ts",
      env: 'STELLA_RUN_CORPUS_ENGINE_TESTS: "true"',
      run: "bun scripts/run-corpus-engine-suites.ts",
      directory: "apps/api",
      condition: "!cancelled()",
      allowsFailure: false,
      covered: true,
    },
    {
      file: "apps/api/src/nested/new-corpus-suite.test.ts",
      env: 'STELLA_RUN_CORPUS_ENGINE_TESTS: "true"',
      run: "bun scripts/run-corpus-engine-suites.ts",
      directory: "apps/api",
      condition: "true",
      allowsFailure: false,
      covered: true,
    },
    {
      file: "apps/api/src/new-corpus-suite.test.ts",
      env: 'STELLA_RUN_CORPUS_ENGINE_TESTS: "false"',
      run: "bun scripts/run-corpus-engine-suites.ts",
      directory: "apps/api",
      condition: "true",
      allowsFailure: false,
      covered: false,
    },
    {
      file: "apps/api/src/new-corpus-suite.test.ts",
      env: 'OTHER_GATE: "true"',
      run: "bun scripts/run-corpus-engine-suites.ts",
      directory: "apps/api",
      condition: "true",
      allowsFailure: false,
      covered: false,
    },
    {
      file: "apps/api/src/new-corpus-suite.test.ts",
      env: 'STELLA_RUN_CORPUS_ENGINE_TESTS: "true"',
      run: "bun scripts/run-corpus-engine-suites.ts || true",
      directory: "apps/api",
      condition: "true",
      allowsFailure: false,
      covered: false,
    },
    {
      file: "apps/api/src/new-corpus-suite.test.ts",
      env: 'STELLA_RUN_CORPUS_ENGINE_TESTS: "true"',
      run: "bun scripts/run-corpus-engine-suites-disabled.ts",
      directory: "apps/api",
      condition: "true",
      allowsFailure: false,
      covered: false,
    },
    {
      file: "apps/api/src/new-corpus-suite.test.ts",
      env: 'STELLA_RUN_CORPUS_ENGINE_TESTS: "true"',
      run: "bun scripts/run-corpus-engine-suites.ts",
      directory: "apps/api",
      condition: "false",
      allowsFailure: false,
      covered: false,
    },
    {
      file: "apps/api/src/new-corpus-suite.test.ts",
      env: 'STELLA_RUN_CORPUS_ENGINE_TESTS: "true"',
      run: "bun scripts/run-corpus-engine-suites.ts",
      directory: "apps/api",
      condition: `\${{ false }}`,
      allowsFailure: false,
      covered: false,
    },
    {
      file: "apps/api/src/new-corpus-suite.test.ts",
      env: 'STELLA_RUN_CORPUS_ENGINE_TESTS: "true"',
      run: "bun scripts/run-corpus-engine-suites.ts",
      directory: "apps/api",
      condition: "true",
      allowsFailure: true,
      covered: false,
    },
    {
      file: "apps/api/src/new-corpus-suite.test.ts",
      env: 'STELLA_RUN_CORPUS_ENGINE_TESTS: "true"',
      run: "bun scripts/run-corpus-engine-suites.ts",
      directory: "apps/web",
      condition: "true",
      allowsFailure: false,
      covered: false,
    },
    {
      file: "apps/web/src/new-corpus-suite.test.ts",
      env: 'STELLA_RUN_CORPUS_ENGINE_TESTS: "true"',
      run: "bun scripts/run-corpus-engine-suites.ts",
      directory: "apps/api",
      condition: "true",
      allowsFailure: false,
      covered: false,
    },
    {
      file: "apps/api/scripts/new-corpus-suite.test.ts",
      env: 'STELLA_RUN_CORPUS_ENGINE_TESTS: "true"',
      run: "bun scripts/run-corpus-engine-suites.ts",
      directory: "apps/api",
      condition: "true",
      allowsFailure: false,
      covered: false,
    },
  ])(
    "declared direct runners preserve gate, invocation and file scope: %o",
    ({ file, env, run, directory, condition, allowsFailure, covered }) => {
      const runner = {
        gate: "STELLA_RUN_CORPUS_ENGINE_TESTS",
        gateValue: "true",
        packageRoot: "apps/api",
        script: "test:corpus",
        runner: "scripts/run-corpus-engine-suites.ts",
        testFileGlob: "src/**/*.test.ts",
      };
      const workflow = compileWorkflow({
        path: ".github/workflows/ci.yml",
        text: `jobs:
  engine:
    runs-on: ubuntu-latest
    steps:
      - env:
          STELLA_RUN_CORPUS_ENGINE_TESTS: "true"
        run: echo gate in another step does not activate the runner
      - working-directory: ${directory}
        if: ${condition}
        continue-on-error: ${allowsFailure}
        env:
          ${env}
        run: ${run}`,
      });
      expect(
        runnerCovers({
          declaration: { file, gate: runner.gate, gateValue: runner.gateValue },
          runner,
          workflows: [workflow],
        }),
      ).toBe(covered);
    },
  );

  test.each([
    {
      run: `mapfile -t files < <(grep -rl --include="*.test.ts" EXAMPLE_GATE src)\n          bun test "\${files[@]}"`,
      condition: "true",
      covered: true,
    },
    {
      run: `mapfile -t files < <(grep -rl --include=*.test.ts EXAMPLE_GATE src | sort)\n          bun test --preload ./setup.ts "\${files[@]}"`,
      condition: "true",
      covered: true,
    },
    {
      run: `mapfile -t files < <(grep -rl --include='*.test.ts' EXAMPLE_GATE src)\n          printf '%s\\n' "\${files[@]}"\n          bun test src/unrelated.test.ts`,
      condition: "true",
      covered: false,
    },
    {
      run: `mapfile -t files < <(grep -rl --include='*.test.ts' EXAMPLE_GATE src)\n          bun test "\${other[@]}"`,
      condition: "true",
      covered: false,
    },
    {
      run: `grep -rl --include='*.test.ts' EXAMPLE_GATE src\n          bun test`,
      condition: "true",
      covered: false,
    },
    {
      run: `# mapfile -t files < <(grep -rl --include='*.test.ts' EXAMPLE_GATE src)\n          bun test "\${files[@]}"`,
      condition: "true",
      covered: false,
    },
    {
      run: `mapfile -t files < <(grep -rl --include='*.test.ts' EXAMPLE_GATE src)\n          bun test "\${files[@]}"`,
      condition: "false",
      covered: false,
    },
  ])(
    "checks discovery execution: $run (if: $condition)",
    ({ run, condition, covered }) => {
      const workflow = compileWorkflow({
        path: ".github/workflows/ci.yml",
        text: `jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - working-directory: apps/api
        if: ${condition}
        env:
          EXAMPLE_GATE: "true"
        run: |
          ${run}`,
      });
      expect(
        isWired({
          declaration: {
            file: "apps/api/src/example.test.ts",
            gate: "EXAMPLE_GATE",
            gateValue: "true",
          },
          runners: [],
          workflows: [workflow],
        }),
      ).toBe(covered);
    },
  );

  test("covers grep discovery only within its step environment and search scope", () => {
    const declaration = {
      file: "apps/api/src/nested/example.test.ts",
      gate: "EXAMPLE_GATE",
      gateValue: "true",
    };
    const cases = [
      {
        file: declaration.file,
        env: 'EXAMPLE_GATE: "true"',
        grepGate: "EXAMPLE_GATE",
        covered: true,
      },
      {
        file: "apps/web/src/example.test.ts",
        env: 'EXAMPLE_GATE: "true"',
        grepGate: "EXAMPLE_GATE",
        covered: false,
      },
      {
        file: "apps/api/src-other/example.test.ts",
        env: 'EXAMPLE_GATE: "true"',
        grepGate: "EXAMPLE_GATE",
        covered: false,
      },
      {
        file: "apps/api/src/example.test.tsx",
        env: 'EXAMPLE_GATE: "true"',
        grepGate: "EXAMPLE_GATE",
        covered: false,
      },
      {
        file: declaration.file,
        env: 'OTHER_GATE: "true"',
        grepGate: "EXAMPLE_GATE",
        covered: false,
      },
      {
        file: declaration.file,
        env: 'EXAMPLE_GATE: "false"',
        grepGate: "EXAMPLE_GATE",
        covered: false,
      },
      {
        file: declaration.file,
        env: 'EXAMPLE_GATE: "true"',
        grepGate: "OTHER_GATE",
        covered: false,
      },
    ];
    for (const { file, env, grepGate, covered } of cases) {
      const workflow = compileWorkflow({
        path: ".github/workflows/ci.yml",
        text: `jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - env:
          EXAMPLE_GATE: "true"
        run: echo gate belongs to another step
      - working-directory: apps/api
        if: \${{ !cancelled() }}
        env:
          ${env}
        run: |
          mapfile -t engine_tests < <(grep -rl --include='*.test.ts' ${grepGate} src | sort)
          bun test "\${engine_tests[@]}"`,
      });
      expect(
        isWired({
          declaration: { ...declaration, file },
          runners: [],
          workflows: [workflow],
        }),
      ).toBe(covered);
    }
  });

  test("requires standalone runner paths", () => {
    expect(isStandaloneRunnerPath("scripts/run-postgres-tests.ts")).toBe(true);
    expect(
      isStandaloneRunnerPath("scripts/run-postgres-tests.ts || true"),
    ).toBe(false);
    expect(isStandaloneRunnerPath("../run-postgres-tests.ts")).toBe(false);
    expect(isStandaloneRunnerPath("/tmp/run-postgres-tests.ts")).toBe(false);
  });

  test("matches workflow gate values as complete YAML scalars", () => {
    const declaration = {
      file: "apps/api/src/example.test.ts",
      gate: "EXAMPLE_GATE",
      gateValue: "1",
    };
    const workflowWithPrefix = compileWorkflow({
      path: ".github/workflows/ci.yml",
      text: `jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - env:
          EXAMPLE_GATE: 10
        run: bun test apps/api/src/example.test.ts`,
    });
    const workflowWithExactValue = compileWorkflow({
      path: ".github/workflows/ci.yml",
      text: `jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - env:
          EXAMPLE_GATE: "1"
        run: bun test apps/api/src/example.test.ts`,
    });

    expect(workflowSetsGate(workflowWithPrefix, declaration)).toBe(false);
    expect(workflowSetsGate(workflowWithExactValue, declaration)).toBe(true);
  });

  test("recognizes direct if-gate predicates and their polarity", () => {
    const file = "apps/api/src/example.test.ts";
    const scan = scanGates({
      file,
      source: `if (process.env["ENABLED_GATE"] !== "1") {
  describe.skip("enabled", () => {});
} else {
  describe("enabled", () => {});
}
if (process.env["INVERSE_GATE"] === "1") {
  describe.skip("inverse", () => {});
} else {
  describe("inverse", () => {});
}`,
    });

    expect(scan).toEqual({
      declarations: [{ file, gate: "ENABLED_GATE", gateValue: "1" }],
      unsupported: [`INVERSE_GATE (declared in ${file})`],
    });
  });

  test("rejects compared values that disable their suites", () => {
    const file = "apps/api/src/example.test.ts";
    const scan = scanGates({
      file,
      source: `describe.skipIf(process.env["DIRECT_GATE"] === "1")("direct", () => {});
const SKIP_INDIRECT = process.env["INDIRECT_GATE"] === "1";
describe.skipIf(SKIP_INDIRECT)("indirect", () => {});`,
    });

    expect(scan).toEqual({
      declarations: [],
      unsupported: [
        `DIRECT_GATE (declared in ${file})`,
        `INDIRECT_GATE (declared in ${file})`,
      ],
    });
  });

  test("reads a gate whose call chain spans lines", () => {
    const file = "apps/api/src/example.test.ts";
    const scan = scanGates({
      file,
      source: `const runSuite = process.env["CHAINED_GATE"] === "true";
describe
  .skipIf(!runSuite)
  .each(["first", "second"])("suite %s", () => {});
const SKIP_CHAINED = process.env["SKIPPED_GATE"] === "true";
describe
  .skipIf(SKIP_CHAINED)
  .each(["first"])("skipped %s", () => {});`,
    });

    expect(scan).toEqual({
      declarations: [{ file, gate: "CHAINED_GATE", gateValue: "true" }],
      unsupported: [`SKIPPED_GATE (declared in ${file})`],
    });
  });

  test("does not cover a suite with a different activation value", () => {
    const declaration = {
      file: "apps/api/src/db/root.test.ts",
      gate: "STELLA_RUN_POSTGRES_TESTS",
      gateValue: "1",
    };
    const runner = {
      gate: "STELLA_RUN_POSTGRES_TESTS",
      gateValue: "true",
      packageRoot: "apps/api",
      script: "test:postgres",
      runner: "scripts/run-postgres-tests.ts",
      testFileGlob: "src/**/*.test.{ts,tsx}",
    };
    const workflows = [
      compileWorkflow({
        path: ".github/workflows/ci.yml",
        text: `jobs:
  postgres-suites:
    runs-on: ubuntu-latest
    steps:
      - name: Run gated tests
        working-directory: apps/api
        run: bun run test:postgres`,
      }),
    ];

    expect(runnerCovers({ declaration, runner, workflows })).toBe(false);
  });

  test("does not accept a longer package script name", () => {
    const runner = {
      gate: "STELLA_RUN_POSTGRES_TESTS",
      gateValue: "true",
      packageRoot: "apps/api",
      script: "test:postgres",
      runner: "scripts/run-postgres-tests.ts",
      testFileGlob: "src/**/*.test.{ts,tsx}",
    };
    const workflow = compileWorkflow({
      path: ".github/workflows/ci.yml",
      text: `jobs:
  postgres-suites:
    runs-on: ubuntu-latest
    steps:
      - name: Run gated tests
        working-directory: apps/api
        run: bun run test:postgres-disabled`,
    });

    expect(workflowRunsPackageScript(workflow, runner)).toBe(false);
  });

  test("does not accept a runner that can be skipped or masked", () => {
    const runner = {
      gate: "STELLA_RUN_POSTGRES_TESTS",
      gateValue: "true",
      packageRoot: "apps/api",
      script: "test:postgres",
      runner: "scripts/run-postgres-tests.ts",
      testFileGlob: "src/**/*.test.{ts,tsx}",
    };
    const shellMasked = compileWorkflow({
      path: ".github/workflows/ci.yml",
      text: `jobs:
  postgres-suites:
    runs-on: ubuntu-latest
    steps:
      - working-directory: apps/api
        run: bun run test:postgres || true`,
    });
    const continueOnError = compileWorkflow({
      path: ".github/workflows/ci.yml",
      text: `jobs:
  postgres-suites:
    runs-on: ubuntu-latest
    steps:
      - continue-on-error: true
        working-directory: apps/api
        run: bun run test:postgres`,
    });
    const disabled = compileWorkflow({
      path: ".github/workflows/ci.yml",
      text: `jobs:
  postgres-suites:
    runs-on: ubuntu-latest
    steps:
      - if: false
        working-directory: apps/api
        run: bun run test:postgres`,
    });
    const disabledJob = compileWorkflow({
      path: ".github/workflows/ci.yml",
      text: `jobs:
  postgres-suites:
    if: false
    runs-on: ubuntu-latest
    steps:
      - working-directory: apps/api
        run: bun run test:postgres`,
    });

    expect(workflowRunsPackageScript(shellMasked, runner)).toBe(false);
    expect(workflowRunsPackageScript(continueOnError, runner)).toBe(false);
    expect(workflowRunsPackageScript(disabled, runner)).toBe(false);
    expect(workflowRunsPackageScript(disabledJob, runner)).toBe(false);
  });

  test("keeps the package directory and invocation in one workflow step", () => {
    const runner = {
      gate: "STELLA_RUN_POSTGRES_TESTS",
      gateValue: "true",
      packageRoot: "apps/api",
      script: "test:postgres",
      runner: "scripts/run-postgres-tests.ts",
      testFileGlob: "src/**/*.test.{ts,tsx}",
    };
    const separateSteps = compileWorkflow({
      path: ".github/workflows/ci.yml",
      text: `jobs:
  postgres-suites:
    runs-on: ubuntu-latest
    steps:
      - working-directory: apps/api
        run: bun run src/db/migrate.ts
      - run: bun run test:postgres`,
    });
    const sameUnnamedStep = compileWorkflow({
      path: ".github/workflows/ci.yml",
      text: `jobs:
  postgres-suites:
    runs-on: ubuntu-latest
    steps:
      - run: bun run test:postgres
        working-directory: apps/api`,
    });

    expect(workflowRunsPackageScript(separateSteps, runner)).toBe(false);
    expect(workflowRunsPackageScript(sameUnnamedStep, runner)).toBe(true);
  });

  test.each([
    {
      jobEnv: "",
      stepEnv: "",
      run: "bun run test:postgres --workers=4",
      missing: ["REDIS_URL"],
    },
    {
      jobEnv: "\n      REDIS_URL: redis://127.0.0.1:6379",
      stepEnv: "",
      run: "bun run test:postgres",
      missing: [],
    },
    {
      jobEnv: "",
      stepEnv: "\n          REDIS_URL: redis://127.0.0.1:6379",
      run: "bun run test:postgres --workers=4",
      missing: [],
    },
    {
      jobEnv: "",
      stepEnv: '\n          REDIS_URL: ""',
      run: "bun run test:postgres",
      missing: ["REDIS_URL"],
    },
    {
      jobEnv: "",
      stepEnv: "",
      run: "bun scripts/run-postgres-tests.ts",
      missing: ["REDIS_URL"],
    },
    {
      jobEnv: "",
      stepEnv: "",
      run: "bun run test:postgres-extra",
      missing: [],
    },
  ])(
    "a step running a declared runner sets its service environment: %o",
    ({ jobEnv, stepEnv, run, missing }) => {
      const workflow = compileWorkflow({
        path: ".github/workflows/nightly.yml",
        text: `env:
  DATABASE_URL: postgres://127.0.0.1:5432/stella
jobs:
  postgres-suites:
    runs-on: ubuntu-latest
    env:${jobEnv || " {}"}
    steps:
      - working-directory: apps/api
        env:${stepEnv || " {}"}
        run: ${run}`,
      });
      expect(
        missingRunnerEnvironment(workflow, {
          packageRoot: "apps/api",
          requiredEnv: ["DATABASE_URL", "REDIS_URL"],
          runner: "scripts/run-postgres-tests.ts",
          script: "test:postgres",
        }),
      ).toEqual(
        missing.map(
          (name) => `.github/workflows/nightly.yml: \`${run}\` needs ${name}`,
        ),
      );
    },
  );

  test("every workflow step running a declared runner sets its service environment", async () => {
    const [workflows, runners] = await Promise.all([
      readWorkflows(),
      readCiGateTestRunners(),
    ]);
    // Sanity: each declared runner is still recognized where CI runs it, so
    // an empty result below means covered, not undetected.
    const unrecognized = runners
      .filter(
        (runner) =>
          !workflows.some(
            (workflow) => stepsRunningRunner(workflow, runner).length > 0,
          ),
      )
      .map(({ script }) => script);
    expect(unrecognized).toEqual([]);

    const missing = workflows.flatMap((workflow) =>
      runners.flatMap((runner) => missingRunnerEnvironment(workflow, runner)),
    );
    expect(missing.toSorted()).toEqual([]);
  });

  // The repository-wide source scan needs headroom for filesystem contention.
  test("every env-gated test suite has a workflow that runs it with its gate set", async () => {
    const [gateScan, workflows, runners] = await Promise.all([
      collectGates(),
      readWorkflows(),
      readCiGateTestRunners(),
    ]);
    const { declarations, unsupported } = gateScan;

    expect(unsupported.toSorted()).toEqual([]);

    // Sanity: the known gates must still be discovered by the pattern.
    // A miss here means the detection rotted, not that coverage is fine.
    const discoveredGates = [
      ...new Set(declarations.map((d) => d.gate)),
    ].toSorted();
    expect(discoveredGates).toEqual(
      expect.arrayContaining(["SMOKE_TEST", "STELLA_RUN_POSTGRES_TESTS"]),
    );

    const discoveredFiles = new Set(
      declarations.map((declaration) => declaration.file),
    );
    const staleExemptions = [...UNWIRED_TEST_FILES]
      .filter((file) => !discoveredFiles.has(file))
      .toSorted();
    expect(staleExemptions).toEqual([]);

    const uncovered: string[] = [];
    for (const declaration of declarations) {
      // Let the watchdog and the test deadline run between coverage checks.
      await setImmediate();
      if (
        !UNWIRED_TEST_FILES.has(declaration.file) &&
        !isWired({ declaration, runners, workflows })
      ) {
        uncovered.push(`${declaration.gate} (declared in ${declaration.file})`);
      }
    }
    expect(uncovered.toSorted()).toEqual([]);
  }, 30_000);
});

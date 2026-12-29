import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import { isCanonicalFailureCancellation } from "./ci-cancellation-contract";
import { isRepositoryCheckoutAction } from "./ci-job-classification/checkout-actions";
import { definitelyFalse, hasStatusCheckFunction } from "./github-expression";
import { lexShell } from "./install-free-ci";
import {
  NETWORK_DEPTH_METHOD,
  prepareComparisonBaseline,
  validateBaselineFile,
} from "./network-baseline-scope";
import { flattenWorkflowSteps } from "./workflow-steps";

const githubExpression = (value: string) => ["$", "{{ ", value, " }}"].join("");

const entry = (depth: number) => ({ depth, requests: [`GET /${depth}`] });

const routeTree = `
import { Route as rootRouteImport } from './routes/__root'
import { Route as IndexRouteImport } from './routes/index'
import { Route as ProtectedRouteImport } from './routes/_protected'
import { Route as ChatRouteRouteImport } from './routes/_protected.chat/route'
import { Route as ChatRouteImport } from './routes/_protected.chat/index'
import { Route as SettingsRouteImport } from './routes/_protected.settings/index'
declare module '@tanstack/react-router' {
  interface FileRoutesByPath {
    '/': {
      id: '/'
      path: '/'
      fullPath: '/'
      preLoaderRoute: typeof IndexRouteImport
      parentRoute: typeof rootRouteImport
    }
    '/_protected': {
      id: '/_protected'
      path: ''
      fullPath: '/'
      preLoaderRoute: typeof ProtectedRouteImport
      parentRoute: typeof rootRouteImport
    }
    '/_protected/chat': {
      id: '/_protected/chat'
      path: '/chat'
      fullPath: '/chat'
      preLoaderRoute: typeof ChatRouteRouteImport
      parentRoute: typeof ProtectedRoute
    }
    '/_protected/chat/': {
      id: '/_protected/chat/'
      path: '/'
      fullPath: '/chat/'
      preLoaderRoute: typeof ChatRouteImport
      parentRoute: typeof ChatRouteRoute
    }
    '/settings': {
      id: '/settings'
      path: '/settings'
      fullPath: '/settings'
      preLoaderRoute: typeof SettingsRouteImport
      parentRoute: typeof ProtectedRoute
    }
  }
}`;

describe("network baseline scope", () => {
  const scopedRoutes = (changedPaths: string[], tree = routeTree) =>
    prepareComparisonBaseline({
      base: {},
      changedPaths,
      baseRouteTree: routeTree,
      routeTree: tree,
      declarations: [],
    }).changedRoutes;

  test("index route changes include their redirect target and leave unrelated routes strict", () => {
    expect(
      scopedRoutes(["apps/web/src/routes/_protected.chat/index.tsx"]),
    ).toEqual(["/chat", "/chat target"]);
  });

  test("pathless layout changes scope its route and descendants", () => {
    expect(scopedRoutes(["apps/web/src/routes/_protected.tsx"])).toEqual([
      "/",
      "/ target",
      "/chat",
      "/chat target",
      "/settings",
      "/settings target",
    ]);
  });

  test("deleted routes remain scoped from the base tree", () => {
    const tree = routeTree.replace(
      / {4}'\/_protected\/chat\/': \{[\s\S]*?^ {4}\}\n/gmu,
      "",
    );
    expect(tree).not.toBe(routeTree);
    expect(
      scopedRoutes(["apps/web/src/routes/_protected.chat/index.tsx"], tree),
    ).toEqual(["/chat", "/chat target"]);
  });

  test("root changes include every route and an unrelated source includes none", () => {
    expect(scopedRoutes(["apps/web/src/routes/__root.tsx"])).toEqual([
      "/",
      "/ target",
      "/chat",
      "/chat target",
      "/settings",
      "/settings target",
    ]);
    expect(scopedRoutes(["apps/web/src/component.tsx"])).toEqual([]);
  });

  test("rejects a budget for a request the route does not record", () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "network-baseline-"));
    try {
      for (const field of ["requestCounts", "dbQueries", "responseSizes"]) {
        const file = path.join(directory, `${field}.json`);
        writeFileSync(
          file,
          JSON.stringify({ "/": { ...entry(1), [field]: { "GET /gone": 1 } } }),
        );
        const result = Bun.spawnSync([
          "bun",
          "scripts/network-baseline-scope.ts",
          "validate",
          file,
        ]);
        expect(result.exitCode, field).toBe(1);
        writeFileSync(
          file,
          JSON.stringify({ "/": { ...entry(1), [field]: { "GET /1": 1 } } }),
        );
        expect(validateBaselineFile(file)["/"]?.requests).toEqual(["GET /1"]);
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 60_000);

  test.each([undefined, "timing-v1", "round-barrier-v1"])(
    "validates and preserves the recording depth method (%s)",
    (depthMethod) => {
      const directory = mkdtempSync(path.join(os.tmpdir(), "network-method-"));
      const file = path.join(directory, "baseline.json");
      const recorded = {
        "/chat": {
          ...entry(2),
          ...(depthMethod === undefined ? {} : { depthMethod }),
        },
      };
      try {
        writeFileSync(file, JSON.stringify(recorded));
        const validated = validateBaselineFile(file);
        expect(validated).toEqual(recorded);
        expect(
          prepareComparisonBaseline({
            base: validated,
            changedPaths: [],
            baseRouteTree: routeTree,
            routeTree,
            declarations: [],
          }).baseline,
        ).toEqual(recorded);
        // A declaration carries the current method (stamped when absent); a
        // stale method is refused, covered by the fail-closed cases below.
        if (depthMethod !== "timing-v1") {
          expect(
            prepareComparisonBaseline({
              base: {},
              changedPaths: [],
              baseRouteTree: routeTree,
              routeTree,
              declarations: [
                {
                  route: "/chat",
                  reason: "Recorded budget",
                  budget: recorded["/chat"],
                },
              ],
            }).baseline,
          ).toEqual({
            "/chat": {
              ...recorded["/chat"],
              depthMethod: NETWORK_DEPTH_METHOD,
            },
          });
        }
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );

  test("validates schema and rejects oversized files and symlinks", () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "network-baseline-"));
    const validPath = path.join(directory, "baseline.json");
    const oversizedPath = path.join(directory, "oversized.json");
    const symlinkPath = path.join(directory, "linked.json");
    try {
      writeFileSync(validPath, JSON.stringify({ "/": entry(1) }));
      expect(validateBaselineFile(validPath)).toEqual({ "/": entry(1) });
      writeFileSync(oversizedPath, " ".repeat(5 * 1024 * 1024 + 1));
      symlinkSync(validPath, symlinkPath);
      for (const { file, message } of [
        { file: oversizedPath, message: "exceeds" },
        { file: symlinkPath, message: "must not be a symlink" },
      ]) {
        const result = Bun.spawnSync([
          "bun",
          "scripts/network-baseline-scope.ts",
          "validate",
          file,
        ]);
        expect(result.exitCode).toBe(1);
        expect(result.stderr.toString()).toContain(message);
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 60_000);
});

// Older than every fixture commit, so one page settles the whole history.
const RUN_CREATED_AT = "2020-01-01T00:00:00Z";

// Recorder and publisher share a read-only, main-only authority boundary.
type WorkflowJob = {
  if?: string;
  needs?: string | string[];
  permissions?: unknown;
  outputs?: Record<string, string>;
  env?: unknown;
  steps: readonly {
    id?: string;
    name?: string;
    if?: string;
    uses?: string;
    run?: string;
    env?: Record<string, string>;
    with?: Record<string, unknown>;
  }[];
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isWorkflowJobs = (value: unknown): value is Record<string, WorkflowJob> =>
  isRecord(value) &&
  Object.values(value).every(
    (job) => isRecord(job) && Array.isArray(job["steps"]),
  );

const workflowSource = (file: string): string =>
  readFileSync(
    path.join(import.meta.dirname, "..", ".github", "workflows", file),
    "utf-8",
  );

const PREPARE_BASELINE_ACTION = "./.github/actions/prepare-network-baseline";

/** A step's text field; a literal `if: true` has no status function either. */
const stepText = (
  step: Record<string, unknown> | undefined,
  field: "id" | "if" | "name" | "run",
): string => {
  const value = step?.[field];
  return typeof value === "string" ? value : "";
};

/** Workflow, job and step `env`, outermost first: the innermost value wins. */
const effectiveEnv = (scopes: readonly unknown[]): Record<string, unknown> =>
  Object.assign({}, ...scopes.filter(isRecord));

/** The words a shell step passes to its commands, whatever their quoting. */
const shellWords = (run: string): string[] =>
  lexShell(run).flatMap((event) => {
    if (event.type === "command") {
      return [...event.words];
    }
    // Source the lexer cannot read is searched as a whole.
    return event.type === "unparsed" ? [run] : [];
  });

/** A step, with its effective env, that reads the budget the preparation writes. */
const readsPreparedBaseline = (step: Record<string, unknown>): boolean => {
  const words = shellWords(stepText(step, "run"));
  const profile = effectiveEnv([step["env"]])["E2E_EXECUTION_PROFILE"];
  return (
    words.some(
      (word) =>
        word.includes("route-smoke.spec.ts") ||
        word.includes(".network-baseline-context.json"),
    ) ||
    // An inherited profile also reaches steps that run no browser tests.
    (profile === "network-baseline" &&
      words.some((word) => word.includes("test:e2e")))
  );
};

// The recording workflow offers only these two modes; any other value compares.
const RECORDING_MODE = githubExpression("inputs.mode || 'write'");
const RECORDING_MODES: ReadonlySet<unknown> = new Set([
  "write",
  "rewrite",
  RECORDING_MODE,
]);

/** A recorder writes the budget, so it may start without a prepared one. */
const recordsBaseline = (step: Record<string, unknown>): boolean => {
  const env = step["env"];
  return isRecord(env) && RECORDING_MODES.has(env["E2E_NETWORK_BASELINE"]);
};

type RunsWithoutPreparationOptions = {
  reader: Record<string, unknown>;
  preparation: Record<string, unknown> | undefined;
  outcome: "failure" | "skipped";
};

/** Whether the reader's condition can hold after this preparation outcome. */
const runsWithoutPreparation = ({
  reader,
  preparation,
  outcome,
}: RunsWithoutPreparationOptions): boolean => {
  const condition = stepText(reader, "if") || "success()";
  // GitHub adds success() to a condition without a status function. It is false
  // after a failure, and an unconditional step is skipped only after one.
  const implicitSuccess =
    stepText(reader, "if") === "" || !hasStatusCheckFunction(condition);
  if (
    implicitSuccess &&
    (outcome === "failure" || preparation?.["if"] === undefined)
  ) {
    return false;
  }
  return !definitelyFalse(condition, {
    values: {
      [`steps.${stepText(preparation, "id")}.outcome`]: outcome,
    },
    // An earlier failure or the step's own condition can skip the preparation.
    status:
      outcome === "failure"
        ? { always: true, cancelled: false, failure: true, success: false }
        : { always: true, cancelled: false },
  });
};

type PreparedBaselineProblemsOptions = {
  job: string;
  steps: Record<string, unknown>[];
  /** The workflow's and the job's `env`. */
  inheritedEnv?: readonly unknown[];
};

/** Readers of the prepared budget that can run although it was not prepared. */
const preparedBaselineProblems = ({
  job,
  steps: declaredSteps,
  inheritedEnv = [],
}: PreparedBaselineProblemsOptions): string[] => {
  const steps = declaredSteps.map((step): Record<string, unknown> => ({
    ...step,
    env: effectiveEnv([...inheritedEnv, step["env"]]),
  }));
  const prepare = steps.findIndex(
    (step) => step["uses"] === PREPARE_BASELINE_ACTION,
  );
  const readers = steps.flatMap((step, index) =>
    readsPreparedBaseline(step) ? [{ step, index }] : [],
  );
  if (prepare === -1) {
    return readers.map(
      ({ step }) =>
        `${job}: "${stepText(step, "name")}" has no baseline preparation`,
    );
  }
  if (readers.length === 0) {
    return [`${job}: no step is known to read the prepared baseline`];
  }
  const preparation = steps[prepare];
  // success() holds after a tolerated failure, so it would guard nothing.
  const toleratesFailure =
    (preparation?.["continue-on-error"] ?? false) !== false;
  return [
    ...(toleratesFailure
      ? [`${job}: the baseline preparation continues on error`]
      : []),
    ...readers.flatMap(({ step, index }) => {
      const name = `${job}: "${stepText(step, "name")}"`;
      if (index < prepare) {
        return [`${name} runs before the baseline preparation`];
      }
      const outcomes = recordsBaseline(step)
        ? (["failure"] as const)
        : (["failure", "skipped"] as const);
      return outcomes
        .filter((outcome) =>
          runsWithoutPreparation({ reader: step, preparation, outcome }),
        )
        .map(
          (outcome) => `${name} runs after a baseline preparation: ${outcome}`,
        );
    }),
  ];
};

const readWorkflowJobs = (file: string): Record<string, WorkflowJob> => {
  const parsed: unknown = Bun.YAML.parse(workflowSource(file));
  const jobs = isRecord(parsed) ? parsed["jobs"] : undefined;
  if (!isRecord(jobs)) {
    return expect.unreachable(`${file} has no jobs`);
  }
  // Reusable-workflow calls (`uses:` jobs) have no steps to inspect.
  const stepJobs = Object.fromEntries(
    Object.entries(jobs).filter(
      ([, job]) => isRecord(job) && Array.isArray(job["steps"]),
    ),
  );
  return isWorkflowJobs(stepJobs)
    ? stepJobs
    : expect.unreachable(`${file} has malformed jobs`);
};

describe("network baseline workflows", () => {
  test("preparation generates revision trees instead of reading a committed route tree", () => {
    const script = readFileSync(
      path.join(
        import.meta.dirname,
        "..",
        ".github/actions/prepare-network-baseline/prepare.sh",
      ),
      "utf-8",
    );
    expect(script).not.toMatch(/git\s+show[^\n]*routeTree\.gen\.ts/u);
    expect(script).not.toContain("apps/web/src/routeTree.gen.ts");
    expect(script).toContain(
      'network-baseline-route-tree.ts "$repository" "$since" "$base_tree"',
    );
    expect(script).toContain(
      'network-baseline-route-tree.ts "$repository" "$head" "$head_tree"',
    );
    for (const file of ["ci.yml", "network-baseline-record.yml"]) {
      for (const job of Object.values(readWorkflowJobs(file))) {
        const prepare = job.steps.findIndex(
          (step) => step.uses === "./.github/actions/prepare-network-baseline",
        );
        if (prepare === -1) {
          continue;
        }
        const install = job.steps.findIndex(
          (step) => step.name === "Install dependencies",
        );
        expect(install, file).toBeGreaterThan(-1);
        expect(prepare, file).toBeGreaterThan(install);
      }
    }
  });

  test("recordings run only on main and carry an immutable source identity", () => {
    const source = workflowSource("network-baseline-record.yml");
    const parsed: unknown = Bun.YAML.parse(source);
    expect(isRecord(parsed) && parsed["on"]).toMatchObject({
      schedule: [{ cron: "17 2 * * *" }],
      workflow_dispatch: {},
    });
    if (!isRecord(parsed) || !isRecord(parsed["on"])) {
      expect.unreachable("workflow triggers");
    }
    expect(parsed["on"]["pull_request"]).toBeUndefined();
    expect(parsed["on"]["push"]).toBeUndefined();
    const jobs = readWorkflowJobs("network-baseline-record.yml");
    expect(jobs["build"]?.if).toContain("github.ref == 'refs/heads/main'");
    expect(jobs["record"]?.needs).toBe("build");
    expect(jobs["build"]?.permissions).toEqual({ contents: "read" });
    expect(jobs["record"]?.permissions).toEqual({
      contents: "read",
      packages: "read",
      actions: "read",
    });
    const record = jobs["record"] ?? expect.unreachable("record job");
    const seed = record.steps.findIndex(
      (step) => step.uses === "./.github/actions/prepare-network-baseline",
    );
    expect(seed).toBeGreaterThan(-1);
    expect(record.steps.at(seed)).toMatchObject({
      if: "(inputs.mode || 'write') == 'write'",
      with: {
        "base-sha": githubExpression("github.sha"),
        token: githubExpression("github.token"),
        purpose: "recording",
      },
    });
    expect(
      record.steps.findIndex((step) => step.env?.["E2E_NETWORK_BASELINE"]),
    ).toBeGreaterThan(seed);
    expect(source).toContain(
      `network-baseline-record-${githubExpression("github.sha")}`,
    );
    expect(source).toContain(`E2E_NETWORK_BASELINE: ${RECORDING_MODE}`);
    expect(source).not.toMatch(/\bsecrets\.(?!GITHUB_TOKEN\b)\w/u);
    expect(
      record.steps.filter((step) =>
        step.run?.includes("setup-playwright/run-in-image.sh"),
      ),
    ).toHaveLength(2);
    const browserPreparation = record.steps.findIndex(
      (step) =>
        step.run?.includes("setup-playwright/run-in-image.sh") &&
        step.run.endsWith(" --prepare"),
    );
    const registryCleanup = record.steps.findIndex(
      (step) => step.run === "docker logout ghcr.io",
    );
    const browserRecording = record.steps.findIndex(
      (step) =>
        step.run?.includes("setup-playwright/run-in-image.sh") &&
        step.run.includes("test:e2e -- route-smoke.spec.ts"),
    );
    expect(browserPreparation).toBeGreaterThan(seed);
    expect(registryCleanup).toBeGreaterThan(browserPreparation);
    expect(record.steps.at(registryCleanup)?.if).toBe("always()");
    expect(browserRecording).toBeGreaterThan(registryCleanup);
    expect(record.steps.at(browserRecording)?.env).toMatchObject({
      E2E_NETWORK_BASELINE: RECORDING_MODE,
    });
    for (const job of Object.values(jobs)) {
      for (const step of job.steps) {
        if (isRepositoryCheckoutAction(step.uses)) {
          expect(step.with?.["persist-credentials"]).toBe(false);
          expect(step.with?.["ref"]).toBe(githubExpression("github.sha"));
        }
      }
    }
  });

  test("delivery validates successful main recordings with no branch write authority", () => {
    const source = workflowSource("network-baseline-deliver.yml");
    const jobs = readWorkflowJobs("network-baseline-deliver.yml");
    expect(Object.keys(jobs)).toEqual(["deliver"]);
    const deliver = jobs["deliver"] ?? expect.unreachable("delivery job");
    const parsed: unknown = Bun.YAML.parse(source);
    expect(isRecord(parsed) && parsed["on"]).toEqual({ workflow_call: null });
    expect(deliver.if).toContain("github.ref == 'refs/heads/main'");
    expect(deliver.if).toContain(
      "github.workflow_ref == format('{0}/.github/workflows/network-baseline-record.yml@refs/heads/main', github.repository)",
    );
    expect(deliver.if).toContain(
      `contains(fromJSON('["schedule", "workflow_dispatch"]'), github.event_name)`,
    );
    const caller: unknown = Bun.YAML.parse(
      workflowSource("network-baseline-record.yml"),
    );
    expect(
      isRecord(caller) && isRecord(caller["jobs"]) && caller["jobs"]["deliver"],
    ).toMatchObject({
      needs: "record",
      uses: "./.github/workflows/network-baseline-deliver.yml",
      permissions: { actions: "read", contents: "read" },
    });
    expect(source).not.toContain("github.event.workflow_run");
    expect(source).toContain(`RUN_ID: ${githubExpression("github.run_id")}`);
    expect(source).toContain(`RECORDED_SHA: ${githubExpression("github.sha")}`);
    expect(deliver.permissions).toEqual({ actions: "read", contents: "read" });
    const validation = deliver.steps.findIndex((step) =>
      step.run?.includes(" validate "),
    );
    const publication = deliver.steps.findIndex(
      (step) =>
        step.with?.["name"] ===
        `network-baseline-main-${githubExpression("github.sha")}`,
    );
    expect(validation).toBeGreaterThan(-1);
    expect(publication).toBeGreaterThan(validation);
    expect(source).not.toContain("signed-commit");
    expect(source).not.toContain("secrets.");
  });

  test("no step reads a baseline that was not prepared", () => {
    const directory = path.join(import.meta.dirname, "../.github/workflows");
    const users: string[] = [];
    const problems = readdirSync(directory)
      .filter((file) => /\.ya?ml$/u.test(file))
      .flatMap((file) => {
        const workflow: unknown = Bun.YAML.parse(workflowSource(file));
        const workflowEnv = isRecord(workflow) ? workflow["env"] : undefined;
        return Object.entries(readWorkflowJobs(file)).flatMap(
          ([name, { steps, env }]) => {
            const job = `${file}:${name}`;
            const flattened = flattenWorkflowSteps(steps);
            if (
              flattened.some((step) => step["uses"] === PREPARE_BASELINE_ACTION)
            ) {
              users.push(job);
            }
            return preparedBaselineProblems({
              job,
              steps: flattened,
              inheritedEnv: [workflowEnv, env],
            });
          },
        );
      });
    expect(problems).toEqual([]);
    expect(users.toSorted()).toEqual([
      "ci.yml:ci-checks-rest",
      "ci.yml:e2e-production-shard",
      "ci.yml:route-smoke",
      "network-baseline-record.yml:record",
      "route-scale-nightly.yml:measure",
    ]);
  });

  test("a comparison that ignores its preparation is reported", () => {
    const prepare = { id: "budget", uses: PREPARE_BASELINE_ACTION };
    const compare = (condition?: string) => ({
      name: "Compare",
      run: "bun --filter @stll/web test:e2e -- route-smoke.spec.ts",
      ...(condition === undefined ? {} : { if: condition }),
    });
    const problems = (...steps: Record<string, unknown>[]) =>
      preparedBaselineProblems({ job: "job", steps });
    const bound = githubExpression(
      "!cancelled() && steps.budget.outcome == 'success'",
    );
    expect(problems(prepare, compare())).toEqual([]);
    expect(problems(prepare, compare("matrix.shard == 1"))).toEqual([]);
    expect(problems(prepare, compare(bound))).toEqual([]);
    const after = (outcome: string) =>
      `job: "Compare" runs after a baseline preparation: ${outcome}`;
    for (const [condition, outcomes] of [
      ["always()", ["failure", "skipped"]],
      [
        "!cancelled() && steps.stack.outcome == 'success'",
        ["failure", "skipped"],
      ],
      [
        "!cancelled() || steps.budget.outcome == 'success'",
        ["failure", "skipped"],
      ],
      ["!cancelled() && steps.budget.outcome != 'skipped'", ["failure"]],
      ["!cancelled() && steps.budget.outcome != 'failure'", ["skipped"]],
    ] as const) {
      expect(
        problems(prepare, compare(githubExpression(condition))),
        condition,
      ).toEqual(outcomes.map(after));
    }
    // A preparation with its own condition can be skipped in a passing job.
    const conditional = { ...prepare, if: "matrix.shard == 1" };
    expect(problems(conditional, compare())).toEqual([after("skipped")]);
    expect(
      problems(conditional, compare("steps.budget.outcome == 'success'")),
    ).toEqual([]);
    for (const [mode, expected] of [
      ["write", []],
      ["rewrite", []],
      [RECORDING_MODE, []],
      ["", [after("skipped")]],
      [null, [after("skipped")]],
      ["compare", [after("skipped")]],
      [githubExpression("inputs.mode"), [after("skipped")]],
    ] as const) {
      expect(
        problems(conditional, {
          ...compare(),
          env: { E2E_NETWORK_BASELINE: mode },
        }),
        String(mode),
      ).toEqual([...expected]);
    }
    for (const tolerated of [true, githubExpression("github.ref != ''")]) {
      expect(
        problems({ ...prepare, "continue-on-error": tolerated }, compare()),
      ).toEqual(["job: the baseline preparation continues on error"]);
    }
    expect(
      problems({ ...prepare, "continue-on-error": false }, compare()),
    ).toEqual([]);
    // Without an id the condition cannot name the preparation.
    expect(problems({ uses: PREPARE_BASELINE_ACTION }, compare(bound))).toEqual(
      [after("failure"), after("skipped")],
    );
    expect(problems(compare(bound), prepare)).toEqual([
      'job: "Compare" runs before the baseline preparation',
    ]);
    expect(problems(compare())).toEqual([
      'job: "Compare" has no baseline preparation',
    ]);
    expect(problems(prepare, { name: "Other", run: "true" })).toEqual([
      "job: no step is known to read the prepared baseline",
    ]);
  });

  test("an early comparison is reported however its profile or spec is written", () => {
    const profile = { E2E_EXECUTION_PROFILE: "network-baseline" };
    const other = { E2E_EXECUTION_PROFILE: "standard" };
    const prepare = { id: "budget", uses: PREPARE_BASELINE_ACTION };
    const command = "bun --filter @stll/web test:e2e --";
    const compare = {
      name: "Compare",
      run: `${command} route-smoke.spec.ts`,
      env: profile,
    };
    const problems = (
      early: Record<string, unknown>,
      ...inheritedEnv: unknown[]
    ) =>
      preparedBaselineProblems({
        job: "job",
        steps: [{ name: "Early", ...early }, prepare, compare],
        inheritedEnv,
      });
    const reported = ['job: "Early" runs before the baseline preparation'];
    for (const run of [
      `${command} route-smoke.spec.ts`,
      `${command} "route-smoke.spec.ts"`,
      `${command} 'e2e/specs/route-smoke.spec.ts'`,
      `${command} route-smoke".spec.ts"`,
      `${command} \\\n  route-smoke.spec.ts`,
      `args=("route-smoke.spec.ts")\n${command} "\${args[@]}"`,
      `${command} "route-smoke.spec.ts`,
    ]) {
      expect(problems({ run }), run).toEqual(reported);
    }
    // The selected specs are unknown here: only the profile marks the step.
    const run = `${command} "\${specs[@]}"`;
    expect(problems({ run })).toEqual([]);
    expect(problems({ run, env: profile })).toEqual(reported);
    // The lexer stops at the open quote, before the command it must find.
    expect(problems({ run: `echo "open\n${command}`, env: profile })).toEqual(
      reported,
    );
    expect(problems({ run }, undefined, profile)).toEqual(reported);
    expect(problems({ run }, profile, undefined)).toEqual(reported);
    expect(problems({ run }, other, profile)).toEqual(reported);
    expect(problems({ run }, profile, other)).toEqual([]);
    expect(problems({ run, env: other }, profile, profile)).toEqual([]);
    expect(problems({ run, env: profile }, other, other)).toEqual(reported);
    // A step that runs no browser tests may inherit the profile.
    expect(problems({ run: "bun run build" }, profile, undefined)).toEqual([]);
  });

  test("an inner env decides whether a step records the baseline", () => {
    const write = { E2E_NETWORK_BASELINE: "write" };
    const compared = { E2E_NETWORK_BASELINE: "" };
    const problems = (env: unknown, ...inheritedEnv: unknown[]) =>
      preparedBaselineProblems({
        job: "job",
        steps: [
          { id: "budget", uses: PREPARE_BASELINE_ACTION, if: "inputs.seed" },
          {
            name: "Compare",
            run: "bun --filter @stll/web test:e2e -- route-smoke.spec.ts",
            env,
          },
        ],
        inheritedEnv,
      });
    const reported = [
      'job: "Compare" runs after a baseline preparation: skipped',
    ];
    expect(problems(undefined, write, undefined)).toEqual([]);
    expect(problems(undefined, undefined, write)).toEqual([]);
    expect(problems(write, undefined, compared)).toEqual([]);
    expect(problems(undefined, write, compared)).toEqual(reported);
    expect(problems(compared, write, write)).toEqual(reported);
    expect(problems({ E2E_NETWORK_BASELINE: null }, write, write)).toEqual(
      reported,
    );
  });

  test("both comparison jobs load the merge-base budget before measuring", () => {
    const jobs = readWorkflowJobs("ci.yml");
    for (const name of ["route-smoke", "e2e-production-shard"]) {
      const job = jobs[name] ?? expect.unreachable(name);
      expect(job.permissions).toMatchObject({
        contents: "read",
        actions: isCanonicalFailureCancellation(job.steps.at(-1))
          ? "write"
          : "read",
      });
      const prepare = job.steps.findIndex(
        (step) => step.uses === "./.github/actions/prepare-network-baseline",
      );
      const comparison = job.steps.findIndex(
        (step) => step.name === "Check route network baseline",
      );
      expect(prepare).toBeGreaterThan(-1);
      expect(comparison).toBeGreaterThan(prepare);
      // Every event that compares also loads the published budget; an event
      // filter here would compare against the frozen committed JSON instead.
      expect(job.steps[prepare]?.if ?? "", name).not.toContain("event_name");
      // The planner's comparison base: the PR base, or the target branch for
      // a merge group, so a group compares every entry it merges.
      expect(job.steps[prepare]?.with?.["base-sha"]).toContain(
        "needs.ci-plan.outputs.target_base_sha",
      );
      const checkout = job.steps.find((step) =>
        isRepositoryCheckoutAction(step.uses),
      );
      expect(checkout?.with?.["fetch-depth"]).toBe(0);
    }
  });
});

describe("reviewed network budgets", () => {
  const prepare = (declarations: unknown[] = []) =>
    prepareComparisonBaseline({
      base: { "/chat": entry(1), "/settings": entry(2) },
      changedPaths: ["apps/web/src/routes/_protected.chat/index.tsx"],
      baseRouteTree: routeTree,
      routeTree,
      declarations,
    });

  test("route edits preserve all old budgets and scope only their route keys", () => {
    const result = prepare();
    expect(result.baseline).toEqual({
      "/chat": entry(1),
      "/settings": entry(2),
    });
    expect(result.changedRoutes).toEqual(["/chat", "/chat target"]);
    expect(result.notices).toEqual([]);
  });

  test("an explicit budget affects only its declared route and reports its reason", () => {
    const result = prepare([
      { route: "/chat", reason: "Additional endpoint", budget: entry(3) },
    ]);
    // The declared depth is stamped with the current method, so the main
    // recording keeps it as a floor rather than replacing it with one sample.
    expect(result.baseline).toEqual({
      "/chat": {
        depth: 3,
        depthMethod: NETWORK_DEPTH_METHOD,
        requests: ["GET /1", "GET /3"],
      },
      "/settings": entry(2),
    });
    expect(result.notices).toEqual(["- `/chat`: `Additional endpoint`"]);
  });

  test("a budget keeps every request and count main recorded after it was written", () => {
    // stella#6560: a settings budget written before main added
    // GET /v1/organization-settings to every settings page made that request
    // read as new on the PR that edited the budget.
    const result = prepareComparisonBaseline({
      base: {
        "/settings": {
          depth: 2,
          requests: ["GET /v1/session", "GET /v1/organization-settings"],
          requestCounts: {
            "GET /v1/session": 1,
            "GET /v1/organization-settings": 1,
          },
          dbQueries: { "GET /v1/organization-settings": 2 },
        },
      },
      changedPaths: [],
      baseRouteTree: routeTree,
      routeTree,
      declarations: [
        {
          route: "/settings",
          reason: "Connector list",
          budget: {
            depth: 3,
            requests: ["GET /v1/session", "GET /v1/connectors"],
            requestCounts: { "GET /v1/session": 2, "GET /v1/connectors": 1 },
          },
        },
      ],
    });
    expect(result.baseline["/settings"]).toEqual({
      depth: 3,
      depthMethod: NETWORK_DEPTH_METHOD,
      requests: [
        "GET /v1/session",
        "GET /v1/organization-settings",
        "GET /v1/connectors",
      ],
      requestCounts: {
        "GET /v1/session": 2,
        "GET /v1/organization-settings": 1,
        "GET /v1/connectors": 1,
      },
      dbQueries: { "GET /v1/organization-settings": 2 },
    });
  });

  test("a budget written against older main never lowers a recorded value", () => {
    const result = prepareComparisonBaseline({
      base: {
        "/settings": {
          depth: 4,
          depthMethod: NETWORK_DEPTH_METHOD,
          requests: ["GET /v1/session"],
          requestCounts: { "GET /v1/session": 3 },
          responseSizes: { "GET /v1/session": 4096 },
        },
      },
      changedPaths: [],
      baseRouteTree: routeTree,
      routeTree,
      declarations: [
        {
          route: "/settings",
          reason: "Older budget",
          budget: {
            depth: 3,
            requests: ["GET /v1/session"],
            requestCounts: { "GET /v1/session": 2 },
            responseSizes: { "GET /v1/session": 1024 },
          },
        },
      ],
    });
    expect(result.baseline["/settings"]).toEqual({
      depth: 4,
      depthMethod: NETWORK_DEPTH_METHOD,
      requests: ["GET /v1/session"],
      requestCounts: { "GET /v1/session": 3 },
      responseSizes: { "GET /v1/session": 4096 },
    });
  });

  test.each([
    [null],
    [{ route: "/chat", reason: " ", budget: entry(1) }],
    [{ route: "chat", reason: "Change", budget: entry(1) }],
    [{ route: "/chat", reason: "Change", budget: { depth: -1, requests: [] } }],
    [
      {
        route: "/chat",
        reason: "Change",
        budget: { ...entry(1), depthMethod: 1 },
      },
    ],
    [
      {
        route: "/chat",
        reason: "Change",
        budget: { ...entry(1), depthMethod: "timing-v1" },
      },
    ],
    [
      {
        route: "/chat",
        reason: "Change",
        budget: { ...entry(1), dbQueries: { "GET /absent": 10 } },
      },
    ],
    [{ route: "/chat", reason: "Change", budget: entry(1), extra: true }],
    [
      { route: "/chat", reason: "Change", budget: entry(1) },
      { route: "/chat", reason: "Other", budget: entry(2) },
    ],
  ])(
    "invalid or duplicate declarations fail closed",
    (...declarations) => {
      const result = Bun.spawnSync(
        [
          "bun",
          "-e",
          `import { readFileSync } from "node:fs"; import { prepareComparisonBaseline } from "./scripts/network-baseline-scope.ts"; prepareComparisonBaseline(JSON.parse(readFileSync(0, "utf-8")));`,
        ],
        {
          cwd: path.join(import.meta.dirname, ".."),
          stdin: Buffer.from(
            JSON.stringify({
              base: {},
              changedPaths: [],
              baseRouteTree: routeTree,
              routeTree,
              declarations,
            }),
          ),
        },
      );
      expect(result.exitCode).toBe(1);
      expect(result.stderr.toString()).toMatch(
        /Invalid network budget declaration|Duplicate network budget declaration/u,
      );
    },
    60_000,
  );

  test("preparation rejects PR edits of shared JSON", () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "network-budget-"));
    try {
      const base = path.join(directory, "base.json");
      const tree = path.join(directory, "tree.ts");
      const changed = path.join(directory, "changed");
      writeFileSync(base, JSON.stringify({ "/chat": entry(1) }));
      writeFileSync(tree, routeTree);
      writeFileSync(changed, "apps/web/e2e/network-baseline.json\n");
      const result = Bun.spawnSync(
        [
          "bun",
          "scripts/network-baseline-scope.ts",
          "prepare",
          "--base",
          base,
          "--changed",
          changed,
          "--base-route-tree",
          tree,
          "--route-tree",
          tree,
          "--output",
          path.join(directory, "output.json"),
          "--context",
          path.join(directory, "context.json"),
        ],
        { cwd: path.join(import.meta.dirname, "..") },
      );
      expect(result.exitCode).toBe(1);
      expect(result.stderr.toString()).toContain(
        "instead of editing network-baseline.json",
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 60_000);
});

const installRouteTreeGeneratorFixture = (directory: string) => {
  const script = path.join(
    directory,
    "apps/web/scripts/network-baseline-route-tree.ts",
  );
  mkdirSync(path.dirname(script), { recursive: true });
  writeFileSync(
    script,
    `import { writeFileSync } from "node:fs";
import { childExitStatus } from ${JSON.stringify(path.join(import.meta.dir, "../packages/scripts/src/child-exit-status.ts"))};
const [repository, revision, output] = Bun.argv.slice(2);
if (!repository || !revision || !output || !/^[a-f0-9]{40}$/.test(revision)) process.exit(1);
const result = Bun.spawnSync(["git", "-C", repository, "show", revision + ":apps/web/src/fixture-route-tree.txt"]);
if (result.exitCode !== 0) process.exit(childExitStatus(result));
writeFileSync(output, result.stdout);
`,
  );
};

describe("merge-base preparation integration", () => {
  test("PR merge refs use advanced main rather than the recorded event base", () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "network-pr-merge-"));
    const root = path.join(import.meta.dirname, "..");
    const runnerPath = process.env["PATH"];
    if (typeof runnerPath !== "string") {
      expect.unreachable("integration fixture requires PATH");
    }
    const run = (args: string[], env: Record<string, string> = {}) =>
      Bun.spawnSync(args, { cwd: directory, env: { ...process.env, ...env } });
    const checked = (args: string[]) => {
      const result = run(args);
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      return result.stdout.toString().trim();
    };
    const baselinePath = path.join(
      directory,
      "apps/web/e2e/network-baseline.json",
    );
    const treePath = path.join(
      directory,
      "apps/web/src/fixture-route-tree.txt",
    );
    const mainBaseline = { "/chat": entry(8), "/settings": entry(2) };
    const mainTree = `${routeTree}\n// main advances\n`;
    try {
      mkdirSync(path.dirname(baselinePath), { recursive: true });
      mkdirSync(path.dirname(treePath), { recursive: true });
      mkdirSync(path.join(directory, "scripts"));
      mkdirSync(path.join(directory, "bin"));
      writeFileSync(
        path.join(directory, "scripts/network-baseline-scope.ts"),
        readFileSync(path.join(root, "scripts/network-baseline-scope.ts")),
      );
      writeFileSync(
        baselinePath,
        JSON.stringify({ "/chat": entry(1), "/settings": entry(2) }),
      );
      writeFileSync(treePath, routeTree);
      installRouteTreeGeneratorFixture(directory);
      checked(["git", "init", "-b", "main"]);
      checked(["git", "config", "user.name", "Fixture"]);
      checked(["git", "config", "user.email", "fixture@example.test"]);
      checked(["git", "config", "commit.gpgsign", "false"]);
      checked(["git", "add", "apps", "scripts"]);
      checked(["git", "commit", "-m", "recorded base"]);
      const recordedBase = checked(["git", "rev-parse", "HEAD"]);
      checked(["git", "remote", "add", "origin", directory]);
      checked(["git", "switch", "-c", "feature"]);
      writeFileSync(path.join(directory, "feature.txt"), "feature");
      checked(["git", "add", "feature.txt"]);
      checked(["git", "commit", "-m", "feature"]);
      const feature = checked(["git", "rev-parse", "HEAD"]);
      expect(
        checked(["git", "diff", "--name-only", recordedBase, feature]),
      ).toBe("feature.txt");
      checked(["git", "switch", "main"]);
      writeFileSync(baselinePath, JSON.stringify(mainBaseline));
      writeFileSync(treePath, mainTree);
      checked(["git", "add", "apps"]);
      checked(["git", "commit", "-m", "main recording advances"]);
      const advancedMain = checked(["git", "rev-parse", "HEAD"]);
      checked(["git", "merge", "--no-ff", "--no-edit", "feature"]);
      expect(checked(["git", "rev-parse", "HEAD^1"])).toBe(advancedMain);
      expect(checked(["git", "merge-base", "HEAD", recordedBase])).toBe(
        recordedBase,
      );
      expect(
        checked(["git", "diff", "--name-only", recordedBase, "HEAD"]),
      ).toContain("apps/web/e2e/network-baseline.json");
      const gh = path.join(directory, "bin/gh");
      writeFileSync(
        gh,
        '#!/usr/bin/env bash\nprintf \'%s\\n\' \'{"total_count":0,"artifacts":[],"workflow_runs":[]}\'\n',
      );
      chmodSync(gh, 0o755);
      const summary = path.join(directory, "summary");
      writeFileSync(summary, "");
      const prepareScript = path.join(
        root,
        ".github/actions/prepare-network-baseline/prepare.sh",
      );
      const prepare = (script: string) =>
        run(["bash", script], {
          GH_RETRY_SCRIPT: path.join(root, "scripts/gh-retry.sh"),
          NETWORK_RETRY_SCRIPT: path.join(root, "scripts/retry.sh"),
          PATH: `${path.join(directory, "bin")}:${runnerPath}`,
          BASE_SHA: recordedBase,
          GITHUB_EVENT_NAME: "pull_request",
          NETWORK_BASELINE_PURPOSE: "comparison",
          REPOSITORY: "fixture/fixture",
          RUNNER_TEMP: directory,
          EMPTY_LISTING_DELAY_SECONDS: "0",
          GITHUB_STEP_SUMMARY: summary,
        });
      expect(
        run(["git", "show", `${advancedMain}:apps/web/src/routeTree.gen.ts`])
          .exitCode,
      ).not.toBe(0);
      const result = prepare(prepareScript);
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      expect(JSON.parse(readFileSync(baselinePath, "utf-8"))).toEqual(
        mainBaseline,
      );
      expect(
        JSON.parse(
          readFileSync(
            path.join(directory, "apps/web/e2e/.network-baseline-base.json"),
            "utf-8",
          ),
        ),
      ).toEqual(mainBaseline);
      expect(
        readFileSync(path.join(directory, "base-route-tree.gen.ts"), "utf-8"),
      ).toBe(mainTree);
      expect(
        readFileSync(path.join(directory, "head-route-tree.gen.ts"), "utf-8"),
      ).toBe(mainTree);
      expect(
        readFileSync(
          path.join(directory, "apps/web/e2e/.network-baseline-changed"),
          "utf-8",
        ).trim(),
      ).toBe("feature.txt");
      expect(readFileSync(summary, "utf-8")).toContain(
        `merge base ${advancedMain}`,
      );
      const script = readFileSync(prepareScript, "utf-8");
      const mutant = script.replace(
        /if \[\[ "\$\{GITHUB_EVENT_NAME:-\}"[\s\S]*?^fi\n/mu,
        "",
      );
      expect(mutant).not.toBe(script);
      // The copy keeps the action's place relative to scripts/.
      const mutantDirectory = path.join(
        directory,
        ".github/actions/prepare-network-baseline",
      );
      mkdirSync(mutantDirectory, { recursive: true });
      writeFileSync(
        path.join(directory, "scripts/prefetch-comparison-objects.sh"),
        readFileSync(path.join(root, "scripts/prefetch-comparison-objects.sh")),
      );
      const mutantPath = path.join(mutantDirectory, "prepare-mutant.sh");
      writeFileSync(
        path.join(mutantDirectory, "select-recording.sh"),
        readFileSync(
          path.join(
            root,
            ".github/actions/prepare-network-baseline/select-recording.sh",
          ),
        ),
      );
      writeFileSync(mutantPath, mutant);
      const mutation = prepare(mutantPath);
      expect(mutation.exitCode).not.toBe(0);
      expect(mutation.stderr.toString()).toContain(
        "PRs must declare network budget changes instead of editing network-baseline.json",
      );
      const committedTreeMutant = script.replace(
        'bun apps/web/scripts/network-baseline-route-tree.ts "$repository" "$since" "$base_tree"',
        'git show "$since:apps/web/src/routeTree.gen.ts" > "$base_tree"',
      );
      expect(committedTreeMutant).not.toBe(script);
      writeFileSync(mutantPath, committedTreeMutant);
      const committedTreeMutation = prepare(mutantPath);
      expect(committedTreeMutation.exitCode).not.toBe(0);
      expect(committedTreeMutation.stderr.toString()).toContain(
        "does not exist",
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 60_000);

  test("merging main changes the baseline source without editing the PR JSON", () => {
    const directory = mkdtempSync(
      path.join(os.tmpdir(), "network-merge-base-"),
    );
    const root = path.join(import.meta.dirname, "..");
    const runnerPath = process.env["PATH"];
    if (typeof runnerPath !== "string") {
      expect.unreachable("integration fixture requires PATH");
    }
    const run = (args: string[], env: Record<string, string> = {}) =>
      Bun.spawnSync(args, {
        cwd: directory,
        env: { ...process.env, ...env },
      });
    const checked = (args: string[]) => {
      const result = run(args);
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      return result.stdout.toString().trim();
    };
    try {
      mkdirSync(path.join(directory, "apps/web/e2e"), { recursive: true });
      mkdirSync(path.join(directory, "apps/web/src"), { recursive: true });
      mkdirSync(path.join(directory, "scripts"));
      mkdirSync(path.join(directory, "bin"));
      writeFileSync(
        path.join(directory, "scripts/network-baseline-scope.ts"),
        readFileSync(path.join(root, "scripts/network-baseline-scope.ts")),
      );
      writeFileSync(
        path.join(directory, "apps/web/e2e/network-baseline.json"),
        JSON.stringify({ "/chat": entry(1), "/settings": entry(2) }),
      );
      writeFileSync(
        path.join(directory, "apps/web/src/fixture-route-tree.txt"),
        routeTree,
      );
      installRouteTreeGeneratorFixture(directory);
      checked(["git", "init", "-b", "main"]);
      checked(["git", "config", "user.name", "Fixture"]);
      checked(["git", "config", "user.email", "fixture@example.test"]);
      checked(["git", "config", "commit.gpgsign", "false"]);
      checked(["git", "add", "apps", "scripts"]);
      checked(["git", "commit", "-m", "fixture"]);
      const firstBase = checked(["git", "rev-parse", "HEAD"]);
      checked(["git", "remote", "add", "origin", directory]);
      checked(["git", "switch", "-c", "feature"]);
      writeFileSync(path.join(directory, "feature.txt"), "feature");
      checked(["git", "add", "feature.txt"]);
      checked(["git", "commit", "-m", "feature"]);
      const feature = checked(["git", "rev-parse", "HEAD"]);
      const gh = path.join(directory, "bin/gh");
      writeFileSync(
        gh,
        `#!/usr/bin/env bash
set -euo pipefail
if [[ "$TEST_ARTIFACTS" == fail ]]; then exit 42; fi
case "$*" in
  *status=*) echo "the API status filter is unreliable; select by conclusion" >&2; exit 1 ;;
  *actions/artifacts/3/zip*) cat "$TEST_ZIP_NEW" ;;
  *actions/artifacts/*/zip*) cat "$TEST_ZIP" ;;
  *actions/artifacts*) printf '%s\\n' "$TEST_ARTIFACTS" ;;
  *actions/workflows/*)
    while [[ "$1" != --jq ]]; do shift; done
    jq -c "$2" <<< "$TEST_RUNS" ;;
  *actions/runs/*) printf '%s\\n' "$TEST_RUN" ;;
  *) exit 1 ;;
esac
`,
      );
      chmodSync(gh, 0o755);
      // The action does not provision ripgrep; exercise inheritance without it.
      const unavailableRipgrep = path.join(directory, "bin/rg");
      writeFileSync(unavailableRipgrep, "#!/usr/bin/env bash\nexit 127\n");
      chmodSync(unavailableRipgrep, 0o755);
      const summary = path.join(directory, "summary");
      writeFileSync(summary, "");
      const prepare = (
        base: string,
        artifactEnv: Record<string, string> = {},
      ) => {
        const result = run(
          [
            "bash",
            path.join(
              root,
              ".github/actions/prepare-network-baseline/prepare.sh",
            ),
          ],
          {
            PATH: `${path.join(directory, "bin")}:${runnerPath}`,
            BASE_SHA: base,
            GITHUB_EVENT_NAME: "push",
            REPOSITORY: "fixture/fixture",
            RUNNER_TEMP: directory,
            EMPTY_LISTING_DELAY_SECONDS: "0",
            GITHUB_STEP_SUMMARY: summary,
            TEST_ARTIFACTS: '{"total_count":0,"artifacts":[]}',
            TEST_RUNS: '{"workflow_runs":[]}',
            ...artifactEnv,
          },
        );
        expect(result.exitCode, result.stderr.toString()).toBe(0);
        return JSON.parse(
          readFileSync(
            path.join(directory, "apps/web/e2e/network-baseline.json"),
            "utf-8",
          ),
        );
      };
      expect(prepare(firstBase)).toEqual({
        "/chat": entry(1),
        "/settings": entry(2),
      });
      checked(["git", "restore", "apps/web/e2e/network-baseline.json"]);
      checked(["git", "switch", "main"]);
      writeFileSync(path.join(directory, "main.txt"), "main advances");
      checked(["git", "add", "main.txt"]);
      checked(["git", "commit", "-m", "main advance"]);
      const nextBase = checked(["git", "rev-parse", "HEAD"]);
      checked(["git", "switch", "feature"]);
      checked(["git", "merge", "--no-edit", "main"]);
      expect(nextBase).not.toBe(firstBase);
      expect(checked(["git", "diff", "--name-only", firstBase, feature])).toBe(
        "feature.txt",
      );
      expect(prepare(nextBase)).toEqual({
        "/chat": entry(1),
        "/settings": entry(2),
      });
      expect(checked(["git", "diff", "--name-only", nextBase, "HEAD"])).toBe(
        "feature.txt",
      );
      expect(readFileSync(summary, "utf-8")).toContain(
        `merge base ${nextBase}`,
      );
      const publication = { "/chat": entry(8), "/settings": entry(2) };
      mkdirSync(path.join(directory, "published"));
      writeFileSync(
        path.join(directory, "published/network-baseline.json"),
        JSON.stringify(publication),
      );
      const zip = run([
        "zip",
        "-jq",
        path.join(directory, "baseline.zip"),
        path.join(directory, "published/network-baseline.json"),
      ]);
      expect(zip.exitCode).toBe(0);
      const artifactEnv = {
        TEST_ARTIFACTS: JSON.stringify({
          total_count: 1,
          artifacts: [
            {
              id: 1,
              name: `network-baseline-main-${firstBase}`,
              expired: false,
              workflow_run: { id: 2 },
            },
          ],
        }),
        TEST_RUNS: JSON.stringify({
          workflow_runs: [
            {
              event: "push",
              head_sha: firstBase,
              conclusion: "success",
              created_at: RUN_CREATED_AT,
            },
          ],
        }),
        TEST_RUN: JSON.stringify({
          path: ".github/workflows/network-baseline-deliver.yml",
          event: "workflow_run",
          conclusion: "success",
          head_branch: "main",
          head_sha: firstBase,
          head_repository: { full_name: "fixture/fixture" },
        }),
        TEST_ZIP: path.join(directory, "baseline.zip"),
      };
      expect(prepare(nextBase, artifactEnv)).toEqual(publication);
      expect(readFileSync(summary, "utf-8")).toContain(
        `recording at ${firstBase} (merge base ${nextBase})`,
      );
      expect(
        prepare(nextBase, {
          ...artifactEnv,
          TEST_RUN: JSON.stringify({
            path: ".github/workflows/ci.yml",
            event: "pull_request",
            conclusion: "success",
            head_branch: "feature",
            head_sha: firstBase,
            head_repository: { full_name: "fixture/fixture" },
          }),
        }),
      ).toEqual({ "/chat": entry(1), "/settings": entry(2) });
      mkdirSync(path.join(directory, "apps/web/e2e/network-budgets"));
      writeFileSync(
        path.join(directory, "apps/web/e2e/network-budgets/change.json"),
        JSON.stringify({
          route: "/chat",
          reason: "Additional endpoint",
          budget: entry(9),
        }),
      );
      checked(["git", "add", "apps/web/e2e/network-budgets/change.json"]);
      checked(["git", "commit", "-m", "declare budget"]);
      // The budget raises main's recorded /chat entry; GET /1 stays known.
      expect(prepare(nextBase)).toEqual({
        "/chat": {
          depth: 9,
          depthMethod: NETWORK_DEPTH_METHOD,
          requests: ["GET /1", "GET /9"],
        },
        "/settings": entry(2),
      });
      const inheritedBase = checked(["git", "rev-parse", "HEAD"]);
      expect(prepare(inheritedBase)).toEqual({
        "/chat": entry(1),
        "/settings": entry(2),
      });
      // Main must seed declarations even when no request observes them yet.
      // The recording seed keeps the declared depth as a floor (current method)
      // and, like the recorder, keeps every request main already recorded.
      const declared = {
        "/chat": {
          depth: 9,
          depthMethod: NETWORK_DEPTH_METHOD,
          requests: ["GET /1", "GET /9"],
        },
        "/settings": entry(2),
      };
      expect(
        prepare(inheritedBase, { NETWORK_BASELINE_PURPOSE: "recording" }),
      ).toEqual(declared);
      // Seeded from the published recording, the declaration keeps its GET /8.
      expect(
        prepare(inheritedBase, {
          ...artifactEnv,
          NETWORK_BASELINE_PURPOSE: "recording",
        }),
      ).toEqual({
        ...declared,
        "/chat": { ...declared["/chat"], requests: ["GET /8", "GET /9"] },
      });
      // The next publication contains the declaration plus a measured peak.
      const newerPublication = { "/chat": entry(10), "/settings": entry(2) };
      writeFileSync(
        path.join(directory, "published/network-baseline.json"),
        JSON.stringify(newerPublication),
      );
      checked([
        "zip",
        "-jq",
        path.join(directory, "newer-baseline.zip"),
        path.join(directory, "published/network-baseline.json"),
      ]);
      checked(["git", "restore", "apps/web/e2e/network-baseline.json"]);
      writeFileSync(path.join(directory, "docs.txt"), "main advances again");
      checked(["git", "add", "docs.txt"]);
      checked(["git", "commit", "-m", "docs advance"]);
      const latestBase = checked(["git", "rev-parse", "HEAD"]);
      const shuffledArtifacts = {
        ...artifactEnv,
        TEST_ARTIFACTS: JSON.stringify({
          total_count: 2,
          artifacts: [
            {
              id: 1,
              name: `network-baseline-main-${firstBase}`,
              expired: false,
              workflow_run: { id: 2 },
            },
            {
              id: 3,
              name: `network-baseline-main-${inheritedBase}`,
              expired: false,
              workflow_run: { id: 4 },
            },
          ],
        }),
        TEST_ZIP_NEW: path.join(directory, "newer-baseline.zip"),
      };
      for (const sources of [
        [firstBase, inheritedBase, nextBase],
        [nextBase, inheritedBase, firstBase],
        [inheritedBase, firstBase, nextBase],
      ]) {
        const inherited = {
          ...shuffledArtifacts,
          TEST_RUNS: JSON.stringify({
            workflow_runs: sources.map((head_sha) => ({
              event: "push",
              head_sha,
              conclusion: "success",
              created_at: RUN_CREATED_AT,
            })),
          }),
        };
        expect(prepare(latestBase, inherited)).toEqual(newerPublication);
        expect(
          prepare(latestBase, {
            ...inherited,
            NETWORK_BASELINE_PURPOSE: "recording",
          }),
        ).toEqual(newerPublication);
      }
      const unavailable = run(
        [
          "bash",
          path.join(
            root,
            ".github/actions/prepare-network-baseline/prepare.sh",
          ),
        ],
        {
          PATH: `${path.join(directory, "bin")}:${runnerPath}`,
          BASE_SHA: nextBase,
          GITHUB_EVENT_NAME: "push",
          REPOSITORY: "fixture/fixture",
          RUNNER_TEMP: directory,
          EMPTY_LISTING_DELAY_SECONDS: "0",
          GITHUB_STEP_SUMMARY: summary,
          TEST_ARTIFACTS: "fail",
        },
      );
      expect(unavailable.exitCode).toBe(1);
      expect(unavailable.stderr.toString()).toContain("ERROR");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 60_000);

  test("main comparisons exempt routes changed since an inherited recording", () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "network-since-"));
    const root = path.join(import.meta.dirname, "..");
    const runnerPath = process.env["PATH"];
    if (typeof runnerPath !== "string") {
      expect.unreachable("integration fixture requires PATH");
    }
    const run = (args: string[], env: Record<string, string> = {}) =>
      Bun.spawnSync(args, { cwd: directory, env: { ...process.env, ...env } });
    const checked = (args: string[]) => {
      const result = run(args);
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      return result.stdout.toString().trim();
    };
    const read = (file: string) =>
      readFileSync(path.join(directory, file), "utf-8");
    const chatRoute = "apps/web/src/routes/_protected.chat/index.tsx";
    const committed = { "/chat": entry(1), "/settings": entry(2) };
    const publication = { "/chat": entry(8), "/settings": entry(2) };
    try {
      mkdirSync(path.join(directory, "apps/web/e2e"), { recursive: true });
      mkdirSync(path.join(directory, "apps/web/src/routes/_protected.chat"), {
        recursive: true,
      });
      mkdirSync(path.join(directory, "scripts"));
      mkdirSync(path.join(directory, "bin"));
      mkdirSync(path.join(directory, "published"));
      writeFileSync(
        path.join(directory, "scripts/network-baseline-scope.ts"),
        readFileSync(path.join(root, "scripts/network-baseline-scope.ts")),
      );
      writeFileSync(
        path.join(directory, "apps/web/e2e/network-baseline.json"),
        JSON.stringify(committed),
      );
      writeFileSync(
        path.join(directory, "apps/web/src/fixture-route-tree.txt"),
        routeTree,
      );
      writeFileSync(path.join(directory, chatRoute), "export {};\n");
      installRouteTreeGeneratorFixture(directory);
      writeFileSync(
        path.join(directory, "published/network-baseline.json"),
        JSON.stringify(publication),
      );
      checked([
        "zip",
        "-jq",
        path.join(directory, "baseline.zip"),
        path.join(directory, "published/network-baseline.json"),
      ]);
      checked(["git", "init", "-b", "main"]);
      checked(["git", "config", "user.name", "Fixture"]);
      checked(["git", "config", "user.email", "fixture@example.test"]);
      checked(["git", "config", "commit.gpgsign", "false"]);
      checked(["git", "add", "apps", "scripts"]);
      checked(["git", "commit", "-m", "recorded"]);
      const recorded = checked(["git", "rev-parse", "HEAD"]);
      checked(["git", "remote", "add", "origin", directory]);
      // Main's own committed-baseline edit is not a PR edit of shared JSON.
      writeFileSync(
        path.join(directory, "apps/web/e2e/network-baseline.json"),
        JSON.stringify({ ...committed, "/": entry(1) }),
      );
      checked(["git", "commit", "-am", "bootstrap edit"]);
      writeFileSync(path.join(directory, chatRoute), "export const x = 1;\n");
      // An hour inside the limit: a recording this old is still compared with.
      const recordedAt = Number(
        checked(["git", "show", "-s", "--format=%ct", recorded]),
      );
      const withinLimit = `@${recordedAt + 35 * 60 * 60} +0000`;
      const routeChange = run(["git", "commit", "-qam", "route change"], {
        GIT_AUTHOR_DATE: withinLimit,
        GIT_COMMITTER_DATE: withinLimit,
      });
      expect(routeChange.exitCode, routeChange.stderr.toString()).toBe(0);
      const head = checked(["git", "rev-parse", "HEAD"]);
      const gh = path.join(directory, "bin/gh");
      writeFileSync(
        gh,
        `#!/usr/bin/env bash
set -euo pipefail
printf 'request\\n' >> "$TEST_REQUESTS"
case "$*" in
  *status=*) echo "the API status filter is unreliable; select by conclusion" >&2; exit 1 ;;
  *actions/artifacts/*/zip*) cat "$TEST_ZIP" ;;
  *actions/artifacts*) printf '%s\\n' "$TEST_ARTIFACTS" ;;
  *actions/workflows/*)
    while [[ "$1" != --jq ]]; do shift; done
    jq -c "$2" <<< "$TEST_RUNS" ;;
  *actions/runs/*) printf '%s\\n' "$TEST_RUN" ;;
  *) exit 1 ;;
esac
`,
      );
      chmodSync(gh, 0o755);
      const summary = path.join(directory, "summary");
      // The pauses between two reads of the list; every other sleep is real.
      const sleep = path.join(directory, "bin/sleep");
      writeFileSync(
        sleep,
        '#!/usr/bin/env bash\ncase "$1" in 5|15|30) ;; *) exec /bin/sleep "$@" ;; esac\n',
      );
      chmodSync(sleep, 0o755);
      const requests = path.join(directory, "requests");
      // `published` names the commits whose recording exists as an artifact.
      const prepareRun = (
        source: string,
        purpose: string,
        base = head,
        published = [source],
      ) => {
        writeFileSync(summary, "");
        writeFileSync(requests, "");
        checked([
          "git",
          "checkout",
          "--",
          "apps/web/e2e/network-baseline.json",
        ]);
        const result = run(
          [
            "bash",
            path.join(
              root,
              ".github/actions/prepare-network-baseline/prepare.sh",
            ),
          ],
          {
            PATH: `${path.join(directory, "bin")}:${runnerPath}`,
            BASE_SHA: base,
            GITHUB_EVENT_NAME: "push",
            NETWORK_BASELINE_PURPOSE: purpose,
            REPOSITORY: "fixture/fixture",
            RUNNER_TEMP: directory,
            EMPTY_LISTING_DELAY_SECONDS: "0",
            GITHUB_STEP_SUMMARY: summary,
            TEST_REQUESTS: requests,
            TEST_ARTIFACTS: JSON.stringify({
              total_count: published.length,
              artifacts: published.map((sha) => ({
                id: 1,
                name: `network-baseline-main-${sha}`,
                expired: false,
                workflow_run: { id: 2 },
              })),
            }),
            TEST_RUNS: JSON.stringify({
              workflow_runs: [
                {
                  event: "push",
                  head_sha: source,
                  conclusion: "success",
                  created_at: RUN_CREATED_AT,
                },
              ],
            }),
            TEST_RUN: JSON.stringify({
              path: ".github/workflows/network-baseline-deliver.yml",
              event: "workflow_run",
              conclusion: "success",
              head_branch: "main",
              head_sha: source,
              head_repository: { full_name: "fixture/fixture" },
            }),
            TEST_ZIP: path.join(directory, "baseline.zip"),
          },
        );
        return result;
      };
      const prepare = (source: string, purpose: string) => {
        const result = prepareRun(source, purpose);
        expect(result.exitCode, result.stderr.toString()).toBe(0);
        expect(read("summary")).toContain(`recording at ${source}`);
        return {
          baseline: JSON.parse(read("apps/web/e2e/network-baseline.json")),
          changed: read("apps/web/e2e/.network-baseline-changed")
            .split("\n")
            .filter(Boolean),
          context: JSON.parse(
            read("apps/web/e2e/.network-baseline-context.json"),
          ),
          summary: read("summary"),
        };
      };
      const inherited = prepare(recorded, "comparison");
      // Two artifact names, one page of runs, the run and its archive.
      expect(read("requests").split("\n").filter(Boolean)).toHaveLength(5);
      expect(inherited.baseline).toEqual(publication);
      expect(inherited.changed).toEqual([chatRoute]);
      expect(inherited.context).toEqual(["/chat", "/chat target"]);
      expect(inherited.summary).toContain(
        `comparison exempts routes changed since ${recorded}`,
      );
      const current = prepare(head, "comparison");
      expect(current.baseline).toEqual(publication);
      expect(current.changed).toEqual([]);
      expect(current.context).toEqual([]);
      expect(current.summary).toContain(
        `comparison exempts routes changed since ${head}`,
      );
      // Recording seeds the checked-out commit and scopes nothing.
      const recording = prepare(recorded, "recording");
      expect(recording.baseline).toEqual(publication);
      expect(recording.changed).toEqual([]);
      expect(recording.context).toEqual([]);
      expect(recording.summary).not.toContain("comparison exempts");
      // A PR atop an unrecorded main keeps its own changes in scope too.
      checked(["git", "switch", "-q", "-c", "feature"]);
      writeFileSync(path.join(directory, "feature.txt"), "feature\n");
      checked(["git", "add", "feature.txt"]);
      checked(["git", "commit", "-qm", "feature"]);
      const pr = prepareRun(recorded, "comparison", head);
      expect(pr.exitCode, pr.stderr.toString()).toBe(0);
      expect(
        read("apps/web/e2e/.network-baseline-changed")
          .split("\n")
          .filter(Boolean),
      ).toEqual([chatRoute, "feature.txt"]);
      // The PR's own baseline edit is still refused.
      writeFileSync(
        path.join(directory, "apps/web/e2e/network-baseline.json"),
        JSON.stringify({ ...committed, "/pr": entry(1) }),
      );
      checked(["git", "commit", "-qam", "pr baseline edit"]);
      const prEdit = prepareRun(recorded, "comparison", head);
      expect(prEdit.exitCode).not.toBe(0);
      expect(prEdit.stderr.toString()).toContain(
        "PRs must declare network budget changes",
      );
      checked(["git", "switch", "-q", "main"]);
      // A recording far behind the compared commit fails instead of
      // exempting every route changed since it.
      writeFileSync(path.join(directory, chatRoute), "export const x = 2;\n");
      const later = new Date(Date.now() + 40 * 60 * 60 * 1000).toISOString();
      const lateCommit = run(["git", "commit", "-qam", "late route change"], {
        GIT_AUTHOR_DATE: later,
        GIT_COMMITTER_DATE: later,
      });
      expect(lateCommit.exitCode, lateCommit.stderr.toString()).toBe(0);
      const late = checked(["git", "rev-parse", "HEAD"]);
      const stale = prepareRun(recorded, "comparison", late);
      expect(stale.exitCode).not.toBe(0);
      expect(stale.stderr.toString()).toContain(
        `recording stale since ${recorded}`,
      );
      expect(read("summary")).toContain(`recording stale since ${recorded}`);
      // A newer recording exists, but the list of runs still shows the old one.
      checked(["git", "switch", "-q", "-c", "latest"]);
      writeFileSync(path.join(directory, "latest.txt"), "latest\n");
      checked(["git", "add", "latest.txt"]);
      const latestCommit = run(["git", "commit", "-qm", "latest"], {
        GIT_AUTHOR_DATE: later,
        GIT_COMMITTER_DATE: later,
      });
      expect(latestCommit.exitCode, latestCommit.stderr.toString()).toBe(0);
      const newest = checked(["git", "rev-parse", "HEAD"]);
      const unlisted = prepareRun(recorded, "comparison", newest, [
        recorded,
        late,
      ]);
      expect(unlisted.exitCode, unlisted.stderr.toString()).toBe(0);
      expect(read("summary")).toContain(
        `comparison exempts routes changed since ${late}`,
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 60_000);
});

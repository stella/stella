import { expect, test } from "bun:test";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { childExitStatus } from "../packages/scripts/src/child-exit-status";
import {
  CHECK_BUDGETS_PATH,
  CHECK_POOL_JOBS,
  checkPoolRegistryPath,
} from "./ci-check-pool-registry";
import { GENERATORS } from "./generated-files";
import {
  LOCAL_RUNNER_TEMP_ENTRIES,
  parseVerifyArgs,
  runAutofixSteps,
  runOnLiveTree,
  runVerifySteps,
  runVerifyStepsConcurrent,
} from "./verify";
import {
  admitLocal,
  BOTH_GATES_MESSAGE,
  BOTH_GATES_REFUSED,
  withCheckAdmission,
} from "./verify-admission";
import { VerifyError } from "./verify-error";
import {
  readHarnessRunnerTempEntries,
  readVerifyWorkflow,
  UNMARKED_VERIFY_STEPS,
  type VerifyWorkflowStep,
} from "./verify-workflow";

const root = path.resolve(import.meta.dirname, "..");
const HOST_EXECUTABLES = ["load-admit", "remote-check", "serial-install"];
/** The unmarked CI steps every verify workflow holds, doing nothing but setup. */
const unmarkedFixtureJobs = [
  ...Map.groupBy(UNMARKED_VERIFY_STEPS, ({ job }) => job),
]
  .map(([job, entries]) => {
    const steps = entries.map(({ name, ciOnly = [] }) => ({
      name,
      run: [...ciOnly, "true"].join("\n"),
    }));
    return `  ${job}: ${JSON.stringify({ steps })}\n`;
  })
  .join("");

test("host executable census is guarded by the isolated entry paths", () => {
  // oxlint-disable-next-line no-source-text-assertion/no-source-text-assertion -- a census of the commands the module looks up; it exports no list
  const source = readFileSync(
    path.join(root, "scripts/verify-admission.ts"),
    "utf-8",
  );
  const executables = [
    ...source.matchAll(/optionalCommand\("\w+", \["([^"\n]+)"/gu),
  ].map((match) => match.at(1));
  expect(executables).toHaveLength(HOST_EXECUTABLES.length);
  expect(new Set(executables)).toEqual(new Set(HOST_EXECUTABLES));
});

test.each([0, 1, 2, 64, 127])(
  "local acceptance propagates status %i without remote execution",
  (status) => {
    const events: string[] = [];
    expect(
      withCheckAdmission({
        alreadyRemote: false,
        admitLocal: () => 0,
        probeRemote: () => {
          events.push("probe");
          return 0;
        },
        runLocal: () => {
          events.push("local");
          return status;
        },
        runRemote: () => {
          events.push("remote");
          return 0;
        },
        report: (message) => {
          events.push(message);
        },
      }),
    ).toBe(status);
    expect(events).toEqual(["local"]);
  },
);
test.each([0, 1, 2, 75])(
  "remote acceptance propagates status %i without local execution",
  (status) => {
    const events: string[] = [];
    expect(
      withCheckAdmission({
        alreadyRemote: false,
        admitLocal: () => BOTH_GATES_REFUSED,
        probeRemote: () => {
          events.push("probe");
          return 0;
        },
        runLocal: () => {
          events.push("local");
          return 0;
        },
        runRemote: () => {
          events.push("remote");
          return status;
        },
        report: (message) => {
          events.push(message);
        },
      }),
    ).toBe(status);
    expect(events).toEqual([
      "probe",
      "remote",
      ...(status === 75 ? [BOTH_GATES_MESSAGE] : []),
    ]);
  },
);
test.each([1, 2, 64, 75, 127, 255])(
  "probe status %i distinguishes refusal from errors",
  (status) => {
    const events: string[] = [];
    expect(
      withCheckAdmission({
        alreadyRemote: false,
        admitLocal: () => BOTH_GATES_REFUSED,
        probeRemote: () => status,
        runLocal: () => {
          events.push("local");
          return 0;
        },
        runRemote: () => {
          events.push("remote");
          return 0;
        },
        report: (message) => {
          events.push(message);
        },
      }),
    ).toBe(status);
    expect(events).toEqual(
      status === BOTH_GATES_REFUSED ? [BOTH_GATES_MESSAGE] : [],
    );
  },
);
test.each([1, 2, 64, 127])(
  "admission error %i aborts without a fallback",
  (status) => {
    const unexpected = () => {
      throw new TypeError("unexpected execution");
    };
    expect(
      withCheckAdmission({
        alreadyRemote: false,
        admitLocal: () => status,
        probeRemote: unexpected,
        runLocal: unexpected,
        runRemote: unexpected,
        report: unexpected,
      }),
    ).toBe(status);
  },
);
test.each([0, BOTH_GATES_REFUSED])(
  "remote invocation still admits locally without recursive offload: %i",
  (status) => {
    const events: string[] = [];
    const unexpected = () => {
      throw new TypeError("unexpected remote offload");
    };
    expect(
      withCheckAdmission({
        alreadyRemote: true,
        admitLocal: () => {
          events.push("admit");
          return status;
        },
        probeRemote: unexpected,
        runLocal: () => {
          events.push("local");
          return 0;
        },
        runRemote: unexpected,
        report: (message) => {
          events.push(message);
        },
      }),
    ).toBe(status);
    expect(events).toEqual([
      "admit",
      ...(status === 0 ? ["local"] : [BOTH_GATES_MESSAGE]),
    ]);
  },
);
for (const alreadyRemote of [false, true]) {
  for (const probe of [0, BOTH_GATES_REFUSED, 1, 2, 64, 127, 255]) {
    for (const remote of [0, 1, BOTH_GATES_REFUSED]) {
      test(`late local refusal follows remote admission (alreadyRemote=${alreadyRemote}, probe=${probe}, remote=${remote})`, () => {
        const events: string[] = [];
        const status = withCheckAdmission({
          alreadyRemote,
          admitLocal: () => {
            events.push("admit");
            return 0;
          },
          runLocal: () => {
            events.push("local");
            return BOTH_GATES_REFUSED;
          },
          probeRemote: () => {
            events.push("probe");
            return probe;
          },
          runRemote: () => {
            events.push("remote");
            return remote;
          },
          report: (message) => {
            events.push(message);
          },
        });
        if (alreadyRemote) {
          expect(status).toBe(BOTH_GATES_REFUSED);
          expect(events).toEqual(["admit", "local", BOTH_GATES_MESSAGE]);
        } else if (probe !== 0) {
          expect(status).toBe(probe);
          expect(events).toEqual([
            "admit",
            "local",
            "probe",
            ...(probe === BOTH_GATES_REFUSED ? [BOTH_GATES_MESSAGE] : []),
          ]);
        } else {
          expect(status).toBe(remote);
          expect(events).toEqual([
            "admit",
            "local",
            "probe",
            "remote",
            ...(remote === BOTH_GATES_REFUSED ? [BOTH_GATES_MESSAGE] : []),
          ]);
        }
      });
    }
  }
}

test("local admission forwards actual command argv through the stable load-admit protocol", () => {
  const temporary = mkdtempSync(path.join(tmpdir(), "verify-admission-"));
  try {
    const gate = path.join(temporary, "gate.sh");
    const receipt = path.join(temporary, "argv");
    writeFileSync(
      gate,
      `receipt=$1
shift
printf '%s\\0' "$@" > "$receipt"
exit 75
`,
    );
    const command = [
      "bash",
      "-c",
      "bun run code-check:affected\nbun run typecheck",
    ];
    expect(
      admitLocal({
        config: {
          localGate: ["bash", gate, receipt, "--"],
          remote: ["remote-check"],
          installer: ["serial-install"],
        },
        repo: temporary,
        command,
      }),
    ).toBe(BOTH_GATES_REFUSED);
    expect(readFileSync(receipt, "utf-8").split("\0").slice(0, -1)).toEqual([
      "--",
      ...command,
    ]);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
});
test("verify executes every marked CI step and nothing else", () => {
  const steps = readVerifyWorkflow({ root, mode: "verify" });
  const executed: VerifyWorkflowStep[] = [];
  expect(
    runVerifySteps(steps, (step) => {
      executed.push(step);
      return 0;
    }),
  ).toBe(0);
  expect(executed).toEqual(steps);
  for (const command of [
    "code-check:affected",
    "typecheck-baseline.ts --check-delta",
    "ratchet.ts --check",
    "design-lint-baseline.ts --check",
    "generated-files-guard.ts --guard-b",
    "check-migrations.sh",
  ]) {
    expect(
      steps.some(({ run }) => run.includes(command)),
      command,
    ).toBe(true);
  }
});

test("verify runs the owning CI step of every generated family", () => {
  const steps = readVerifyWorkflow({ root, mode: "verify" });
  const local = new Set(steps.map(({ name }) => name));
  // The manifest guard runs the families that state a check of their own.
  expect(local.has("Generated files manifest guard")).toBe(true);
  const owners = GENERATORS.flatMap(({ check, checkedBy }) =>
    check === null && checkedBy !== undefined ? [checkedBy] : [],
  );
  expect(owners.filter((owner) => !local.has(owner))).toEqual([]);
  // A regenerate step runs only for the families it owns, so it needs one.
  for (const { name, phase } of steps) {
    if (phase === "regenerate") {
      expect(owners, name).toContain(name);
    }
  }
});

test("a regenerated output passes when current, fails when stale, and is put back", () => {
  const repo = mkdtempSync(path.join(tmpdir(), "verify-live-tree-"));
  const git = (args: string[]) => {
    const result = Bun.spawnSync(["git", ...args], {
      cwd: repo,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    return result.stdout.toString();
  };
  const output = path.join(repo, "output.gen.txt");
  const source = path.join(repo, "source.txt");
  // Copies the source to the output and compares, as the CI steps do.
  const check = () =>
    runOnLiveTree({
      root: repo,
      index: path.join(repo, ".git/live-tree-index"),
      isOutput: (file) => file.endsWith(".gen.txt"),
      run: (env) => {
        const result = Bun.spawnSync(
          [
            "bash",
            "-euo",
            "pipefail",
            "-c",
            "cp source.txt output.gen.txt\ncp source.txt added.gen.txt\ncp source.txt log.txt\ngit diff --exit-code -- output.gen.txt",
          ],
          {
            cwd: repo,
            env: { ...process.env, ...env },
            stdout: "ignore",
            stderr: "ignore",
          },
        );
        return childExitStatus(result);
      },
    });
  try {
    git(["init", "-q"]);
    git(["config", "user.email", "test@example.com"]);
    git(["config", "user.name", "Test"]);
    git(["config", "commit.gpgsign", "false"]);
    writeFileSync(source, "one\n");
    writeFileSync(output, "one\n");
    git(["add", "."]);
    git(["commit", "-qm", "fixture"]);
    // An output the step added (missing from the working tree) fails the check
    // and is removed; a file that is no output stays.
    expect(check()).toBe(1);
    const added = path.join(repo, "added.gen.txt");
    expect(existsSync(added)).toBe(false);
    expect(existsSync(path.join(repo, "log.txt"))).toBe(true);
    // One that was already there, not committed, is kept as it was.
    writeFileSync(added, "mine\n");
    expect(check()).toBe(0);
    expect(readFileSync(added, "utf-8")).toBe("mine\n");

    // A deleted tracked output recreated by the step also fails and stays gone.
    rmSync(output);
    expect(check()).toBe(1);
    expect(existsSync(output)).toBe(false);
    writeFileSync(output, "one\n");

    // Stale, and not committed: the check fails and leaves both files alone.
    writeFileSync(source, "two\n");
    expect(check()).toBe(1);
    expect(readFileSync(output, "utf-8")).toBe("one\n");
    expect(readFileSync(source, "utf-8")).toBe("two\n");

    // Regenerated, and still not committed: current.
    writeFileSync(output, "two\n");
    expect(check()).toBe(0);
    expect(readFileSync(output, "utf-8")).toBe("two\n");
    // The repository's own index never moved.
    expect(git(["diff", "--cached", "--name-only"])).toBe("");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("runVerifyStepsConcurrent runs regenerate steps alone before the checks, and a shared check once", async () => {
  const step = (
    job: string,
    name: string,
    phase: VerifyWorkflowStep["phase"],
  ): VerifyWorkflowStep => ({
    job,
    name,
    run: name,
    cwd: ".",
    env: {},
    phase,
  });
  let active = 0;
  const order: string[] = [];
  const status = await runVerifyStepsConcurrent(
    [
      step("sources", "prepare", "prepare"),
      step("generated", "rebuild-a", "regenerate"),
      step("web", "rebuild-b", "regenerate"),
      step("first", "shared", "check"),
      step("second", "shared", "check"),
      step("first", "other", "check"),
    ],
    async (current) => {
      active += 1;
      if (current.phase === "regenerate") {
        expect(active).toBe(1);
      }
      order.push(current.name);
      await Promise.resolve();
      active -= 1;
      return current.name === "rebuild-a" ? 1 : 0;
    },
    4,
  );
  // A stale output fails the run, and the rest still reports.
  expect(status).toBe(1);
  expect(order).toEqual([
    "prepare",
    "rebuild-a",
    "rebuild-b",
    "shared",
    "other",
  ]);
});

test("fix mode executes exact autofix workflow blocks", () => {
  const steps = readVerifyWorkflow({ root, mode: "autofix" });
  const executed: VerifyWorkflowStep[] = [];
  expect(
    runAutofixSteps(steps, (step) => {
      executed.push(step);
      return 0;
    }),
  ).toBe(0);
  expect(executed).toEqual(steps);
  const lint = steps.find(({ run }) => run.includes("bun lint --no-script"));
  expect(lint).toBeDefined();
  if (lint === undefined) {
    throw new VerifyError("Marked autofix must include the lint fixer");
  }
  for (const command of [
    "set -euo pipefail",
    "ci-generated-sources.ts prepare",
    "typecheck-coverage.ts --autofix",
    "--type-aware --fix",
  ]) {
    expect(lint.run).toContain(command);
  }
  // The fixer runs on the prepared type graph; its rewrites are type-checked
  // afterwards and restored when their project does not type-check.
  expect(lint.run.indexOf("ci-generated-sources.ts prepare")).toBeLessThan(
    lint.run.indexOf("--type-aware --fix"),
  );
  expect(lint.run.indexOf("--type-aware --fix")).toBeLessThan(
    lint.run.indexOf("typecheck-coverage.ts --autofix"),
  );
  expect(lint.run).toContain("restore_lint_paths");
  // API test weights are measured on main and cached, never fixed locally.
  expect(steps.some(({ run }) => run.includes("refresh-test-durations"))).toBe(
    false,
  );
  expect(steps.some(({ run }) => run.includes("bun fmt"))).toBe(true);
  expect(
    steps.some(({ run }) => run.includes("fix-tauri-package-alignment.ts")),
  ).toBe(true);
  expect(parseVerifyArgs(["--fix"])).toMatchObject({ mode: "fix-check" });
});
test.each(["verify", "autofix"] as const)(
  "the local runner creates every RUNNER_TEMP entry %s steps take from unmarked CI steps",
  (mode) => {
    expect(readHarnessRunnerTempEntries({ root, mode })).toEqual([
      ...LOCAL_RUNNER_TEMP_ENTRIES[mode],
    ]);
  },
);
test("preparation and fixer failures abort before subsequent commands", () => {
  for (const mode of ["verify", "autofix"] as const) {
    const steps = readVerifyWorkflow({ root, mode });
    const executed: VerifyWorkflowStep[] = [];
    const run = (step: VerifyWorkflowStep) => {
      executed.push(step);
      return 2;
    };
    expect(
      mode === "verify"
        ? runVerifySteps(steps, run)
        : runAutofixSteps(steps, run),
    ).toBe(2);
    expect(executed).toEqual(steps.slice(0, 1));
  }
});
test.each([false, true])(
  "a check refusal stops the plan and preserves admission fallback (remote=%s)",
  (alreadyRemote) => {
    const steps = readVerifyWorkflow({ root, mode: "verify" });
    const executed: VerifyWorkflowStep[] = [];
    const messages: string[] = [];
    let remoteRuns = 0;
    expect(
      withCheckAdmission({
        alreadyRemote,
        admitLocal: () => 0,
        probeRemote: () => 0,
        runLocal: () =>
          runVerifySteps(steps, (step) => {
            executed.push(step);
            return step.phase === "check" ? BOTH_GATES_REFUSED : 0;
          }),
        runRemote: () => {
          remoteRuns += 1;
          return 0;
        },
        report: (message) => {
          messages.push(message);
        },
      }),
    ).toBe(alreadyRemote ? BOTH_GATES_REFUSED : 0);
    const firstCheck = steps.findIndex(({ phase }) => phase === "check");
    expect(firstCheck).toBeGreaterThanOrEqual(0);
    expect(executed).toEqual(steps.slice(0, firstCheck + 1));
    expect(remoteRuns).toBe(alreadyRemote ? 0 : 1);
    expect(messages).toEqual(alreadyRemote ? [BOTH_GATES_MESSAGE] : []);
  },
);

test("options reject unknown arguments and missing refs", () => {
  expect(parseVerifyArgs(["--base", "upstream/main", "--all"])).toEqual({
    base: "upstream/main",
    scope: "all",
    mode: "check",
  });
  expect(parseVerifyArgs(["--concurrency", "3"])).toEqual({
    base: "origin/main",
    scope: "affected",
    mode: "check",
    concurrency: 3,
  });
  expect(parseVerifyArgs(["--fast"])).toEqual({
    base: "origin/main",
    scope: "affected",
    mode: "check",
    fast: true,
  });
  expect(
    parseVerifyArgs(["--fast", "--list", "--base", "upstream/main"]),
  ).toEqual({
    base: "upstream/main",
    scope: "affected",
    mode: "list",
    fast: true,
  });
  for (const { args, message } of [
    { args: ["--base"], message: "--base requires a ref" },
    { args: ["--base", "--all"], message: "--base requires a ref" },
    {
      args: ["--concurrency"],
      message: "--concurrency requires a positive integer",
    },
    {
      args: ["--concurrency", "0"],
      message: "--concurrency requires a positive integer",
    },
    {
      args: ["--fast", "--fix"],
      message: "--fast cannot be combined with --fix or --fix-only",
    },
    {
      args: ["--fast", "--fix-only"],
      message: "--fast cannot be combined with --fix or --fix-only",
    },
    { args: ["--unknown"], message: "Unknown verify argument: --unknown" },
  ]) {
    expect(() => parseVerifyArgs(args)).toThrow(message);
  }
});

test("runVerifyStepsConcurrent runs prepare serially, lightweight checks with bounded concurrency, and code-quality serially", async () => {
  const step = (
    job: string,
    name: string,
    phase: VerifyWorkflowStep["phase"],
  ): VerifyWorkflowStep => ({
    job,
    name,
    run: "true",
    cwd: ".",
    env: {},
    phase,
  });
  const steps = [
    step("generated-sources", "prep-1", "prepare"),
    step("ci-checks-rest", "check-1", "check"),
    step("ci-checks-rest", "check-2", "check"),
    step("ci-checks-rest", "check-3", "check"),
    step("code-quality-api", "cq-1", "check"),
    step("code-quality-web-rest", "cq-2", "check"),
  ];
  let active = 0;
  let maxParallelCheckActive = 0;
  let maxSerialActive = 0;
  const order: string[] = [];
  const firstTwoStarted = Promise.withResolvers<undefined>();
  let parallelStarted = 0;
  const status = await runVerifyStepsConcurrent(
    steps,
    async (current, { buffered }) => {
      active += 1;
      const isParallelCheck =
        current.phase === "check" && !current.job.startsWith("code-quality-");
      if (isParallelCheck) {
        expect(buffered).toBe(true);
        maxParallelCheckActive = Math.max(maxParallelCheckActive, active);
      } else {
        expect(buffered).toBe(false);
        maxSerialActive = Math.max(maxSerialActive, active);
      }
      order.push(current.name);
      if (isParallelCheck) {
        parallelStarted += 1;
        if (parallelStarted === 2) {
          firstTwoStarted.resolve(undefined);
        }
        await firstTwoStarted.promise;
      }
      active -= 1;
      return current.name === "check-2" ? 1 : 0;
    },
    2,
  );
  expect(status).toBe(1);
  expect(order[0]).toBe("prep-1");
  expect(order.slice(-2)).toEqual(["cq-1", "cq-2"]);
  expect(maxParallelCheckActive).toBe(2);
  expect(maxSerialActive).toBe(1);
});

test("runVerifyStepsConcurrent deduplicates identical local prepare commands", async () => {
  const steps: VerifyWorkflowStep[] = [
    {
      job: "generated-sources",
      name: "Produce generated sources",
      run: [
        `if [[ "\${STELLA_VERIFY_LOCAL:-false}" == true ]]; then`,
        "  unset CI_GENERATED_SOURCES_MANIFEST",
        "  bun scripts/ci-generated-sources.ts prepare",
        "else",
        '  bun scripts/ci-generated-sources.ts produce "$RUNNER_TEMP/generated-sources"',
        "fi",
      ].join("\n"),
      cwd: ".",
      env: {},
      phase: "prepare",
    },
    {
      job: "ci-checks-generated",
      name: "Load merge base measurement",
      run: "bash scripts/prepare-typecheck-base.sh",
      cwd: ".",
      env: {},
      phase: "prepare",
    },
    {
      job: "e2e-vite-canary",
      name: "Prepare generated sources",
      run: "bun scripts/ci-generated-sources.ts prepare",
      cwd: ".",
      env: {},
      phase: "prepare",
    },
  ];
  const executed: string[] = [];
  const status = await runVerifyStepsConcurrent(
    steps,
    async (current) => {
      executed.push(current.name);
      return 0;
    },
    2,
  );
  expect(status).toBe(0);
  expect(executed).toEqual([
    "Produce generated sources",
    "Load merge base measurement",
  ]);

  const heredocExecuted: string[] = [];
  const heredocStatus = await runVerifyStepsConcurrent(
    [
      {
        job: "generated-sources",
        name: "Heredoc A",
        run: "cat <<'EOF'\n  indented\nEOF",
        cwd: ".",
        env: {},
        phase: "prepare",
      },
      {
        job: "generated-sources",
        name: "Heredoc B",
        run: "cat <<'EOF'\nindented\nEOF",
        cwd: ".",
        env: {},
        phase: "prepare",
      },
    ],
    async (current) => {
      heredocExecuted.push(current.name);
      return 0;
    },
    1,
  );
  expect(heredocStatus).toBe(0);
  expect(heredocExecuted).toEqual(["Heredoc A", "Heredoc B"]);
});

test("runVerifyStepsConcurrent stops scheduling on admission refusal", async () => {
  const step = (name: string): VerifyWorkflowStep => ({
    job: "ci-checks-rest",
    name,
    run: "true",
    cwd: ".",
    env: {},
    phase: "check",
  });
  const executed: string[] = [];
  const status = await runVerifyStepsConcurrent(
    [step("a"), step("b"), step("c"), step("d")],
    async (current) => {
      executed.push(current.name);
      return current.name === "a" ? BOTH_GATES_REFUSED : 0;
    },
    1,
  );
  expect(status).toBe(BOTH_GATES_REFUSED);
  expect(executed).toEqual(["a"]);
});

const copyVerifySources = (fixture: string) => {
  for (const file of [
    "scripts/verify.ts",
    "scripts/verify-admission.ts",
    "scripts/verify-workflow.ts",
    "scripts/verify-error.ts",
    "scripts/design-lint-baseline.json",
    "scripts/product-frontend-files.ts",
    "scripts/verify-fast.ts",
    "scripts/grant-order-sources.ts",
    "scripts/ratchet-sources.ts",
    "scripts/shell-format.ts",
    "scripts/workflow-actions.ts",
    "scripts/workflow-steps.ts",
    "scripts/ci-check-pool-registry.ts",
    "packages/scripts/src/child-exit-status.ts",
    "packages/scripts/src/code-quality-partition.ts",
    "packages/scripts/src/git-objects.ts",
    "packages/scripts/src/git-tracked-paths.ts",
    "packages/scripts/src/generated-files.ts",
  ]) {
    const destination = path.join(fixture, file);
    mkdirSync(path.dirname(destination), { recursive: true });
    copyFileSync(path.join(root, file), destination);
  }
};

for (const conflict of [false, true]) {
  test(`remote fixes apply only to the matching local tree (conflict=${conflict})`, () => {
    const fixture = realpathSync(
      mkdtempSync(path.join(tmpdir(), "verify-remote-")),
    );
    try {
      copyVerifySources(fixture);
      mkdirSync(path.join(fixture, ".github/workflows"), { recursive: true });
      writeFileSync(
        path.join(fixture, ".github/workflows/ci.yml"),
        "jobs:\n  fixture:\n    steps:\n      - name: Check\n        env: { STELLA_VERIFY: check }\n        run: echo check\n",
      );
      writeFileSync(
        path.join(fixture, ".github/workflows/autofix.yml"),
        'jobs:\n  fixture:\n    steps:\n      - name: Fix\n        env: { STELLA_LOCAL_AUTOFIX: "true" }\n        run: echo fix\n',
      );
      const git = (args: string[]) => {
        const result = Bun.spawnSync(["git", ...args], {
          cwd: fixture,
          stdout: "pipe",
          stderr: "pipe",
        });
        expect(result.exitCode, result.stderr.toString()).toBe(0);
        return result.stdout.toString().trim();
      };
      git(["init", "-q"]);
      writeFileSync(path.join(fixture, "target.txt"), "baseline\n");
      git(["add", "target.txt"]);
      git([
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "-qm",
        "fixture",
      ]);
      const mergeBase = git(["rev-parse", "HEAD"]);
      git(["update-ref", "refs/remotes/upstream/main", mergeBase]);
      writeFileSync(path.join(fixture, "target.txt"), "user edit\n");
      const patch =
        "diff --git a/target.txt b/target.txt\n--- a/target.txt\n+++ b/target.txt\n@@ -1 +1 @@\n-user edit\n+fixed user edit\n";
      const receipt = `STELLA_VERIFY_PATCH=${Buffer.from(patch).toBase64()}`;
      writeFileSync(
        path.join(fixture, "remote.sh"),
        `#!/bin/sh\nif [ "$1" = --probe ]; then exit 0; fi\nprintf '%s\\0' "$@" > remote-argv\n${conflict ? "printf 'concurrent edit\\n' > target.txt\n" : ""}printf '%s\\n' '${receipt}'\n`,
      );
      const config = path.join(fixture, "config.json");
      writeFileSync(
        config,
        JSON.stringify({
          localGate: ["bash", "-c", "exit 75"],
          remote: ["bash", path.join(fixture, "remote.sh")],
        }),
      );
      const result = Bun.spawnSync(
        [
          process.execPath,
          "scripts/verify.ts",
          "--fix-only",
          "--base",
          "upstream/main",
        ],
        {
          cwd: fixture,
          env: {
            ...process.env,
            STELLA_VERIFY_CONFIG: config,
            REMOTE_CHECK: undefined,
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      expect(result.exitCode, result.stderr.toString()).toBe(conflict ? 2 : 0);
      expect(
        readFileSync(path.join(fixture, "remote-argv"), "utf-8")
          .split("\0")
          .slice(0, -1),
      ).toEqual([
        fixture,
        "--",
        "bash",
        "scripts/verify.sh",
        "--fix-only",
        "--base",
        mergeBase,
        "--emit-fix-patch",
      ]);
      expect(git(["rev-parse", "upstream/main"])).toBe(mergeBase);
      expect(readFileSync(path.join(fixture, "target.txt"), "utf-8")).toBe(
        conflict ? "concurrent edit\n" : "fixed user edit\n",
      );
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });
}

test.each(["true", "false"])(
  "marked generated preparation uses the existing owner with local=%s",
  (local) => {
    const temporary = mkdtempSync(path.join(tmpdir(), "verify-generation-"));
    try {
      const step = readVerifyWorkflow({ root, mode: "verify" }).find(
        ({ job, name }) =>
          job === "generated-sources" && name === "Produce generated sources",
      );
      if (step === undefined) {
        throw new TypeError("Marked generated preparation is missing");
      }
      const stub = path.join(temporary, "bun");
      const argvReceipt = path.join(temporary, "argv");
      const manifestReceipt = path.join(temporary, "manifest");
      writeFileSync(
        stub,
        `#!/bin/sh
printf '%s\\0' "$@" > "$ARGV_RECEIPT"
printf '%s' "\${CI_GENERATED_SOURCES_MANIFEST-unset}" > "$MANIFEST_RECEIPT"
`,
      );
      chmodSync(stub, 0o755);
      const result = Bun.spawnSync(
        ["bash", "-euo", "pipefail", "-c", step.run],
        {
          cwd: path.resolve(root, step.cwd),
          env: {
            ...process.env,
            ...step.env,
            PATH: `${temporary}:${process.env["PATH"] ?? ""}`,
            STELLA_VERIFY_LOCAL: local,
            RUNNER_TEMP: temporary,
            CI_GENERATED_SOURCES_MANIFEST: "/stale/manifest",
            ARGV_RECEIPT: argvReceipt,
            MANIFEST_RECEIPT: manifestReceipt,
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      expect(
        readFileSync(argvReceipt, "utf-8").split("\0").slice(0, -1),
      ).toEqual(
        local === "true"
          ? ["scripts/ci-generated-sources.ts", "prepare"]
          : [
              "scripts/ci-generated-sources.ts",
              "produce",
              `${temporary}/generated-sources`,
            ],
      );
      expect(readFileSync(manifestReceipt, "utf-8")).toBe(
        local === "true" ? "unset" : "/stale/manifest",
      );
    } finally {
      rmSync(temporary, { recursive: true, force: true });
    }
  },
);

test("host configuration owns gate separators and validates installer argv", () => {
  const fixture = mkdtempSync(path.join(tmpdir(), "verify-host-config-"));
  try {
    copyVerifySources(fixture);
    writeFileSync(
      path.join(fixture, "host-config-fixture.ts"),
      `
import { admitLocal, hostConfig } from "./scripts/verify-admission.ts";
const config = hostConfig();
console.log(JSON.stringify(config));
if (process.argv[2] === "admit") {
  process.exit(admitLocal({
    config,
    repo: process.cwd(),
    command: ["bash", "-c", "echo fixture"],
  }));
}
`,
    );
    const gate = path.join(fixture, "load-admit");
    const receipt = path.join(fixture, "argv");
    writeFileSync(
      gate,
      `#!/bin/sh
printf '%s\\0' "$@" > "$ADMISSION_RECEIPT"
`,
    );
    chmodSync(gate, 0o755);
    const configFile = path.join(fixture, "config.json");
    const configured = {
      localGate: [gate, "--"],
      remote: ["remote-check"],
      installer: [path.join(fixture, "serial installer.sh")],
    };
    const run = (mode: "admit" | "config") =>
      Bun.spawnSync([process.execPath, "host-config-fixture.ts", mode], {
        cwd: fixture,
        env: {
          ...process.env,
          STELLA_VERIFY_CONFIG: configFile,
          ADMISSION_RECEIPT: receipt,
        },
        stdout: "pipe",
        stderr: "pipe",
      });
    writeFileSync(configFile, JSON.stringify(configured));
    const admitted = run("admit");
    expect(admitted.exitCode, admitted.stderr.toString()).toBe(0);
    expect(JSON.parse(admitted.stdout.toString())).toEqual(configured);
    expect(readFileSync(receipt, "utf-8").split("\0").slice(0, -1)).toEqual([
      "--",
      "bash",
      "-c",
      "echo fixture",
    ]);

    writeFileSync(configFile, "{}");
    const defaults = run("config");
    expect(defaults.exitCode, defaults.stderr.toString()).toBe(0);
    expect(JSON.parse(defaults.stdout.toString())).toEqual({
      localGate: Bun.which("load-admit") === null ? null : ["load-admit", "--"],
      remote: Bun.which("remote-check") === null ? null : ["remote-check"],
      installer:
        Bun.which("serial-install") === null ? null : ["serial-install"],
    });

    for (const field of ["localGate", "remote", "installer"]) {
      writeFileSync(
        configFile,
        JSON.stringify({ ...configured, [field]: ["bad\0argument"] }),
      );
      const rejected = run("config");
      expect(rejected.exitCode).not.toBe(0);
      expect(rejected.stderr.toString()).toContain(
        `${field} must be a nonempty command array`,
      );
    }
    for (const installer of [[], "serial-install"]) {
      writeFileSync(configFile, JSON.stringify({ ...configured, installer }));
      const rejected = run("config");
      expect(rejected.exitCode).not.toBe(0);
      expect(rejected.stderr.toString()).toContain(
        "installer must be a nonempty command array",
      );
    }
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

for (const ci of [undefined, "true"]) {
  for (const entry of ["verify", "autofix"] as const) {
    for (const gate of [
      "absent",
      "available",
      "configured-missing",
      "configured-usage",
      "local-refusal",
    ] as const) {
      test(`local entry ${entry} handles gate=${gate} with CI=${String(ci)}`, () => {
        const fixture = realpathSync(
          mkdtempSync(path.join(tmpdir(), "verify-local-entry-")),
        );
        try {
          copyVerifySources(fixture);
          mkdirSync(path.join(fixture, ".github/workflows"), {
            recursive: true,
          });
          const home = path.join(fixture, "home");
          const bin = path.join(fixture, "bin");
          mkdirSync(path.join(home, ".config/stella"), { recursive: true });
          mkdirSync(bin);
          for (const name of [
            "bash",
            "git",
            "dirname",
            "jq",
            "mktemp",
            "mkdir",
            "cat",
            "rm",
            "sleep",
            "unzip",
            "cp",
            "awk",
            "basename",
            "sed",
            "uname",
            "grep",
            "tr",
            "cut",
            "sort",
            "expr",
            "wc",
            "env",
            "date",
            "head",
            "tail",
          ]) {
            const executable = Bun.which(name);
            if (executable === null) {
              throw new TypeError(`Fixture needs ${name}`);
            }
            symlinkSync(executable, path.join(bin, name));
          }
          // Exercise the real orchestration; package-owned checks stop at the Bun boundary.
          writeFileSync(
            path.join(bin, "bun"),
            `#!/bin/bash
if [[ "$1" == install ]]; then
  printf '%s\\n' "$*" >> "$TEST_INSTALL_RECEIPT"
  exit 0
fi
case "$1" in
  */verify.ts|*fixture-typegen.ts|*autofix-protected-paths.ts) exec '${process.execPath}' "$@" ;;
  *generated-files-guard.ts) if [[ "$2" == --owned-by || "$2" == --affected ]]; then exec '${process.execPath}' "$@"; fi ;;
  run) if [[ "$2" == typegen ]]; then exec '${process.execPath}' "$@"; fi ;;
  *check-tauri-package-alignment.ts) printf false ;;
  scripts/*|apps/*|packages/*|test|fmt|lint|--bun|--filter|--no-install) ;;
  # Offline checks load the network preload ahead of their entry.
  --preload) [[ "$2" == ./scripts/offline-network-preload.ts ]] || { echo "Unexpected fixture preload: $2" >&2; exit 127; } ;;
  *) echo "Unexpected fixture Bun command: $1" >&2; exit 127 ;;
esac
printf '%s executed' "$TEST_ENTRY" > "$TEST_ENTRY_RECEIPT"
exit 0
`,
          );
          chmodSync(path.join(bin, "bun"), 0o755);
          for (const file of [
            "verify.sh",
            "autofix-local.sh",
            "prepare-typecheck-base.sh",
            "check-migrations.sh",
            "package-api-base.sh",
            "gh-retry.sh",
            "retry.sh",
          ]) {
            copyFileSync(
              path.join(root, "scripts", file),
              path.join(fixture, "scripts", file),
            );
          }
          for (const mode of ["verify", "autofix"] as const) {
            if (gate === "absent") {
              const workflow = `.github/workflows/${mode === "verify" ? "ci" : "autofix"}.yml`;
              copyFileSync(
                path.join(root, workflow),
                path.join(fixture, workflow),
              );
              // The CI workflow runs its pooled checks from these registries.
              mkdirSync(path.join(fixture, ".github/ci-checks"), {
                recursive: true,
              });
              for (const job of CHECK_POOL_JOBS) {
                copyFileSync(
                  path.join(root, checkPoolRegistryPath(job)),
                  path.join(fixture, checkPoolRegistryPath(job)),
                );
              }
              copyFileSync(
                path.join(root, CHECK_BUDGETS_PATH),
                path.join(fixture, CHECK_BUDGETS_PATH),
              );
              continue;
            }
            writeFileSync(
              path.join(
                fixture,
                `.github/workflows/${mode === "verify" ? "ci" : "autofix"}.yml`,
              ),
              `jobs:\n  fixture:\n    steps:\n      - name: Execute\n        env: { ${mode === "verify" ? "STELLA_VERIFY: check" : 'STELLA_LOCAL_AUTOFIX: "true"'} }\n        run: |\n${mode === "verify" || entry === "autofix" ? "          bash scripts/prepare-typecheck-base.sh\n" : ""}          printf '${mode} executed' > ${mode}-receipt\n${mode === "verify" ? unmarkedFixtureJobs : ""}`,
            );
          }
          for (const file of [
            "scripts/autofix-plan.ts",
            "scripts/autofix-select-paths.ts",
            "scripts/autofix-push-scope.ts",
            "scripts/autofix-baseline-prune.ts",
            "scripts/baseline-shrink.ts",
            "scripts/autofix-protected-paths.ts",
            "scripts/baseline-paths.ts",
            "scripts/generated-files.ts",
          ]) {
            copyFileSync(path.join(root, file), path.join(fixture, file));
          }
          for (const app of ["api", "web"]) {
            mkdirSync(path.join(fixture, "apps", app), { recursive: true });
            writeFileSync(path.join(fixture, "apps", app, ".env.example"), "");
          }
          mkdirSync(path.join(fixture, "apps/web/src/generated"), {
            recursive: true,
          });
          writeFileSync(
            path.join(fixture, "apps/web/src/generated/api-routes.gen.ts"),
            "",
          );
          writeFileSync(
            path.join(fixture, "apps/web/src/routeTree.gen.ts"),
            "",
          );
          writeFileSync(
            path.join(fixture, "package.json"),
            JSON.stringify({
              scripts: { typegen: "bun scripts/fixture-typegen.ts" },
            }),
          );
          copyFileSync(
            path.join(root, "bun.lock"),
            path.join(fixture, "bun.lock"),
          );
          writeFileSync(
            path.join(fixture, "scripts/fixture-typegen.ts"),
            `await Bun.write(${JSON.stringify(path.join(fixture, "base-receipt"))}, "prepared");`,
          );
          writeFileSync(
            path.join(fixture, "scripts/typecheck-baseline.ts"),
            "",
          );
          // Selection has its own tests and needs installed packages: here one
          // family is affected, so exactly its owning step runs.
          writeFileSync(
            path.join(fixture, "scripts/generated-files-guard.ts"),
            `if (process.argv.at(2) === "--owned-by") {
  const step = process.argv.at(3) ?? "";
  process.stdout.write(
    JSON.stringify(step === "Visual sandbox document tests" ? [["bun"]] : []) + "\\n",
  );
} else if (process.argv.at(2) === "--affected") {
  process.stdout.write("[]\\n");
}
`,
          );
          const git = (args: string[]) => {
            const result = Bun.spawnSync(["git", ...args], {
              cwd: fixture,
              stdout: "pipe",
              stderr: "pipe",
            });
            expect(result.exitCode, result.stderr.toString()).toBe(0);
          };
          git(["init", "-q"]);
          git([
            "add",
            "scripts",
            "packages",
            "apps",
            "package.json",
            ".github",
          ]);
          git([
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.invalid",
            "-c",
            "commit.gpgsign=false",
            "commit",
            "--allow-empty",
            "-qm",
            "fixture",
          ]);
          const config = path.join(home, ".config/stella/verify.json");
          if (gate === "absent") {
            writeFileSync(config, "{}");
            for (const executable of HOST_EXECUTABLES) {
              expect(existsSync(path.join(bin, executable))).toBe(false);
            }
          }
          if (gate === "available") {
            writeFileSync(
              path.join(bin, "load-admit"),
              "#!/bin/sh\nprintf admitted > gate-receipt\n",
            );
            chmodSync(path.join(bin, "load-admit"), 0o755);
          }
          if (gate === "configured-missing" || gate === "configured-usage") {
            writeFileSync(
              config,
              JSON.stringify({
                localGate:
                  gate === "configured-missing"
                    ? [path.join(bin, "missing-gate")]
                    : [path.join(bin, "bash"), "-c", "exit 64"],
              }),
            );
          }
          if (gate === "local-refusal") {
            writeFileSync(
              config,
              JSON.stringify({ localGate: ["bash", "-c", "exit 75"] }),
            );
          }
          const result = Bun.spawnSync(
            [
              path.join(bin, "bash"),
              `scripts/${entry === "verify" ? "verify.sh" : "autofix-local.sh"}`,
              ...(entry === "verify" && gate === "absent" ? ["--fix"] : []),
              "--base",
              "HEAD",
            ],
            {
              cwd: fixture,
              env: {
                ...process.env,
                HOME: home,
                PATH: bin,
                CI: ci,
                GITHUB_WORKSPACE: undefined,
                TEST_ENTRY: entry,
                TEST_ENTRY_RECEIPT: path.join(fixture, `${entry}-receipt`),
                TEST_INSTALL_RECEIPT: path.join(fixture, "install-receipt"),
                STELLA_VERIFY_CONFIG: undefined,
                REMOTE_CHECK: undefined,
              },
              stdout: "pipe",
              stderr: "pipe",
            },
          );
          const refused =
            gate === "configured-missing" ||
            gate === "configured-usage" ||
            gate === "local-refusal";
          const expectedStatus = {
            absent: 0,
            available: 0,
            "configured-missing": 2,
            "configured-usage": 64,
            "local-refusal": BOTH_GATES_REFUSED,
          };
          expect(result.exitCode, result.stderr.toString()).toBe(
            expectedStatus[gate],
          );
          expect(existsSync(path.join(fixture, `${entry}-receipt`))).toBe(
            !refused,
          );
          if (!refused) {
            if (gate !== "absent" || entry === "verify") {
              expect(
                readFileSync(path.join(fixture, "base-receipt"), "utf-8"),
              ).toBe("prepared");
              expect(
                readFileSync(path.join(fixture, "install-receipt"), "utf-8"),
              ).toBe("install --frozen-lockfile\n");
            }
            expect(
              readFileSync(path.join(fixture, `${entry}-receipt`), "utf-8"),
            ).toBe(`${entry} executed`);
          }
          if (gate === "absent" && entry === "verify") {
            const skipped = result.stdout
              .toString()
              .split("\n")
              .filter((line) => line.startsWith("verify: [unaffected] "));
            expect(skipped).toEqual(
              readVerifyWorkflow({ root, mode: "verify" })
                .filter(
                  ({ name, phase }) =>
                    phase === "regenerate" &&
                    name !== "Visual sandbox document tests",
                )
                .map(
                  ({ job, name }) => `verify: [unaffected] ${job} / ${name}`,
                ),
            );
          }
          if (gate === "available") {
            expect(
              readFileSync(path.join(fixture, "gate-receipt"), "utf-8"),
            ).toBe("admitted");
          }
          if (gate === "local-refusal") {
            expect(result.stderr.toString()).toContain(BOTH_GATES_MESSAGE);
          }
          if (gate === "configured-missing") {
            expect(result.stderr.toString()).toContain("missing-gate");
          }
        } finally {
          rmSync(fixture, { recursive: true, force: true });
        }
      });
    }
  }
}

test.each([false, true])(
  "CI environment preparation uses shipped templates and preserves existing files=%s",
  (existing) => {
    const fixture = mkdtempSync(path.join(tmpdir(), "verify-env-"));
    try {
      const step = readVerifyWorkflow({ root, mode: "verify" }).find(
        ({ name }) => name === "Prepare local check environment",
      );
      if (step === undefined) {
        throw new TypeError("Environment preparation is missing");
      }
      for (const app of ["apps/api", "apps/web"]) {
        expect(existsSync(path.join(root, app, ".env.example"))).toBe(true);
        mkdirSync(path.join(fixture, app), { recursive: true });
        writeFileSync(path.join(fixture, app, ".env.example"), "template");
        if (existing) {
          writeFileSync(path.join(fixture, app, ".env"), "existing");
        }
      }
      const result = Bun.spawnSync(
        ["bash", "-euo", "pipefail", "-c", step.run],
        {
          cwd: fixture,
          env: { ...process.env, CI: "true" },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      for (const app of ["apps/api", "apps/web"]) {
        expect(readFileSync(path.join(fixture, app, ".env"), "utf-8")).toBe(
          existing ? "existing" : "template",
        );
      }
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  },
);
